/**
 * Defect batch 10 — remaining client gaps.
 *
 * Every test below fails against the code as it stood before its fix.
 */
import { parseVideoUrl, isValidVideoUrl } from './utils/videoEmbed';
import { deepLinkPath } from './services/deepLinks';

describe('B10.4 unrecognised or non-http(s) video URLs are rejected', () => {
  test('an ordinary web page is not a video', () => {
    // Defect: parseVideoUrl fell back to { platform: 'unknown', embedUrl: <raw> },
    // so callers that trusted a non-null result embedded an arbitrary page.
    expect(parseVideoUrl('https://example.com/some/page')).toBeNull();
    expect(isValidVideoUrl('https://example.com/some/page')).toBe(false);
  });

  test('script and non-http schemes never become embed URLs', () => {
    expect(parseVideoUrl('javascript:alert(1)')).toBeNull();
    expect(parseVideoUrl('ftp://example.com/clip.mp4')).toBeNull();
    expect(parseVideoUrl('data:video/mp4;base64,AAAA')).toBeNull();
  });

  test('supported platforms still parse', () => {
    expect(parseVideoUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ').platform).toBe('youtube');
    expect(parseVideoUrl('https://www.instagram.com/reel/CxYzAbC1234/').platform).toBe('instagram');
    expect(parseVideoUrl('https://example.com/clip.mp4').platform).toBe('direct');
  });
});

describe('B10.5 deep-link host trust is configurable', () => {
  const original = process.env.REACT_APP_DEEP_LINK_HOSTS;

  afterEach(() => {
    if (original === undefined) delete process.env.REACT_APP_DEEP_LINK_HOSTS;
    else process.env.REACT_APP_DEEP_LINK_HOSTS = original;
  });

  test('a host configured for this deployment opens in-app', () => {
    // Defect: the trusted set (and the *.trend-drop.app suffix) was hard-coded,
    // so a custom domain could not deep link the app at all without a code edit.
    process.env.REACT_APP_DEEP_LINK_HOSTS = 'videos.example.test';
    expect(deepLinkPath('https://videos.example.test/listing/abc?tab=offers'))
      .toBe('/listing/abc?tab=offers');
  });

  test('wildcard entries trust their subdomains only', () => {
    process.env.REACT_APP_DEEP_LINK_HOSTS = '*.partners.example.test';
    expect(deepLinkPath('https://shop.partners.example.test/listing/abc')).toBe('/listing/abc');
    expect(deepLinkPath('https://evil.example.test/listing/abc')).toBeNull();
  });

  test('the built-in app hosts keep working with no configuration', () => {
    delete process.env.REACT_APP_DEEP_LINK_HOSTS;
    expect(deepLinkPath('https://trend-drop.app/listing/abc')).toBe('/listing/abc');
    expect(deepLinkPath('trenddrop://listing/abc')).toBe('/listing/abc');
  });
});
