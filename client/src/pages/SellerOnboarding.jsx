import React, { useState, useEffect, useRef } from 'react';
import { useAuth } from '../context/AuthContext';
import { useConfirm } from '../context/ConfirmContext';
import { useNavigate } from 'react-router-dom';
import api, { acceptLegalDocuments } from '../services/api';
import { toast } from 'react-toastify';
import { Link } from 'react-router-dom';
import { FaUser, FaTag, FaTruck, FaCreditCard, FaBook, FaCheckCircle, FaArrowRight, FaIdCard } from 'react-icons/fa';

const STEPS = [
  { key: 'profileSetup', title: 'Profile Setup', description: 'Add a photo and bio so buyers trust you', icon: FaUser },
  { key: 'firstListing', title: 'First Listing', description: 'Create your first listing with photos', icon: FaTag },
  { key: 'identityVerification', title: 'Identity Verification', description: 'Upload a government ID and selfie so buyers know who they are buying from', icon: FaIdCard },
  { key: 'shippingSetup', title: 'Shipping Setup', description: 'Configure your shipping preferences', icon: FaTruck },
  { key: 'paymentSetup', title: 'Payment Setup', description: 'Connect Stripe or PayPal to receive payments', icon: FaCreditCard },
  { key: 'tipsReview', title: 'Seller Tips', description: 'Learn best practices for successful selling', icon: FaBook },
];

const SellerOnboarding = () => {
  const { user } = useAuth();
  const confirmDialog = useConfirm();
  const navigate = useNavigate();
  const [onboarding, setOnboarding] = useState({ completed: false, currentStep: 0, steps: {} });
  const [tips, setTips] = useState([]);
  const [loading, setLoading] = useState(true);
  // A failed load rendered a 0%-complete onboarding with every step pending,
  // which looks like real lost progress and invites duplicate submissions.
  const [loadError, setLoadError] = useState(false);
  const [completing, setCompleting] = useState(false);
  const [acceptingRules, setAcceptingRules] = useState(false);
  const acceptingRulesRef = useRef(false);
  const [sellerVersion, setSellerVersion] = useState('');
  const [sellerAccepted, setSellerAccepted] = useState(false);

  useEffect(() => {
    fetchOnboarding();
    fetchTips();
    Promise.resolve(api.get('/legal/documents'))
      .then((res) => setSellerVersion(res?.data?.versions?.seller || ''))
      .catch(() => {});
  }, []);

  const fetchOnboarding = async () => {
    setLoading(true);
    setLoadError(false);
    try {
      const res = await api.get('/users/me/onboarding');
      setOnboarding(res.data.onboarding);
    } catch (error) {
      console.error('Failed to fetch onboarding:', error);
      setLoadError(true);
      toast.error('Could not load your onboarding');
    } finally {
      setLoading(false);
    }
  };

  const fetchTips = async () => {
    try {
      const res = await api.get('/onboarding/tips');
      setTips(res.data.tips || []);
    } catch (error) {
      console.error('Failed to fetch tips:', error);
      toast.error('Could not load seller tips');
    }
  };

  const completeStep = async (stepKey) => {
    if (!sellerAccepted || !sellerVersion) {
      toast.error('Please review and accept the Seller Rules and Payouts before continuing.');
      return;
    }
    setCompleting(true);
    try {
      const res = await api.post('/users/me/onboarding/complete-step', { step: stepKey });
      setOnboarding(res.data.onboarding);
      toast.success('Step completed!');
    } catch (error) {
      toast.error(error.response?.data?.message || 'Failed to complete step');
    } finally {
      setCompleting(false);
    }
  };

  const acceptSellerRules = async () => {
    if (!sellerAccepted || !sellerVersion) return;
    // The button stayed live while the request was in flight, so a double click
    // recorded the same legal agreement twice.
    if (acceptingRulesRef.current) return;
    acceptingRulesRef.current = true;
    setAcceptingRules(true);
    try {
      await acceptLegalDocuments({ termsVersion: user?.legalConsent?.termsVersion, privacyVersion: user?.legalConsent?.privacyVersion, sellerVersion, ageConfirmed: true });
      toast.success('Seller rules accepted');
    } catch (error) {
      toast.error(error.response?.data?.message || 'Could not record seller agreement');
    } finally {
      acceptingRulesRef.current = false;
      setAcceptingRules(false);
    }
  };

  const resetOnboarding = async () => {
    const ok = await confirmDialog({
      title: 'Restart onboarding?',
      message: 'Are you sure you want to restart onboarding?',
      confirmLabel: 'Restart',
      danger: true,
    });
    if (!ok) return;
    try {
      const res = await api.post('/users/me/onboarding/reset');
      setOnboarding(res.data.onboarding);
      toast.success('Onboarding reset');
    } catch (error) {
      toast.error('Failed to reset onboarding');
    }
  };

  const getProgress = () => {
    // Identity verification is optional, so it is shown as a step but does not
    // hold back onboarding progress.
    const required = STEPS.filter((step) => step.key !== 'identityVerification');
    const completed = required.filter((step) => isStepCompleted(step.key)).length;
    return Math.round((completed / required.length) * 100);
  };

  const isStepCompleted = (stepKey) => {
    return onboarding.steps?.[stepKey]?.completed || false;
  };

  const isCurrentStep = (stepKey, index) => {
    // Current step is the first incomplete step, or the next step after last completed
    const completedCount = Object.values(onboarding.steps || {}).filter(s => s.completed).length;
    return index === completedCount && !isStepCompleted(stepKey);
  };

  if (loading) {
    return (
      <div className="page-container" style={{ display: 'flex', justifyContent: 'center', padding: '60px 0' }}>
        <div className="spinner"></div>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="page-container" style={{ maxWidth: 720, margin: '0 auto', padding: 'var(--td-space-lg)' }}>
        <div className="glass-card" role="alert" style={{ padding: 'var(--td-space-lg)' }}>
          <h2 style={{ marginTop: 0 }}>Could not load your onboarding</h2>
          <p>Your progress is safe. Check your connection and try again.</p>
          <button type="button" className="btn btn-primary" onClick={fetchOnboarding}>Try again</button>
        </div>
      </div>
    );
  }

  return (
    <div className="onboarding-page">
      <div className="container">
        <div className="onboarding-header">
          <h1>Welcome to TrendDrop, {user?.name?.split(' ')[0]}!</h1>
          <p className="subtitle">Let's get you set up as a seller</p>
          <p style={{ fontSize: 13, color: 'var(--td-text-tertiary)' }}>Selling is subject to the <Link to="/legal/seller">Seller Rules and Payouts</Link>, <Link to="/legal/terms">Terms of Service</Link>, and applicable country laws.</p>
        </div>

        <div className="glass-card" style={{ padding: 16, marginBottom: 20 }}>
          <label style={{ display: 'block', fontSize: 13 }}><input type="checkbox" checked={sellerAccepted} onChange={(e) => setSellerAccepted(e.target.checked)} /> I have reviewed and agree to the <Link to="/legal/seller" target="_blank" rel="noreferrer">Seller Rules and Payouts</Link> (version {sellerVersion || 'loading'}).</label>
          <button type="button" className="btn btn-outline btn-sm" style={{ marginTop: 10 }} disabled={!sellerAccepted || !sellerVersion || acceptingRules} onClick={acceptSellerRules}>{acceptingRules ? 'Recording…' : 'Record seller agreement'}</button>
        </div>

        {/* Progress Bar */}
        <div className="progress-container">
          <div className="progress-bar">
            <div className="progress-fill" style={{ width: `${getProgress()}%` }}></div>
          </div>
          <span className="progress-text">{getProgress()}% Complete</span>
        </div>

        {/* Completion Banner */}
        {onboarding.completed && (
          <div className="completion-banner">
            <FaCheckCircle />
            <div>
              <h2>You're all set!</h2>
              <p>Start listing items and making sales</p>
            </div>
            <button className="btn btn-primary" onClick={() => navigate('/sell')}>
              Create Your First Listing
            </button>
          </div>
        )}

        {/* Steps Grid */}
        <div className="steps-grid">
          {STEPS.map((step, index) => {
            const Icon = step.icon;
            const completed = isStepCompleted(step.key);
            const current = isCurrentStep(step.key, index);

            return (
              <div
                key={step.key}
                className={`step-card ${completed ? 'completed' : ''} ${current ? 'current' : ''}`}
              >
                <div className="step-icon">
                  <Icon />
                  {completed && <div className="check-badge"><FaCheckCircle /></div>}
                </div>
                <h3>{step.title}</h3>
                <p>{step.description}</p>
                {step.key === 'identityVerification' && !completed && !current && (
                  <Link className="btn btn-secondary" to="/seller/verification">
                    Upload identity documents
                  </Link>
                )}

                {/* Step-specific content */}
                {current && !completed && (
                  <div className="step-action">
                    {step.key === 'identityVerification' ? (
                      <p style={{ fontSize: 13, color: 'var(--td-text-tertiary)' }}>
                        Private Cloudinary upload: government photo ID, selfie and optional proof of address.
                      </p>
                    ) : null}
                    {step.key === 'tipsReview' ? (
                      <div className="tips-preview">
                        {tips.slice(0, 3).map(tip => (
                          <div key={tip.id} className="tip-item">
                            <strong>{tip.title}</strong>
                            <p>{tip.description}</p>
                          </div>
                        ))}
                      </div>
                    ) : null}
                    <button
                      className="btn btn-primary"
                      onClick={() => (
                        step.key === 'identityVerification'
                          ? navigate('/seller/verification')
                          : completeStep(step.key)
                      )}
                      disabled={completing}
                    >
                      {step.key === 'identityVerification' ? 'Upload documents' : 'Complete'}
                      <FaArrowRight />
                    </button>
                  </div>
                )}

                {completed && (
                  <div className="step-completed-badge">
                    <FaCheckCircle /> Completed
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Reset Button */}
        {!onboarding.completed && (
          <div className="reset-container">
            <button className="btn btn-text" onClick={resetOnboarding}>
              Reset Onboarding
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

export default SellerOnboarding;
