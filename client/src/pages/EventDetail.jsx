import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, fmtDate, fmtMoney } from '../api.js';

const FALLBACK_METHODS = [
  { id: 'gpay', label: 'Google Pay (UPI)', hint: 'UPI intent payment through Google Pay' },
  { id: 'paytm', label: 'Paytm (UPI / Wallet)', hint: 'Paytm UPI or Paytm Wallet' },
  { id: 'rupay', label: 'RuPay Credit / Debit Card', hint: 'RuPay credit and debit cards' },
  { id: 'card', label: 'Credit / Debit Card', hint: 'Visa, Mastercard and RuPay cards' },
];

const MAX_SEATS = 10;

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

function holderFor(eventId) {
  const key = `gatepass_seat_holder_${eventId}`;
  try {
    let value = sessionStorage.getItem(key);
    if (!value) {
      value = (crypto.randomUUID ? crypto.randomUUID() : `h_${Date.now()}_${Math.random().toString(36).slice(2)}`).slice(0, 80);
      sessionStorage.setItem(key, value);
    }
    return value;
  } catch {
    return `h_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  }
}

function mineSeatIds(map) {
  const ids = [];
  for (const t of map?.tiers || []) {
    for (const row of t.rows || []) {
      for (const seat of row.seats || []) if (seat.status === 'mine') ids.push(seat.id);
    }
  }
  return ids;
}

function tierForSeat(map, seatId) {
  for (const t of map?.tiers || []) {
    for (const row of t.rows || []) {
      for (const seat of row.seats || []) if (seat.id === seatId) return t;
    }
  }
  return null;
}

function seatLabelsFor(map, ids) {
  const wanted = new Set(ids);
  const labels = [];
  for (const t of map?.tiers || []) {
    for (const row of t.rows || []) {
      for (const seat of row.seats || []) if (wanted.has(seat.id)) labels.push(seat.label);
    }
  }
  return labels;
}

function fmtCountdown(seconds) {
  const s = Math.max(0, seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export default function EventDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [holder] = useState(() => holderFor(id));
  const [event, setEvent] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tierId, setTierId] = useState('');
  const [quantity, setQuantity] = useState(1);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState('');
  const [payConfig, setPayConfig] = useState(null);
  const [payMethod, setPayMethod] = useState('gpay');
  const [seatMap, setSeatMap] = useState(null);
  const [seatTierId, setSeatTierId] = useState('');
  const [selectedSeatIds, setSelectedSeatIds] = useState([]);
  const [holdExpiresAt, setHoldExpiresAt] = useState(null);
  const [holding, setHolding] = useState(false);
  const [nowTick, setNowTick] = useState(Date.now());
  const holdingRef = useRef(false);

  useEffect(() => {
    Promise.all([
      api(`/api/events/${id}`),
      api(`/api/payments/config`).catch(() => null),
      api(`/api/events/${id}/seats?holder=${encodeURIComponent(holder)}`).catch(() => null),
    ])
      .then(([eventData, config, seatData]) => {
        setEvent(eventData.event);
        const firstAvailable = eventData.event.tiers.find((t) => t.remaining > 0) || eventData.event.tiers[0];
        setTierId(firstAvailable ? firstAvailable.id : '');
        setPayConfig(config);
        if (seatData?.seatMap) {
          setSeatMap(seatData.seatMap);
          const mine = mineSeatIds(seatData.seatMap);
          if (mine.length) {
            const mineTier = tierForSeat(seatData.seatMap, mine[0]);
            setSeatTierId(mineTier?.id || '');
          } else if (seatData.seatMap.tiers?.length) {
            setSeatTierId(seatData.seatMap.tiers[0].id);
          }
          setSelectedSeatIds(mine);
          setHoldExpiresAt(seatData.seatMap.holderExpiresAt || null);
        }
      })
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  }, [id, holder]);

  const seated = Boolean(seatMap?.seated);

  useEffect(() => {
    if (!seated) return undefined;
    let cancelled = false;
    async function poll() {
      try {
        const data = await api(`/api/events/${id}/seats?holder=${encodeURIComponent(holder)}`);
        if (cancelled || !data.seatMap) return;
        setSeatMap(data.seatMap);
        setHoldExpiresAt(data.seatMap.holderExpiresAt || null);
        if (!holdingRef.current) setSelectedSeatIds(mineSeatIds(data.seatMap));
      } catch {
        /* transient poll failure */
      }
    }
    const timer = setInterval(poll, 4000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [seated, id, holder]);

  useEffect(() => {
    const timer = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!holdExpiresAt || selectedSeatIds.length === 0) return;
    if (new Date(holdExpiresAt).getTime() <= nowTick) {
      setSelectedSeatIds([]);
      setHoldExpiresAt(null);
      api(`/api/events/${id}/seats?holder=${encodeURIComponent(holder)}`)
        .then((data) => data.seatMap && setSeatMap(data.seatMap))
        .catch(() => {});
    }
  }, [holdExpiresAt, nowTick, selectedSeatIds.length, id, holder]);

  const onlinePay = Boolean(payConfig?.configured);
  const methods = payConfig?.methods?.length ? payConfig.methods : FALLBACK_METHODS;

  const tier = useMemo(() => event?.tiers.find((t) => t.id === tierId) || null, [event, tierId]);
  const maxQty = tier ? Math.min(10, tier.remaining) : 0;

  useEffect(() => {
    if (!seated && maxQty > 0 && quantity > maxQty) setQuantity(maxQty);
  }, [seated, maxQty, quantity]);

  const activeSeatTier = useMemo(
    () => seatMap?.tiers?.find((t) => t.id === seatTierId) || seatMap?.tiers?.[0] || null,
    [seatMap, seatTierId]
  );
  const pricingTier = seated
    ? event?.tiers.find((t) => t.id === activeSeatTier?.id) || null
    : tier;
  const bookingQty = seated ? selectedSeatIds.length : quantity;
  const total = pricingTier ? pricingTier.price * bookingQty : 0;
  const holdSeconds = holdExpiresAt ? Math.max(0, Math.ceil((new Date(holdExpiresAt).getTime() - nowTick) / 1000)) : 0;
  const selectedLabels = seatLabelsFor(seatMap, selectedSeatIds);

  async function refreshSeats() {
    try {
      const data = await api(`/api/events/${id}/seats?holder=${encodeURIComponent(holder)}`);
      if (data.seatMap) {
        setSeatMap(data.seatMap);
        setSelectedSeatIds(mineSeatIds(data.seatMap));
        setHoldExpiresAt(data.seatMap.holderExpiresAt || null);
      }
    } catch {
      /* ignore refresh errors */
    }
  }

  async function applyHold(nextIds) {
    holdingRef.current = true;
    setHolding(true);
    setFormError('');
    try {
      const data = await api(`/api/events/${id}/seats/hold`, {
        method: 'POST',
        body: { holder, seatIds: nextIds },
      });
      setSeatMap(data.seatMap);
      setSelectedSeatIds(data.seatIds || []);
      setHoldExpiresAt(data.expiresAt || null);
      setNowTick(Date.now());
    } catch (err) {
      if (err.data?.seatMap) {
        setSeatMap(err.data.seatMap);
        setSelectedSeatIds(mineSeatIds(err.data.seatMap));
        setHoldExpiresAt(err.data.seatMap.holderExpiresAt || null);
      } else {
        await refreshSeats();
      }
      setFormError(err.message);
    } finally {
      holdingRef.current = false;
      setHolding(false);
    }
  }

  async function toggleSeat(seat) {
    if (holding || !['available', 'mine'].includes(seat.status)) return;
    const mapTier = tierForSeat(seatMap, seat.id);
    if (mapTier && seatTierId !== mapTier.id) {
      setFormError('Please choose seats from one ticket tier per booking.');
      return;
    }
    const isSelected = selectedSeatIds.includes(seat.id);
    let next = isSelected ? selectedSeatIds.filter((s) => s !== seat.id) : [...selectedSeatIds, seat.id];
    if (next.length > MAX_SEATS) {
      setFormError(`You can select up to ${MAX_SEATS} seats per booking.`);
      return;
    }
    if (!isSelected) {
      const existingLabels = seatLabelsFor(seatMap, selectedSeatIds).slice(0, 8).join(', ');
      setFormError(existingLabels ? '' : '');
    }
    await applyHold(next);
  }

  async function releaseSeats() {
    if (holding) return;
    holdingRef.current = true;
    setHolding(true);
    try {
      const data = await api(`/api/events/${id}/seats/release`, {
        method: 'POST',
        body: { holder, seatIds: [] },
      });
      if (data.seatMap) setSeatMap(data.seatMap);
      setSelectedSeatIds([]);
      setHoldExpiresAt(null);
    } catch (err) {
      setFormError(err.message);
    } finally {
      holdingRef.current = false;
      setHolding(false);
    }
  }

  async function switchSeatTier(nextTierId) {
    if (nextTierId === seatTierId || holding) return;
    if (selectedSeatIds.length) await releaseSeats();
    setSeatTierId(nextTierId);
    setFormError('');
  }

  async function runCheckout(booking, payment) {
    await loadRazorpayScript();
    return new Promise((resolve, reject) => {
      const rz = new window.Razorpay({
        key: payment.keyId,
        amount: payment.order.amount,
        currency: 'INR',
        name: event.title,
        description: `${payment.methodLabel} · ${booking.ref}`,
        order_id: payment.order.id,
        prefill: { name: booking.name, email: booking.email, contact: booking.phone || '' },
        notes: { bookingRef: booking.ref },
        ...checkoutOptionsFor(payment.methodId),
        handler: async (response) => {
          try {
            await api('/api/payments/verify', {
              method: 'POST',
              body: {
                bookingRef: booking.ref,
                razorpay_order_id: response.razorpay_order_id,
                razorpay_payment_id: response.razorpay_payment_id,
                razorpay_signature: response.razorpay_signature,
              },
            });
            resolve({ paid: true });
          } catch (err) {
            reject(err);
          }
        },
        modal: {
          ondismiss: () => resolve({ paid: false }),
        },
      });
      rz.on('payment.failed', (resp) => {
        reject(new Error(resp?.error?.description || 'Payment failed. Please try again.'));
      });
      rz.open();
    });
  }

  async function submit(e) {
    e.preventDefault();
    setFormError('');
    if (seated && selectedSeatIds.length === 0) return setFormError('Select at least one seat on the map first.');
    const chosenTier = seated ? activeSeatTier : tier;
    if (!chosenTier) return setFormError('Please select a ticket tier.');
    if (!phone.trim()) return setFormError('Enter your WhatsApp number for your QR pass.');
    if (!seated && (!quantity || quantity < 1)) return setFormError('Choose a ticket quantity.');
    setSubmitting(true);
    try {
      const body = {
        name,
        email,
        phone,
        tierId: chosenTier.id,
        quantity: bookingQty,
        holder,
        methodId: payMethod,
      };
      if (seated) body.seatIds = selectedSeatIds;
      const data = await api(`/api/events/${event.id}/bookings`, { method: 'POST', body });
      if (data.payment?.required) {
        setHoldExpiresAt(null);
        try {
          const outcome = await runCheckout(data.booking, data.payment);
          if (outcome.paid) {
            navigate(`/booking/${data.booking.ref}`);
            return;
          }
        } catch (payErr) {
          setFormError(payErr.message);
        }
        navigate(`/booking/${data.booking.ref}`);
        return;
      }
      setHoldExpiresAt(null);
      navigate(`/booking/${data.booking.ref}`);
    } catch (err) {
      setFormError(err.message);
      if (err.code === 'hold_expired' || err.status === 409) await refreshSeats();
    } finally {
      setSubmitting(false);
    }
  }

  if (loading) return <div className="page"><p className="muted">Loading event…</p></div>;
  if (error || !event) {
    return (
      <div className="page">
        <div className="panel narrow">
          <h2>Event not found</h2>
          <p className="muted">{error || 'This event does not exist or was removed.'}</p>
          <Link className="btn primary" to="/">Browse events</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="page detail-page">
      <Link className="back-link" to="/">← All events</Link>
      <div className={`detail-hero theme-${event.theme || 'sunset'}`}>
        <span className="event-badge">{event.category}</span>
        <h1>{event.title}</h1>
        <div className="detail-meta">
          <span>{fmtDate(event.date)}</span>
          <span>{event.venue}</span>
        </div>
      </div>

      <div className="detail-layout">
        <div className="detail-main">
          <div className="panel">
            <h3>About this event</h3>
            <p className="muted">{event.description}</p>
          </div>

          {seated && (
            <div className="panel seat-panel">
              <div className="section-head">
                <h3>Choose your seats</h3>
                {selectedSeatIds.length > 0 && (
                  <span className="pill ok" data-testid="seat-hold-timer">
                    Held {fmtCountdown(holdSeconds)}
                  </span>
                )}
              </div>
              <div className="chips seat-tier-tabs">
                {(seatMap?.tiers || []).map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    className={`chip ${seatTierId === t.id ? 'active' : ''}`}
                    onClick={() => switchSeatTier(t.id)}
                  >
                    {t.name} · {fmtMoney(t.price)}
                  </button>
                ))}
              </div>
              {activeSeatTier && (
                <>
                  <div className="seat-legend muted small">
                    <span><i className="seat-dot available" /> Available</span>
                    <span><i className="seat-dot mine" /> Selected by you</span>
                    <span><i className="seat-dot held" /> Held by another user</span>
                    <span><i className="seat-dot sold" /> Booked</span>
                  </div>
                  <div className="seat-map" role="grid" aria-label={`${activeSeatTier.name} seating map`}>
                    {activeSeatTier.rows.map((row) => (
                      <div className="seat-row" key={row.label}>
                        <span className="seat-row-label">{row.label}</span>
                        {row.seats.map((seat) => (
                          <button
                            key={seat.id}
                            type="button"
                            className={`seat ${seat.status}`}
                            disabled={holding || !['available', 'mine'].includes(seat.status)}
                            onClick={() => toggleSeat(seat)}
                            aria-label={`Seat ${seat.label} ${seat.status}`}
                            title={`Seat ${seat.label} — ${seat.status}`}
                          >
                            {seat.number}
                          </button>
                        ))}
                      </div>
                    ))}
                  </div>
                  <div className="seat-summary">
                    <span className="muted small">
                      {selectedLabels.length
                        ? `Selected: ${selectedLabels.join(', ')} · held for ${fmtCountdown(holdSeconds)}`
                        : 'Tap seats to hold them for 10 minutes. Held seats are blocked for other users.'}
                    </span>
                    {selectedSeatIds.length > 0 && (
                      <button className="btn ghost small" type="button" onClick={releaseSeats} disabled={holding}>
                        Release seats
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          {!seated && (
            <div className="panel">
              <h3>Tickets</h3>
              <div className="tier-list">
                {event.tiers.map((t) => {
                  const soldOut = t.remaining <= 0;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      className={`tier ${tierId === t.id ? 'active' : ''}`}
                      disabled={soldOut}
                      onClick={() => setTierId(t.id)}
                    >
                      <div className="tier-info">
                        <strong>{t.name}</strong>
                        <span className="muted small">{soldOut ? 'Sold out' : `${t.remaining} left`}</span>
                      </div>
                      <span className="tier-price">{fmtMoney(t.price)}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        <aside className="detail-side">
          <form className="panel booking-form" onSubmit={submit}>
            <h3>Book tickets</h3>
            {seated && activeSeatTier && (
              <p className="muted small">
                {activeSeatTier.name} · {selectedSeatIds.length} seat{selectedSeatIds.length === 1 ? '' : 's'} selected
              </p>
            )}
            {!seated && (
              <div className="field">
                <label className="field-label" htmlFor="quantity">Quantity</label>
                <input
                  id="quantity"
                  type="number"
                  min="1"
                  max={Math.max(1, maxQty)}
                  value={quantity}
                  onChange={(e) => setQuantity(Number(e.target.value) || 1)}
                  disabled={maxQty === 0}
                />
              </div>
            )}
            <div className="field">
              <label className="field-label" htmlFor="name">Full name</label>
              <input id="name" value={name} onChange={(e) => setName(e.target.value)} required minLength={2} maxLength={80} />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="email">Email</label>
              <input id="email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="phone">WhatsApp number</label>
              <input
                id="phone"
                type="tel"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder="+91 98765 43210"
                required
              />
              <span className="muted tiny">Your QR passes are sent to this number on WhatsApp after booking.</span>
            </div>

            <div className="pay-section">
              <span className="field-label">Payment method</span>
              <div className="pay-list">
                {methods.map((m) => (
                  <label key={m.id} className={`pay-option ${payMethod === m.id ? 'active' : ''}`}>
                    <input
                      type="radio"
                      name="payMethod"
                      value={m.id}
                      checked={payMethod === m.id}
                      onChange={() => setPayMethod(m.id)}
                    />
                    <span>
                      <strong>{m.label}</strong>
                      <span className="muted small">{m.hint}</span>
                    </span>
                  </label>
                ))}
              </div>
              {!onlinePay && (
                <p className="muted tiny">
                  Online gateway is not enabled yet — the booking is confirmed and payment is collected at the venue
                  counter.
                </p>
              )}
            </div>

            <div className="total-row">
              <span>Total</span>
              <strong>{fmtMoney(total)}</strong>
            </div>
            {formError && <div className="alert error" role="alert">{formError}</div>}
            <button className="btn primary" type="submit" disabled={submitting || holding || (seated ? selectedSeatIds.length === 0 : maxQty === 0)}>
              {submitting ? 'Processing…' : onlinePay && total > 0 ? 'Book & pay' : 'Confirm booking'}
            </button>
            <p className="muted tiny">
              By booking you agree that each QR pass is valid for one entry and will be scanned at the gate.
            </p>
          </form>
        </aside>
      </div>
    </div>
  );
}
