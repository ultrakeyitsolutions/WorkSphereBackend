import dns from 'dns';
import mongoose from 'mongoose';
import { env } from './env';
import { performance } from 'perf_hooks';

// Public DNS resolvers work around unreliable SRV lookups on some Windows dev
// machines. On servers this override slowed down EVERY lookup in the process
// (Atlas SRV/TXT, Redis, SMTP, payment and storage APIs), so it is now limited
// to Windows or an explicit FORCE_PUBLIC_DNS=true.
if (process.platform === 'win32' || process.env.FORCE_PUBLIC_DNS === 'true') {
    try {
        dns.setServers(['8.8.8.8', '1.1.1.1', '8.8.4.4']);
    } catch {
        // Ignore if not supported
    }
}

/**
 * Mongoose re-sends every schema index (~600) to Atlas on each boot when
 * autoIndex is on. In production indexes are ensured once, in the background,
 * after the server is listening (see database/ensure-indexes.ts).
 * Override with MONGO_AUTO_INDEX=true|false.
 */
const autoIndex = process.env.MONGO_AUTO_INDEX
    ? process.env.MONGO_AUTO_INDEX === 'true'
    : env.NODE_ENV !== 'production';

/**
 * With autoCreate on, every model (~95) sends `createCollection` the moment the
 * connection opens. They queue for pool connections (each new Atlas connection
 * is a TLS + auth handshake) and delayed the first real queries by ~1-2 s on
 * every boot. Collections are created on first insert anyway, and
 * `npm run db:indexes` creates them with their indexes. Follows autoIndex;
 * override with MONGO_AUTO_CREATE=true|false.
 */
const autoCreate = process.env.MONGO_AUTO_CREATE
    ? process.env.MONGO_AUTO_CREATE === 'true'
    : autoIndex;

export const connectDatabase = async (): Promise<void> => {
    const start = performance.now();
    try {
        mongoose.connection.on('error', (err) => {
            console.error('[DB] Connection error:', err.message);
            import('../modules/super-admin/notifications/super-admin-notification.service.js').then(
                ({ SuperAdminNotificationService }) => {
                    SuperAdminNotificationService.dispatch({
                        type: 'MONGODB_CONNECTION_FAILED',
                        priority: 'CRITICAL',
                        eventId: `mongo_err_${Date.now()}`,
                        metadata: {
                            errorMessage: err.message,
                            state: 'error',
                            timestamp: new Date().toISOString(),
                        },
                    }).catch(() => {});
                }
            ).catch(() => {});
        });

        mongoose.connection.on('disconnected', () => {
            console.warn('[DB] Connection lost.');
            import('../modules/super-admin/notifications/super-admin-notification.service.js').then(
                ({ SuperAdminNotificationService }) => {
                    SuperAdminNotificationService.dispatch({
                        type: 'MONGODB_CONNECTION_FAILED',
                        priority: 'CRITICAL',
                        eventId: `mongo_disc_${Date.now()}`,
                        metadata: {
                            errorMessage: 'MongoDB connection lost or disconnected',
                            state: 'disconnected',
                            timestamp: new Date().toISOString(),
                        },
                    }).catch(() => {});
                }
            ).catch(() => {});
        });

        await mongoose.connect(env.MONGODB_URI, {
            maxPoolSize: 50,
            // Was 10: ten TLS handshakes per instance at boot. Two warm
            // connections are enough; the pool grows on demand.
            minPoolSize: 2,
            maxIdleTimeMS: 60000,
            serverSelectionTimeoutMS: 5000,
            socketTimeoutMS: 30000,
            family: 4,
            autoIndex,
            autoCreate,
            // Smaller payloads between the app and Atlas (zlib is built into Node).
            compressors: ['zlib'],
        });

        console.log(
            `[DB] mongoose.connect: ${(performance.now() - start).toFixed(2)}ms`
        );

        console.log('Successfully connected to MongoDB.');

        const pingStart = performance.now();
        await mongoose.connection.db?.command({ ping: 1 });
        console.log(
            `[DB] ping: ${(performance.now() - pingStart).toFixed(2)}ms`
        );
    } catch (error: any) {
        console.error('Database connection failed:', error);
        import('../modules/super-admin/notifications/super-admin-notification.service.js').then(
            ({ SuperAdminNotificationService }) => {
                SuperAdminNotificationService.dispatch({
                    type: 'MONGODB_CONNECTION_FAILED',
                    priority: 'CRITICAL',
                    eventId: `mongo_init_fail_${Date.now()}`,
                    metadata: {
                        errorMessage: error?.message || 'Database initial connection failed',
                        state: 'failed',
                        timestamp: new Date().toISOString(),
                    },
                }).catch(() => {});
            }
        ).catch(() => {});
        process.exit(1);
    }
};