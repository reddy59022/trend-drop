/**
 * Seller state required by the listing gate.
 *
 * Publishing a listing now needs finished seller onboarding and a real
 * ship-from address. Tests that exercise catalog/commerce behaviour are not
 * about that gate, so they start their users from a ready seller. Spread this
 * first inside User.create so a test can still override any field.
 */
const SELLER_ONBOARDING_STEPS = ['profileSetup', 'firstListing', 'shippingSetup', 'paymentSetup', 'tipsReview'];

const sellerAddress = () => ({
  fullName: 'Test Seller',
  street1: '9 Seller Rd',
  city: 'Austin',
  state: 'TX',
  postalCode: '78702',
  country: 'US',
  phone: '+15125550101',
});

const sellerOnboarding = () => ({
  completed: true,
  currentStep: SELLER_ONBOARDING_STEPS.length,
  completedAt: new Date(),
  steps: Object.fromEntries(
    SELLER_ONBOARDING_STEPS.map((step) => [step, { completed: true, completedAt: new Date() }]),
  ),
});

const sellerReadyFields = (overrides = {}) => ({
  shippingAddress: sellerAddress(),
  onboarding: sellerOnboarding(),
  ...overrides,
});

module.exports = { SELLER_ONBOARDING_STEPS, sellerAddress, sellerOnboarding, sellerReadyFields };
