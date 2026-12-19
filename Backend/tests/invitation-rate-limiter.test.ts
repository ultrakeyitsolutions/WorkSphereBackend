import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
    InvitationRateLimitService,
    INVITATION_LIMITS,
    isEmailProviderQuotaError,
} from '../src/modules/companyadmin/invitations/invitation-rate-limit.service';

describe('Invitation Rate Limiting & Email Provider Quota', () => {
    const testCompanyId = 'comp_test_12345';
    const testAdminId = 'user_admin_67890';
    const testEmail = 'new-hire@example.com';

    describe('Bulk Request Size Limit', () => {
        it('should allow valid batches up to 100 unique members', async () => {
            const check = await InvitationRateLimitService.checkBulkInvitationQuotas(
                `comp_bulk_${Date.now()}`,
                `admin_bulk_${Date.now()}`,
                100
            );
            expect(check.allowed).toBe(true);
        });

        it('should reject bulk batches exceeding 100 members', async () => {
            const check = await InvitationRateLimitService.checkBulkInvitationQuotas(
                testCompanyId,
                testAdminId,
                101
            );
            expect(check.allowed).toBe(false);
            expect(check.errorResult?.limiter).toBe('BULK_BATCH_SIZE');
            expect(check.errorResult?.limit).toBe(100);
            expect(check.errorResult?.current).toBe(101);
        });
    });

    describe('Hourly Admin Quota (200 / hr)', () => {
        it('should enforce maximum 200 invitations per hour per company/admin', async () => {
            const companyId = `comp_hourly_${Date.now()}`;
            const adminId = `admin_hourly_${Date.now()}`;

            // First 100 invitations (max batch size): allowed
            const check1 = await InvitationRateLimitService.checkBulkInvitationQuotas(companyId, adminId, 100);
            expect(check1.allowed).toBe(true);

            // Another 100 invitations: allowed (total 200)
            const check2 = await InvitationRateLimitService.checkBulkInvitationQuotas(companyId, adminId, 100);
            expect(check2.allowed).toBe(true);

            // 1 more invitation: rejected (exceeds 200)
            const check3 = await InvitationRateLimitService.checkBulkInvitationQuotas(companyId, adminId, 1);
            expect(check3.allowed).toBe(false);
            expect(check3.errorResult?.limiter).toBe('ADMIN_HOURLY');
            expect(check3.errorResult?.limit).toBe(200);
            expect(check3.errorResult?.retryAfterSeconds).toBeGreaterThan(0);
        });

        it('should isolate limits by admin even within the same company', async () => {
            const companyId = `comp_multi_admin_${Date.now()}`;
            const admin1 = `admin_1_${Date.now()}`;
            const admin2 = `admin_2_${Date.now()}`;

            // Admin 1 consumes 200 (two batches of 100)
            await InvitationRateLimitService.checkBulkInvitationQuotas(companyId, admin1, 100);
            await InvitationRateLimitService.checkBulkInvitationQuotas(companyId, admin1, 100);

            // Admin 1 is blocked
            const checkAdmin1 = await InvitationRateLimitService.checkBulkInvitationQuotas(companyId, admin1, 1);
            expect(checkAdmin1.allowed).toBe(false);

            // Admin 2 in same company is NOT blocked
            const checkAdmin2 = await InvitationRateLimitService.checkBulkInvitationQuotas(companyId, admin2, 50);
            expect(checkAdmin2.allowed).toBe(true);
        });
    });

    describe('Daily Company Quota (1,000 / day)', () => {
        it('should enforce maximum 1,000 invitations per day across all admins of a company', async () => {
            const companyId = `comp_daily_${Date.now()}`;
            const admin1 = `admin_a_${Date.now()}`;
            const admin2 = `admin_b_${Date.now()}`;
            const admin3 = `admin_c_${Date.now()}`;
            const admin4 = `admin_d_${Date.now()}`;
            const admin5 = `admin_e_${Date.now()}`;
            const admin6 = `admin_f_${Date.now()}`;

            // 5 different admins send 2 x 100 = 200 invitations each = 1,000 total
            for (const admin of [admin1, admin2, admin3, admin4, admin5]) {
                await InvitationRateLimitService.checkBulkInvitationQuotas(companyId, admin, 100);
                await InvitationRateLimitService.checkBulkInvitationQuotas(companyId, admin, 100);
            }

            // 6th admin attempts to send 1 more invitation
            const check = await InvitationRateLimitService.checkBulkInvitationQuotas(companyId, admin6, 1);
            expect(check.allowed).toBe(false);
            expect(check.errorResult?.limiter).toBe('COMPANY_DAILY');
            expect(check.errorResult?.limit).toBe(1000);
        });
    });

    describe('Email Resend Limit (Max 3 / hr per email)', () => {
        it('should allow at most 3 resends per email per hour', async () => {
            const companyId = `comp_resend_${Date.now()}`;
            const adminId = `admin_resend_${Date.now()}`;
            const targetEmail = `resend_${Date.now()}@test.com`;

            // Resends 1, 2, 3 allowed
            const r1 = await InvitationRateLimitService.checkResendInvitationQuotas(companyId, adminId, targetEmail);
            expect(r1.allowed).toBe(true);

            const r2 = await InvitationRateLimitService.checkResendInvitationQuotas(companyId, adminId, targetEmail);
            expect(r2.allowed).toBe(true);

            const r3 = await InvitationRateLimitService.checkResendInvitationQuotas(companyId, adminId, targetEmail);
            expect(r3.allowed).toBe(true);

            // 4th resend rejected
            const r4 = await InvitationRateLimitService.checkResendInvitationQuotas(companyId, adminId, targetEmail);
            expect(r4.allowed).toBe(false);
            expect(r4.errorResult?.limiter).toBe('EMAIL_RESEND_HOURLY');
            expect(r4.errorResult?.limit).toBe(3);
            expect(r4.errorResult?.retryAfterSeconds).toBeGreaterThan(0);
        });
    });

    describe('Email Provider Quota Error Detection', () => {
        it('should identify SMTP 550 daily sending limit error', () => {
            const err = { responseCode: 550, message: '550 5.7.1 Daily sending limit exceeded' };
            expect(isEmailProviderQuotaError(err)).toBe(true);
        });

        it('should identify SMTP 452 too many recipients / messages error', () => {
            const err = { responseCode: 452, message: '452 4.5.3 Too many recipients' };
            expect(isEmailProviderQuotaError(err)).toBe(true);
        });

        it('should identify Hostinger/SendGrid quota string in error message', () => {
            const err = new Error('Mailbox sending quota exceeded. Please wait before sending more emails.');
            expect(isEmailProviderQuotaError(err)).toBe(true);
        });

        it('should NOT misclassify normal auth or syntax errors as provider quota errors', () => {
            const authErr = { responseCode: 535, message: '535 5.7.8 Authentication credentials invalid' };
            expect(isEmailProviderQuotaError(authErr)).toBe(false);

            const syntaxErr = { responseCode: 501, message: '501 Syntax error in parameters or arguments' };
            expect(isEmailProviderQuotaError(syntaxErr)).toBe(false);
        });
    });
});
