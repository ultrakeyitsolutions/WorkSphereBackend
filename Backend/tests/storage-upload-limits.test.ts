import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Types } from 'mongoose';
import { validateUploadedFile, categoryLimitBytes } from '../src/modules/files/file.validator';
import { updateStorageConfigSchema } from '../src/modules/super-admin/storage/storage-config.validator';
import { MIN_FILE_LIMIT_MB, formatBytes, KB, MB, GB } from '../src/utils/file-size';
import { SubscriptionQuotaService, storageUnitBytes } from '../src/services/subscription-quota.service';
import { EntitlementService } from '../src/services/entitlement.service';
import { StorageConfigurationService } from '../src/modules/super-admin/storage/storage-config.service';
import { assertWithinStorageLimit } from '../src/modules/files/upload-limits';

const allowedTypes = {
    image: ['png', 'jpg'],
    document: ['pdf'],
    audio: ['mp3'],
    video: ['mp4'],
};
const limits1KB = {
    imageMaxSizeMB: MIN_FILE_LIMIT_MB,
    documentMaxSizeMB: MIN_FILE_LIMIT_MB,
    audioMaxSizeMB: MIN_FILE_LIMIT_MB,
    videoMaxSizeMB: MIN_FILE_LIMIT_MB,
};

describe('Per-file limits (Super Admin → Storage): 1 KB up to what Super Admin sets', () => {
    it('a 1 KB limit accepts exactly 1 KB and rejects 1 KB + 1 byte', () => {
        expect(MIN_FILE_LIMIT_MB * MB).toBe(KB);
        expect(validateUploadedFile('a.png', 'image/png', KB, limits1KB, allowedTypes).valid).toBe(true);
        const r = validateUploadedFile('a.png', 'image/png', KB + 1, limits1KB, allowedTypes);
        expect(r.valid).toBe(false);
        expect(r.error).toContain('1 KB');
        expect(r.error).not.toContain('0 MB');
    });

    it('large limits set by Super Admin are honoured (no fixed 100/200 MB caps)', () => {
        const big = { imageMaxSizeMB: 400, documentMaxSizeMB: 800, audioMaxSizeMB: 300, videoMaxSizeMB: 1000 };
        expect(validateUploadedFile('a.png', 'image/png', 399 * MB, big, allowedTypes).valid).toBe(true);
        expect(validateUploadedFile('a.pdf', 'application/pdf', 790 * MB, big, allowedTypes).valid).toBe(true);
        expect(validateUploadedFile('a.pdf', 'application/pdf', 801 * MB, big, allowedTypes).valid).toBe(false);
    });

    it('each category uses its own limit', () => {
        const limits = { imageMaxSizeMB: 1, documentMaxSizeMB: MIN_FILE_LIMIT_MB, audioMaxSizeMB: 1, videoMaxSizeMB: 1 };
        expect(validateUploadedFile('a.png', 'image/png', 500 * KB, limits, allowedTypes).valid).toBe(true);
        expect(validateUploadedFile('a.pdf', 'application/pdf', 500 * KB, limits, allowedTypes).valid).toBe(false);
    });

    it('a missing or zero limit no longer means "no limit"', () => {
        const broken: any = { imageMaxSizeMB: 0, documentMaxSizeMB: undefined, audioMaxSizeMB: 'x', videoMaxSizeMB: -5 };
        expect(categoryLimitBytes(broken, 'image')).toBe(15 * MB);
        expect(categoryLimitBytes(broken, 'video')).toBe(100 * MB);
        expect(validateUploadedFile('big.png', 'image/png', 500 * MB, broken, allowedTypes).valid).toBe(false);
    });

    it('Storage settings accept 1 KB up to the server maximum, nothing outside', () => {
        const ok = (limits: any) => updateStorageConfigSchema.safeParse({ body: { limits } }).success;
        expect(ok({ imageMaxSizeMB: MIN_FILE_LIMIT_MB })).toBe(true); // 1 KB
        expect(ok({ documentMaxSizeMB: 750 })).toBe(true); // used to be capped at 200
        expect(ok({ imageMaxSizeMB: 1000 })).toBe(true); // used to be capped at 100
        expect(ok({ imageMaxSizeMB: 0.5 / 1024 })).toBe(false); // 0.5 KB
        expect(ok({ documentMaxSizeMB: 0 })).toBe(false);
        expect(ok({ videoMaxSizeMB: 1025 })).toBe(false); // above UPLOAD_SERVER_MAX_MB (1024)
    });

    it('formats sizes readably', () => {
        expect(formatBytes(512)).toBe('512 B');
        expect(formatBytes(KB)).toBe('1 KB');
        expect(formatBytes(10 * KB)).toBe('10 KB');
        expect(formatBytes(1.5 * MB)).toBe('1.5 MB');
        expect(formatBytes(2 * GB)).toBe('2 GB');
    });
});

describe('Logo, favicon and sound uploads follow the Storage limits only', () => {
    beforeEach(() => vi.restoreAllMocks());

    it('the configured category limit applies, small or large', async () => {
        vi.spyOn(StorageConfigurationService, 'getActiveConfiguration').mockResolvedValue({ limits: limits1KB } as any);
        await expect(assertWithinStorageLimit(KB, 'image')).resolves.toBeUndefined();
        await expect(assertWithinStorageLimit(KB + 1, 'image')).rejects.toThrow(/1 KB/);

        // No more fixed 5 MB logo cap: a 20 MB image limit allows a 12 MB logo
        vi.spyOn(StorageConfigurationService, 'getActiveConfiguration').mockResolvedValue({ limits: { imageMaxSizeMB: 20 } } as any);
        await expect(assertWithinStorageLimit(12 * MB, 'image')).resolves.toBeUndefined();
        await expect(assertWithinStorageLimit(21 * MB, 'image')).rejects.toThrow(/20 MB/);
    });
});

describe('Upload middleware cuts the body at the Super Admin limit', () => {
    beforeEach(() => vi.restoreAllMocks());

    it('uses the largest category limit, up to the server maximum', async () => {
        const { resolveMaxUploadBytes } = await import('../src/middleware/upload.middleware');
        vi.spyOn(StorageConfigurationService, 'getActiveConfiguration').mockResolvedValue({ limits: limits1KB } as any);
        expect(await resolveMaxUploadBytes()).toBe(KB);
        vi.spyOn(StorageConfigurationService, 'getActiveConfiguration').mockResolvedValue({
            limits: { imageMaxSizeMB: 5, documentMaxSizeMB: 700, audioMaxSizeMB: 1, videoMaxSizeMB: 2 },
        } as any);
        expect(await resolveMaxUploadBytes()).toBe(700 * MB);
    });
});

describe('Plan storage quota', () => {
    const companyId = new Types.ObjectId().toString();
    beforeEach(() => vi.restoreAllMocks());

    const plan = (value: number, unit: string) =>
        vi.spyOn(EntitlementService, 'getEntitlementDetails').mockResolvedValue({
            hasActiveSubscription: true,
            enabled: true,
            limitType: 'LIMITED',
            value,
            unit,
        } as any);

    it('understands GB, MB, KB and bytes', () => {
        expect(storageUnitBytes('GB')).toBe(GB);
        expect(storageUnitBytes('MB')).toBe(MB);
        expect(storageUnitBytes('KB')).toBe(KB);
        expect(storageUnitBytes('B')).toBe(1);
        expect(storageUnitBytes(undefined)).toBe(GB);
    });

    it('a 10 KB plan allows 10 KB in total and refuses more', async () => {
        plan(10, 'KB');
        vi.spyOn(SubscriptionQuotaService, 'getStorageUsageBytes').mockResolvedValue(4 * KB);
        vi.spyOn(SubscriptionQuotaService as any, 'getPendingReservedAmount').mockResolvedValue(0);

        const fits = await SubscriptionQuotaService.checkQuota(companyId, 'storage', 6 * KB);
        expect(fits.allowed).toBe(true);
        const over = await SubscriptionQuotaService.checkQuota(companyId, 'storage', 6 * KB + 1);
        expect(over.allowed).toBe(false);
        expect(over.bytes?.limitBytes).toBe(10 * KB);
    });

    it('a fractional GB plan value is converted exactly', async () => {
        plan(10 / (1024 * 1024), 'GB'); // 10 KB written in GB
        vi.spyOn(SubscriptionQuotaService, 'getStorageUsageBytes').mockResolvedValue(0);
        vi.spyOn(SubscriptionQuotaService as any, 'getPendingReservedAmount').mockResolvedValue(0);
        expect((await SubscriptionQuotaService.checkQuota(companyId, 'storage', 10 * KB)).allowed).toBe(true);
        expect((await SubscriptionQuotaService.checkQuota(companyId, 'storage', 10 * KB + 1)).allowed).toBe(false);
    });

    it('plan storage can be set from 1 KB; less is refused when the plan is saved', async () => {
        const { PlanFeatureService } = await import('../src/modules/super-admin/plan-features/plan-features.service');
        const { Feature } = await import('../src/modules/super-admin/features/features.model');
        const { PlanFeature } = await import('../src/modules/super-admin/plan-features/plan-features.model');
        const featureId = new Types.ObjectId();
        const feature = { _id: featureId, key: 'STORAGE', type: 'LIMIT', unit: 'KB', isActive: true };
        vi.spyOn(Feature as any, 'find').mockReturnValue({ session: vi.fn().mockResolvedValue([feature]) } as any);
        const insert = vi.spyOn(PlanFeature as any, 'insertMany').mockResolvedValue([] as any);
        const input = (value: number) => [{ featureId: String(featureId), enabled: true, limitType: 'LIMITED' as const, value }];

        await expect(PlanFeatureService.createEntitlements(String(new Types.ObjectId()), input(1), undefined as any)).resolves.toBeDefined();
        await expect(PlanFeatureService.createEntitlements(String(new Types.ObjectId()), input(0.5), undefined as any)).rejects.toThrow(/at least 1 KB/);
        expect(insert).toHaveBeenCalledTimes(1);
    });
});
