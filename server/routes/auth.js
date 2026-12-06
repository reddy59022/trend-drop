const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const PendingUser = require('../models/PendingUser');
const upload = require('../middleware/upload');
const { validateUploadedImages } = require('../middleware/upload');
const { auth } = require('../middleware/auth');
const { sendVerificationEmail, sendPasswordResetEmail } = require('../config/email');
const { getJwtSecret } = require('../config/security');
const { CURRENT_VERSIONS, requiredConsentTypes } = require('../config/legal');
const { isCountryPolicyPublished } = require('../config/legalRuntime');
const { currencies, countryCurrencyMap } = require('../config/currencies');
const { isSuspendedRole } = require('../criticalRules');
const { CONTACT_EMAIL } = require('../config/contact');
const { normalizeCode } = require('../services/referrals');
const { verifyEmailToken, VerificationError } = require('../services/emailVerification');
const {
  validateShipFrom,
  isShipFromBlank,
  hasStoredShipFrom,
  mergeShipFrom,
} = require('../utils/shipFromAddress');
const {
  flagSellerForShipFrom,
  clearShipFromFlag,
  INVALID_ADDRESS_REASON,
  MISSING_ADDRESS_REASON,
} = require('../utils/sellerModeration');

// Helper: Generate JWT + user response
// Always signs with the SAME secret the auth middleware verifies with
// (config/security.js), so logins can never produce tokens that 401.
const generateToken = (user) => {
  return jwt.sign(
    { id: user._id, tv: user.tokenVersion || 0 },
    getJwtSecret(),
    { expiresIn: '30d' },
  );
};

// Authoritative user shape returned to the client after login/verification.
// `role` MUST be included: the client's ProtectedRoute gates /admin and
// /admin/legal on user.role, so omitting it made every role-gated screen
// unreachable even for administrators.
const serializeUser = (user) => ({
  _id: user._id,
  name: user.name,
  email: user.email,
  avatar: user.avatar,
  bio: user.bio,
  role: user.role,
  country: user.country,
  currency: user.currency,
  language: user.language,
  phone: user.phone,
  phoneCode: user.phoneCode,
  shippingAddress: user.shippingAddress,
  balance: user.balance,
  payoutMethod: user.payoutMethod,
  stats: user.stats,
  followers: user.followers,
  following: user.following,
  closetName: user.closetName,
  location: user.location,
  emailVerified: user.emailVerified,
  authProvider: user.authProvider,
  googleId: user.googleId,
  legalConsent: user.legalConsent,
  ageConfirmed: user.ageConfirmed,
  isVerified: user.isVerified,
  socialLinks: user.socialLinks,
  store: user.store,
  // The seller UI needs both to decide whether listing tools are available.
  onboarding: user.onboarding,
  moderation: user.moderation,
});

const userResponse = (user, token) => ({
  token,
  user: serializeUser(user),
});

// ============================================================
// POST /api/auth/register - Register with email
// Sends verification email. User cannot login until emailVerified=true
// ============================================================
router.post('/register', upload.single('avatar'), validateUploadedImages, async (req, res) => {
  try {
    const { name, email, password, country: requestedCountry,
      termsVersion, privacyVersion, termsAccepted, privacyAccepted, ageConfirmed,
      referralCode } = req.body;

    // A malformed referral code must never block a valid signup. Only a
    // plausible code is carried to verification, where the referral rules are
    // enforced atomically after the address is proven.
    const pendingReferralCode = /^[A-Z0-9]{4,32}$/.test(normalizeCode(referralCode))
      ? normalizeCode(referralCode)
      : '';

    if (!name || !email || !password) {
      return res.status(400).json({ message: 'Name, email, and password are required' });
    }
    // Hostile-input guard: all three are consumed as strings below
    // (email.toLowerCase(), password.length, bcrypt hashing). A non-string
    // either throws a TypeError or silently skips the length check — both
    // surfaced as a 500.
    if (typeof name !== 'string' || typeof email !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ message: 'Name, email, and password must be strings' });
    }
    const normalizedEmail = email.trim().toLowerCase();
    const normalizedName = name.trim();
    if (!normalizedName || normalizedName.length > 50) {
      return res.status(400).json({ message: 'Name must be between 1 and 50 characters' });
    }
    // Reject malformed addresses before creating a pending account. Without
    // this, invalid emails could consume verification records forever and
    // produce undeliverable accounts.
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) || normalizedEmail.length > 254) {
      return res.status(400).json({ message: 'A valid email address is required' });
    }
    if (password.length < 8) {
      return res.status(400).json({ message: 'Password must be at least 8 characters' });
    }
    // bcrypt only uses the first 72 bytes. Reject longer input instead of
    // silently truncating it, so two different passwords can never collide.
    if (Buffer.byteLength(password, 'utf8') > 72) {
      return res.status(400).json({ message: 'Password must be at most 72 characters' });
    }

    // Feature 1 — market availability: only USA + European countries may
    // register. Default to 'US' when the client does not send a country.
    const country = requestedCountry ? String(requestedCountry).toUpperCase() : 'US';
    if (!(await isCountryPolicyPublished(country))) {
      return res.status(400).json({
        message: "TrendDrop isn't available in your area yet. This country is awaiting legal and operational approval.",
        code: 'REGION_NOT_SUPPORTED',
      });
    }

    const accepted = (value) => value === true || value === 'true' || value === 'on';
    if (termsVersion !== CURRENT_VERSIONS.terms || privacyVersion !== CURRENT_VERSIONS.privacy
      || !accepted(termsAccepted) || !accepted(privacyAccepted) || !accepted(ageConfirmed)) {
      return res.status(400).json({
        message: 'You must accept the current Terms of Service and Privacy Notice and confirm the age requirement.',
        code: 'LEGAL_CONSENT_REQUIRED',
        required: { termsVersion: CURRENT_VERSIONS.terms, privacyVersion: CURRENT_VERSIONS.privacy },
      });
    }

    // Check if user exists
    const existingUser = await User.findOne({ email: normalizedEmail });
    if (existingUser) {
      return res.status(400).json({ message: 'An account with this email already exists' });
    }

    // A pending (unverified) registration with this email may already exist
    // (e.g. the user registered but never clicked the link). Resend instead
    // of silently failing on the unique index.
    const existingPending = await PendingUser.findOne({ email: normalizedEmail });
    if (existingPending) {
      const verificationToken = crypto.randomBytes(32).toString('hex');
      // The person re-registering may be the owner retrying with a password
      // they actually typed, or an attacker who seeded the pending row first.
      // Keeping the OLD password (and name) means the first registrant owns the
      // account the moment the real owner clicks the link: the attacker signs
      // in to the victim's verified account. The latest registration wins.
      existingPending.password = password;
      existingPending.name = normalizedName;
      if (country) existingPending.country = country;
      existingPending.verificationToken = verificationToken;
      existingPending.verificationTokenExpires = new Date(Date.now() + 24 * 60 * 60 * 1000);
      existingPending.expiresAt = existingPending.verificationTokenExpires;
      if (pendingReferralCode) existingPending.referralCode = pendingReferralCode;
      await existingPending.save();

      await sendVerificationEmail(existingPending.email, existingPending.name, verificationToken);
      return res.status(200).json({
        message: 'A verification email was already sent. We have sent you a fresh one — please check your inbox.',
        emailSent: true,
        userId: existingPending._id,
      });
    }

    // Generate verification token
    const verificationToken = crypto.randomBytes(32).toString('hex');
    const verificationTokenExpires = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours

    let avatar = '';
    if (req.file) {
      try {
        const cloudConfigured = process.env.CLOUDINARY_CLOUD_NAME
          && process.env.CLOUDINARY_API_KEY
          && process.env.CLOUDINARY_API_SECRET;
        if (process.env.NODE_ENV === 'test' || !cloudConfigured) {
          avatar = `test://avatar/${Date.now()}-${req.file.originalname || 'avatar.png'}`;
        } else {
          const { cloudinary } = require('../config/cloudinary');
          const b64 = Buffer.from(req.file.buffer).toString('base64');
          const dataURI = `data:${req.file.mimetype};base64,${b64}`;
          const result = await cloudinary.uploader.upload(dataURI, {
            folder: 'trend-drop/avatars',
            transformation: [{ width: 200, height: 200, crop: 'thumb' }],
          });
          avatar = result.secure_url;
        }
      } catch (imgErr) {
        console.error('Avatar upload error:', imgErr.message);
      }
    }

    // Create a pending user (not yet persisted to main User collection)
    const pending = await PendingUser.create({
      name: normalizedName,
      email: normalizedEmail,
      password,
      avatar,
      country,
      referralCode: pendingReferralCode,
      legalConsent: {
        termsVersion: CURRENT_VERSIONS.terms,
        privacyVersion: CURRENT_VERSIONS.privacy,
        acceptedAt: new Date(),
        ageConfirmed: true,
      },
      verificationToken,
      verificationTokenExpires,
      expiresAt: verificationTokenExpires,
    });

    // Send verification email (don't block on failure). The transport returns
    // `{ emailSent, skipped }`, so forwarding it made every client truthiness
    // check believe a skipped email had been delivered.
    const delivery = await sendVerificationEmail(pending.email, pending.name, verificationToken);
    const emailSent = Boolean(delivery && delivery.emailSent);

    res.status(201).json({
      message: 'Registration successful! Please check your email to verify your account.',
      emailSent,
      userId: pending._id,
    });
  } catch (error) {
    console.error('Register error:', error);
    if (error.code === 11000) {
      return res.status(400).json({ message: 'Email already registered' });
    }
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// POST /api/auth/verify-email - Verify email with token (API use)
// ============================================================
router.post('/verify-email', async (req, res) => {
  try {
    const { token } = req.body;
    if (!token) {
      return res.status(400).json({ message: 'Verification token is required' });
    }
    return await handleVerification(token, res);
  } catch (error) {
    console.error('Verify email POST error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// GET /api/auth/verify-email - Verify email with token via query param (browser link)
// ============================================================
router.get('/verify-email', async (req, res) => {
  try {
    const token = req.query.token;
    if (!token) {
      return res.status(400).json({ message: 'Verification token is required' });
    }
    return await handleVerification(token, res);
  } catch (error) {
    console.error('Verify email GET error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Shared verification response used by both POST and GET routes. The actual
// account/legal/referral work lives in services/emailVerification so the
// production email link cannot drift from this tested path.
async function handleVerification(token, res) {
  try {
    const result = await verifyEmailToken(token);
    const jwtToken = generateToken(result.user);
    return res.json({
      message: 'Email verified successfully! You can now login.',
      ...userResponse(result.user, jwtToken),
      ...(result.referral ? { referral: result.referral } : {}),
    });
  } catch (error) {
    if (error instanceof VerificationError) {
      return res.status(error.status).json({ message: error.message });
    }
    throw error;
  }
}

// ============================================================
// POST /api/auth/resend-verification - Resend verification email
// Handles BOTH pending (unverified) registrations and existing users.
// ============================================================
router.post('/resend-verification', async (req, res) => {
  try {
    const { email } = req.body;

    if (!email) {
      return res.status(400).json({ message: 'Email is required' });
    }
    // Hostile-input guard: `.toLowerCase()` on a non-string throws a TypeError
    // -> 500.
    if (typeof email !== 'string') {
      return res.status(400).json({ message: 'A valid email address is required' });
    }

    // PendingUser.email has no schema trim, so a padded address never
    // matched the pending row: the caller got "resent" with no email sent.
    const normalizedEmail = email.trim().toLowerCase();

    // Pending registrations live in PendingUser until the token is used.
    const pending = await PendingUser.findOne({ email: normalizedEmail });
    if (pending) {
      const verificationToken = crypto.randomBytes(32).toString('hex');
      const verificationTokenExpires = new Date(Date.now() + 24 * 60 * 60 * 1000);
      pending.verificationToken = verificationToken;
      pending.verificationTokenExpires = verificationTokenExpires;
      // Keep the MongoDB TTL deadline aligned with the refreshed token.
      // Otherwise a resend can issue a valid 24-hour link on a document
      // that is still scheduled for immediate deletion.
      pending.expiresAt = verificationTokenExpires;
      await pending.save();

      await sendVerificationEmail(pending.email, pending.name, verificationToken);
      return res.json({ message: 'Verification email resent. Please check your inbox.' });
    }

    const user = await User.findOne({ email: normalizedEmail });

    // Do not reveal whether an address is registered (or already verified).
    // The caller gets the same response either way; only a real unverified
    // account receives an email.
    if (!user || user.emailVerified) {
      return res.json({ message: 'Verification email resent. Please check your inbox.' });
    }

    // Generate new token
    const verificationToken = crypto.randomBytes(32).toString('hex');
    user.verificationToken = verificationToken;
    user.verificationTokenExpires = new Date(Date.now() + 24 * 60 * 60 * 1000);
    await user.save();

    await sendVerificationEmail(user.email, user.name, verificationToken);

    res.json({ message: 'Verification email resent. Please check your inbox.' });
  } catch (error) {
    console.error('Resend verification error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// POST /api/auth/login - Login with email/password
// Blocks login if email not verified
// ============================================================
router.post('/login', async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      // The throttle must not count this: no password was compared, so an
      // attacker who knows an address could otherwise lock its owner out.
      res.locals.loginRequestMalformed = true;
      return res.status(400).json({ message: 'Email and password are required' });
    }
    // Hostile-input guard: `.toLowerCase()` on a non-string throws a TypeError
    // -> 500. A wrong-typed credential is simply an invalid credential, so it
    // gets the same message as a bad email/password (nothing extra leaked).
    if (typeof email !== 'string' || typeof password !== 'string') {
      res.locals.loginRequestMalformed = true;
      return res.status(400).json({ message: 'Invalid email or password' });
    }
    // bcrypt cost grows with input; an oversized password can never be valid
    // (registration caps at 72 bytes) and is rejected before any hashing work.
    if (Buffer.byteLength(password, 'utf8') > 72 || password.length > 128) {
      res.locals.loginRequestMalformed = true;
      return res.status(400).json({ message: 'Invalid email or password' });
    }

    // A soft-deleted account is anonymized (its address is rewritten and its
    // password cleared), but the row survives for order history. Restricting
    // the lookup keeps a deleted row from ever producing a session, and keeps
    // the response identical to an unknown address.
    const user = await User.findOne({ email: email.toLowerCase(), deletedAt: null })
      .populate('followers', 'name avatar').populate('following', 'name avatar');

    if (!user) {
      return res.status(400).json({ message: 'Invalid email or password' });
    }

    // An OAuth-only account has no bcrypt hash. bcrypt throws on an undefined
    // hash, which surfaced as a 500 for what is just an invalid credential;
    // the account's provider is never disclosed.
    if (!user.password) {
      return res.status(400).json({ message: 'Invalid email or password' });
    }

    // Verify the password BEFORE revealing that an address belongs to an
    // unverified account. Otherwise anyone could probe arbitrary emails and
    // use the distinct needsVerification response as an account oracle.
    const isMatch = await user.comparePassword(password);
    if (!isMatch) {
      return res.status(400).json({ message: 'Invalid email or password' });
    }

    // Block login if email not verified (for email auth users)
    if (user.authProvider === 'email' && !user.emailVerified) {
      return res.status(403).json({
        message: 'Please verify your email before logging in. Check your inbox or request a new verification email.',
        needsVerification: true,
        email: user.email,
      });
    }

    // A suspended account must not receive a fresh token. The HTTP middleware
    // and websocket handshake also reject it, but issuing a usable-looking
    // session here made the suspension look ineffective to the client.
    if (isSuspendedRole(user.role)) {
      return res.status(403).json({ message: `Account suspended. Contact ${CONTACT_EMAIL}.` });
    }

    const token = generateToken(user);
    res.json(userResponse(user, token));
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// Google OAuth - POST /api/auth/google
// Accepts Google ID token from frontend, creates/returns user
// Works on all platforms (web, iOS, Android)
// ============================================================
router.post('/google', async (req, res) => {
  try {
    const { idToken, name, email, avatar } = req.body;

    if (!idToken || !email) {
      return res.status(400).json({ message: 'Google ID token and email required' });
    }

    // Verify the Google ID token
    const { OAuth2Client } = require('google-auth-library');
    const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);
    
    let payload;
    try {
      const ticket = await googleClient.verifyIdToken({
        idToken,
        audience: process.env.GOOGLE_CLIENT_ID,
      });
      payload = ticket.getPayload();
    } catch (verifyErr) {
      console.error('Google token verification failed:', verifyErr.message);
      return res.status(401).json({ message: 'Invalid Google token' });
    }

    // Verify the email matches the token. Addresses are case-insensitive: the
    // client sends what the person typed, the claim carries Google's casing,
    // and a strict comparison rejected a legitimate sign-in for a capital
    // letter.
    if (String(payload.email || '').toLowerCase() !== String(email).toLowerCase()) {
      return res.status(400).json({ message: 'Email mismatch in Google token' });
    }
    // An unverified email claim is not proof of ownership. Linking such a token
    // to an existing local account (and forcing emailVerified = true) would let
    // anyone holding a Google-issued token for the address take it over.
    if (payload.email_verified === false) {
      return res.status(401).json({ message: 'Google token email is not verified' });
    }

    // Check if user exists by googleId or email
    let user = await User.findOne({
      $or: [
        { googleId: payload.sub },
        { email: email.toLowerCase() },
      ],
    });

    if (user) {
      // A refused sign-in must have NO side effects. Linking ran before the
      // suspension check, so a suspended account had its provider, email
      // verification flag and provider id rewritten by a request that then
      // answered 403.
      if (user.deletedAt || isSuspendedRole(user.role)) {
        return res.status(403).json({ message: `Account suspended. Contact ${CONTACT_EMAIL}.` });
      }
      // Link Google account to existing user if not already linked
      if (!user.googleId) {
        user.googleId = payload.sub;
        user.authProvider = 'google';
        user.emailVerified = true; // Google accounts are pre-verified
        await user.save();
      }
    } else {
      // Create new user from Google
      user = await User.create({
        name: name || payload.name,
        email: email.toLowerCase(),
        avatar: avatar || payload.picture || '',
        googleId: payload.sub,
        authProvider: 'google',
        emailVerified: true, // Google accounts are pre-verified
        password: undefined, // No password for Google users
      });
    }

    if (isSuspendedRole(user.role)) {
      return res.status(403).json({ message: `Account suspended. Contact ${CONTACT_EMAIL}.` });
    }
    const token = generateToken(user);
    res.json(userResponse(user, token));
  } catch (error) {
    console.error('Google auth error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// Apple Sign-In helpers
// Verifies the identity token's cryptographic signature against
// Apple's public JWKS (https://appleid.apple.com/auth/keys) and
// checks issuer/audience claims. Without a valid signature the
// request is rejected — a client-supplied token is never trusted.
// ============================================================
async function verifyAppleIdentityToken(identityToken) {
  const crypto = require('crypto');

  // 1. Decode header to find the key id (kid) Apple signed with.
  let decodedHeader;
  try {
    decodedHeader = jwt.decode(identityToken, { complete: true });
  } catch (err) {
    return { error: 'Invalid Apple token format' };
  }
  if (!decodedHeader || !decodedHeader.header || !decodedHeader.header.kid) {
    return { error: 'Invalid Apple token (missing key id)' };
  }

  // 2. Fetch Apple's current public keys.
  let keys;
  try {
    const res = await fetch('https://appleid.apple.com/auth/keys');
    if (!res.ok) return { error: 'Could not fetch Apple public keys' };
    const body = await res.json();
    keys = body.keys || [];
  } catch (err) {
    return { error: 'Could not fetch Apple public keys' };
  }

  // 3. Find the key that matches the token's kid.
  const jwk = keys.find((k) => k.kid === decodedHeader.header.kid);
  if (!jwk) {
    return { error: 'Apple token key not found' };
  }

  // 4. Verify the signature with the public key.
  let payload;
  try {
    const publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    const pem = publicKey.export({ type: 'spki', format: 'pem' });
    payload = jwt.verify(identityToken, pem, { algorithms: ['RS256'] });
  } catch (err) {
    return { error: 'Apple token signature verification failed' };
  }

  // 5. Validate issuer + audience claims.
  if (!payload || payload.iss !== 'https://appleid.apple.com') {
    return { error: 'Invalid Apple token issuer' };
  }
  // Audience check only when a client id is actually configured
  // (tests and local dev may sign tokens without one).
  const expectedAud = process.env.APPLE_CLIENT_ID;
  if (expectedAud && expectedAud !== 'CHANGE_ME'
    && (!payload.aud || payload.aud !== expectedAud)) {
    return { error: 'Invalid Apple token audience' };
  }
  if (!payload.sub) {
    return { error: 'Invalid Apple token (missing subject)' };
  }

  return { payload };
}

// ============================================================
// Facebook Sign-In helper
// Verifies the access token against the Facebook Graph API. The
// /me endpoint only returns data for tokens Facebook actually
// issued — a forged token fails with an OAuth error. When app
// credentials are configured we additionally use appsecret_proof.
// ============================================================
async function verifyFacebookToken(accessToken) {
  const crypto = require('crypto');
  const appSecret = process.env.FB_APP_SECRET;

  const params = new URLSearchParams({
    fields: 'id,name,email,picture',
    access_token: accessToken,
  });
  // appsecret_proof: HMAC-SHA256 of the token signed with the app secret.
  // Facebook rejects the request if the proof doesn't match, which stops
  // token-swapping attacks even if an access token leaks. Added whenever
  // app credentials are configured; /me alone still verifies the token
  // against Facebook's API (it only returns data for tokens Facebook
  // actually issued, so forged tokens fail with an OAuth error).
  if (appSecret && appSecret !== 'CHANGE_ME') {
    const proof = crypto.createHmac('sha256', appSecret).update(accessToken).digest('hex');
    params.set('appsecret_proof', proof);
  }

  let data;
  try {
    const res = await fetch(`https://graph.facebook.com/me?${params.toString()}`);
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.error) {
      return { error: 'Invalid Facebook access token' };
    }
    data = body;
  } catch (err) {
    return { error: 'Could not verify Facebook token' };
  }

  if (!data.id || !data.email) {
    return { error: 'Facebook account is missing an email address' };
  }

  return { data };
}

// ============================================================
// Apple Sign-In - POST /api/auth/apple
// Accepts Apple identity token from frontend, creates/returns user
// ============================================================
router.post('/apple', async (req, res) => {
  try {
    const { identityToken, name } = req.body;

    if (!identityToken) {
      return res.status(400).json({ message: 'Apple identity token and email required' });
    }

    const { payload, error: appleError } = await verifyAppleIdentityToken(identityToken);
    if (appleError || !payload) {
      return res.status(401).json({ message: appleError || 'Invalid Apple token' });
    }

    // Identity comes ONLY from the verified token. A body-supplied email is
    // never proof of anything: the old `payload.email || email` fallback let a
    // caller holding a valid Apple token for their own Apple ID name any
    // address, match that account below and be handed its session. Apple omits
    // `email` from the identity token on every authorization after the first,
    // so the body value was normally the one in use — a one-request account
    // takeover. Apple reports that it has already verified the address, which
    // is why the claim may be trusted for linking and creation.
    const tokenEmail = typeof payload.email === 'string' && payload.email.trim()
      ? payload.email.trim().toLowerCase()
      : null;

    // Resolve by the token subject first: a returning Apple user has no email
    // claim and must still get a session.
    let user = await User.findOne({ appleId: payload.sub });

    if (!user && tokenEmail) {
      user = await User.findOne({ email: tokenEmail });
      if (user && user.appleId && user.appleId !== payload.sub) {
        return res.status(409).json({ message: 'This email is already linked to a different Apple account' });
      }
    }

    if (user) {
      // Same rule as Google/Facebook: no mutation before the state refusal.
      if (user.deletedAt || isSuspendedRole(user.role)) {
        return res.status(403).json({ message: `Account suspended. Contact ${CONTACT_EMAIL}.` });
      }
      // Link Apple account to existing user if not already linked. Only the
      // token's own verified email may authorise the link.
      if (!user.appleId) {
        if (!tokenEmail || String(user.email).toLowerCase() !== tokenEmail) {
          return res.status(401).json({ message: 'Apple did not confirm this account\'s email address' });
        }
        user.appleId = payload.sub;
        user.authProvider = 'apple';
        user.emailVerified = true;
        await user.save();
      }
    } else {
      if (!tokenEmail) {
        return res.status(401).json({ message: 'Apple did not share an email address. Sign in with email or re-authorize Apple.' });
      }
      // Create new user from Apple
      user = await User.create({
        name: name || (payload.name && (payload.name.firstName || payload.name.lastName) && `${payload.name.firstName || ''} ${payload.name.lastName || ''}`.trim()) || 'Apple User',
        email: tokenEmail,
        appleId: payload.sub,
        authProvider: 'apple',
        emailVerified: true,
      });
    }

    if (isSuspendedRole(user.role)) {
      return res.status(403).json({ message: `Account suspended. Contact ${CONTACT_EMAIL}.` });
    }
    const token = generateToken(user);
    res.json(userResponse(user, token));
  } catch (error) {
    console.error('Apple auth error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// Facebook Login - POST /api/auth/facebook
// Accepts Facebook access token from frontend, creates/returns user
// ============================================================
router.post('/facebook', async (req, res) => {
  try {
    const { accessToken, name, email } = req.body;

    // The verified token carries the account's email, so a client that only
    // holds the access token must still be able to sign in.
    if (!accessToken) {
      return res.status(400).json({ message: 'Facebook access token required' });
    }

    // Verify the token against the Facebook Graph API. The /me endpoint
    // only returns data for tokens Facebook actually issued, so this
    // rejects forged tokens (previous behavior accepted ANY token and
    // minted a fake facebookId — anyone could log in as anyone).
    const { data: userData, error: fbError } = await verifyFacebookToken(accessToken);
    if (fbError || !userData) {
      return res.status(401).json({ message: fbError || 'Invalid Facebook token' });
    }

    const userEmail = String(userData.email || email || '').toLowerCase();
    if (!userEmail) {
      return res.status(400).json({ message: 'Facebook account has no email address' });
    }

    // Check if user exists by facebookId or email
    let user = await User.findOne({
      $or: [
        { facebookId: userData.id },
        { email: userEmail },
      ],
    });

    if (user) {
      // Same rule as Google: no mutation before the account-state refusal.
      if (user.deletedAt || isSuspendedRole(user.role)) {
        return res.status(403).json({ message: `Account suspended. Contact ${CONTACT_EMAIL}.` });
      }
      // Link Facebook account to existing user if not already linked
      if (!user.facebookId) {
        user.facebookId = userData.id;
        user.authProvider = 'facebook';
        user.emailVerified = true;
        await user.save();
      }
    } else {
      // Create new user from Facebook
      user = await User.create({
        name: userData.name || name || userEmail.split('@')[0],
        email: userEmail,
        avatar: (userData.picture && userData.picture.data && userData.picture.data.url) || '',
        facebookId: userData.id,
        authProvider: 'facebook',
        emailVerified: true,
      });
    }

    if (isSuspendedRole(user.role)) {
      return res.status(403).json({ message: `Account suspended. Contact ${CONTACT_EMAIL}.` });
    }
    const token = generateToken(user);
    res.json(userResponse(user, token));
  } catch (error) {
    console.error('Facebook auth error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// POST /api/auth/forgot-password - Send password reset email
// ============================================================
router.post('/forgot-password', async (req, res) => {
  try {
    const { email } = req.body;

    if (!email) {
      return res.status(400).json({ message: 'Email is required' });
    }
    // Hostile-input guard: `.toLowerCase()` on a non-string throws a TypeError
    // -> 500.
    if (typeof email !== 'string') {
      return res.status(400).json({ message: 'A valid email address is required' });
    }

    const user = await User.findOne({ email: email.toLowerCase() });

    // Don't reveal whether user exists. A soft-deleted account is in the same
    // bucket: minting it a reset token would recreate credentials for an
    // account that can no longer authenticate, and the mail would go to the
    // anonymized address anyway.
    if (!user || user.deletedAt) {
      return res.json({ message: 'If an account exists, a password reset email has been sent.' });
    }

    const resetToken = crypto.randomBytes(32).toString('hex');
    user.passwordResetToken = resetToken;
    user.passwordResetExpires = new Date(Date.now() + 60 * 60 * 1000); // 1 hour
    await user.save();

    await sendPasswordResetEmail(user.email, user.name, resetToken);

    res.json({ message: 'If an account exists, a password reset email has been sent.' });
  } catch (error) {
    console.error('Forgot password error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// POST /api/auth/reset-password - Reset password with token
// ============================================================
router.post('/reset-password', async (req, res) => {
  try {
    const { token, password } = req.body;

    if (!token || !password) {
      return res.status(400).json({ message: 'Token and new password are required' });
    }
    // Hostile-input guard: `token` is matched against a String path (a
    // non-string makes Mongoose throw a CastError -> 500) and `password` is
    // hashed by the User pre-save hook (bcrypt throws on a non-string, and
    // `password.length` on a number is undefined so the length check below
    // would silently pass).
    if (typeof token !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ message: 'Token and new password must be strings' });
    }
    if (password.length < 8) {
      return res.status(400).json({ message: 'Password must be at least 8 characters' });
    }
    if (Buffer.byteLength(password, 'utf8') > 72) {
      return res.status(400).json({ message: 'Password must be at most 72 characters' });
    }

    // A reset link copied out of a mail client can carry surrounding
    // whitespace; the token is a hex string, so trimming it can only recover
    // the credential the person was sent.
    const resetToken = token.trim();
    if (!resetToken) {
      return res.status(400).json({ message: 'Invalid or expired reset token' });
    }

    const user = await User.findOne({
      passwordResetToken: resetToken,
      passwordResetExpires: { $gt: new Date() },
      deletedAt: null,
    });

    if (!user) {
      return res.status(400).json({ message: 'Invalid or expired reset token' });
    }

    user.password = password;
    user.passwordResetToken = null;
    user.passwordResetExpires = null;
    // Invalidate every JWT issued before this reset. A stolen/leftover session
    // must not outlive the password it was created with.
    user.tokenVersion = (user.tokenVersion || 0) + 1;
    await user.save();

    res.json({ message: 'Password reset successful. You can now login with your new password.' });
  } catch (error) {
    console.error('Reset password error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// GET /api/auth/me - Get current user
// ============================================================
router.get('/me', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user._id)
      .populate('followers', 'name avatar')
      .populate('following', 'name avatar');

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    res.json({
      _id: user._id,
      name: user.name,
      email: user.email,
      avatar: user.avatar,
      bio: user.bio,
      role: user.role,
      country: user.country,
      currency: user.currency,
      language: user.language,
      phone: user.phone,
      phoneCode: user.phoneCode,
      shippingAddress: user.shippingAddress,
      balance: user.balance,
      payoutMethod: user.payoutMethod,
      stats: user.stats,
      followers: user.followers,
      following: user.following,
      closetName: user.closetName,
      location: user.location,
      emailVerified: user.emailVerified,
      authProvider: user.authProvider,
      googleId: user.googleId,
      isVerified: user.isVerified,
      socialLinks: user.socialLinks,
      store: user.store,
      legalConsent: user.legalConsent,
      ageConfirmed: user.ageConfirmed,
      onboarding: user.onboarding,
      moderation: user.moderation,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// PUT /api/auth/profile - Update profile
// ============================================================
router.put('/profile', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ message: 'User not found' });

    // Trust indicators are server-managed. `isVerified` used to be in this
    // list, which let any account award itself the public "Verified Seller"
    // badge. Verification is granted only through admin badge review.
    if (req.body.isVerified !== undefined) {
      return res.status(400).json({
        message: 'isVerified is managed by TrendDrop verification review and cannot be self-assigned',
      });
    }

    const allowed = ['name', 'bio', 'country', 'currency', 'language', 'phone', 'phoneCode', 'closetName', 'location', 'shippingAddress'];

    // Hostile-input guard. These values are written straight into the schema by
    // the loop below, so a wrong-typed value either throws a CastError ("Cast
    // to string failed for value ...") or stringifies into something the schema
    // then rejects on maxlength (country is max 2 chars) — both used to surface
    // as a 500. Lengths mirror models/User.js exactly.
    const STRING_FIELDS = ['name', 'bio', 'country', 'currency', 'language', 'phone', 'phoneCode', 'closetName', 'location'];
    // Unbounded profile text is stored and replayed on every profile response;
    // these mirror the limits the public profile and UI can actually render.
    const MAX_LENGTH = {
      name: 50,
      bio: 500,
      country: 2,
      currency: 3,
      language: 10,
      phone: 20,
      phoneCode: 8,
      closetName: 50,
      location: 100,
    };
    for (const field of STRING_FIELDS) {
      const value = req.body[field];
      if (value === undefined) continue;
      if (typeof value !== 'string') {
        return res.status(400).json({ message: `${field} must be a string` });
      }
      const max = MAX_LENGTH[field];
      if (max !== undefined && value.trim().length > max) {
        return res.status(400).json({ message: `${field} must be at most ${max} characters` });
      }
      if (field === 'name' && value.trim().length === 0) {
        return res.status(400).json({ message: 'name must not be empty' });
      }
    }

    // Market availability is enforced at registration; profile updates must
    // not let an account move itself into an unapproved jurisdiction.
    if (req.body.country !== undefined) {
      const country = req.body.country.trim().toUpperCase();
      if (!/^[A-Z]{2}$/.test(country)) {
        return res.status(400).json({ message: 'country must be a 2-letter country code' });
      }
      if (!(await isCountryPolicyPublished(country))) {
        return res.status(400).json({
          message: 'TrendDrop is not available in that country yet.',
          code: 'REGION_NOT_SUPPORTED',
        });
      }
      req.body.country = country;
    }

    // A move to another market changes the money the account quotes in, exactly
    // as registration derives the currency from the country. An explicit
    // currency in the same request still wins.
    if (req.body.country !== undefined && req.body.currency === undefined) {
      const derived = countryCurrencyMap[req.body.country];
      if (derived && currencies[derived]) req.body.currency = derived;
    }

    // Only configured ISO currencies can be selected; an unknown code would
    // break every price formatter that reads the currency table.
    if (req.body.currency !== undefined) {
      const currency = req.body.currency.trim().toUpperCase();
      if (!Object.prototype.hasOwnProperty.call(currencies, currency)) {
        return res.status(400).json({ message: 'currency is not supported' });
      }
      req.body.currency = currency;
    }
    if (req.body.shippingAddress !== undefined
      && (req.body.shippingAddress === null
        || typeof req.body.shippingAddress !== 'object'
        || Array.isArray(req.body.shippingAddress))) {
      return res.status(400).json({ message: 'shippingAddress must be an object' });
    }

    // A seller ships from their own address, so the ship-from address is a
    // required, update-only field once it exists. Clearing it is refused;
    // submitting an undeliverable replacement takes the closet offline until a
    // valid address is saved (invalid data must never reach the carrier).
    let shippingUpdate = null;
    if (req.body.shippingAddress !== undefined) {
      const hasCurrent = hasStoredShipFrom(user.shippingAddress || {});
      const merged = mergeShipFrom(user.shippingAddress || {}, req.body.shippingAddress);
      if (req.body.shippingAddress && isShipFromBlank(req.body.shippingAddress) && hasCurrent) {
        return res.status(409).json({
          code: 'SHIP_FROM_ADDRESS_REQUIRED',
          message: 'Your ship-from address cannot be removed. Update it instead.',
        });
      }
      if (hasCurrent && merged.removals.length > 0) {
        return res.status(409).json({
          code: 'SHIP_FROM_ADDRESS_REQUIRED',
          message: 'Your ship-from address cannot be removed. Update it instead.',
          fields: merged.removals,
        });
      }
      if (!isShipFromBlank(req.body.shippingAddress)) {
        const validation = validateShipFrom(merged.address, {
          fallbackCountry: user.country || 'US',
        });
        if (!validation.ok) {
          if (hasCurrent) {
            const flag = await flagSellerForShipFrom(user, {
              reason: INVALID_ADDRESS_REASON,
              detail: validation.errors.map((error) => error.field).join(','),
            });
            return res.status(422).json({
              code: 'SHIP_FROM_ADDRESS_INVALID',
              message: 'That ship-from address is not deliverable. Your listings are hidden until you save a valid address.',
              errors: validation.errors,
              moderation: { status: flag.status },
              listingsHidden: flag.hiddenListings,
            });
          }
          return res.status(400).json({
            code: 'SHIP_FROM_ADDRESS_INVALID',
            message: 'Enter a complete ship-from address.',
            errors: validation.errors,
          });
        }
        shippingUpdate = validation.address;
      }
    }
    // Nested objects are merged (not replaced) below, so they must be plain
    // objects: spreading an array/string would write numeric keys into a typed
    // subdocument and fail casting on save.
    for (const field of ['socialLinks', 'store', 'payoutMethod']) {
      const value = req.body[field];
      if (value === undefined || value === null) continue;
      if (typeof value !== 'object' || Array.isArray(value)) {
        return res.status(400).json({ message: `${field} must be an object` });
      }
    }

    // A profile link is rendered as a real anchor. Only http(s) URLs and bare
    // handles belong there: `javascript:`/`data:` values are stored XSS, and
    // the profile route is the only way they could ever be written.
    if (req.body.socialLinks && typeof req.body.socialLinks === 'object') {
      for (const [key, value] of Object.entries(req.body.socialLinks)) {
        if (typeof value !== 'string') continue;
        const scheme = value.trim().match(/^([a-z][a-z0-9+.-]*):/i);
        if (scheme && !/^https?$/i.test(scheme[1])) {
          return res.status(400).json({
            message: `socialLinks.${key} must be an http(s) link or a handle`,
          });
        }
      }
    }

    // A payout destination that cannot work is money that never arrives. These
    // values are stored exactly as typed and only used at payout time, so an
    // unchecked typo (or a non-address in the PayPal field) surfaced days
    // later as a failed transfer. Validate the merged destination now.
    if (req.body.payoutMethod && typeof req.body.payoutMethod === 'object') {
      const currentPayout = user.payoutMethod?.toObject
        ? user.payoutMethod.toObject()
        : (user.payoutMethod || {});
      const payout = { ...currentPayout, ...req.body.payoutMethod };
      if (!['paypal', 'bank', 'stripe', ''].includes(payout.type)) {
        return res.status(400).json({ message: 'payoutMethod.type must be paypal, bank or stripe' });
      }
      if (payout.type === 'paypal') {
        const paypalEmail = String(payout.paypalEmail || '').trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(paypalEmail) || paypalEmail.length > 254) {
          return res.status(400).json({ message: 'payoutMethod.paypalEmail must be a valid e-mail address' });
        }
      }
      if (payout.type === 'bank') {
        // Account numbers are not always all digits (IBANs and UK sort-code
        // accounts carry letters), but a value with no digits at all can only
        // be a typo: it would fail at the bank after the payout was attempted.
        const accountNumber = String(payout.accountNumber || '').trim();
        const routingNumber = String(payout.routingNumber || '').trim();
        if (!/^[A-Za-z0-9 -]{4,34}$/.test(accountNumber) || !/\d{4}/.test(accountNumber)) {
          return res.status(400).json({
            message: 'payoutMethod.accountNumber must be 4 to 34 characters and include the account digits',
          });
        }
        if (routingNumber && !/^\d{4,9}$/.test(routingNumber)) {
          return res.status(400).json({ message: 'payoutMethod.routingNumber must be 4 to 9 digits' });
        }
      }
    }

    // Every nested value is written into a String subdocument. A nested
    // object/array there used to reach Mongoose and surface as a 500 CastError;
    // it is a client mistake and must be a 400. Lengths mirror models/User.js.
    const NESTED_STRING_FIELDS = {
      socialLinks: {
        keys: ['instagram', 'tiktok', 'pinterest', 'youtube', 'twitter', 'facebook'],
        max: 200,
      },
      store: {
        keys: ['banner', 'logo', 'colorTheme', 'tagline', 'returnPolicy'],
        max: 500,
        limits: { tagline: 200 },
      },
      payoutMethod: {
        keys: ['type', 'paypalEmail', 'bankName', 'accountNumber', 'routingNumber', 'accountHolder'],
        max: 200,
      },
    };
    for (const [field, rule] of Object.entries(NESTED_STRING_FIELDS)) {
      const value = req.body[field];
      if (value === undefined || value === null) continue;
      for (const key of rule.keys) {
        const nested = value[key];
        if (nested === undefined || nested === null) continue;
        if (typeof nested !== 'string') {
          return res.status(400).json({ message: `${field}.${key} must be a string` });
        }
        const max = (rule.limits && rule.limits[key]) || rule.max;
        if (nested.length > max) {
          return res.status(400).json({ message: `${field}.${key} must be at most ${max} characters` });
        }
      }
    }

    allowed.forEach(field => {
      if (field === 'shippingAddress') return;
      if (req.body[field] !== undefined) {
        // Stored text is displayed verbatim; surrounding whitespace is a client
        // artefact, not part of the name/bio/location the person typed.
        user[field] = typeof req.body[field] === 'string'
          ? req.body[field].trim()
          : req.body[field];
      }
    });

    // The wallet and the legal boundary follow the account's market; leaving
    // them on the old market labelled GBP money as USD and recorded consent
    // against the country the person had already left.
    if (req.body.country !== undefined) {
      // A wallet that holds money is denominated in the currency it was earned
      // in. Relabelling the same number as the new market's currency invents
      // (or destroys) value; a market move only re-prices the marketplace.
      const held = user.balance || {};
      const funded = ['available', 'pending', 'reserve']
        .some((key) => Number(held[key]) !== 0)
        // reserveReleaseDate is a subdocument array, so check its length
        // directly rather than Array.isArray.
        || Number(held.reserveReleaseDate?.length || 0) > 0;
      if (user.balance && !funded) user.balance.currency = user.currency;
      const consent = user.legalConsent?.toObject
        ? user.legalConsent.toObject()
        : (user.legalConsent || {});
      user.legalConsent = { ...consent, country: user.country };
    }

    if (shippingUpdate) {
      user.shippingAddress = {
        ...(user.shippingAddress?.toObject ? user.shippingAddress.toObject() : (user.shippingAddress || {})),
        ...shippingUpdate,
      };
      if (!user.onboarding) user.onboarding = {};
      if (!user.onboarding.steps) user.onboarding.steps = {};
      user.onboarding.steps.shippingSetup = { completed: true, completedAt: new Date() };
    }

    // Merge nested objects (socialLinks, store, payoutMethod) instead of replacing
    if (req.body.socialLinks && typeof req.body.socialLinks === 'object') {
      user.socialLinks = { ...(user.socialLinks || {}), ...req.body.socialLinks };
    }
    if (req.body.store && typeof req.body.store === 'object') {
      user.store = { ...(user.store || {}), ...req.body.store };
    }
    if (req.body.payoutMethod && typeof req.body.payoutMethod === 'object') {
      user.payoutMethod = { ...(user.payoutMethod || {}), ...req.body.payoutMethod };
    }

    // A valid replacement clears a ship-from flag and restores the listings it
    // hid. `spam` is reserved for manual review and is never auto-cleared.
    let listingsRestored = 0;
    const canClear = shippingUpdate
      && user.moderation?.status === 'suspicious'
      && [INVALID_ADDRESS_REASON, MISSING_ADDRESS_REASON].includes(user.moderation?.reason);
    if (canClear) {
      const cleared = await clearShipFromFlag(user);
      listingsRestored = cleared.restoredListings;
    } else {
      await user.save();
    }

    const payload = user.toObject ? user.toObject() : user;
    if (listingsRestored > 0) payload.listingsRestored = listingsRestored;
    res.json(payload);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// PUT /api/auth/avatar - Update avatar
// ============================================================
router.put('/avatar', auth, upload.single('avatar'), validateUploadedImages, async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ message: 'No image provided' });
    }

    const { cloudinary } = require('../config/cloudinary');
    const cloudConfigured = process.env.CLOUDINARY_CLOUD_NAME
      && process.env.CLOUDINARY_API_KEY
      && process.env.CLOUDINARY_API_SECRET;
    let avatarUrl;
    if (process.env.NODE_ENV === 'test' || !cloudConfigured) {
      avatarUrl = `test://avatar/${Date.now()}-${req.file.originalname || 'avatar.png'}`;
    } else {
      const b64 = Buffer.from(req.file.buffer).toString('base64');
      const dataURI = `data:${req.file.mimetype};base64,${b64}`;
      const result = await cloudinary.uploader.upload(dataURI, {
        folder: 'trend-drop/avatars',
        transformation: [{ width: 200, height: 200, crop: 'thumb' }],
      });
      avatarUrl = result.secure_url;
    }

    const user = await User.findByIdAndUpdate(
      req.user._id,
      { $set: { avatar: avatarUrl } },
      { new: true }
    );

    res.json(user);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// DELETE /api/auth/account - Delete own account
// ============================================================
router.delete('/account', auth, async (req, res) => {
  try {
    const Listing = require('../models/Listing');
    const PushDevice = require('../models/PushDevice');
    const userId = req.user._id;
    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ message: 'User not found' });

    // Money owed to the seller must be withdrawn before the account can be
    // closed; anonymizing the only payout identity would strand the balance.
    const available = Number(user.balance?.available) || 0;
    const pending = Number(user.balance?.pending) || 0;
    const reserve = Number(user.balance?.reserve) || 0;
    // A negative pending balance is a chargeback receivable (the seller owes
    // the platform). Deleting the account would anonymize the debtor and erase
    // the balance, so it must block deletion just like an unpaid balance.
    if (available > 0 || pending !== 0 || reserve > 0) {
      return res.status(400).json({
        message: pending < 0
          ? 'Your account has an outstanding chargeback balance. Available funds or future sales must clear it before the account can be deleted.'
          : 'Withdraw your available balance and wait for pending sales and the rolling reserve to settle before deleting your account.',
      });
    }

    // Deactivate listings instead of deleting (preserve marketplace integrity)
    await Listing.updateMany({ seller: userId }, { $set: { status: 'deleted', available: false } });
    // Personal, non-historical records have no reason to outlive the account:
    // saved searches, view history, the wishlist and the cart are the person's
    // own data and were retained after deletion.
    const SavedSearch = require('../models/SavedSearch');
    const RecentlyViewed = require('../models/RecentlyViewed');
    const Wishlist = require('../models/Wishlist');
    const Cart = require('../models/Cart');
    await Promise.all([
      SavedSearch.deleteMany({ user: userId }),
      RecentlyViewed.deleteMany({ userId }),
      Wishlist.deleteMany({ user: userId }),
      Cart.deleteMany({ user: userId }),
    ]);
    // Revoke registered push tokens so a deleted account receives no further
    // notifications (and its device identifiers are not retained).
    await PushDevice.deleteMany({ userId });

    // Anonymize rather than hard-delete. Transactions, orders, returns and
    // payouts keep the seller ObjectId, so historical records stay resolvable
    // instead of displaying a null seller forever. All PII and credentials are
    // removed, the deleted marker blocks token auth, and tokenVersion is bumped
    // so any already-issued JWT is rejected immediately.
    await User.updateOne(
      { _id: userId },
      {
        $set: {
          name: 'Deleted User',
          email: `deleted+${userId}@deleted.trenddrop.invalid`,
          password: null,
          avatar: '',
          bio: '',
          phone: '',
          location: '',
          closetName: '',
          socialLinks: {},
          store: {},
          shippingAddress: {},
          payoutMethod: { type: '' },
          // The connected Stripe account is a credential-bearing identifier;
          // an anonymized account must not retain it.
          stripeAccountId: null,
          // Do not leave a deleted account attributed to (and rewardable
          // through) a referrer.
          referralApplied: false,
          referredBy: null,
          googleId: null,
          appleId: null,
          facebookId: null,
          emailVerified: false,
          isVerified: false,
          role: 'user',
          verificationToken: null,
          verificationTokenExpires: null,
          passwordResetToken: null,
          passwordResetExpires: null,
          notifications: [],
          followers: [],
          following: [],
          deletedAt: new Date(),
          'balance.available': 0,
          'balance.pending': 0,
          'balance.reserve': 0,
          'balance.reserveReleaseDate': [],
        },
        $inc: { tokenVersion: 1 },
      },
    );

    // A deleted account must disappear from other people's follow graphs: the
    // ObjectId left behind kept the deleted profile resolvable as a "following"
    // entry and inflated follower counts forever.
    await User.updateMany(
      { $or: [{ followers: userId }, { following: userId }] },
      { $pull: { followers: userId, following: userId } },
    );

    res.json({ message: 'Account deleted' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});


module.exports = router;