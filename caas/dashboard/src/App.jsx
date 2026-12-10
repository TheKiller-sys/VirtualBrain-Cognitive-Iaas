// caas/dashboard/src/App.jsx
import { Routes, Route, Navigate } from 'react-router-dom';
import ErrorBoundary from './components/ErrorBoundary.jsx';
import ProtectedRoute from './components/ProtectedRoute.jsx';
import Layout from './components/Layout.jsx';
import Login from './pages/Login.jsx';
import Register from './pages/Register.jsx';
import Overview from './pages/Overview.jsx';
import Brains from './pages/Brains.jsx';
import BrainStudio from './pages/BrainStudio.jsx';
import Reasoning from './pages/Reasoning.jsx';
import Language from './pages/Language.jsx';
import Symbols from './pages/Symbols.jsx';
import Memory from './pages/Memory.jsx';
import Tools from './pages/Tools.jsx';
import Analytics from './pages/Analytics.jsx';
import Logs from './pages/Logs.jsx';
import APIKeys from './pages/APIKeys.jsx';
import Settings from './pages/Settings.jsx';

export default function App() {
  return (
    <ErrorBoundary>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/register" element={<Register />} />
        <Route
          path="/"
          element={
            <ProtectedRoute>
              <Layout />
            </ProtectedRoute>
          }
        >
          <Route index element={<Overview />} />
          <Route path="brains" element={<Brains />} />
          <Route path="studio" element={<BrainStudio />} />
          <Route path="reasoning" element={<Reasoning />} />
          <Route path="language" element={<Language />} />
          <Route path="symbols" element={<Symbols />} />
          <Route path="memory" element={<Memory />} />
          <Route path="tools" element={<Tools />} />
          <Route path="analytics" element={<Analytics />} />
          <Route path="logs" element={<Logs />} />
          <Route path="keys" element={<APIKeys />} />
          <Route path="settings" element={<Settings />} />
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </ErrorBoundary>
  );
}
