import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { useAuth, resolveDestination }  from '@/context/AuthContext';
import PageLoader                       from '@/components/ui/PageLoader';

/**
 * PublicRoute
 *
 * Wraps auth pages (login, register, forgot-password, etc.)
 *
 * Behaviour:
 * - While auth is hydrating (isLoading) → show <PageLoader /> (prevents flash)
 * - Authenticated → redirect to location.state.from (if an in-app page), else the role home
 * - Not authenticated → render children / <Outlet />
 *
 * Usage (in App.jsx):
 *   <Route element={<PublicRoute />}>
 *     <Route path="/login"    element={<LoginPage />} />
 *     <Route path="/register" element={<RegisterPage />} />
 *   </Route>
 */
export default function PublicRoute() {
  const { isAuth, isLoading, user } = useAuth();
  const location = useLocation();

  // ── Auth hydration in progress ──────────────────────────────────────────────
  if (isLoading) {
    return <PageLoader />;
  }

  // ── Already authenticated — back to the page that sent them here, else role home ──
  if (isAuth && user) {
    return <Navigate to={resolveDestination(location.state?.from, user.role)} replace />;
  }

  // ── Not authenticated — render the auth page ────────────────────────────────
  return <Outlet />;
}