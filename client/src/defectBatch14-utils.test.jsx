/**
 * Defect batch 14 — shared client logic.
 *
 * Written first and seen failing: `utils/validation` did not exist, and
 * Pagination hid itself for a fractional page count.
 */
import '@testing-library/jest-dom';
import React from 'react';
import { render, screen } from '@testing-library/react';

import { isValidEmail } from './utils/validation';
import Pagination from './components/Pagination';

describe('B14U1 isValidEmail', () => {
  test('accepts an ordinary address, with surrounding whitespace', () => {
    expect(isValidEmail('buyer@example.com')).toBe(true);
    expect(isValidEmail('  buyer@example.com  ')).toBe(true);
  });

  test('rejects an address without a domain suffix', () => {
    // The server answers a generic "registration failed"; the form can say
    // exactly what is wrong before spending a round trip.
    expect(isValidEmail('buyer@example')).toBe(false);
    expect(isValidEmail('buyer@')).toBe(false);
  });

  test('rejects non-strings and whitespace-only input', () => {
    expect(isValidEmail('   ')).toBe(false);
    expect(isValidEmail(null)).toBe(false);
    expect(isValidEmail(42)).toBe(false);
  });
});

describe('B14U2 pagination survives a fractional page count', () => {
  test('a page count that is not an integer still renders its pages', () => {
    // `Number.isInteger(totalPages)` was required, so an endpoint that reported
    // 2.4 pages (total/limit without a ceiling) hid the control entirely and
    // pages 2 and 3 became unreachable.
    render(<Pagination currentPage={1} totalPages={2.4} onPageChange={jest.fn()} />);

    expect(screen.getByRole('button', { name: 'Page 3' })).toBeInTheDocument();
  });

  test('a missing page count still renders nothing', () => {
    const { container } = render(<Pagination currentPage={1} totalPages={undefined} onPageChange={jest.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });
});
