import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import QRCode from 'qrcode';
import { readDb, mutate, newId, uniqueToken, normalizeCode, tokenMatches } from './db.js';
import {
  getPaymentConfig,
  methodById,
  verifyPaymentSignature,
  createRazorpayOrder,
  fetchRazorpayPayment,
  REQUIRED_PAYMENT_ENV,
} from './payments.js';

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

function tierSold(db, eventId, tierId) {
  return db.tickets.filter((t) => t.eventId === eventId && t.tierId === tierId).length;
}

function eventStats(db, ev) {
  const tickets = db.tickets.filter((t) => t.eventId === ev.id);
  const tiers = ev.tiers.map((t) => {
    const sold = ticketCount(tickets, t.id);
    return { ...t, sold, remaining: Math.max(0, t.quantity - sold) };
  });
  const sold = tickets.length;
  const capacity = ev.tiers.reduce((n, t) => n + t.quantity, 0);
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

function ticketCount(tickets, tierId) {
  return tickets.filter((t) => t.tierId === tierId).length;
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
    tiers: stats.tiers,
    sold: stats.sold,
    capacity: stats.capacity,
    remaining: stats.remaining,
    soldOut: stats.soldOut,
  };
}

function adminEvent(db, ev) {
  return { ...publicEvent(db, ev), checkedIn: eventStats(db, ev).checkedIn, revenue: eventStats(db, ev).revenue };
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
    const quantity = Number(t.quantity);
    if (name.length < 2 || name.length > 60) errors.push(`Tier ${i + 1}: name must be 2–60 characters`);
    if (!Number.isFinite(price) || price < 0 || price > 100000) errors.push(`Tier ${i + 1}: price must be 0 or more`);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100000)
      errors.push(`Tier ${i + 1}: quantity must be a whole number of at least 1`);
    tiers.push({
      id: String(t.id || '').trim() || newId('tier'),
      name,
      price: Math.round(price * 100) / 100,
      quantity: Number.isInteger(quantity) ? quantity : 0,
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

async function serializeTicket(db, ticket) {
  const event = db.events.find((e) => e.id === ticket.eventId);
  const tier = event?.tiers.find((t) => t.id === ticket.tierId);
  return {
    id: ticket.id,
    token: ticket.token,
    holder: ticket.holder,
    eventId: ticket.eventId,
    tierId: ticket.tierId,
    scannedAt: ticket.scannedAt,
    scannedBy: ticket.scannedBy,
    qr: await qrFor(ticket.token),
    event: event
      ? { id: event.id, title: event.title, category: event.category, venue: event.venue, date: event.date, theme: event.theme }
      : null,
    tier: tier ? { id: tier.id, name: tier.name, price: tier.price } : null,
  };
}

async function serializeBooking(db, booking) {
  const tickets = db.tickets.filter((t) => t.bookingId === booking.id);
  const event = db.events.find((e) => e.id === booking.eventId);
  return {
    id: booking.id,
    ref: booking.ref,
    name: booking.name,
    email: booking.email,
    quantity: booking.quantity,
    total: booking.total,
    total: booking.total,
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

function createBookingRecord(db, event, tier, { name, email, quantity, payment }) {
  const now = new Date().toISOString();
  let ref = makeRef();
  while (db.bookings.some((b) => b.ref === ref)) ref = makeRef();
  const booking = {
    id: newId('bkg'),
    ref,
    eventId: event.id,
    name,
    email,
    tierId: tier.id,
    quantity,
    total: Math.round(tier.price * quantity * 100) / 100,
    payment,
    createdAt: now,
  };
  db.bookings.push(booking);
  for (let i = 0; i < quantity; i += 1) {
    db.tickets.push({
      id: newId('tkt'),
      token: uniqueToken(db),
      bookingId: booking.id,
      eventId: event.id,
      tierId: tier.id,
      holder: name,
      createdAt: now,
      scannedAt: null,
      scannedBy: null,
    });
  }
  return booking;
}

function makeRef() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  const bytes = crypto.randomBytes(6);
  for (const b of bytes) s += alphabet[b % alphabet.length];
  return `BKG-${s}`;
}

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb' }));

  app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'event-ticket-app' }));

  // ---- Public: events ----
  app.get('/api/events', (_req, res) => {
    const db = readDb();
    const events = db.events
      .map((e) => publicEvent(db, e))
      .sort((a, b) => new Date(a.date) - new Date(b.date));
    res.json({ events, categories: CATEGORIES });
  });

  app.get('/api/events/:id', (req, res) => {
    const db = readDb();
    const event = db.events.find((e) => e.id === req.params.id);
    if (!event) return res.status(404).json({ error: 'Event not found' });
    res.json({ event: publicEvent(db, event) });
  });

  // ---- Public: bookings ----
  app.post('/api/events/:id/bookings', async (req, res) => {
    const body = req.body || {};
    const name = String(body.name || '').trim();
    const email = String(body.email || '').trim();
    const tierId = String(body.tierId || '').trim();
    const quantity = Number(body.quantity);

    const errors = [];
    if (name.length < 2 || name.length > 80) errors.push('Full name must be 2–80 characters');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 160) errors.push('A valid email is required');
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10) errors.push('Quantity must be between 1 and 10');
    if (errors.length) return res.status(400).json({ error: errors.join('. ') });

    const gatewayConfigured = getPaymentConfig().configured;
    const result = mutate((db) => {
      const event = db.events.find((e) => e.id === req.params.id);
      if (!event) return { status: 404, error: 'Event not found' };
      const tier = event.tiers.find((t) => t.id === tierId);
      if (!tier) return { status: 400, error: 'Select a valid ticket tier' };
      const remaining = tier.quantity - tierSold(db, event.id, tier.id);
      if (remaining < quantity) {
        return {
          status: 409,
          error: remaining === 0 ? `"${tier.name}" is sold out` : `Only ${remaining} ticket(s) left for "${tier.name}"`,
        };
      }
      const total = Math.round(tier.price * quantity * 100) / 100;
      let payment;
      if (total <= 0) {
        payment = { status: 'free', provider: null, methodId: null, methodLabel: 'Free ticket' };
      } else if (gatewayConfigured) {
        return {
          status: 402,
          code: 'payment_required',
          error: 'Online payment is required for paid tickets. Choose Google Pay, Paytm, RuPay or card at checkout.',
        };
      } else {
        const method = body.methodId ? methodById(String(body.methodId)) : null;
        payment = {
          status: 'pay_at_venue',
          provider: null,
          methodId: method ? method.id : null,
          methodLabel: method ? method.label : null,
          note: 'Online payment is not enabled yet — pay at the venue counter.',
        };
      }
      const booking = createBookingRecord(db, event, tier, { name, email, quantity, payment });
      return { status: 201, booking };
    });

    if (result.error) return res.status(result.status).json({ error: result.error, ...(result.code ? { code: result.code } : {}) });
    const db = readDb();
    res.status(201).json({ booking: await serializeBooking(db, result.booking) });
  });

  app.get('/api/bookings/:ref', async (req, res) => {
    const db = readDb();
    const booking = db.bookings.find((b) => b.ref.toUpperCase() === String(req.params.ref || '').trim().toUpperCase());
    if (!booking) return res.status(404).json({ error: 'Booking not found' });
    res.json({ booking: await serializeBooking(db, booking) });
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

    const db = readDb();
    const event = db.events.find((e) => e.id === eventId);
    if (!event) return res.status(404).json({ error: 'Event not found' });
    const tier = event.tiers.find((t) => t.id === tierId);
    if (!tier) return res.status(400).json({ error: 'Select a valid ticket tier' });
    const remaining = tier.quantity - tierSold(db, event.id, tier.id);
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

  app.post('/api/payments/verify', async (req, res) => {
    const body = req.body || {};
    const orderId = String(body.razorpay_order_id || '').trim();
    const paymentId = String(body.razorpay_payment_id || '').trim();
    const signature = String(body.razorpay_signature || '').trim();
    const eventId = String(body.eventId || '').trim();
    const tierId = String(body.tierId || '').trim();
    const name = String(body.name || '').trim();
    const email = String(body.email || '').trim();
    const quantity = Number(body.quantity);
    const method = methodById(String(body.methodId || '').trim());

    const config = getPaymentConfig();
    if (!config.configured) {
      return res.status(503).json({
        error: 'Online payments are not enabled yet.',
        code: 'payment_not_configured',
        requiredEnv: REQUIRED_PAYMENT_ENV,
      });
    }
    if (!orderId || !paymentId || !signature) {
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
    if (
      name.length < 2 ||
      name.length > 80 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) ||
      !Number.isInteger(quantity) ||
      quantity < 1 ||
      quantity > 10 ||
      !method
    ) {
      return res.status(400).json({ error: 'Booking details are invalid.' });
    }

    const existingDb = readDb();
    const already = existingDb.bookings.find((b) => b.payment?.paymentId === paymentId);
    if (already) {
      return res.json({ booking: await serializeBooking(existingDb, already), alreadyProcessed: true });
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
      const event = db.events.find((e) => e.id === eventId);
      if (!event) return { status: 404, error: 'Event not found' };
      const tier = event.tiers.find((t) => t.id === tierId);
      if (!tier) return { status: 400, error: 'Select a valid ticket tier' };
      const expectedAmount = Math.round(tier.price * quantity * 100);
      if (payment.amount !== expectedAmount) {
        return { status: 400, error: 'The paid amount does not match the ticket total.', code: 'amount_mismatch' };
      }
      const remaining = tier.quantity - tierSold(db, event.id, tier.id);
      if (remaining < quantity) {
        return {
          status: 409,
          error: `Those tickets were just sold out — keep payment ID ${paymentId} and contact support.`,
        };
      }
      const booking = createBookingRecord(db, event, tier, {
        name,
        email,
        quantity,
        payment: {
          status: 'paid',
          provider: 'razorpay',
          methodId: method.id,
          methodLabel: method.label,
          orderId,
          paymentId,
          amount: Math.round(tier.price * quantity * 100) / 100,
          currency: 'INR',
          paidAt: new Date().toISOString(),
        },
      });
      return { status: 201, booking };
    });

    if (result.error) return res.status(result.status).json({ error: result.error, ...(result.code ? { code: result.code } : {}) });
    const db = readDb();
    res.json({ booking: await serializeBooking(db, result.booking) });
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
    const db = readDb();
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
    const db = readDb();
    const existing = db.events.find((e) => e.id === req.params.id);
    if (!existing) return res.status(404).json({ error: 'Event not found' });

    for (const tier of value.tiers) {
      const sold = tierSold(db, existing.id, tier.id);
      if (tier.quantity < sold) {
        return res.status(400).json({
          error: `"${tier.name}" already has ${sold} tickets sold; quantity cannot be lower than that`,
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
    res.json({ event: adminEvent(readDb(), readDb().events.find((e) => e.id === req.params.id)) });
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
    });
    res.json({ ok: true });
  });

  app.get('/api/admin/events/:id/bookings', requireAdmin, async (req, res) => {
    const db = readDb();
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
