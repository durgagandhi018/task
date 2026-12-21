import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DATA_DIR = process.env.DATA_DIR || path.resolve(process.cwd(), 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

const TOKEN_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randomToken() {
  const bytes = crypto.randomBytes(12);
  let raw = '';
  for (const b of bytes) raw += TOKEN_ALPHABET[b % TOKEN_ALPHABET.length];
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

export function normalizeCode(code) {
  let s = String(code || '').trim();
  if (!s) return '';
  // Accept a pass URL or a prefixed code as well as the raw token
  const parts = s.split(/[/|]/).filter(Boolean);
  s = parts.length ? parts[parts.length - 1] : s;
  return s.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function tokenMatches(ticket, code) {
  return normalizeCode(ticket.token) === normalizeCode(code);
}

function emptyDb() {
  return { events: [], bookings: [], tickets: [], seatHolds: [], meta: { seeded: false } };
}

function seed() {
  const now = new Date();
  const plus = (days, hour = 19) => {
    const d = new Date(now.getTime() + days * 86400000);
    d.setHours(hour, 30, 0, 0);
    return d.toISOString();
  };
  const db = emptyDb();
  db.events = [
    {
      id: 'evt_concert',
      title: 'Midnight Skyline Live',
      category: 'Concert',
      venue: 'Grand Arena, Hall A',
      date: plus(30, 20),
      description:
        'An electric night of live music with a full orchestra, light show and special guests. Doors open one hour before the show.',
      theme: 'sunset',
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      tiers: [
        { id: 'tier_1', name: 'General Admission', price: 799, quantity: 200, seating: { rows: 10, seatsPerRow: 20 } },
        { id: 'tier_2', name: 'Front Row', price: 2499, quantity: 40, seating: { rows: 4, seatsPerRow: 10 } },
      ],
    },
    {
      id: 'evt_movie',
      title: 'Echoes of Tomorrow',
      category: 'Movie',
      venue: 'Cinema 7, Screen 2',
      date: plus(14, 18),
      description:
        'Premiere screening of the sci-fi drama everyone is talking about, followed by a short Q&A with the cast.',
      theme: 'ocean',
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      tiers: [
        { id: 'tier_1', name: 'Standard', price: 249, quantity: 150 },
        { id: 'tier_2', name: 'Recliner Plus', price: 599, quantity: 40 },
      ],
    },
  ];
  db.meta.seeded = true;
  return db;
}

let cache = null;

export function readDb() {
  if (cache) return cache;
  try {
    const raw = fs.readFileSync(DB_FILE, 'utf8');
    cache = JSON.parse(raw);
    cache.events ||= [];
    cache.bookings ||= [];
    cache.tickets ||= [];
    cache.seatHolds ||= [];
    // Migrate the seeded concert to a seated layout if it predates seating support.
    const concert = cache.events.find((e) => e.id === 'evt_concert');
    if (concert && concert.tiers?.some((t) => t.seating === undefined)) {
      for (const tier of concert.tiers) {
        if (tier.seating !== undefined) continue;
        if (tier.id === 'tier_1' && Number(tier.quantity) === 200) tier.seating = { rows: 10, seatsPerRow: 20 };
        else if (tier.id === 'tier_2' && Number(tier.quantity) === 40) tier.seating = { rows: 4, seatsPerRow: 10 };
        else tier.seating = null;
      }
    }
  } catch {
    cache = fs.existsSync(DB_FILE) ? emptyDb() : seed();
    writeDb(cache);
  }
  return cache;
}

export function writeDb(db) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${DB_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
  cache = db;
}

export function mutate(fn) {
  const db = readDb();
  const result = fn(db);
  writeDb(db);
  return result;
}

export function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

export function uniqueToken(db) {
  const used = new Set(db.tickets.map((t) => t.token));
  let token = randomToken();
  while (used.has(token)) token = randomToken();
  return token;
}

export function resetForTests() {
  cache = null;
  try {
    fs.rmSync(DB_FILE);
  } catch {
    /* ignore */
  }
}

export { DB_FILE, DATA_DIR };
