import express from 'express';
import type { IncomingMessage } from 'http';
import { env } from '../config/env';

/** Which proxies in front of the server may say who the visitor is (TRUST_PROXY). */
export const trustProxySetting = !isNaN(Number(env.TRUST_PROXY)) ? Number(env.TRUST_PROXY) : env.TRUST_PROXY;

const settings = express();
settings.set('trust proxy', trustProxySetting);

/** The same answer as Express's `req.ip`, for requests that don't pass through Express (sockets). */
export function clientIp(req: IncomingMessage): string {
    const trusted: (address: string, hop: number) => boolean = settings.get('trust proxy fn');
    const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',').map((v) => v.trim()).filter(Boolean).reverse();
    const chain = [req.socket.remoteAddress ?? '', ...forwarded];
    const hop = chain.findIndex((address, i) => !trusted(address, i));
    return chain[hop === -1 ? chain.length - 1 : hop];
}
