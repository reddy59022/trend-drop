#!/usr/bin/env node
/**
 * Backfill `Transaction.sellerAddress` (the parcel origin used for postage).
 *
 * Batch checkout historically bought its first label straight from the seller's
 * saved address without copying it onto the transaction, so re-purchasing a
 * voided label had no origin and failed validation. Checkout now stores it;
 * this backfills rows created before that.
 *
 * Safe by default: dry run. Writes only with --apply, only into transactions
 * that are still missing an origin, and never overwrites an existing address.
 * Transactions whose seller has no complete saved address are skipped (the
 * label path still fails closed with SELLER_SHIP_FROM_MISSING for those).
 *
 * Usage:
 *   MONGO_URI='mongodb://…' node scripts/backfill-transaction-seller-address.js
 *   MONGO_URI='mongodb://…' node scripts/backfill-transaction-seller-address.js --apply
 *
 * Options:
 *   --apply            write the resolved address (default: report only)
 *   --allow-production required to touch the protected production database
 *                      (or set ALLOW_PRODUCTION=1); otherwise the guard refuses
 *   --limit=N          inspect at most N transactions
 *   --status=a,b       only transactions in these statuses
 */
const path = require('path');
const { createRequire } = require('module');

// The server owns mongoose/dotenv (scripts share the server's dependency tree).
const serverRequire = createRequire(path.join(__dirname, '..', 'server', 'package.json'));

try {
  // The server keeps its connection string in the repo's .env files; a shell
  // MONGO_URI always wins over the file.
  serverRequire('dotenv').config({ path: path.join(__dirname, '..', '.env') });
} catch (_) { /* dotenv is optional; CI/bare shells pass MONGO_URI directly */ }

const mongoose = serverRequire('mongoose');
const Transaction = require('../server/models/Transaction');
// Register the model populate('seller') resolves against.
require('../server/models/User');
const { sellerParcelAddress } = require('../server/services/shippingPurchase');
const {
  assertScriptDatabaseTarget,
  assertConnectedScriptTarget,
} = require('../server/config/dbSafety');

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const LIMIT = (() => {
  const raw = args.find((a) => a.startsWith('--limit='));
  const n = raw ? parseInt(raw.split('=')[1], 10) : NaN;
  return Number.isFinite(n) && n > 0 ? n : 0;
})();
const STATUSES = (() => {
  const raw = args.find((a) => a.startsWith('--status='));
  return raw ? raw.split('=')[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
})();

const URI = process.env.MONGO_URI || process.env.MONGODB_URI;
if (!URI) {
  console.error('MONGO_URI (or MONGODB_URI) is required.');
  process.exit(1);
}

// A row is missing its origin when street1 is absent, null or blank. The same
// filter guards the write so a concurrent checkout update is never clobbered.
const MISSING_ORIGIN = {
  $or: [
    { sellerAddress: { $exists: false } },
    { 'sellerAddress.street1': { $exists: false } },
    { 'sellerAddress.street1': null },
    { 'sellerAddress.street1': '' },
  ],
};

(async () => {
  // Never let an ops script open the protected production database just
  // because a URI was copied into the shell. The opt-in is explicit and printed.
  let target;
  try {
    target = assertScriptDatabaseTarget(URI, { args, env: process.env });
  } catch (error) {
    console.error(`Refusing to run: ${error.message}`);
    process.exit(2);
  }
  console.log(
    `Target database=${target.database} environment=${process.env.NODE_ENV || 'development'} `
    + `host=${target.host} production=${Boolean(target.production)} `
    + `mode=${APPLY ? 'APPLY' : 'dry run'}`,
  );
  const connected = await mongoose.connect(URI, { serverSelectionTimeoutMS: 10000 });
  // The parsed URI is not proof: confirm which database the driver opened.
  try {
    assertConnectedScriptTarget(connected.connection, target, { args, env: process.env });
  } catch (error) {
    console.error(`Refusing to run: ${error.message}`);
    await mongoose.disconnect();
    process.exit(2);
  }
  console.log(`Connected. Mode: ${APPLY ? 'APPLY' : 'dry run (pass --apply to write)'}`);

  const query = { ...MISSING_ORIGIN };
  if (STATUSES.length) query.status = { $in: STATUSES };

  const cursor = Transaction.find(query)
    .select('_id status seller sellerAddress shippingAddress')
    .populate('seller', 'name shippingAddress')
    .sort({ createdAt: 1 })
    .lean()
    .cursor();

  const stats = { scanned: 0, resolved: 0, updated: 0, alreadySet: 0, missingSellerOrigin: 0, failed: 0 };
  const skipping = [];

  for await (const txn of cursor) {
    if (LIMIT && stats.scanned >= LIMIT) break;
    stats.scanned += 1;
    if (txn.sellerAddress?.street1) { stats.alreadySet += 1; continue; }

    let origin;
    try {
      origin = sellerParcelAddress(txn.seller, txn.shippingAddress?.country);
    } catch (error) {
      stats.missingSellerOrigin += 1;
      skipping.push(`${txn._id} (${txn.status}): ${error.code || error.message}`);
      continue;
    }
    stats.resolved += 1;

    if (!APPLY) continue;
    try {
      const result = await Transaction.updateOne({ _id: txn._id, ...MISSING_ORIGIN }, { $set: { sellerAddress: origin } });
      stats.updated += result.modifiedCount || 0;
    } catch (error) {
      stats.failed += 1;
      console.error(`  update failed for ${txn._id}: ${error.message}`);
    }
    if (stats.resolved % 100 === 0) console.log(`  …${stats.resolved} resolved`);
  }

  console.log(JSON.stringify(stats, null, 2));
  if (skipping.length) {
    console.log(`\nSkipped ${skipping.length} transaction(s) whose seller has no complete saved address:`);
    for (const line of skipping.slice(0, 20)) console.log(`  ${line}`);
    if (skipping.length > 20) console.log(`  …and ${skipping.length - 20} more`);
  }
  if (!APPLY) console.log('\nDry run: no writes. Re-run with --apply to persist.');
  else if (stats.updated !== stats.resolved) console.log('\nNote: some rows changed between scan and write; re-run to converge.');

  await mongoose.disconnect();
  process.exit(stats.failed ? 1 : 0);
})().catch(async (error) => {
  console.error('Backfill failed:', error.message);
  try { await mongoose.disconnect(); } catch (_) { /* already closed */ }
  process.exit(1);
});
