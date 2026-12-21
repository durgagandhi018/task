import { Routes, Route, Link, NavLink, useLocation } from 'react-router-dom';
import Home from './pages/Home.jsx';
import EventDetail from './pages/EventDetail.jsx';
import BookingPage from './pages/BookingPage.jsx';
import Pass from './pages/Pass.jsx';
import Admin from './pages/Admin.jsx';
import Gate from './pages/Gate.jsx';

export default function App() {
  const location = useLocation();
  const staffArea = location.pathname.startsWith('/admin') || location.pathname.startsWith('/gate');
  return (
    <div className="app">
      <header className="topbar">
        <Link to="/" className="brand">
          <span className="brand-mark">◈</span>
          <span>
            Gate<strong>Pass</strong>
          </span>
        </Link>
        <nav className="nav">
          {staffArea ? (
            <>
              <NavLink to="/admin">Admin</NavLink>
              <NavLink to="/gate">Gate Scanner</NavLink>
              <Link to="/">Public site</Link>
            </>
          ) : (
            <NavLink to="/" end>
              Events
            </NavLink>
          )}
        </nav>
      </header>
      <main key={location.pathname} className="main">
        <Routes>
          <Route path="/" element={<Home />} />
          <Route path="/events/:id" element={<EventDetail />} />
          <Route path="/booking/:ref" element={<BookingPage />} />
          <Route path="/pass/:token" element={<Pass />} />
          <Route path="/admin" element={<Admin />} />
          <Route path="/gate" element={<Gate />} />
          <Route path="*" element={<NotFound />} />
        </Routes>
      </main>
      <footer className="footer">
        <span>GatePass · event ticketing with QR passes, UPI &amp; card payments</span>
      </footer>
    </div>
  );
}

function NotFound() {
  return (
    <div className="panel narrow">
      <h2>Page not found</h2>
      <p className="muted">The page you were looking for does not exist.</p>
      <Link className="btn primary" to="/">
        Browse events
      </Link>
    </div>
  );
}
