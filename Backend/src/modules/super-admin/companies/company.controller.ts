import { Response } from 'express';
import { AuthenticatedRequest } from '../../auth/auth.types';
import { CompanyService } from './company.service';
import { catchAsync } from '../../../utils/catchAsync';
import { createCompanySchema, editCompanySchema, suspendCompanySchema, companyAdminPasswordResetSchema, billingDiscountSettingsSchema } from './company.schema';
import { sendSuccess, sendError } from '../../../utils/response';

export class CompanyController {
    /**
     * POST /api/super-admin/companies
     *
     * Pipeline:
     *   authenticate  →  authorizeRoles('SUPER_ADMIN')  →  authorizePermissions('COMPANY_CREATE')
     *   →  this handler
     *
     * Creates a new Company and its initial COMPANY_ADMIN user inside a single
     * MongoDB transaction. Returns 201 Created on success.
     */
    static async create(req: AuthenticatedRequest, res: Response) {
        // ── Validation ────────────────────────────────────────────────────────
        const parsed = createCompanySchema.safeParse(req.body);
        if (!parsed.success) {
            return sendError(res, 'Validation Error', 400, parsed.error.format());
        }

        try {
            // ── Service call (transaction is handled inside) ───────────────────
            const actorUserId = req.user?.userId;
            const idempotencyKey = (req.headers['idempotency-key'] || req.headers['x-idempotency-key']) as string | undefined;
            const result = await CompanyService.createWithAdmin(parsed.data, actorUserId, idempotencyKey);

            return sendSuccess(
                res,
                'Company and admin user created successfully',
                result,
                201
            );
        } catch (error: any) {
            if (error.statusCode === 400) {
                return sendError(res, error.message, 400);
            }
            // Duplicate / conflict errors (incl. two concurrent creates racing for one subdomain)
            if (
                error.message?.includes('already exists') ||
                error.code === 11000
            ) {
                const dupSlug = error.code === 11000 && (error.keyPattern?.slug || /slug/.test(error.message || ''));
                return sendError(res, dupSlug ? 'This subdomain was just taken — choose another one' : error.message || 'Duplicate entry', 409);
            }

            return sendError(res, error.message || 'Failed to create company', 500);
        }
    }

    /**
     * GET /api/super-admin/companies/subdomain-availability?subdomain=acme[&excludeCompanyId=..][&companyName=..]
     */
    static async subdomainAvailability(req: AuthenticatedRequest, res: Response) {
        try {
            const subdomain = typeof req.query.subdomain === 'string' ? req.query.subdomain : '';
            const exclude = typeof req.query.excludeCompanyId === 'string' ? req.query.excludeCompanyId : undefined;
            const name = typeof req.query.companyName === 'string' ? req.query.companyName.slice(0, 200) : undefined;
            const result = await CompanyService.checkSubdomainAvailability(subdomain.slice(0, 100), exclude, name);
            return sendSuccess(res, 'Subdomain availability checked', result);
        } catch (error: any) {
            return sendError(res, error.message || 'Failed to check subdomain', 500);
        }
    }

    /**
     * PATCH /api/super-admin/companies/:companyId/subdomain   { subdomain }
     */
    static async changeSubdomain(req: AuthenticatedRequest, res: Response) {
        const { companyId } = req.params as { companyId: string };
        try {
            const company = await CompanyService.changeSubdomain(companyId, req.body?.subdomain, req.user?.userId || '');
            return sendSuccess(res, 'Subdomain updated successfully', { company });
        } catch (error: any) {
            if (error.message === 'Company not found') return sendError(res, 'Company not found', 404);
            return sendError(res, error.message || 'Failed to update subdomain', error.statusCode || 500);
        }
    }

    /**
     * GET /api/super-admin/getcompanies
     *
     * Returns all companies. Protected by SUPER_ADMIN role.
     */
    static async getAll(req: AuthenticatedRequest, res: Response) {
        try {
            const companies = await CompanyService.findAll();
            return sendSuccess(res, 'Companies fetched successfully', companies);
        } catch (error: any) {
            return sendError(res, error.message || 'Failed to fetch companies', 500);
        }
    }

    /**
     * GET /api/super-admin/companies/:id
     *
     * Returns a full company details payload including subscriptions and events. Protected by SUPER_ADMIN role.
     */
    static async getOne(req: AuthenticatedRequest, res: Response) {
        try {
            // Check for id or companyId to be safe, depending on route params
            const companyId = req.params.id || req.params.companyId;
            const fullDetails = await CompanyService.getFullDetails(companyId as string);
            return sendSuccess(res, 'Company details fetched successfully', fullDetails);
        } catch (error: any) {
            if (error.message === 'Company not found') {
                return sendError(res, 'Company not found', 404);
            }
            return sendError(res, error.message || 'Failed to fetch company details', 500);
        }
    }

    /**
     * PATCH /api/super-admin/companies/:companyId
     * Edits company profile details.
     */
    static async edit(req: AuthenticatedRequest, res: Response) {
        const { companyId } = req.params as { companyId: string };
        const parsed = editCompanySchema.safeParse(req.body);
        if (!parsed.success) {
            return sendError(res, 'Validation Error', 400, parsed.error.format());
        }

        try {
            const company = await CompanyService.editCompany(companyId, parsed.data);
            return sendSuccess(res, 'Company updated successfully', { company });
        } catch (error: any) {
            if (error.message?.includes('already registered') || error.code === 11000) {
                return sendError(res, 'Email is already registered by another company', 409);
            }
            if (error.message === 'Company not found') {
                return sendError(res, 'Company not found', 404);
            }
            return sendError(res, error.message || 'Failed to update company', 500);
        }
    }

    /**
     * PATCH /api/super-admin/companies/:companyId/suspend
     * Suspends a company.
     */
    static async suspend(req: AuthenticatedRequest, res: Response) {
        const { companyId } = req.params as { companyId: string };
        const parsed = suspendCompanySchema.safeParse(req.body);
        if (!parsed.success) {
            return sendError(res, 'Validation Error', 400, parsed.error.format());
        }

        try {
            const actorUserId = req.user?.userId || '';
            const company = await CompanyService.suspendCompany(companyId, parsed.data.reason, actorUserId);
            return sendSuccess(res, 'Company suspended successfully', { company });
        } catch (error: any) {
            if (error.message === 'Company not found') {
                return sendError(res, 'Company not found', 404);
            }
            return sendError(res, error.message || 'Failed to suspend company', 500);
        }
    }

    /**
     * PATCH /api/super-admin/companies/:companyId/activate
     * Activates a suspended company.
     */
    static async activate(req: AuthenticatedRequest, res: Response) {
        const { companyId } = req.params as { companyId: string };
        try {
            const actorUserId = req.user?.userId || '';
            const company = await CompanyService.activateCompany(companyId, actorUserId);
            return sendSuccess(res, 'Company activated successfully', { company });
        } catch (error: any) {
            if (error.message === 'Company not found') {
                return sendError(res, 'Company not found', 404);
            }
            return sendError(res, error.message || 'Failed to activate company', 500);
        }
    }

    /**
     * DELETE /api/super-admin/companies/:companyId
     * Soft deletes a company.
     */
    static async delete(req: AuthenticatedRequest, res: Response) {
        const { companyId } = req.params as { companyId: string };
        try {
            const actorUserId = req.user?.userId || '';
            await CompanyService.deleteCompany(companyId, actorUserId);
            return sendSuccess(res, 'Company deleted successfully', null);
        } catch (error: any) {
            if (error.message === 'Company not found') {
                return sendError(res, 'Company not found', 404);
            }
            return sendError(res, error.message || 'Failed to delete company', 500);
        }
    }

    /** POST /api/super-admin/companies/:companyId/restore: undoes a delete. */
    static restore = catchAsync(async (req: AuthenticatedRequest, res: Response) => {
        const company = await CompanyService.restoreCompany(String(req.params.companyId), req.user?.userId || '');
        sendSuccess(res, `${company.name} was restored`, { company });
    });

    /**
     * POST /api/super-admin/companies/:companyId/admin/reset-password
     * Resets company admin password.
     */
    static async resetAdminPassword(req: AuthenticatedRequest, res: Response) {
        const { companyId } = req.params as { companyId: string };
        const parsed = companyAdminPasswordResetSchema.safeParse(req.body);
        if (!parsed.success) {
            return sendError(res, 'Validation Error', 400, parsed.error.format());
        }

        try {
            const actorUserId = req.user?.userId || '';
            await CompanyService.resetCompanyAdminPassword(companyId, parsed.data, actorUserId);
            return sendSuccess(res, 'Password reset initiated successfully', null);
        } catch (error: any) {
            if (error.message === 'Company not found') {
                return sendError(res, 'Company not found', 404);
            }
            if (error.message?.includes('not found') || error.message?.includes('Admin not found')) {
                return sendError(res, error.message, 404);
            }
            return sendError(res, error.message || 'Failed to reset password', 500);
        }
    }

    /**
     * POST /api/super-admin/companies/upload-logo
     * or POST /api/super-admin/companies/:companyId/logo
     * Validates and uploads a company logo image (PNG, JPEG, WebP, max 5MB).
     */
    static async uploadLogo(req: AuthenticatedRequest, res: Response) {
        try {
            const file = req.file;
            const companyId = req.params?.companyId || req.body?.companyId;

            const result = await CompanyService.uploadLogo(file, companyId);
            return sendSuccess(res, 'Company logo uploaded successfully', result, 200);
        } catch (error: any) {
            const status = error.statusCode || 400;
            return sendError(res, error.message || 'Failed to upload company logo', status);
        }
    }

    /**
     * DELETE /api/super-admin/companies/:companyId/logo
     * Removes a company's logo.
     */
    static async deleteLogo(req: AuthenticatedRequest, res: Response) {
        const { companyId } = req.params as { companyId: string };
        try {
            const company = await CompanyService.deleteLogo(companyId);
            return sendSuccess(res, 'Company logo removed successfully', { company });
        } catch (error: any) {
            if (error.message === 'Company not found') {
                return sendError(res, 'Company not found', 404);
            }
            return sendError(res, error.message || 'Failed to remove company logo', 500);
        }
    }

    /**
     * PATCH /api/super-admin/companies/:companyId/billing-discount
     * Super Admin sets company-wise billing discount & proration settings.
     * When enabled, the company sees discounted plan rates + proration on upgrades.
     * When disabled, the company pays full amount (no proration).
     */
    static async updateBillingDiscountSettings(req: AuthenticatedRequest, res: Response) {
        const { companyId } = req.params as { companyId: string };
        const parsed = billingDiscountSettingsSchema.safeParse(req.body);
        if (!parsed.success) {
            return sendError(res, 'Validation Error', 400, parsed.error.format());
        }

        try {
            const company = await CompanyService.updateBillingDiscountSettings(
                companyId,
                parsed.data,
            );
            return sendSuccess(res, 'Company billing discount settings updated successfully', { company });
        } catch (error: any) {
            if (error.message === 'Company not found') {
                return sendError(res, 'Company not found', 404);
            }
            return sendError(res, error.message || 'Failed to update billing discount settings', 500);
        }
    }
}

