import crypto from 'crypto';
import { isWhiteLabelEntitled } from './white-label.entitlement';
import { extractTenantSlugFromHost, buildTenantBaseUrl } from '../../../utils/tenant-url.util';
import dns from 'dns/promises';
import { Types } from 'mongoose';
import { Company } from '../companies/company.model';
import {
    WhiteLabelSettings,
    DEFAULT_WHITE_LABEL_THEME,
    DEFAULT_WHITE_LABEL_LOGIN,
} from './white-label.model';
import {
    IWhiteLabelSettingsDocument,
    PublicBrandingResponse,
} from './white-label.types';
import {
    UpdateWhiteLabelDto,
} from './white-label.schema';
import { AppError } from '../../../utils/AppError';
import { AuditLogService } from '../../audit-logs/audit-log.service';
import { AuditAction } from '../../audit-logs/audit-log.types';
import { StorageConfigurationService } from '../storage/storage-config.service';
import { StorageProviderFactory } from '../../../infrastructure/storage/storage-provider.factory';
import { CloudinaryStorageProvider } from '../../../infrastructure/storage/providers/cloudinary-storage.provider';
import { redisGet, redisSet, getRedisClient } from '../../../config/redis';
import { assertWithinStorageLimit } from '../../files/upload-limits';

// ─── Supported Assets & Limits ────────────────────────────────────────────────
export const ALLOWED_BRANDING_MIME_TYPES = new Set([
    'image/png',
    'image/jpeg',
    'image/jpg',
    'image/webp',
    'image/x-icon',
    'image/vnd.microsoft.icon',
    'image/svg+xml',
]);
export const ALLOWED_BRANDING_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'ico', 'svg']);
export const MAX_BRANDING_FILE_SIZE_BYTES = 5 * 1024 * 1024; // 5MB

// ─── In-Memory Cache (L1) with Redis (L2) ─────────────────────────────────────
interface MemoryCacheEntry {
    data: any;
    expiresAt: number;
}
const memoryCache = new Map<string, MemoryCacheEntry>();
const CACHE_TTL_SECONDS = 300; // 5 minutes

export class WhiteLabelService {
    // ── Cache Helpers ──────────────────────────────────────────────────────────
    private static async getCached<T>(key: string): Promise<T | null> {
        const mem = memoryCache.get(key);
        if (mem && mem.expiresAt > Date.now()) {
            return mem.data as T;
        }

        try {
            const raw = await redisGet(key);
            if (raw) {
                const parsed = JSON.parse(raw) as T;
                memoryCache.set(key, { data: parsed, expiresAt: Date.now() + 60 * 1000 });
                return parsed;
            }
        } catch {}

        return null;
    }

    private static async setCached(key: string, data: any, ttlSeconds: number = CACHE_TTL_SECONDS): Promise<void> {
        memoryCache.set(key, { data, expiresAt: Date.now() + ttlSeconds * 1000 });
        try {
            await redisSet(key, JSON.stringify(data), ttlSeconds);
        } catch {}
    }

    public static clearAllCache(): void {
        memoryCache.clear();
        try {
            const client = getRedisClient();
            if (client && (client.status === 'ready' || client.status === 'connect')) {
                client.keys('branding:*').then((keys) => {
                    if (keys && keys.length > 0) {
                        client.del(...keys).catch(() => {});
                    }
                }).catch(() => {});
            }
        } catch {}
    }

    public static async invalidateCache(tenantId?: string, slug?: string, domain?: string): Promise<void> {
        if (!tenantId && !slug && !domain) {
            memoryCache.clear();
            return;
        }

        const keysToDelete: string[] = [];
        if (tenantId) {
            keysToDelete.push(`branding:${tenantId.toLowerCase()}`);
            keysToDelete.push(`branding:tenant:${tenantId.toLowerCase()}`);
        }
        if (slug) {
            keysToDelete.push(`branding:${slug.toLowerCase()}`);
            keysToDelete.push(`branding:slug:${slug.toLowerCase()}`);
        }
        if (domain) {
            keysToDelete.push(`branding:${domain.toLowerCase()}`);
            keysToDelete.push(`branding:domain:${domain.toLowerCase()}`);
        }

        for (const k of keysToDelete) {
            memoryCache.delete(k);
        }

        for (const key of Array.from(memoryCache.keys())) {
            if (
                (slug && key.includes(slug.toLowerCase())) ||
                (tenantId && key.includes(tenantId.toLowerCase())) ||
                (domain && key.includes(domain.toLowerCase()))
            ) {
                memoryCache.delete(key);
            }
        }

        try {
            const client = getRedisClient();
            if (client && (client.status === 'ready' || client.status === 'connect') && keysToDelete.length > 0) {
                await client.del(...keysToDelete);
            }
        } catch {}
    }

    // ── Resolve Company Helper ─────────────────────────────────────────────────
    private static async resolveCompany(identifier: string) {
        let query: any = {};
        if (Types.ObjectId.isValid(identifier)) {
            query = { _id: identifier };
        } else {
            query = {
                $or: [
                    { tenantId: identifier },
                    { slug: identifier.toLowerCase() },
                    { domain: identifier.toLowerCase() },
                ],
            };
        }
        return Company.findOne({ ...query, status: { $ne: 'DELETED' } });
    }

    // ── 1. Retrieve Company White Label Settings ──────────────────────────────
    static async getBranding(companyIdOrTenantId: string): Promise<IWhiteLabelSettingsDocument> {
        const company = await this.resolveCompany(companyIdOrTenantId);
        if (!company) {
            throw new AppError('Company not found', 404);
        }

        let settings = await WhiteLabelSettings.findOne({ companyId: company._id });
        if (!settings) {
            // Self-healing: auto-provision white-label settings for companies that
            // existed before this logic ran. Subdomain is slug-based (no DNS needed).
            settings = await WhiteLabelSettings.create({
                tenantId: company.tenantId || `ws_comp_${company._id}`,
                companyId: company._id,
                enabled: false,
                displayName: company.name,
                logoUrl: company.logoUrl || null,
                faviconUrl: null,
                appTitle: company.name,
                theme: { ...DEFAULT_WHITE_LABEL_THEME },
                loginPage: {
                    ...DEFAULT_WHITE_LABEL_LOGIN,
                    heading: `Welcome to ${company.name}`,
                },
                // Subdomain is auto-verified — it's platform-managed (slug.uworksphere.com),
                // not an external DNS-based custom domain. No manual verification needed.
                customDomain: null,
                domainVerificationStatus: 'NONE',
            });
        }

        return settings;
    }

    // ── 2. Retrieve Public Branding (Safe, Minimal, Pre-Login) ─────────────────
    static async getPublicBranding(params: {
        workspace?: string;
        domain?: string;
        tenantId?: string;
        host?: string;
    }): Promise<PublicBrandingResponse & { suspended?: boolean }> {
        const cacheKey = `branding:${params.workspace || params.domain || params.tenantId || params.host || 'default'}`.toLowerCase();
        const cached = await this.getCached<PublicBrandingResponse & { suspended?: boolean }>(cacheKey);
        if (cached) {
            return cached;
        }

        let company: any = null;

        // 1. Resolve by explicit workspace slug
        if (params.workspace) {
            company = await Company.findOne({
                slug: params.workspace.toLowerCase(),
                status: { $ne: 'DELETED' },
            });
        }

        // 2. Resolve by explicit tenant ID
        if (!company && params.tenantId) {
            company = await Company.findOne({
                tenantId: params.tenantId,
                status: { $ne: 'DELETED' },
            });
        }

        // 3. Resolve by custom domain or host
        const rawDomain = params.domain || params.host;
        if (!company && rawDomain) {
            // Strip port if present
            const cleanHost = rawDomain.split(':')[0].toLowerCase().trim();

            // First check verified custom domain in WhiteLabelSettings
            const whiteLabelDoc = await WhiteLabelSettings.findOne({
                customDomain: cleanHost,
                domainVerificationStatus: 'VERIFIED',
            });
            if (whiteLabelDoc) {
                company = await Company.findOne({
                    _id: whiteLabelDoc.companyId,
                    status: { $ne: 'DELETED' },
                });
            }

            // Also check company.domain
            if (!company) {
                company = await Company.findOne({
                    domain: cleanHost,
                    status: { $ne: 'DELETED' },
                });
            }

            // If subdomain matching (e.g. acme.worksphere.io or acme.uworksphere.com or acme.localhost)
            // Company subdomain ({slug}.<platform-host>) — strict match only; the old
            // "first label of any host" rule resolved e.g. uworksphere.com → slug "uworksphere".
            if (!company) {
                const potentialSlug = extractTenantSlugFromHost(cleanHost);
                if (potentialSlug) {
                    company = await Company.findOne({
                        slug: potentialSlug,
                        status: { $ne: 'DELETED' },
                    });
                }
            }
        }

        // Default platform branding fallback if no company found
        if (!company) {
            const fallback: PublicBrandingResponse = {
                tenantId: 'platform_default',
                companyId: '',
                slug: 'worksphere',
                displayName: 'WorkSphere',
                logoUrl: null,
                faviconUrl: null,
                appTitle: 'WorkSphere — Workspace Platform',
                whiteLabelEnabled: false,
                theme: { ...DEFAULT_WHITE_LABEL_THEME },
                loginPage: { ...DEFAULT_WHITE_LABEL_LOGIN },
            };
            return fallback;
        }

        // Suspended tenant protection: prevent access
        if (company.status === 'SUSPENDED') {
            const suspendedResponse: any = {
                tenantId: company.tenantId || String(company._id),
                companyId: String(company._id),
                slug: company.slug,
                displayName: company.name,
                logoUrl: company.logoUrl || null,
                faviconUrl: null,
                appTitle: `${company.name} (Suspended)`,
                whiteLabelEnabled: false,
                suspended: true,
                message: 'This workspace is currently suspended. Please contact platform administration.',
                theme: { ...DEFAULT_WHITE_LABEL_THEME },
                loginPage: {
                    heading: 'Workspace Suspended',
                    subtitle: 'This company account is currently suspended.',
                    hideWorkSphereBranding: false,
                },
            };
            return suspendedResponse;
        }

        const settings = await WhiteLabelSettings.findOne({ companyId: company._id });

        // Build the platform-managed subdomain URL for this company.
        // White-labeling uses slug-based subdomains (slug.uworksphere.com) —
        // no external DNS verification required. This is auto-computed at runtime.
        // {slug}.uworksphere.com once TENANT_SUBDOMAINS_ENABLED=true, else the central domain
        const subdomainUrl = buildTenantBaseUrl(company.slug);

        let response: PublicBrandingResponse;

        // Branding applies only while it is switched on AND the company's plan includes white-labeling.
        const entitled = settings?.enabled ? await isWhiteLabelEntitled(String(company._id)) : false;

        if (settings && settings.enabled && entitled) {
            response = {
                tenantId: company.tenantId || settings.tenantId,
                companyId: String(company._id),
                slug: company.slug,
                displayName: settings.displayName || company.name,
                logoUrl: settings.logoUrl || company.logoUrl || null,
                faviconUrl: settings.faviconUrl || null,
                appTitle: settings.appTitle || company.name,
                whiteLabelEnabled: true,
                // White-labeling covers assets + login page only; colours come from the separate Theme feature.
                theme: { ...DEFAULT_WHITE_LABEL_THEME },
                loginPage: {
                    heading: settings.loginPage?.heading || `Welcome to ${company.name}`,
                    subtitle: settings.loginPage?.subtitle || DEFAULT_WHITE_LABEL_LOGIN.subtitle,
                    bannerImageUrl: settings.loginPage?.bannerImageUrl || null,
                    backgroundImageUrl: settings.loginPage?.backgroundImageUrl || null,
                    hideWorkSphereBranding: Boolean(settings.loginPage?.hideWorkSphereBranding),
                },
                // Subdomain is platform-managed and auto-verified — always expose it.
                customDomain: subdomainUrl,
                domainVerified: true,
            };
        } else {
            // Default branding with company name fallback
            response = {
                tenantId: company.tenantId || String(company._id),
                companyId: String(company._id),
                slug: company.slug,
                displayName: company.name,
                logoUrl: company.logoUrl || null,
                faviconUrl: null,
                appTitle: `${company.name} | WorkSphere`,
                whiteLabelEnabled: false,
                theme: { ...DEFAULT_WHITE_LABEL_THEME },
                loginPage: {
                    ...DEFAULT_WHITE_LABEL_LOGIN,
                    heading: `Welcome to ${company.name}`,
                },
                // Even without white-label enabled, still expose the subdomain URL
                customDomain: subdomainUrl,
                domainVerified: true,
            };
        }

        await this.setCached(cacheKey, response);
        return response;
    }

    // ── 3. Update White Label Configuration ───────────────────────────────────
    static async updateBranding(
        companyIdOrTenantId: string,
        dto: UpdateWhiteLabelDto,
        actorUserId?: string
    ): Promise<IWhiteLabelSettingsDocument> {
        const company = await this.resolveCompany(companyIdOrTenantId);
        if (!company) {
            throw new AppError('Company not found', 404);
        }

        let settings = await WhiteLabelSettings.findOne({ companyId: company._id });
        if (!settings) {
            settings = new WhiteLabelSettings({
                tenantId: company.tenantId || `ws_comp_${company._id}`,
                companyId: company._id,
                displayName: company.name,
            });
        }

        // Apply changes
        if (dto.enabled !== undefined) settings.enabled = dto.enabled;
        if (dto.displayName !== undefined) settings.displayName = dto.displayName;
        if (dto.logoUrl !== undefined) {
            settings.logoUrl = dto.logoUrl ? dto.logoUrl.trim() : null;
            if (dto.logoUrl) {
                company.logoUrl = dto.logoUrl.trim();
                await company.save();
            }
        }
        if (dto.faviconUrl !== undefined) {
            settings.faviconUrl = dto.faviconUrl ? dto.faviconUrl.trim() : null;
        }
        if (dto.appTitle !== undefined) settings.appTitle = dto.appTitle;

        // Theme palette and custom domain are not part of white-labeling (the workspace subdomain is
        // assigned at registration; colours live in the separate Theme feature) — those fields are ignored.

        if (dto.loginPage) {
            settings.loginPage = {
                heading: dto.loginPage.heading ?? settings.loginPage.heading,
                subtitle: dto.loginPage.subtitle ?? settings.loginPage.subtitle,
                bannerImageUrl: dto.loginPage.bannerImageUrl !== undefined ? dto.loginPage.bannerImageUrl : settings.loginPage.bannerImageUrl,
                backgroundImageUrl: dto.loginPage.backgroundImageUrl !== undefined ? dto.loginPage.backgroundImageUrl : settings.loginPage.backgroundImageUrl,
                hideWorkSphereBranding: dto.loginPage.hideWorkSphereBranding ?? settings.loginPage.hideWorkSphereBranding,
                // customCss intentionally omitted — feature not supported.
            };
        }

        // emailBranding intentionally omitted — feature not supported.

        settings.updatedBy = actorUserId && Types.ObjectId.isValid(actorUserId) ? new Types.ObjectId(actorUserId) : null;
        await settings.save();

        // Invalidate caching
        await this.invalidateCache(company.tenantId, company.slug, settings.customDomain || undefined);

        await AuditLogService.log({
            action: AuditAction.COMPANY_UPDATED,
            actorId: actorUserId || null,
            companyId: String(company._id),
            companyName: company.name,
            success: true,
            description: `White-label branding updated for company "${company.name}"`,
            metadata: { enabled: settings.enabled, customDomain: settings.customDomain },
        });

        return settings;
    }

    // ── 4. Toggle White Label Enabled ─────────────────────────────────────────
    static async toggleWhiteLabel(companyIdOrTenantId: string, enabled: boolean, actorUserId?: string) {
        const company = await this.resolveCompany(companyIdOrTenantId);
        if (!company) {
            throw new AppError('Company not found', 404);
        }

        const settings = await this.getBranding(String(company._id));
        settings.enabled = enabled;
        settings.updatedBy = actorUserId && Types.ObjectId.isValid(actorUserId) ? new Types.ObjectId(actorUserId) : null;
        await settings.save();

        await this.invalidateCache(company.tenantId, company.slug, settings.customDomain || undefined);

        await AuditLogService.log({
            action: AuditAction.COMPANY_UPDATED,
            actorId: actorUserId || null,
            companyId: String(company._id),
            companyName: company.name,
            success: true,
            description: `White-label ${enabled ? 'enabled' : 'disabled'} for "${company.name}"`,
            metadata: { enabled },
        });

        return settings;
    }

    // ── 7. Restore Default Branding ───────────────────────────────────────────
    static async resetDefaultBranding(companyIdOrTenantId: string, actorUserId?: string) {
        const company = await this.resolveCompany(companyIdOrTenantId);
        if (!company) {
            throw new AppError('Company not found', 404);
        }

        const settings = await this.getBranding(String(company._id));

        settings.displayName = company.name;
        settings.logoUrl = null;
        settings.faviconUrl = null;
        settings.appTitle = company.name;
        settings.theme = { ...DEFAULT_WHITE_LABEL_THEME };
        settings.loginPage = {
            ...DEFAULT_WHITE_LABEL_LOGIN,
            heading: `Welcome to ${company.name}`,
        };
        // emailBranding intentionally not reset — feature not supported.
        settings.updatedBy = actorUserId && Types.ObjectId.isValid(actorUserId) ? new Types.ObjectId(actorUserId) : null;
        await settings.save();

        await this.invalidateCache(company.tenantId, company.slug, settings.customDomain || undefined);

        await AuditLogService.log({
            action: AuditAction.COMPANY_UPDATED,
            actorId: actorUserId || null,
            companyId: String(company._id),
            companyName: company.name,
            success: true,
            description: `Restored default branding for company "${company.name}"`,
        });

        return settings;
    }

    // ── 8. Upload Branding Asset (Logo or Favicon) ─────────────────────────────
    static async uploadBrandingAsset(
        file?: Express.Multer.File,
        assetType: 'logo' | 'favicon' = 'logo',
        companyIdOrTenantId?: string
    ): Promise<{ url: string; storageKey: string }> {
        if (!file || !file.buffer) {
            throw new AppError(`No image file provided for ${assetType} upload.`, 400);
        }

        const ext = file.originalname.split('.').pop()?.toLowerCase() || '';
        if (!ALLOWED_BRANDING_EXTENSIONS.has(ext)) {
            throw new AppError(
                `Unsupported image format .${ext}. Allowed formats: PNG, JPEG, WebP, ICO, SVG.`,
                400
            );
        }

        if (!ALLOWED_BRANDING_MIME_TYPES.has(file.mimetype.toLowerCase())) {
            throw new AppError(
                `Unsupported MIME type ${file.mimetype}. Allowed formats: PNG, JPEG, WebP, ICO, SVG.`,
                400
            );
        }

        // Size limit: Super Admin → Storage → Limits (image).
        await assertWithinStorageLimit(file.size, 'image');

        const activeConfig = await StorageConfigurationService.getActiveConfiguration();
        const basePath = (activeConfig?.configuration?.basePath || 'worksphere').replace(/^\/+|\/+$/g, '');
        const targetFolder = assetType === 'favicon' ? 'favicons' : 'logos';
        const sanitizedOriginal = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
        const uniquePrefix = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
        const companyFolder = companyIdOrTenantId ? `companies/${companyIdOrTenantId}` : 'branding';
        const storageKey = `${basePath}/${companyFolder}/${targetFolder}/${uniquePrefix}-${sanitizedOriginal}`;

        let assetUrl: string;

        if (activeConfig && activeConfig.enabled) {
            try {
                const provider = StorageProviderFactory.createProvider(
                    activeConfig.provider,
                    activeConfig.configuration
                );
                const uploadResult = await provider.uploadFile(file.buffer, storageKey, file.mimetype);
                assetUrl = uploadResult.storageUrl;
            } catch (storageErr: any) {
                console.error(`[WhiteLabelService] Upload failed for ${assetType}:`, storageErr?.message);
                const pullZone = activeConfig.configuration?.pullZoneUrl?.replace(/\/+$/, '') || 'https://storage.worksphere.io';
                assetUrl = `${pullZone}/${storageKey}`;
            }
        } else {
            const pullZone = activeConfig?.configuration?.pullZoneUrl?.replace(/\/+$/, '') || 'https://storage.worksphere.io';
            assetUrl = `${pullZone}/${storageKey}`;
        }

        if (assetUrl && assetUrl.startsWith('cloudinary://')) {
            assetUrl = CloudinaryStorageProvider.toHttpsDeliveryUrl(assetUrl, activeConfig?.configuration?.cloudName);
        }

        // If companyId provided, automatically persist asset to WhiteLabelSettings
        if (companyIdOrTenantId) {
            const company = await this.resolveCompany(companyIdOrTenantId);
            if (company) {
                const settings = await this.getBranding(String(company._id));
                if (assetType === 'favicon') {
                    settings.faviconUrl = assetUrl;
                } else {
                    settings.logoUrl = assetUrl;
                    company.logoUrl = assetUrl;
                    await company.save();
                }
                await settings.save();
                await this.invalidateCache(company.tenantId, company.slug, settings.customDomain || undefined);
            }
        }

        return { url: assetUrl, storageKey };
    }

    // ── 9. Frontend Workspace Bootstrap Configuration ─────────────────────────
    static async getTenantConfig(companyIdOrTenantId: string) {
        const company = await this.resolveCompany(companyIdOrTenantId);
        if (!company) {
            throw new AppError('Tenant not found', 404);
        }

        const branding = await this.getBranding(String(company._id));

        // Auto-compute subdomain URL — platform-managed, always verified, no DNS setup needed.
        // {slug}.uworksphere.com once TENANT_SUBDOMAINS_ENABLED=true, else the central domain
        const subdomainUrl = buildTenantBaseUrl(company.slug);

        return {
            tenantId: company.tenantId || String(company._id),
            companyId: String(company._id),
            companyName: company.name,
            slug: company.slug,
            status: company.status,
            // The subdomain is auto-provisioned when company is created (slug-based).
            // No manual DNS verification required.
            subdomainUrl,
            whiteLabel: {
                enabled: branding.enabled,
                displayName: branding.displayName,
                logoUrl: branding.logoUrl,
                faviconUrl: branding.faviconUrl,
                appTitle: branding.appTitle,
                theme: branding.theme,
                loginPage: branding.loginPage,
                // subdomainUrl replaces the old customDomain + DNS flow
                subdomainUrl,
                domainVerified: true,
            },
        };
    }
}

export default WhiteLabelService;
