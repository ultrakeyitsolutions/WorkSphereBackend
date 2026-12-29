/**
 * A real MongoDB that exists only for one test file.
 *
 * Isolation, in order:
 *  1. Test files mock `dotenv`, so .env is never read.
 *  2. The server is an in-memory MongoDB on 127.0.0.1; the URI is checked before use.
 *  3. Once it is running, every connection to another host is refused, so mail,
 *     storage, Redis or a real database cannot be reached even by mistake.
 *
 * First use downloads the MongoDB binary (cached in ~/.cache/mongodb-binaries).
 * Set MONGOMS_SYSTEM_BINARY to use an installed mongod instead.
 */
import net from 'net';
import type { MongoMemoryReplSet } from 'mongodb-memory-server-core';

/** First run on a machine includes the download. */
export const DATABASE_START_TIMEOUT_MS = 15 * 60 * 1000;

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

export function assertLocalUri(uri: string): void {
    const match = /^mongodb:\/\/([^/?]+)/.exec(uri);
    const hosts = (match?.[1] ?? '').split(',').map((host) => host.replace(/:\d+$/, ''));
    if (!match || hosts.some((host) => !LOOPBACK.has(host))) {
        throw new Error('Access tests may only use a MongoDB on this machine');
    }
}

/** Refuses every TCP connection that does not stay on this machine. */
function blockOutsideConnections(): () => void {
    const original = net.Socket.prototype.connect;
    net.Socket.prototype.connect = function (this: net.Socket, ...args: any[]) {
        const first = Array.isArray(args[0]) ? args[0][0] : args[0];
        const host = typeof first === 'object' && first !== null
            ? first.path ? 'localhost' : first.host || 'localhost'
            : typeof args[1] === 'string' ? args[1] : 'localhost';
        if (!LOOPBACK.has(host)) {
            process.nextTick(() => this.destroy(new Error('Outside connections are blocked in access tests')));
            return this;
        }
        return original.apply(this, args as any);
    } as any;
    return () => { net.Socket.prototype.connect = original; };
}

export interface IsolatedDatabase {
    uri: string;
    stop: () => Promise<void>;
}

/** Starts the server and points the (not yet imported) application at it. */
export async function startIsolatedDatabase(): Promise<IsolatedDatabase> {
    const { MongoMemoryReplSet } = await import('mongodb-memory-server-core');
    // A one-node replica set, because the application uses transactions.
    const server: MongoMemoryReplSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    const uri = server.getUri('worksphere_access_test');
    assertLocalUri(uri);

    process.env.MONGODB_URI = uri;
    // A Redis that may be running on the developer's machine must not be touched either.
    delete process.env.REDIS_URL;
    process.env.REDIS_HOST = '127.0.0.1';
    process.env.REDIS_PORT = '1';

    const unblock = blockOutsideConnections();
    const { env } = await import('../../src/config/env');
    if (env.MONGODB_URI !== uri) {
        unblock();
        await server.stop();
        throw new Error('The application was configured before the isolated database started');
    }
    return {
        uri,
        stop: async () => {
            unblock();
            await server.stop();
        },
    };
}
