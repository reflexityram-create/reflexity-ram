const { held, unavailable, recoveryHeld, signedIn } = require('../middleware/incident');
const express = require('express');
const { generateState, buildGoogleAuthUrl, exchangeCodeForTokens, getGoogleUserInfo } = require('../utils/googleOAuth');
const crypto = require('crypto');

// One-time tokens (email verification, password reset) are stored HASHED.
// A database leak then exposes only sha256 digests — useless for account
// takeover — while the raw token lives solely in the email we send.
const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');
const { body } = require('express-validator');
const User = require('../models/User');
const { validate } = require('../middleware/validate');
const {
  generateAccessToken,
  setAuthCookie,
  clearAuthCookie,
  authenticate,
} = require('../middleware/auth');
const {
  sendVerificationEmail,
  sendPasswordResetEmail,
} = require('../utils/email');
const { assertPermanentEmail } = require('../utils/disposableEmail');
const { mergeGuestCartForUser } = require('../utils/guestCartMerge');
const { validGuestSessionId } = require('../utils/guestSession');

const router = express.Router();
const bcryptPasswordBytes = (value) => {
  if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > 72) {
    throw new Error('Password must be at most 72 UTF-8 bytes');
  }
  return true;
};

const OAUTH_PURPOSES = new Set(['general', 'admin']);

function oauthStateCookie(state, purpose, secret = process.env.JWT_SECRET) {
  const payload = Buffer.from(JSON.stringify({ state, purpose }), 'utf8').toString('base64url');
  const signature = crypto.createHmac('sha256', secret || '').update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function readOauthStateCookie(value, secret = process.env.JWT_SECRET) {
  if (typeof value !== 'string') return null;
  const [payload, signature, extra] = value.split('.');
  if (!payload || !signature || extra) return null;
  const expected = crypto.createHmac('sha256', secret || '').update(payload).digest('base64url');
  const actualBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  if (actualBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(actualBuffer, expectedBuffer)) return null;
  try {
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (typeof decoded?.state !== 'string' || !OAUTH_PURPOSES.has(decoded.purpose)) return null;
    return decoded;
  } catch {
    return null;
  }
}

async function resolveGoogleUser(profile, purpose, { UserModel = User, now = () => new Date(), isHeld = () => false } = {}) {
  const email = typeof profile?.email === 'string' ? profile.email.toLowerCase() : '';
  if (!email || typeof profile?.id !== 'string' || !profile.id) return null;
  // Google reports whether it has verified this address. An unverified one must not be matched to (or create) an account that is looked up by email.
  if (profile.verified_email === false || profile.email_verified === false) return null;
  const identityFilter = { $or: [{ googleId: profile.id }, { email }] };

  if (purpose === 'admin') {
    const user = await UserModel.findOne({ ...identityFilter, role: 'admin', isActive: true });
    if (!user || (user.googleId && user.googleId !== profile.id) || isHeld(user._id, user.role)) return null;
    if (!user.googleId) user.googleId = profile.id;
    if (!user.avatar && profile.picture) user.avatar = profile.picture;
    if (!user.isEmailVerified) user.isEmailVerified = true;
    user.lastLoginAt = now();
    await user.save({ validateBeforeSave: false });
    return user;
  }

  let user = await UserModel.findOne(identityFilter);
  if (user) {
    if (isHeld(user._id, user.role)) return null;
    // Google has just shown that this person owns the address. A password account that holds it without ever confirming it may
    // have been registered by someone else ahead of time (signup logs the registrant in at once), so what that registration holds
    // ends here: its password, its pending link and reset tokens, the sessions already issued, and the addresses it saved
    // (a planted default shipping address). An admin account is made by the owner, never by signup, and is left alone.
    if (!user.isEmailVerified && user.role !== 'admin') {
      user.password = undefined;
      user.emailVerificationToken = undefined;
      user.emailVerificationExpires = undefined;
      user.passwordResetToken = undefined;
      user.passwordResetExpires = undefined;
      user.authVersion = (user.authVersion || 0) + 1;
      user.addresses = [];
      user.defaultAddress = undefined;
    }
    if (!user.googleId) user.googleId = profile.id;
    if (!user.avatar && profile.picture) user.avatar = profile.picture;
    if (!user.isEmailVerified) user.isEmailVerified = true;
    user.lastLoginAt = now();
    await user.save({ validateBeforeSave: false });
  } else {
    const nameParts = (profile.name || '').split(' ').filter(Boolean);
    user = await UserModel.create({
      email,
      googleId: profile.id,
      firstName: profile.given_name || nameParts[0] || 'User',
      lastName: profile.family_name || nameParts.slice(1).join(' ') || '—',
      avatar: profile.picture || null,
      isEmailVerified: true,
      isActive: true,
      lastLoginAt: now(),
    });
  }
  return user?.isActive ? user : null;
}

// ─── POST /api/auth/signup ─────────────────────────────────────────────────────
router.post(
  '/signup',
  [
    body('email').isEmail().normalizeEmail().withMessage('Valid email required'),
    body('password')
      .isLength({ min: 8, max: 72 })
      .withMessage('Password must be between 8 and 72 characters')
      .custom(bcryptPasswordBytes)
      .matches(/[A-Z]/).withMessage('Password must contain at least one uppercase letter')
      .matches(/[0-9]/).withMessage('Password must contain at least one number'),
    body('firstName').trim().notEmpty().withMessage('First name required').isLength({ max: 50 }),
    body('lastName').trim().notEmpty().withMessage('Last name required').isLength({ max: 50 }),
  ],
  validate,
  async (req, res) => {
    try {
      const { email, password, firstName, lastName } = req.body;

      assertPermanentEmail(email);

      const existing = await User.findOne({ email });
      if (existing) {
        return res.status(409).json({ error: 'An account with this email already exists' });
      }

      // Generate verification token
      const verificationToken = crypto.randomBytes(32).toString('hex');
      const verificationExpires = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24h

      const user = await User.create({
        email,
        password,
        firstName,
        lastName,
        emailVerificationToken: hashToken(verificationToken),
        emailVerificationExpires: verificationExpires,
      });

      const sessionId = validGuestSessionId(req.body.sessionId) || validGuestSessionId(req.cookies?.cartSessionId);
      await mergeGuestCartForUser(user._id, sessionId);

      // Send verification email (non-blocking)
      try {
        await sendVerificationEmail({
          email: user.email,
          firstName: user.firstName,
          token: verificationToken,
        });
      } catch (emailErr) {
        console.error('Verification email failed:', emailErr.message);
      }

      const token = generateAccessToken(user._id, user.authVersion);
      setAuthCookie(res, token);
      signedIn(req, user._id, user.role);

      res.status(201).json({
        message: 'Account created. Please check your email to verify your account.',
        token,
        user: {
          id: user._id,
          email: user.email,
          firstName: user.firstName,
          lastName: user.lastName,
          role: user.role,
          isEmailVerified: user.isEmailVerified,
        },
      });
    } catch (err) {
      if (err.code === 'DISPOSABLE_EMAIL_BLOCKED') {
        return res.status(err.statusCode || 400).json({ error: err.message, code: err.code });
      }
      console.error('Signup error:', err);
      res.status(500).json({ error: 'Failed to create account' });
    }
  }
);

// ─── POST /api/auth/login ──────────────────────────────────────────────────────
router.post(
  '/login',
  [
    body('email').isEmail().normalizeEmail().withMessage('Valid email required'),
    body('password')
      .isString()
      .notEmpty().withMessage('Password required')
      .isLength({ max: 256 }).withMessage('Password is too long'),
  ],
  validate,
  async (req, res) => {
    try {
      const { email, password } = req.body;

      const user = await User.findOne({ email }).select('+password +googleId');
      if (!user) {
        return res.status(401).json({ error: 'Invalid email or password' });
      }
      // Account exists but was created via Google (no password set). Tell the
      // user to use the Google button instead of failing generically.
      if (!user.password) {
        if (user.googleId) {
          return res.status(401).json({
            error: 'This account uses Google sign-in. Please continue with Google.',
          });
        }
        return res.status(401).json({ error: 'Invalid email or password' });
      }

      if (!user.isActive) {
        return res.status(403).json({ error: 'Account has been deactivated' });
      }

      const isMatch = await user.comparePassword(password);
      if (!isMatch) {
        return res.status(401).json({ error: 'Invalid email or password' });
      }

      // Update last login
      if (held(req, user._id, null, user.role)) return unavailable(res);
      user.lastLoginAt = new Date();
      await user.save({ validateBeforeSave: false });

      const sessionId = validGuestSessionId(req.body.sessionId) || validGuestSessionId(req.cookies?.cartSessionId);
      await mergeGuestCartForUser(user._id, sessionId);

      const token = generateAccessToken(user._id, user.authVersion);
      setAuthCookie(res, token);
      signedIn(req, user._id, user.role);

      res.json({
        message: 'Logged in successfully',
        token,
        user: {
          id: user._id,
          email: user.email,
          firstName: user.firstName,
          lastName: user.lastName,
          role: user.role,
          isEmailVerified: user.isEmailVerified,
          avatar: user.avatar,
        },
      });
    } catch (err) {
      console.error('Login error:', err);
      res.status(500).json({ error: 'Login failed' });
    }
  }
);

// ─── POST /api/auth/logout ─────────────────────────────────────────────────────
router.post('/logout', (req, res) => {
  clearAuthCookie(res);
  res.json({ message: 'Logged out successfully' });
});

// ─── GET /api/auth/me ──────────────────────────────────────────────────────────
router.get('/me', authenticate, async (req, res) => {
  // The account page hides "Change password" for Google-only accounts, which
  // have no password to change. The password itself never leaves the server.
  const hasPassword = Boolean(await User.exists({ _id: req.user._id, password: { $exists: true, $nin: [null, ''] } }));
  res.json({ user: { ...req.user.toJSON(), hasPassword } });
});

// ─── POST /api/auth/verify-email ──────────────────────────────────────────────
router.post(
  '/verify-email',
  [body('token').matches(/^[a-f0-9]{64}$/i).withMessage('Invalid verification token')],
  validate,
  async (req, res) => {
  try {
    const { token } = req.body;
    if (!token) return res.status(400).json({ error: 'Token required' });

    const user = await User.findOne({
      emailVerificationToken: hashToken(token),
      emailVerificationExpires: { $gt: new Date() },
    }).select('+emailVerificationToken +emailVerificationExpires');

    if (!user) {
      return res.status(400).json({ error: 'Invalid or expired verification token' });
    }

    if (held(req, user._id, null, user.role)) return unavailable(res);
    user.isEmailVerified = true;
    user.emailVerificationToken = undefined;
    user.emailVerificationExpires = undefined;
    await user.save({ validateBeforeSave: false });

    res.json({ message: 'Email verified successfully' });
  } catch (err) {
    console.error('Email verify error:', err);
    res.status(500).json({ error: 'Verification failed' });
  }
  },
);

// ─── POST /api/auth/resend-verification ───────────────────────────────────────
router.post('/resend-verification', authenticate, async (req, res) => {
  try {
    if (req.user.isEmailVerified) {
      return res.status(400).json({ error: 'Email already verified' });
    }

    const verificationToken = crypto.randomBytes(32).toString('hex');
    const verificationExpires = new Date(Date.now() + 24 * 60 * 60 * 1000);

    await User.findByIdAndUpdate(req.user._id, {
      emailVerificationToken: hashToken(verificationToken),
      emailVerificationExpires: verificationExpires,
    });

    await sendVerificationEmail({
      email: req.user.email,
      firstName: req.user.firstName,
      token: verificationToken,
    });

    res.json({ message: 'Verification email sent' });
  } catch (err) {
    console.error('Resend verification error:', err);
    res.status(500).json({ error: 'Failed to send verification email' });
  }
});

// ─── POST /api/auth/forgot-password ───────────────────────────────────────────
router.post(
  '/forgot-password',
  [body('email').isEmail().normalizeEmail().withMessage('Valid email required')],
  validate,
  async (req, res) => {
    try {
      const { email } = req.body;
      const user = await User.findOne({ email });

      // Never identify an unverified recovery request as the account holder.
      if (!user || recoveryHeld(req, user._id, user.role)) {
        return res.json({ message: 'If an account exists, a reset email has been sent.' });
      }

      const resetToken = crypto.randomBytes(32).toString('hex');
      const resetExpires = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

      await User.findByIdAndUpdate(user._id, {
        passwordResetToken: hashToken(resetToken),
        passwordResetExpires: resetExpires,
      });

      try {
        await sendPasswordResetEmail({
          email: user.email,
          firstName: user.firstName,
          token: resetToken,
        });
      } catch (emailErr) {
        // Log full error so you can see what's wrong in server logs
        console.error('Password reset email failed:', emailErr.message, emailErr);
      }

      res.json({ message: 'If an account exists, a reset email has been sent.' });
    } catch (err) {
      console.error('Forgot password error:', err);
      res.status(500).json({ error: 'Failed to process request' });
    }
  }
);

// ─── POST /api/auth/reset-password ────────────────────────────────────────────
router.post(
  '/reset-password',
  [
    body('token').matches(/^[a-f0-9]{64}$/i).withMessage('Invalid reset token'),
    body('password')
      .isLength({ min: 8, max: 72 })
      .withMessage('Password must be between 8 and 72 characters')
      .custom(bcryptPasswordBytes)
      .matches(/[A-Z]/).withMessage('Must contain uppercase letter')
      .matches(/[0-9]/).withMessage('Must contain a number'),
  ],
  validate,
  async (req, res) => {
    try {
      const { token, password } = req.body;

      const user = await User.findOne({
        passwordResetToken: hashToken(token),
        passwordResetExpires: { $gt: new Date() },
      }).select('+passwordResetToken +passwordResetExpires');

      if (!user) {
        return res.status(400).json({ error: 'Invalid or expired reset token' });
      }

      if (held(req, user._id, null, user.role)) return unavailable(res);
      user.password = password;
      user.authVersion = (user.authVersion || 0) + 1;
      user.passwordResetToken = undefined;
      user.passwordResetExpires = undefined;
      await user.save();

      clearAuthCookie(res);
      res.json({ message: 'Password reset successfully. Please log in.' });
    } catch (err) {
      console.error('Reset password error:', err);
      res.status(500).json({ error: 'Failed to reset password' });
    }
  }
);

// ─── PATCH /api/auth/profile ───────────────────────────────────────────────────
router.patch(
  '/profile',
  authenticate,
  [
    body('firstName').optional().trim().notEmpty().isLength({ max: 50 }),
    body('lastName').optional().trim().notEmpty().isLength({ max: 50 }),
    body('phone').optional().trim().isLength({ max: 40 }).withMessage('Phone number is too long'),
    body('defaultAddress').optional().isObject().withMessage('Default address must be an object'),
  ],
  validate,
  async (req, res) => {
    try {
      const { firstName, lastName, phone, defaultAddress } = req.body;
      const updates = {};
      if (firstName) updates.firstName = firstName;
      if (lastName) updates.lastName = lastName;
      if (phone !== undefined) updates.phone = phone;
      if (defaultAddress) {
        const limits = { firstName: 50, lastName: 50, line1: 120, line2: 120, city: 80, state: 80, zip: 20, country: 2, phone: 40 };
        const address = {};
        for (const [field, value] of Object.entries(defaultAddress)) {
          if (!Object.prototype.hasOwnProperty.call(limits, field)) continue;
          if (typeof value !== 'string' || value.trim().length > limits[field]) {
            return res.status(400).json({ error: `Invalid default address ${field}` });
          }
          address[field] = value.trim();
        }
        updates.defaultAddress = address;
      }

      const user = await User.findByIdAndUpdate(req.user._id, updates, {
        returnDocument: 'after',
        runValidators: true,
      });

      if (!user) return res.status(404).json({ error: 'User not found' });

      res.json({ user });
    } catch (err) {
      console.error('Profile update error:', err);
      res.status(500).json({ error: 'Failed to update profile' });
    }
  }
);

// ─── POST /api/auth/change-password ───────────────────────────────────────────
router.post(
  '/change-password',
  authenticate,
  [
    body('currentPassword')
      .isString()
      .notEmpty().withMessage('Current password required')
      .isLength({ max: 256 }).withMessage('Current password is too long'),
    body('newPassword')
      .isLength({ min: 8, max: 72 })
      .withMessage('New password must be between 8 and 72 characters')
      .custom(bcryptPasswordBytes)
      .matches(/[A-Z]/).withMessage('Must contain uppercase letter')
      .matches(/[0-9]/).withMessage('Must contain a number'),
  ],
  validate,
  async (req, res) => {
    try {
      const { currentPassword, newPassword } = req.body;
      const user = await User.findById(req.user._id).select('+password');

      if (!user) return res.status(404).json({ error: 'User not found' });
      if (!user.password) {
        return res.status(400).json({ error: 'This account uses Google sign-in and has no password to change.' });
      }

      const isMatch = await user.comparePassword(currentPassword);
      if (!isMatch) {
        return res.status(400).json({ error: 'Current password is incorrect' });
      }

      user.password = newPassword;
      user.authVersion = (user.authVersion || 0) + 1;
      // validateBeforeSave:false prevents other required fields from blocking this targeted update
      await user.save({ validateBeforeSave: false });

      // Revoke every previously issued token while keeping this verified
      // password-change session usable with a fresh versioned bearer.
      const token = generateAccessToken(user._id, user.authVersion);
      setAuthCookie(res, token);
      signedIn(req, user._id, user.role);
      res.json({ message: 'Password changed successfully', token });
    } catch (err) {
      console.error('Change password error:', err);
      res.status(500).json({ error: 'Failed to change password' });
    }
  }
);

// ─── GET /api/auth/google ──────────────────────────────────────────────────────
router.get('/google', (req, res) => {
  const { GOOGLE_CLIENT_ID, GOOGLE_CALLBACK_URL } = process.env;
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CALLBACK_URL) {
    return res.status(503).json({ error: 'Google OAuth not configured' });
  }
  const purpose = req.query.intent === 'admin' ? 'admin' : 'general';
  const state = generateState();
  res.cookie('oauth_state', oauthStateCookie(state, purpose), {
    httpOnly: true,
    secure: true,
    sameSite: 'none',
    maxAge: 10 * 60 * 1000,
  });
  res.redirect(buildGoogleAuthUrl(GOOGLE_CLIENT_ID, GOOGLE_CALLBACK_URL, state));
});

// ─── GET /api/auth/google/callback ────────────────────────────────────────────
router.get('/google/callback', async (req, res) => {
  const FRONTEND_URL = process.env.FRONTEND_URL || 'https://reflexityram.com';
  const fail = (reason) => res.redirect(`${FRONTEND_URL}/auth/callback?auth_error=${reason}`);

  const { code, error, state } = req.query;
  const storedState = readOauthStateCookie(req.cookies?.oauth_state);

  if (!state || !storedState || state !== storedState.state) {
    return fail('state_mismatch');
  }

  res.clearCookie('oauth_state', { httpOnly: true, secure: true, sameSite: 'none' });

  if (error || !code) return fail('google_denied');

  try {
    const tokens = await exchangeCodeForTokens(
      code,
      process.env.GOOGLE_CLIENT_ID,
      process.env.GOOGLE_CLIENT_SECRET,
      process.env.GOOGLE_CALLBACK_URL
    );
    if (!tokens.access_token) return fail('token_exchange_failed');

    const profile = await getGoogleUserInfo(tokens.access_token);
    if (!profile.email) return fail('no_email');
    if (profile.verified_email === false || profile.email_verified === false) return fail('email_not_verified');

    const user = await resolveGoogleUser(profile, storedState.purpose, { isHeld: (id, role) => held(req, id, null, role) });
    if (!user) return fail(storedState.purpose === 'admin' ? 'admin_not_authorized' : 'account_deactivated');

    const sessionId = validGuestSessionId(req.cookies?.cartSessionId);
    await mergeGuestCartForUser(user._id, sessionId);

    const token = generateAccessToken(user._id, user.authVersion);
    setAuthCookie(res, token);
    signedIn(req, user._id, user.role);

    // The fragment carries only the bearer needed for the frontend's
    // authoritative /auth/me lookup. Duplicating profile or role data in the
    // URL creates needless browser-history and extension exposure.
    res.redirect(`${FRONTEND_URL}/auth/callback#token=${token}`);
  } catch (err) {
    console.error('Google OAuth callback failed');
    fail('server_error');
  }
});

module.exports = router;
module.exports.oauthStateCookie = oauthStateCookie;
module.exports.readOauthStateCookie = readOauthStateCookie;
module.exports.resolveGoogleUser = resolveGoogleUser;
