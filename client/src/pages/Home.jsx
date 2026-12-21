import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, fmtDate, fmtMoney } from '../api.js';

export default function Home() {
  const [events, setEvents] = useState([]);
  const [categories, setCategories] = useState([]);
  const [category, setCategory] = useState('All');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    api('/api/events')
      .then((data) => {
        setEvents(data.events);
        setCategories(['All', ...new Set(data.events.map((e) => e.category))]);
      })
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  }, []);

  const visible = useMemo(
    () => (category === 'All' ? events : events.filter((e) => e.category === category)),
    [events, category]
  );

  return (
    <div className="page">
      <section className="hero">
        <div className="hero-text">
          <span className="eyebrow">Live events · Movies · Concerts</span>
          <h1>Book your seat. Get your QR pass. Walk right in.</h1>
          <p>
            Pick an event, reserve your tickets in seconds and receive an instant QR pass for the gate. Staff scan
            passes at the entrance to check guests in.
          </p>
          <div className="hero-actions">
            <a className="btn primary" href="#events">
              Browse events
            </a>
            <Link className="btn ghost" to="/admin">
              Manage events
            </Link>
          </div>
        </div>
        <div className="hero-art" aria-hidden="true">
          <div className="ticket-stub">
            <div className="stub-band">ADMIT ONE</div>
            <div className="stub-body">
              <div className="qr-mini" />
              <div>
                <div className="stub-title">GatePass QR</div>
                <div className="stub-sub">Scanned at the gate</div>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section id="events" className="section">
        <div className="section-head">
          <h2>Upcoming events</h2>
          <div className="chips" role="tablist" aria-label="Filter by category">
            {categories.map((c) => (
              <button
                key={c}
                type="button"
                role="tab"
                aria-selected={category === c}
                className={`chip ${category === c ? 'active' : ''}`}
                onClick={() => setCategory(c)}
              >
                {c}
              </button>
            ))}
          </div>
        </div>

        {loading && <p className="muted">Loading events…</p>}
        {error && <div className="alert error">{error}</div>}
        {!loading && !error && visible.length === 0 && (
          <div className="panel">
            <p className="muted">No events listed yet. Add one from the admin dashboard.</p>
          </div>
        )}

        <div className="grid cards">
          {visible.map((ev) => (
            <EventCard key={ev.id} event={ev} />
          ))}
        </div>
      </section>
    </div>
  );
}

function EventCard({ event }) {
  const prices = event.tiers.map((t) => t.price);
  const from = prices.length ? Math.min(...prices) : 0;
  return (
    <Link to={`/events/${event.id}`} className={`event-card theme-${event.theme}`}>
      <div className="event-cover">
        <span className="event-badge">{event.category}</span>
        <div className="cover-date">
          <span className="cover-day">{new Date(event.date).getDate()}</span>
          <span className="cover-month">
            {new Date(event.date).toLocaleString(undefined, { month: 'short' })}
          </span>
        </div>
      </div>
      <div className="event-body">
        <h3>{event.title}</h3>
        <p className="muted small">{fmtDate(event.date)}</p>
        <p className="muted small">{event.venue}</p>
        <div className="event-foot">
          <span className="price">From {fmtMoney(from)}</span>
          {event.soldOut ? (
            <span className="pill danger">Sold out</span>
          ) : event.remaining <= 20 ? (
            <span className="pill warn">{event.remaining} left</span>
          ) : (
            <span className="pill ok">{event.remaining} available</span>
          )}
        </div>
      </div>
    </Link>
  );
}
