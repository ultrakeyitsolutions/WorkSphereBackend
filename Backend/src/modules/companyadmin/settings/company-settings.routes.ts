import { Router } from 'express';
import { CompanySettingsController } from './company-settings.controller';
import { validateRequest } from '../../../middleware/validateRequest';
import { updateCompanySettingsSchema } from './company-settings.validator';
import { updateCompanyThemeSchema } from './company-theme.validator';
import { authorizeRoles } from '../../../middleware/authorization.middleware';
import { Response } from 'express';
import { catchAsync } from '../../../utils/catchAsync';
import { sendError, sendSuccess } from '../../../utils/response';
import { AuthenticatedRequest } from '../../auth/auth.types';
import { FeatureAvailabilityService } from '../../entitlements/feature-availability.service';
import { withRequestReuse } from '../../access-control/access-context';

const router = Router();

// ── GET /api/v1/company/settings ──────────────────────────────────────────────
router.get(
    '/',
    CompanySettingsController.getSettings
);

// ── PUT /api/v1/company/settings ──────────────────────────────────────────────
router.put(
    '/',
    authorizeRoles('COMPANY_ADMIN', 'Admin', 'SUPER_ADMIN'),
    validateRequest(updateCompanySettingsSchema),
    CompanySettingsController.updateSettings
);

// ── PATCH /api/v1/company/settings ────────────────────────────────────────────
router.patch(
    '/',
    authorizeRoles('COMPANY_ADMIN', 'Admin', 'SUPER_ADMIN'),
    validateRequest(updateCompanySettingsSchema),
    CompanySettingsController.updateSettings
);

// ── GET /api/v1/company/settings/entitlements (PR 10J) ───────────────────────
// Plan, subscription state and dates, plan features, company feature states, usage and limits.
// Billing information: Company Admins only.
router.get(
    '/entitlements',
    authorizeRoles('COMPANY_ADMIN', 'Admin', 'SUPER_ADMIN'),
    catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const companyId = req.user?.companyId ? String(req.user.companyId) : '';
        if (!companyId) return sendError(res, 'Company context required', 400);
        const featureKey = typeof req.query.feature === 'string' ? req.query.feature.slice(0, 64) : '';
        // PR 11A: each lookup read once in this request (decisions unchanged).
        if (featureKey) {
            return sendSuccess(res, 'Feature explanation', await withRequestReuse(() => FeatureAvailabilityService.explainPlanFeature(companyId, featureKey)));
        }
        return sendSuccess(res, 'Entitlement summary', await withRequestReuse(() => FeatureAvailabilityService.summary(companyId)));
    })
);

// ── GET /api/v1/company/settings/theme ────────────────────────────────────────
// Accessible to any authenticated user in the company (Company Admin, Employee, Manager, etc.)
router.get(
    '/theme',
    CompanySettingsController.getTheme
);

// ── GET /api/v1/company/settings/theme/entitlement ────────────────────────────
// Dedicated entitlement diagnostic endpoint for authorized Company Admins & Super Admins
router.get(
    '/theme/entitlement',
    authorizeRoles('COMPANY_ADMIN', 'Admin', 'SUPER_ADMIN'),
    CompanySettingsController.getThemeEntitlement
);

// ── PUT /api/v1/company/settings/theme ────────────────────────────────────────
// Authoritative theme update with WCAG contrast validation
router.put(
    '/theme',
    authorizeRoles('COMPANY_ADMIN', 'Admin', 'SUPER_ADMIN'),
    validateRequest(updateCompanyThemeSchema),
    CompanySettingsController.updateTheme
);

// ── PATCH /api/v1/company/settings/theme ──────────────────────────────────────
router.patch(
    '/theme',
    authorizeRoles('COMPANY_ADMIN', 'Admin', 'SUPER_ADMIN'),
    validateRequest(updateCompanyThemeSchema),
    CompanySettingsController.updateTheme
);

// ── POST /api/v1/company/settings/theme/reset ─────────────────────────────────
router.post(
    '/theme/reset',
    authorizeRoles('COMPANY_ADMIN', 'Admin', 'SUPER_ADMIN'),
    CompanySettingsController.resetTheme
);

// ── DELETE /api/v1/company/settings/theme ─────────────────────────────────────
router.delete(
    '/theme',
    authorizeRoles('COMPANY_ADMIN', 'Admin', 'SUPER_ADMIN'),
    CompanySettingsController.resetTheme
);

import companyEmailRoutes from './company-email.routes';

// ── /api/v1/company/settings/email ────────────────────────────────────────────
router.use('/email', companyEmailRoutes);

export default router;

