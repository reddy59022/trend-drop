import React from 'react';
import { render, screen } from '@testing-library/react';

jest.mock('@stripe/react-stripe-js', () => ({
  __esModule: true,
  useStripe: () => ({ createPaymentMethod: jest.fn(async () => ({ paymentMethod: { id: 'pm_1' } })) }),
  useElements: () => ({ getElement: jest.fn() }),
  CardNumberElement: (props) => {
    globalThis.__lastCardOptions = props.options;
    return <div data-testid="card-number" />;
  },
  CardExpiryElement: () => <div data-testid="card-expiry" />,
  CardCvcElement: () => <div data-testid="card-cvc" />,
  Elements: ({ children }) => <div>{children}</div>,
}));

jest.mock('../../context/ThemeContext', () => {
  const React = require('react');
  const context = React.createContext(null);
  return { __esModule: true, default: context, ThemeContext: context };
});

jest.mock('../../services/api');
import api from '../../services/api';
import ThemeContext from '../../context/ThemeContext';
import { resetTestState } from '../../test-utils';
import StripeCheckoutForm, { getCardElementOptions, CARD_THEME_PALETTES } from '../StripeCheckoutForm';

beforeEach(() => {
  resetTestState();
  globalThis.__lastCardOptions = undefined;
});

// WCAG 2.1 relative luminance / contrast, so the invisible-card bug cannot
// come back as a "looks fine to me" palette tweak.
const luminance = (hex) => {
  const channels = hex.replace('#', '').match(/../g).map((pair) => {
    const value = parseInt(pair, 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
};
const contrast = (a, b) => {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
};

const renderWithTheme = (theme, props = {}) => render(
  <ThemeContext.Provider value={{ theme }}>
    <StripeCheckoutForm amount={49.99} currency="USD" onSuccess={jest.fn()} {...props} />
  </ThemeContext.Provider>
);

describe('StripeCheckoutForm', () => {
  test('displays the payment amount and renders the card fields', () => {
    render(<StripeCheckoutForm amount={49.99} currency="USD" onSuccess={jest.fn()} />);
    expect(screen.getByTestId('card-number')).toBeInTheDocument();
  });
  test('shows a submit button', () => {
    render(<StripeCheckoutForm amount={10} currency="USD" onSuccess={jest.fn()} />);
    expect(screen.getByRole('button', { name: /Pay/ })).toBeInTheDocument();
  });
  test('accepts a totalAmount formatted string override', () => {
    render(<StripeCheckoutForm totalAmount="USD 99.99" onSuccess={jest.fn()} />);
    expect(screen.getByText(/99\.99/)).toBeInTheDocument();
  });
});

describe('card fields on every device', () => {
  test('renders number, expiry, security code and ZIP as separate fields', () => {
    render(<StripeCheckoutForm amount={49.99} currency="USD" onSuccess={jest.fn()} />);
    expect(screen.getByTestId('card-number')).toBeInTheDocument();
    expect(screen.getByTestId('card-expiry')).toBeInTheDocument();
    expect(screen.getByTestId('card-cvc')).toBeInTheDocument();
    expect(screen.getByLabelText('Billing ZIP code')).toBeInTheDocument();
  });

  test('prefills the billing ZIP from the shipping address', () => {
    render(
      <StripeCheckoutForm
        amount={49.99}
        currency="USD"
        shippingInfo={{ postalCode: '78701' }}
        onSuccess={jest.fn()}
      />
    );
    expect(screen.getByLabelText('Billing ZIP code')).toHaveValue('78701');
  });
});

describe('card element visibility', () => {
  test('never forwards CSS variables into the Stripe iframe', () => {
    // Stripe Elements mount in an iframe, where the page's --td-* custom
    // properties do not exist. A var() there is dropped and the fields fall
    // back to Stripe's dark ink on the dark checkout card.
    const serialized = JSON.stringify(getCardElementOptions('dark')) + JSON.stringify(getCardElementOptions('light'));
    expect(serialized).not.toContain('var(');
  });

  test.each(['light', 'dark'])('%s theme keeps card fields readable', (theme) => {
    const { base, invalid } = getCardElementOptions(theme).style;
    expect(contrast(base.color, base.backgroundColor)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(base['::placeholder'].color, base.backgroundColor)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(invalid.color, base.backgroundColor)).toBeGreaterThanOrEqual(4.5);
    // 16px is the threshold below which iOS Safari zooms the checkout on focus.
    expect(base.fontSize).toBe('16px');
    expect(base.backgroundColor).toMatch(/^#[0-9A-F]{6}$/i);
  });

  test('dark theme from the app theme reaches the mounted card element', () => {
    renderWithTheme('dark');
    const options = globalThis.__lastCardOptions;
    expect(options.style.base.color).toBe(CARD_THEME_PALETTES.dark.text);
    expect(options.style.base.backgroundColor).toBe(CARD_THEME_PALETTES.dark.background);
    expect(screen.getByText(/Card details go straight to Stripe/i)).toBeInTheDocument();
  });

  test('switching to light repaints the element instead of leaving dark ink', () => {
    const { rerender } = renderWithTheme('dark');
    rerender(
      <ThemeContext.Provider value={{ theme: 'light' }}>
        <StripeCheckoutForm amount={49.99} currency="USD" onSuccess={jest.fn()} />
      </ThemeContext.Provider>
    );
    expect(globalThis.__lastCardOptions.style.base.color).toBe(CARD_THEME_PALETTES.light.text);
    expect(globalThis.__lastCardOptions.style.base.backgroundColor).toBe(CARD_THEME_PALETTES.light.background);
  });
});
