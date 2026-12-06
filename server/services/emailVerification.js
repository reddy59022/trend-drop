const User = require('../models/User');
const PendingUser = require('../models/PendingUser');
const LegalAcceptance = require('../models/LegalAcceptance');
const { CURRENT_VERSIONS } = require('../config/legal');
const { isSuspendedRole } = require('../criticalRules');
const { CONTACT_EMAIL } = require('../config/contact');
const { applyReferralCode } = require('./referrals');
const { getCurrencyForCountry } = require('../config/marketplace');

class VerificationError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * Turn a claimed pending registration into the real account.
 *
 * Every side effect of verification lives here: legal consent records, the
 * country chosen at registration, the optional referral attribution, and the
 * deletion of the pending row. Both the JSON API and the emailed production
 * link call this, so production cannot silently drift from the tested path.
 */
async function createUserFromPending(pending, token) {
  let user;
  try {
    // The account's money is denominated in its own market's currency. Without
    // this every signup kept the USD model default: an Australian member was
    // shown and credited US dollars, and a euro member's balance was labelled
    // USD while prices rendered in euros.
    const accountCountry = pending.country || 'US';
    const accountCurrency = getCurrencyForCountry(accountCountry);
    user = await User.create({
      name: pending.name,
      email: pending.email,
      password: pending.password,
      avatar: pending.avatar,
      country: accountCountry,
      currency: accountCurrency,
      balance: { currency: accountCurrency },
      legalConsent: {
        ...(pending.legalConsent || {}),
        termsVersion: pending.legalConsent?.termsVersion || CURRENT_VERSIONS.terms,
        privacyVersion: pending.legalConsent?.privacyVersion || CURRENT_VERSIONS.privacy,
        acceptedAt: pending.legalConsent?.acceptedAt || new Date(),
        country: pending.country || 'US',
      },
      ageConfirmed: pending.legalConsent?.ageConfirmed === true,
      emailVerified: true,
      authProvider: 'email',
    });

    await LegalAcceptance.create({
      user: user._id,
      country: pending.country || 'US',
      documents: [
        { type: 'terms', version: pending.legalConsent?.termsVersion || CURRENT_VERSIONS.terms },
        { type: 'privacy', version: pending.legalConsent?.privacyVersion || CURRENT_VERSIONS.privacy },
      ],
      purpose: 'account',
      acceptedAt: pending.legalConsent?.acceptedAt || new Date(),
      ipHash: '',
      userAgent: '',
    });
  } catch (error) {
    // A partially-created account with no legal record is not a valid account.
    if (user) await User.deleteOne({ _id: user._id }).catch(() => {});
    throw error;
  }

  await PendingUser.deleteOne({ _id: pending._id });

  let verifiedUser = user;
  let referral = null;
  if (pending.referralCode) {
    try {
      const result = await applyReferralCode({
        userId: user._id,
        code: pending.referralCode,
      });
      referral = {
        applied: true,
        rewardAmount: result.rewardAmount,
        currency: result.currency,
      };
      // The referral helper credits a separate document, so return the
      // persisted balance instead of the pre-credit snapshot.
      verifiedUser = await User.findById(user._id) || user;
    } catch (referralError) {
      // An expired, unknown, or already-used code applies to nobody; it must
      // not invalidate an otherwise legitimate account.
      referral = { applied: false };
    }
  }

  return { user: verifiedUser, referral, created: true, token };
}

/**
 * Verify an email token exactly once.
 *
 * The pending row is claimed atomically before any account is created, so two
 * clicks cannot create two users. A failed creation restores the claim so the
 * registrant can retry instead of being permanently locked out.
 */
async function verifyEmailToken(token) {
  if (typeof token !== 'string' || !token.trim()) {
    throw new VerificationError(400, 'A valid verification token is required');
  }
  // A link opened from a mail client is often copied with surrounding
  // whitespace or a trailing newline. The token itself is a hex string, so
  // normalising it before the lookup can only rescue a real credential.
  const normalizedToken = token.trim();

  const pending = await PendingUser.findOneAndUpdate(
    {
      verificationToken: normalizedToken,
      verificationTokenExpires: { $gt: new Date() },
    },
    {
      $set: {
        verificationToken: null,
        verificationTokenExpires: new Date(0),
      },
    },
    { new: false },
  );

  if (pending) {
    try {
      return await createUserFromPending(pending, normalizedToken);
    } catch (error) {
      await PendingUser.updateOne(
        { _id: pending._id },
        {
          $set: {
            verificationToken: normalizedToken,
            verificationTokenExpires: pending.verificationTokenExpires,
            expiresAt: pending.expiresAt,
          },
        },
      ).catch(() => {});
      throw error;
    }
  }

  const user = await User.findOne({
    verificationToken: normalizedToken,
    verificationTokenExpires: { $gt: new Date() },
  });
  if (!user) {
    throw new VerificationError(400, 'Invalid or expired verification token');
  }
  if (isSuspendedRole(user.role)) {
    throw new VerificationError(403, `Account suspended. Contact ${CONTACT_EMAIL}.`);
  }

  user.emailVerified = true;
  user.verificationToken = null;
  user.verificationTokenExpires = null;
  await user.save();
  return { user, referral: null, created: false, token: normalizedToken };
}

module.exports = { verifyEmailToken, createUserFromPending, VerificationError };
