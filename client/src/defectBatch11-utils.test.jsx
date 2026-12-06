/**
 * Defect batch 11 — client utilities, services, contexts and hooks.
 *
 * Every test below failed against the code as it stood before the fix it
 * documents.
 */

jest.mock('./services/api', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), delete: jest.fn(), put: jest.fn() },
}));

jest.mock('./context/AuthContext', () => ({
  __esModule: true,
  useAuth: () => ({ user: null }),
}));

import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

import api from './services/api';
import {
  getConditionTone,
  getDiscount,
  convertBetweenCurrencies,
  getCountryByCode,
} from './utils/helpers';
import { contactMailto } from './utils/contact';
import { applyDetectedGeo } from './services/geoDetect';
import { setRegionCountry, getStoredSupported } from './services/marketAccess';
import { deepLinkPath } from './services/deepLinks';
import { getFeatureFlags, clearFeatureCache } from './services/features';
import { CartProvider, useCart } from './context/CartContext';
import { ThemeProvider, useTheme } from './context/ThemeContext';
import { copyText } from './services/native';

// The api module is mocked above for the service/context tests; the two
// interceptor tests exercise the REAL instance so they can inspect the
// headers it produces.
const realApi = jest.requireActual('./services/api').default;
const originalAdapter = realApi.defaults.adapter;
let sentRequests = [];

beforeEach(() => {
  localStorage.clear();
  jest.clearAllMocks();
  clearFeatureCache();
  sentRequests = [];
  realApi.defaults.adapter = async (config) => {
    sentRequests.push(config);
    return { data: {}, status: 200, statusText: 'OK', headers: {}, config };
  };
});

afterAll(() => {
  realApi.defaults.adapter = originalAdapter;
});

describe('D11.1 a condition name cannot reach an inherited object member', () => {
  test('a condition named "constructor" is neutral, not a function', () => {
    // Defect: the tone map was a plain object literal, so tones['constructor']
    // returned Object's constructor and the condition chip rendered
    // "td-tone-function ..." instead of a colour.
    expect(getConditionTone('constructor')).toBe('neutral');
    expect(getConditionTone('toString')).toBe('neutral');
    expect(getConditionTone('Good')).toBe('info');
  });
});

describe('D11.2 discount percentage is never NaN', () => {
  test('an unparseable price yields no discount', () => {
    // Defect: (originalPrice - price) was NaN for "abc", and Math.round(NaN)
    // rendered "NaN% off" on the listing card.
    expect(getDiscount('abc', 100)).toBe(0);
    expect(getDiscount(20, 'abc')).toBe(0);
  });

  test('numeric strings still compute the real percentage', () => {
    expect(getDiscount('50', '100')).toBe(50);
  });
});

describe('D11.3 currency codes are normalised before comparison', () => {
  test('lowercase codes convert instead of silently returning the input', () => {
    // Defect: currencies['usd'] was undefined, so the "unknown currency"
    // early return passed the amount through unconverted.
    expect(convertBetweenCurrencies(100, 'usd', 'eur')).toBe(92);
    expect(convertBetweenCurrencies(92, 'EUR', 'gbp')).toBe(79);
  });
});

describe('D11.4 contact mailto only encodes a real subject', () => {
  test('null is not turned into the literal subject "null"', () => {
    // Defect: String(null) is 'null', so contactMailto(null) produced
    // "?subject=null" and the mail client opened with that subject.
    expect(contactMailto(null)).toBe('mailto:connect.trenddrop@gmail.com');
    expect(contactMailto('   ')).toBe('mailto:connect.trenddrop@gmail.com');
  });
});

describe('D11.5 country lookup ignores case and padding', () => {
  test('a lowercase code resolves to its country, not the US default', () => {
    // Defect: countries.find(c => c.code === code) is case-sensitive, so
    // getCountryByCode('gb') fell through to countries[0] (United States).
    expect(getCountryByCode(' gb ').code).toBe('GB');
    expect(getCountryByCode('ca').name).toBe('Canada');
  });

  test('an unknown code still falls back to the first country', () => {
    expect(getCountryByCode('zz')).toBe(getCountryByCode('US'));
  });
});

describe('D11.6 applying detection results survives an empty current state', () => {
  test('a null current state uses the detected values instead of throwing', () => {
    // Defect: the catch block repeated current.country, so a null `current`
    // threw a TypeError from inside the error handler.
    expect(
      applyDetectedGeo(null, { country: 'GB', currency: 'GBP' }, {
        detectCountry: true,
        detectCurrency: true,
      }),
    ).toEqual({ country: 'GB', currency: 'GBP' });
  });

  test('a detection failure keeps a safe default', () => {
    expect(applyDetectedGeo(null, null, null)).toEqual({ country: null, currency: 'USD' });
  });
});

describe('D11.7 changing region invalidates the cached support verdict', () => {
  test('a stale "supported" answer for the old country is cleared', () => {
    // Defect: the previous country's verdict stayed in localStorage, so the
    // block screen used the old country's answer for the new one.
    localStorage.setItem('td_region_supported', 'true');
    setRegionCountry('GB');
    expect(getStoredSupported()).toBe(false);
    expect(localStorage.getItem('td_region_country')).toBe('GB');
  });
});

describe('D11.8 deep links cannot escape their route with dot segments', () => {
  test('a listing link cannot navigate to /admin', () => {
    // Defect: URL normalisation collapsed "/listing/../../admin" to "/admin",
    // so a deep link could address any app route, not the one it named.
    expect(deepLinkPath('trenddrop://listing/../../admin')).toBeNull();
    expect(deepLinkPath('https://trend-drop.app/listing/%2e%2e/%2e%2e/admin')).toBeNull();
  });

  test('normal listing links still resolve', () => {
    expect(deepLinkPath('trenddrop://listing/abc123')).toBe('/listing/abc123');
  });
});

describe('D11.9 the URL guard only rejects placeholder path segments', () => {
  test('a search for the text "undefined" is a legitimate query', () => {
    // Defect: the regex matched "undefined"/"null"/"NaN" anywhere in the URL,
    // so searching for those words rejected the request client-side.
    return expect(realApi.get('/search?q=undefined')).resolves.toBeDefined().then(() =>
      expect(realApi.get('/listings?search=null&page=NaN')).resolves.toBeDefined(),
    );
  });

  test('a placeholder path segment is still rejected before the network', async () => {
    await expect(realApi.get('/users/undefined')).rejects.toThrow(/Invalid request URL/);
    await expect(realApi.get('/listings/null')).rejects.toThrow(/Invalid request URL/);
  });
});

describe('D11.10 a whitespace token is not sent as a session', () => {
  test('no Authorization header and no session flag for a blank token', async () => {
    // Defect: the raw stored value was interpolated into "Bearer …", so a
    // corrupted token turned every request into an unauthorized one and the
    // 401 handler cleared the session.
    localStorage.setItem('token', '   ');
    await realApi.get('/cart');
    const request = sentRequests[sentRequests.length - 1];
    expect(request.headers.Authorization).toBeUndefined();
    expect(request.__tdHadToken).toBe(false);
  });

  test('a real token is still trimmed and attached', async () => {
    localStorage.setItem('token', '  abc.def  ');
    await realApi.get('/cart');
    const request = sentRequests[sentRequests.length - 1];
    expect(request.headers.Authorization).toBe('Bearer abc.def');
    expect(request.__tdHadToken).toBe(true);
  });
});

describe('D11.11 concurrent feature-flag reads share one request', () => {
  test('two callers during boot produce a single API call', async () => {
    // Defect: no in-flight dedupe, so Sell, EditListing and CrossBorder each
    // issued their own /config/features request on mount.
    let resolveRequest;
    api.get.mockImplementation(() => new Promise((resolve) => { resolveRequest = resolve; }));
    const first = getFeatureFlags();
    const second = getFeatureFlags();
    expect(api.get).toHaveBeenCalledTimes(1);
    resolveRequest({ data: { internationalShippingEnabled: true } });
    await expect(first).resolves.toEqual({ internationalShippingEnabled: true });
    await expect(second).resolves.toEqual({ internationalShippingEnabled: true });
  });
});

describe('D11.12 cart quantities from storage stay numbers', () => {
  test('a legacy string quantity does not turn the badge into "03"', () => {
    // Defect: reduce started at 0 and added the string, so itemCount became
    // "03" (and the nav badge rendered that text).
    localStorage.setItem('cart', JSON.stringify([
      { listingId: 'listing1', title: 'Item', price: 10, quantity: '3', currency: 'USD', available: 10 },
    ]));

    const Probe = () => {
      const { itemCount, totalAmount } = useCart();
      return (
        <>
          <output data-testid="count">{typeof itemCount}:{String(itemCount)}</output>
          <output data-testid="total">{String(totalAmount)}</output>
        </>
      );
    };

    render(<CartProvider><Probe /></CartProvider>);
    expect(screen.getByTestId('count')).toHaveTextContent('number:3');
    expect(screen.getByTestId('total')).toHaveTextContent('30');
  });

  test('adding one unit to a legacy string quantity is an increment, not a cap jump', () => {
    // Defect: i.quantity + qtyToAdd concatenated ("2" + 1 = "21"), and the
    // stock cap then clamped the line to the full available quantity.
    localStorage.setItem('cart', JSON.stringify([
      { listingId: 'listing1', title: 'Item', price: 10, quantity: '2', currency: 'USD', available: 10 },
    ]));

    const Probe = () => {
      const { cart, addToCart } = useCart();
      return (
        <>
          <button onClick={() => addToCart({ listingId: 'listing1', price: 10, quantity: 1, available: 10 })}>
            add one
          </button>
          <output data-testid="quantity">{String(cart[0]?.quantity)}</output>
        </>
      );
    };

    render(<CartProvider><Probe /></CartProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'add one' }));
    expect(screen.getByTestId('quantity')).toHaveTextContent('3');
  });
});

describe('D11.13 the currency selector only accepts supported codes', () => {
  test('an invalid code is ignored and a lowercase code is normalised', async () => {
    // Defect: changeCurrency stored whatever it was given, so the selector and
    // localStorage held "zzz" while formatPrice silently displayed USD.
    const Probe = () => {
      const { currency, changeCurrency } = useTheme();
      return (
        <>
          <span data-testid="currency">{currency}</span>
          <button onClick={() => changeCurrency('gbp')}>gbp</button>
          <button onClick={() => changeCurrency('ZZZ')}>invalid</button>
        </>
      );
    };

    render(<ThemeProvider><Probe /></ThemeProvider>);
    await waitFor(() => expect(screen.getByTestId('currency')).toHaveTextContent('USD'));
    fireEvent.click(screen.getByRole('button', { name: 'gbp' }));
    await waitFor(() => expect(screen.getByTestId('currency')).toHaveTextContent('GBP'));
    fireEvent.click(screen.getByRole('button', { name: 'invalid' }));
    expect(screen.getByTestId('currency')).toHaveTextContent('GBP');
  });
});

describe('D11.14 copying an absent value does not copy the word "undefined"', () => {
  test('copyText(undefined) fails instead of writing "undefined"', async () => {
    // Defect: navigator.clipboard.writeText(undefined) writes the string
    // "undefined"; the share fallback could then report success.
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    await expect(copyText(undefined)).resolves.toBe(false);
    expect(writeText).not.toHaveBeenCalled();
  });
});
