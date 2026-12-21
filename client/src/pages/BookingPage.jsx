import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, fmtDate, fmtMoney } from '../api.js';

const METHODS = [
  { id: 'gpay', label: 'Google Pay (UPI)' },
  { id: 'paytm', label: 'Paytm (UPI / Wallet)' },
  { id: 'rupay', label: 'RuPay Credit / Debit Card' },
  { id: 'card', label: 'Credit / Debit Card' },
];

function loadRazorpayScript() {
  if (window.Razorpay) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const existing = document.querySelector('script[data-razorpay]');
    if (existing) {
      if (existing.dataset.loaded === 'true') return resolve();
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error('Could not load Razorpay checkout.')), { once: true });
      return;
    }
    const s = document.createElement('script');
    s.src = 'https://checkout.razorpay.com/v1/checkout.js';
    s.async = true;
    s.dataset.razorpay = 'true';
    s.onload = () => {
      s.dataset.loaded = 'true';
      resolve();
    };
    s.onerror = () => reject(new Error('Could not load Razorpay checkout.'));
    document.body.appendChild(s);
  });
}

function checkoutOptionsFor(methodId) {
  if (methodId === 'gpay') return { method: 'upi', upi: { flow: 'intent' } };
  if (methodId === 'paytm') return { method: 'wallet' };
  return { method: 'card' };
}

function paymentLine(booking) {
  const p = booking.payment || {};
  if (booking.status === 'pending_payment' || p.status === 'pending') {
    const seats = (booking.seats || []).map((s) => s.label).join(', ');
    return `Payment of ${fmtMoney(booking.total)} is pending${seats ? ` for seat${booking.seats.length > 1 ? 's' : ''} ${seats}` : ''}. Your seats are held temporarily — complete payment before the hold expires.`;
  }
  if (booking.status === 'expired' || p.status === 'expired') {
    return 'This reservation expired and its seats were released. Please book again.';
  }
  if (booking.status === 'cancelled' || p.status === 'cancelled') {
    return 'This reservation was cancelled and its seats were released.';
  }
  if (p.status === 'paid') {
    return `Paid ${fmtMoney(p.amount)} online via ${p.methodLabel || 'gateway'} (${p.provider || 'razorpay'} payment ${p.paymentId}).`;
  }
  if (booking.total > 0) {
    return `Payment of ${fmtMoney(booking.total)} is due at the venue counter — online payments are not enabled yet.`;
  }
  return 'Free tickets — no payment needed.';
}

function whatsappLine(delivery) {
  if (!delivery) return '';
  if (delivery.status === 'sent') return `QR passes sent on WhatsApp to +${delivery.to}.`;
  if (delivery.status === 'partial') return `Some QR passes were sent on WhatsApp to +${delivery.to}. ${delivery.error || ''}`;
  if (delivery.status === 'not_configured') {
    return 'WhatsApp delivery is not enabled yet — keep the QR passes below handy at the gate.';
  }
  if (delivery.status === 'failed') return `WhatsApp delivery failed${delivery.error ? `: ${delivery.error}` : '.'}`;
  return '';
}

export default function BookingPage() {
  const { ref } = useParams();
  const [booking, setBooking] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [paying, setPaying] = useState(false);
  const [payError, setPayError] = useState('');
  const [methodId, setMethodId] = useState('gpay');

  useEffect(() => {
    api(`/api/bookings/${ref}`)
      .then((data) => {
        setBooking(data.booking);
        setMethodId(data.booking.payment?.methodId || 'gpay');
      })
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  }, [ref]);

  function refresh() {
    return api(`/api/bookings/${ref}`)
      .then((data) => setBooking(data.booking))
      .catch(() => {});
  }

  async function payNow() {
    setPayError('');
    setPaying(true);
    try {
      const data = await api(`/api/bookings/${encodeURIComponent(ref)}/pay`, {
        method: 'POST',
        body: { methodId },
      });
      if (!data.payment?.required) {
        setBooking(data.booking);
        return;
      }
      await loadRazorpayScript();
      const payment = data.payment;
      const b = data.booking;
      await new Promise((resolve, reject) => {
        const rz = new window.Razorpay({
          key: payment.keyId,
          amount: payment.order.amount,
          currency: 'INR',
          name: b.event?.title || 'Event tickets',
          description: `${payment.methodLabel} · ${b.ref}`,
          order_id: payment.order.id,
          prefill: { name: b.name, email: b.email, contact: b.phone || '' },
          notes: { bookingRef: b.ref },
          ...checkoutOptionsFor(payment.methodId),
          handler: async (response) => {
            try {
              const verified = await api('/api/payments/verify', {
                method: 'POST',
                body: {
                  bookingRef: b.ref,
                  razorpay_order_id: response.razorpay_order_id,
                  razorpay_payment_id: response.razorpay_payment_id,
                  razorpay_signature: response.razorpay_signature,
                },
              });
              setBooking(verified.booking);
              resolve();
            } catch (err) {
              reject(err);
            }
          },
          modal: { ondismiss: () => resolve() },
        });
        rz.on('payment.failed', (resp) => reject(new Error(resp?.error?.description || 'Payment failed.')));
        rz.open();
      });
      await refresh();
    } catch (err) {
      setPayError(err.message);
      await refresh();
    } finally {
      setPaying(false);
    }
  }

  async function cancelBooking() {
    setPayError('');
    setPaying(true);
    try {
      const data = await api(`/api/bookings/${encodeURIComponent(ref)}/cancel`, { method: 'POST', body: {} });
      setBooking(data.booking);
    } catch (err) {
      setPayError(err.message);
      await refresh();
    } finally {
      setPaying(false);
    }
  }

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

  const pending = booking.status === 'pending_payment';
  const seats = booking.seats || [];
  const waLine = whatsappLine(booking.whatsapp);

  return (
    <div className="page">
      <div className={`panel success-panel ${pending ? 'pending-panel' : ''}`}>
        <span className="success-check">{pending ? '⏳' : booking.status === 'confirmed' ? '✓' : '!'}</span>
        <div>
          <h2>
            {pending
              ? `Almost there, ${booking.name.split(' ')[0]}!`
              : booking.status === 'confirmed'
                ? `You're booked, ${booking.name.split(' ')[0]}!`
                : booking.status === 'expired'
                  ? 'Reservation expired'
                  : 'Reservation cancelled'}
          </h2>
          <p className="muted">
            Booking reference <strong className="mono">{booking.ref}</strong> · {booking.quantity} ticket
            {booking.quantity > 1 ? 's' : ''} · {fmtMoney(booking.total)} total
          </p>
          {seats.length > 0 && (
            <p className="muted small">Seats: <strong>{seats.map((s) => s.label).join(', ')}</strong></p>
          )}
          <p className="muted small">Confirmation details are for {booking.email}{booking.phone ? ` · WhatsApp +${booking.phone}` : ''}.</p>
          <p className="muted small">{paymentLine(booking)}</p>
          {waLine && (
            <p className={`small ${booking.whatsapp?.status === 'sent' ? 'status-valid' : 'muted'}`} data-testid="whatsapp-status">
              {waLine}
            </p>
          )}
        </div>
      </div>

      {pending && (
        <div className="panel pay-now-panel">
          <h3>Complete payment</h3>
          <p className="muted small">
            Your seats stay blocked for other users until the hold expires. Choose your payment method and pay now.
          </p>
          <div className="pay-list">
            {METHODS.map((m) => (
              <label key={m.id} className={`pay-option ${methodId === m.id ? 'active' : ''}`}>
                <input
                  type="radio"
                  name="payMethod"
                  value={m.id}
                  checked={methodId === m.id}
                  onChange={() => setMethodId(m.id)}
                />
                <span><strong>{m.label}</strong></span>
              </label>
            ))}
          </div>
          {payError && <div className="alert error" role="alert">{payError}</div>}
          <div className="form-actions">
            <button className="btn primary" type="button" onClick={payNow} disabled={paying}>
              {paying ? 'Processing…' : `Pay ${fmtMoney(booking.total)} now`}
            </button>
            <button className="btn ghost" type="button" onClick={cancelBooking} disabled={paying}>
              Cancel & release seats
            </button>
          </div>
        </div>
      )}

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

      {booking.tickets?.length > 0 && (
        <>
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
                  <strong>{t.tier?.name}{t.seatLabel ? ` · Seat ${t.seatLabel}` : ''}</strong>
                  <span className="muted small">{booking.event?.venue}</span>
                </div>
                <Link className="btn ghost small" to={`/pass/${t.token}`}>
                  Open full pass
                </Link>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
