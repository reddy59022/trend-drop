/**
 * Stub Stripe.js for the in-memory E2E harness.
 *
 * The harness runs with placeholder keys on purpose, so real Stripe.js refuses
 * to initialise Elements and the checkout card form never mounts. That left the
 * checkout error state unauditable in CI. This file is served by server.js when
 * E2E_STRIPE_STUB=1 and defines a minimal `window.Stripe` before the app bundle
 * runs, so `loadStripe()` resolves locally and the CardElement mounts.
 *
 * It is inert unless the page asks for it with `?e2eStripe=1`, so every other
 * in-memory spec keeps the placeholder-key behaviour it was written against.
 * It processes no payments: any charge attempt returns an error.
 */
(function stripeStub() {
  var params = new URLSearchParams(window.location.search);
  if (params.get('e2eStripe') !== '1') return;
  if (window.Stripe) return;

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
      createPaymentMethod: unsupported,
      confirmCardPayment: unsupported,
      confirmPayment: unsupported,
      createToken: unsupported,
    };
  };

  // @stripe/stripe-js warns when the loaded Stripe.js does not declare the
  // version it expects; name it so the harness console stays quiet.
  window.Stripe.version = 'dahlia';
})();
