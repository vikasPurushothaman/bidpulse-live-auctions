import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Outlet, Route, Routes } from 'react-router-dom';
import { AuthProvider, RequireRole, useAuth } from './auth';
import { Login } from './Login';
import './styles.css';

function Layout() {
  const { user, logout } = useAuth();
  if (!user) return <Navigate to="/login" replace />;
  return (
    <>
      <header>
        <strong>BidPulse</strong>
        <span className="muted">
          {user.name} ({user.role})
        </span>
        <button onClick={logout}>Log out</button>
      </header>
      <main className="page">
        <Outlet />
      </main>
    </>
  );
}

function Placeholder({ title, text }: { title: string; text: string }) {
  return (
    <section className="card">
      <h1>{title}</h1>
      <p className="muted">{text}</p>
    </section>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <AuthProvider>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route element={<Layout />}>
            <Route element={<RequireRole role="seller" />}>
              <Route path="/seller" element={<Placeholder title="My auctions" text="Your listings will appear here." />} />
            </Route>
            <Route element={<RequireRole role="bidder" />}>
              <Route path="/bidder" element={<Placeholder title="Auctions" text="Live and upcoming auctions will appear here." />} />
            </Route>
            <Route element={<RequireRole role="admin" />}>
              <Route path="/admin" element={<Placeholder title="Fraud alerts" text="Alerts to review will appear here." />} />
            </Route>
          </Route>
          <Route path="*" element={<Navigate to="/login" replace />} />
        </Routes>
      </AuthProvider>
    </BrowserRouter>
  </StrictMode>,
);
