import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, fmtDate } from '../api.js';

export default function Pass() {
  const { token } = useParams();
  const [ticket, setTicket] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    api(`/api/tickets/${encodeURIComponent(token)}`)
      .then((data) => setTicket(data.ticket))
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  }, [token]);

  if (loading) return <div className="page"><p className="muted">Loading pass…</p></div>;
  if (error || !ticket) {
    return (
      <div className="page">
        <div className="panel narrow">
          <h2>Pass not found</h2>
          <p className="muted">{error || 'This pass code is not valid.'}</p>
          <Link className="btn primary" to="/">Browse events</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="page narrow-page">
      <div className={`full-pass theme-${ticket.event?.theme || 'sunset'}`}>
        <div className="full-pass-head">
          <span className="event-badge">{ticket.event?.category || 'Event'}</span>
          <h1>{ticket.event?.title}</h1>
          <p>{fmtDate(ticket.event?.date)}</p>
          <p>{ticket.event?.venue}</p>
        </div>
        <div className="full-pass-body">
          <img className="qr-img large" src={ticket.qr} alt={`QR pass ${ticket.token}`} />
          <div className="pass-code mono">{ticket.token}</div>
          <div className="stub-sep" />
          <div className="pass-holder">
            <div>
              <span className="stat-label">Attendee</span>
              <strong>{ticket.holder}</strong>
            </div>
            <div>
              <span className="stat-label">Tier</span>
              <strong>{ticket.tier?.name}</strong>
            </div>
            <div>
              <span className="stat-label">Status</span>
              {ticket.scannedAt ? (
                <strong className="status-used">Scanned {fmtDate(ticket.scannedAt)}</strong>
              ) : (
                <strong className="status-valid">Ready for entry</strong>
              )}
            </div>
          </div>
        </div>
      </div>
      <p className="muted small center">Present this QR at the gate. One scan per pass.</p>
    </div>
  );
}
