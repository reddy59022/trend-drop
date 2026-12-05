const Transaction = require('../models/Transaction');
const Payout = require('../models/Payout');
const Return = require('../models/Return');
const { RETURN_SETTLEMENT_STEPS } = require('./returnSettlement');
const { CLAIM_STALE_MS } = require('./claims');

// Settlement audit for return steps that were claimed but never applied.
//
// The ledger claims a step before running it, which is what makes a retry safe.
// The cost of that ordering is a blind spot: a worker that dies between the
// claim and the action leaves a claim that every later attempt honours, so the
// step never runs. The order then completes as "refunded" while the listing was
// never restocked and the seller was never clawed back — money the platform has
// already paid the buyer and can no longer collect.
//
// This audit reads that gap and NOTHING ELSE. It never re-runs a claimed step:
// doing so is exactly what caused double restocks and double clawbacks before.
//   - `applied` stamps were written by the settlement code after each effect;
//   - `confirmed` lists the claims taken by confirmation-aware code, so claims
//     written by older deploys (which can never be audited) are excluded;
//   - a durable side record (a refunded payout row, a recorded postage charge)
//     can prove the effect happened even when the stamp is missing, and only
//     then is the missing stamp backfilled.
const verdicts = {
  /** No claim was ever taken. */
  NOT_STARTED: 'not_started',
  /** A claim is younger than the abandonment window: the settlement may be live. */
  IN_PROGRESS: 'in_progress',
  /** Only claims written before confirmation stamps existed: cannot be audited. */
  LEGACY_UNVERIFIED: 'legacy_unverified',
  /** Every claim carries an `applied` stamp. */
  COMPLETE: 'complete',
  /** Missing stamps, but a durable record proves the effect happened. */
  APPLIED_UNSTAMPED: 'applied_unstamped',
  /** Claimed, never applied, and no proof: needs a human. */
  STALLED: 'stalled',
};

/** Verdicts an operator must act on. */
const ATTENTION_VERDICTS = [verdicts.STALLED];

/**
 * Durable evidence, independent of the ledger, that a step's effect exists.
 * `true` means "this effect definitely happened", not "it is expected to".
 */
const stepEvidence = (step, { payoutRefunded, payoutRowExists, returnPostage }) => {
  switch (step) {
    case 'payoutRefundedAt':
      // A refunded payout row cannot be written by any other path for this
      // transaction, and it is what stops a later release from paying the sale.
      //
      // The transaction's own `payout.status` is deliberately NOT proof: the
      // receive route stamps it 'refunded' BEFORE it calls the provider, so a
      // crash between that claim and the payout write let this audit backfill
      // the step while the Payout row stayed payable — the buyer was refunded
      // and the seller was still released the same money. Only a Payout record
      // can prove the effect: a refunded row, or no row at all (nothing left
      // for a release to pay).
      if (payoutRefunded) return true;
      return payoutRowExists === false;
    case 'postageChargedAt':
      // Only a completed charge records an amount.
      return Number(returnPostage) > 0;
    default:
      // Stock, boost ledger and seller balance carry no per-transaction trace,
      // so their absence cannot be proved either way. Report, never guess.
      return false;
  }
};

/**
 * Audit one transaction's return settlement. Pure: no reads, no writes.
 *
 * @param {object}  params
 * @param {object}  params.txn              transaction document/lean object
 * @param {boolean} [params.payoutRefunded] a Payout row for it is 'refunded'
 * @param {boolean} [params.payoutRowExists] any Payout row exists for it
 * @param {number}  [params.returnPostage]  Return.postageChargedToSeller
 * @param {number}  [params.now]
 * @param {number}  [params.staleMs]
 * @returns {{transactionId: string, verdict: string, unapplied: object[],
 *            legacy: string[], applied: string[], evidence: string[],
 *            blockers: string[]}}
 */
const auditReturnSettlement = ({
  txn,
  payoutRefunded = false,
  payoutRowExists,
  returnPostage = 0,
  now = Date.now(),
  staleMs = CLAIM_STALE_MS,
}) => {
  const transactionId = String(txn._id);
  const ledger = txn.returnSettlement || {};
  const confirmed = new Set((ledger.confirmed || []).map(String));
  const applied = [];
  const legacy = [];
  const unapplied = [];
  const evidence = [];
  const blockers = [];

  const claimedAt = (step) => (ledger[step] ? new Date(ledger[step]).getTime() : null);
  const claimedSteps = RETURN_SETTLEMENT_STEPS.filter((step) => claimedAt(step));

  for (const step of claimedSteps) {
    if (ledger.applied && ledger.applied[step]) {
      applied.push(step);
      continue;
    }
    if (!confirmed.has(step)) {
      // Claimed before the confirmation stamps existed: unauditable by design.
      legacy.push(step);
      continue;
    }
    const proved = stepEvidence(step, { payoutRefunded, payoutRowExists, returnPostage });
    unapplied.push({ step, claimedAt: new Date(claimedAt(step)).toISOString(), proved });
    if (proved) evidence.push(`evidence:${step}`);
  }

  const result = (verdict) => ({
    transactionId,
    status: txn.status || '',
    settled: Boolean(ledger.completedAt),
    verdict,
    unapplied,
    legacy,
    applied,
    evidence,
    blockers: [...blockers],
  });

  if (claimedSteps.length === 0) return result(verdicts.NOT_STARTED);
  if (unapplied.length === 0) {
    // Only legacy claims left: they are neither proved nor disproved.
    if (legacy.length > 0 && applied.length === 0) {
      blockers.push(`legacy_claims:${legacy.join(',')}`);
      return result(verdicts.LEGACY_UNVERIFIED);
    }
    return result(verdicts.COMPLETE);
  }
  if (unapplied.every((entry) => entry.proved)) return result(verdicts.APPLIED_UNSTAMPED);

  const oldest = Math.min(...unapplied.map((entry) => new Date(entry.claimedAt).getTime()));
  if (Number.isFinite(oldest) && now - oldest < staleMs) return result(verdicts.IN_PROGRESS);

  blockers.push(`claimed_not_applied:${unapplied.filter((entry) => !entry.proved).map((entry) => entry.step).join(',')}`);
  return result(verdicts.STALLED);
};

/**
 * Inventory every return settlement whose claimed steps may not have been
 * applied, and (with `apply`) record the conclusion on the transaction.
 *
 * Safety properties:
 *   - a dry run writes nothing;
 *   - no money moves, ever: this reports and stamps, it does not retry steps;
 *   - a missing stamp is backfilled only when a durable record proves the
 *     effect, so the backfill cannot hide a real gap;
 *   - each transaction is audited once (`audit.checkedAt`), so a stalled row is
 *     stamped and surfaced instead of being rescanned forever.
 *
 * @param {object} [options]
 * @param {boolean} [options.apply=false]
 * @param {number}  [options.now]
 * @param {number}  [options.limit=500]
 */
const reconcileReturnSettlements = async ({ apply = false, now = Date.now(), limit = 500, staleMs = CLAIM_STALE_MS } = {}) => {
  const counts = {
    not_started: 0,
    in_progress: 0,
    legacy_unverified: 0,
    complete: 0,
    applied_unstamped: 0,
    stalled: 0,
    failed: 0,
  };
  const findings = [];
  const stalled = [];
  // Stalls nobody has been paged about yet. The queue above keeps EVERY
  // unresolved stall (it must stay visible while the gap exists), but an alert
  // must fire once per stall: paging nightly about the same row trains ops to
  // ignore the channel, which is how a real new stall gets missed.
  const newlyStalled = [];
  const backfilled = [];

  const candidates = await Transaction.find({
    // Non-empty confirmation-aware claim list: rows claimed by an older deploy
    // cannot be audited and are not reported as gaps.
    'returnSettlement.confirmed.0': { $exists: true },
    // An unresolved stall stays in the queue. `checkedAt` alone made a stall
    // terminal after ONE report, so the nightly alert, the admin queue and the
    // metric all went quiet while the gap was still there — exactly the loss
    // this audit exists to surface.
    $or: [
      { 'returnSettlement.audit.checkedAt': null },
      { 'returnSettlement.audit.verdict': verdicts.STALLED },
    ],
  })
    // Least-recently-examined first. `in_progress` rows are deliberately never
    // concluded (they are re-checked), so without a sighting stamp a handful of
    // live settlements kept winning the same limited slots and hid an older,
    // abandoned settlement behind them.
    .sort({ 'returnSettlement.audit.lastSeenAt': 1, updatedAt: 1 })
    .limit(Math.max(1, limit))
    .lean();

  if (candidates.length === 0) {
    return { dryRun: !apply, scanned: 0, counts, findings, stalled, newlyStalled, backfilled };
  }

  const ids = candidates.map((txn) => txn._id);
  // Every payout row, not only the refunded ones: whether a row EXISTS at all is
  // what separates "nothing left to pay" from "the release job can still pay
  // this sale".
  const payoutRows = await Payout.find({ transaction: { $in: ids } }, 'transaction status').lean();
  const refundedPayouts = new Set(
    payoutRows.filter((payout) => payout.status === 'refunded').map((payout) => String(payout.transaction)),
  );
  const payoutRowTransactions = new Set(payoutRows.map((payout) => String(payout.transaction)));
  const returns = await Return.find(
    { transaction: { $in: ids } },
    'transaction postageChargedToSeller',
  ).lean();
  const postageByTxn = new Map(
    returns.map((doc) => [String(doc.transaction), Math.max(0, Number(doc.postageChargedToSeller) || 0)]),
  );

  for (const txn of candidates) {
    const audit = auditReturnSettlement({
      txn,
      payoutRefunded: refundedPayouts.has(String(txn._id)),
      payoutRowExists: payoutRowTransactions.has(String(txn._id)),
      returnPostage: postageByTxn.get(String(txn._id)) || 0,
      now,
      staleMs,
    });
    counts[audit.verdict] = (counts[audit.verdict] || 0) + 1;

    if (audit.verdict === verdicts.STALLED) {
      const row = {
        transactionId: audit.transactionId,
        status: audit.status,
        steps: audit.unapplied.filter((entry) => !entry.proved).map((entry) => entry.step),
        blockers: audit.blockers,
      };
      stalled.push(row);
      // Never delivered != reported once: a failed send leaves `reportedAt`
      // empty so the next run pages again.
      if (!txn.returnSettlement?.audit?.reportedAt) newlyStalled.push(row);
      console.error(
        `[AUDIT] Return settlement ${audit.transactionId} claimed but never applied:`
        + ` ${audit.unapplied.filter((entry) => !entry.proved).map((entry) => entry.step).join(',')}`
        + ` (status=${audit.status})`,
      );
    }

    findings.push({ ...audit, action: audit.verdict === verdicts.STALLED ? 'escalated' : 'none' });
    // `in_progress` is "come back later", not a conclusion. Stamping it would
    // permanently exclude a settlement that is about to become a stall — the
    // scheduled audit would review it exactly once, too early, and never again.
    // A sighting stamp is not a conclusion: it is re-checked next run, but it no
    // longer holds the head of the queue.
    if (audit.verdict === verdicts.IN_PROGRESS) {
      if (apply) {
        await Transaction.updateOne(
          { _id: txn._id },
          { $set: { 'returnSettlement.audit.lastSeenAt': new Date(now) } },
        ).catch((error) => {
          counts.failed += 1;
          console.error(`[AUDIT] Could not record sighting for ${audit.transactionId}:`, error.message);
        });
      }
      continue;
    }
    if (!apply) continue;

    const set = {
      'returnSettlement.audit.verdict': audit.verdict,
      'returnSettlement.audit.unapplied': audit.unapplied.map((entry) => entry.step),
      'returnSettlement.audit.blockers': audit.blockers,
      'returnSettlement.audit.checkedAt': new Date(now),
      // Also a sighting: a re-reported stall moves to the back of the queue so
      // it cannot crowd out settlements nobody has examined yet.
      'returnSettlement.audit.lastSeenAt': new Date(now),
    };
    // Prove-then-backfill: only effects a durable record already confirms.
    for (const entry of audit.unapplied) {
      if (entry.proved) set[`returnSettlement.applied.${entry.step}`] = new Date(now);
    }
    if (audit.verdict === verdicts.APPLIED_UNSTAMPED) {
      backfilled.push({
        transactionId: audit.transactionId,
        steps: audit.unapplied.map((entry) => entry.step),
      });
    }
    await Transaction.updateOne({ _id: txn._id }, { $set: set }).catch((error) => {
      counts.failed += 1;
      console.error(`[AUDIT] Could not record return settlement audit for ${audit.transactionId}:`, error.message);
    });
  }

  return { dryRun: !apply, scanned: candidates.length, counts, findings, stalled, newlyStalled, backfilled };
};

module.exports = {
  auditReturnSettlement,
  reconcileReturnSettlements,
  verdicts,
  ATTENTION_VERDICTS,
};
