import { Router } from 'express';
import { WhiteLabelController } from './white-label.controller';
import { authenticate } from '../../../middleware/auth.middleware';
import { authorizeRoles } from '../../../middleware/authorization.middleware';
import { uploadSingle } from '../../../middleware/upload.middleware';
import { requireWhiteLabelPlan } from './white-label.entitlement';


// ─── Company Admin White-Label Router ─────────────────────────────────────────
// Mounted at /api/company/branding and /api/v1/company/branding
export const companyBrandingRouter = Router();

companyBrandingRouter.use(authenticate, authorizeRoles('COMPANY_ADMIN', 'SUPER_ADMIN'));

// GET    /api/company/branding
companyBrandingRouter.get('/', WhiteLabelController.getBranding);

// White-labeling covers general assets + login experience only, and only on plans that include it
// (semi-annual / yearly). The workspace subdomain is assigned at registration — not configured here.

// PATCH  /api/company/branding
companyBrandingRouter.patch('/', requireWhiteLabelPlan, WhiteLabelController.updateBranding);

// PATCH  /api/company/branding/toggle
companyBrandingRouter.patch('/toggle', requireWhiteLabelPlan, WhiteLabelController.toggleWhiteLabel);

// GET    /api/company/branding/subdomain
// Returns the auto-provisioned subdomain URL (slug.uworksphere.com) — always verified
companyBrandingRouter.get('/subdomain', WhiteLabelController.getSubdomain);

// POST   /api/company/branding/reset
companyBrandingRouter.post('/reset', requireWhiteLabelPlan, WhiteLabelController.resetDefaultBranding);

// POST   /api/company/branding/upload-logo
companyBrandingRouter.post('/upload-logo', requireWhiteLabelPlan, ...uploadSingle('file'), WhiteLabelController.uploadLogo);

// POST   /api/company/branding/upload-favicon
companyBrandingRouter.post('/upload-favicon', requireWhiteLabelPlan, ...uploadSingle('file'), WhiteLabelController.uploadFavicon);

// GET    /api/company/branding/tenant-config
companyBrandingRouter.get('/tenant-config', WhiteLabelController.getTenantConfig);


// ─── SuperAdmin White-Label Router ────────────────────────────────────────────
// Mounted at /api/super-admin/companies/:companyId/branding
export const superAdminCompanyBrandingRouter = Router({ mergeParams: true });

superAdminCompanyBrandingRouter.use(authenticate, authorizeRoles('SUPER_ADMIN'));

superAdminCompanyBrandingRouter.get('/', WhiteLabelController.getBranding);
superAdminCompanyBrandingRouter.patch('/', requireWhiteLabelPlan, WhiteLabelController.updateBranding);
superAdminCompanyBrandingRouter.patch('/toggle', requireWhiteLabelPlan, WhiteLabelController.toggleWhiteLabel);
superAdminCompanyBrandingRouter.get('/subdomain', WhiteLabelController.getSubdomain);
superAdminCompanyBrandingRouter.post('/reset', requireWhiteLabelPlan, WhiteLabelController.resetDefaultBranding);
superAdminCompanyBrandingRouter.post('/upload-logo', requireWhiteLabelPlan, ...uploadSingle('file'), WhiteLabelController.uploadLogo);
superAdminCompanyBrandingRouter.post('/upload-favicon', requireWhiteLabelPlan, ...uploadSingle('file'), WhiteLabelController.uploadFavicon);
superAdminCompanyBrandingRouter.get('/tenant-config', WhiteLabelController.getTenantConfig);

export default companyBrandingRouter;
