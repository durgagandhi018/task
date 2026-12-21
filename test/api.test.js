import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gatepass-test-'));
process.env.DATA_DIR = tmpDir;
process.env.ADMIN_PASSCODE = 'test-passcode';

const { createApp } = await import('../server/app.js');
const { signPayment, verifyPaymentSignature } = await import('../server/payments.js');

let server;
let base;

before(async () => {
  const app = createApp();
  await new Promise((resolve) => {
    server = app.listen(0, '0.0.0.0', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function req(pathname, { method = 'GET', body, admin } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (admin) headers['x-admin-key'] = admin;
  const res = await fetch(base + pathname, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* ignore */
  }
  return { status: res.status, data };
}

test('seeds public events with availability', async () => {
  const { status, data } = await req('/api/events');
  assert.equal(status, 200);
  assert.ok(data.events.length >= 2);
  const ev = data.events[0];
  assert.ok(ev.tiers.length >= 1);
  assert.equal(typeof ev.remaining, 'number');
  assert.equal(ev.soldOut, false);
});

test('admin auth is required for event management', async () => {
  const denied = await req('/api/admin/events');
  assert.equal(denied.status, 401);

  const wrong = await req('/api/admin/login', { method: 'POST', body: { passcode: 'nope' } });
  assert.equal(wrong.status, 401);

  const ok = await req('/api/admin/login', { method: 'POST', body: { passcode: 'test-passcode' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.ok, true);
});

test('admin can create, update and delete an event', async () => {
  const create = await req('/api/admin/events', {
    method: 'POST',
    admin: 'test-passcode',
    body: {
      title: 'Test Gala Night',
      category: 'Concert',
      venue: 'Test Hall',
      date: new Date(Date.now() + 86400000 * 10).toISOString(),
      description: 'A gala for tests',
      theme: 'violet',
      tiers: [
        { name: 'Standard', price: 30, quantity: 50 },
        { name: 'VIP', price: 90, quantity: 10 },
      ],
    },
  });
  assert.equal(create.status, 201);
  const ev = create.data.event;
  assert.equal(ev.title, 'Test Gala Night');
  assert.equal(ev.tiers.length, 2);
  assert.equal(ev.capacity, 60);

  // validation
  const bad = await req('/api/admin/events', {
    method: 'POST',
    admin: 'test-passcode',
    body: { title: 'x', venue: '', date: 'not-a-date', tiers: [] },
  });
  assert.equal(bad.status, 400);

  // update
  const upd = await req(`/api/admin/events/${ev.id}`, {
    method: 'PUT',
    admin: 'test-passcode',
    body: {
      title: 'Test Gala Night — Encore',
      category: 'Concert',
      venue: 'Test Hall',
      date: ev.date,
      description: 'Updated',
      theme: 'ocean',
      tiers: ev.tiers.map((t) => ({ id: t.id, name: t.name, price: t.price, quantity: t.quantity + 5 })),
    },
  });
  assert.equal(upd.status, 200);
  assert.equal(upd.data.event.title, 'Test Gala Night — Encore');
  assert.equal(upd.data.event.capacity, 70);

  const del = await req(`/api/admin/events/${ev.id}`, { method: 'DELETE', admin: 'test-passcode' });
  assert.equal(del.status, 200);

  const missing = await req(`/api/events/${ev.id}`);
  assert.equal(missing.status, 404);
});

test('booking creates QR passes and enforces tier capacity', async () => {
  const events = (await req('/api/events')).data.events;
  const ev = (await req(`/api/events/${events[0].id}`)).data.event;
  const tier = ev.tiers[0];
  const remainingBefore = tier.remaining;

  const booking = await req(`/api/events/${ev.id}/bookings`, {
    method: 'POST',
    body: { name: 'Ada Lovelace', email: 'ada@example.com', tierId: tier.id, quantity: 2 },
  });
  assert.equal(booking.status, 201);
  assert.equal(booking.data.booking.tickets.length, 2);
  assert.equal(booking.data.booking.total, tier.price * 2);
  for (const t of booking.data.booking.tickets) {
    assert.match(t.token, /^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.match(t.qr, /^data:image\/png;base64,/);
  }
  const tokens = booking.data.booking.tickets.map((t) => t.token);
  assert.notEqual(tokens[0], tokens[1]);

  // lookup by booking ref and by single ticket token
  const lookup = await req(`/api/bookings/${booking.data.booking.ref}`);
  assert.equal(lookup.status, 200);
  assert.equal(lookup.data.booking.tickets.length, 2);

  const pass = await req(`/api/tickets/${tokens[0]}`);
  assert.equal(pass.status, 200);
  assert.equal(pass.data.ticket.holder, 'Ada Lovelace');
  assert.equal(pass.data.ticket.event.id, ev.id);

  // remaining decreased
  const after = (await req(`/api/events/${ev.id}`)).data.event;
  assert.equal(after.tiers[0].remaining, remainingBefore - 2);

  // over-capacity is rejected
  const tooMany = await req(`/api/events/${ev.id}/bookings`, {
    method: 'POST',
    body: { name: 'Ada Lovelace', email: 'ada@example.com', tierId: tier.id, quantity: 11 },
  });
  assert.equal(tooMany.status, 400);

  // bad email rejected
  const badEmail = await req(`/api/events/${ev.id}/bookings`, {
    method: 'POST',
    body: { name: 'Ada Lovelace', email: 'nope', tierId: tier.id, quantity: 1 },
  });
  assert.equal(badEmail.status, 400);

  // unknown tier rejected
  const badTier = await req(`/api/events/${ev.id}/bookings`, {
    method: 'POST',
    body: { name: 'Ada Lovelace', email: 'ada@example.com', tierId: 'tier_x', quantity: 1 },
  });
  assert.equal(badTier.status, 400);

  // cannot shrink tier below sold count
  const shrink = await req(`/api/admin/events/${ev.id}`, {
    method: 'PUT',
    admin: 'test-passcode',
    body: {
      ...ev,
      tiers: ev.tiers.map((t) => ({ id: t.id, name: t.name, price: t.price, quantity: t.id === tier.id ? 1 : t.quantity })),
    },
  });
  assert.equal(shrink.status, 400);

  globalThis.__booking = { eventId: ev.id, tokens, otherEventId: events[1].id, ticketId: pass.data.ticket.id };
});

test('gate scan admits a pass once, then rejects duplicates and invalid codes', async () => {
  const { eventId, tokens, otherEventId } = globalThis.__booking;

  // gate requires admin auth
  const noAuth = await req('/api/gate/scan', { method: 'POST', body: { code: tokens[0] } });
  assert.equal(noAuth.status, 401);

  // wrong event gate rejects
  const wrongEvent = await req('/api/gate/scan', {
    method: 'POST',
    admin: 'test-passcode',
    body: { code: tokens[0], eventId: otherEventId },
  });
  assert.equal(wrongEvent.status, 200);
  assert.equal(wrongEvent.data.status, 'wrong_event');

  // first scan admits (accept lowercase / without dashes too)
  const first = await req('/api/gate/scan', {
    method: 'POST',
    admin: 'test-passcode',
    body: { code: tokens[0].toLowerCase().replace(/-/g, ''), eventId },
  });
  assert.equal(first.status, 200);
  assert.equal(first.data.status, 'valid');
  assert.equal(first.data.ticket.holder, 'Ada Lovelace');
  assert.ok(first.data.ticket.scannedAt);
  assert.equal(first.data.event.id, eventId);

  // second scan is a duplicate
  const second = await req('/api/gate/scan', {
    method: 'POST',
    admin: 'test-passcode',
    body: { code: tokens[0], eventId },
  });
  assert.equal(second.status, 200);
  assert.equal(second.data.status, 'duplicate');

  // the other ticket for the same booking is still valid
  const other = await req('/api/gate/scan', {
    method: 'POST',
    admin: 'test-passcode',
    body: { code: tokens[1], eventId },
  });
  assert.equal(other.data.status, 'valid');

  // unknown code invalid
  const invalid = await req('/api/gate/scan', {
    method: 'POST',
    admin: 'test-passcode',
    body: { code: 'ZZZZ-ZZZZ-ZZZZ' },
  });
  assert.equal(invalid.status, 404);
  assert.equal(invalid.data.status, 'invalid');

  // ticket status and stats reflect check-ins
  const pass = await req(`/api/tickets/${tokens[0]}`);
  assert.ok(pass.data.ticket.scannedAt);

  const bookings = await req(`/api/admin/events/${eventId}/bookings`, { admin: 'test-passcode' });
  assert.equal(bookings.status, 200);
  assert.equal(bookings.data.event.checkedIn, 2);
  assert.ok(bookings.data.bookings.length >= 1);

  const scans = await req(`/api/admin/events/${eventId}/scans`, { admin: 'test-passcode' });
  assert.equal(scans.data.scans.length, 2);
});

test('payments config lists Indian methods in INR and fails clearly when gateway is unconfigured', async () => {
  const cfg = await req('/api/payments/config');
  assert.equal(cfg.status, 200);
  assert.equal(cfg.data.provider, 'razorpay');
  assert.equal(cfg.data.currency, 'INR');
  assert.equal(cfg.data.configured, false);
  const ids = cfg.data.methods.map((m) => m.id);
  for (const id of ['gpay', 'paytm', 'rupay', 'card']) assert.ok(ids.includes(id), `missing payment method ${id}`);
  assert.deepEqual(cfg.data.requiredEnv, ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET']);

  const events = (await req('/api/events')).data.events;
  const ev = (await req(`/api/events/${events[0].id}`)).data.event;
  const order = await req('/api/payments/order', {
    method: 'POST',
    body: {
      eventId: ev.id,
      tierId: ev.tiers[0].id,
      quantity: 1,
      name: 'Riya Sharma',
      email: 'riya@example.com',
      methodId: 'gpay',
    },
  });
  assert.equal(order.status, 503);
  assert.equal(order.data.code, 'payment_not_configured');

  const badMethod = await req('/api/payments/order', {
    method: 'POST',
    body: {
      eventId: ev.id,
      tierId: ev.tiers[0].id,
      quantity: 1,
      name: 'Riya Sharma',
      email: 'riya@example.com',
      methodId: 'bitcoin',
    },
  });
  assert.equal(badMethod.status, 400);
});

test('razorpay payment signature verification accepts valid and rejects tampered responses', () => {
  const signature = signPayment({ orderId: 'order_ABC123', paymentId: 'pay_XYZ789', secret: 'test_secret' });
  assert.equal(
    verifyPaymentSignature({ orderId: 'order_ABC123', paymentId: 'pay_XYZ789', signature, secret: 'test_secret' }),
    true
  );
  assert.equal(
    verifyPaymentSignature({ orderId: 'order_ABC123', paymentId: 'pay_XYZ789', signature, secret: 'other_secret' }),
    false
  );
  assert.equal(
    verifyPaymentSignature({ orderId: 'order_OTHER', paymentId: 'pay_XYZ789', signature, secret: 'test_secret' }),
    false
  );
  assert.equal(
    verifyPaymentSignature({ orderId: 'order_ABC123', paymentId: 'pay_XYZ789', signature: '', secret: 'test_secret' }),
    false
  );
});
