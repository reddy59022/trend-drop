/**
 * Regression guard for the iPhone dark-mode page sweep (cart, messages,
 * offers, profile, search, checkout). Each assertion pins the declaration that
 * made an on-screen control readable: without it the element was invisible or
 * indistinguishable from its surface at 390px in dark mode.
 */
const fs = require('fs');
const path = require('path');

const css = fs.readFileSync(path.join(__dirname, 'design-haul.css'), 'utf8');

describe('iPhone dark sweep — page surfaces and controls', () => {
  test('listing-card like and quick-add chips use dark ink, not a theme text token', () => {
    // White discs in both themes: a light text token measured 1.78:1 (heart)
    // and 2.41:1 (bag) on the disc.
    expect(css).toMatch(/\.like-btn,\s*\.quick-cart-btn\s*\{[^}]*color:\s*#2C2A44/i);
  });

  test('search filter radios and checkboxes are drawn from theme tokens', () => {
    expect(css).toMatch(
      /\.filter-option input\[type=['"]radio['"]\],\s*\.filter-option input\[type=['"]checkbox['"]\]\s*\{[^}]*appearance:\s*none[^}]*border:\s*2px solid var\(--td-text-tertiary\)/
    );
    expect(css).toMatch(
      /\.filter-option input\[type=['"]radio['"]\]:checked::after\s*\{[^}]*background:\s*var\(--td-primary\)/
    );
    expect(css).toMatch(
      /\.filter-option input\[type=['"]checkbox['"]\]:checked\s*\{[^}]*background:\s*var\(--td-primary\)/
    );
  });

  test('cart quantity buttons have a visible surface and a legible glyph', () => {
    expect(css).toMatch(/\.cart-qty-btn\s*\{[^}]*background:\s*var\(--td-surface-secondary\)/);
    expect(css).toMatch(/\.cart-qty-btn\s*\{[^}]*border:\s*1px solid var\(--td-border\)/);
    expect(css).toMatch(/\.cart-qty-btn svg\s*\{[^}]*width:\s*16px/);
  });

  test('footer columns never exceed the viewport on small phones', () => {
    expect(css).toMatch(/\.footer-grid\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s*!important/);
    expect(css).toMatch(/\.footer-grid \.footer-section\s*\{[^}]*min-width:\s*0/);
  });
});
