import { Router } from 'express';
import { CompanyBillingController } from './company-billing.controller';
import { authenticate } from '../../../middleware/auth.middleware';
import { authorizeRoles } from '../../../middleware/authorization.middleware';

const router = Router();

// Ensure all billing endpoints are authenticated
router.use(authenticate);

/**
 * Buying, scheduling and requesting plans is for company admins only. This router is mounted twice
 * (/v1/company/billing behind adminOnly, and /v1/payments/company/billing with sign-in only), so the
 * guard lives here too: a member must not be able to buy or change the company's plan.
 */
const companyAdminOnly = authorizeRoles('COMPANY_ADMIN', 'SUPER_ADMIN', 'Admin');

// GET /api/v1/company/billing/overview
router.get('/overview', CompanyBillingController.getOverview);

// GET /api/v1/company/billing/payments
router.get('/payments', CompanyBillingController.getPaymentHistory);

// GET /api/v1/company/billing/invoices/:attemptId
router.get('/invoices/:attemptId', CompanyBillingController.getInvoice);

// POST /api/v1/company/billing/upgrade
router.post('/upgrade', companyAdminOnly, CompanyBillingController.initiateUpgrade);

// POST /api/v1/company/billing/schedule-change — cheaper plan, starts after the current paid plan ends
router.post('/schedule-change', companyAdminOnly, CompanyBillingController.scheduleChange);

// DELETE /api/v1/company/billing/schedule-change — withdraw the scheduled plan change
router.delete('/schedule-change', companyAdminOnly, CompanyBillingController.cancelScheduledChange);

// POST /api/v1/company/billing/plan-change-requests — ask super admin to downgrade now (with a reason)
router.post('/plan-change-requests', companyAdminOnly, CompanyBillingController.requestPlanChange);

// DELETE /api/v1/company/billing/plan-change-requests/:requestId — withdraw a pending request
router.delete('/plan-change-requests/:requestId', companyAdminOnly, CompanyBillingController.withdrawPlanChange);

// POST /api/v1/company/billing/upgrade-requests
router.post('/upgrade-requests', companyAdminOnly, CompanyBillingController.requestUpgrade);

// GET /api/v1/company/billing/notifications
router.get('/notifications', CompanyBillingController.getNotifications);

export default router;
