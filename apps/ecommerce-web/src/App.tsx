import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { resolveBasename, readConfig } from './config';
import OpsPage from './ops/OpsPage';
import StorefrontPage from './storefront/StorefrontPage';

export default function App() {
  const basename = resolveBasename(readConfig());
  return (
    <BrowserRouter basename={basename || '/'}>
      <Routes>
        <Route path="/" element={<StorefrontPage />} />
        <Route path="/ops" element={<OpsPage />} />
        <Route path="/ops/*" element={<OpsPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  );
}
