const Vendor = require('../models/Vendor');
const User = require('../models/User');

const round2 = (value) => Math.round(((Number(value) || 0) + Number.EPSILON) * 100) / 100;

/**
 * Split a sale's seller proceeds between the listing's vendor members.
 *
 * Co-vendor commissions are a percentage of the seller proceeds (the amount
 * left after the platform fee and postage funding). The primary seller absorbs
 * the remainder, so the shares always add up to exactly what the sale credited
 * and the platform never creates or destroys a cent.
 */
async function resolveVendorSplit(listingId, totalAmount, fallbackSellerId = null) {
  const total = round2(Math.max(0, totalAmount));
  const vendor = listingId ? await Vendor.findOne({ listing: listingId }).lean() : null;

  if (!vendor || !Array.isArray(vendor.sellers) || vendor.sellers.length === 0) {
    return {
      primary: { seller: fallbackSellerId ? String(fallbackSellerId) : null, amount: total },
      vendors: [],
      vendorShareAmount: 0,
      splits: fallbackSellerId
        ? [{ seller: String(fallbackSellerId), amount: total, commissionPercent: 0, isPrimary: true }]
        : [],
    };
  }

  const primaryMember = vendor.sellers.find((member) => member.isPrimary) || vendor.sellers[0];
  let coMembers = vendor.sellers.filter((member) => String(member.seller) !== String(primaryMember.seller));

  // A removed account cannot receive a balance credit. Drop it from the split
  // so its share stays with the primary seller instead of being recorded on a
  // payout that no ledger can ever pay.
  if (coMembers.length > 0) {
    const activeUsers = await User.find({
      _id: { $in: coMembers.map((member) => member.seller) },
      deletedAt: null,
    }).select('_id').lean();
    const activeIds = new Set(activeUsers.map((activeUser) => String(activeUser._id)));
    coMembers = coMembers.filter((member) => activeIds.has(String(member.seller)));
  }

  let remaining = total;
  const vendors = [];
  for (const member of coMembers) {
    const percent = Number(member.commission);
    if (!Number.isFinite(percent) || percent <= 0) continue;
    const amount = Math.min(remaining, round2(total * (percent / 100)));
    if (amount <= 0) continue;
    vendors.push({
      seller: String(member.seller),
      amount,
      commissionPercent: percent,
    });
    remaining = round2(remaining - amount);
  }

  const primaryAmount = round2(Math.max(0, remaining));
  const vendorShareAmount = round2(total - primaryAmount);
  return {
    primary: { seller: String(primaryMember.seller), amount: primaryAmount },
    vendors,
    vendorShareAmount,
    splits: [
      { seller: String(primaryMember.seller), amount: primaryAmount, commissionPercent: 0, isPrimary: true },
      ...vendors.map((vendorShare) => ({ ...vendorShare, isPrimary: false })),
    ],
  };
}

/**
 * The split recorded on an existing transaction, or a single-seller split for
 * legacy rows that predate vendor settlement.
 */
function vendorSplitForTransaction(transaction, totalAmount) {
  const total = round2(Math.max(0, totalAmount));
  if (Array.isArray(transaction?.vendorSplits) && transaction.vendorSplits.length > 0) {
    const splits = transaction.vendorSplits.map((split) => ({
      seller: String(split.seller),
      amount: round2(split.amount),
      commissionPercent: Number(split.commissionPercent) || 0,
      isPrimary: Boolean(split.isPrimary),
    }));
    return {
      primary: splits.find((split) => split.isPrimary) || splits[0],
      vendors: splits.filter((split) => !split.isPrimary),
      splits,
      vendorShareAmount: round2(splits.filter((split) => !split.isPrimary).reduce((sum, split) => sum + split.amount, 0)),
    };
  }
  const seller = String(transaction.seller);
  return {
    primary: { seller, amount: total },
    vendors: [],
    splits: [{ seller, amount: total, commissionPercent: 0, isPrimary: true }],
    vendorShareAmount: 0,
  };
}

module.exports = { resolveVendorSplit, vendorSplitForTransaction, round2 };
module.exports.allocateAcrossVendors = allocateAcrossVendors;

/**
 * Distribute a refund/chargeback amount across the vendors who were paid for
 * the sale, in proportion to their recorded shares. Returns a single-seller
 * allocation for legacy transactions with no vendor split.
 */
function allocateAcrossVendors(transaction, amount) {
  const total = round2(Math.max(0, amount));
  const raw = Array.isArray(transaction?.vendorSplits) ? transaction.vendorSplits : [];
  if (raw.length === 0) {
    return [{ seller: String(transaction.seller), amount: total, isPrimary: true }];
  }

  const weights = raw.map((split) => ({ seller: String(split.seller), weight: Number(split.amount) || 0, isPrimary: Boolean(split.isPrimary) }));
  const totalWeight = weights.reduce((sum, split) => sum + split.weight, 0);
  if (totalWeight <= 0) {
    return [{ seller: String(transaction.seller), amount: total, isPrimary: true }];
  }

  let remaining = total;
  const allocations = [];
  for (const split of weights.filter((entry) => !entry.isPrimary)) {
    const share = Math.min(remaining, round2(total * (split.weight / totalWeight)));
    if (share <= 0) continue;
    allocations.push({ seller: split.seller, amount: share, isPrimary: false });
    remaining = round2(remaining - share);
  }
  const primary = weights.find((entry) => entry.isPrimary) || weights[0];
  allocations.unshift({ seller: primary.seller, amount: round2(Math.max(0, remaining)), isPrimary: true });
  return allocations;
}
