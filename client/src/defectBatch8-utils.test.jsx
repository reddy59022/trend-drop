/**
 * Defect batch 8 — client utilities and services.
 *
 * Every test below failed against the code as it stood before the fix it
 * documents.
 */

jest.mock('./services/api', () => ({
  __esModule: true,
  default: { get: jest.fn() },
}));

import api from './services/api';

import { parseVideoUrl, getVideoPlatformLabel, getVideoPlatformColor } from './utils/videoEmbed';
import { roundMoney, calculateSellerNet, calculateBuyerTotal } from './services/revenueRules';
import {
  checkRegionStatus,
  setRegionCountry,
  getRegionCountry,
} from './services/marketAccess';
import { deepLinkPath } from './services/deepLinks';
import { contactMailto } from './utils/contact';
import { countryUsesPostalCode } from './utils/address';

beforeEach(() => {
  localStorage.clear();
  jest.clearAllMocks();
});

describe('D8U.1 video platform label/colour maps must not answer prototype keys', () => {
  test('a platform named "constructor" is labelled Video, not a function', () => {
    // Defect: the maps were plain object literals, so `labels[platform]`
    // returned Object/Function for inherited keys and React rendered a
    // function as a label and as a CSS colour.
    expect(getVideoPlatformLabel({ platform: 'constructor' })).toBe('Video');
    expect(getVideoPlatformColor({ platform: 'toString' })).toBe('#999');
    expect(getVideoPlatformColor({ platform: 'hasOwnProperty' })).toBe('#999');
  });
});

describe('D8U.2 a provider name only counts as the host', () => {
  test('a youtube link hidden in another site query is not a YouTube video', () => {
    // Defect: the regexes matched `youtube.com/...` anywhere in the string, so
    // an attacker-controlled link was rendered as an embedded YouTube player.
    // Since batch 10 the parser rejects unpublishable input outright rather
    // than returning an 'unknown' fallback object; both mean "not a video".
    expect(
      parseVideoUrl('https://evil.example/?next=//youtube.com/watch?v=dQw4w9WgXcQ'),
    ).toBeNull();
  });

  test('a path segment that spells instagram.com is not an Instagram reel', () => {
    expect(
      parseVideoUrl('https://evil.example/instagram.com/reel/CxYzAbC1234/'),
    ).toBeNull();
  });
});

describe('D8U.3 real Vimeo embed URLs are recognised', () => {
  test('player.vimeo.com/video/<id> is a vimeo video', () => {
    // Defect: only `vimeo.com/<digits>` was matched, so the player URL sellers
    // copy from Vimeo (and channel URLs) fell through to "unknown".
    expect(parseVideoUrl('https://player.vimeo.com/video/123456789').platform).toBe('vimeo');
  });

  test('vimeo.com/channels/<channel>/<id> is a vimeo video', () => {
    expect(parseVideoUrl('https://vimeo.com/channels/staffpicks/123456789').platform).toBe('vimeo');
  });
});

describe('D8U.4 money helpers never return NaN', () => {
  test('roundMoney of unparseable input is 0, not NaN', () => {
    // Defect: Number('abc') is NaN and Math.round(NaN) is NaN, so one bad
    // field poisoned every total rendered from it.
    expect(roundMoney('abc')).toBe(0);
    expect(roundMoney(undefined)).toBe(0);
    expect(roundMoney(Infinity)).toBe(0);
  });

  test('seller net and buyer total treat missing values as zero', () => {
    expect(calculateSellerNet(undefined, 5)).toBe(0);
    expect(calculateBuyerTotal(undefined, 5, 2)).toBe(7);
  });
});

describe('D8U.5 a malformed country in the region response cannot crash boot', () => {
  test('a numeric country is ignored instead of throwing on toUpperCase', async () => {
    // Defect: `data.country.toUpperCase()` threw a TypeError inside the region
    // check that runs on every boot.
    api.get.mockResolvedValueOnce({ data: { country: 123, supported: true } });
    const result = await checkRegionStatus(null);
    // A TypeError used to be swallowed by the fail-open catch, so boot reported
    // a network error even though the server had answered.
    expect(result.error).toBeUndefined();
    expect(result.supported).toBe(true);
    expect(localStorage.getItem('td_region_country')).toBeNull();
  });
});

describe('D8U.6 only a real two-letter country code is persisted', () => {
  test('junk is not stored as the current region', () => {
    // Defect: any truthy string was stored, so a stale/garbage value was sent
    // back as ?country=USA and the server reported the market unsupported.
    setRegionCountry('USA');
    expect(localStorage.getItem('td_region_country')).toBeNull();
    setRegionCountry('zz-top');
    expect(localStorage.getItem('td_region_country')).toBeNull();
  });

  test('the stored country is normalised and returned to callers', () => {
    setRegionCountry(' gb ');
    expect(getRegionCountry(null)).toBe('GB');
  });
});

describe('D8U.7 custom-scheme deep links keep their fragment', () => {
  test('trenddrop://listing/<id>#reviews keeps the anchor', () => {
    // Defect: the custom-scheme branch rebuilt the URL from pathname+search and
    // dropped the hash, so an anchor link opened at the top of the page.
    expect(deepLinkPath('trenddrop://listing/abc123#reviews')).toBe('/listing/abc123#reviews');
  });
});

describe('D8U.8 only a trusted host may produce an in-app route', () => {
  test('a listing link on an unrelated domain is not routed in-app', () => {
    // Defect: any host was accepted, so an attacker page could deep link the
    // app to /listing/<id> (and any other app route) without an app link.
    expect(deepLinkPath('https://evil.example/listing/abc123')).toBeNull();
  });

  test('the configured app hosts still route in-app', () => {
    expect(deepLinkPath('https://trend-drop.app/listing/abc123')).toBe('/listing/abc123');
    expect(deepLinkPath('https://trend-drop.onrender.com/orders/ord_1')).toBe('/orders/ord_1');
  });
});

describe('D8U.9 mailto subjects cannot inject headers', () => {
  test('CR/LF in the subject is flattened', () => {
    // Defect: a subject containing CRLF produced %0D%0A, which some mail
    // clients treat as a new header line.
    expect(contactMailto('Hello\r\nBcc: attacker@example.com')).not.toMatch(/%0D|%0A/i);
  });
});

describe('D8U.10 postal-code rules ignore surrounding whitespace', () => {
  test('Hong Kong with spaces still needs no postal code', () => {
    // Defect: `String(code).toUpperCase()` did not trim, so ' hk ' was treated
    // as a postal-code country and the form demanded a ZIP.
    expect(countryUsesPostalCode(' hk ')).toBe(false);
    expect(countryUsesPostalCode('us')).toBe(true);
  });
});
