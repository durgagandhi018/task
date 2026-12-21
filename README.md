# GatePass — Event Ticket Booking with QR Passes, Seats & Gate Scanning

A full-stack web app for booking event tickets (concerts, movies, theatre and more), issuing one QR pass per ticket, and validating those passes at the gate.

## Features

- **Public event pages** — browse upcoming events, filter by category, see live availability. Admin and Gate Scanner links are not shown on the public pages; staff open them directly at `/admin` and `/gate`.
- **Ticket booking** — choose a ticket tier, quantity (or seats on the seating map), enter name/email/WhatsApp number, and receive a booking reference with one unique QR pass per ticket. All prices are in Indian Rupees (INR / ₹).
- **Seating map with temporary holds** — the admin can enable assigned seating per tier (rows × seats per row). Selected seats are held for `SEAT_HOLD_SECONDS` (default 600s) so other users see them as blocked; holds are released when the booking is confirmed, explicitly released, or they expire.
- **Indian payment options** — Google Pay (UPI), Paytm (UPI/Wallet), RuPay Credit/Debit Card and Credit/Debit Card. Razorpay online checkout (UPI intent, cards, wallet) is used when `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` are configured. Without those keys, bookings are confirmed with **pay at venue** notes and no online payment is charged.
- **Post-booking payment** — when online payment is enabled, a seated/quantity booking is held as `pending_payment` with a live countdown, and the booking page (`/booking/:ref`) opens Razorpay checkout to complete the payment; unpaid bookings expire and release their seats.
- **WhatsApp QR pass** — after a confirmed booking, each ticket QR image is sent to the attendee's WhatsApp number via Meta WhatsApp Cloud API. Without `WHATSAPP_ACCESS_TOKEN` and `WHATSAPP_PHONE_NUMBER_ID`, delivery is skipped and the status is recorded as `not_configured` (passes stay available on the booking page).
- **Admin dashboard** (`/admin`, passcode from `ADMIN_PASSCODE`, default `admin123`) — create/edit/delete events, configure per-tier seating layout, view bookings with seats and passes, and see gate scan logs.
- **Gate scanner** (`/gate`) — validate QR passes (camera scan, image upload or manual code). Each pass admits once; duplicates, wrong-event passes and invalid codes are rejected clearly.

## Stack

- **Client:** React 19 + Vite (static build to `dist/` via Vite root `client/`)
- **Server:** Express 5 (serves `dist/` and the API on `0.0.0.0:$PORT`)
- **Data:** JSON file store in `data/db.json` (override with `DATA_DIR`)
- **QR:** `qrcode` on the server; passes are rendered as data-URL images

## Environment variables

| Variable | Purpose |
| --- | --- |
| `PORT` | Server port (default `3000`) |
| `DATA_DIR` | Directory for `db.json` (default `./data`) |
| `ADMIN_PASSCODE` | Admin/Gate staff passcode |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` | Optional — enable Razorpay online payments (Google Pay, Paytm, RuPay, card) |
| `SEAT_HOLD_SECONDS` | Optional — seat hold duration, 20–7200s (default 600) |
| `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID` | Optional — enable WhatsApp Cloud API QR pass delivery |
| `WHATSAPP_TEMPLATE_NAME`, `WHATSAPP_TEMPLATE_LANGUAGE`, `WHATSAPP_API_VERSION` | Optional — approved template name/language and Graph API version for WhatsApp messages |

Add secrets in AppJet under **Settings → Environment variables**. Never commit them.

## API overview

- `GET /api/health`
- `GET /api/events`, `GET /api/events/:id`
- `GET /api/events/:id/seats?holder=...` — seat map with available/held/sold/mine status
- `POST /api/events/:id/seats/hold` `{ holder, seatIds }`, `POST /api/events/:id/seats/release` `{ holder, seatIds }`
- `POST /api/events/:id/bookings` — confirms immediately when online payment is disabled (pay at venue), or creates a `pending_payment` booking with Razorpay order when configured
- `GET /api/bookings/:ref`, `POST /api/bookings/:ref/pay` (returns Razorpay order for pending booking), `POST /api/bookings/:ref/cancel`
- `GET /api/tickets/:token`
- `GET /api/payments/config`, `POST /api/payments/order`, `POST /api/payments/verify`
- `POST /api/admin/login` (returns admin key), admin event endpoints under `/api/admin/events` (require `x-admin-key`)
- `POST /api/gate/scan` `{ code, eventId? }` (requires `x-admin-key`)

## Scripts

```bash
npm install
npm run build      # builds the client to dist/
npm test           # runs the API test suite (node --test)
npm run dev        # Vite dev server (client) with API proxy
npm start          # runs server/index.js serving dist/ and the API
```
