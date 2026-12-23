import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { Navigate, Outlet } from 'react-router-dom';
import { api, ApiError, getToken, setToken, type Role, type User } from './api';
import { connectSocket, disconnectSocket } from './socket';

type Auth = {
  user: User | null;
  login: (email: string, password: string) => Promise<void>;
  logout: () => void;
};

const AuthContext = createContext<Auth | null>(null);
export const useAuth = () => useContext(AuthContext)!;

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(getToken() !== null);
  const [error, setError] = useState('');

  // After a page refresh, use the saved token to find out who we are.
  useEffect(() => {
    if (!getToken()) return;
    api<{ user: User }>('/auth/me')
      .then((res) => {
        connectSocket(getToken()!);
        setUser(res.user);
      })
      .catch((err) => {
        if (err instanceof ApiError && err.status === 401) setToken(null);
        else setError('Cannot reach the server. Please refresh the page.');
      })
      .finally(() => setLoading(false));
  }, []);

  async function login(email: string, password: string) {
    const res = await api<{ token: string; user: User }>('/auth/login', { method: 'POST', body: { email, password } });
    setToken(res.token);
    connectSocket(res.token);
    setUser(res.user);
  }

  function logout() {
    disconnectSocket();
    setToken(null);
    setUser(null);
  }

  if (loading) return <p className="center">Loading…</p>;
  if (error) return <p className="center error">{error}</p>;
  return <AuthContext value={{ user, login, logout }}>{children}</AuthContext>;
}

/** Hides screens from other roles. The API does its own checks; this is only for convenience. */
export function RequireRole({ role }: { role: Role }) {
  const { user } = useAuth();
  if (!user) return <Navigate to="/login" replace />;
  if (user.role !== role) return <Navigate to={`/${user.role}`} replace />;
  return <Outlet />;
}
