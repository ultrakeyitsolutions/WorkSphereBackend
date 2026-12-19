/**
 * On deploy/restart (SIGTERM, SIGINT), give Sentry, PostHog and Better Stack up
 * to 3 seconds to send what they have queued, then exit as before.
 * Without this, the last few seconds of errors/logs/events before a restart are lost.
 */
import * as Sentry from '@sentry/node';
import { logger } from '../config/logger';
import { ProductAnalytics } from '../services/product-analytics.service';

let installed = false;

export function installObservabilityShutdown(): void {
    if (installed || process.env.NODE_ENV === 'test' || process.env.VITEST) return;
    installed = true;

    const onSignal = (signal: NodeJS.Signals) => {
        const done = () => {
            try { logger.flush(); } catch { /* ignore */ }
            process.exit(0);
        };
        const hardStop = setTimeout(done, 3000);
        hardStop.unref?.();
        Promise.allSettled([Sentry.flush(2500), ProductAnalytics.shutdown()]).finally(() => {
            clearTimeout(hardStop);
            logger.info({ signal }, 'Shutting down');
            done();
        });
    };

    process.once('SIGTERM', onSignal);
    process.once('SIGINT', onSignal);
}
