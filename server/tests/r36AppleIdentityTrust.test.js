/**
 * R36 — Apple Sign-In must derive identity ONLY from the verified identity
 * token.
 *
 * Proven defects on the previous code (server/routes/auth.js):
 *   const userEmail = payload.email || email;   // `email` is req.body, unverified
 * Apple omits `email` from the identity token on every authorization after the
 * first one, so `payload.email` is normally absent and the body value wins.
 * An attacker who holds a valid Apple token for their own Apple ID could POST
 * `{ identityToken, email: "victim@example.com" }`, match the victim's
 * email/password account, have the attacker's appleId written onto it, and
 * receive a JWT for the victim — full account takeover.
 *
 * The second defect is the mirror image for legitimate users: the route
 * hard-requires a body `email`, so a returning Apple user (token has `sub`
 * only) got 400 instead of a session.
 */
const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../server.js');
const User = require('../models/User');

const victimEmail = 'r36_victim@test.com';
const linkedEmail = 'r36_linked@test.com';

let victim;

beforeAll(async () => {
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/trend-drop-test');
  }
  victim = await User.create({
    name: 'R36 Victim',
    email: victimEmail,
    password: 'password123',
    emailVerified: true,
    authProvider: 'email',
    country: 'US',
    currency: 'USD',
  });
});

afterAll(async () => {
  await User.deleteMany({ email: { $in: [victimEmail, linkedEmail] } });
  await User.deleteMany({ appleId: { $in: ['r36_attacker_sub', 'r36_linked_sub'] } });
});

describe('R36 Apple identity trust', () => {
  test('R36.1 a token without an email claim cannot take over an existing email/password account', async () => {
    const identityToken = global.testJwt.signAppleIdentityToken({ sub: 'r36_attacker_sub' });

    const res = await request(app)
      .post('/api/auth/apple')
      .send({ identityToken, email: victimEmail });

    // The body email proves nothing, so this must be refused.
    expect(res.status).toBe(401);
    expect(res.body.token).toBeUndefined();

    const fresh = await User.findById(victim._id);
    expect(fresh.appleId ?? null).toBeNull();
    expect(fresh.authProvider).toBe('email');
    // The victim's password still works — the account was not converted.
    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: victimEmail, password: 'password123' });
    expect(login.status).toBe(200);
  });

  test('R36.2 an unknown Apple subject cannot create an account from a body-supplied email', async () => {
    const identityToken = global.testJwt.signAppleIdentityToken({ sub: 'r36_attacker_sub2' });
    const res = await request(app)
      .post('/api/auth/apple')
      .send({ identityToken, email: 'r36_squatter@test.com' });

    expect(res.status).toBe(401);
    expect(await User.findOne({ email: 'r36_squatter@test.com' })).toBeNull();
  });

  test('R36.3 first sign-in uses the email claim from the verified token', async () => {
    const identityToken = global.testJwt.signAppleIdentityToken({
      sub: 'r36_linked_sub',
      email: linkedEmail,
    });
    const res = await request(app)
      .post('/api/auth/apple')
      .send({ identityToken, name: 'R36 Apple' });

    expect(res.status).toBe(200);
    expect(res.body.token).toBeTruthy();
    const created = await User.findOne({ appleId: 'r36_linked_sub' });
    expect(created).toBeTruthy();
    expect(created.email).toBe(linkedEmail);
  });

  test('R36.4 a returning Apple user resolves by token subject when Apple omits the email', async () => {
    const identityToken = global.testJwt.signAppleIdentityToken({ sub: 'r36_linked_sub' });
    const res = await request(app).post('/api/auth/apple').send({ identityToken });

    expect(res.status).toBe(200);
    expect(res.body.token).toBeTruthy();
    const user = await User.findOne({ appleId: 'r36_linked_sub' });
    expect(String(res.body.user._id)).toBe(String(user._id));
  });
});
