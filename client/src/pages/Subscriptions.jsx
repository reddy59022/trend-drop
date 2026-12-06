import React, { useState, useEffect } from 'react';
import { useAuth } from '../context/AuthContext';
import { useConfirm } from '../context/ConfirmContext';
import { useNavigate } from 'react-router-dom';
import { FaCreditCard, FaCheck, FaCrown, FaStar, FaGem, FaRocket, FaTimes } from 'react-icons/fa';
import { Elements } from '@stripe/react-stripe-js';
import { loadStripe } from '@stripe/stripe-js';
import { toast } from 'react-toastify';
import api from '../services/api';
import { formatPrice, displayDate } from '../utils/helpers';
import StripeCheckoutForm from '../components/StripeCheckoutForm';
import useDialogA11y from '../hooks/useDialogA11y';

const Subscriptions = () => {
  const { user } = useAuth();
  const confirmDialog = useConfirm();
  const navigate = useNavigate();
  const [loading, setLoading] = useState(true);
  // A failed load left an empty pricing grid (or a stale "Free plan" card)
  // with no explanation and no retry.
  const [error, setError] = useState(false);
  const [plans, setPlans] = useState([]);
  const [subscription, setSubscription] = useState(null);
  const [billingCycle, setBillingCycle] = useState('monthly');
  const [stripePromise, setStripePromise] = useState(null);
  const [paymentConfigured, setPaymentConfigured] = useState(true);
  const [checkout, setCheckout] = useState(null);
  const [startingCheckout, setStartingCheckout] = useState(false);

  const { dialogProps } = useDialogA11y({
    isOpen: Boolean(checkout),
    onClose: () => closeCheckout(),
    titleId: 'subscription-payment-title',
  });

  useEffect(() => {
    if (!user) {
      navigate('/login');
      return;
    }
    fetchData();
  }, [user, navigate]);

  useEffect(() => {
    let active = true;
    api.get('/payments/publishable-key')
      .then((res) => {
        if (!active) return;
        const key = res.data?.publishableKey;
        if (res.data?.configured && key) {
          setStripePromise(loadStripe(key));
          setPaymentConfigured(true);
        } else {
          setPaymentConfigured(false);
        }
      })
      .catch(() => {
        if (active) setPaymentConfigured(false);
      });
    return () => { active = false; };
  }, []);

  const fetchData = async () => {
    setLoading(true);
    setError(false);
    try {
      const [plansRes, subRes] = await Promise.all([
        api.get('/subscriptions/plans'),
        api.get('/subscriptions'),
      ]);
      setPlans(plansRes.data || []);
      setSubscription(subRes.data || null);
    } catch (error) {
      console.error('Error fetching subscription data:', error);
      toast.error('Could not load your subscription');
      setError(true);
    } finally {
      setLoading(false);
    }
  };

  const closeCheckout = async () => {
    // Closing before payment releases the authorization hold instead of
    // leaving a pending charge on the seller's card.
    const intentId = checkout?.paymentIntentId;
    setCheckout(null);
    if (intentId) {
      try { await api.post('/payments/cancel-payment', { paymentIntentId: intentId }); } catch (e) { /* released server-side if already gone */ }
    }
  };

  const handleSubscribe = async (tier) => {
    setStartingCheckout(true);
    try {
      // A very fast tap can arrive before the publishable-key effect settles.
      // Resolve the same key here instead of failing a checkout that is ready
      // to start on the server.
      let activeStripe = stripePromise;
      if (!activeStripe) {
        const keyRes = await api.get('/payments/publishable-key');
        if (!keyRes.data?.configured || !keyRes.data?.publishableKey) {
          setPaymentConfigured(false);
          toast.error('Card payments are not configured');
          return;
        }
        activeStripe = loadStripe(keyRes.data.publishableKey);
        setStripePromise(activeStripe);
        setPaymentConfigured(true);
      }
      const res = await api.post('/subscriptions/checkout', { tier, billingCycle });
      setCheckout({ ...res.data, stripe: activeStripe });
    } catch (error) {
      toast.error(error.response?.data?.message || 'Failed to start subscription checkout');
    } finally {
      setStartingCheckout(false);
    }
  };

  const handlePaymentSuccess = async (paymentMethod) => {
    try {
      const stripe = await (checkout.stripe || stripePromise);
      if (!stripe) throw new Error('Payment system not loaded');

      let { error, paymentIntent } = await stripe.confirmCardPayment(checkout.clientSecret, {
        payment_method: paymentMethod.id,
      });
      let attempts = 0;
      while (!error && paymentIntent?.status === 'requires_action' && attempts < 5) {
        const action = await stripe.handleCardAction(checkout.clientSecret);
        error = action.error || null;
        if (action.paymentIntent) paymentIntent = action.paymentIntent;
        attempts += 1;
      }
      if (error) throw new Error(error.message);
      if (!['succeeded', 'requires_capture'].includes(paymentIntent?.status)) {
        throw new Error(`Payment status: ${paymentIntent?.status}`);
      }

      const confirmed = await api.post('/subscriptions/confirm', {
        paymentIntentId: checkout.paymentIntentId,
      });
      setSubscription(confirmed.data.subscription);
      toast.success('Subscription active');
      setCheckout(null);
      fetchData();
      return true;
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || 'Failed to activate subscription');
      return false;
    }
  };

  const handleCancel = async () => {
    const ok = await confirmDialog({
      title: 'Cancel subscription?',
      message: 'Your plan stays active until the end of the paid period. It will not renew after that.',
      confirmLabel: 'Cancel at period end',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.post('/subscriptions/cancel');
      toast.success('Subscription will end at the close of this period');
      fetchData();
    } catch (error) {
      toast.error(error.response?.data?.message || 'Failed to cancel subscription');
    }
  };

  const getPlanIcon = (tier) => {
    switch (tier) {
      case 'enterprise': return <FaGem />;
      case 'pro': return <FaCrown />;
      case 'basic': return <FaStar />;
      default: return <FaRocket />;
    }
  };

  if (loading) {
    return (
      <div className="page-container" style={{ maxWidth: 1000, margin: '0 auto' }}>
        <div className="skeleton" style={{ height: 60, borderRadius: 'var(--td-radius-lg)', marginBottom: 20 }} />
        <div className="skeleton" style={{ height: 400, borderRadius: 'var(--td-radius-lg)' }} />
      </div>
    );
  }

  if (error) {
    return (
      <div className="page-container" style={{ maxWidth: 1000, margin: '0 auto' }}>
        <div className="empty-state" role="alert">
          <h2>Could not load your subscription</h2>
          <p>Check your connection and try again.</p>
          <button type="button" className="btn btn-primary" onClick={() => fetchData()}>Try again</button>
        </div>
      </div>
    );
  }

  return (
    <div className="page-container" style={{ maxWidth: 1000, margin: '0 auto' }}>
      <h1 style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 8 }}>
        <FaCreditCard /> Seller Subscriptions
      </h1>
      <p style={{ color: 'var(--td-text-secondary)', marginTop: 0, marginBottom: 20 }}>
        Each plan is paid for one billing period up front. Plans do not auto-renew.
      </p>

      {subscription && (
        <div className="glass-card" style={{ padding: 16, marginBottom: 20 }}>
          <strong>{subscription.tier === 'free' ? 'Free plan' : `${subscription.tier} plan`}</strong>
          {subscription.tier !== 'free' && subscription.endDate && (
            <span style={{ color: 'var(--td-text-secondary)' }}>
              {' '}· Paid through {displayDate(subscription.endDate)}
              {subscription.cancelAtPeriodEnd ? ' · will not renew' : ''}
            </span>
          )}
          {!paymentConfigured && (
            <div role="status" style={{ marginTop: 8, color: 'var(--td-warning)' }}>
              Card payments are not configured on this deployment.
            </div>
          )}
        </div>
      )}

      <div style={{ display: 'flex', justifyContent: 'center', gap: 16, marginBottom: 24 }}>
        <button
          onClick={() => setBillingCycle('monthly')}
          className={`btn ${billingCycle === 'monthly' ? 'btn-primary' : 'btn-outline'}`}
        >
          Monthly
        </button>
        <button
          onClick={() => setBillingCycle('annual')}
          className={`btn ${billingCycle === 'annual' ? 'btn-primary' : 'btn-outline'}`}
        >
          Annual (Save 20%)
        </button>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 16 }}>
        {plans.map(plan => {
          const current = subscription?.tier === plan.id;
          return (
            <div key={plan.id} className="glass-card" style={{ padding: 24, textAlign: 'center' }}>
              <div style={{ fontSize: 48, marginBottom: 12 }}>{getPlanIcon(plan.id)}</div>
              <h3 style={{ margin: '0 0 8px 0' }}>{plan.name}</h3>
              <div style={{ fontSize: 32, fontWeight: 700, margin: '12px 0' }}>
                {formatPrice(billingCycle === 'annual' ? (plan.annualPrice ?? plan.price) : plan.price)}
                <span style={{ fontSize: 14, color: 'var(--td-text-secondary)' }}>
                  /{billingCycle === 'annual' ? 'year' : 'month'}
                </span>
              </div>
              <ul style={{ listStyle: 'none', padding: 0, margin: '16px 0', textAlign: 'left' }}>
                {typeof plan.platformFeePercent === 'number' && (
                  <li style={{ padding: '4px 0', display: 'flex', alignItems: 'center', gap: 8 }}>
                    <FaCheck color="var(--td-success)" />
                    {plan.platformFeePercent}% platform fee
                  </li>
                )}
                {/* A plan returned without a features map used to crash the
                    whole grid on Object.entries(undefined). */}
                {Object.entries(plan.features || {}).map(([feature, enabled]) => (
                  <li key={feature} style={{ padding: '4px 0', display: 'flex', alignItems: 'center', gap: 8 }}>
                    {enabled ? <FaCheck color="var(--td-success)" /> : <span style={{ opacity: 0.3 }}>○</span>}
                    {feature.replace(/([A-Z])/g, ' $1').replace(/^./, str => str.toUpperCase())}
                  </li>
                ))}
              </ul>
              <button
                onClick={() => plan.price > 0 && !current && handleSubscribe(plan.id)}
                disabled={plan.price === 0 || current || startingCheckout || !paymentConfigured}
                className="btn btn-primary"
                style={{ width: '100%' }}
              >
                {current
                  ? 'Current Plan'
                  : plan.price === 0
                    ? 'Free Plan'
                    : !paymentConfigured
                      ? 'Payment Unavailable'
                      : startingCheckout
                        ? 'Starting...'
                        : 'Subscribe'}
              </button>
            </div>
          );
        })}
      </div>

      {subscription && subscription.tier !== 'free' && !subscription.cancelAtPeriodEnd && (
        <div style={{ textAlign: 'center', marginTop: 24 }}>
          <button onClick={handleCancel} className="btn btn-outline" style={{ color: 'var(--td-error)' }}>
            Cancel at period end
          </button>
        </div>
      )}

      {checkout && (
        <div className="modal-overlay" onClick={closeCheckout}>
          <div
            {...dialogProps}
            className="modal-content glass-card"
            onClick={(event) => event.stopPropagation()}
            style={{ outline: 'none', maxWidth: 460 }}
          >
            <div className="modal-header">
              <h2 id="subscription-payment-title">Pay for {checkout.tier}</h2>
              <button
                type="button"
                className="modal-close btn btn-icon btn-ghost"
                onClick={closeCheckout}
                aria-label="Close subscription payment"
              >
                <FaTimes />
              </button>
            </div>
            <div className="modal-body">
              <p style={{ color: 'var(--td-text-secondary)', marginTop: 0 }}>
                {formatPrice(checkout.amount, checkout.currency)} for one {checkout.billingCycle === 'annual' ? 'year' : 'month'}.
                This plan does not auto-renew.
              </p>
              {checkout.stripe ? (
                <Elements stripe={checkout.stripe} key={checkout.paymentIntentId}>
                  <StripeCheckoutForm
                    amount={checkout.amount}
                    currency={checkout.currency}
                    totalAmount={formatPrice(checkout.amount, checkout.currency)}
                    buttonText={`Pay ${formatPrice(checkout.amount, checkout.currency)} & activate`}
                    onSuccess={handlePaymentSuccess}
                  />
                </Elements>
              ) : (
                <p role="status">Loading payment form...</p>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default Subscriptions;
