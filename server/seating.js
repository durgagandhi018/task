import crypto from 'node:crypto';

const DEFAULT_HOLD_SECONDS = 600; // 10 minutes
export const MAX_SEATS_PER_BOOKING = 10;
export const MAX_SEATS_PER_TIER = 1000;

export function holdTtlMs() {
  const raw = Number(process.env.SEAT_HOLD_SECONDS);
  const seconds = Number.isFinite(raw) && raw >= 20 && raw <= 7200 ? raw : DEFAULT_HOLD_SECONDS;
  return seconds * 1000;
}

export function holdTtlSeconds() {
  return Math.floor(holdTtlMs() / 1000);
}

export function normalizeSeating(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rows = Number(raw.rows);
  const seatsPerRow = Number(raw.seatsPerRow);
  if (!Number.isInteger(rows) || !Number.isInteger(seatsPerRow)) return null;
  if (rows < 1 || rows > 50 || seatsPerRow < 1 || seatsPerRow > 50) return null;
  if (rows * seatsPerRow > MAX_SEATS_PER_TIER) return null;
  return { rows, seatsPerRow };
}

export function tierSeating(tier) {
  return normalizeSeating(tier?.seating);
}

export function tierCapacity(tier) {
  const seating = tierSeating(tier);
  return seating ? seating.rows * seating.seatsPerRow : Number(tier?.quantity) || 0;
}

export function rowLabel(index) {
  let n = index;
  let label = '';
  do {
    label = String.fromCharCode(65 + (n % 26)) + label;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return label;
}

export function seatIdFor(tierId, rowIndex, seatNumber) {
  return `${tierId}:R${rowIndex + 1}:S${seatNumber}`;
}

export function rowsForTier(tier) {
  const seating = tierSeating(tier);
  if (!seating) return [];
  const rows = [];
  for (let r = 0; r < seating.rows; r += 1) {
    const label = rowLabel(r);
    const seats = [];
    for (let n = 1; n <= seating.seatsPerRow; n += 1) {
      seats.push({
        id: seatIdFor(tier.id, r, n),
        label: `${label}${n}`,
        row: label,
        number: n,
        tierId: tier.id,
        tierName: tier.name,
        price: tier.price,
      });
    }
    rows.push({ label, seats });
  }
  return rows;
}

export function seatIndex(event) {
  const map = new Map();
  for (const tier of event.tiers || []) {
    for (const row of rowsForTier(tier)) {
      for (const seat of row.seats) map.set(seat.id, seat);
    }
  }
  return map;
}

export function isSeatedTier(tier) {
  return Boolean(tierSeating(tier));
}

export function isSeatedEvent(event) {
  return (event.tiers || []).some(isSeatedTier);
}

export function eventSeatIds(event) {
  return new Set(seatIndex(event).keys());
}

// Expire timed-out holds and unpaid bookings. Returns true if the db changed.
export function cleanupExpired(db, nowMs = Date.now()) {
  let changed = false;
  const nowIso = new Date(nowMs).toISOString();

  if (Array.isArray(db.seatHolds) && db.seatHolds.length) {
    const before = db.seatHolds.length;
    db.seatHolds = db.seatHolds.filter((h) => new Date(h.expiresAt).getTime() > nowMs);
    if (db.seatHolds.length !== before) changed = true;
  }

  for (const booking of db.bookings || []) {
    if (
      booking.status === 'pending_payment' &&
      booking.payment?.status === 'pending' &&
      booking.seatsHeldUntil &&
      new Date(booking.seatsHeldUntil).getTime() <= nowMs
    ) {
      booking.status = 'expired';
      booking.payment.status = 'expired';
      booking.payment.expiredAt = nowIso;
      changed = true;
    }
  }
  return changed;
}

// Map of seatId -> blocker info (sold, pending booking reservation, or temporary hold).
export function blockedSeats(db, eventId, nowMs = Date.now()) {
  const blocked = new Map();
  for (const ticket of db.tickets || []) {
    if (ticket.eventId === eventId && ticket.seatId) {
      blocked.set(ticket.seatId, { status: 'sold' });
    }
  }
  for (const booking of db.bookings || []) {
    if (booking.eventId !== eventId || booking.status !== 'pending_payment') continue;
    if (!booking.seatsHeldUntil || new Date(booking.seatsHeldUntil).getTime() <= nowMs) continue;
    for (const seatId of booking.seats || []) {
      if (!blocked.has(seatId)) {
        blocked.set(seatId, {
          status: 'reserved',
          bookingRef: booking.ref,
          holder: booking.holder || null,
          expiresAt: booking.seatsHeldUntil,
        });
      }
    }
  }
  for (const hold of db.seatHolds || []) {
    if (hold.eventId !== eventId) continue;
    if (new Date(hold.expiresAt).getTime() <= nowMs) continue;
    if (blocked.has(hold.seatId)) continue;
    blocked.set(hold.seatId, {
      status: 'held',
      holder: hold.holder,
      expiresAt: hold.expiresAt,
    });
  }
  return blocked;
}

export function holderHolds(db, eventId, holder) {
  const nowMs = Date.now();
  return (db.seatHolds || []).filter(
    (h) => h.eventId === eventId && h.holder === holder && new Date(h.expiresAt).getTime() > nowMs
  );
}

export function seatMapForEvent(db, event, holder = '') {
  cleanupExpired(db);
  const nowMs = Date.now();
  if (!isSeatedEvent(event)) {
    return { seated: false, holdTtlSeconds: holdTtlSeconds(), tiers: [], holderExpiresAt: null };
  }
  const blocked = blockedSeats(db, event.id, nowMs);
  const mine = new Set(holderHolds(db, event.id, holder).map((h) => h.seatId));
  let holderExpiresAt = null;
  for (const hold of holderHolds(db, event.id, holder)) {
    if (!holderExpiresAt || new Date(hold.expiresAt) > new Date(holderExpiresAt)) holderExpiresAt = hold.expiresAt;
  }

  const tickets = db.tickets.filter((t) => t.eventId === event.id);
  const tiers = [];
  for (const tier of event.tiers) {
    if (!isSeatedTier(tier)) continue;
    const rows = rowsForTier(tier).map((row) => ({
      label: row.label,
      seats: row.seats.map((seat) => {
        const blocker = blocked.get(seat.id);
        let status = 'available';
        if (blocker?.status === 'sold') status = 'sold';
        else if (blocker?.status === 'reserved') status = 'reserved';
        else if (blocker?.status === 'held') status = mine.has(seat.id) ? 'mine' : 'held';
        return {
          id: seat.id,
          label: seat.label,
          row: seat.row,
          number: seat.number,
          tierId: seat.tierId,
          status,
        };
      }),
    }));
    const sold = tickets.filter((t) => t.tierId === tier.id).length;
    tiers.push({
      id: tier.id,
      name: tier.name,
      price: tier.price,
      rows,
      capacity: tierCapacity(tier),
      sold,
    });
  }

  return { seated: true, holdTtlSeconds: holdTtlSeconds(), tiers, holderExpiresAt };
}

// Set the holder's active seat selection for an event. All seats must be free (or already held by holder)
// and belong to a single seated tier.
export function setSeatHolds(db, event, { seatIds, holder }) {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  cleanupExpired(db, nowMs);

  if (!holder || typeof holder !== 'string' || holder.length > 80) {
    return { status: 400, error: 'A valid seat session is required.' };
  }
  const unique = [...new Set((Array.isArray(seatIds) ? seatIds : []).map((s) => String(s)))];
  if (unique.length > MAX_SEATS_PER_BOOKING) {
    return { status: 400, error: `You can hold up to ${MAX_SEATS_PER_BOOKING} seats at a time.` };
  }
  if (unique.length === 0) {
    db.seatHolds = (db.seatHolds || []).filter((h) => !(h.eventId === event.id && h.holder === holder));
    return { status: 200, expiresAt: null, seatIds: [] };
  }

  const index = seatIndex(event);
  const tierIds = new Set();
  for (const id of unique) {
    const seat = index.get(id);
    if (!seat) return { status: 400, error: 'One or more selected seats do not exist for this event.' };
    tierIds.add(seat.tierId);
  }
  if (tierIds.size > 1) {
    return { status: 400, error: 'Please choose seats from one ticket tier per booking.' };
  }

  const blocked = blockedSeats(db, event.id, nowMs);
  const own = new Set(holderHolds(db, event.id, holder).map((h) => h.seatId));
  const conflicts = unique.filter((id) => {
    const blocker = blocked.get(id);
    if (!blocker) return false;
    if (blocker.status === 'held' && blocker.holder === holder) return false;
    return !own.has(id);
  });
  if (conflicts.length) {
    const labels = conflicts.map((id) => index.get(id)?.label || id).slice(0, 5);
    return {
      status: 409,
      code: 'seat_unavailable',
      error: `Seat${conflicts.length > 1 ? 's' : ''} ${labels.join(', ')} ${
        conflicts.length > 1 ? 'are' : 'is'
      } no longer available. Please pick another seat.`,
      conflicts,
    };
  }

  const expiresAt = new Date(nowMs + holdTtlMs()).toISOString();
  db.seatHolds = db.seatHolds || [];
  // Replace this holder's previous selection for this event with the new one.
  db.seatHolds = db.seatHolds.filter(
    (h) => !(h.eventId === event.id && h.holder === holder && !unique.includes(h.seatId))
  );
  for (const seatId of unique) {
    const existing = db.seatHolds.find(
      (h) => h.eventId === event.id && h.holder === holder && h.seatId === seatId
    );
    if (existing) existing.expiresAt = expiresAt;
    else
      db.seatHolds.push({
        id: `hold_${crypto.randomBytes(6).toString('hex')}`,
        eventId: event.id,
        seatId,
        holder,
        expiresAt,
        createdAt: nowIso,
      });
  }
  return { status: 200, expiresAt, seatIds: unique };
}

export function releaseSeatHolds(db, eventId, { seatIds, holder }) {
  if (!holder) return;
  const wanted = Array.isArray(seatIds) && seatIds.length ? new Set(seatIds.map(String)) : null;
  db.seatHolds = (db.seatHolds || []).filter((h) => {
    if (h.eventId !== eventId || h.holder !== holder) return true;
    if (!wanted) return false;
    return !wanted.has(h.seatId);
  });
}
