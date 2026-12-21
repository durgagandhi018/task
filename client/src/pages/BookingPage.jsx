import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, fmtDate, fmtMoney } from '../api.js';

function paymentLine(booking) {
  const p = booking.payment || {};
  if (p.status === 'paid') {
    return `Paid ${fmtMoney(p.amount)} online via ${p.methodLabel || 'gateway'} (${p.provider || 'razorpay'} payment ${p.paymentId}).`;
  }
  if (booking.total > 0) {
    return `Payment of ${fmtMoney(booking.total)} is due at the venue counter — online payments are not enabled yet.`;
  }
  return 'Free tickets — no payment needed.';
}

export default function BookingPage() {
  const { ref } = useParams();
  const [booking, setBooking] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    api(`/api/bookings/${ref}`)
      .then((data) => setBooking(data.booking))
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  }, [ref]);

  if (loading) return <div className="page"><p className="muted">Loading your booking…</p></div>;
  if (error || !booking) {
    return (
      <div className="page">
        <div className="panel narrow">
          <h2>Booking not found</h2>
          <p className="muted">{error || 'We could not find a booking with that reference.'}</p>
          <Link className="btn primary" to="/">Browse events</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="page">
      <div className="panel success-panel">
        <span className="success-check">✓</span>
        <div>
          <h2>You're booked, {booking.name.split(' ')[0]}!</h2>
          <p className="muted">
            Booking reference <strong className="mono">{booking.ref}</strong> · {booking.quantity} ticket
            {booking.quantity > 1 ? 's' : ''} · {fmtMoney(booking.total)} total
          </p>
          <p className="muted small">A confirmation was prepared for {booking.email}. Keep the QR passes below handy.</p>
          <p className="muted small">{paymentLine(booking)}</p>
        </div>
      </div>

      <div className="booking-grid">
        <div className="panel">
          <h3>{booking.event?.title}</h3>
          <p className="muted">{fmtDate(booking.event?.date)}</p>
          <p className="muted">{booking.event?.venue}</p>
        </div>
        <div className="panel">
          <h3>At the gate</h3>
          <p className="muted small">
            Show each QR pass below to staff. Every pass is scanned once — after first entry it will show as already
            used.
          </p>
          <button className="btn ghost" type="button" onClick={() => window.print()}>
            Print passes
          </button>
        </div>
      </div>

      <h3 className="section-title">Your QR passes</h3>
      <div className="pass-grid">
        {booking.tickets.map((t, i) => (
          <div key={t.id} className="pass-card">
            <div className="pass-head">
              <span className="pass-index">Pass {i + 1} of {booking.tickets.length}</span>
              {t.scannedAt ? <span className="pill warn">Scanned</span> : <span className="pill ok">Valid</span>}
            </div>
            <img className="qr-img" src={t.qr} alt={`QR pass ${t.token}`} />
            <div className="pass-code mono">{t.token}</div>
            <div className="pass-detail">
              <strong>{t.tier?.name}</strong>
              <span className="muted small">{booking.event?.venue}</span>
            </div>
            <Link className="btn ghost small" to={`/pass/${t.token}`}>
              Open full pass
            </Link>
          </div>
        ))}
      </div>
    </div>
  );
}
