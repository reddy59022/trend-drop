import React, { useState, useEffect } from 'react';
import { FaTimes, FaSpinner, FaExchangeAlt, FaArrowUp, FaDollarSign } from 'react-icons/fa';
import api from '../services/api';
import { toast } from 'react-toastify';
import { formatPrice, formatPriceRaw, convertAmount, currencies } from '../utils/helpers';
import useDialogA11y from '../hooks/useDialogA11y';

/**
 * CounterOfferModal - Reusable counter-offer dialog for Offers page
 * 
 * Features:
 * - Matches app standard modal design (modal-overlay + modal)
 * - Validation: amount must be > previous amount AND at least the USD 50
 *   policy floor converted into the offer's currency
 * - Inline error display
 * - Loading states
 * - Proper currency formatting
 */
// Counter-offer policy floor, authored in USD like every platform amount.
const MIN_COUNTER_USD = 50;

const CounterOfferModal = ({ 
  isOpen, 
  onClose, 
  offer, 
  type, // 'received' (seller countering) or 'sent' (buyer countering)
  onCounterSubmitted 
}) => {
  const [counterAmount, setCounterAmount] = useState('');
  const [counterMessage, setCounterMessage] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const { dialogProps } = useDialogA11y({
    isOpen: isOpen && Boolean(offer),
    onClose,
    titleId: 'counter-offer-modal-title',
    closeOnEscape: !submitting,
  });

  // The $50 floor is a USD platform amount, so it is converted into the offer's
  // currency; the step is one minor unit of that currency (+€0.01, +¥1).
  const counterSettings = (o) => {
    const cur = (o?.currency || 'USD').toUpperCase();
    const decimals = currencies[cur]?.decimals != null ? currencies[cur].decimals : 2;
    const step = 1 / Math.pow(10, decimals);
    const floor = convertAmount(MIN_COUNTER_USD, 'USD', cur);
    const previous = o?.counterAmount || o?.amount || 0;
    return { currency: cur, step, floor, previous, min: Math.max(Math.round((previous + step) * 1e6) / 1e6, floor) };
  };

  // NOTE: the typed amount is NOT re-validated on every keystroke. Doing that
  // wiped the field as soon as the first digit was below the minimum (typing
  // "150" started with "1" and cleared the input), so no counter could be
  // entered. validateAmount() still rejects a too-low amount on submit.

  // Reset form when modal opens/closes
  useEffect(() => {
    if (isOpen) {
      setCounterAmount('');
      setCounterMessage('');
      setError('');
    }
  }, [isOpen]);

  if (!isOpen || !offer) return null;

  const { currency, step, floor: counterFloor, previous: previousAmount, min: minAllowed } = counterSettings(offer);

  const isBuyer = type === 'sent';
  const actionLabel = isBuyer ? 'Counter' : 'Send Counter';
  // const icon = isBuyer ? FaArrowUp : FaExchangeAlt; // Used inline below

  const validateAmount = (value) => {
    const num = parseFloat(value);
    if (!value || isNaN(num)) {
      return 'Please enter a valid amount';
    }
    if (num <= previousAmount) {
      return `Must be higher than ${formatPriceRaw(previousAmount, currency)}`;
    }
    if (num < counterFloor) {
      return `Counter offer must be at least ${formatPriceRaw(counterFloor, currency)}`;
    }
    return '';
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    
    const validationError = validateAmount(counterAmount);
    if (validationError) {
      setError(validationError);
      return;
    }

    setError('');
    setSubmitting(true);

    try {
      const counterVal = parseFloat(counterAmount);
      let endpoint, payload;

      if (isBuyer) {
        // Buyer countering seller's counter
        endpoint = `/offers/${offer._id}/buyer-counter`;
        payload = { counterAmount: counterVal, message: counterMessage.trim() };
      } else {
        // Seller countering buyer's offer/counter. The message field is shown
        // to the seller too, so it must travel with the counter instead of
        // being silently dropped.
        endpoint = `/offers/${offer._id}/counter`;
        payload = { counterAmount: counterVal, message: counterMessage.trim() };
      }

      const res = await api.patch(endpoint, payload);
      
      toast.success('Counter offer sent!');
      onCounterSubmitted?.(res.data);
      onClose();
    } catch (error) {
      const errMsg = error.response?.data?.message || 'Failed to send counter offer';
      setError(errMsg);
      toast.error(errMsg);
    } finally {
      setSubmitting(false);
    }
  };

  const handleAmountChange = (e) => {
    const value = e.target.value;
    setCounterAmount(value);
    // Clear error when user starts typing
    if (error) setError('');
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        {...dialogProps}
        className="modal"
        onClick={(e) => e.stopPropagation()}
        style={{ maxWidth: 480, outline: 'none' }}
      >
        <div className="modal-header">
          <h2 id="counter-offer-modal-title">
            <FaExchangeAlt style={{ marginRight: 8, color: 'var(--td-primary)' }} aria-hidden="true" />
            Counter Offer
          </h2>
          <button className="modal-close" onClick={onClose} disabled={submitting} aria-label="Close counter offer">
            <FaTimes />
          </button>
        </div>

        <div className="modal-body">
          {/* Context Info */}
          <div className="glass-card" style={{ padding: 16, marginBottom: 20 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
              <span style={{ fontSize: 12, color: 'var(--td-text-tertiary)' }}>Current Offer</span>
              <strong style={{ fontSize: 18, color: 'var(--td-primary)' }}>
                {formatPrice(previousAmount, currency)}
              </strong>
            </div>
            {offer.counterAmount && (
              <div style={{ fontSize: 11, color: 'var(--td-text-secondary)' }}>
                {isBuyer ? 'Seller countered at this price' : 'Buyer offered this amount'}
              </div>
            )}
          </div>

          {/* Form */}
          <form onSubmit={handleSubmit}>
            <div className="form-group" style={{ marginBottom: 16 }}>
              <label htmlFor="counter-offer-modal-your-counter-offer" className="form-label">Your Counter Offer</label>
              <div style={{ position: 'relative' }}>
                <FaDollarSign style={{
                  position: 'absolute', left: 14, top: '50%', transform: 'translateY(-50%)',
                  fontWeight: 700, color: 'var(--td-text-tertiary)', fontSize: 18,
                }} />
                <input id="counter-offer-modal-your-counter-offer"
                  type="number"
                  className={`form-input ${error ? 'form-input-error' : ''}`}
                  placeholder={`Min: ${formatPriceRaw(minAllowed, currency)}`}
                  value={counterAmount}
                  onChange={handleAmountChange}
                  min={minAllowed}
                  step={step}
                  style={{ paddingLeft: 36, fontSize: 20, fontWeight: 700 }}
                  required
                  disabled={submitting}
                  autoFocus
                />
              </div>
              <div className="form-hint" style={{ marginTop: 6 }}>
                Must be higher than {formatPriceRaw(previousAmount, currency)} and at least {formatPriceRaw(minAllowed, currency)}
              </div>
              {error && (
                <div className="form-error" style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 4 }}>
                  <FaTimes style={{ fontSize: 11 }} />
                  {error}
                </div>
              )}
            </div>

            <div className="form-group" style={{ marginBottom: 20 }}>
              <label htmlFor="counter-offer-modal-message" className="form-label">Message (Optional)</label>
              <textarea id="counter-offer-modal-message"
                className="form-input"
                placeholder="Add a note..."
                value={counterMessage}
                onChange={(e) => setCounterMessage(e.target.value)}
                maxLength={500}
                rows={2}
                disabled={submitting}
              />
              <div className="form-hint" style={{ textAlign: 'right' }}>{counterMessage.length}/500</div>
            </div>

            {/* Actions */}
            <div style={{ display: 'flex', gap: 12 }}>
              <button
                type="button"
                className="btn btn-outline btn-block"
                onClick={onClose}
                disabled={submitting}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="btn btn-primary btn-block"
                disabled={submitting}
              >
                {submitting ? (
                  <>
                    <FaSpinner className="spinner-sm" />
                    Sending...
                  </>
                ) : (
                  <>
                    <FaArrowUp size={14} /> {actionLabel}
                  </>
                )}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
};

export default CounterOfferModal;
