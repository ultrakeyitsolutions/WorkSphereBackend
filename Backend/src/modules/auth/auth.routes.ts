import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { RedisRateLimitStore } from '../../middleware/redis-rate-limit.store';
import { AuthController } from './auth.controller';
import { MfaController } from './mfa/mfa.controller';
import { SessionController } from './session/session.controller';
import { ImpersonationController } from '../auth/impersonation.controller';
import { authenticate } from '../../middleware/auth.middleware';
import { ssoRoutes } from './sso/sso.routes';

const router = Router();

// ── Rate Limiters for MFA Security ───────────────────────────────────────────
const mfaVerifyLimiter = rateLimit({
    store: new RedisRateLimitStore('mfa-verify'),
    passOnStoreError: true,
    windowMs: 15 * 60 * 1000, // 15 minutes
    limit: 5, // 5 attempts per IP
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: {
        success: false,
        message: 'Too many MFA verification attempts. Please wait 15 minutes and try again.',
    },
});

const mfaRecoveryLimiter = rateLimit({
    store: new RedisRateLimitStore('mfa-recovery'),
    passOnStoreError: true,
    windowMs: 60 * 60 * 1000, // 1 hour
    limit: 5,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: {
        success: false,
        message: 'Too many recovery code attempts. Please wait 1 hour and try again.',
    },
});

const mfaSetupLimiter = rateLimit({
    store: new RedisRateLimitStore('mfa-setup'),
    passOnStoreError: true,
    windowMs: 60 * 60 * 1000, // 1 hour
    limit: 10,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: {
        success: false,
        message: 'Too many MFA setup attempts. Please try again later.',
    },
});

const isTestEnv = () => process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);

/**
 * Per-IP limits on the public auth endpoints (shared across workers via Redis).
 * Login and refresh count only FAILED requests, so a whole office signing in
 * from one IP is never blocked; per-account lockout is in LoginThrottleService.
 */
const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: Number(process.env.RATE_LIMIT_LOGIN_FAILS_PER_IP) || 20,
    skipSuccessfulRequests: true,
    skip: isTestEnv,
    store: new RedisRateLimitStore('login'),
    passOnStoreError: true,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: {
        success: false,
        message: 'Too many failed sign-in attempts from this network. Please wait 15 minutes and try again.',
    },
});

const registerLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: Number(process.env.RATE_LIMIT_REGISTER_PER_IP) || 10,
    skip: isTestEnv,
    store: new RedisRateLimitStore('register'),
    passOnStoreError: true,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: {
        success: false,
        message: 'Too many sign-up attempts from this network. Please try again later.',
    },
});

const refreshLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: Number(process.env.RATE_LIMIT_REFRESH_FAILS_PER_IP) || 30,
    skipSuccessfulRequests: true,
    skip: isTestEnv,
    store: new RedisRateLimitStore('refresh'),
    passOnStoreError: true,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: {
        success: false,
        message: 'Too many invalid session refresh attempts. Please sign in again.',
    },
});

const passwordResetLimiter = rateLimit({
    store: new RedisRateLimitStore('password-reset'),
    passOnStoreError: true,
    windowMs: 15 * 60 * 1000, // 15 minutes
    limit: 5,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: {
        success: false,
        message: 'Too many password reset attempts. Please wait 15 minutes and try again.',
    },
});

// ── Core Auth Routes ─────────────────────────────────────────────────────────
router.post('/register', registerLimiter, AuthController.register);
router.post('/login', loginLimiter, AuthController.login);
router.use('/sso', ssoRoutes);
router.post('/refresh', refreshLimiter, AuthController.refresh);
router.post('/switch-tenant', authenticate, AuthController.switchTenant);
router.post('/switch-workspace', authenticate, AuthController.switchTenant);
router.post('/forgot-password', passwordResetLimiter, AuthController.forgotPassword);
router.post('/reset-password', passwordResetLimiter, AuthController.resetPassword);

// ── Account Lifecycle (Self-Deletion) ─────────────────────────────────────────
router.delete('/account', authenticate, AuthController.deleteAccount);
router.post('/delete-account', authenticate, AuthController.deleteAccount);

import { blockImpersonatedOperations } from '../../middleware/impersonation.middleware';

// ── MFA Routes ───────────────────────────────────────────────────────────────
// Authenticated setup flow (Strictly blocked during impersonation)
router.post('/mfa/setup', authenticate, blockImpersonatedOperations(), mfaSetupLimiter, MfaController.setup);
router.post('/mfa/request-key-otp', authenticate, blockImpersonatedOperations(), mfaSetupLimiter, MfaController.requestKeyOtp);
router.post('/mfa/verify-key-otp', authenticate, blockImpersonatedOperations(), mfaSetupLimiter, MfaController.verifyKeyOtp);
router.post('/mfa/email-key', authenticate, blockImpersonatedOperations(), mfaSetupLimiter, MfaController.sendManualKeyEmail);
router.post('/mfa/setup/verify', authenticate, blockImpersonatedOperations(), mfaSetupLimiter, MfaController.verifySetup);
router.get('/mfa/status', authenticate, MfaController.status);
router.post('/mfa/recovery/regenerate', authenticate, blockImpersonatedOperations(), MfaController.regenerateRecovery);
router.post('/mfa/disable', authenticate, blockImpersonatedOperations(), MfaController.disable);

// Public challenge-based verification during login
router.post('/mfa/verify', mfaVerifyLimiter, MfaController.verify);
router.post('/mfa/recovery', mfaRecoveryLimiter, MfaController.recovery);

// ── Session & Logout Routes ──────────────────────────────────────────────────
// Logged-in password change (also the forced change after a Super Admin reset).
router.post('/change-password', authenticate, blockImpersonatedOperations(), passwordResetLimiter, AuthController.changePassword);
router.post('/logout', authenticate, SessionController.logout);
router.post('/logout-all', authenticate, SessionController.logoutAll);
router.get('/sessions', authenticate, SessionController.getSessions);
router.delete('/sessions/:sessionId', authenticate, SessionController.revokeSession);

// ── Impersonation Routes ─────────────────────────────────────────────────────
router.post('/impersonation/start', authenticate, ImpersonationController.start);
router.post('/impersonation/start/:userId', authenticate, ImpersonationController.start);
router.post('/impersonation/stop', authenticate, ImpersonationController.stop);
router.get('/impersonation/current', authenticate, ImpersonationController.getSession);
router.get('/session', authenticate, ImpersonationController.getSession);


export default router;
