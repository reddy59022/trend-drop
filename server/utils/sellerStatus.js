/**
 * One truthful seller-status summary.
 *
 * The seller dashboard, the onboarding page, the KYC page and the publishing
 * gate each knew a different part of "can this account sell right now". This
 * module composes the parts from the SAME functions those gates use, so a chip
 * on the profile can never disagree with what the server enforces:
 *
 *   · readiness  → evaluateSellerReadiness (the middleware behind publishing)
 *   · probation  → PROBATION_ORDER_LIMIT / ISSUE_RATE_* (the trust escalation)
 *   · documents  → SellerVerification (required when the account is on hold)
 *
 * It is a pure function of the data passed in: the route reads live rows on
 * every request, so no stored flag can go stale.
 */
const { evaluateSellerReadiness, REQUIRED_ONBOARDING_STEPS } = require('./sellerReadiness');
const {
  PROBATION_ORDER_LIMIT,
  ISSUE_RATE_ORDER_LIMIT,
  ISSUE_RATE_THRESHOLD,
} = require('./sellerProbation');

const REQUIRED_DOCUMENT_KINDS = ['government_id', 'selfie'];

// Same order the onboarding page shows, so step numbering never disagrees.
const STEPS = [
  { key: 'profileSetup', label: 'Profile setup', required: true },
  { key: 'firstListing', label: 'First listing', required: false },
  { key: 'identityVerification', label: 'Identity verification', required: false },
  { key: 'shippingSetup', label: 'Shipping setup', required: true },
  { key: 'paymentSetup', label: 'Payment setup', required: true },
  { key: 'tipsReview', label: 'Seller tips', required: true },
];

// Progress matches GET /api/users/me/onboarding/progress (five core steps).
const PROGRESS_STEPS = ['profileSetup', 'firstListing', 'shippingSetup', 'paymentSetup', 'tipsReview'];

const REVIEW_STATUSES = ['suspicious', 'spam'];

const verificationSummary = (verification, underReview) => {
  const documents = Array.isArray(verification?.documents) ? verification.documents : [];
  const uploadedKinds = new Set(documents.map((doc) => doc.kind));
  const missingDocuments = REQUIRED_DOCUMENT_KINDS.filter((kind) => !uploadedKinds.has(kind));
  return {
    status: verification?.status || 'not_submitted',
    submittedAt: verification?.submittedAt || null,
    reviewedAt: verification?.reviewedAt || null,
    rejectionReason: verification?.rejectionReason || '',
    documentsUploaded: documents.length,
    documentsRequired: REQUIRED_DOCUMENT_KINDS,
    missingDocuments,
    documentsComplete: missingDocuments.length === 0,
    // Documents gate selling only through reinstatement: an account on trust
    // hold cannot come back without them.
    requiredForSelling: Boolean(underReview),
  };
};

const buildSellerStatus = ({ user, verification = null, ordersReceived = 0, hiddenListings = 0 } = {}) => {
  const readiness = evaluateSellerReadiness(user || null);
  const moderation = user?.moderation || {};
  const underReview = REVIEW_STATUSES.includes(moderation.status) || Boolean(moderation.requiresAdminReview);
  const suspended = moderation.status === 'spam' || user?.role === 'suspended';
  const verificationStatus = verification?.status || 'not_submitted';
  const documentsSubmitted = ['pending', 'approved'].includes(verificationStatus);
  const orders = Number.isFinite(Number(ordersReceived)) ? Math.max(0, Number(ordersReceived)) : 0;

  const steps = user?.onboarding?.steps || {};
  const stepRows = STEPS.map((step) => ({
    ...step,
    completed: step.key === 'identityVerification'
      ? documentsSubmitted || Boolean(steps.identityVerification?.completed)
      : Boolean(steps[step.key]?.completed),
  }));

  const completedCore = PROGRESS_STEPS.filter((key) => steps[key]?.completed).length;
  const progress = user?.onboarding?.completed
    ? 100
    : Math.min(100, Math.round((completedCore / PROGRESS_STEPS.length) * 100));
  const requiredComplete = REQUIRED_ONBOARDING_STEPS.every((key) => steps[key]?.completed);

  const state = suspended
    ? 'suspended'
    : underReview
      ? 'under_review'
      : readiness.ready
        ? 'ready'
        : 'setup_incomplete';

  const severity = state === 'ready' ? 'success' : state === 'setup_incomplete' ? 'warning' : 'danger';
  const label = {
    ready: 'Ready to sell',
    setup_incomplete: 'Setup incomplete',
    under_review: 'Under review',
    suspended: 'Suspended',
  }[state];

  const issueCount = Array.isArray(moderation.issueEvidence) ? moderation.issueEvidence.length : 0;

  let visibilityNotice;
  if (state === 'ready') {
    visibilityNotice = 'Your listings are visible to buyers.';
  } else if (state === 'under_review') {
    visibilityNotice = 'Buyers cannot see your listings while your account is under trust review. Upload the requested identity documents and request reinstatement to be reviewed.';
  } else if (state === 'suspended') {
    visibilityNotice = 'Buyers cannot see your listings: your account is suspended. Contact support if you believe this is a mistake.';
  } else {
    visibilityNotice = 'Buyers cannot see your listings until seller onboarding and your ship-from address are complete.';
  }

  return {
    state,
    severity,
    label,
    canSell: readiness.ready,
    listingsVisible: readiness.ready && hiddenListings === 0,
    visibilityNotice,
    blockers: readiness.issues,
    onboarding: {
      completed: Boolean(user?.onboarding?.completed),
      progress,
      requiredComplete,
      requiredSteps: REQUIRED_ONBOARDING_STEPS,
      steps: stepRows,
      completedAt: user?.onboarding?.completedAt || null,
      currentStep: user?.onboarding?.currentStep || 0,
    },
    verification: verificationSummary(verification, underReview),
    probation: {
      active: orders <= PROBATION_ORDER_LIMIT,
      ordersReceived: orders,
      orderLimit: PROBATION_ORDER_LIMIT,
      remainingOrders: Math.max(0, PROBATION_ORDER_LIMIT - orders),
      issueCount,
      issueThreshold: ISSUE_RATE_THRESHOLD,
      issueWindow: ISSUE_RATE_ORDER_LIMIT,
      remainingIssues: Math.max(0, ISSUE_RATE_THRESHOLD - issueCount),
      underReview,
      reviewState: moderation.review?.state || 'none',
      reviewOrderNumber: moderation.review?.orderNumber || 0,
      flaggedAt: moderation.flaggedAt || null,
    },
    moderation: {
      status: moderation.status || 'clear',
      requiresAdminReview: Boolean(moderation.requiresAdminReview),
      autoFlagged: Boolean(moderation.autoFlagged),
    },
    hiddenListings,
  };
};

module.exports = {
  REQUIRED_DOCUMENT_KINDS,
  STEPS,
  buildSellerStatus,
};
