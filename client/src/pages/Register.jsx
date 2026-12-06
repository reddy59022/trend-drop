import React, { useState, useEffect, useRef } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useTheme } from '../context/ThemeContext';
import { toast } from 'react-toastify';
import api from '../services/api';
import { countries } from '../utils/helpers';
import { isValidEmail } from '../utils/validation';
import { FaUser, FaEnvelope, FaLock, FaEye, FaEyeSlash, FaCamera, FaCheck } from 'react-icons/fa';

const Register = () => {
  const { user, register } = useAuth();
  const { country: detectedCountry } = useTheme() || {};
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const referralCode = searchParams.get('ref') || '';
  const [formData, setFormData] = useState({ name: '', email: '', password: '', confirmPassword: '' });
  const [avatar, setAvatar] = useState(null);
  const [avatarPreview, setAvatarPreview] = useState(null);
  const [loading, setLoading] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  // The selector starts on the market the app already resolved for this
  // shopper. Defaulting to 'US' created American accounts (currency, tax
  // jurisdiction and consent) for people who were browsing the UK store.
  const [country, setCountry] = useState(() => (
    countries.some((item) => item.code === detectedCountry) ? detectedCountry : 'US'
  ));
  const [emailError, setEmailError] = useState('');
  // A double submit lands before `disabled={loading}` renders, so two accounts
  // were created from one form and the second answer said the email was taken.
  const inFlightRef = useRef(false);
  // The preview blob URL has no owner once it is replaced or the page unmounts,
  // so each selection must release the previous one.
  const avatarUrlRef = useRef(null);
  const [legalVersions, setLegalVersions] = useState({ terms: '', privacy: '' });
  const [acceptedTerms, setAcceptedTerms] = useState(false);
  const [acceptedPrivacy, setAcceptedPrivacy] = useState(false);
  const [ageConfirmed, setAgeConfirmed] = useState(false);

  useEffect(() => {
    if (user) navigate('/');
  }, [user, navigate]);

  useEffect(() => {
    let active = true;
    Promise.resolve(api.get('/legal/documents'))
      .then((res) => { if (active && res?.data?.versions) setLegalVersions({ terms: res.data.versions.terms, privacy: res.data.versions.privacy }); })
      .catch(() => { if (active) toast.error('Legal documents could not be loaded. Please try again.'); });
    return () => { active = false; };
  }, []);

  useEffect(() => () => {
    if (avatarUrlRef.current) URL.revokeObjectURL(avatarUrlRef.current);
  }, []);

  const handleAvatarChange = (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    if (avatarUrlRef.current) URL.revokeObjectURL(avatarUrlRef.current);
    const nextUrl = URL.createObjectURL(file);
    avatarUrlRef.current = nextUrl;
    setAvatar(file);
    setAvatarPreview(nextUrl);
  };

  const passwordStrength = () => {
    const pw = formData.password;
    if (!pw) return { score: 0, label: '', color: 'transparent' };
    let score = 0;
    if (pw.length >= 8) score++;
    if (/[A-Z]/.test(pw)) score++;
    if (/[0-9]/.test(pw)) score++;
    if (/[^A-Za-z0-9]/.test(pw)) score++;
    if (pw.length >= 12) score++;
    
    if (score <= 1) return { score: 1, label: 'Weak', color: 'var(--td-error)' };
    if (score <= 2) return { score: 2, label: 'Fair', color: 'var(--td-warning)' };
    if (score <= 3) return { score: 3, label: 'Good', color: 'var(--td-info)' };
    if (score <= 4) return { score: 4, label: 'Strong', color: 'var(--td-success)' };
    return { score: 5, label: 'Very Strong', color: 'var(--td-success)' };
  };

  const strength = passwordStrength();

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (inFlightRef.current) return;
    if (!formData.name || !formData.email || !formData.password) {
      toast.error('Please fill in all fields');
      return;
    }
    // The form is `noValidate`, so nothing else checks the shape of the address.
    if (!isValidEmail(formData.email)) {
      setEmailError('Please enter a valid email address');
      return;
    }
    setEmailError('');
    if (formData.password.length < 8) {
      toast.error('Password must be at least 8 characters');
      return;
    }
    if (formData.password !== formData.confirmPassword) {
      toast.error('Passwords do not match');
      return;
    }
    if (!legalVersions.terms || !legalVersions.privacy || !acceptedTerms || !acceptedPrivacy || !ageConfirmed) {
      toast.error('Please review and accept the current legal documents and confirm your age.');
      return;
    }

    inFlightRef.current = true;
    setLoading(true);
    try {
      const fd = new FormData();
      fd.append('name', formData.name);
      fd.append('email', formData.email);
      fd.append('password', formData.password);
      fd.append('country', country);
      fd.append('termsVersion', legalVersions.terms);
      fd.append('privacyVersion', legalVersions.privacy);
      fd.append('termsAccepted', 'true');
      fd.append('privacyAccepted', 'true');
      fd.append('ageConfirmed', 'true');
      if (/^[A-Za-z0-9]{4,32}$/.test(referralCode.trim())) {
        fd.append('referralCode', referralCode.trim().toUpperCase());
      }
      if (avatar) fd.append('avatar', avatar);

      const data = await register(fd);
      toast.success(data.message || 'Registration successful! Check your email to verify.');
      navigate('/verify-email', { state: { email: formData.email } });
    } catch (error) {
      toast.error(error.response?.data?.message || 'Registration failed');
    } finally {
      inFlightRef.current = false;
      setLoading(false);
    }
  };

  return (
    <div className="auth-page">
      <div className="auth-container" style={{ animation: 'fadeInUp 0.4s ease-out', maxWidth: 480 }}>
        <div style={{ textAlign: 'center', marginBottom: 24 }}>
          <svg width="48" height="48" viewBox="0 0 32 32" fill="none" style={{ margin: '0 auto 12px' }}>
            <defs>
              <linearGradient id="avBrandIcon" x1="0%" y1="0%" x2="100%" y2="100%">
                <stop offset="0%" stopColor="#6C3BFF"/>
                <stop offset="100%" stopColor="#FF6BC1"/>
              </linearGradient>
            </defs>
            <circle cx="16" cy="16" r="16" fill="url(#avBrandIcon)"/>
            <path d="M10 22V12l6-4 6 4v10H10z" fill="white" opacity="0.9"/>
            <path d="M12 18h8v4h-8z" fill="white"/>
          </svg>
          <h1>Create Account</h1>
          <p className="auth-subtitle">Join the world's fashion marketplace</p>
        </div>

        {/* Avatar Upload */}
        <div className="avatar-upload" style={{ marginBottom: 24 }}>
          {/* An invisible input stretched over the avatar: `display: none` took
              it out of the accessibility tree entirely (no focus, no name, no
              way to add a photo without a mouse). */}
          <label className="avatar-label" style={{ position: 'relative', display: 'inline-block' }}>
            <input
              type="file"
              accept="image/*"
              aria-label="Upload profile photo"
              onChange={handleAvatarChange}
              style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', opacity: 0, cursor: 'pointer', zIndex: 2 }}
            />
            {avatarPreview ? (
              <img src={avatarPreview} alt="Preview" className="avatar-preview" />
            ) : (
              <div className="avatar-placeholder">
                <FaCamera size={24} />
                <span>Add Photo</span>
              </div>
            )}
          </label>
        </div>

        <form className="auth-form" onSubmit={handleSubmit} noValidate>
          <div className="form-group">
            <label className="form-label" htmlFor="reg-name">Full Name</label>
            <div style={{ position: 'relative' }}>
              <FaUser style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', color: 'var(--td-text-tertiary)' }} />
              <input id="reg-name" type="text" className="form-input" placeholder="Your name" value={formData.name}
                onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                autoComplete="name" style={{ paddingLeft: 36 }} required />
            </div>
          </div>

          <div className="form-group">
            <label className="form-label" htmlFor="reg-email">Email</label>
            <div style={{ position: 'relative' }}>
              <FaEnvelope style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', color: 'var(--td-text-tertiary)' }} />
              <input id="reg-email" type="email" className={`form-input ${emailError ? 'form-input-error' : ''}`} placeholder="you@example.com" value={formData.email}
                onChange={(e) => { setFormData({ ...formData, email: e.target.value }); if (emailError) setEmailError(''); }}
                autoComplete="email" style={{ paddingLeft: 36 }} required
                aria-invalid={Boolean(emailError)}
                aria-describedby={emailError ? 'reg-email-error' : undefined} />
            </div>
            {emailError && (
              <span id="reg-email-error" className="form-error" role="alert">{emailError}</span>
            )}
          </div>

          <div className="form-group">
            <label className="form-label" htmlFor="reg-password">Password</label>
            <div style={{ position: 'relative' }}>
              <FaLock style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', color: 'var(--td-text-tertiary)' }} />
              <input id="reg-password" type={showPassword ? 'text' : 'password'} className="form-input" placeholder="Min 8 characters"
                value={formData.password} onChange={(e) => setFormData({ ...formData, password: e.target.value })}
                autoComplete="new-password" style={{ paddingLeft: 36, paddingRight: 40 }} required minLength={8} />
              <button type="button" onClick={() => setShowPassword(!showPassword)}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                style={{ position: 'absolute', right: 6, top: '50%', transform: 'translateY(-50%)', color: 'var(--td-text-tertiary)', background: 'none', border: 'none', minWidth: 32, minHeight: 32, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                {showPassword ? <FaEyeSlash size={16} /> : <FaEye size={16} />}
              </button>
            </div>
            {/* Password strength */}
            {formData.password && (
              <div style={{ marginTop: 6 }}>
                <div style={{ display: 'flex', gap: 4, marginBottom: 4 }}>
                  {[1, 2, 3, 4, 5].map(i => (
                    <div key={i} style={{
                      flex: 1, height: 3, borderRadius: 2,
                      background: i <= strength.score ? strength.color : 'var(--td-border)',
                      transition: 'background 0.2s',
                    }} />
                  ))}
                </div>
                <span style={{ fontSize: 11, color: strength.color, fontWeight: 600 }}>{strength.label}</span>
              </div>
            )}
          </div>

          <div className="form-group">
            <label className="form-label" htmlFor="reg-confirm">Confirm Password</label>
            <div style={{ position: 'relative' }}>
              <FaCheck style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', color: 'var(--td-text-tertiary)' }} />
              <input id="reg-confirm" type={showConfirmPassword ? 'text' : 'password'} className="form-input" placeholder="Repeat your password"
                value={formData.confirmPassword} onChange={(e) => setFormData({ ...formData, confirmPassword: e.target.value })}
                autoComplete="new-password"
                aria-invalid={Boolean(formData.confirmPassword && formData.password !== formData.confirmPassword)}
                aria-describedby={formData.confirmPassword && formData.password !== formData.confirmPassword ? 'reg-confirm-error' : undefined}
                style={{ paddingLeft: 36, paddingRight: 40 }} required />
              <button type="button" onClick={() => setShowConfirmPassword(!showConfirmPassword)}
                aria-label={showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'}
                style={{ position: 'absolute', right: 6, top: '50%', transform: 'translateY(-50%)', color: 'var(--td-text-tertiary)', background: 'none', border: 'none', minWidth: 32, minHeight: 32, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                {showConfirmPassword ? <FaEyeSlash size={16} /> : <FaEye size={16} />}
              </button>
            </div>
            {formData.confirmPassword && formData.password !== formData.confirmPassword && (
              <span id="reg-confirm-error" className="form-error" role="alert">Passwords do not match</span>
            )}
          </div>

          <div className="form-group" style={{ marginTop: 16 }}>
            <label className="form-label" htmlFor="reg-country">Country</label>
            <select id="reg-country" className="form-input" value={country} onChange={(e) => setCountry(e.target.value)} autoComplete="country">
              {countries.map((item) => <option key={item.code} value={item.code}>{item.flag} {item.name}</option>)}
            </select>
          </div>
          <div className="glass-card" style={{ padding: 14, margin: '16px 0', fontSize: 13 }}>
            <label className="legal-check" style={{ display: 'block', marginBottom: 10 }}><input type="checkbox" checked={acceptedTerms} onChange={(e) => setAcceptedTerms(e.target.checked)} />{' '}I agree to the <Link to="/legal/terms" target="_blank" rel="noreferrer">Terms of Service</Link> (version {legalVersions.terms || 'loading'})</label>
            <label className="legal-check" style={{ display: 'block', marginBottom: 10 }}><input type="checkbox" checked={acceptedPrivacy} onChange={(e) => setAcceptedPrivacy(e.target.checked)} />{' '}I acknowledge the <Link to="/legal/privacy" target="_blank" rel="noreferrer">Privacy Notice</Link> (version {legalVersions.privacy || 'loading'})</label>
            <label className="legal-check" style={{ display: 'block' }}><input type="checkbox" checked={ageConfirmed} onChange={(e) => setAgeConfirmed(e.target.checked)} />{' '}I confirm I meet the minimum age requirement for this service in my country.</label>
          </div>

          <button type="submit" className="btn btn-primary btn-block btn-lg" disabled={loading} aria-busy={loading}>
            {loading ? <><span className="spinner spinner-sm" /> Creating Account...</> : 'Create Account'}
          </button>
        </form>

        <div className="auth-footer">
          Already have an account? <Link to="/login">Sign in</Link>
        </div>
      </div>
    </div>
  );
};

export default Register;