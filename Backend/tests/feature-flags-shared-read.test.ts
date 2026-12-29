/** Company feature toggles: callers that ask at the same time share one settings read. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CompanySettings } from '../src/modules/companyadmin/settings/company-settings.model';
import { FeatureAccessService } from '../src/modules/companyadmin/settings/feature-access.service';

const COMPANY = '64b000000000000000000001';
const OTHER = '64b000000000000000000002';

describe('company feature toggles: shared settings read', () => {
    let reads: Array<{ resolve: (value: unknown) => void; reject: (error: Error) => void }>;

    beforeEach(() => {
        FeatureAccessService.clearAllCache();
        reads = [];
        vi.spyOn(CompanySettings, 'findOne').mockImplementation((() => ({
            lean: () => new Promise((resolve, reject) => { reads.push({ resolve, reject }); }),
        })) as any);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        FeatureAccessService.clearAllCache();
    });

    const flags = (id = COMPANY, options = {}) => FeatureAccessService.readFlags(id, options);

    it('reads once for simultaneous callers, then answers from the cache', async () => {
        const calls = [flags(), flags(), flags()];
        expect(reads).toHaveLength(1);
        reads[0].resolve({ features: { enableChat: false } });
        for (const result of await Promise.all(calls)) {
            expect(result.unavailable).toBe(false);
            expect(result.features.enableChat).toBe(false);
        }
        await flags();
        expect(reads).toHaveLength(1);
    });

    it('never shares a read between companies', async () => {
        const calls = [flags(COMPANY), flags(OTHER)];
        expect(reads).toHaveLength(2);
        reads[0].resolve({ features: { enableChat: false } });
        reads[1].resolve({ features: { enableChat: true } });
        const [first, second] = await Promise.all(calls);
        expect(first.features.enableChat).toBe(false);
        expect(second.features.enableChat).toBe(true);
    });

    it.each([
        ['this company', () => FeatureAccessService.invalidateCache(COMPANY)],
        ['every company', () => FeatureAccessService.clearAllCache()],
    ])('a change to %s during a read: later callers read again, the older answer is not cached', async (_name, evict) => {
        const before = flags();
        evict();
        const after = flags();
        expect(reads).toHaveLength(2);
        reads[1].resolve({ features: { enableChat: false } });
        expect((await after).features.enableChat).toBe(false);
        reads[0].resolve({ features: { enableChat: true } });
        await before;
        expect((await flags()).features.enableChat).toBe(false);
        expect(reads).toHaveLength(2);
    });

    it('a failed read is not cached, and each caller keeps its own fallback', async () => {
        const calls = [flags(), flags(COMPANY, { failClosed: true })];
        reads[0].reject(new Error('down'));
        const [open, closed] = await Promise.all(calls);
        expect(open.unavailable && closed.unavailable).toBe(true);
        expect(open.features.enableChat).toBe(true);
        expect(closed.features.enableChat).toBe(false);
        const retry = flags();
        expect(reads).toHaveLength(2);
        reads[1].resolve(null);
        expect((await retry).unavailable).toBe(false);
    });

    it('after a timeout the next caller reads again instead of joining the stuck read', async () => {
        vi.useFakeTimers();
        const stuck = flags();
        await vi.advanceTimersByTimeAsync(1500);
        expect((await stuck).unavailable).toBe(true);
        const retry = flags();
        expect(reads).toHaveLength(2);
        reads[1].resolve(null);
        expect((await retry).unavailable).toBe(false);
    });
});
