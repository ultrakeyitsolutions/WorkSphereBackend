import dns from 'dns/promises';
import http from 'http';
import https from 'https';
import { BlockList, isIP } from 'net';
import { env } from '../config/env';
import { AppError } from './AppError';
import { plainIp } from './ip-rules';

/**
 * Requests to addresses that a customer typed in (webhooks, a company's login provider).
 *
 * Such an address must never reach our own network: only https to a public address is allowed. The
 * name is looked up once and the connection goes to exactly the address that was checked, so a name
 * that changes its answer in between can't get past the check. Redirects are not followed.
 */
const internal = new BlockList();
for (const [address, bits] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
    ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
    ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) internal.addSubnet(address, bits, 'ipv4');
const publicV6 = new BlockList();
publicV6.addSubnet('2000::', 3, 'ipv6');
// Inside the public range, but documentation or tunnels that carry an IPv4 address.
for (const [address, bits] of [['2001::', 32], ['2001:db8::', 32], ['2002::', 16]] as const) internal.addSubnet(address, bits, 'ipv6');

export function isPublicAddress(value: string): boolean {
    const ip = plainIp(value);
    const version = isIP(ip);
    if (version === 4) return !internal.check(ip, 'ipv4');
    return version === 6 && publicV6.check(ip, 'ipv6') && !internal.check(ip, 'ipv6');
}

/** Tests and local development talk to a server on the same computer. Never in production. */
const localAllowed = () => env.NODE_ENV !== 'production' && process.env.OUTBOUND_ALLOW_LOCAL === 'true';

/** The cleaned-up address, or a 400 that says what is wrong with it. */
export function parseOutboundUrl(input: string, what = 'The address'): URL {
    let url: URL;
    try {
        url = new URL(String(input ?? '').trim());
    } catch {
        throw AppError.badRequest(`${what} is not a valid web address`);
    }
    if (url.protocol !== 'https:' && !(localAllowed() && url.protocol === 'http:')) throw AppError.badRequest(`${what} must start with https://`);
    if (url.username || url.password) throw AppError.badRequest(`${what} can't contain a username or password`);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (!localAllowed() && ((isIP(host) && !isPublicAddress(host)) || (!isIP(host) && !host.includes('.')))) {
        throw AppError.badRequest(`${what} must be reachable from the internet`);
    }
    return url;
}

export interface OutboundResponse {
    status: number;
    body: string;
}

export async function outboundRequest(
    input: string,
    options: { method?: 'GET' | 'POST'; headers?: Record<string, string>; body?: string; timeoutMs?: number; maxBytes?: number } = {}
): Promise<OutboundResponse> {
    const url = parseOutboundUrl(input);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const timeoutMs = options.timeoutMs ?? 10_000;
    const maxBytes = options.maxBytes ?? 256 * 1024;
    const startedAt = Date.now();

    let timer: NodeJS.Timeout | undefined;
    const addresses = isIP(host)
        ? [{ address: host, family: isIP(host) }]
        : await Promise.race([
              dns.lookup(host, { all: true }),
              new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('The name lookup took too long')), timeoutMs); }),
          ]).catch((err: any) => { throw new Error(err?.code === 'ENOTFOUND' ? `${host} was not found` : err?.message || 'The name lookup failed'); })
            .finally(() => clearTimeout(timer));
    if (!addresses.length || (!localAllowed() && addresses.some((a) => !isPublicAddress(a.address)))) throw new Error(`${host} is not a public address`);
    const target = addresses[0];

    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (fn: () => void) => { if (!settled) { settled = true; clearTimeout(deadline); fn(); } };
        const body = options.body === undefined ? undefined : Buffer.from(options.body);
        const req = (url.protocol === 'http:' ? http : https).request(url, {
            method: options.method ?? 'GET',
            headers: { ...options.headers, ...(body ? { 'Content-Length': String(body.length) } : {}) },
            agent: false,
            lookup: (_host: string, opts: any, cb: any) => (opts?.all ? cb(null, [target]) : cb(null, target.address, target.family)),
        }, (res) => {
            const chunks: Buffer[] = [];
            let size = 0;
            const done = () => finish(() => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
            res.on('data', (chunk: Buffer) => {
                size += chunk.length;
                if (size > maxBytes) {
                    finish(() => reject(new Error('The answer is too large')));
                    req.destroy();
                } else chunks.push(chunk);
            });
            res.on('end', done);
            res.on('error', (err) => finish(() => reject(err)));
        });
        // For the whole exchange: a server that answers one byte at a time is cut off too.
        const deadline = setTimeout(() => {
            finish(() => reject(new Error(`No answer within ${Math.round(timeoutMs / 1000)} seconds`)));
            req.destroy();
        }, Math.max(1, timeoutMs - (Date.now() - startedAt)));
        req.on('error', (err) => finish(() => reject(err)));
        req.end(body);
    });
}
