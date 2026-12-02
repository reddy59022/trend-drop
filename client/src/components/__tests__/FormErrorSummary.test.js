import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';

import FormErrorSummary from '../FormErrorSummary';

const errors = [
  { id: 'title', message: 'Enter a title' },
  { id: 'price', message: 'Price must be a number' },
];

test('renders nothing when there are no errors', () => {
  const { container } = render(<FormErrorSummary errors={[]} />);
  expect(container).toBeEmptyDOMElement();
});

test('announces the summary and links every error to its field in order', () => {
  render(<FormErrorSummary errors={errors} />);

  const summary = screen.getByRole('alert');
  expect(summary).toHaveAccessibleName(/there is a problem/i);

  const links = screen.getAllByRole('link');
  expect(links.map((link) => link.textContent)).toEqual(['Enter a title', 'Price must be a number']);
  expect(links.map((link) => link.getAttribute('href'))).toEqual(['#title', '#price']);
});

test('focuses the described field instead of jumping the page by default', () => {
  render(
    <>
      <FormErrorSummary errors={errors} />
      <input id="title" aria-label="Title" />
      <input id="price" aria-label="Price" />
    </>,
  );

  fireEvent.click(screen.getByRole('link', { name: 'Price must be a number' }));
  expect(document.activeElement).toBe(screen.getByLabelText('Price'));
});

test('routes selection through onSelect when the field lives on another wizard step', () => {
  const onSelect = jest.fn();
  render(<FormErrorSummary errors={errors} onSelect={onSelect} />);

  fireEvent.click(screen.getByRole('link', { name: 'Enter a title' }));
  expect(onSelect).toHaveBeenCalledWith('title');
  expect(document.activeElement).not.toBe(screen.getByRole('link', { name: 'Enter a title' }));
});

test('accepts a custom summary id and title', () => {
  render(<FormErrorSummary id="sell-errors" title="Fix these before publishing" errors={errors} />);

  expect(document.getElementById('sell-errors')).toBeInTheDocument();
  expect(screen.getByRole('alert')).toHaveAccessibleName(/fix these before publishing/i);
});
