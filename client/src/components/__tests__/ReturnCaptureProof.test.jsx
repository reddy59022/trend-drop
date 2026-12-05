import '@testing-library/jest-dom';
import React from 'react';
import { render, screen } from '@testing-library/react';
import ReturnCaptureProof, { captureProofItems, isLiveCapture } from '../ReturnCaptureProof';
import { formatDateTime } from '../../utils/helpers';

const capturedAt = '2026-12-01T09:15:00.000Z';
const later = '2026-12-01T09:16:48.000Z';

const evidence = [
  { url: 'https://cdn.test/one.jpg', sha256: 'a'.repeat(64), capturedAt, receivedAt: capturedAt, source: 'camera' },
  { url: 'https://cdn.test/two.jpg', sha256: 'b'.repeat(64), capturedAt: later, receivedAt: later, source: 'camera-fallback' },
];

describe('ReturnCaptureProof', () => {
  test('shows when each photo was captured and that it was live', () => {
    render(<ReturnCaptureProof evidence={evidence} images={evidence.map((e) => e.url)} />);

    expect(screen.getByText(/Live capture proof/i)).toBeInTheDocument();
    expect(screen.getByText(/return session/i)).toBeInTheDocument();
    expect(screen.getAllByText('Live')).toHaveLength(2);
    expect(screen.getByText(`Captured ${formatDateTime(capturedAt)}`)).toBeInTheDocument();
    expect(screen.getByText(`Captured ${formatDateTime(later)}`)).toBeInTheDocument();
    expect(formatDateTime(capturedAt)).not.toBe(formatDateTime(later));
    expect(screen.queryByText(/Not verified/i)).not.toBeInTheDocument();
  });

  test('states the session window so the seller can judge the proof', () => {
    render(
      <ReturnCaptureProof
        evidence={evidence}
        integrity={{ photos: 2, liveWindowSeconds: 120, firstCapturedAt: capturedAt, lastCapturedAt: later }}
      />,
    );
    expect(screen.getByText(/All 2 photos fall inside one 2-minute window/i)).toBeInTheDocument();
  });

  test('flags photos without a capture record instead of calling them live', () => {
    render(<ReturnCaptureProof images={['https://cdn.test/old.jpg']} />);

    expect(screen.getByText(/Attached photos \(1\)/i)).toBeInTheDocument();
    expect(screen.getByText(/no capture record/i)).toBeInTheDocument();
    expect(screen.getAllByText('Not verified')).toHaveLength(1);
    expect(screen.queryByText('Live')).not.toBeInTheDocument();
  });

  test('renders nothing when a return has no photos at all', () => {
    const { container } = render(<ReturnCaptureProof evidence={[]} images={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  test('captureProofItems prefers verified evidence over the plain image urls', () => {
    const items = captureProofItems({ evidence, images: ['https://cdn.test/other.jpg'] });
    expect(items.map((i) => i.url)).toEqual(['https://cdn.test/one.jpg', 'https://cdn.test/two.jpg']);
    expect(items.every(isLiveCapture)).toBe(true);
  });

  test('a capture time without a live source is not proof', () => {
    expect(isLiveCapture({ capturedAt, source: 'upload' })).toBe(false);
    expect(isLiveCapture({ capturedAt: null, source: 'camera' })).toBe(false);
    expect(isLiveCapture({ capturedAt, source: 'camera' })).toBe(true);
  });
});
