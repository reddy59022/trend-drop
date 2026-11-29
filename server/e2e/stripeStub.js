/**
 * Stub Stripe.js for the in-memory E2E harness.
 *
 * The harness runs against a harness-only test publishable key and never calls
 * api.stripe.com, so real Stripe.js would try (and fail) to reach Stripe. This
 * file is served by server.js when E2E_STRIPE_STUB=1 and defines a minimal
 * `window.Stripe` before the app bundle runs, so `loadStripe()` resolves
 * locally and the CardElement mounts.
 *
 * Modes, opted into by the page's query string:
 *   ?e2eStripe=1        Elements mount; any charge attempt returns an error.
 *   ?e2eStripe=success  Elements mount AND the charge completes: the stub
 *                       authorizes the harness payment intent server-side
 *                       (POST /api/payments/test-confirm, the same endpoint the
 *                       API specs use), so the checkout success state and the
 *                       resulting order receipt are reachable in the browser.
 *
 * Every other page keeps the plain harness behaviour. The stub moves no money:
 * test-confirm only exists in the in-memory/test harness.
 */
(function stripeStub() {
  var params = new URLSearchParams(window.location.search);
  var mode = params.get('e2eStripe');
  if (mode !== '1' && mode !== 'success') return;
  if (window.Stripe) return;

  var successMode = mode === 'success';
  var pendingIntentId = null;

  // The client creates the intent with axios (XHR) and only then confirms it.
  // Watch that response so the stub can authorize the SAME intent on the
  // server, which is what Stripe.js does against Stripe in test mode.
  function watchCreateIntent() {
    if (typeof XMLHttpRequest === 'undefined') return;
    var open = XMLHttpRequest.prototype.open;
    var send = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function openPatched(method, url) {
      this.__e2eUrl = String(url || '');
      return open.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function sendPatched() {
      var xhr = this;
      if (xhr.__e2eUrl && xhr.__e2eUrl.indexOf('/payments/create-intent') !== -1) {
        xhr.addEventListener('load', function onLoad() {
          try {
            var body = JSON.parse(xhr.responseText);
            if (body && body.paymentIntentId) pendingIntentId = body.paymentIntentId;
          } catch (e) { /* non-JSON error body: nothing to confirm */ }
        });
      }
      return send.apply(this, arguments);
    };
  }

  function confirmOnServer() {
    var token = window.localStorage.getItem('token');
    if (!pendingIntentId || !token) {
      return Promise.resolve({ error: { message: 'Harness checkout has no payment intent.' } });
    }
    return fetch('/api/payments/test-confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ paymentIntentId: pendingIntentId }),
    }).then(function (res) {
      return res.json();
    }).then(function (body) {
      if (body && body.status) {
        return { paymentIntent: { id: body.id || pendingIntentId, status: body.status } };
      }
      return { error: { message: (body && body.message) || 'Harness confirmation failed.' } };
    }).catch(function () {
      return { error: { message: 'Harness confirmation failed.' } };
    });
  }

  function createElement(type) {
    var handlers = {};
    var node = null;
    var element = {
      type: type,
      mount: function mount(target) { node = target; return element; },
      unmount: function unmount() { node = null; return element; },
      destroy: function destroy() { node = null; handlers = {}; },
      update: function update() { return element; },
      focus: function focus() { return element; },
      blur: function blur() { return element; },
      clear: function clear() { return element; },
      on: function on(event, handler) {
        (handlers[event] = handlers[event] || []).push(handler);
        return element;
      },
      off: function off(event, handler) {
        handlers[event] = (handlers[event] || []).filter(function keep(h) { return h !== handler; });
        return element;
      },
    };
    return element;
  }

  window.Stripe = function StubStripe() {
    var byType = {};
    var elements = {
      create: function create(type, options) {
        var element = createElement(type);
        byType[type] = element;
        if (options && typeof options.onChange === 'function') {
          element.on('change', options.onChange);
        }
        return element;
      },
      getElement: function getElement(type) { return byType[type] || null; },
      on: function on() {},
      off: function off() {},
    };

    var unsupported = function unsupported() {
      return Promise.resolve({ error: { message: 'Stripe is stubbed in the E2E harness.' } });
    };

    return {
      elements: function () { return elements; },
      createPaymentMethod: successMode
        ? function createPaymentMethod() {
          return Promise.resolve({ paymentMethod: { id: 'pm_e2e_harness', type: 'card' } });
        }
        : unsupported,
      confirmCardPayment: successMode ? confirmOnServer : unsupported,
      confirmPayment: unsupported,
      handleCardAction: unsupported,
      createToken: unsupported,
    };
  };

  if (successMode) watchCreateIntent();

  // @stripe/stripe-js warns when the loaded Stripe.js does not declare the
  // version it expects; name it so the harness console stays quiet.
  window.Stripe.version = 'dahlia';
})();
