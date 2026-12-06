import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Elements } from '@stripe/react-stripe-js';
import { loadStripe } from '@stripe/stripe-js';
import { useCart } from '../context/CartContext';
import { useAuth } from '../context/AuthContext';
import { useTheme } from '../context/ThemeContext';
import { toast } from 'react-toastify';
import api, { validatePromo, applyBundleDiscount, createGuestIntent, createGuestOrder } from '../services/api';
import { formatPrice, convertAmount, listingImage, countries } from '../utils/helpers';
import { countryRequiresState, countryUsesPostalCode } from '../utils/address';
import { calculateBuyerLine } from '../services/revenueRules';
import StripeCheckoutForm from '../components/StripeCheckoutForm';
import FormErrorSummary from '../components/FormErrorSummary';
import { FaTrash, FaMinus, FaPlus, FaShoppingBag, FaArrowLeft, FaShieldAlt, FaTruck, FaCreditCard, FaSpinner, FaTag, FaBoxes, FaCheckCircle } from 'react-icons/fa';

// Keep the client summary aligned with create-intent/confirm-batch: item and
// protection fees scale with quantity, but shipping is one combined-weight
// charge per listing line. The server remains authoritative at capture time.
export const calculateCartDisplayLine = calculateBuyerLine;

// Required shipping fields in visual order. The error summary lists them in the
// same order, so the item a buyer picks matches their tab order down the form.
const SHIPPING_FIELDS = [
  { name: 'fullName', message: 'Enter your full name' },
  { name: 'street1', message: 'Enter your street address' },
  { name: 'city', message: 'Enter your city' },
  { name: 'state', message: 'Enter your state or region' },
  { name: 'postalCode', message: 'Enter your ZIP or postal code' },
  { name: 'country', message: 'Select your country' },
];
const shippingFieldId = (name) => `ship-${name}`;
const shippingErrorId = (name) => `ship-${name}-error`;
// One parcel is one seller at one ship-from origin, regardless of how many
// listing lines are in the bag. Keep this in sync with server/utils/shippingGroups.js.
const cartShippingGroupKey = (item) => `${item.sellerId || 'unknown'}::${String(item.shipsFrom || item.sellerCountry || 'US').toUpperCase()}`;

// A carrier rate needs a deliverable route, not just a country. Until the
// buyer completes the checkout form the cart keeps the internal estimate.
const hasCompleteShippingAddress = (info = {}) => {
  if (!['fullName', 'street1', 'city', 'country'].every((field) => String(info[field] || '').trim())) return false;
  if (countryRequiresState(info.country) && !String(info.state || '').trim()) return false;
  if (countryUsesPostalCode(info.country) && !String(info.postalCode || '').trim()) return false;
  return true;
};

const Cart = () => {
  const navigate = useNavigate();
  const { cart, removeFromCart, updateQuantity, clearCart } = useCart();
  const { user } = useAuth();
  const { currency } = useTheme();
  const [stripePromise, setStripePromise] = useState(null);
  const stripePromiseRef = useRef(null);
  // Sandbox deployment (Stripe TEST keys): show the test card so the deployed
  // URL can be exercised end to end without anyone guessing credentials.
  const [stripeTestMode, setStripeTestMode] = useState(false);
  const [showForm, setShowForm] = useState(false);
  // Checkout replaces the summary in place. Move focus to the shipping
  // heading so keyboard and screen-reader users are not left on a button
  // that has just been unmounted underneath them.
  const shippingHeadingRef = useRef(null);
  useEffect(() => {
    if (showForm) shippingHeadingRef.current?.focus();
  }, [showForm]);
  const [paymentLoading, setPaymentLoading] = useState(false);
  // The post-order redirect is delayed by 1.5s so the success toast can be
  // read; it must never fire after the buyer has left the page.
  const navigateTimerRef = useRef(null);
  useEffect(() => () => {
    if (navigateTimerRef.current) clearTimeout(navigateTimerRef.current);
  }, []);
  const [shippingInfo, setShippingInfo] = useState({
    fullName: '', street1: '', city: '', state: '', postalCode: '', country: 'US', phone: ''
  });
  // Authoritative payment state created by the SERVER. The intent is created
  // BEFORE the Stripe form renders so the button amount (displayed) always
  // equals the amount the card will actually be charged.
  const [serverTotalAmount, setServerTotalAmount] = useState(null);
  // Promo code state
  const [promoCode, setPromoCode] = useState('');
  const [appliedPromo, setAppliedPromo] = useState(null);
  const [promoLoading, setPromoLoading] = useState(false);
  const [promoError, setPromoError] = useState('');
  // Account credit can cover part or all of the order. The server remains
  // authoritative for the balance and only captures the cash remainder.
  const [useAccountCredit, setUseAccountCredit] = useState(false);
  const [creditAmountInput, setCreditAmountInput] = useState('');
  // Set when the server reports that the credit no longer covers the order
  // total: the card form is then the only way to pay the difference.
  const [cardFallback, setCardFallback] = useState(false);
  // Bundle discount state
  const [bundleDiscounts, setBundleDiscounts] = useState([]);
  const [bundleDiscount, setBundleDiscount] = useState(0);
  // Guest checkout (no account): the guest route buys one unit of one
  // listing, so the form is only offered for a single-unit bag.
  const [guestMode, setGuestMode] = useState(false);
  const [guestEmail, setGuestEmail] = useState('');
  const [guestEmailError, setGuestEmailError] = useState('');
  const [guestOrder, setGuestOrder] = useState(null);

  // Checkout form errors. Every required field is validated on submit and
  // linked to its message with aria-describedby, and one announced summary
  // sits above the form (WCAG 3.3.1/3.3.3). Before this an empty field was
  // only caught by a transient browser bubble that vanished on first keystroke.
  const [shippingErrors, setShippingErrors] = useState({});
  const [shippingSubmitAttempt, setShippingSubmitAttempt] = useState(0);
  const shippingSummaryRef = useRef(null);

  const validateShipping = () => {
    const next = {};
    SHIPPING_FIELDS.forEach(({ name, message }) => {
      // A state/province is only required where the country defines them, and
      // a postal code only where the postal service uses them (Hong Kong, the
      // UAE and Qatar do not). Requiring both everywhere blocked checkout
      // outside the US.
      if (name === 'state' && !countryRequiresState(shippingInfo.country)) return;
      if (name === 'postalCode' && !countryUsesPostalCode(shippingInfo.country)) return;
      if (!String(shippingInfo[name] || '').trim()) next[shippingFieldId(name)] = message;
    });
    setShippingErrors(next);
    setShippingSubmitAttempt((attempt) => attempt + 1);
    return Object.keys(next).length === 0;
  };

  const updateShipping = (name) => (event) => {
    const { value } = event.target;
    setShippingInfo((prev) => ({ ...prev, [name]: value }));
    setShippingErrors((prev) => {
      const key = shippingFieldId(name);
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  // Spread onto the matching input: only reported while that field is invalid.
  const shippingAria = (name) => (shippingErrors[shippingFieldId(name)]
    ? { 'aria-invalid': 'true', 'aria-describedby': shippingErrorId(name) }
    : {});

  const shippingErrorList = SHIPPING_FIELDS
    .filter(({ name }) => shippingErrors[shippingFieldId(name)])
    .map(({ name }) => ({ id: shippingFieldId(name), message: shippingErrors[shippingFieldId(name)] }));

  useEffect(() => {
    if (shippingSubmitAttempt > 0) shippingSummaryRef.current?.focus();
  }, [shippingSubmitAttempt]);

  // Stale errors must not greet a buyer who backs out and re-opens checkout.
  useEffect(() => {
    if (showForm) return;
    setShippingErrors((prev) => (Object.keys(prev).length ? {} : prev));
  }, [showForm]);

  useEffect(() => {
    const initStripe = async () => {
      try {
        const res = await api.get('/payments/publishable-key');
        const key = res.data.publishableKey;
        const configured = res.data.configured;
        
        console.debug('Stripe init:', { configured, keyPrefix: key ? key.substring(0, 7) + '...' : 'not set' });
        
        setStripeTestMode(Boolean(res.data.testMode));

        if (configured && key && key.startsWith('pk_')) {
          // Keep the promise in a ref as well as state so a fast tap on
          // Proceed to Checkout can await Stripe initialization instead of
          // failing while React schedules the state update.
          const promise = loadStripe(key);
          stripePromiseRef.current = promise;
          setStripePromise(promise);
        } else {
          try {
            const statusRes = await api.get('/payments/status');
            console.debug('Payment status:', statusRes.data);
          } catch (e) {}
        }
      } catch (e) {
        console.error('Stripe init error:', e);
      }
    };
    initStripe();
  }, []);

  // Build the exact item payload the server expects. Cart state can come from
  // stale/tampered local storage, so never forward a non-integral quantity to
  // money endpoints. The server validates this too; normalizing here gives
  // the buyer a recoverable checkout instead of a confusing NaN/400 response.
  const normalizeQuantity = (value) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && Number.isInteger(parsed) && parsed >= 1 ? parsed : 1;
  };

  // negotiatedPrice is ONLY sent for genuinely negotiated items — otherwise it
  // could override the listing price and bypass offer validation.
  const buildItemsPayload = () =>
    cart.map(item => ({
      listingId: item.listingId,
      quantity: normalizeQuantity(item.quantity),
      ...(item.offerId ? { offerId: item.offerId } : {}),
      ...(item.negotiatedPrice != null ? { negotiatedPrice: item.negotiatedPrice } : {}),
      currency: item.currency || 'USD'
    }));

  const handleCheckout = async () => {
    if (cart.length === 0) return toast.error('Cart is empty');
    setPaymentLoading(true);
    try {
      for (const item of cart) {
        const res = await api.get(`/listings/${item.listingId}`);
        const listing = res.data.listing;
        // `available` is a boolean flag that older listing documents do not
        // carry at all; a missing flag is not "sold out".
        if (listing.sold || listing.available === false) {
          toast.error(`"${listing.title}" is no longer available`);
          setPaymentLoading(false);
          return;
        }
        if (listing.quantity < normalizeQuantity(item.quantity)) {
          toast.error(`Only ${listing.quantity} left of "${listing.title}"`);
          setPaymentLoading(false);
          return;
        }
      }
    } catch (error) {
      toast.error('Failed to verify item availability');
      setPaymentLoading(false);
      return;
    }
    // A buyer whose credit covers the whole order never enters a card, so no
    // Stripe key is required to reach checkout.
    const creditCoversTotal = Boolean(useAccountCredit && creditEligible && appliedCredit > 0
      && appliedCredit + 0.005 >= displayTotal);
    setCardFallback(false);
    const activeStripePromise = stripePromise || stripePromiseRef.current;
    if (!creditCoversTotal && !activeStripePromise) {
      toast.error('Payment system not loaded. Please refresh the page.');
      setPaymentLoading(false);
      return;
    }
    // A user can tap immediately after the availability check resolves while
    // Stripe's publishable-key request is still settling. Wait for the same
    // promise used by Elements; this preserves the flow and avoids a false
    // "payment system not loaded" error on fast mobile taps.
    if (!creditCoversTotal && !stripePromise) {
      try {
        await activeStripePromise;
        setStripePromise(activeStripePromise);
      } catch {
        toast.error('Payment system not loaded. Please refresh the page.');
        setPaymentLoading(false);
        return;
      }
    }

    // Show the payment form only after availability is checked. The intent is
    // created when the buyer submits the card, after shipping details have
    // been entered. Creating it here used the default US address, then a
    // buyer changing country authorized the wrong shipping total and caused
    // confirm-batch to reject the payment (or risked amount drift).
    setServerTotalAmount(null);
    setShowForm(true);
    setPaymentLoading(false);
  };

  const handleSuccess = async (paymentMethod) => {
    try {
      const stripe = await stripePromise;
      if (!stripe) throw new Error('Stripe not loaded');

      // Create the authorization from the final shipping address. Shipping
      // country changes the server-computed total, so this must happen after
      // the buyer has completed the form rather than on the initial checkout
      // click.
      //
      // ALWAYS mint a new intent per submission. A failed fulfilment releases
      // (cancels) the previous authorization, and Stripe rejects a canceled
      // client secret on the next confirm with payment_intent_unexpected_state
      // ("payment_method could not be updated because it has a status of
      // canceled"). Reusing the cached secret made every retry impossible.
      const createRes = await api.post('/payments/create-intent', {
        items: buildItemsPayload(),
        shippingAddress: shippingInfo,
        buyerCountry: shippingInfo.country || 'US',
        promoCode: appliedPromo ? appliedPromo.code : null,
      });
      const activeClientSecret = createRes.data.clientSecret;
      const activePaymentIntentId = createRes.data.paymentIntentId;
      setServerTotalAmount(createRes.data.amount != null ? createRes.data.amount : null);

      // STEP 2: Confirm payment with Stripe (3DS2/SCA-aware)
      let { error: confirmError, paymentIntent } = await stripe.confirmCardPayment(activeClientSecret, {
        payment_method: paymentMethod.id,
      });

      // 3-D Secure v2: some banks (especially cross-border EU/UK/IN cards)
      // require an additional challenge. Loop handleCardAction until resolved
      // instead of failing every SCA card on iOS/Android/web.
      let attempts = 0;
      while (!confirmError && paymentIntent?.status === 'requires_action' && attempts < 5) {
        const { error: actionError, paymentIntent: updatedPi } = await stripe.handleCardAction(activeClientSecret);
        confirmError = actionError || null;
        if (updatedPi) paymentIntent = updatedPi;
        attempts += 1;
      }

      if (confirmError) throw new Error(confirmError.message);
      // R32 FIX (production /cart bug): confirm-batch (manual capture,
      // capture_method:'manual') authorizes the card WITHOUT charging it, so
      // Stripe.js resolves the confirmation with status 'requires_capture'.
      // The old `!== 'succeeded'` guard treated every real authorization as a
      // failure: the buyer's money was HELD but the order was never placed —
      // "payment confirmed, order placement failed, stuck on cart". Accept
      // both terminal payment states here; the server capture happens in
      // confirm-batch (STEP 3) after the order is validated.
      if (!['succeeded', 'requires_capture'].includes(paymentIntent?.status)) {
        throw new Error(`Payment status: ${paymentIntent?.status}`);
      }

      // STEP 3: Confirm batch with all items (same payload shape as intent)
      try {
        const confirmRes = await api.post('/payments/confirm-batch', {
          paymentIntentId: activePaymentIntentId,
          items: buildItemsPayload(),
          shippingAddress: shippingInfo,
          creditAmount: useAccountCredit ? Math.round(appliedCredit * 100) / 100 : 0,
        });

        // confirm-batch atomically claims the promo usage before capture.
        // Do not call /promos/:id/use here: doing so consumes two uses for one
        // checkout and can exhaust seller promotions early.

        clearCart();
        setShowForm(false);
        toast.success('Order placed successfully!');

        // Navigate with the router — window.location.href deep-links are a
        // hard page load that breaks inside the Capacitor WebView
        // (capacitor://localhost/orders/... is not a real URL).
        const orderId = confirmRes.data.orders?.[0]?._id || confirmRes.data.transactions?.[0]?._id;
        if (orderId) {
          navigateTimerRef.current = setTimeout(() => navigate(`/orders/${orderId}`), 1500);
        }
      } catch (orderError) {
        // R32.2 FIX: order placement failed AFTER the card was authorized.
        // Without this, the buyer is left with funds HELD on their card and
        // no order (a stranded hold for ~7 days). Hand the authorization back
        // so no money stays reserved, then surface the failure.
        console.error('Order placement failed after payment authorization:', orderError);
        try {
          await api.post('/payments/cancel-payment', { paymentIntentId: activePaymentIntentId });
        } catch (e) {
          // Never mask the original failure with a release error.
          console.error('Failed to release the payment authorization:', e);
        }
        throw orderError;
      }
      return true;
    } catch (error) {
      console.error('Checkout error:', error);
      toast.error(error.response?.data?.message || 'Failed to place order');
      return false;
    }
  };

  // Card-free checkout: account credit covers the whole order, so no card is
  // entered or authorized. The server mints an unconfirmed intent carrying the
  // order metadata, debits the credit and settles the order from balance alone.
  const handleCreditCheckout = async () => {
    if (!validateShipping()) return false;
    setPaymentLoading(true);
    const creditAmount = Math.round(appliedCredit * 100) / 100;
    try {
      const createRes = await api.post('/payments/create-intent', {
        items: buildItemsPayload(),
        shippingAddress: shippingInfo,
        buyerCountry: shippingInfo.country || 'US',
        promoCode: appliedPromo ? appliedPromo.code : null,
        creditAmount,
      });
      const { paymentIntentId, creditOnly } = createRes.data;
      if (!creditOnly) {
        // The authoritative total moved past the credit (price, shipping or a
        // discount changed): release the unused intent and let the buyer pay
        // the difference by card instead of silently charging the card for the
        // whole order.
        try {
          await api.post('/payments/cancel-payment', { paymentIntentId });
        } catch (releaseError) {
          console.error('Failed to release the unused credit intent:', releaseError);
        }
        setCardFallback(true);
        toast.error('Your credit no longer covers the full order total. Enter a card to pay the difference.');
        return false;
      }
      setServerTotalAmount(createRes.data.amount != null ? createRes.data.amount : null);
      const confirmRes = await api.post('/payments/confirm-batch', {
        paymentIntentId,
        items: buildItemsPayload(),
        shippingAddress: shippingInfo,
        creditAmount,
      });

      clearCart();
      setShowForm(false);
      toast.success('Order placed successfully!');

      const orderId = confirmRes.data.orders?.[0]?._id || confirmRes.data.transactions?.[0]?._id;
      if (orderId) {
        navigateTimerRef.current = setTimeout(() => navigate(`/orders/${orderId}`), 1500);
      }
      return true;
    } catch (error) {
      console.error('Credit checkout error:', error);
      toast.error(error.response?.data?.message || 'Failed to place order');
      return false;
    } finally {
      setPaymentLoading(false);
    }
  };

  // ===== Guest checkout =====
  const guestEligible = cart.length === 1 && normalizeQuantity(cart[0].quantity) === 1;

  const validateGuestShipping = () => {
    const shippingOk = validateShipping();
    const email = guestEmail.trim();
    let message = '';
    if (!email) message = 'Enter your email so we can send your receipt';
    else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) message = 'Enter a valid email address';
    setGuestEmailError(message);
    if (message) {
      // Same contract as the shipping summary: send the buyer to the field
      // that needs them instead of leaving focus on the Pay button.
      setTimeout(() => document.getElementById('guest-email')?.focus(), 0);
    }
    return shippingOk && !message;
  };

  const handleGuestStart = async () => {
    if (!guestEligible || cart.length === 0) return;
    setPaymentLoading(true);
    try {
      const res = await api.get(`/listings/${cart[0].listingId}`);
      const listing = res.data.listing;
      if (!listing || !listing.available || listing.sold || listing.quantity < 1) {
        toast.error(`"${listing?.title || 'This item'}" is no longer available`);
        setPaymentLoading(false);
        return;
      }
    } catch (error) {
      toast.error('Failed to verify item availability');
      setPaymentLoading(false);
      return;
    }
    const activeStripePromise = stripePromise || stripePromiseRef.current;
    if (!activeStripePromise) {
      toast.error('Payment system not loaded. Please refresh the page.');
      setPaymentLoading(false);
      return;
    }
    if (!stripePromise) {
      try {
        await activeStripePromise;
        setStripePromise(activeStripePromise);
      } catch {
        toast.error('Payment system not loaded. Please refresh the page.');
        setPaymentLoading(false);
        return;
      }
    }
    setPaymentLoading(false);
    setGuestMode(true);
    setShowForm(true);
  };

  const handleGuestSuccess = async (paymentMethod) => {
    const item = cart[0];
    if (!item) return false;
    try {
      const stripe = await stripePromise;
      if (!stripe) throw new Error('Stripe not loaded');
      const buyerEmail = guestEmail.trim().toLowerCase();

      // Authorize from the FINAL address so the hold equals what the guest
      // route charges; both amounts are computed by the server.
      const intentRes = await createGuestIntent({
        listingId: item.listingId,
        buyerEmail,
        shippingAddress: shippingInfo,
        buyerCountry: shippingInfo.country || 'US',
      });
      const { clientSecret, paymentIntentId: intentId, amount } = intentRes.data;
      if (amount != null) setServerTotalAmount(amount);

      let { error: confirmError, paymentIntent } = await stripe.confirmCardPayment(clientSecret, {
        payment_method: paymentMethod.id,
      });
      // Manual capture: a successful authorization resolves as
      // requires_capture, and 3DS resolves as requires_action first.
      let attempts = 0;
      while (!confirmError && paymentIntent?.status === 'requires_action' && attempts < 5) {
        const { error: actionError, paymentIntent: updatedPi } = await stripe.handleCardAction(clientSecret);
        confirmError = actionError || null;
        if (updatedPi) paymentIntent = updatedPi;
        attempts += 1;
      }
      if (confirmError) throw new Error(confirmError.message);
      if (!['succeeded', 'requires_capture'].includes(paymentIntent?.status)) {
        throw new Error(`Payment status: ${paymentIntent?.status}`);
      }

      const orderRes = await createGuestOrder({
        paymentIntentId: intentId,
        listingId: item.listingId,
        buyerEmail,
        buyerName: shippingInfo.fullName,
        buyerPhone: shippingInfo.phone,
        shippingAddress: shippingInfo,
        buyerCountry: shippingInfo.country || 'US',
      });
      const orderId = orderRes.data?._id || orderRes.data?.transaction?._id || '';
      setGuestOrder({ email: buyerEmail, orderId });
      setGuestMode(false);
      setShowForm(false);
      clearCart();
      toast.success('Order placed. Your receipt is on its way.');
      return true;
    } catch (error) {
      console.error('Guest checkout error:', error);
      toast.error(error.response?.data?.message || error.message || 'Failed to place order');
      return false;
    }
  };

  const [itemBreakdowns, setItemBreakdowns] = useState({});
  const [shippingGroupQuotes, setShippingGroupQuotes] = useState({});
  // Real carrier quotes override the deterministic table once an address is
  // complete. The server remains authoritative at create-intent/confirm.
  const [carrierGroupQuotes, setCarrierGroupQuotes] = useState({});

  // Keyed to the cart contents, matching the effect that calls it below, so the
  // effect still re-runs on exactly the same trigger as before.
  const fetchBundleDiscounts = useCallback(async () => {
    if (cart.length === 0) return;
    try {
      const res = await applyBundleDiscount({
        items: cart.map(i => ({ listingId: i.listingId, quantity: i.quantity }))
      });
      if (res.data.discounts) {
        setBundleDiscounts(res.data.discounts);
        setBundleDiscount(res.data.totalBundleDiscount || 0);
      }
    } catch (e) {
      // Bundle discounts may not be configured - this is non-critical
    }
  }, [cart]);

  useEffect(() => {
    // A stale quote run must not overwrite the receipts of the cart the buyer
    // is looking at now (or set state after the page is gone): every slow
    // loop of awaits checks this flag before writing.
    let cancelled = false;
    const fetchBreakdowns = async () => {
      const breakdowns = {};
      for (const item of cart) {
        try {
          const res = await api.post('/payments/breakdown', {
            itemPrice: item.price,
            fromCountry: item.shipsFrom || item.sellerCountry || 'US',
            toCountry: shippingInfo.country || 'US',
            // Line protection/fee preview; shipping is quoted per parcel below.
            weightKg: (item.weight || 0.5) * normalizeQuantity(item.quantity),
          });
          breakdowns[item.listingId] = res.data;
        } catch (e) {
          const shippingFee = 3.99;
          const protectionFee = Math.round(item.price * 0.05 * 100) / 100;
          breakdowns[item.listingId] = {
            buyer: {
              itemPrice: item.price,
              shippingCost: shippingFee,
              buyerProtectionFee: protectionFee,
              totalPaid: Math.round((item.price + shippingFee + protectionFee) * 100) / 100,
            },
          };
        }
      }
      if (cancelled) return;
      setItemBreakdowns(breakdowns);

      // Quote ONE parcel per seller + origin on the combined weight/subtotal.
      const groups = {};
      for (const item of cart) {
        const key = cartShippingGroupKey(item);
        if (!groups[key]) {
          groups[key] = {
            key,
            fromCountry: item.shipsFrom || item.sellerCountry || 'US',
            itemPrice: 0,
            weightKg: 0,
            freeShipping: true,
          };
        }
        const qty = normalizeQuantity(item.quantity);
        groups[key].itemPrice += (Number(item.price) || 0) * qty;
        groups[key].weightKg += (Number(item.weight) || 0.5) * qty;
        groups[key].freeShipping = groups[key].freeShipping && !!item.freeShipping;
      }
      const quotes = {};
      await Promise.all(Object.values(groups).map(async (group) => {
        if (cancelled) return;
        try {
          const res = await api.post('/payments/breakdown', {
            itemPrice: Math.round(group.itemPrice * 100) / 100,
            fromCountry: group.fromCountry,
            toCountry: shippingInfo.country || 'US',
            weightKg: Math.round(group.weightKg * 1000) / 1000,
            freeShipping: group.freeShipping,
          });
          quotes[group.key] = res.data;
        } catch (e) {
          // Fallback is applied while rendering; the server remains authoritative.
        }
      }));
      if (cancelled) return;
      setShippingGroupQuotes(quotes);
    };
    if (cart.length > 0) {
      fetchBreakdowns();
      fetchBundleDiscounts();
    }
    return () => { cancelled = true; };
  }, [cart, shippingInfo.country, fetchBundleDiscounts]);

  // Ask the server for one live carrier rate per seller + origin parcel.
  // Debounced so typing an address does not hammer the provider, and skipped
  // until every required delivery field is present.
  useEffect(() => {
    if (cart.length === 0 || !user || !hasCompleteShippingAddress(shippingInfo)) {
      setCarrierGroupQuotes((prev) => (Object.keys(prev).length ? {} : prev));
      return undefined;
    }
    // Never leave a rate from the previous address on screen while the new
    // quote is in flight.
    setCarrierGroupQuotes((prev) => (Object.keys(prev).length ? {} : prev));
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const res = await api.post('/payments/shipping-quote', {
          items: cart.map((item) => ({ listingId: item.listingId, quantity: normalizeQuantity(item.quantity) })),
          shippingAddress: shippingInfo,
        });
        if (cancelled) return;
        const quotes = {};
        (res.data?.quotes || []).forEach((quote) => {
          if (!quote?.key || !Number.isFinite(Number(quote.shippingCost))) return;
          quotes[quote.key] = {
            buyer: { shippingCost: Number(quote.shippingCost) },
            currency: quote.currency || 'USD',
            source: quote.source || 'fallback',
            carrier: quote.carrier || '',
            service: quote.service || '',
          };
        });
        setCarrierGroupQuotes(quotes);
      } catch (e) {
        // Keep the deterministic estimate; checkout re-quotes server-side.
        if (!cancelled) setCarrierGroupQuotes({});
      }
    }, 450);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [cart, shippingInfo, user]);

  // Group cart items by seller + ship-from origin for package display.
  const sellerGroups = {};
  cart.forEach(item => {
    const groupKey = cartShippingGroupKey(item);
    if (!sellerGroups[groupKey]) {
      sellerGroups[groupKey] = {
        key: groupKey,
        sellerId: item.sellerId || 'unknown',
        sellerName: item.sellerName || 'Seller',
        origin: String(item.shipsFrom || item.sellerCountry || 'US').toUpperCase(),
        items: [],
        subtotal: 0,
        shipping: 0,
        protection: 0,
        total: 0
      };
    }
    const group = sellerGroups[groupKey];
    const bd = itemBreakdowns[item.listingId];
    group.items.push({ ...item, breakdown: bd });

    // GLOBAL CURRENCY STANDARD: breakdown/price values are denominated in the
    // ITEM's currency — convert each line to the user's preferred currency
    // BEFORE summing, otherwise a multi-currency bag totals mixed units.
    const preferred = currency || 'USD';
    const itemCurrency = item.currency || 'USD';
    const toPreferred = (value) => convertAmount(value, itemCurrency, preferred);

    if (bd && bd.buyer) {
      const line = calculateCartDisplayLine(bd, normalizeQuantity(item.quantity));
      group.subtotal += toPreferred(line.itemPrice);
      group.protection += toPreferred(line.protectionFee);
    } else {
      // Keep a deterministic preview when the optional breakdown request is
      // unavailable (the payment endpoint remains authoritative).
      const qty = normalizeQuantity(item.quantity);
      const fallbackProtection = Math.round((Number(item.price) || 0) * 0.05 * 100) / 100;
      const fallbackLine = calculateCartDisplayLine({
        buyer: { itemPrice: Number(item.price) || 0, shippingCost: 0, buyerProtectionFee: fallbackProtection },
      }, qty);
      group.subtotal += toPreferred(fallbackLine.itemPrice);
      group.protection += toPreferred(fallbackLine.protectionFee);
    }
  });
  Object.values(sellerGroups).forEach((group) => {
    const quote = carrierGroupQuotes[group.key] || shippingGroupQuotes[group.key];
    if (quote?.buyer) {
      group.shipping = convertAmount(
        quote.buyer.shippingCost,
        quote.currency || group.items[0]?.currency || 'USD',
        currency || 'USD',
      );
      group.quoteSource = quote.source || '';
      group.quoteCarrier = quote.carrier || '';
    } else {
      // One fallback charge, not one per line: use the largest line preview.
      group.shipping = Math.max(0, ...group.items.map((item) => {
        const qty = normalizeQuantity(item.quantity);
        const line = item.breakdown?.buyer
          ? calculateCartDisplayLine(item.breakdown, qty)
          : { shippingCost: 3.99 };
        return convertAmount(line.shippingCost, item.currency || 'USD', currency || 'USD');
      }));
    }
    group.total = group.subtotal + group.shipping + group.protection;
  });
  const sellerPackages = Object.values(sellerGroups);

  let subtotalItems = 0, totalShipping = 0, totalProtection = 0, grandTotal = 0;
  sellerPackages.forEach(pkg => {
    subtotalItems += pkg.subtotal;
    totalShipping += pkg.shipping;
    totalProtection += pkg.protection;
    grandTotal += pkg.total;
  });

  // Apply bundle discount (visual only - actual discount calculated server-side).
  // Bundle values are authored in USD, and the server reports the currency it
  // used, so a mixed-currency cart converts the discount from USD rather than
  // assuming it was expressed in the first line's currency.
  const bundleDiscountCurrency = bundleDiscounts[0]?.discountCurrency || 'USD';
  const bundleDiscountPreferred = convertAmount(bundleDiscount, bundleDiscountCurrency, currency || 'USD');
  // Promo amounts are authored in the promo's own currency (USD), whatever the
  // cart is priced in, and the server says which one it used.
  const promoDiscountPreferred = appliedPromo?.discountAmount
    ? convertAmount(appliedPromo.discountAmount, appliedPromo.discountCurrency || 'USD', currency || 'USD')
    : 0;
  const totalDiscountPreferred = bundleDiscountPreferred + promoDiscountPreferred;
  const displayTotal = totalDiscountPreferred > 0
    ? Math.max(0, grandTotal - totalDiscountPreferred)
    : grandTotal;
  const availableCredit = Math.max(0, Number(user?.balance?.available) || 0);
  const creditCurrency = user?.balance?.currency || user?.currency || 'USD';
  const cartCurrency = cart[0]?.currency || 'USD';
  const displayCurrency = currency || cartCurrency;
  const creditEligible = Boolean(user) && availableCredit > 0
    && creditCurrency === cartCurrency && creditCurrency === displayCurrency && !guestMode;
  const enteredCredit = Number(creditAmountInput);
  const appliedCredit = useAccountCredit && creditEligible
    ? Math.min(availableCredit, displayTotal, Number.isFinite(enteredCredit) ? Math.max(0, enteredCredit) : 0)
    : 0;
  // Once the server creates the intent, its USD amount is authoritative for
  // both the summary and the Stripe form. Never fall back to the client
  // estimate after a valid zero-valued server total arrives.
  const authoritativeDisplayTotal = serverTotalAmount != null ? serverTotalAmount : displayTotal;
  // Full-credit buyers skip card entry entirely: their balance covers the order.
  const creditCoversTotal = Boolean(useAccountCredit && creditEligible && appliedCredit > 0
    && appliedCredit + 0.005 >= displayTotal);

  return (
    <div className="page-container">
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 'var(--td-space-lg)' }}>
        <Link to="/search" className="continue-shopping"><FaArrowLeft size={14} /> Continue Shopping</Link>
      </div>
      <h1 className="page-title" style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <FaShoppingBag /> Your Bag ({cart.length})
      </h1>

      {guestOrder ? (
        <div className="glass-card" role="status" style={{ padding: 'var(--td-space-xl)', textAlign: 'center', maxWidth: 520, margin: '0 auto' }}>
          <FaCheckCircle size={40} color="var(--td-success)" aria-hidden="true" />
          <h2 style={{ marginTop: 12 }}>Order confirmed</h2>
          <p style={{ color: 'var(--td-text-secondary)', marginTop: 8 }}>
            Your receipt and tracking updates are on their way to <strong>{guestOrder.email}</strong>.
          </p>
          {guestOrder.orderId && (
            <p style={{ fontSize: 13, color: 'var(--td-text-tertiary)', marginTop: 8 }}>
              Order reference: <code>{guestOrder.orderId}</code>
            </p>
          )}
          <Link to="/register" className="btn btn-primary btn-block" style={{ marginTop: 'var(--td-space-lg)' }}>Create an account to track this order</Link>
          <Link to="/search" className="btn btn-outline btn-block" style={{ marginTop: 8 }}>Continue shopping</Link>
        </div>
      ) : cart.length === 0 ? (
        <div className="empty-state" style={{ animation: 'fadeInUp 0.4s ease-out' }}>
          <div className="empty-state-icon"><FaShoppingBag aria-hidden="true" /></div>
          <h2>Your bag is empty</h2>
          <p>Looks like you haven't added anything yet. Browse our collection and find something you love!</p>
          <Link to="/search" className="btn btn-primary btn-lg">Start Shopping</Link>
        </div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 380px', gap: 'var(--td-space-xl)', alignItems: 'start' }}>
          {/* Cart Items Grouped by Seller */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--td-space-md)' }}>
            {sellerPackages.map((pkg, pkgIndex) => (
              <div key={pkg.key || pkgIndex} className="glass-card" style={{
                padding: 0, overflow: 'hidden',
                animation: `fadeInUp 0.3s ease-out ${pkgIndex * 0.1}s both`
              }}>
                <div style={{ 
                  // Rose end darkened from #ff6b8a: white header text sat at
                  // 2.72:1 there, below the 4.5:1 WCAG AA floor. #C2185B = 5.87:1.
                  background: 'linear-gradient(135deg, var(--td-primary), #C2185B)',
                  padding: '10px 16px',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center'
                }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <FaTruck size={14} color="#fff" />
                    <span style={{ fontWeight: 700, color: '#fff', fontSize: 13 }}>
                      Package {pkgIndex + 1} — {pkg.sellerName}
                      <span style={{ fontWeight: 500, opacity: 0.9 }}> · ships from {pkg.origin}</span>
                    </span>
                  </div>
                  <span style={{ fontWeight: 600, color: '#fff', fontSize: 12 }}>
                    Shipping: {formatPrice(pkg.shipping, currency || 'USD')}
                  </span>
                </div>
                {pkg.quoteSource === 'carrier' && (
                  <div style={{ fontSize: 11, color: 'var(--td-text-secondary)', padding: '6px 16px 0' }}>
                    Live carrier rate{pkg.quoteCarrier ? ` · ${pkg.quoteCarrier}` : ''}
                  </div>
                )}
                
                {pkg.items.map((item, i) => (
                  <div key={item.listingId} className="cart-item-row" style={{ 
                    display: 'flex', gap: 16, padding: 16, alignItems: 'center',
                    borderTop: i > 0 ? '1px solid var(--td-border-light)' : 'none'
                  }}>
                    <img src={listingImage(item.thumbnail)} alt={item.title}
                      style={{ width: 72, height: 72, borderRadius: 'var(--td-radius-sm)', objectFit: 'cover', flexShrink: 0 }} />
                    <div className="cart-item-info" style={{ flex: 1, minWidth: 0 }}>
                      <h4 style={{ fontWeight: 600, marginBottom: 4, fontSize: 14 }}>{item.title}</h4>
                      {item.negotiatedPrice && <span className="badge badge-success" style={{ marginBottom: 4, fontSize: 11 }}>Negotiated</span>}
                      <div style={{ fontSize: 12, color: 'var(--td-text-tertiary)' }}>{formatPrice(item.price, item.currency)} each</div>
                    </div>
                    <div className="cart-item-qty" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <button className="btn btn-icon btn-ghost cart-qty-btn" onClick={() => updateQuantity(item.listingId, item.quantity - 1)}
                        aria-label={`Decrease quantity of ${item.title || 'item'}`}
                        disabled={item.quantity <= 1}
                        style={{ width: 44, height: 44, opacity: item.quantity <= 1 ? 0.4 : 1 }}><FaMinus size={12} /></button>
                      {/* Announced as text content ("Quantity 2"), not an
                          aria-label: a label would be static while the
                          number changes, so the live region would read the
                          same thing on every press. */}
                      <output aria-live="polite" aria-atomic="true" style={{ fontWeight: 700, minWidth: 24, textAlign: 'center', fontSize: 15 }}>
                        <span className="sr-only">Quantity </span>{item.quantity}
                      </output>
                      <button className="btn btn-icon btn-ghost cart-qty-btn" onClick={() => {
                        // `available` is a stock COUNT on legacy lines but a
                        // boolean flag when it came straight from the API, so
                        // only a real number may cap the quantity.
                        const stock = typeof item.available === 'number' && Number.isFinite(item.available) && item.available > 0
                          ? item.available
                          : Infinity;
                        if (item.quantity < stock) updateQuantity(item.listingId, item.quantity + 1);
                        else toast.error(`Only ${stock} available`);
                      }} aria-label={`Increase quantity of ${item.title || 'item'}`} style={{ width: 44, height: 44 }}><FaPlus size={12} /></button>
                    </div>
                    <div className="cart-item-price" style={{ textAlign: 'right', minWidth: 70 }}>
                      <div style={{ fontWeight: 700, color: 'var(--td-primary)', fontSize: 14 }}>{formatPrice(item.price * normalizeQuantity(item.quantity), item.currency)}</div>
                    </div>
                    <button className="btn btn-icon btn-ghost cart-item-remove" onClick={() => removeFromCart(item.listingId)}
                      style={{ color: 'var(--td-error)', width: 44, height: 44 }} title="Remove" aria-label={`Remove ${item.title || 'item'} from cart`}><FaTrash size={16} /></button>
                  </div>
                ))}
              </div>
            ))}
          </div>

          {/* Order Summary */}
          <div className="glass-card" style={{ padding: 'var(--td-space-lg)', position: 'sticky', top: 'calc(var(--td-nav-height) + var(--td-space-lg))' }}>
            <h3 style={{ fontWeight: 700, marginBottom: 'var(--td-space-md)' }}>Order Summary</h3>
            
            {/* Promo Code Section — account checkout only: the guest route
                does not accept a promo code, so offering one here would
                silently charge full price. */}
            {!showForm && user && (
              <div style={{ marginBottom: 'var(--td-space-md)' }}>
                {!appliedPromo ? (
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input className="form-input" name="promoCode" placeholder="Promo code" aria-label="Promo code" autoComplete="off" value={promoCode}
                      onChange={e => { setPromoCode(e.target.value.toUpperCase()); setPromoError(''); }}
                      style={{ flex: 1, fontSize: 13 }} />
                    <button className="btn btn-outline btn-sm" disabled={!promoCode || promoLoading}
                      onClick={async () => {
                        setPromoLoading(true);
                        setPromoError('');
                        try {
                          const res = await validatePromo({
                            code: promoCode,
                            items: cart.map(i => ({ listingId: i.listingId, quantity: normalizeQuantity(i.quantity) }))
                          });
                          if (res.data.valid) {
                            setAppliedPromo(res.data.promo);
                            toast.success(`Promo applied! Save ${formatPrice(res.data.promo.discountAmount, res.data.promo.discountCurrency || 'USD')}`);
                          }
                        } catch (err) {
                          setPromoError(err.response?.data?.message || 'Invalid promo code');
                        } finally { setPromoLoading(false); }
                      }}>
                      <FaTag size={12} /> Apply
                    </button>
                  </div>
                ) : (
                  <div className="badge badge-success" style={{ padding: '8px 12px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%' }}>
                    <span>Code <strong>{appliedPromo.code}</strong> — Save {formatPrice(appliedPromo.discountAmount, appliedPromo.discountCurrency || 'USD')}</span>
                    <button className="btn btn-icon btn-ghost" onClick={() => { setAppliedPromo(null); setPromoCode(''); }}
                      aria-label={`Remove promo code ${appliedPromo.code || ''}`.trim()}
                      style={{ color: '#fff', width: 24, height: 24 }}><FaTrash size={10} /></button>
                  </div>
                )}
                {promoError && <div role="alert" style={{ fontSize: 12, color: 'var(--td-error)', marginTop: 4 }}>{promoError}</div>}
              </div>
            )}

            {/* Bundle Discount Display */}
            {bundleDiscounts.length > 0 && (
              <div style={{ marginBottom: 'var(--td-space-md)', padding: 8, background: 'var(--td-surface-2)', borderRadius: 'var(--td-radius-sm)' }}>
                <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--td-success)', display: 'flex', alignItems: 'center', gap: 4 }}>
                  <FaBoxes /> Bundle Discounts Active
                </div>
                {bundleDiscounts.map((d, i) => (
                  <div key={i} style={{ fontSize: 11, color: 'var(--td-text-tertiary)', marginTop: 2 }}>
                    {d.ruleName}: -{formatPrice(convertAmount(d.discountAmount, d.discountCurrency || 'USD', currency || 'USD'), currency || 'USD')}
                  </div>
                ))}
                <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--td-primary)', marginTop: 4 }}>
                  Total Bundle Savings: -{formatPrice(bundleDiscountPreferred, currency || 'USD')}
                </div>
              </div>
            )}

            {Object.keys(itemBreakdowns).length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 'var(--td-space-md)' }}>
                <div className="flex-between" style={{ fontSize: 14, color: 'var(--td-text-secondary)' }}>
                  <span>Items Subtotal</span><span>{formatPrice(subtotalItems, currency || 'USD')}</span>
                </div>
                {sellerPackages.length > 1 && sellerPackages.map((pkg, i) => (
                  <div key={i} className="flex-between" style={{ fontSize: 12, color: 'var(--td-text-tertiary)', paddingLeft: 8 }}>
                    <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}><FaTruck size={10} /> Package {i + 1} ({pkg.sellerName})</span>
                    <span>{formatPrice(pkg.shipping, currency || 'USD')}</span>
                  </div>
                ))}
                <div className="flex-between" style={{ fontSize: 14, color: 'var(--td-text-secondary)' }}>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}><FaTruck size={12} /> Total Shipping ({sellerPackages.length} {sellerPackages.length === 1 ? 'package' : 'packages'})</span>
                  <span>{formatPrice(totalShipping, currency || 'USD')}</span>
                </div>
                <div className="flex-between" style={{ fontSize: 14, color: 'var(--td-text-secondary)' }}>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}><FaShieldAlt size={12} /> Buyer Protection</span>
                  <span>{formatPrice(totalProtection, currency || 'USD')}</span>
                </div>
                {promoDiscountPreferred > 0 && (
                  <div className="flex-between" style={{ fontSize: 14, color: 'var(--td-success)' }}>
                    <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}><FaTag size={12} /> Promo Savings</span>
                    <span>-{formatPrice(promoDiscountPreferred, currency || 'USD')}</span>
                  </div>
                )}
                {bundleDiscount > 0 && (
                  <div className="flex-between" style={{ fontSize: 14, color: 'var(--td-success)' }}>
                    <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}><FaBoxes size={12} /> Bundle Savings</span>
                    <span>-{formatPrice(bundleDiscountPreferred, currency || 'USD')}</span>
                  </div>
                )}
                <div style={{ borderTop: '1px solid var(--td-border)', margin: '4px 0', paddingTop: 12 }}>
                  <div className="flex-between">
                    <span style={{ fontWeight: 700, fontSize: 16 }}>Total</span>
                    <span aria-live="polite" style={{ fontWeight: 800, fontSize: 22, color: 'var(--td-primary)' }}>{formatPrice(authoritativeDisplayTotal, serverTotalAmount != null ? 'USD' : (currency || 'USD'))}</span>
                  </div>
                  {creditEligible && !showForm && (
                    <div style={{ marginTop: 12, padding: 10, background: 'var(--td-surface-2)', borderRadius: 'var(--td-radius-sm)' }}>
                      <label htmlFor="use-account-credit" style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 600, minHeight: 44, cursor: 'pointer' }}>
                        <input
                          id="use-account-credit"
                          type="checkbox"
                          checked={useAccountCredit}
                          onChange={(event) => {
                            setUseAccountCredit(event.target.checked);
                            setCreditAmountInput(event.target.checked
                              ? String(Math.min(availableCredit, displayTotal).toFixed(2))
                              : '');
                          }}
                        />
                        Use account credit ({formatPrice(availableCredit, creditCurrency)} available)
                      </label>
                      {useAccountCredit && (
                        <div style={{ marginTop: 8 }}>
                          <label htmlFor="account-credit-amount" style={{ display: 'block', fontSize: 12, color: 'var(--td-text-secondary)', marginBottom: 4 }}>
                            Credit to apply
                          </label>
                          <input
                            id="account-credit-amount"
                            className="form-input"
                            type="number"
                            min="0"
                            max={Math.min(availableCredit, displayTotal)}
                            step="0.01"
                            inputMode="decimal"
                            value={creditAmountInput}
                            onChange={(event) => setCreditAmountInput(event.target.value)}
                          />
                          {appliedCredit > 0 && (
                            <div className="flex-between" style={{ fontSize: 12, color: 'var(--td-success)', marginTop: 6 }}>
                              <span>Account credit</span>
                              <span>-{formatPrice(appliedCredit, creditCurrency)}</span>
                            </div>
                          )}
                          {appliedCredit > 0 && (
                            <div className="flex-between" style={{ fontSize: 12, color: 'var(--td-text-secondary)', marginTop: 2 }}>
                              <span>Card charge</span>
                              <span>{formatPrice(Math.max(0, displayTotal - appliedCredit), creditCurrency)}</span>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}

            {!showForm ? (
              user ? (
                <button className="btn btn-primary btn-block btn-lg" onClick={handleCheckout} disabled={cart.length === 0 || paymentLoading}>
                  {paymentLoading ? <><FaSpinner className="spinner-sm" /> Checking...</> : <><FaCreditCard /> Proceed to Checkout</>}
                </button>
              ) : (
                <div>
                  {guestEligible ? (
                    <button className="btn btn-primary btn-block btn-lg" onClick={handleGuestStart} disabled={paymentLoading}>
                      {paymentLoading ? <><FaSpinner className="spinner-sm" /> Checking...</> : <><FaCreditCard /> Checkout as guest</>}
                    </button>
                  ) : (
                    <p role="status" style={{ fontSize: 13, color: 'var(--td-text-secondary)', marginBottom: 10 }}>
                      Guest checkout buys one item at a time. <Link to="/login" state={{ from: '/cart' }}>Sign in</Link> to buy your whole bag.
                    </p>
                  )}
                  <p style={{ fontSize: 12, color: 'var(--td-text-tertiary)', marginTop: 10, textAlign: 'center' }}>
                    <Link to="/login" state={{ from: '/cart' }}>Sign in</Link> or <Link to="/register">create an account</Link> for saved addresses and order history.
                  </p>
                </div>
              )
            ) : (
              <div style={{ animation: 'fadeInUp 0.3s ease-out' }}>
                {stripeTestMode && !creditCoversTotal && (
                  <div
                    data-testid="sandbox-payment-notice"
                    style={{
                      background: 'rgba(255, 193, 7, 0.12)',
                      border: '1px solid rgba(255, 193, 7, 0.45)',
                      borderRadius: 'var(--td-radius-sm)',
                      padding: '10px 12px',
                      marginBottom: 'var(--td-space-md)',
                      fontSize: 12,
                      lineHeight: 1.5,
                      color: 'var(--td-text)',
                    }}
                  >
                    <strong>Stripe sandbox — no real money moves.</strong>
                    {' '}Pay with test card <code>4242 4242 4242 4242</code>, any future expiry, any CVC
                    (declines: <code>4000 0000 0000 0002</code>).
                  </div>
                )}
                <h4 ref={shippingHeadingRef} tabIndex={-1} id="shipping-details" style={{ fontWeight: 700, marginBottom: 'var(--td-space-md)' }}>Shipping Details</h4>
                <FormErrorSummary
                  id="checkout-error-summary"
                  title="Check your shipping details"
                  errors={shippingErrorList}
                  summaryRef={shippingSummaryRef}
                />
                {guestMode && (
                  <div style={{ marginBottom: 'var(--td-space-md)' }}>
                    <label htmlFor="guest-email" style={{ display: 'block', fontSize: 13, fontWeight: 600, marginBottom: 6 }}>Email address *</label>
                    <input
                      id="guest-email"
                      name="email"
                      type="email"
                      inputMode="email"
                      autoComplete="email"
                      className="form-input"
                      placeholder="you@example.com"
                      value={guestEmail}
                      onChange={(event) => {
                        setGuestEmail(event.target.value);
                        if (guestEmailError) setGuestEmailError('');
                      }}
                      aria-invalid={guestEmailError ? 'true' : undefined}
                      aria-describedby={guestEmailError ? 'guest-email-error' : 'guest-email-hint'}
                      required
                    />
                    <p id="guest-email-hint" style={{ fontSize: 12, color: 'var(--td-text-tertiary)', marginTop: 4 }}>
                      We send your receipt and tracking updates here. No account needed.
                    </p>
                    {guestEmailError && <p id="guest-email-error" role="alert" className="form-error">{guestEmailError}</p>}
                  </div>
                )}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 'var(--td-space-md)' }}>
                  <div>
                    <input id="ship-fullName" name="fullName" type="text" className="form-input" placeholder="Full Name *" aria-label="Full name" autoComplete="name" value={shippingInfo.fullName}
                      onChange={updateShipping('fullName')} {...shippingAria('fullName')} required />
                    {shippingErrors['ship-fullName'] && <p id="ship-fullName-error" className="form-error">{shippingErrors['ship-fullName']}</p>}
                  </div>
                  <div>
                    <input id="ship-street1" name="street1" type="text" className="form-input" placeholder="Street Address *" aria-label="Street address" autoComplete="address-line1" value={shippingInfo.street1}
                      onChange={updateShipping('street1')} {...shippingAria('street1')} required />
                    {shippingErrors['ship-street1'] && <p id="ship-street1-error" className="form-error">{shippingErrors['ship-street1']}</p>}
                  </div>
                  <div>
                    <input id="ship-city" name="city" type="text" className="form-input" placeholder="City *" aria-label="City" autoComplete="address-level2" value={shippingInfo.city}
                      onChange={updateShipping('city')} {...shippingAria('city')} required />
                    {shippingErrors['ship-city'] && <p id="ship-city-error" className="form-error">{shippingErrors['ship-city']}</p>}
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <div style={{ flex: 1 }}>
                      <input id="ship-state" name="state" type="text" className="form-input" placeholder={countryRequiresState(shippingInfo.country) ? 'State *' : 'State/Region (optional)'} aria-label="State or region" autoComplete="address-level1" value={shippingInfo.state}
                        onChange={updateShipping('state')} {...shippingAria('state')} required={countryRequiresState(shippingInfo.country)} aria-required={countryRequiresState(shippingInfo.country)} />
                      {shippingErrors['ship-state'] && <p id="ship-state-error" className="form-error">{shippingErrors['ship-state']}</p>}
                    </div>
                    <div style={{ flex: 1 }}>
                      <input id="ship-postalCode" name="postalCode" type="text" className="form-input" placeholder={countryUsesPostalCode(shippingInfo.country) ? 'ZIP / Postal code *' : 'Postal code (optional)'} aria-label="ZIP or postal code" autoComplete="postal-code" value={shippingInfo.postalCode}
                        onChange={updateShipping('postalCode')} {...shippingAria('postalCode')} required={countryUsesPostalCode(shippingInfo.country)} aria-required={countryUsesPostalCode(shippingInfo.country)} />
                      {shippingErrors['ship-postalCode'] && <p id="ship-postalCode-error" className="form-error">{shippingErrors['ship-postalCode']}</p>}
                    </div>
                  </div>
                  <div>
                  <select id="ship-country" name="country" className="form-input" aria-label="Country" autoComplete="country" value={shippingInfo.country}
                    onChange={updateShipping('country')} {...shippingAria('country')} required>
                    {countries.map((c) => <option key={c.code} value={c.code}>{c.flag} {c.name}</option>)}
                  </select>
                    {shippingErrors['ship-country'] && <p id="ship-country-error" className="form-error">{shippingErrors['ship-country']}</p>}
                  </div>
                  <div>
                    <input id="ship-phone" name="phone" type="tel" className="form-input" placeholder="Phone" aria-label="Phone number" autoComplete="tel" value={shippingInfo.phone}
                      onChange={updateShipping('phone')} />
                  </div>
                </div>

                <div className="glass-card" style={{ padding: 12, marginBottom: 'var(--td-space-md)' }}>
                  <h5 style={{ fontSize: 13, fontWeight: 600, marginBottom: 8, color: 'var(--td-text-secondary)' }}>Items</h5>
                  {cart.map(item => {
                    const bd = itemBreakdowns[item.listingId];
                    return (
                      <div key={item.listingId} className="flex-between" style={{ fontSize: 13, padding: '2px 0' }}>
                        <span style={{ color: 'var(--td-text-secondary)' }}>{item.title} × {item.quantity}</span>
                        <span style={{ fontWeight: 600 }}>{formatPrice(bd?.buyer?.totalPaid ?? item.price, item.currency || 'USD')}</span>
                      </div>
                    );
                  })}
                </div>

                <p style={{ fontSize: 12, color: 'var(--td-text-tertiary)', marginBottom: 12 }}>
                  By continuing, you agree to the <a href="/legal/terms" target="_blank" rel="noreferrer">Terms of Service</a> and acknowledge the <a href="/legal/buyer" target="_blank" rel="noreferrer">Buyer Rules and Returns</a>. Your country’s mandatory consumer rights still apply.
                </p>

                {creditCoversTotal && !guestMode && !cardFallback ? (
                  <div data-testid="credit-only-checkout">
                    <div style={{
                      display: 'flex', alignItems: 'center', gap: 8,
                      padding: '10px 12px', marginBottom: 'var(--td-space-md)',
                      background: 'var(--td-surface-2)', borderRadius: 'var(--td-radius-sm)',
                      fontSize: 13, color: 'var(--td-text-secondary)',
                    }}>
                      <FaCreditCard aria-hidden="true" />
                      <span>No card needed — your account credit covers this order in full.</span>
                    </div>
                    <button
                      type="button"
                      className="btn btn-primary btn-block btn-lg"
                      onClick={handleCreditCheckout}
                      disabled={paymentLoading}
                    >
                      {paymentLoading
                        ? <><FaSpinner className="spinner-sm" /> Placing order...</>
                        : <>Place order with credit ({formatPrice(appliedCredit, creditCurrency)})</>}
                    </button>
                  </div>
                ) : stripePromise ? (
                  <Elements stripe={stripePromise}>
                    <StripeCheckoutForm
                      key={guestMode ? 'guest' : 'account'}
                      items={cart}
                      shippingInfo={shippingInfo}
                      validateBeforeSubmit={guestMode ? validateGuestShipping : validateShipping}
                      totalAmount={serverTotalAmount != null ? formatPrice(serverTotalAmount, 'USD') : formatPrice(displayTotal, currency || 'USD')}
                      onSuccess={guestMode ? handleGuestSuccess : handleSuccess}
                      onCancel={() => {
                        setShowForm(false);
                        setGuestMode(false);
                        setGuestEmailError('');
                      }}
                    />
                  </Elements>
                ) : (
                  <div style={{ textAlign: 'center', padding: 20 }}>
                    <div className="spinner" style={{ margin: '0 auto 12px' }} />
                    <p style={{ color: 'var(--td-text-tertiary)', fontSize: 14 }}>Loading payment system...</p>
                    <button className="btn btn-outline btn-sm" onClick={() => setShowForm(false)} style={{ marginTop: 12 }}>Back</button>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default Cart;