const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const { auth } = require('../middleware/auth');
const User = require('../models/User');
const LegalAcceptance = require('../models/LegalAcceptance');
const JurisdictionPolicyPack = require('../models/JurisdictionPolicyPack');
const { getDocument, getPublicDocuments, getCountryPolicy, CURRENT_VERSIONS, requiredConsentTypes } = require('../config/legal');
const { getRequiredLanguages } = require('../config/jurisdictions');

// Express 4 does not catch a rejected promise from an async handler: an await
// that rejects used to leave the request open until the client timed out, with
// no response at all. Every handler here answers 500 explicitly instead.
const FAILED = 'Legal documents are temporarily unavailable. Please try again.';

// A published pack document may carry no human title (the admin template
// stores only `content.sections`), so fall back to the reviewed registry
// title rather than exposing the raw slug ("terms") as the page heading.
const documentTitle = (doc, translation) =>
  translation?.content?.title || doc.content?.title || getDocument(doc.type)?.title || doc.type;

router.get('/documents', async (req, res) => {
  try {
    const country = String(req.query.country || '').toUpperCase() || null;
    const language = String(req.query.language || '').toLowerCase() || getRequiredLanguages(country)[0];
    const pack = country ? await JurisdictionPolicyPack.findOne({ country, status: 'published' }).lean() : null;
    const baseline = getCountryPolicy(country);
    const countryPolicy = pack ? { status: 'approved', governingLaw: pack.governingLaw, arbitration: pack.disputeResolution, version: pack.version, language, requiredLanguages: pack.requiredLanguages, mandatoryRightsSummary: pack.mandatoryRightsSummary } : baseline;
    // A pack may publish only SOME document types and leave the rest to the
    // platform baseline. Building `versions` from the pack alone made the
    // client believe the omitted documents had no version at all, so the
    // baseline is merged under the pack's own entries.
    const versions = pack
      ? { ...CURRENT_VERSIONS, ...Object.fromEntries(pack.documents.map((doc) => [doc.type, doc.version])) }
      : CURRENT_VERSIONS;
    res.json({ documents: pack ? pack.documents.map((doc) => { const translation = doc.translations?.find((item) => item.language === language); return { type: doc.type, version: doc.version, title: documentTitle(doc, translation), language, localized: Boolean(translation), content: translation?.content || doc.content }; }) : getPublicDocuments(), versions, country, language, countryPolicy });
  } catch (error) {
    console.error('Legal documents failed:', error.message);
    res.status(500).json({ message: FAILED });
  }
});

router.get('/documents/:type', async (req, res) => {
  try {
    const country = String(req.query.country || '').toUpperCase() || null;
    const language = String(req.query.language || '').toLowerCase() || getRequiredLanguages(country)[0];
    const pack = country ? await JurisdictionPolicyPack.findOne({ country, status: 'published' }).lean() : null;
    const override = pack?.documents?.find((doc) => doc.type === req.params.type);
    if (override) {
      const translation = override.translations?.find((item) => item.language === language);
      return res.json({ document: { type: override.type, version: override.version, title: documentTitle(override, translation), language, localized: Boolean(translation), content: translation?.content || override.content, entity: require('../config/legal').ENTITY }, countryPolicy: { status: 'approved', version: pack.version, language, requiredLanguages: pack.requiredLanguages, governingLaw: pack.governingLaw, arbitration: pack.disputeResolution, mandatoryRightsSummary: pack.mandatoryRightsSummary } });
    }
    const document = getDocument(req.params.type);
    if (!document) return res.status(404).json({ message: 'Legal document not found' });
    res.json({ document, countryPolicy: getCountryPolicy(country) });
  } catch (error) {
    console.error('Legal document failed:', error.message);
    res.status(500).json({ message: FAILED });
  }
});

router.get('/consent-status', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select('country legalConsent ageConfirmed');
    if (!user) return res.status(404).json({ message: 'User not found' });
    const consent = user.legalConsent || {};
    const current = {
      terms: consent.termsVersion === CURRENT_VERSIONS.terms,
      privacy: consent.privacyVersion === CURRENT_VERSIONS.privacy,
      // Seller onboarding refuses with 428 until the seller agreement is
      // accepted, so a status that omitted it reported a fully up-to-date
      // account for someone who still has to sign it.
      seller: consent.sellerVersion === CURRENT_VERSIONS.seller,
    };
    res.json({
      current,
      requiredConsentTypes,
      needsSellerConsent: !current.seller,
      // The seller agreement gates selling, not buying: buyers stay current.
      needsReconsent: !current.terms || !current.privacy || user.ageConfirmed !== true,
      versions: CURRENT_VERSIONS,
      countryPolicy: getCountryPolicy(user.country),
    });
  } catch (error) {
    console.error('Legal consent status failed:', error.message);
    res.status(500).json({ message: 'Consent status is temporarily unavailable. Please try again.' });
  }
});

router.post('/accept', auth, async (req, res) => {
  try {
    const { termsVersion, privacyVersion, buyerVersion, sellerVersion, ageConfirmed } = req.body || {};
    if (termsVersion !== CURRENT_VERSIONS.terms || privacyVersion !== CURRENT_VERSIONS.privacy || ageConfirmed !== true) {
      return res.status(400).json({ message: 'Current Terms and Privacy versions plus age confirmation are required.', code: 'LEGAL_CONSENT_REQUIRED', versions: CURRENT_VERSIONS });
    }
    // The buyer/seller versions are stored as evidence of what this account was
    // shown. Accepting an arbitrary string recorded consent to a document that
    // does not exist, and a non-string reached a String schema path and threw a
    // CastError (500). Only the current release of each optional document, or
    // an explicit absence, is accepted.
    const optionalVersion = (value, key) => {
      if (value === undefined || value === null || value === '') return { version: null };
      if (typeof value !== 'string') return { error: `${key}Version must be a string` };
      const version = value.trim();
      if (!version || version.length > 40) return { error: `${key}Version must be 1-40 characters` };
      if (version !== CURRENT_VERSIONS[key]) {
        return { error: `${key}Version must be the current version (${CURRENT_VERSIONS[key]})` };
      }
      return { version };
    };
    const buyer = optionalVersion(buyerVersion, 'buyer');
    if (buyer.error) {
      return res.status(400).json({ message: buyer.error, code: 'LEGAL_VERSION_MISMATCH', versions: CURRENT_VERSIONS });
    }
    const seller = optionalVersion(sellerVersion, 'seller');
    if (seller.error) {
      return res.status(400).json({ message: seller.error, code: 'LEGAL_VERSION_MISMATCH', versions: CURRENT_VERSIONS });
    }
    const user = await User.findById(req.user._id).select('country');
    if (!user) return res.status(404).json({ message: 'User not found' });
    const acceptedAt = new Date();
    // One atomic update rather than read-modify-save: two tabs accepting the
    // same release at once must not turn the second one into a stale write.
    await User.updateOne(
      { _id: user._id },
      {
        $set: {
          legalConsent: { termsVersion, privacyVersion, buyerVersion: buyer.version, sellerVersion: seller.version, acceptedAt, country: user.country },
          ageConfirmed: true,
        },
      },
    );
    // The consent above is already recorded and authoritative. A failed audit
    // insert used to turn that into a 500, telling the buyer nothing was saved
    // (so they retried and stacked duplicate acceptances) while their account
    // said the opposite. The evidence write is best effort and reported.
    let evidenceRecorded = true;
    try {
      await LegalAcceptance.create({
        user: user._id,
        country: user.country || 'US',
        documents: [
          { type: 'terms', version: termsVersion },
          { type: 'privacy', version: privacyVersion },
          ...(buyer.version ? [{ type: 'buyer', version: buyer.version }] : []),
          ...(seller.version ? [{ type: 'seller', version: seller.version }] : []),
        ],
        purpose: 'reconsent',
        acceptedAt,
        ipHash: crypto.createHash('sha256').update(String(req.ip || '')).digest('hex'),
        userAgent: String(req.get('user-agent') || '').slice(0, 500),
      });
    } catch (evidenceError) {
      evidenceRecorded = false;
      console.error('Legal acceptance evidence write failed:', evidenceError.message);
    }
    res.json({ accepted: true, evidenceRecorded, versions: CURRENT_VERSIONS, acceptedAt });
  } catch (error) {
    console.error('Legal consent accept failed:', error.message);
    res.status(500).json({ message: 'Could not record your acceptance. Please try again.' });
  }
});

module.exports = router;
