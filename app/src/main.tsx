import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, NavLink, Outlet, Route, Routes } from 'react-router-dom';
import { FraudAlerts, PersonPage } from './Admin';
import { AuctionRoom } from './AuctionRoom';
import type { Role } from './api';
import { AuthProvider, RequireRole, useAuth } from './auth';
import { Browse, MyBids } from './Bidder';
import { Login } from './Login';
import { BidderPayments, SellerSales } from './Payments';
import { AuctionForm, MyAuctions } from './Seller';
import './styles.css';

const menu: Record<Role, [path: string, label: string][]> = {
  seller: [['/seller', 'My auctions'], ['/seller/sales', 'Sales'], ['/browse', 'All auctions']],
  bidder: [['/bidder', 'Auctions'], ['/bidder/my-bids', 'My bids'], ['/bidder/payments', 'Payments']],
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
        {user.status === 'suspended' && <p className="banner" role="status">Your account is suspended. You can look around, but not bid or sell.</p>}
        <Outlet />
      </main>
    </>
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
              <Route path="/seller/sales" element={<SellerSales />} />
              <Route path="/seller/new" element={<AuctionForm key="new" />} />
              <Route path="/seller/:id/edit" element={<AuctionForm key="edit" />} />
            </Route>
            <Route element={<RequireRole role="bidder" />}>
              <Route path="/bidder" element={<Browse />} />
              <Route path="/bidder/my-bids" element={<MyBids />} />
              <Route path="/bidder/payments" element={<BidderPayments />} />
            </Route>
            <Route element={<RequireRole role="admin" />}>
              <Route path="/admin" element={<FraudAlerts />} />
              <Route path="/admin/users/:id" element={<PersonPage key="person" />} />
            </Route>
          </Route>
          <Route path="*" element={<Navigate to="/login" replace />} />
        </Routes>
      </AuthProvider>
    </BrowserRouter>
  </StrictMode>,
);
