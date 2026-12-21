# GatePass — Event Ticket Booking with QR Passes & Gate Scanning

A full-stack web app for booking event tickets (concerts, movies, theatre and more), issuing one QR pass per ticket, and validating those passes at the gate.

## Features

- **Public event pages** — browse upcoming events, filter by category, see live availability.
- **Ticket booking** — choose a ticket tier, quantity, enter name/email and receive a booking reference with one unique QR pass per ticket.
- **QR passes** — each ticket has its own short code (`XXXX-XXXX-XXXX`) and QR image, viewable on a printable confirmation page and a dedicated pass page.
- **Admin backend** — sign in with a passcode, create/edit/delete events (title, category, venue, date, description, theme, multiple ticket tiers with price and quantity), view bookings, check-in stats, revenue and the gate scan log.
- **Gate scanner** — pick the event gate, scan a QR pass with the device camera, upload a QR image, or type the pass code. Each pass admits once; repeat scans are flagged as duplicates, and passes from another event are rejected.

## Stack

- Node.js + Express 5 backend (`server/`)
- React 19 + Vite 8 frontend (`client/`, built to `dist/`)
- JSON file store (`data/db.json`, path overridable with `DATA_DIR`) seeded with two sample events on first run
- `qrcode` for server-side QR generation, `html5-qrcode` for in-browser decoding

## API overview

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/api/events` | – | List events with availability |
| GET | `/api/events/:id` | – | Event detail |
| POST | `/api/events/:id/bookings` | – | Create booking (`name`, `email`, `tierId`, `quantity`) → tickets with QR |
| GET | `/api/bookings/:ref` | – | Booking lookup with passes |
| GET | `/api/tickets/:token` | – | Single pass lookup |
| POST | `/api/admin/login` | – | Verify admin passcode |
| GET/POST/PUT/DELETE | `/api/admin/events[/:id]` | `x-admin-key` | Manage events |
| GET | `/api/admin/events/:id/bookings` | `x-admin-key` | Bookings + stats for an event |
| GET | `/api/admin/events/:id/scans` | `x-admin-key` | Gate scan log |
| POST | `/api/gate/scan` | `x-admin-key` | Validate a pass (`code`, optional `eventId`) → `valid` / `duplicate` / `wrong_event` / `invalid` |

Admin requests authenticate with the `x-admin-key` header whose value is the admin passcode.

## Configuration

| Env var | Default | Purpose |
| --- | --- | --- |
| `ADMIN_PASSCODE` | `admin123` | Passcode for the admin dashboard and gate scanner |
| `DATA_DIR` | `./data` | Folder for `db.json` |
| `PORT` | `3000` | HTTP port |

## Local development

```bash
npm install
npm run build       # build the client into dist/
npm start           # serve API + client on http://localhost:3000
npm test            # API test suite (node --test)
```

For live frontend development run `npm run dev:server` and `npm run dev:client` (Vite proxies `/api` to port 3000).
