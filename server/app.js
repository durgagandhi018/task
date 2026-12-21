import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import QRCode from 'qrcode';
import { readDb, writeDb, mutate, newId, uniqueToken, normalizeCode, tokenMatches } from './db.js';
import {
  getPaymentConfig,
  methodById,
  verifyPaymentSignature,
  createRazorpayOrder,
  fetchRazorpayPayment,
  REQUIRED_PAYMENT_ENV,
} from './payments.js';
import {
  holdTtlMs,
  holdTtlSeconds,
  normalizeSeating,
  tierSeating,
  tierCapacity,
  seatIndex,
  isSeatedTier,
  isSeatedEvent,
  cleanupExpired,
  blockedSeats,
  seatMapForEvent,
  setSeatHolds,
  releaseSeatHolds,
} from './seating.js';
import { getWhatsAppConfig, normalizePhone, sendBookingPassesOnWhatsApp, REQUIRED_WHATSAPP_ENV } from './whatsapp.js';

export const ADMIN_PASSCODE = process.env.ADMIN_PASSCODE || 'admin123';

const THEMES = ['sunset', 'ocean', 'violet', 'forest', 'noir'];
const CATEGORIES = ['Concert', 'Movie', 'Theatre', 'Sports', 'Comedy', 'Conference', 'Other'];

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function requireAdmin(req, res, next) {
  const key = req.get('x-admin-key');
  if (!key || !safeEqual(key, ADMIN_PASSCODE)) {
    return res.status(401).json({ error: 'Admin authentication required' });
  }
  next();
}

function readCleanDb() {
  const db = readDb();
  if (cleanupExpired(db)) writeDb(db);
  return db;
}

function tierSold(db, eventId, tierId) {
  return db.tickets.filter((t) => t.eventId === eventId && t.tierId === tierId).length;
}

// Sold tickets plus seats/quantity reserved by active pending-payment bookings.
function tierCommitted(db, eventId, tierId) {
  const nowMs = Date.now();
  let count = tierSold(db, eventId, tierId);
  for (const b of db.bookings || []) {
    if (b.eventId !== eventId || b.tierId !== tierId) continue;
    if (b.status !== 'pending_payment') continue;
    if (!b.seatsHeldUntil || new Date(b.seatsHeldUntil).getTime() <= nowMs) continue;
    count += Number(b.quantity) || 0;
  }
  return count;
}

function eventStats(db, ev) {
  const tickets = db.tickets.filter((t) => t.eventId === ev.id);
  const tiers = ev.tiers.map((t) => {
    const capacity = tierCapacity(t);
    const sold = tickets.filter((ticket) => ticket.tierId === t.id).length;
    return { ...t, quantity: capacity, sold, remaining: Math.max(0, capacity - sold) };
  });
  const sold = tickets.length;
  const capacity = ev.tiers.reduce((n, t) => n + tierCapacity(t), 0);
  const checkedIn = tickets.filter((t) => t.scannedAt).length;
  const revenue = tickets.reduce((sum, t) => {
    const tier = ev.tiers.find((x) => x.id === t.tierId);
    return sum + (tier ? tier.price : 0);
  }, 0);
  return {
    sold,
    capacity,
    remaining: Math.max(0, capacity - sold),
    checkedIn,
    revenue,
    soldOut: sold >= capacity,
    tiers,
  };
}

function publicEvent(db, ev) {
  const stats = eventStats(db, ev);
  return {
    id: ev.id,
    title: ev.title,
    category: ev.category,
    venue: ev.venue,
    date: ev.date,
    description: ev.description,
    theme: ev.theme,
    seated: isSeatedEvent(ev),
    tiers: stats.tiers,
    sold: stats.sold,
    capacity: stats.capacity,
    remaining: stats.remaining,
    soldOut: stats.soldOut,
  };
}

function adminEvent(db, ev) {
  const stats = eventStats(db, ev);
  const pending = (db.bookings || []).filter((b) => b.eventId === ev.id && b.status === 'pending_payment').length;
  return { ...publicEvent(db, ev), checkedIn: stats.checkedIn, revenue: stats.revenue, pendingBookings: pending };
}

function validateEventInput(body) {
  const errors = [];
  const title = String(body.title || '').trim();
  const category = String(body.category || '').trim() || 'Other';
  const venue = String(body.venue || '').trim();
  const description = String(body.description || '').trim();
  const theme = THEMES.includes(body.theme) ? body.theme : 'sunset';
  const dateRaw = String(body.date || '').trim();
  const parsed = new Date(dateRaw);

  if (title.length < 2 || title.length > 120) errors.push('Title must be 2–120 characters');
  if (venue.length < 2 || venue.length > 160) errors.push('Venue must be 2–160 characters');
  if (description.length > 2000) errors.push('Description is too long (max 2000 chars)');
  const dateValid = Boolean(dateRaw) && !Number.isNaN(parsed.getTime());
  if (!dateValid) errors.push('A valid date and time is required');

  const rawTiers = Array.isArray(body.tiers) ? body.tiers : [];
  const tiers = [];
  if (rawTiers.length === 0) errors.push('Add at least one ticket tier');
  if (rawTiers.length > 8) errors.push('At most 8 ticket tiers are allowed');
  rawTiers.forEach((t, i) => {
    const name = String(t.name || '').trim();
    const price = Number(t.price);
    const hasSeating = Boolean(t.seating && typeof t.seating === 'object');
    const seating = hasSeating ? normalizeSeating(t.seating) : null;
    if (hasSeating && !seating) {
      errors.push(
        `Tier ${i + 1}: rows and seats per row must be whole numbers from 1–50, with at most 1000 seats per tier`
      );
    }
    const quantity = seating ? seating.rows * seating.seatsPerRow : Number(t.quantity);
    if (name.length < 2 || name.length > 60) errors.push(`Tier ${i + 1}: name must be 2–60 characters`);
    if (!Number.isFinite(price) || price < 0 || price > 100000) errors.push(`Tier ${i + 1}: price must be 0 or more`);
    if (!seating && (!Number.isInteger(quantity) || quantity < 1 || quantity > 100000))
      errors.push(`Tier ${i + 1}: quantity must be a whole number of at least 1`);
    tiers.push({
      id: String(t.id || '').trim() || newId('tier'),
      name,
      price: Math.round(price * 100) / 100,
      quantity: seating ? quantity : Number.isInteger(quantity) ? quantity : 0,
      seating: seating || null,
    });
  });
  const ids = new Set(tiers.map((t) => t.id));
  if (ids.size !== tiers.length) errors.push('Ticket tier ids must be unique');

  return {
    errors,
    value: {
      title,
      category: CATEGORIES.includes(category) ? category : 'Other',
      venue,
      description,
      theme,
      date: dateValid ? parsed.toISOString() : '',
      tiers,
    },
  };
}

async function qrFor(token) {
  return QRCode.toDataURL(token, { margin: 1, width: 360, errorCorrectionLevel: 'M' });
}

function publicTicketFacts(event, tier) {
  return {
    event: event
      ? { id: event.id, title: event.title, category: event.category, venue: event.venue, date: event.date, theme: event.theme }
      : null,
    tier: tier ? { id: tier.id, name: tier.name, price: tier.price } : null,
  };
}

async function serializeTicket(db, ticket) {
  const event = db.events.find((e) => e.id === ticket.eventId);
  const tier = event?.tiers.find((t) => t.id === ticket.tierId);
  const { event: eventInfo, tier: tierInfo } = publicTicketFacts(event, tier);
  return {
    id: ticket.id,
    token: ticket.token,
    holder: ticket.holder,
    eventId: ticket.eventId,
    tierId: ticket.tierId,
    seatId: ticket.seatId || null,
    seatLabel: ticket.seatLabel || null,
    seat: ticket.seatLabel ? { id: ticket.seatId || null, label: ticket.seatLabel } : null,
    scannedAt: ticket.scannedAt,
    scannedBy: ticket.scannedBy,
    qr: await qrFor(ticket.token),
    event: eventInfo,
    tier: tierInfo,
  };
}

function bookingStatus(booking) {
  if (booking.status) return booking.status;
  const p = booking.payment?.status;
  if (p === 'pending') return 'pending_payment';
  if (p === 'expired') return 'expired';
  if (p === 'cancelled') return 'cancelled';
  return 'confirmed';
}

async function serializeBooking(db, booking) {
  const tickets = db.tickets.filter((t) => t.bookingId === booking.id);
  const event = db.events.find((e) => e.id === booking.eventId);
  return {
    id: booking.id,
    ref: booking.ref,
    name: booking.name,
    email: booking.email,
    phone: booking.phone || null,
    quantity: booking.quantity,
    total: booking.total,
    status: bookingStatus(booking),
    seats: booking.seats || [],
    seatsHeldUntil: booking.seatsHeldUntil || null,
    whatsapp: booking.whatsapp || null,
    payment:
      booking.payment ||
      { status: booking.total === 0 ? 'free' : 'pay_at_venue', provider: null, methodId: null, methodLabel: null },
    createdAt: booking.createdAt,
    event: event
      ? { id: event.id, title: event.title, category: event.category, venue: event.venue, date: event.date, theme: event.theme }
      : null,
    tickets: await Promise.all(tickets.map((t) => serializeTicket(db, t))),
  };
}

function makeRef() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  const bytes = crypto.randomBytes(6);
  for (const b of bytes) s += alphabet[b % alphabet.length];
  return `BKG-${s}`;
}

function reserveRef(db) {
  let ref = makeRef();
  while (db.bookings.some((b) => b.ref === ref)) ref = makeRef();
  return ref;
}

function createTicketsForBooking(db, booking, event, tier) {
  if (db.tickets.some((t) => t.bookingId === booking.id)) return;
  const seats = Array.isArray(booking.seats) ? booking.seats : [];
  const now = new Date().toISOString();
  for (let i = 0; i < booking.quantity; i += 1) {
    const seat = seats[i] || null;
    db.tickets.push({
      id: newId('tkt'),
      token: uniqueToken(db),
      bookingId: booking.id,
      eventId: event.id,
      tierId: tier.id,
      holder: booking.name,
      seatId: seat?.id || null,
      seatLabel: seat?.label || null,
      createdAt: now,
      scannedAt: null,
      scannedBy: null,
    });
  }
}

function createConfirmedBooking(db, event, tier, { name, email, phone, quantity, payment, seats, holder }) {
  const now = new Date().toISOString();
  const booking = {
    id: newId('bkg'),
    ref: reserveRef(db),
    eventId: event.id,
    tierId: tier.id,
    name,
    email,
    phone,
    quantity,
    total: Math.round(tier.price * quantity * 100) / 100,
    status: 'confirmed',
    seats: seats || [],
    holder: holder || null,
    payment,
    createdAt: now,
  };
  db.bookings.push(booking);
  createTicketsForBooking(db, booking, event, tier);
  return booking;
}

function createPendingBooking(db, event, tier, { name, email, phone, quantity, payment, seats, holder }) {
  const now = new Date();
  const booking = {
    id: newId('bkg'),
    ref: reserveRef(db),
    eventId: event.id,
    tierId: tier.id,
    name,
    email,
    phone,
    quantity,
    total: Math.round(tier.price * quantity * 100) / 100,
    status: 'pending_payment',
    seats: seats || [],
    holder: holder || null,
    seatsHeldUntil: new Date(now.getTime() + holdTtlMs()).toISOString(),
    payment: { ...payment, status: 'pending', orderId: null, paymentId: null },
    createdAt: now.toISOString(),
  };
  db.bookings.push(booking);
  return booking;
}

async function deliverWhatsAppForBooking(bookingId) {
  const db = readDb();
  const booking = db.bookings.find((b) => b.id === bookingId);
  if (!booking || booking.status !== 'confirmed') return;
  const event = db.events.find((e) => e.id === booking.eventId);
  const tier = event?.tiers.find((t) => t.id === booking.tierId);
  const tickets = db.tickets.filter((t) => t.bookingId === booking.id);
  if (!tickets.length) return;
  const delivery = await sendBookingPassesOnWhatsApp({ booking, event, tier, tickets });
  mutate((d) => {
    const b = d.bookings.find((x) => x.id === bookingId);
    if (b) b.whatsapp = delivery;
  });
}

function validateContact({ name, email, phone }) {
  const errors = [];
  if (name.length < 2 || name.length > 80) errors.push('Full name must be 2–80 characters');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 160) errors.push('A valid email is required');
  if (!phone) errors.push('A valid WhatsApp mobile number is required (e.g. +91 98765 43210)');
  return errors;
}

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb' }));

  app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'event-ticket-app' }));

  // ---- Public: events ----
  app.get('/api/events', (_req, res) => {
    const db = readCleanDb();
    const events = db.events
      .map((e) => publicEvent(db, e))
      .sort((a, b) => new Date(a.date) - new Date(b.date));
    res.json({ events, categories: CATEGORIES });
  });

  app.get('/api/events/:id', (req, res) => {
    const db = readCleanDb();
    const event = db.events.find((e) => e.id === req.params.id);
    if (!event) return res.status(404).json({ error: 'Event not found' });
    res.json({ event: publicEvent(db, event) });
  });

  // ---- Public: seating map + temporary holds ----
  app.get('/api/events/:id/seats', (req, res) => {
    const db = readCleanDb();
    const event = db.events.find((e) => e.id === req.params.id);
    if (!event) return res.status(404).json({ error: 'Event not found' });
    const holder = String(req.query.holder || '').trim().slice(0, 80);
    res.json({ seatMap: seatMapForEvent(db, event, holder) });
  });

  app.post('/api/events/:id/seats/hold', (req, res) => {
    const holder = String(req.body?.holder || '').trim().slice(0, 80);
    const seatIds = Array.isArray(req.body?.seatIds) ? req.body.seatIds : [];
    const result = mutate((db) => {
      const event = db.events.find((e) => e.id === req.params.id);
      if (!event) return { status: 404, error: 'Event not found' };
      const outcome = setSeatHolds(db, event, { seatIds, holder });
      return { ...outcome, seatMap: seatMapForEvent(db, event, holder) };
    });
    if (result.error) {
      return res.status(result.status || 400).json({
        error: result.error,
        ...(result.code ? { code: result.code } : {}),
        ...(result.conflicts ? { conflicts: result.conflicts } : {}),
        ...(result.seatMap ? { seatMap: result.seatMap } : {}),
      });
    }
    res.json({
      expiresAt: result.expiresAt,
      holdTtlSeconds: holdTtlSeconds(),
      seatIds: result.seatIds,
      seatMap: result.seatMap,
    });
  });

  app.post('/api/events/:id/seats/release', (req, res) => {
    const holder = String(req.body?.holder || '').trim().slice(0, 80);
    const seatIds = Array.isArray(req.body?.seatIds) ? req.body.seatIds : [];
    const result = mutate((db) => {
      const event = db.events.find((e) => e.id === req.params.id);
      if (!event) return { status: 404, error: 'Event not found' };
      releaseSeatHolds(db, event.id, { seatIds, holder });
      return { status: 200, seatMap: seatMapForEvent(db, event, holder) };
    });
    if (result.error) return res.status(result.status).json({ error: result.error });
    res.json({ ok: true, seatMap: result.seatMap });
  });

  // ---- Public: bookings ----
  app.post('/api/events/:id/bookings', async (req, res) => {
    const body = req.body || {};
    const name = String(body.name || '').trim();
    const email = String(body.email || '').trim();
    const phone = normalizePhone(body.phone);
    const tierId = String(body.tierId || '').trim();
    const holder = String(body.holder || '').trim().slice(0, 80);
    const requestedSeatIds = [...new Set((Array.isArray(body.seatIds) ? body.seatIds : []).map((s) => String(s)))];
    const requestedQty = Number(body.quantity);
    const gatewayConfig = getPaymentConfig();
    const gatewayConfigured = gatewayConfig.configured;

    const basic = validateContact({ name, email, phone });
    if (!tierId) basic.push('Select a ticket tier');
    if (basic.length) return res.status(400).json({ error: basic.join('. ') });

    const result = mutate((db) => {
      cleanupExpired(db);
      const event = db.events.find((e) => e.id === req.params.id);
      if (!event) return { status: 404, error: 'Event not found' };
      const tier = event.tiers.find((t) => t.id === tierId);
      if (!tier) return { status: 400, error: 'Select a valid ticket tier' };
      const seated = isSeatedTier(tier);
      const index = seatIndex(event);
      let quantity = requestedQty;
      let seats = [];
      let holderUsed = null;
      let releaseHolderSeats = [];

      if (seated) {
        if (!holder) return { status: 400, error: 'A seat session is required to book seated tickets.' };
        if (requestedSeatIds.length < 1) return { status: 400, error: 'Select at least one seat on the seating map.' };
        if (requestedSeatIds.length > 10) return { status: 400, error: 'You can book up to 10 seats at a time.' };
        const nowMs = Date.now();
        const holds = (db.seatHolds || []).filter(
          (h) => h.eventId === event.id && h.holder === holder && new Date(h.expiresAt).getTime() > nowMs
        );
        const heldIds = new Set(holds.map((h) => h.seatId));
        for (const seatId of requestedSeatIds) {
          const seat = index.get(seatId);
          if (!seat || seat.tierId !== tier.id) {
            return { status: 400, error: 'One or more selected seats are not valid for this ticket tier.' };
          }
          if (!heldIds.has(seatId)) {
            return { status: 409, code: 'hold_expired', error: 'Your seat selection expired. Please reselect your seats.' };
          }
        }
        const blocked = blockedSeats(db, event.id, nowMs);
        for (const seatId of requestedSeatIds) {
          const blocker = blocked.get(seatId);
          if (blocker && !(blocker.status === 'held' && blocker.holder === holder)) {
            return {
              status: 409,
              code: 'seat_unavailable',
              error: `Seat ${index.get(seatId).label} is no longer available. Please pick another seat.`,
              conflicts: [seatId],
            };
          }
        }
        seats = requestedSeatIds.map((seatId) => {
          const s = index.get(seatId);
          return { id: s.id, label: s.label };
        });
        quantity = seats.length;
        holderUsed = holder;
        releaseHolderSeats = requestedSeatIds;
      } else {
        if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10) {
          return { status: 400, error: 'Quantity must be between 1 and 10' };
        }
        const capacity = tierCapacity(tier);
        const committed = tierCommitted(db, event.id, tier.id);
        const remaining = capacity - committed;
        if (remaining < quantity) {
          return {
            status: 409,
            error: remaining === 0 ? `"${tier.name}" is sold out` : `Only ${remaining} ticket(s) left for "${tier.name}"`,
          };
        }
      }

      const total = Math.round(tier.price * quantity * 100) / 100;
      const method = body.methodId ? methodById(String(body.methodId)) : null;

      if (total > 0 && gatewayConfigured) {
        if (!method) {
          return { status: 400, error: 'Choose a payment method (Google Pay, Paytm, RuPay or card).' };
        }
        if (Math.round(total * 100) < 100) {
          return { status: 400, error: 'Razorpay requires a minimum payment of ₹1.' };
        }
        const payment = {
          status: 'pending',
          provider: 'razorpay',
          methodId: method.id,
          methodLabel: method.label,
          orderId: null,
          paymentId: null,
          amount: total,
          currency: 'INR',
        };
        const booking = createPendingBooking(db, event, tier, {
          name,
          email,
          phone,
          quantity,
          payment,
          seats,
          holder: holderUsed,
        });
        if (holderUsed) releaseSeatHolds(db, event.id, { seatIds: releaseHolderSeats, holder: holderUsed });
        return { status: 201, booking, paymentRequired: true, method, eventId: event.id };
      }

      let payment;
      if (total <= 0) {
        payment = { status: 'free', provider: null, methodId: null, methodLabel: 'Free ticket' };
      } else {
        payment = {
          status: 'pay_at_venue',
          provider: null,
          methodId: method ? method.id : null,
          methodLabel: method ? method.label : null,
          note: 'Online payment is not enabled yet — pay at the venue counter.',
        };
      }
      const booking = createConfirmedBooking(db, event, tier, {
        name,
        email,
        phone,
        quantity,
        payment,
        seats,
        holder: holderUsed,
      });
      if (holderUsed) releaseSeatHolds(db, event.id, { seatIds: releaseHolderSeats, holder: holderUsed });
      return { status: 201, booking };
    });

    if (result.error) {
      return res
        .status(result.status || 400)
        .json({ error: result.error, ...(result.code ? { code: result.code } : {}), ...(result.conflicts ? { conflicts: result.conflicts } : {}) });
    }

    if (result.paymentRequired) {
      const booking = result.booking;
      const amountPaise = Math.round(booking.total * 100);
      try {
        const order = await createRazorpayOrder({
          amountPaise,
          receipt: `GP-${booking.ref}`.slice(0, 40),
          notes: {
            bookingRef: booking.ref,
            eventId: booking.eventId,
            tierId: booking.tierId,
            quantity: String(booking.quantity),
            methodId: result.method.id,
            ...(booking.seats?.length ? { seats: booking.seats.map((s) => s.label).join(',') } : {}),
          },
        });
        const saved = mutate((db) => {
          const b = db.bookings.find((x) => x.id === booking.id);
          if (!b) return null;
          b.payment.orderId = order.id;
          b.payment.orderReceipt = order.receipt || null;
          return b;
        });
        if (!saved) {
          return res.status(500).json({ error: 'Booking could not be prepared for payment.' });
        }
        const db = readDb();
        return res.status(201).json({
          booking: await serializeBooking(db, saved),
          payment: {
            required: true,
            provider: 'razorpay',
            keyId: gatewayConfig.keyId,
            methodId: result.method.id,
            methodLabel: result.method.label,
            order: { id: order.id, amount: order.amount, currency: order.currency, receipt: order.receipt },
          },
        });
      } catch (err) {
        mutate((db) => {
          const b = db.bookings.find((x) => x.id === booking.id);
          if (b && b.status === 'pending_payment') {
            b.status = 'cancelled';
            b.payment.status = 'failed';
            b.payment.failedAt = new Date().toISOString();
            b.payment.error = err.message;
            b.seatsHeldUntil = null;
          }
        });
        return res.status(err.status || 502).json({
          error: `Could not start the payment gateway: ${err.message}`,
          code: err.code || 'razorpay_error',
        });
      }
    }

    await deliverWhatsAppForBooking(result.booking.id);
    const db = readDb();
    const saved = db.bookings.find((b) => b.id === result.booking.id) || result.booking;
    res.status(201).json({ booking: await serializeBooking(db, saved) });
  });

  app.get('/api/bookings/:ref', async (req, res) => {
    const db = readCleanDb();
    const booking = db.bookings.find((b) => b.ref.toUpperCase() === String(req.params.ref || '').trim().toUpperCase());
    if (!booking) return res.status(404).json({ error: 'Booking not found' });
    res.json({ booking: await serializeBooking(db, booking) });
  });

  app.post('/api/bookings/:ref/pay', async (req, res) => {
    const ref = String(req.params.ref || '').trim().toUpperCase();
    const config = getPaymentConfig();
    if (!config.configured) {
      return res.status(503).json({
        error: 'Online payments are not enabled yet.',
        code: 'payment_not_configured',
        requiredEnv: REQUIRED_PAYMENT_ENV,
      });
    }
    const db = readCleanDb();
    const booking = db.bookings.find((b) => b.ref.toUpperCase() === ref);
    if (!booking) return res.status(404).json({ error: 'Booking not found' });
    if (booking.status === 'confirmed' || booking.payment?.status === 'paid') {
      return res.json({ booking: await serializeBooking(db, booking), alreadyPaid: true });
    }
    if (booking.status === 'expired' || booking.status === 'cancelled') {
      return res.status(409).json({
        error: 'This reservation has expired and its seats were released. Please book again.',
        code: 'booking_expired',
      });
    }
    if (booking.status !== 'pending_payment') {
      return res.status(409).json({ error: 'This booking does not need online payment.', code: 'not_payable' });
    }
    const method = methodById(String(req.body?.methodId || booking.payment?.methodId || '').trim());
    if (!method) return res.status(400).json({ error: 'Select a payment method (Google Pay, Paytm, RuPay or card).' });
    const amountPaise = Math.round(booking.total * 100);
    if (amountPaise < 100) return res.status(400).json({ error: 'Razorpay requires a minimum payment of ₹1.' });

    let order = booking.payment?.orderId
      ? {
          id: booking.payment.orderId,
          amount: booking.payment.amountPaise || amountPaise,
          currency: 'INR',
          receipt: booking.payment.orderReceipt || null,
        }
      : null;
    try {
      if (!order) {
        const created = await createRazorpayOrder({
          amountPaise,
          receipt: `GP-${booking.ref}`.slice(0, 40),
          notes: {
            bookingRef: booking.ref,
            eventId: booking.eventId,
            tierId: booking.tierId,
            quantity: String(booking.quantity),
            methodId: method.id,
          },
        });
        order = { id: created.id, amount: created.amount, currency: created.currency, receipt: created.receipt };
        mutate((d) => {
          const b = d.bookings.find((x) => x.id === booking.id);
          if (b) {
            b.payment.orderId = order.id;
            b.payment.orderReceipt = order.receipt || null;
            b.payment.amountPaise = order.amount;
            b.payment.methodId = method.id;
            b.payment.methodLabel = method.label;
          }
        });
      } else {
        mutate((d) => {
          const b = d.bookings.find((x) => x.id === booking.id);
          if (b) {
            b.payment.methodId = method.id;
            b.payment.methodLabel = method.label;
          }
        });
      }
    } catch (err) {
      return res.status(err.status || 502).json({ error: err.message, code: err.code || 'razorpay_error' });
    }
    const freshDb = readDb();
    const fresh = freshDb.bookings.find((b) => b.id === booking.id);
    res.json({
      booking: await serializeBooking(freshDb, fresh),
      payment: {
        required: true,
        provider: 'razorpay',
        keyId: config.keyId,
        methodId: method.id,
        methodLabel: method.label,
        order,
      },
    });
  });

  app.post('/api/bookings/:ref/cancel', async (req, res) => {
    const ref = String(req.params.ref || '').trim().toUpperCase();
    const result = mutate((db) => {
      cleanupExpired(db);
      const booking = db.bookings.find((b) => b.ref.toUpperCase() === ref);
      if (!booking) return { status: 404, error: 'Booking not found' };
      if (booking.status === 'confirmed' || booking.payment?.status === 'paid') {
        return { status: 409, error: 'Paid bookings cannot be cancelled online. Please contact support.' };
      }
      if (!['pending_payment', 'expired'].includes(booking.status)) {
        return { status: 409, error: 'This booking is already cancelled.' };
      }
      const wasPending = booking.status === 'pending_payment';
      booking.status = 'cancelled';
      if (wasPending) booking.payment.status = 'cancelled';
      booking.payment.cancelledAt = new Date().toISOString();
      booking.seatsHeldUntil = null;
      if (booking.holder && booking.seats?.length) {
        releaseSeatHolds(db, booking.eventId, {
          holder: booking.holder,
          seatIds: booking.seats.map((s) => s.id),
        });
      }
      return { status: 200, booking };
    });
    if (result.error) return res.status(result.status).json({ error: result.error });
    const db = readDb();
    res.json({ booking: await serializeBooking(db, result.booking) });
  });

  app.get('/api/tickets/:token', async (req, res) => {
    const db = readDb();
    const ticket = db.tickets.find((t) => tokenMatches(t, req.params.token));
    if (!ticket) return res.status(404).json({ error: 'Pass not found' });
    res.json({ ticket: await serializeTicket(db, ticket) });
  });

  // ---- Public: payments (Razorpay — UPI / Google Pay / Paytm / RuPay & cards, INR) ----
  app.get('/api/payments/config', (_req, res) => {
    const { provider, currency, configured, keyId, methods, requiredEnv } = getPaymentConfig();
    res.json({ provider, currency, configured, keyId, methods, requiredEnv });
  });

  app.get('/api/whatsapp/config', (_req, res) => {
    res.json({ whatsapp: getWhatsAppConfig() });
  });

  // Legacy order endpoint (kept for API compatibility; booking flow creates the order via /bookings).
  app.post('/api/payments/order', async (req, res) => {
    const body = req.body || {};
    const eventId = String(body.eventId || '').trim();
    const tierId = String(body.tierId || '').trim();
    const name = String(body.name || '').trim();
    const email = String(body.email || '').trim();
    const quantity = Number(body.quantity);
    const method = methodById(String(body.methodId || '').trim());

    const errors = [];
    if (name.length < 2 || name.length > 80) errors.push('Full name must be 2–80 characters');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 160) errors.push('A valid email is required');
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10) errors.push('Quantity must be between 1 and 10');
    if (!method) errors.push('Select a payment method (Google Pay, Paytm, RuPay or card)');
    if (errors.length) return res.status(400).json({ error: errors.join('. ') });

    const config = getPaymentConfig();
    if (!config.configured) {
      return res.status(503).json({
        error:
          'Online payments are not enabled yet. Add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in Settings → Environment variables to enable Google Pay, Paytm, RuPay and card payments.',
        code: 'payment_not_configured',
        requiredEnv: REQUIRED_PAYMENT_ENV,
      });
    }

    const db = readCleanDb();
    const event = db.events.find((e) => e.id === eventId);
    if (!event) return res.status(404).json({ error: 'Event not found' });
    const tier = event.tiers.find((t) => t.id === tierId);
    if (!tier) return res.status(400).json({ error: 'Select a valid ticket tier' });
    if (isSeatedTier(tier)) {
      return res.status(400).json({ error: 'Seated tickets must be booked with selected seats.' });
    }
    const remaining = tierCapacity(tier) - tierCommitted(db, event.id, tier.id);
    if (remaining < quantity) {
      return res.status(409).json({
        error: remaining === 0 ? `"${tier.name}" is sold out` : `Only ${remaining} ticket(s) left for "${tier.name}"`,
      });
    }
    const amountPaise = Math.round(tier.price * quantity * 100);
    if (amountPaise <= 0) return res.status(400).json({ error: 'This ticket is free — no online payment is needed.' });
    if (amountPaise < 100) return res.status(400).json({ error: 'Razorpay requires a minimum payment of ₹1.' });

    const receipt = `GPR-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    try {
      const order = await createRazorpayOrder({
        amountPaise,
        receipt,
        notes: { eventId: event.id, tierId: tier.id, quantity: String(quantity), methodId: method.id },
      });
      res.status(201).json({
        order: { id: order.id, amount: order.amount, currency: order.currency, receipt: order.receipt },
        keyId: config.keyId,
        provider: 'razorpay',
        methodId: method.id,
      });
    } catch (err) {
      res.status(err.status || 502).json({ error: err.message, code: err.code || 'razorpay_error' });
    }
  });

  // Verify payment for an existing pending booking, then issue QR passes and send them on WhatsApp.
  app.post('/api/payments/verify', async (req, res) => {
    const body = req.body || {};
    const bookingRef = String(body.bookingRef || '').trim().toUpperCase();
    const orderId = String(body.razorpay_order_id || '').trim();
    const paymentId = String(body.razorpay_payment_id || '').trim();
    const signature = String(body.razorpay_signature || '').trim();

    const config = getPaymentConfig();
    if (!config.configured) {
      return res.status(503).json({
        error: 'Online payments are not enabled yet.',
        code: 'payment_not_configured',
        requiredEnv: REQUIRED_PAYMENT_ENV,
      });
    }
    if (!bookingRef || !orderId || !paymentId || !signature) {
      return res.status(400).json({ error: 'Payment response is incomplete.', code: 'invalid_payment_response' });
    }
    const signatureOk = verifyPaymentSignature({
      orderId,
      paymentId,
      signature,
      secret: String(process.env.RAZORPAY_KEY_SECRET || '').trim(),
    });
    if (!signatureOk) {
      return res.status(400).json({
        error: 'Payment signature verification failed. No tickets were issued.',
        code: 'invalid_signature',
      });
    }

    const existingDb = readDb();
    const alreadyPaid = existingDb.bookings.find((b) => b.payment?.paymentId === paymentId);
    if (alreadyPaid) {
      return res.json({ booking: await serializeBooking(existingDb, alreadyPaid), alreadyProcessed: true });
    }
    const existing = existingDb.bookings.find((b) => b.ref.toUpperCase() === bookingRef);
    if (!existing) return res.status(404).json({ error: 'Booking not found' });
    if (existing.payment?.orderId !== orderId) {
      return res.status(400).json({ error: 'The payment does not belong to this booking.', code: 'order_mismatch' });
    }
    if (existing.status === 'confirmed' && existing.payment?.status === 'paid') {
      return res.json({ booking: await serializeBooking(existingDb, existing), alreadyProcessed: true });
    }

    let payment;
    try {
      payment = await fetchRazorpayPayment(paymentId);
    } catch (err) {
      return res.status(err.status || 502).json({ error: err.message, code: err.code || 'razorpay_error' });
    }
    if (payment?.order_id !== orderId) {
      return res.status(400).json({ error: 'The payment does not belong to this order.', code: 'order_mismatch' });
    }
    if (!['captured', 'authorized'].includes(payment?.status)) {
      return res
        .status(400)
        .json({ error: `Payment is not complete (status: ${payment?.status || 'unknown'}).`, code: 'payment_incomplete' });
    }

    const result = mutate((db) => {
      cleanupExpired(db);
      const booking = db.bookings.find((b) => b.ref.toUpperCase() === bookingRef);
      if (!booking) return { status: 404, error: 'Booking not found' };
      if (booking.payment?.paymentId === paymentId) return { status: 200, booking, duplicate: true };
      if (booking.payment?.orderId !== orderId) {
        return { status: 400, error: 'The payment does not belong to this booking.', code: 'order_mismatch' };
      }
      if (booking.status === 'confirmed' && booking.payment?.status === 'paid') {
        return { status: 200, booking, duplicate: true };
      }
      if (!['pending_payment', 'expired'].includes(booking.status)) {
        return { status: 409, error: 'This booking is no longer awaiting payment.', code: 'booking_cancelled' };
      }
      const event = db.events.find((e) => e.id === booking.eventId);
      if (!event) return { status: 404, error: 'Event not found' };
      const tier = event.tiers.find((t) => t.id === booking.tierId);
      if (!tier) return { status: 400, error: 'Ticket tier no longer exists' };
      const expectedAmount = Math.round(tier.price * booking.quantity * 100);
      if (payment.amount !== expectedAmount) {
        return { status: 400, error: 'The paid amount does not match the ticket total.', code: 'amount_mismatch' };
      }
      const nowMs = Date.now();
      if (isSeatedTier(tier)) {
        const index = seatIndex(event);
        const seatIds = (booking.seats || []).map((s) => s.id);
        if (!seatIds.length) {
          return { status: 400, error: 'Seated booking has no seats to confirm.', code: 'missing_seats' };
        }
        const conflict = new Set();
        for (const t of db.tickets) {
          if (t.eventId === event.id && t.seatId && seatIds.includes(t.seatId)) conflict.add(t.seatId);
        }
        for (const other of db.bookings) {
          if (other.id === booking.id || other.eventId !== event.id || other.status !== 'pending_payment') continue;
          if (!other.seatsHeldUntil || new Date(other.seatsHeldUntil).getTime() <= nowMs) continue;
          for (const s of other.seats || []) if (seatIds.includes(s.id)) conflict.add(s.id);
        }
        for (const hold of db.seatHolds || []) {
          if (hold.eventId !== event.id || hold.holder === booking.holder) continue;
          if (new Date(hold.expiresAt).getTime() <= nowMs) continue;
          if (seatIds.includes(hold.seatId)) conflict.add(hold.seatId);
        }
        for (const seatId of seatIds) {
          const seat = index.get(seatId);
          if (!seat || seat.tierId !== tier.id) conflict.add(seatId);
        }
        if (conflict.size) {
          return {
            status: 409,
            code: 'seats_unavailable',
            error: `Your seat hold expired and the selected seats were taken. Payment ${paymentId} was received — contact support with this payment ID.`,
          };
        }
      } else {
        let committed = tierSold(db, event.id, tier.id);
        for (const other of db.bookings) {
          if (other.id === booking.id || other.eventId !== event.id || other.tierId !== tier.id) continue;
          if (other.status !== 'pending_payment') continue;
          if (!other.seatsHeldUntil || new Date(other.seatsHeldUntil).getTime() <= nowMs) continue;
          committed += Number(other.quantity) || 0;
        }
        if (tierCapacity(tier) - committed < booking.quantity) {
          return {
            status: 409,
            code: 'sold_out',
            error: `Those tickets were just sold out. Payment ${paymentId} was received — contact support with this payment ID.`,
          };
        }
      }
      booking.status = 'confirmed';
      booking.seatsHeldUntil = null;
      booking.payment = {
        status: 'paid',
        provider: 'razorpay',
        methodId: booking.payment?.methodId || null,
        methodLabel: booking.payment?.methodLabel || 'Payment gateway',
        orderId,
        paymentId,
        amount: booking.total,
        currency: 'INR',
        paidAt: new Date().toISOString(),
      };
      createTicketsForBooking(db, booking, event, tier);
      if (booking.holder && booking.seats?.length) {
        releaseSeatHolds(db, event.id, { holder: booking.holder, seatIds: booking.seats.map((s) => s.id) });
      }
      return { status: 200, booking };
    });

    if (result.error) {
      return res
        .status(result.status || 400)
        .json({ error: result.error, ...(result.code ? { code: result.code } : {}) });
    }
    if (!result.duplicate) await deliverWhatsAppForBooking(result.booking.id);
    const db = readDb();
    const fresh = db.bookings.find((b) => b.id === result.booking.id) || result.booking;
    res.json({
      booking: await serializeBooking(db, fresh),
      ...(result.duplicate ? { alreadyProcessed: true } : {}),
    });
  });

  // ---- Admin auth ----
  app.post('/api/admin/login', (req, res) => {
    const passcode = String(req.body?.passcode || '');
    if (!passcode || !safeEqual(passcode, ADMIN_PASSCODE)) {
      return res.status(401).json({ error: 'Incorrect passcode' });
    }
    res.json({ ok: true });
  });

  // ---- Admin: events CRUD ----
  app.get('/api/admin/events', requireAdmin, (_req, res) => {
    const db = readCleanDb();
    const events = db.events
      .map((e) => adminEvent(db, e))
      .sort((a, b) => new Date(a.date) - new Date(b.date));
    res.json({ events });
  });

  app.post('/api/admin/events', requireAdmin, (req, res) => {
    const { errors, value } = validateEventInput(req.body || {});
    if (errors.length) return res.status(400).json({ error: errors.join('. ') });
    const now = new Date().toISOString();
    const event = { id: newId('evt'), ...value, createdAt: now, updatedAt: now };
    mutate((db) => db.events.push(event));
    res.status(201).json({ event: adminEvent(readDb(), event) });
  });

  app.put('/api/admin/events/:id', requireAdmin, (req, res) => {
    const { errors, value } = validateEventInput(req.body || {});
    if (errors.length) return res.status(400).json({ error: errors.join('. ') });
    const db = readCleanDb();
    const existing = db.events.find((e) => e.id === req.params.id);
    if (!existing) return res.status(404).json({ error: 'Event not found' });

    const newEvent = { ...existing, ...value };
    const newIndex = seatIndex(newEvent);
    const soldSeat = db.tickets.find(
      (t) => t.eventId === existing.id && t.seatId && !newIndex.has(t.seatId)
    );
    if (soldSeat) {
      return res.status(400).json({
        error: `Cannot change the seating layout because seat ${soldSeat.seatLabel || soldSeat.seatId} is already sold.`,
      });
    }
    const pendingSeat = db.bookings.find(
      (b) =>
        b.eventId === existing.id &&
        b.status === 'pending_payment' &&
        b.seats?.some((s) => !newIndex.has(s.id))
    );
    if (pendingSeat) {
      return res.status(400).json({
        error: `Cannot change the seating layout while booking ${pendingSeat.ref} is awaiting payment.`,
      });
    }
    for (const tier of value.tiers) {
      const capacity = tierCapacity(tier);
      const committed = tierCommitted(db, existing.id, tier.id);
      const sold = tierSold(db, existing.id, tier.id);
      if (capacity < sold) {
        return res.status(400).json({
          error: `"${tier.name}" already has ${sold} tickets sold; capacity cannot be lower than that`,
        });
      }
      if (capacity < committed) {
        return res.status(400).json({
          error: `"${tier.name}" has ${committed - sold} pending payment(s); capacity cannot be lower than ${committed}`,
        });
      }
    }
    const removedSold = existing.tiers.filter(
      (t) => !value.tiers.some((nt) => nt.id === t.id) && tierSold(db, existing.id, t.id) > 0
    );
    if (removedSold.length) {
      return res.status(400).json({
        error: `Cannot remove tier "${removedSold[0].name}" because tickets have already been sold for it`,
      });
    }

    mutate((d) => {
      const ev = d.events.find((e) => e.id === req.params.id);
      Object.assign(ev, value, { updatedAt: new Date().toISOString() });
    });
    const fresh = readDb();
    res.json({ event: adminEvent(fresh, fresh.events.find((e) => e.id === req.params.id)) });
  });

  app.delete('/api/admin/events/:id', requireAdmin, (req, res) => {
    const db = readDb();
    const exists = db.events.some((e) => e.id === req.params.id);
    if (!exists) return res.status(404).json({ error: 'Event not found' });
    mutate((d) => {
      d.events = d.events.filter((e) => e.id !== req.params.id);
      const bookingIds = new Set(d.bookings.filter((b) => b.eventId === req.params.id).map((b) => b.id));
      d.bookings = d.bookings.filter((b) => b.eventId !== req.params.id);
      d.tickets = d.tickets.filter((t) => t.eventId !== req.params.id && !bookingIds.has(t.bookingId));
      d.seatHolds = (d.seatHolds || []).filter((h) => h.eventId !== req.params.id);
    });
    res.json({ ok: true });
  });

  app.get('/api/admin/events/:id/bookings', requireAdmin, async (req, res) => {
    const db = readCleanDb();
    const event = db.events.find((e) => e.id === req.params.id);
    if (!event) return res.status(404).json({ error: 'Event not found' });
    const bookings = db.bookings
      .filter((b) => b.eventId === event.id)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    res.json({
      event: adminEvent(db, event),
      bookings: await Promise.all(bookings.map((b) => serializeBooking(db, b))),
    });
  });

  // ---- Gate scan ----
  app.post('/api/gate/scan', requireAdmin, (req, res) => {
    const rawCode = String(req.body?.code || '');
    const eventId = String(req.body?.eventId || '').trim();
    if (!normalizeCode(rawCode)) {
      return res.status(400).json({ status: 'invalid', error: 'Enter or scan a pass code' });
    }

    const result = mutate((db) => {
      const ticket = db.tickets.find((t) => tokenMatches(t, rawCode));
      if (!ticket) {
        return {
          httpStatus: 404,
          body: { status: 'invalid', error: 'This pass code is not valid for any booking.' },
        };
      }
      const event = db.events.find((e) => e.id === ticket.eventId);
      const tier = event?.tiers.find((t) => t.id === ticket.tierId);
      const base = {
        ticket: {
          token: ticket.token,
          holder: ticket.holder,
          seatLabel: ticket.seatLabel || null,
          scannedAt: ticket.scannedAt,
          scannedBy: ticket.scannedBy,
        },
        event: event ? { id: event.id, title: event.title, venue: event.venue, date: event.date } : null,
        tier: tier ? { id: tier.id, name: tier.name } : null,
      };
      if (eventId && ticket.eventId !== eventId) {
        return {
          httpStatus: 200,
          body: {
            status: 'wrong_event',
            ...base,
            error: `Pass is for "${event?.title || 'another event'}", not the event selected for this gate.`,
          },
        };
      }
      if (ticket.scannedAt) {
        return {
          httpStatus: 200,
          body: { status: 'duplicate', ...base, error: 'This pass has already been scanned at the gate.' },
        };
      }
      ticket.scannedAt = new Date().toISOString();
      ticket.scannedBy = 'gate';
      return { httpStatus: 200, body: { status: 'valid', ...base, ticket: { ...base.ticket, scannedAt: ticket.scannedAt } } };
    });

    res.status(result.httpStatus).json(result.body);
  });

  app.get('/api/admin/events/:id/scans', requireAdmin, (req, res) => {
    const db = readDb();
    const event = db.events.find((e) => e.id === req.params.id);
    if (!event) return res.status(404).json({ error: 'Event not found' });
    const scans = db.tickets
      .filter((t) => t.eventId === event.id && t.scannedAt)
      .sort((a, b) => new Date(b.scannedAt) - new Date(a.scannedAt))
      .map((t) => ({
        token: t.token,
        holder: t.holder,
        seatLabel: t.seatLabel || null,
        tierName: event.tiers.find((x) => x.id === t.tierId)?.name || '',
        scannedAt: t.scannedAt,
      }));
    res.json({ scans, total: db.tickets.filter((t) => t.eventId === event.id).length });
  });

  // ---- Static client ----
  const distDir = path.resolve(process.cwd(), 'dist');
  if (fs.existsSync(path.join(distDir, 'index.html'))) {
    app.use(express.static(distDir));
    app.use((req, res, next) => {
      if (req.method !== 'GET' || req.path.startsWith('/api/')) return next();
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

  // Error handler (Express 5 forwards rejected promises here)
  app.use((err, _req, res, _next) => {
    console.error(err);
    res.status(500).json({ error: 'Something went wrong' });
  });

  return app;
}
