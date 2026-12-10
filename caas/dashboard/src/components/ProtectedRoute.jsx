// caas/dashboard/src/components/ProtectedRoute.jsx
import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext.jsx';
import { LoadingBlock } from './Spinner.jsx';

export default function ProtectedRoute({ children }) {
  const { tenant, loading } = useAuth();
  const location = useLocation();

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <LoadingBlock label="Verificando sesión…" />
      </div>
    );
  }
  if (!tenant) return <Navigate to="/login" state={{ from: location }} replace />;
  return children;
}
