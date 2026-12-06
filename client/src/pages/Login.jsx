import React, { useState, useEffect } from 'react';
import { Link, useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { toast } from 'react-toastify';
import { FaEnvelope, FaLock, FaEye, FaEyeSlash, FaGoogle, FaApple, FaFacebook, FaSpinner, FaExclamationCircle } from 'react-icons/fa';

// Only a same-origin absolute path is a safe post-login destination. A
// protocol-relative `//evil.example` (or a full URL) pushed through
// navigate() changes origin, so an attacker-supplied `from` was an open
// redirect. Anything else falls back to the feed.
export const safeRedirectTarget = (from) => {
  if (typeof from !== 'string' || !from.startsWith('/')) return '/feed';
  if (from.startsWith('//') || from.startsWith('/\\')) return '/feed';
  return from;
};

const Login = () => {
  const [form, setForm] = useState({ email: '', password: '' });
  const [errors, setErrors] = useState({});
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [appleLoading, setAppleLoading] = useState(false);
  const [facebookLoading, setFacebookLoading] = useState(false);
  const { login, loginWithGoogle, loginWithApple, loginWithFacebook, user } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();

  // Redirect if already logged in
  useEffect(() => {
    if (user) {
      navigate(safeRedirectTarget(location.state?.from), { replace: true });
    }
  }, [user, navigate, location]);

  const validate = () => {
    const errs = {};
    if (!form.email.trim()) {
      errs.email = 'Email is required';
    } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email)) {
      errs.email = 'Please enter a valid email address';
    }
    if (!form.password.trim()) {
      errs.password = 'Password is required';
    } else if (form.password.length < 8) {
      errs.password = 'Password must be at least 8 characters';
    }
    setErrors(errs);
    return Object.keys(errs).length === 0;
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!validate()) return;
    setLoading(true);
    try {
      await login(form.email, form.password);
      toast.success('Welcome back!');
      navigate(safeRedirectTarget(location.state?.from), { replace: true });
    } catch (error) {
      const msg = error.response?.data?.message || 'Invalid email or password';
      toast.error(msg);
      if (msg.toLowerCase().includes('email')) {
        setErrors(prev => ({ ...prev, email: msg }));
      } else {
        setErrors(prev => ({ ...prev, password: msg }));
      }
    } finally {
      setLoading(false);
    }
  };

  const handleGoogleLogin = async () => {
    setGoogleLoading(true);
    try {
      await loginWithGoogle();
    } catch (error) {
      toast.error('Google login failed. Please try again.');
    } finally {
      setGoogleLoading(false);
    }
  };

  const handleAppleLogin = async () => {
    setAppleLoading(true);
    try {
      await loginWithApple();
    } catch (error) {
      toast.error('Apple login failed. Please try again.');
    } finally {
      setAppleLoading(false);
    }
  };

  const handleFacebookLogin = async () => {
    setFacebookLoading(true);
    try {
      await loginWithFacebook();
    } catch (error) {
      toast.error('Facebook login failed. Please try again.');
    } finally {
      setFacebookLoading(false);
    }
  };

  const handleChange = (field) => (e) => {
    setForm(prev => ({ ...prev, [field]: e.target.value }));
    // Clear field error on change
    if (errors[field]) {
      setErrors(prev => ({ ...prev, [field]: '' }));
    }
  };

  return (
    <div className="auth-page">
      <div className="auth-card glass-card">
        <h1>Welcome Back</h1>
        <p className="auth-subtitle">Sign in to continue shopping and selling.</p>

        <form onSubmit={handleSubmit} noValidate>
          <div className="form-group">
            <label htmlFor="email">Email Address</label>
            <div style={{ position: 'relative' }}>
              <FaEnvelope style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', color: 'var(--td-text-tertiary)', fontSize: 14, pointerEvents: 'none' }} aria-hidden="true" />
              <input
                id="email"
                type="email"
                className={`form-input ${errors.email ? 'form-input-error' : ''}`}
                style={{ paddingLeft: 36 }}
                placeholder="you@example.com"
                value={form.email}
                onChange={handleChange('email')}
                autoComplete="email"
                autoFocus
                aria-describedby={errors.email ? 'email-error' : undefined}
                aria-invalid={!!errors.email}
              />
            </div>
            {errors.email && (
              <p id="email-error" className="form-error" role="alert">
                <FaExclamationCircle size={12} style={{ marginRight: 4 }} />
                {errors.email}
              </p>
            )}
          </div>

          <div className="form-group">
            <label htmlFor="password">Password</label>
            <div style={{ position: 'relative' }}>
              <FaLock style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', color: 'var(--td-text-tertiary)', fontSize: 14, pointerEvents: 'none' }} aria-hidden="true" />
              <input
                id="password"
                type={showPassword ? 'text' : 'password'}
                className={`form-input ${errors.password ? 'form-input-error' : ''}`}
                style={{ paddingLeft: 36, paddingRight: 40 }}
                placeholder="Enter your password"
                value={form.password}
                onChange={handleChange('password')}
                autoComplete="current-password"
                aria-describedby={errors.password ? 'password-error' : undefined}
                aria-invalid={!!errors.password}
              />
              <button
                type="button"
                className="btn-icon btn-ghost"
                style={{ position: 'absolute', right: 4, top: '50%', transform: 'translateY(-50%)', width: 36, height: 36, color: 'var(--td-text-tertiary)' }}
                onClick={() => setShowPassword(!showPassword)}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                tabIndex={-1}
              >
                {showPassword ? <FaEyeSlash size={14} /> : <FaEye size={14} />}
              </button>
            </div>
            {errors.password && (
              <p id="password-error" className="form-error" role="alert">
                <FaExclamationCircle size={12} style={{ marginRight: 4 }} />
                {errors.password}
              </p>
            )}
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 16 }}>
            <Link to="/forgot-password" style={{ fontSize: 13, color: 'var(--td-primary)', fontWeight: 600, display: 'inline-flex', alignItems: 'center', minHeight: 24 }}>
              Forgot password?
            </Link>
          </div>

          <button type="submit" className="btn btn-primary btn-lg" disabled={loading} style={{ width: '100%' }}>
            {loading ? <><FaSpinner className="spinner-sm" /> Signing in...</> : 'Sign In'}
          </button>
        </form>

        <div className="auth-divider">or continue with</div>

        <button
          className="btn btn-outline btn-lg"
          onClick={handleGoogleLogin}
          disabled={googleLoading}
          style={{ width: '100%', marginBottom: 8 }}
          aria-label="Sign in with Google"
        >
          {googleLoading ? (
            <FaSpinner className="spinner-sm" />
          ) : (
            <FaGoogle style={{ color: '#4285F4' }} />
          )}
          {googleLoading ? 'Connecting...' : 'Google'}
        </button>

        <button
          className="btn btn-outline btn-lg"
          onClick={handleAppleLogin}
          disabled={appleLoading}
          style={{ width: '100%', marginBottom: 8, backgroundColor: '#000', color: '#fff' }}
          aria-label="Sign in with Apple"
        >
          {appleLoading ? (
            <FaSpinner className="spinner-sm" />
          ) : (
            <FaApple />
          )}
          {appleLoading ? 'Connecting...' : 'Apple'}
        </button>

        <button
          className="btn btn-outline btn-lg"
          onClick={handleFacebookLogin}
          disabled={facebookLoading}
          style={{ width: '100%', marginBottom: 16, backgroundColor: '#1877F2', color: '#fff' }}
          aria-label="Sign in with Facebook"
        >
          {facebookLoading ? (
            <FaSpinner className="spinner-sm" />
          ) : (
            <FaFacebook />
          )}
          {facebookLoading ? 'Connecting...' : 'Facebook'}
        </button>

        <div className="auth-footer">
          Don't have an account? <Link to="/register">Sign up</Link>
        </div>
      </div>
    </div>
  );
};

export default Login;