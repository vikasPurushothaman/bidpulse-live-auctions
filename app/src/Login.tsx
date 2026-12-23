import { useState, type FormEvent } from 'react';
import { Navigate } from 'react-router-dom';
import { useAuth } from './auth';

// Public demo accounts created by the seed script.
const DEMO_PASSWORD = 'demo1234';
const demoAccounts = [
  { label: 'Seller', email: 'seller@demo.com' },
  { label: 'Bidder', email: 'bidder@demo.com' },
  { label: 'Bidder 2', email: 'bidder2@demo.com' },
  { label: 'Bidder 3', email: 'bidder3@demo.com' },
  { label: 'Admin', email: 'admin@demo.com' },
];

export function Login() {
  const { user, login } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  if (user) return <Navigate to={`/${user.role}`} replace />;

  async function submit(withEmail: string, withPassword: string) {
    setBusy(true);
    setError('');
    try {
      await login(withEmail, withPassword);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    void submit(email, password);
  }

  return (
    <main className="card login">
      <h1>BidPulse</h1>
      <p className="muted">Live auctions. Pick a demo account to look around.</p>
      <div className="demo">
        {demoAccounts.map((account) => (
          <button key={account.email} disabled={busy} onClick={() => submit(account.email, DEMO_PASSWORD)}>
            {account.label}
          </button>
        ))}
      </div>
      <form onSubmit={onSubmit}>
        <label>
          Email
          <input type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <label>
          Password
          <input type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        <button disabled={busy}>Log in</button>
      </form>
      {error && <p className="error" role="alert">{error}</p>}
    </main>
  );
}
