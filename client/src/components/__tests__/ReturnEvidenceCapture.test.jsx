import '@testing-library/jest-dom';
import React, { useState } from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';

import ReturnEvidenceCapture, { RETURN_EVIDENCE_SHOTS, stampEvidence } from '../ReturnEvidenceCapture';

const TICKET = { ticketId: 'ticket-1', nonce: 'nonce0123456789abcdef', expiresAt: new Date(Date.now() + 60_000).toISOString() };

let drawCalls;
let textCalls;
let stopTrack;

const stubCanvas = () => {
  drawCalls = 0;
  textCalls = [];
  HTMLCanvasElement.prototype.getContext = jest.fn(() => ({
    drawImage: () => { drawCalls += 1; },
    fillRect: () => {},
    fillText: (text) => { textCalls.push(text); },
    set fillStyle(_v) {},
    set font(_v) {},
    set textBaseline(_v) {},
  }));
  HTMLCanvasElement.prototype.toBlob = function toBlob(cb) {
    cb(new Blob(['evidence-bytes'], { type: 'image/jpeg' }));
  };
};

const Harness = ({ ticket = TICKET, countdownSeconds }) => {
  const [photos, setPhotos] = useState([]);
  return (
    <div>
      <ReturnEvidenceCapture ticket={ticket} photos={photos} onChange={setPhotos} countdownSeconds={countdownSeconds} />
      <div data-testid="photo-count">{photos.length}</div>
      <div data-testid="photo-source">{photos.map((p) => p.source).join(',')}</div>
    </div>
  );
};

beforeEach(() => {
  stubCanvas();
  stopTrack = jest.fn();
  URL.createObjectURL = jest.fn(() => 'blob:preview');
  global.navigator.mediaDevices = {
    getUserMedia: jest.fn().mockResolvedValue({ getTracks: () => [{ stop: stopTrack }] }),
  };
  Object.defineProperty(HTMLVideoElement.prototype, 'videoWidth', { configurable: true, get: () => 640 });
  Object.defineProperty(HTMLVideoElement.prototype, 'videoHeight', { configurable: true, get: () => 480 });
  HTMLVideoElement.prototype.play = jest.fn().mockResolvedValue(undefined);
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

test('the capture panel offers no way to attach a saved image', () => {
  render(<Harness />);
  const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
  expect(inputs).toHaveLength(1);
  expect(inputs[0].getAttribute('capture')).toBe('environment');
  expect(inputs[0].hasAttribute('multiple')).toBe(false);
});

test('the camera cannot be opened before the capture session exists', () => {
  render(<Harness ticket={null} />);
  expect(screen.getByRole('button', { name: /Open camera/i })).toBeDisabled();
});

test('every guided photo is auto-captured on a countdown and stamped with the session', async () => {
  render(<Harness countdownSeconds={0.05} />);

  fireEvent.click(screen.getByRole('button', { name: /Open camera/i }));
  expect(await screen.findByTestId('return-evidence-video')).toBeInTheDocument();

  await waitFor(
    () => expect(screen.getByTestId('photo-count')).toHaveTextContent(String(RETURN_EVIDENCE_SHOTS.length)),
    { timeout: 4000 },
  );
  expect(screen.getByTestId('photo-source').textContent).toBe('camera,camera,camera');
  // The frame is drawn and stamped, and the stamp carries the session nonce.
  expect(drawCalls).toBeGreaterThanOrEqual(RETURN_EVIDENCE_SHOTS.length);
  expect(textCalls.some((t) => t.includes('TrendDrop live capture'))).toBe(true);
  expect(textCalls.some((t) => t.includes('nonce0123456789'))).toBe(true);
  // The camera is released once the set is complete.
  expect(stopTrack).toHaveBeenCalled();
});

test('a denied camera explains itself and keeps the phone-camera path available', async () => {
  global.navigator.mediaDevices.getUserMedia = jest.fn().mockRejectedValue(
    Object.assign(new Error('denied'), { name: 'NotAllowedError' }),
  );
  render(<Harness />);
  fireEvent.click(screen.getByRole('button', { name: /Open camera/i }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/permission is blocked/i);
  expect(screen.getByTestId('return-evidence-fallback')).toBeInTheDocument();
});

test('stamped photos are JPEG blobs with the capture time burned in', async () => {
  const source = { width: 2000, height: 1500 };
  const blob = await stampEvidence(source, {
    nonce: 'abc123', capturedAt: '2026-12-03T10:00:00.000Z', caption: 'The whole item', width: 2000, height: 1500,
  });
  expect(blob.type).toBe('image/jpeg');
  expect(textCalls[0]).toContain('TrendDrop live capture');
  expect(textCalls[0]).toContain('The whole item');
  expect(textCalls[1]).toContain('abc123');
});
