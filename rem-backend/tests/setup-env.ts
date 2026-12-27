// Tests sign and verify tokens with their own secret; production must set a real one.
process.env.JWT_SECRET = 'test-secret-that-is-long-enough-for-hs256-0001';

// The Stripe client refuses to be created without a key. No test calls Stripe.
process.env.STRIPE_SECRET_KEY = 'sk_test_dummy';
