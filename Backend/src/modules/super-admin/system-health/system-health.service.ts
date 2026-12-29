import mongoose from 'mongoose';
import { monitorEventLoopDelay } from 'perf_hooks';
import { getRedisClient } from '../../../config/redis';
import { generateAccessToken, verifyAccessToken } from '../../../utils/tokens';
import { AuthSession } from '../../auth/session/auth-session.model';
import { ServerErrorLog } from './server-error-log';
import { SystemHealthData, SystemMetricsData, HealthStatus } from './system-health.types';

/** Server errors in the last 15 minutes from which the API counts as degraded / unhealthy. */
const ERRORS_DEGRADED = 10;
const ERRORS_UNHEALTHY = 100;
/** How long requests wait because the process is busy (99th percentile since the last check), in ms. */
const LAG_DEGRADED_MS = 200;
const LAG_UNHEALTHY_MS = 1000;
const CHECK_TIMEOUT_MS = 3000;

const loopDelay = monitorEventLoopDelay({ resolution: 20 });
loopDelay.enable();

const withTimeout = <T>(work: Promise<T>): Promise<T> => {
    let timer: NodeJS.Timeout;
    return Promise.race([
        work,
        new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('timed out')), CHECK_TIMEOUT_MS);
        }),
    ]).finally(() => clearTimeout(timer));
};

const worst = (...statuses: HealthStatus[]): HealthStatus =>
    statuses.includes('UNHEALTHY') ? 'UNHEALTHY' : statuses.includes('DEGRADED') ? 'DEGRADED' : 'HEALTHY';

export class SuperAdminSystemHealthService {
    /** Is the API answering in time and without errors? Measured, not assumed. */
    private static async checkApi(): Promise<{ status: HealthStatus; detail: string }> {
        const p99 = loopDelay.percentile(99) / 1e6;
        loopDelay.reset();
        const lagMs = Number.isFinite(p99) ? Math.round(p99) : 0;
        const lag: HealthStatus = lagMs >= LAG_UNHEALTHY_MS ? 'UNHEALTHY' : lagMs >= LAG_DEGRADED_MS ? 'DEGRADED' : 'HEALTHY';
        try {
            const rows = await withTimeout(
                ServerErrorLog.find({ lastSeenAt: { $gte: new Date(Date.now() - 15 * 60 * 1000) } }, 'count').lean().exec()
            );
            // `count` covers the whole hour of a repeated error, so this can only overstate, never hide, a problem.
            const errors = rows.reduce((sum: number, r: any) => sum + (r.count || 1), 0);
            const load: HealthStatus = errors >= ERRORS_UNHEALTHY ? 'UNHEALTHY' : errors >= ERRORS_DEGRADED ? 'DEGRADED' : 'HEALTHY';
            return { status: worst(lag, load), detail: `${errors} recent server errors, ${lagMs} ms delay` };
        } catch {
            return { status: worst(lag, 'DEGRADED'), detail: `Error log unreadable, ${lagMs} ms delay` };
        }
    }

    /** Can someone sign in now? Tokens, stored sessions and Redis (lockouts and sign-outs across servers). */
    private static async checkAuthentication(): Promise<{ status: HealthStatus; detail: string }> {
        try {
            const probe = generateAccessToken({ userId: 'health-check', email: '', role: 'NONE' });
            if (verifyAccessToken(probe).userId !== 'health-check') throw new Error('token mismatch');
        } catch {
            return { status: 'UNHEALTHY', detail: 'Sign-in tokens cannot be created' };
        }
        try {
            await withTimeout(AuthSession.findOne({}, '_id').lean().exec());
        } catch {
            return { status: 'UNHEALTHY', detail: 'Saved sessions cannot be read' };
        }
        try {
            await withTimeout(getRedisClient().ping());
        } catch {
            return { status: 'DEGRADED', detail: 'Redis is not reachable' };
        }
        return { status: 'HEALTHY', detail: 'Tokens, sessions, Redis' };
    }

    /**
     * Measure DB ping latency and connection state.
     */
    private static async checkDatabase(): Promise<{ status: HealthStatus; state: string; latencyMs: number }> {
        const readyState = mongoose.connection.readyState;
        const stateMap: Record<number, string> = {
            0: 'disconnected',
            1: 'connected',
            2: 'connecting',
            3: 'disconnecting',
        };
        const stateName = stateMap[readyState] || 'unknown';

        if (readyState !== 1) {
            return {
                status: readyState === 2 ? 'DEGRADED' : 'UNHEALTHY',
                state: stateName,
                latencyMs: -1,
            };
        }

        try {
            const start = Date.now();
            if (mongoose.connection.db) {
                await mongoose.connection.db.admin().ping();
            }
            const latencyMs = Date.now() - start;
            const status: HealthStatus = latencyMs > 500 ? 'DEGRADED' : 'HEALTHY';
            return { status, state: stateName, latencyMs };
        } catch {
            return { status: 'DEGRADED', state: stateName, latencyMs: -1 };
        }
    }

    /**
     * Get overall system health.
     */
    public static async getHealth(): Promise<SystemHealthData> {
        const [dbHealth, api, authentication] = await Promise.all([
            this.checkDatabase(),
            this.checkApi(),
            this.checkAuthentication(),
        ]);

        return {
            status: worst(dbHealth.status, api.status, authentication.status),
            timestamp: new Date().toISOString(),
            services: {
                api: {
                    ...api,
                    uptimeSeconds: Math.floor(process.uptime()),
                },
                database: {
                    status: dbHealth.status,
                    state: dbHealth.state,
                    latencyMs: dbHealth.latencyMs,
                },
                authentication,
            },
        };
    }

    /**
     * Get system process & database metrics.
     */
    public static async getMetrics(): Promise<SystemMetricsData> {
        const dbHealth = await this.checkDatabase();
        const mem = process.memoryUsage();

        const heapUsedMb = Math.round((mem.heapUsed / (1024 * 1024)) * 10) / 10;
        const rssMb = Math.round((mem.rss / (1024 * 1024)) * 10) / 10;

        // Health threshold check: RSS > 1500MB or Heap > 1024MB
        if (rssMb > 1500 || heapUsedMb > 1024) {
            import('../notifications/super-admin-notification.service.js')
                .then(({ SuperAdminNotificationService }) => {
                    SuperAdminNotificationService.dispatchNotification({
                        type: 'HIGH_MEMORY_USAGE',
                        category: 'SYSTEM_HEALTH',
                        title: 'High Backend Memory Usage Detected',
                        message: `Node.js memory usage exceeded safe threshold: RSS=${rssMb}MB, Heap=${heapUsedMb}MB (PID ${process.pid}).`,
                        priority: 'HIGH',
                        metadata: {
                            rssMb,
                            heapUsedMb,
                            pid: process.pid,
                        },
                    }).catch(e => console.error('[SystemHealth] Failed to dispatch memory alert:', e));
                })
                .catch(() => {});
        }

        return {
            timestamp: new Date().toISOString(),
            process: {
                uptimeSeconds: Math.floor(process.uptime()),
                nodeVersion: process.version,
                pid: process.pid,
                memory: {
                    rssBytes: mem.rss,
                    heapTotalBytes: mem.heapTotal,
                    heapUsedBytes: mem.heapUsed,
                    externalBytes: mem.external,
                    heapUsedMb,
                    rssMb,
                },
            },
            database: {
                status: dbHealth.state,
                latencyMs: dbHealth.latencyMs,
            },
        };
    }
}
