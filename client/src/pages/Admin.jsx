import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, fmtDate, fmtMoney, getAdminKey, setAdminKey } from '../api.js';

const CATEGORIES = ['Concert', 'Movie', 'Theatre', 'Sports', 'Comedy', 'Conference', 'Other'];
const THEMES = ['sunset', 'ocean', 'violet', 'forest', 'noir'];

function toLocalInput(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const blankForm = {
  title: '',
  category: 'Concert',
  venue: '',
  date: '',
  description: '',
  theme: 'sunset',
  tiers: [{ name: 'General Admission', price: '499', quantity: '100', seating: { enabled: false, rows: '10', seatsPerRow: '10' } }],
};

export default function Admin() {
  const [authed, setAuthed] = useState(Boolean(getAdminKey()));
  const [passcode, setPasscode] = useState('');
  const [authError, setAuthError] = useState('');
  const [events, setEvents] = useState([]);
  const [loading, setLoading] = useState(false);
  const [view, setView] = useState('list'); // list | form | bookings
  const [form, setForm] = useState(blankForm);
  const [editingId, setEditingId] = useState(null);
  const [formError, setFormError] = useState('');
  const [saving, setSaving] = useState(false);
  const [selected, setSelected] = useState(null); // { event, bookings, scans }
  const [notice, setNotice] = useState('');

  const loadEvents = useCallback(async () => {
    setLoading(true);
    try {
      const data = await api('/api/admin/events', { admin: true });
      setEvents(data.events);
      setAuthError('');
    } catch (err) {
      if (err.status === 401) {
        setAuthed(false);
        setAdminKey('');
        setAuthError('Session expired — please sign in again.');
      } else {
        setAuthError(err.message);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (authed) loadEvents();
  }, [authed, loadEvents]);

  async function login(e) {
    e.preventDefault();
    setAuthError('');
    try {
      await api('/api/admin/login', { method: 'POST', body: { passcode } });
      setAdminKey(passcode);
      setAuthed(true);
      setPasscode('');
    } catch (err) {
      setAuthError(err.message);
    }
  }

  function logout() {
    setAdminKey('');
    setAuthed(false);
    setEvents([]);
    setView('list');
  }

  function openCreate() {
    setForm({ ...blankForm, tiers: blankForm.tiers.map((t) => ({ ...t, seating: { ...t.seating } })) });
    setEditingId(null);
    setFormError('');
    setView('form');
    setNotice('');
  }

  function openEdit(ev) {
    setForm({
      title: ev.title,
      category: CATEGORIES.includes(ev.category) ? ev.category : 'Other',
      venue: ev.venue,
      date: toLocalInput(ev.date),
      description: ev.description || '',
      theme: ev.theme || 'sunset',
      tiers: ev.tiers.map((t) => ({
        id: t.id,
        name: t.name,
        price: String(t.price),
        quantity: String(t.quantity),
        sold: t.sold,
        seating: t.seating
          ? { enabled: true, rows: String(t.seating.rows), seatsPerRow: String(t.seating.seatsPerRow) }
          : { enabled: false, rows: '10', seatsPerRow: '10' },
      })),
    });
    setEditingId(ev.id);
    setFormError('');
    setView('form');
    setNotice('');
  }

  function updateTier(index, patch) {
    setForm((f) => ({
      ...f,
      tiers: f.tiers.map((t, i) => (i === index ? { ...t, ...patch } : t)),
    }));
  }

  function addTier() {
    setForm((f) => ({
      ...f,
      tiers: [...f.tiers, { name: '', price: '299', quantity: '50', seating: { enabled: false, rows: '10', seatsPerRow: '10' } }],
    }));
  }

  function removeTier(index) {
    setForm((f) => ({ ...f, tiers: f.tiers.filter((_, i) => i !== index) }));
  }

  async function save(e) {
    e.preventDefault();
    setFormError('');
    setSaving(true);
    const payload = {
      title: form.title,
      category: form.category,
      venue: form.venue,
      date: form.date ? new Date(form.date).toISOString() : '',
      description: form.description,
      theme: form.theme,
      tiers: form.tiers.map((t) => ({
        id: t.id,
        name: t.name,
        price: Number(t.price),
        quantity: t.seating?.enabled
          ? Number(t.seating.rows) * Number(t.seating.seatsPerRow)
          : Number(t.quantity),
        seating: t.seating?.enabled
          ? { rows: Number(t.seating.rows), seatsPerRow: Number(t.seating.seatsPerRow) }
          : null,
      })),
    };
    try {
      if (editingId) {
        await api(`/api/admin/events/${editingId}`, { method: 'PUT', body: payload, admin: true });
        setNotice('Event updated.');
      } else {
        await api('/api/admin/events', { method: 'POST', body: payload, admin: true });
        setNotice('Event created and published.');
      }
      setView('list');
      await loadEvents();
    } catch (err) {
      setFormError(err.message);
    } finally {
      setSaving(false);
    }
  }

  async function remove(ev) {
    if (!window.confirm(`Delete "${ev.title}"? All its bookings and passes will be removed.`)) return;
    try {
      await api(`/api/admin/events/${ev.id}`, { method: 'DELETE', admin: true });
      setNotice('Event deleted.');
      await loadEvents();
    } catch (err) {
      setAuthError(err.message);
    }
  }

  async function openBookings(ev) {
    try {
      const data = await api(`/api/admin/events/${ev.id}/bookings`, { admin: true });
      const scans = await api(`/api/admin/events/${ev.id}/scans`, { admin: true });
      setSelected({ event: data.event, bookings: data.bookings, scans: scans.scans });
      setView('bookings');
    } catch (err) {
      setAuthError(err.message);
    }
  }

  if (!authed) {
    return (
      <div className="page narrow-page">
        <form className="panel auth-panel" onSubmit={login}>
          <h2>Organiser sign in</h2>
          <p className="muted small">
            Manage events, view bookings and open the gate scanner. Enter the admin passcode to continue.
          </p>
          <label className="field">
            <span>Admin passcode</span>
            <input
              type="password"
              value={passcode}
              onChange={(e) => setPasscode(e.target.value)}
              placeholder="Passcode"
              autoFocus
              required
            />
          </label>
          {authError && <div className="alert error">{authError}</div>}
          <button className="btn primary block" type="submit">Sign in</button>
          <p className="muted tiny">
            Default passcode is <code>admin123</code> — set ADMIN_PASSCODE in the environment to change it.
          </p>
        </form>
      </div>
    );
  }

  return (
    <div className="page">
      <div className="admin-top">
        <div>
          <span className="eyebrow">Admin dashboard</span>
          <h1>{view === 'form' ? (editingId ? 'Edit event' : 'Add a new event') : view === 'bookings' ? selected?.event?.title : 'Your events'}</h1>
        </div>
        <div className="admin-actions">
          {view === 'list' && (
            <button className="btn primary" type="button" onClick={openCreate}>+ New event</button>
          )}
          {view !== 'list' && (
            <button className="btn ghost" type="button" onClick={() => { setView('list'); setNotice(''); }}>
              ← Back to events
            </button>
          )}
          <Link className="btn ghost" to="/gate">Gate scanner</Link>
          <button className="btn ghost" type="button" onClick={logout}>Sign out</button>
        </div>
      </div>

      {notice && <div className="alert ok">{notice}</div>}
      {authError && <div className="alert error">{authError}</div>}
      {loading && <p className="muted">Loading…</p>}

      {view === 'list' && (
        <>
          <div className="stat-cards">
            <StatCard label="Events" value={events.length} />
            <StatCard label="Tickets sold" value={events.reduce((n, e) => n + e.sold, 0)} />
            <StatCard label="Checked in" value={events.reduce((n, e) => n + e.checkedIn, 0)} />
            <StatCard label="Revenue" value={fmtMoney(events.reduce((n, e) => n + (e.revenue || 0), 0))} />
          </div>

          {!loading && events.length === 0 && (
            <div className="panel">
              <p className="muted">No events yet. Create your first event with “+ New event”.</p>
            </div>
          )}

          <div className="admin-events">
            {events.map((ev) => (
              <div key={ev.id} className="panel admin-event">
                <div className="admin-event-head">
                  <div>
                    <span className="pill info">{ev.category}</span>
                    <h3>{ev.title}</h3>
                    <p className="muted small">{fmtDate(ev.date)} · {ev.venue}</p>
                  </div>
                  <div className="admin-event-btns">
                    <button className="btn ghost small" type="button" onClick={() => openBookings(ev)}>
                      Attendees &amp; check-ins
                    </button>
                    <button className="btn ghost small" type="button" onClick={() => openEdit(ev)}>Edit</button>
                    <Link className="btn ghost small" to={`/gate?eventId=${encodeURIComponent(ev.id)}`}>Gate</Link>
                    <button className="btn danger small" type="button" onClick={() => remove(ev)}>Delete</button>
                  </div>
                </div>
                <div className="admin-event-stats">
                  <span><strong>{ev.sold}</strong> / {ev.capacity} sold</span>
                  <span><strong>{ev.checkedIn}</strong> checked in</span>
                  <span><strong>{fmtMoney(ev.revenue)}</strong> revenue</span>
                  {ev.soldOut && <span className="pill danger">Sold out</span>}
                  <Link className="link small" to={`/events/${ev.id}`}>View public page →</Link>
                </div>
                <div className="tier-chips">
                  {ev.tiers.map((t) => (
                    <span key={t.id} className="tier-chip">
                      {t.name} · {fmtMoney(t.price)} · {t.sold}/{t.quantity} sold
                    </span>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </>
      )}

      {view === 'form' && (
        <form className="panel event-form" onSubmit={save}>
          <div className="form-grid">
            <label className="field">
              <span>Event title</span>
              <input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="Midnight Skyline Live" required />
            </label>
            <label className="field">
              <span>Category</span>
              <select value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>
                {CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </label>
            <label className="field">
              <span>Venue</span>
              <input value={form.venue} onChange={(e) => setForm({ ...form, venue: e.target.value })} placeholder="Grand Arena, Hall A" required />
            </label>
            <label className="field">
              <span>Date &amp; time</span>
              <input type="datetime-local" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} required />
            </label>
            <label className="field">
              <span>Cover theme</span>
              <select value={form.theme} onChange={(e) => setForm({ ...form, theme: e.target.value })}>
                {THEMES.map((t) => <option key={t} value={t}>{t[0].toUpperCase() + t.slice(1)}</option>)}
              </select>
            </label>
            <label className="field span-2">
              <span>Description</span>
              <textarea rows="3" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder="What can attendees expect?" />
            </label>
          </div>

          <h3>Ticket tiers</h3>
          <div className="tier-editor">
            {form.tiers.map((t, i) => (
              <div key={i} className="tier-item">
                <div className="tier-row">
                  <input
                    aria-label="Tier name"
                    placeholder="Tier name"
                    value={t.name}
                    onChange={(e) => updateTier(i, { name: e.target.value })}
                    required
                  />
                  <input
                    aria-label="Price (INR)"
                    type="number"
                    min="0"
                    step="0.01"
                    placeholder="Price (₹)"
                    value={t.price}
                    onChange={(e) => updateTier(i, { price: e.target.value })}
                    required
                  />
                  <input
                    aria-label="Quantity"
                    type="number"
                    min="1"
                    step="1"
                    placeholder="Quantity"
                    value={
                      t.seating?.enabled
                        ? String(Math.max(0, Number(t.seating.rows) || 0) * Math.max(0, Number(t.seating.seatsPerRow) || 0))
                        : t.quantity
                    }
                    onChange={(e) => updateTier(i, { quantity: e.target.value })}
                    disabled={Boolean(t.seating?.enabled)}
                    title={t.seating?.enabled ? 'Capacity comes from the seating layout' : 'Quantity'}
                    required
                  />
                  <button
                    className="btn danger small"
                    type="button"
                    onClick={() => removeTier(i)}
                    disabled={form.tiers.length === 1 || t.sold > 0}
                    title={t.sold > 0 ? 'Tickets already sold for this tier' : 'Remove tier'}
                  >
                    ✕
                  </button>
                </div>
                <div className="tier-seating-row">
                  <label className="check-inline">
                    <input
                      type="checkbox"
                      checked={Boolean(t.seating?.enabled)}
                      disabled={t.sold > 0 && !t.seating?.enabled}
                      onChange={(e) =>
                        updateTier(i, { seating: { ...t.seating, enabled: e.target.checked } })
                      }
                    />
                    <span>Assigned seating for this tier</span>
                  </label>
                  {t.seating?.enabled && (
                    <>
                      <label className="seating-num">
                        <span>Rows</span>
                        <input
                          aria-label="Seat rows"
                          type="number"
                          min="1"
                          max="50"
                          value={t.seating.rows}
                          onChange={(e) => updateTier(i, { seating: { ...t.seating, rows: e.target.value } })}
                          required
                        />
                      </label>
                      <label className="seating-num">
                        <span>Seats / row</span>
                        <input
                          aria-label="Seats per row"
                          type="number"
                          min="1"
                          max="50"
                          value={t.seating.seatsPerRow}
                          onChange={(e) =>
                            updateTier(i, { seating: { ...t.seating, seatsPerRow: e.target.value } })
                          }
                          required
                        />
                      </label>
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
          <button className="btn ghost small" type="button" onClick={addTier} disabled={form.tiers.length >= 8}>
            + Add tier
          </button>

          {formError && <div className="alert error">{formError}</div>}
          <div className="form-actions">
            <button className="btn primary" type="submit" disabled={saving}>
              {saving ? 'Saving…' : editingId ? 'Save changes' : 'Publish event'}
            </button>
            <button className="btn ghost" type="button" onClick={() => setView('list')}>Cancel</button>
          </div>
        </form>
      )}

      {view === 'bookings' && selected && (
        <>
          <div className="stat-cards">
            <StatCard label="Tickets sold" value={selected.event.sold} />
            <StatCard label="Checked in" value={selected.event.checkedIn} />
            <StatCard label="Remaining" value={selected.event.remaining} />
            <StatCard label="Revenue" value={fmtMoney(selected.event.revenue)} />
          </div>

          <div className="panel">
            <h3>Bookings</h3>
            {selected.bookings.length === 0 && <p className="muted">No bookings yet for this event.</p>}
            <div className="table-wrap">
              {selected.bookings.length > 0 && (
                <table className="table">
                  <thead>
                    <tr>
                      <th>Reference</th>
                      <th>Attendee</th>
                      <th>Seats</th>
                      <th>Tickets</th>
                      <th>Total</th>
                      <th>Booked</th>
                      <th>Passes</th>
                    </tr>
                  </thead>
                  <tbody>
                    {selected.bookings.map((b) => (
                      <tr key={b.id}>
                        <td className="mono">{b.ref}</td>
                        <td>
                          <div>{b.name}</div>
                          <div className="muted small">{b.email}</div>
                        </td>
                        <td>
                          {b.seats?.length ? (
                            <div className="token-list">
                              {b.seats.map((s) => (
                                <span key={s.id} className="pill mono">
                                  {s.label}
                                </span>
                              ))}
                            </div>
                          ) : (
                            <span className="muted">{b.quantity} general</span>
                          )}
                        </td>
                        <td>{b.quantity}</td>
                        <td>{fmtMoney(b.total)}</td>
                        <td>{fmtDate(b.createdAt)}</td>
                        <td>
                          <div className="token-list">
                            {b.tickets.map((t) => (
                              <span key={t.id} className={`pill ${t.scannedAt ? 'warn' : 'ok'} mono`} title={t.scannedAt ? `Scanned ${fmtDate(t.scannedAt)}` : 'Not scanned yet'}>
                                {t.token}
                              </span>
                            ))}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>

          <div className="panel">
            <h3>Recent gate scans</h3>
            {selected.scans.length === 0 && <p className="muted">No passes have been scanned yet.</p>}
            {selected.scans.length > 0 && (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Pass</th>
                      <th>Holder</th>
                      <th>Tier</th>
                      <th>Scanned at</th>
                    </tr>
                  </thead>
                  <tbody>
                    {selected.scans.map((s) => (
                      <tr key={s.token}>
                        <td className="mono">{s.token}</td>
                        <td>{s.holder}</td>
                        <td>{s.tierName}</td>
                        <td>{fmtDate(s.scannedAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function StatCard({ label, value }) {
  return (
    <div className="panel stat-card">
      <span className="stat-label">{label}</span>
      <strong className="stat-value">{value}</strong>
    </div>
  );
}
