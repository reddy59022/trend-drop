import React, { useState, useEffect } from 'react';
import { useSearchParams, Link, useNavigate, useLocation } from 'react-router-dom';
import api from '../services/api';
import { toast } from 'react-toastify';
import { useAuth } from '../context/AuthContext';
import { FaCheckCircle, FaTimesCircle } from 'react-icons/fa';

const VerifyEmail = () => {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { setAuthenticatedSession } = useAuth();
  const [status, setStatus] = useState('verifying');
  const [message, setMessage] = useState('Verifying your email...');
  // Register hands the address over in navigation state, so the resend form is
  // already filled for the common case: the link expired or never arrived.
  const location = useLocation();
  const [email, setEmail] = useState(location.state?.email || '');
  const [resendState, setResendState] = useState('idle');
  const [resendError, setResendError] = useState('');

  useEffect(() => {
    const token = searchParams.get('token');
    if (!token) {
      setStatus('error');
      setMessage('No verification token found. Please check the link in your email.');
      return;
    }
    const verify = async () => {
      try {
        const res = await api.post('/auth/verify-email', { token });
        if (res.data.token && res.data.user) {
          setAuthenticatedSession(res.data);
          toast.success('Email verified! Welcome to TrendDrop!');
          setStatus('success');
          setMessage('Email verified successfully!');
          setTimeout(() => navigate('/feed'), 2000);
        } else {
          setStatus('success');
          setMessage('Email verified successfully! You can now login.');
        }
      } catch (error) {
        setStatus('error');
        setMessage(error.response?.data?.message || 'Verification failed. The link may have expired.');
      }
    };
    verify();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  const handleResend = async (event) => {
    event.preventDefault();
    const value = email.trim();
    if (!value || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      setResendError('Enter the email address you registered with.');
      return;
    }
    setResendError('');
    setResendState('sending');
    try {
      await api.post('/auth/resend-verification', { email: value });
      setResendState('sent');
      toast.success('Verification email sent. Check your inbox.');
    } catch (error) {
      setResendState('idle');
      setResendError(error.response?.data?.message || 'Could not send the email. Please try again.');
    }
  };

  return (
    <div className="auth-page">
      <div className="auth-container" style={{ animation: 'fadeInUp 0.4s ease-out', textAlign: 'center' }}>
        {status === 'verifying' && (
          <div style={{ animation: 'fadeInUp 0.3s ease-out' }}>
            <div className="spinner" style={{ margin: '0 auto 20px' }} />
            <h1>Verifying Email</h1>
            <p className="auth-subtitle">{message}</p>
          </div>
        )}
        {status === 'success' && (
          <div style={{ animation: 'scaleIn 0.3s ease-out' }}>
            <div style={{
              width: 72, height: 72, borderRadius: '50%',
              background: 'rgba(0, 200, 83, 0.1)',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              margin: '0 auto 16px',
            }}>
              <FaCheckCircle size={36} color="var(--td-success)" />
            </div>
            <h1 style={{ color: 'var(--td-success)' }}>Verified!</h1>
            <p className="auth-subtitle">{message}</p>
            <p style={{ fontSize: 13, color: 'var(--td-text-tertiary)' }}>Redirecting you to your feed...</p>
            <Link to="/login" className="btn btn-primary btn-block" style={{ marginTop: 24 }}>Go to Login</Link>
          </div>
        )}
        {status === 'error' && (
          <div style={{ animation: 'fadeInUp 0.3s ease-out' }}>
            <div style={{
              width: 72, height: 72, borderRadius: '50%',
              background: 'rgba(255, 77, 109, 0.12)',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              margin: '0 auto 16px',
            }}>
              <FaTimesCircle size={36} color="var(--td-error)" />
            </div>
            <h1 style={{ color: 'var(--td-error)' }}>Verification Failed</h1>
            <p className="auth-subtitle">{message}</p>
            <form onSubmit={handleResend} noValidate style={{ marginTop: 24, textAlign: 'left' }}>
              <label htmlFor="resend-email" style={{ display: 'block', marginBottom: 6, fontSize: 14, fontWeight: 600 }}>
                Email address
              </label>
              <input
                id="resend-email"
                type="email"
                className="form-input"
                autoComplete="email"
                value={email}
                onChange={(event) => { setEmail(event.target.value); setResendError(''); }}
                disabled={resendState === 'sending'}
                style={{ width: '100%', marginBottom: 8 }}
              />
              {resendError && (
                <p role="alert" style={{ color: 'var(--td-error)', fontSize: 13, margin: '0 0 8px' }}>{resendError}</p>
              )}
              {resendState === 'sent' && (
                <p role="status" style={{ color: 'var(--td-success)', fontSize: 13, margin: '0 0 8px' }}>
                  Verification email sent. Check your inbox (and spam folder).
                </p>
              )}
              <button
                type="submit"
                className="btn btn-outline btn-block"
                disabled={resendState === 'sending'}
                style={{ marginBottom: 12 }}
              >
                {resendState === 'sending' ? 'Sending...' : 'Resend verification email'}
              </button>
            </form>
            <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 12 }}>
              <Link to="/login" className="btn btn-primary btn-block">Go to Login</Link>
              <Link to="/forgot-password" className="btn btn-outline btn-block">Request New Link</Link>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default VerifyEmail;