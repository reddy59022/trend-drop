import React from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';

/**
 * ProtectedRoute - Guards routes that require authentication.
 * Redirects unauthenticated users to /login with the intended destination.
 * Supports role-based access control via the requiredRole prop.
 */
const ProtectedRoute = ({ children, requiredRole }) => {
  const { user, loading, logout } = useAuth();
  const location = useLocation();

  if (loading) {
    // An empty spinner is silence for a screen-reader user while the session
    // resolves. Announce the busy state; the visually hidden text names it.
    return (
      <div
        className="page-container"
        role="status"
        aria-live="polite"
        aria-busy="true"
        style={{ display: 'flex', justifyContent: 'center', padding: '60px 0' }}
      >
        <div className="spinner" aria-hidden="true"></div>
        <span className="sr-only">Loading your account…</span>
      </div>
    );
  }

  if (!user) {
    // Redirect to login, preserving the intended page
    // Keep the query string and hash: dropping them sent the user back to a
    // different view (an unfiltered list, the top of the page) after login.
    return <Navigate to="/login" state={{ from: `${location.pathname}${location.search}${location.hash}` }} replace />;
  }

  // A suspended account is still an authenticated session. Redirecting to
  // /login made Login bounce it straight back to the protected route, an
  // endless /login <-> /feed flash loop with no explanation. Show the reason
  // and the one action that actually helps.
  if (user.role === 'suspended') {
    return (
      <div className="page-container" role="alert" style={{ maxWidth: 520, margin: '0 auto', textAlign: 'center', paddingTop: 64 }}>
        <h1 className="page-title">Account suspended</h1>
        <p style={{ color: 'var(--td-text-secondary)', lineHeight: 1.6, marginBottom: 24 }}>
          Your account is suspended, so this page is unavailable. Contact support if you
          believe this was a mistake.
        </p>
        <button className="btn btn-primary" onClick={() => { if (logout) logout(); }}>
          Sign out
        </button>
      </div>
    );
  }

  // Check role-based access — after the suspension notice, so a suspended
  // admin sees why instead of being silently redirected to the home page.
  if (requiredRole) {
    const roles = Array.isArray(requiredRole) ? requiredRole : [requiredRole];
    if (!roles.includes(user.role)) {
      // User doesn't have the required role - redirect to home
      return <Navigate to="/" replace />;
    }
  }

  return children;
};

export default ProtectedRoute;