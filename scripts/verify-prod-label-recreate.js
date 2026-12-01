#!/usr/bin/env node
/**
 * Production check: a voided shipping label can be re-purchased.
 *
 * Regression guard for the 422 "The seller address is incomplete" that batch
 * checkout used to cause: it buys the first label from the seller's saved
 * address without storing it on the transaction, so the re-purchase path had no
 * parcel origin. `POST /api/shipping/label/:id` now resolves it from the seller
 * profile and persists it.
 *
 * DESTRUCTIVE AND GATED. It voids a live label on the given production
 * transaction (requesting a carrier refund), buys a replacement, verifies the
 * fix, then voids the replacement so no paid postage is left behind. Use only a
 * throwaway sandbox order you own — never a customer's order.
 *
 * SAFETY: before touching anything it reads GET /api/shipping/provider and
 * refuses to continue unless that deployment reports mode "sandbox" or "test"
 * (and, when reported, keyType "test"). A live-key deployment can therefore
 * never be talked into buying real postage by a mis-set PROD_BASE_URL.
 *
 * Usage:
 *   PROD_LABEL_CHECK=1 \
 *   PROD_SELLER_EMAIL=you@example.com \
 *   PROD_SELLER_PASSWORD='…' \
 *   PROD_TXN_ID=<paid transaction id> \
 *   node scripts/verify-prod-label-recreate.js
 *
 * PROD_LABEL_CHECK=1 is the explicit production opt-in (the same intent as the
 * shared ALLOW_PRODUCTION=1 / --allow-production used by production scripts).
 * Running against a non-production deployment still needs it, so the check can
 * never fire by accident from a bare shell.
 *
 * Optional:
 *   PROD_BASE_URL   defaults to https://trend-drop.onrender.com
 *
 * Exit codes: 0 = replacement label purchased, persisted and refunded;
 *             1 = check failed (the API's status/code is printed).
 */
const { hasProductionOptIn } = require('../server/config/dbSafety');

const BASE_URL = (process.env.PROD_BASE_URL || 'https://trend-drop.onrender.com').replace(/\/+$/, '');
const EMAIL = process.env.PROD_SELLER_EMAIL;
const PASSWORD = process.env.PROD_SELLER_PASSWORD;
const TXN_ID = process.env.PROD_TXN_ID;
const ENABLED = process.env.PROD_LABEL_CHECK === '1' || hasProductionOptIn(process.argv.slice(2));

const fail = (message, detail) => {
  console.error(`FAIL  ${message}${detail ? `\n      ${detail}` : ''}`);
  process.exit(1);
};

if (!ENABLED) {
  console.error(
    'Refusing to touch production without an explicit opt-in: set PROD_LABEL_CHECK=1 '
    + '(or pass --allow-production / ALLOW_PRODUCTION=1).',
  );
  process.exit(2);
}
if (!EMAIL || !PASSWORD || !TXN_ID) {
  fail('Set PROD_SELLER_EMAIL, PROD_SELLER_PASSWORD and PROD_TXN_ID.');
}
if (!/^https:\/\//.test(BASE_URL)) {
  fail(`PROD_BASE_URL must be https, got ${BASE_URL}`);
}

const call = async (method, path, token, body) => {
  const res = await fetch(BASE_URL + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data };
};

const describe = (r) => JSON.stringify({
  code: r.data?.code,
  message: r.data?.message,
  tracking: r.data?.trackingNumber,
}).slice(0, 300);

(async () => {
  console.log(`Target ${BASE_URL} · transaction ${TXN_ID}`);

  // HARD SAFETY GATE: this script buys a label. Refuse unless the deployment
  // itself reports a sandbox/test shipping provider, so a mis-set PROD_BASE_URL
  // (or a live-key deploy) can never spend real postage. Fail closed when the
  // mode cannot be confirmed.
  const provider = await call('GET', '/api/shipping/provider');
  if (provider.status !== 200 || !provider.data || typeof provider.data !== 'object') {
    fail(`cannot confirm the shipping provider mode (${provider.status})`);
  }
  const mode = String(provider.data.mode || '').toLowerCase();
  const keyType = String(provider.data.keyType || '').toLowerCase();
  if (!['sandbox', 'test'].includes(mode)) {
    fail(`shipping provider mode is '${mode || 'unknown'}'; refusing to buy real postage (need sandbox/test)`);
  }
  if (keyType && keyType !== 'test') {
    fail(`shipping provider key type is '${keyType}'; refusing to buy real postage (need test)`);
  }
  console.log(`  provider ${provider.data.provider || 'unknown'} · mode=${mode} · keyType=${keyType || 'unreported'}`);

  const login = await call('POST', '/api/auth/login', null, { email: EMAIL, password: PASSWORD });
  if (login.status !== 200 || !login.data?.token) fail(`login failed (${login.status})`);
  const token = login.data.token;

  const before = await call('GET', `/api/transactions/${TXN_ID}`, token);
  if (before.status !== 200) fail(`transaction read failed (${before.status})`, describe(before));
  const txn = before.data.transaction || before.data;
  if (!['paid', 'processing'].includes(txn.status)) {
    fail(`transaction is '${txn.status}'; use a paid/processing order so void and purchase are legal`);
  }
  const oldTracking = txn.shipping?.trackingNumber;
  if (!oldTracking) fail('transaction has no label to void');
  console.log(`  label ${oldTracking} · voided=${Boolean(txn.shipping?.voided)} · sellerAddress=${txn.sellerAddress?.street1 || 'missing'}`);

  // Only a live label needs voiding; an already-voided one is the state after
  // the regression's failure, so the re-purchase below is still meaningful.
  const voided = txn.shipping?.voided
    ? { status: 200, data: { voided: true, alreadyVoided: true } }
    : await call('POST', `/api/shipping/void/${TXN_ID}`, token);
  if (voided.status !== 200) fail(`void failed (${voided.status})`, describe(voided));
  console.log(
    `  void  200 ${voided.data?.alreadyVoided
      ? 'already voided'
      : `voided=${Boolean(voided.data?.voided)} refunded=${Boolean(voided.data?.refunded)}`}`,
  );

  const created = await call('POST', `/api/shipping/label/${TXN_ID}`, token);
  if (created.status !== 200) fail(`re-create failed (${created.status})`, describe(created));
  const newTracking = created.data?.trackingNumber;
  if (!newTracking) fail('re-create returned no tracking number');
  if (newTracking === oldTracking) fail('re-create returned the voided tracking number (label was not purchased)');
  console.log(`  create 200 ${newTracking} · from=${created.data?.fromAddress?.street1 || 'missing'} · cost=${created.data?.cost}`);

  const after = await call('GET', `/api/transactions/${TXN_ID}`, token);
  if (after.status !== 200) fail(`transaction re-read failed (${after.status})`, describe(after));
  const saved = after.data.transaction || after.data;
  if (saved.shipping?.trackingNumber !== newTracking) fail('replacement tracking number was not persisted');
  if (saved.shipping?.voided) fail('replacement label is marked voided');
  if (!saved.sellerAddress?.street1) fail('seller parcel origin was not persisted by the re-purchase');
  console.log(`  stored voided=${Boolean(saved.shipping?.voided)} sellerAddress=${saved.sellerAddress.street1}`);

  // Never leave a paid label on a throwaway order.
  const refund = await call('POST', `/api/shipping/void/${TXN_ID}`, token);
  if (refund.status !== 200) fail(`cleanup void failed (${refund.status})`, describe(refund));
  console.log(`  cleanup 200 voided=${Boolean(refund.data?.voided)} refunded=${Boolean(refund.data?.refunded)}`);
  console.log('PASS  voided label re-created, origin persisted, replacement refunded');
})().catch((error) => fail('unexpected error', error.message));
