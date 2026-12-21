import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Html5Qrcode, Html5QrcodeSupportedFormats } from 'html5-qrcode';
import { api, fmtDate, getAdminKey } from '../api.js';

const READER_ID = 'gate-qr-reader';

export default function Gate() {
  const [params] = useSearchParams();
  const [events, setEvents] = useState([]);
  const [eventId, setEventId] = useState(params.get('eventId') || '');
  const [code, setCode] = useState('');
  const [result, setResult] = useState(null);
  const [history, setHistory] = useState([]);
  const [busy, setBusy] = useState(false);
  const [authError, setAuthError] = useState(false);
  const [cameraState, setCameraState] = useState('idle'); // idle | starting | running | error
  const [cameraError, setCameraError] = useState('');
  const [fileError, setFileError] = useState('');

  const scannerRef = useRef(null);
  const busyRef = useRef(false);
  const lastScanRef = useRef({ code: '', at: 0 });
  const hasKey = Boolean(getAdminKey());

  useEffect(() => {
    if (!hasKey) return;
    api('/api/admin/events', { admin: true })
      .then((data) => setEvents(data.events))
      .catch((err) => {
        if (err.status === 401) setAuthError(true);
      });
  }, [hasKey]);

  const submitCode = useCallback(
    async (raw, opts = {}) => {
      const value = String(raw || '').trim();
      if (!value) return;
      if (busyRef.current) return;
      const now = Date.now();
      // Throttle only repeated camera frames of the same code; explicit scans must always be re-validated.
      if (opts.fromCamera && lastScanRef.current.code === value && now - lastScanRef.current.at < 3000) return;
      lastScanRef.current = { code: value, at: now };
      busyRef.current = true;
      setBusy(true);
      setFileError('');
      try {
        const data = await api('/api/gate/scan', {
          method: 'POST',
          admin: true,
          body: { code: value, eventId: eventId || undefined },
        });
        const entry = { ...data, key: `${now}-${Math.random()}`, input: value };
        setResult(entry);
        setHistory((h) => [entry, ...h].slice(0, 12));
        setCode('');
      } catch (err) {
        if (err.status === 401) {
          setAuthError(true);
          return;
        }
        const body = err.data || { status: 'invalid', error: err.message };
        const entry = { ...body, key: `${now}-${Math.random()}`, input: value };
        setResult(entry);
        setHistory((h) => [entry, ...h].slice(0, 12));
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [eventId]
  );

  const stopCamera = useCallback(async () => {
    const scanner = scannerRef.current;
    if (!scanner) return;
    scannerRef.current = null;
    try {
      await scanner.stop();
      scanner.clear();
    } catch {
      /* already stopped */
    }
    setCameraState('idle');
  }, []);

  useEffect(() => () => { stopCamera(); }, [stopCamera]);

  async function startCamera() {
    setCameraError('');
    setCameraState('starting');
    try {
      if (scannerRef.current) await stopCamera();
      const scanner = new Html5Qrcode(READER_ID, {
        formatsToSupport: [Html5QrcodeSupportedFormats.QR_CODE],
        verbose: false,
      });
      scannerRef.current = scanner;
      await scanner.start(
        { facingMode: 'environment' },
        { fps: 10, qrbox: { width: 220, height: 220 } },
        (decodedText) => {
          submitCode(decodedText, { fromCamera: true });
        },
        () => {
          /* per-frame decode misses are expected */
        }
      );
      setCameraState('running');
    } catch (err) {
      scannerRef.current = null;
      setCameraState('error');
      setCameraError(
        'Camera unavailable on this device. Use “Scan QR image” or type the pass code below instead.'
      );
    }
  }

  async function scanFile(e) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setFileError('');
    let scanner;
    try {
      scanner = new Html5Qrcode(READER_ID, {
        formatsToSupport: [Html5QrcodeSupportedFormats.QR_CODE],
        verbose: false,
      });
      if (cameraState === 'running') await stopCamera();
      const text = await scanner.scanFile(file, false);
      await submitCode(text);
    } catch {
      setFileError('Could not read a QR code from that image.');
    } finally {
      try {
        scanner?.clear();
      } catch {
        /* ignore */
      }
    }
  }

  if (!hasKey || authError) {
    return (
      <div className="page narrow-page">
        <div className="panel auth-panel">
          <h2>Gate scanner locked</h2>
          <p className="muted">Sign in with the organiser passcode first, then return to the gate scanner.</p>
          <Link className="btn primary block" to="/admin">Go to sign in</Link>
        </div>
      </div>
    );
  }

  const selectedEvent = events.find((e) => e.id === eventId);

  return (
    <div className="page">
      <div className="admin-top">
        <div>
          <span className="eyebrow">Gate check-in</span>
          <h1>Scan QR passes</h1>
        </div>
        <div className="admin-actions">
          <Link className="btn ghost" to="/admin">← Admin dashboard</Link>
        </div>
      </div>

      <div className="gate-layout">
        <div className="gate-main">
          <div className="panel">
            <label className="field">
              <span>Gate for event</span>
              <select value={eventId} onChange={(e) => { setEventId(e.target.value); setResult(null); }}>
                <option value="">Any event (no event restriction)</option>
                {events.map((ev) => (
                  <option key={ev.id} value={ev.id}>
                    {ev.title} — {fmtDate(ev.date)}
                  </option>
                ))}
              </select>
            </label>
            {selectedEvent && (
              <p className="muted small">
                {selectedEvent.checkedIn} of {selectedEvent.sold} sold tickets already checked in. Passes for other events
                will be rejected.
              </p>
            )}
          </div>

          <div className="panel scanner-panel">
            <div id={READER_ID} className="reader" />
            {cameraState !== 'running' ? (
              <>
                <div className="scan-illustration" aria-hidden="true">
                  <div className="scan-frame" />
                </div>
                <div className="scanner-actions">
                  <button className="btn primary" type="button" onClick={startCamera} disabled={cameraState === 'starting'}>
                    {cameraState === 'starting' ? 'Starting camera…' : 'Start camera scanner'}
                  </button>
                  <label className="btn ghost file-btn">
                    Scan QR image
                    <input type="file" accept="image/*" onChange={scanFile} hidden />
                  </label>
                </div>
                {cameraState === 'error' && <div className="alert warn">{cameraError}</div>}
                {fileError && <div className="alert error">{fileError}</div>}
              </>
            ) : (
              <div className="scanner-actions">
                <p className="muted small">Camera live — point the QR pass at the frame.</p>
                <button className="btn ghost" type="button" onClick={stopCamera}>Stop camera</button>
              </div>
            )}
          </div>

          <form
            className="panel manual-scan"
            onSubmit={(e) => {
              e.preventDefault();
              submitCode(code);
            }}
          >
            <label className="field">
              <span>Or type the pass code printed under the QR</span>
              <div className="manual-row">
                <input
                  className="mono"
                  placeholder="XXXX-XXXX-XXXX"
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  autoComplete="off"
                  spellCheck="false"
                />
                <button className="btn primary" type="submit" disabled={busy || !code.trim()}>
                  {busy ? 'Checking…' : 'Validate pass'}
                </button>
              </div>
            </label>
          </form>
        </div>

        <aside className="gate-side">
          <div className={`result-card ${result ? `res-${result.status}` : 'res-idle'}`} data-status={result?.status || 'idle'}>
            {!result && (
              <>
                <span className="res-icon">◈</span>
                <h3>Waiting for a pass</h3>
                <p className="muted small">Scan a QR pass or enter its code to check the guest in.</p>
              </>
            )}
            {result && (
              <>
                <span className="res-badge">
                  {result.status === 'valid' && 'ADMIT — ENTRY APPROVED'}
                  {result.status === 'duplicate' && 'ALREADY SCANNED'}
                  {result.status === 'wrong_event' && 'WRONG EVENT'}
                  {result.status === 'invalid' && 'INVALID PASS'}
                </span>
                <span className="res-icon">
                  {result.status === 'valid' ? '✓' : result.status === 'invalid' ? '✕' : '!'}
                </span>
                {result.ticket && (
                  <dl className="res-details">
                    <div><dt>Holder</dt><dd>{result.ticket.holder}</dd></div>
                    <div><dt>Pass code</dt><dd className="mono">{result.ticket.token}</dd></div>
                    {result.event && (
                      <div><dt>Event</dt><dd>{result.event.title}</dd></div>
                    )}
                    {result.tier && (
                      <div><dt>Tier</dt><dd>{result.tier.name}</dd></div>
                    )}
                    {result.status === 'valid' && (
                      <div><dt>Checked in</dt><dd>{fmtDate(result.ticket.scannedAt)}</dd></div>
                    )}
                    {result.status === 'duplicate' && (
                      <div><dt>First scanned</dt><dd>{fmtDate(result.ticket.scannedAt)}</dd></div>
                    )}
                  </dl>
                )}
                {result.error && <p className="res-message">{result.error}</p>}
                {result.status === 'invalid' && result.input && (
                  <p className="muted small mono">{result.input}</p>
                )}
              </>
            )}
          </div>

          <div className="panel">
            <h3>Recent scans</h3>
            {history.length === 0 && <p className="muted small">Scans on this gate device will appear here.</p>}
            <ul className="scan-log">
              {history.map((h) => (
                <li key={h.key} className={`log-${h.status}`}>
                  <span className="log-dot" />
                  <span className="log-body">
                    <strong>{h.ticket?.holder || h.input || 'Unknown'}</strong>
                    <span className="muted small">
                      {h.status === 'valid' && 'Admitted'}
                      {h.status === 'duplicate' && 'Duplicate scan'}
                      {h.status === 'wrong_event' && 'Wrong event'}
                      {h.status === 'invalid' && 'Invalid code'}
                      {' · '}
                      {h.ticket?.token || '—'}
                    </span>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </aside>
      </div>
    </div>
  );
}
