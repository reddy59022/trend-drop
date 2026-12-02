import React, { useContext, useEffect, useMemo, useState } from 'react';
import {
  CardNumberElement,
  CardExpiryElement,
  CardCvcElement,
  useStripe,
  useElements,
} from '@stripe/react-stripe-js';
import { FaSpinner, FaCheckCircle, FaCreditCard, FaLock } from 'react-icons/fa';
import { toast } from 'react-toastify';
import { formatPrice } from '../utils/helpers';
import ThemeContext from '../context/ThemeContext';

/**
 * Stripe Elements render inside their own iframe, so the page's CSS custom
 * properties do not exist there. Passing `var(--td-text)` / `var(--td-surface)`
 * resulted in an invalid declaration being dropped: the iframe fell back to
 * Stripe's dark default ink while it sat on the dark checkout card, so the card
 * number, expiry, CVC and ZIP fields were effectively invisible on phones in
 * dark mode. These are resolved hex values that match the design tokens.
 */
export const CARD_THEME_PALETTES = {
  light: {
    text: '#0D0D24', // --td-text
    background: '#FFFFFF', // --td-surface
    placeholder: '#62628A', // --td-text-tertiary, 5.8:1 on white
    icon: '#6C3BFF', // --td-primary
    invalid: '#C2185B', // 5.9:1 on white (--td-error is only 3.3:1)
  },
  dark: {
    text: '#EDEBFF', // --td-text
    background: '#14142B', // --td-surface-secondary
    placeholder: '#A5A3D0', // --td-text-secondary, 7.5:1 on the field
    icon: '#9D74FF', // --td-text-link
    invalid: '#FF4D6D', // 5.6:1 on the field
  },
};

export const getCardElementOptions = (theme) => {
  const palette = CARD_THEME_PALETTES[theme === 'dark' ? 'dark' : 'light'];
  return {
    style: {
      base: {
        // 16px stops iOS Safari from zooming the whole checkout on focus.
        fontSize: '16px',
        fontFamily: '"Inter", -apple-system, BlinkMacSystemFont, sans-serif',
        color: palette.text,
        backgroundColor: palette.background,
        lineHeight: '1.4',
        // No inner padding: the card row holds number, expiry, CVC and ZIP.
        // Stripe's own 14px of padding pushed CVC/ZIP outside the 266px frame
        // on a 390px phone, which is the "ZIP field is missing" report.
        padding: '0',
        iconColor: palette.icon,
        '::placeholder': { color: palette.placeholder },
        // iOS/Chrome autofill otherwise paints its own fill and can leave the
        // autofilled digits white on white.
        ':-webkit-autofill': {
          color: palette.text,
          backgroundColor: palette.background,
          '-webkit-text-fill-color': palette.text,
        },
      },
      invalid: { color: palette.invalid, iconColor: palette.invalid },
      complete: { color: palette.text, iconColor: palette.icon },
    },
  };
};

const EmptyThemeContext = React.createContext(null);

const readDomTheme = () => {
  if (typeof document === 'undefined') return 'light';
  const attr = document.documentElement.getAttribute('data-theme');
  if (attr === 'dark' || attr === 'light') return attr;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    } catch (e) {
      // Older/native WebViews can throw here; light is the safe default.
    }
  }
  return 'light';
};

/**
 * The app theme normally comes from ThemeContext. Components rendered outside
 * the provider (tests, isolated embeds) fall back to the <html data-theme>
 * attribute, then to the OS preference, and follow OS changes live.
 */
const useCardTheme = () => {
  const context = useContext(ThemeContext || EmptyThemeContext);
  const contextTheme = context && (context.theme === 'dark' || context.theme === 'light')
    ? context.theme
    : null;
  const [domTheme, setDomTheme] = useState(readDomTheme);

  useEffect(() => {
    if (contextTheme) return undefined;
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    let query;
    try {
      query = window.matchMedia('(prefers-color-scheme: dark)');
    } catch (e) {
      return undefined;
    }
    const sync = () => setDomTheme(readDomTheme());
    if (typeof query.addEventListener === 'function') {
      query.addEventListener('change', sync);
      return () => query.removeEventListener('change', sync);
    }
    if (typeof query.addListener === 'function') {
      query.addListener(sync);
      return () => query.removeListener(sync);
    }
    return undefined;
  }, [contextTheme]);

  return contextTheme || domTheme;
};

const StripeCheckoutForm = ({ amount, currency, totalAmount, onSuccess, onError, buttonText, items, shippingInfo, validateBeforeSubmit, successTitle, successMessage }) => {
  const stripe = useStripe();
  const elements = useElements();
  const [processing, setProcessing] = useState(false);
  const [cardError, setCardError] = useState(null);
  const [success, setSuccess] = useState(false);
  const [billingZip, setBillingZip] = useState('');
  const theme = useCardTheme();

  // The card ZIP defaults to the shipping ZIP so a buyer never has to type it
  // twice, but stays editable for a card registered to another address.
  useEffect(() => {
    const shippingZip = shippingInfo?.postalCode || '';
    if (!shippingZip) return;
    setBillingZip((prev) => (prev ? prev : shippingZip));
  }, [shippingInfo?.postalCode]);

  // Support both totalAmount (formatted string) and amount/currency (number) props
  const displayAmount = totalAmount || formatPrice(amount, currency || 'USD');

  const cardElementOptions = useMemo(() => getCardElementOptions(theme), [theme]);
  const palette = CARD_THEME_PALETTES[theme === 'dark' ? 'dark' : 'light'];

  const fieldLabelStyle = {
    display: 'block',
    fontSize: 12,
    fontWeight: 600,
    letterSpacing: 0.2,
    marginBottom: 6,
    color: palette.placeholder,
  };
  const fieldBoxStyle = {
    background: palette.background,
    border: '1px solid var(--td-border)',
    borderRadius: 'var(--td-radius-sm)',
    padding: '12px',
    // Stripe's iframe has a min-content width; without this the field can
    // push the checkout column into horizontal overflow on a phone.
    minWidth: 0,
    overflow: 'hidden',
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    // The shipping details live outside this form, so the owner of that state
    // checks them first: no card details are collected for an address that
    // cannot ship, and the buyer is sent to the error summary instead.
    if (validateBeforeSubmit && !validateBeforeSubmit()) return;
    if (!stripe || !elements) return;

    setProcessing(true);
    setCardError(null);

    try {
      const cardNumber = elements.getElement(CardNumberElement);
      const { error, paymentMethod } = await stripe.createPaymentMethod({
        type: 'card',
        card: cardNumber,
        billing_details: {
          address: { postal_code: billingZip.trim() || undefined },
        },
      });

      if (error) {
        setCardError(error.message);
        setProcessing(false);
        return;
      }

      // Call parent's onSuccess with payment method. The parent may handle
      // provider/order errors itself; only show the terminal success state when
      // it explicitly confirms completion. Otherwise a failed fulfilment was
      // displayed as "Payment Successful" and prevented a safe retry.
      const completed = await onSuccess(paymentMethod);
      if (completed !== false) {
        setSuccess(true);
        toast.success('Payment successful!');
      }
    } catch (err) {
      setCardError(err.message || 'Payment failed');
      onError?.(err);
    } finally {
      setProcessing(false);
    }
  };

  if (success) {
    return (
      <div style={{
        textAlign: 'center',
        padding: 'var(--td-space-xl)',
        animation: 'scaleIn 0.3s ease-out',
      }}>
        <div style={{
          width: 64,
          height: 64,
          borderRadius: '50%',
          background: 'rgba(0, 200, 83, 0.1)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          margin: '0 auto var(--td-space-md)',
        }}>
          <FaCheckCircle size={32} color="var(--td-success)" />
        </div>
        <h3 style={{ marginBottom: 8 }}>{successTitle || 'Payment Successful!'}</h3>
        <p style={{ color: 'var(--td-text-secondary)', fontSize: 14 }}>
          {successMessage || `${displayAmount} has been processed.`}
        </p>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} noValidate>
      <div style={{
        background: palette.background,
        border: '2px solid var(--td-border)',
        borderRadius: 'var(--td-radius-sm)',
        padding: '12px',
        marginBottom: 'var(--td-space-md)',
        transition: 'border-color 0.2s',
      }}>
        <div style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          marginBottom: 12,
          color: palette.text,
        }}>
          <FaCreditCard color={palette.icon} />
          <span style={{ fontWeight: 600, fontSize: 14 }}>Card Details</span>
          <span style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, color: palette.placeholder }}>
            <FaLock size={10} /> Secured
          </span>
        </div>
        {/* One Stripe element per field. A single CardElement crams number,
            expiry, CVC and ZIP into one ~270px row on a phone and drops the
            last two, so each field gets its own row/column here. */}
        <div style={{ display: 'grid', gap: 10 }}>
          <div>
            <span style={fieldLabelStyle}>Card number</span>
            <div style={fieldBoxStyle}>
              <CardNumberElement options={cardElementOptions} />
            </div>
          </div>
          <div>
            <span style={fieldLabelStyle}>Expiry</span>
            <div style={fieldBoxStyle}>
              <CardExpiryElement options={cardElementOptions} />
            </div>
          </div>
          <div>
            <span style={fieldLabelStyle}>Security code</span>
            <div style={fieldBoxStyle}>
              <CardCvcElement options={cardElementOptions} />
            </div>
          </div>
          <div>
            <label htmlFor="card-zip" style={fieldLabelStyle}>Billing ZIP code</label>
            <input
              id="card-zip"
              name="card-zip"
              type="text"
              inputMode="numeric"
              autoComplete="postal-code"
              className="form-input"
              placeholder="ZIP or postal code"
              value={billingZip}
              onChange={(event) => setBillingZip(event.target.value)}
              maxLength={12}
              style={{ background: palette.background, color: palette.text }}
            />
          </div>
        </div>
        <p style={{
          fontSize: 12,
          color: palette.placeholder,
          margin: '10px 2px 0',
          lineHeight: 1.4,
        }}>
          Card details go straight to Stripe and never touch our servers.
        </p>
      </div>

      {cardError && (
        <div role="alert" style={{
          background: 'rgba(255, 77, 109, 0.08)',
          color: 'var(--td-error)',
          padding: '10px 14px',
          borderRadius: 'var(--td-radius-sm)',
          fontSize: 13,
          marginBottom: 'var(--td-space-md)',
        }}>
          {cardError}
        </div>
      )}

      <button
        type="submit"
        className="btn btn-primary btn-block btn-lg"
        disabled={!stripe || processing}
        style={{ position: 'relative' }}
      >
        {processing ? (
          <><FaSpinner className="spinner-sm" /> Processing...</>
        ) : (
          buttonText || `Pay ${displayAmount}`
        )}
      </button>

      <div style={{
        textAlign: 'center',
        marginTop: 12,
        fontSize: 12,
        color: 'var(--td-text-tertiary)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
      }}>
        <FaLock size={10} />
        Secured by Stripe • Your card info is encrypted
      </div>
    </form>
  );
};

export default StripeCheckoutForm;
