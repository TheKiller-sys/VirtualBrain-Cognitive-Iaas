// caas/dashboard/src/contexts/AuthContext.jsx
import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { api, setAuth, clearAuth, getToken, getApiKey } from '../lib/api.js';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [tenant, setTenant] = useState(null);
  const [plan, setPlan] = useState(null);
  const [loading, setLoading] = useState(true);

  const logout = useCallback(() => {
    clearAuth();
    setTenant(null);
    setPlan(null);
  }, []);

  const refresh = useCallback(async () => {
    if (!getToken() && !getApiKey()) {
      setLoading(false);
      return null;
    }
    try {
      const me = await api.me();
      setTenant(me.tenant);
      setPlan(me.plan);
      return me;
    } catch {
      logout();
      return null;
    } finally {
      setLoading(false);
    }
  }, [logout]);

  useEffect(() => {
    refresh();
    const onUnauth = () => logout();
    window.addEventListener('cerebro:unauthorized', onUnauth);
    return () => window.removeEventListener('cerebro:unauthorized', onUnauth);
  }, [refresh, logout]);

  const login = useCallback(async (email, password) => {
    const res = await api.login({ email, password });
    setAuth({ token: res.token });
    setTenant(res.tenant);
    setPlan(res.plan);
    return res;
  }, []);

  const register = useCallback(async (payload) => {
    const res = await api.register(payload);
    setAuth({ token: res.token, apiKey: res.apiKey });
    setTenant(res.tenant);
    setPlan(res.plan);
    return res;
  }, []);

  const loginWithApiKey = useCallback(async (apiKey) => {
    setAuth({ apiKey });
    const me = await api.me();
    setTenant(me.tenant);
    setPlan(me.plan);
    return me;
  }, []);

  return (
    <AuthContext.Provider
      value={{ tenant, plan, loading, login, register, loginWithApiKey, logout, refresh }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth fuera de AuthProvider');
  return ctx;
}
