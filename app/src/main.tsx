import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, NavLink, Outlet, Route, Routes } from 'react-router-dom';
import { AuctionRoom } from './AuctionRoom';
import type { Role } from './api';
import { AuthProvider, RequireRole, useAuth } from './auth';
import { Browse, MyBids } from './Bidder';
import { Login } from './Login';
import { AuctionForm, MyAuctions } from './Seller';
import './styles.css';

const menu: Record<Role, [path: string, label: string][]> = {
  seller: [['/seller', 'My auctions'], ['/browse', 'All auctions']],
  bidder: [['/bidder', 'Auctions'], ['/bidder/my-bids', 'My bids']],
  admin: [['/admin', 'Fraud alerts'], ['/browse', 'All auctions']],
};

function Layout() {
  const { user, logout } = useAuth();
  if (!user) return <Navigate to="/login" replace />;
  return (
    <>
      <header>
        <strong>BidPulse</strong>
        <nav>
          {menu[user.role].map(([path, label]) => (
            <NavLink key={path} to={path} end>{label}</NavLink>
          ))}
        </nav>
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
            <Route path="/browse" element={<Browse />} />
            <Route path="/auction/:id" element={<AuctionRoom />} />
            <Route element={<RequireRole role="seller" />}>
              <Route path="/seller" element={<MyAuctions />} />
              <Route path="/seller/new" element={<AuctionForm key="new" />} />
              <Route path="/seller/:id/edit" element={<AuctionForm key="edit" />} />
            </Route>
            <Route element={<RequireRole role="bidder" />}>
              <Route path="/bidder" element={<Browse />} />
              <Route path="/bidder/my-bids" element={<MyBids />} />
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
