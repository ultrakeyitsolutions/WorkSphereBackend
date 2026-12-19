/**
 * Server-side product analytics (PostHog), for events only the server can
 * confirm: payments and subscription changes.
 *
 * - Off when POSTHOG_API_KEY is empty, and in tests.
 * - capture() never blocks or throws: events are batched and sent in the background.
 * - Only ids, plan, amounts and states are sent — no names, emails or payment details.
 */
import { PostHog } from 'posthog-node';

let client: PostHog | null = null;
let initialised = false;

const getClient = (): PostHog | null => {
    if (initialised) return client;
    initialised = true;
    const key = process.env.POSTHOG_API_KEY?.trim();
    if (!key || process.env.NODE_ENV === 'test' || process.env.VITEST) return null;
    try {
        client = new PostHog(key, {
            // EU Cloud: the PostHog region closest to India.
            host: process.env.POSTHOG_HOST?.trim() || 'https://eu.i.posthog.com',
            flushAt: 20,
            flushInterval: 10_000,
        });
        client.on?.('error', () => { /* never surface analytics network errors */ });
    } catch {
        client = null;
    }
    return client;
};

export interface ServerEvent {
    event: 'payment_succeeded' | 'payment_failed' | 'subscription_changed';
    /** The user who caused it. Leave empty for system jobs (then no person profile is touched). */
    userId?: string | null;
    companyId?: string | null;
    properties?: Record<string, string | number | boolean | null | undefined>;
}

export const ProductAnalytics = {
    capture({ event, userId, companyId, properties }: ServerEvent): void {
        const ph = getClient();
        if (!ph) return;
        try {
            const props: Record<string, string | number | boolean> = { environment: process.env.NODE_ENV || 'development' };
            for (const [k, v] of Object.entries(properties || {})) {
                if (v !== undefined && v !== null && v !== '') props[k] = v;
            }
            ph.capture({
                event,
                ...(userId ? { distinctId: String(userId) } : {}),
                properties: companyId ? { ...props, companyId: String(companyId) } : props,
                ...(companyId ? { groups: { company: String(companyId) } } : {}),
            });
        } catch {
            /* analytics must never affect billing */
        }
    },

    /** Send anything still queued; call on graceful shutdown. */
    async shutdown(): Promise<void> {
        try {
            await client?.shutdown(3000);
        } catch {
            /* ignore */
        }
    },
};
