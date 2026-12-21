import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, fmtDate, fmtMoney } from '../api.js';

const FALLBACK_METHODS = [
  { id: 'gpay', label: 'Google Pay (UPI)', hint: 'UPI intent payment through Google Pay' },
  { id: 'paytm', label: 'Paytm (UPI / Wallet)', hint: 'Paytm UPI or Paytm Wallet' },
  { id: 'rupay', label: 'RuPay Credit / Debit Card', hint: 'RuPay credit and debit cards' },
  { id: 'card', label: 'Credit / Debit Card', hint: 'Visa, Mastercard and RuPay cards' },
];

function loadRazorpayScript() {
  if (window.Razorpay) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const existing = document.querySelector('script[data-razorpay]');
    if (existing) {
      if (existing.dataset.loaded === 'true') return resolve();
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error('Could not load the Razorpay checkout script.')), {
        once: true,
      });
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
    s.onerror = () => reject(new Error('Could not load the Razorpay checkout script.'));
    document.body.appendChild(s);
  });
}

function checkoutOptionsFor(methodId) {
  if (methodId === 'gpay') return { method: 'upi', upi: { flow: 'intent' } };
  if (methodId === 'paytm') return { method: 'wallet' };
  return { method: 'card' };
}

export default function EventDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [event, setEvent] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tierId, setTierId] = useState('');
  const [quantity, setQuantity] = useState(1);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState('');
  const [payConfig, setPayConfig] = useState(null);
  const [payMethod, setPayMethod] = useState('gpay');

  useEffect(() => {
    api(`/api/events/${id}`)
      .then((data) => {
        setEvent(data.event);
        const firstAvailable = data.event.tiers.find((t) => t.remaining > 0);
        setTierId(firstAvailable ? firstAvailable.id : '');
      })
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
    api('/api/payments/config')
      .then((cfg) => setPayConfig(cfg))
      .catch(() => setPayConfig(null));
  }, [id]);

  const onlinePay = Boolean(payConfig?.configured);
  const methods = payConfig?.methods?.length ? payConfig.methods : FALLBACK_METHODS;

  const tier = useMemo(() => event?.tiers.find((t) => t.id === tierId) || null, [event, tierId]);
  const maxQty = tier ? Math.min(10, tier.remaining) : 0;
  const total = tier ? tier.price * quantity : 0;

  useEffect(() => {
    if (maxQty > 0 && quantity > maxQty) setQuantity(maxQty);
  }, [maxQty, quantity]);

  async function submit(e) {
    e.preventDefault();
    setFormError('');
    if (!tier) return setFormError('Please select a ticket tier.');
    const qty = quantity || 1;
    const amount = tier.price * qty;
    setSubmitting(true);
    try {
      if (amount <= 0 || !onlinePay) {
        const data = await api(`/api/events/${event.id}/bookings`, {
          method: 'POST',
          body: {
            name,
            email,
            tierId: tier.id,
            quantity: qty,
            methodId: onlinePay ? payMethod : null,
          },
        });
        navigate(`/booking/${data.booking.ref}`);
        return;
      }

      const draft = {
        eventId: event.id,
        tierId: tier.id,
        quantity: qty,
        name,
        email,
        methodId: payMethod,
      };
      const orderRes = await api('/api/payments/order', { method: 'POST', body: draft });
      await loadRazorpayScript();
      if (!window.Razorpay) throw new Error('Could not load the Razorpay checkout.');
      const rzp = new window.Razorpay({
        key: orderRes.keyId,
        amount: orderRes.order.amount,
        currency: orderRes.order.currency,
        order_id: orderRes.order.id,
        name: 'GatePass',
        description: `${event.title} · ${tier.name} × ${qty}`,
        prefill: { name, email },
        theme: { color: '#7c5cff' },
        ...checkoutOptionsFor(payMethod),
        handler: async (response) => {
          try {
            const verified = await api('/api/payments/verify', {
              method: 'POST',
              body: {
                ...draft,
                razorpay_order_id: response.razorpay_order_id,
                razorpay_payment_id: response.razorpay_payment_id,
                razorpay_signature: response.razorpay_signature,
              },
            });
            navigate(`/booking/${verified.booking.ref}`);
          } catch (err) {
            setFormError(err.message);
            setSubmitting(false);
          }
        },
        modal: {
          ondismiss: () => {
            setFormError('Payment cancelled — no tickets were issued.');
            setSubmitting(false);
          },
        },
      });
      rzp.on('payment.failed', (resp) => {
        setFormError(resp?.error?.description || 'Payment failed. Please try again.');
        setSubmitting(false);
      });
      rzp.open();
    } catch (err) {
      setFormError(err.message);
      setSubmitting(false);
    }
  }

  if (loading) return <div className="page"><p className="muted">Loading event…</p></div>;
  if (error || !event) {
    return (
      <div className="page">
        <div className="panel narrow">
          <h2>Event unavailable</h2>
          <p className="muted">{error || 'Event not found'}</p>
          <Link className="btn primary" to="/">Back to events</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="page">
      <Link to="/" className="back-link">← All events</Link>
      <div className="detail-layout">
        <div className="detail-main">
          <div className={`detail-hero theme-${event.theme}`}>
            <span className="event-badge">{event.category}</span>
            <h1>{event.title}</h1>
            <p className="detail-meta">{fmtDate(event.date)}</p>
            <p className="detail-meta">{event.venue}</p>
          </div>
          <div className="panel">
            <h3>About this event</h3>
            <p className="prose">{event.description || 'No description provided.'}</p>
            <div className="stat-row">
              <div><span className="stat-num">{event.sold}</span><span className="stat-label">Tickets sold</span></div>
              <div><span className="stat-num">{event.remaining}</span><span className="stat-label">Remaining</span></div>
              <div><span className="stat-num">{event.tiers.length}</span><span className="stat-label">Ticket tiers</span></div>
            </div>
          </div>

          <div className="panel">
            <h3>Choose your tickets</h3>
            {event.soldOut && <div className="alert error">This event is sold out.</div>}
            <div className="tier-list">
              {event.tiers.map((t) => {
                const disabled = t.remaining === 0;
                return (
                  <label key={t.id} className={`tier ${tierId === t.id ? 'selected' : ''} ${disabled ? 'disabled' : ''}`}>
                    <input
                      type="radio"
                      name="tier"
                      value={t.id}
                      disabled={disabled}
                      checked={tierId === t.id}
                      onChange={() => {
                        setTierId(t.id);
                        setQuantity(1);
                      }}
                    />
                    <span className="tier-info">
                      <strong>{t.name}</strong>
                      <span className="muted small">
                        {disabled ? 'Sold out' : `${t.remaining} of ${t.quantity} left`}
                      </span>
                    </span>
                    <span className="tier-price">{fmtMoney(t.price)}</span>
                  </label>
                );
              })}
            </div>
          </div>
        </div>

        <aside className="detail-side">
          <form className="panel booking-form" onSubmit={submit}>
            <h3>Book now</h3>
            {tier ? (
              <>
                <label className="field">
                  <span>Ticket tier</span>
                  <strong className="readonly">{tier.name}</strong>
                </label>
                <label className="field">
                  <span>Quantity</span>
                  <div className="qty">
                    <button type="button" onClick={() => setQuantity((q) => Math.max(1, q - 1))} aria-label="Decrease quantity">−</button>
                    <input
                      type="number"
                      min="1"
                      max={maxQty || 1}
                      value={quantity}
                      onChange={(e) => setQuantity(Math.max(1, Math.min(maxQty || 1, Number(e.target.value) || 1)))}
                    />
                    <button type="button" onClick={() => setQuantity((q) => Math.min(maxQty || 1, q + 1))} aria-label="Increase quantity">+</button>
                  </div>
                </label>
                <div className="total-row">
                  <span>Total</span>
                  <strong>{fmtMoney(total)}</strong>
                </div>
                {total > 0 && (
                  <div className="pay-section">
                    <span className="field-label">Payment method</span>
                    <div className="pay-list" role="radiogroup" aria-label="Payment method">
                      {methods.map((m) => (
                        <label
                          key={m.id}
                          className={`pay-option ${payMethod === m.id ? 'selected' : ''} ${!onlinePay ? 'disabled' : ''}`}
                        >
                          <input
                            type="radio"
                            name="payMethod"
                            value={m.id}
                            checked={payMethod === m.id}
                            disabled={!onlinePay}
                            onChange={() => setPayMethod(m.id)}
                          />
                          <span className="tier-info">
                            <strong>{m.label}</strong>
                            <span className="muted small">{m.hint}</span>
                          </span>
                        </label>
                      ))}
                    </div>
                    {!onlinePay && (
                      <div className="alert warn">
                        Online payments are not enabled yet. Add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in Settings →
                        Environment variables to turn on Google Pay, Paytm, RuPay and card payments. Until then you can
                        reserve now and pay {fmtMoney(total)} at the venue counter.
                      </div>
                    )}
                  </div>
                )}
                <label className="field">
                  <span>Full name</span>
                  <input
                    type="text"
                    placeholder="Aarav Sharma"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    autoComplete="name"
                    required
                  />
                </label>
                <label className="field">
                  <span>Email</span>
                  <input
                    type="email"
                    placeholder="aarav@example.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    autoComplete="email"
                    required
                  />
                </label>
                {formError && <div className="alert error">{formError}</div>}
                <button className="btn primary block" type="submit" disabled={submitting || !tier || maxQty === 0}>
                  {submitting
                    ? onlinePay && total > 0
                      ? 'Opening payment…'
                      : 'Reserving…'
                    : total <= 0
                      ? `Get ${quantity} free ticket${quantity > 1 ? 's' : ''}`
                      : onlinePay
                        ? `Pay ${fmtMoney(total)} & get passes`
                        : `Reserve tickets · pay ${fmtMoney(total)} at venue`}
                </button>
                <p className="muted tiny">
                  You will get a unique QR pass per ticket. Keep them ready at the gate — each pass can be scanned once.
                </p>
              </>
            ) : (
              <p className="muted">No tickets are currently available for this event.</p>
            )}
          </form>
        </aside>
      </div>
    </div>
  );
}
