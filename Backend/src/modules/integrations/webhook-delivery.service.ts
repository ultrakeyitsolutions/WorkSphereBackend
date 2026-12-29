import crypto from 'crypto';
import { z } from 'zod';
import { EntitlementService } from '../../services/entitlement.service';
import { AppError } from '../../utils/AppError';
import { decrypt, encrypt } from '../../utils/encryption';
import { withHeartbeat } from '../../utils/heartbeat';
import { outboundRequest, parseOutboundUrl } from '../../utils/outbound-request';
import { AuditLogService } from '../audit-logs/audit-log.service';
import { AuditAction } from '../audit-logs/audit-log.types';
import { Company } from '../super-admin/companies/company.model';
import { objectId, paged, pageOf } from '../super-admin/shared/parse-body';
import { API_ACCESS } from './integration-features';
import { IWebhookDelivery, WEBHOOK_EVENTS, WebhookDelivery, WebhookEndpoint, WebhookEventName } from './integration.models';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const MAX_ENDPOINTS = 10;
/** Waits before the next try, about a day in all. After the last one the message is given up. */
const RETRY_AFTER_MS = [MINUTE, 5 * MINUTE, 30 * MINUTE, 2 * 60 * MINUTE, 6 * 60 * MINUTE, 12 * 60 * MINUTE];
/** An address that accepted nothing for this long is turned off. */
const TURN_OFF_AFTER_MS = 3 * DAY;
/** A message claimed by a server that stopped is tried again after this. */
const CLAIM_MS = 2 * MINUTE;
const PER_ENDPOINT = 20;
const ENDPOINTS_AT_ONCE = 10;
/** New addresses are used after at most this long on every server; on this one at once. */
const LISTENERS_TTL_MS = 30_000;

export const webhookSchema = z.object({
    url: z.string({ error: 'Enter the address' }).trim().min(1, 'Enter the address').max(1000, 'The address is too long'),
    description: z.string().trim().max(200, 'The description can have at most 200 characters').default(''),
    events: z.array(z.enum(WEBHOOK_EVENTS, { error: 'Unknown event' })).min(1, 'Choose at least one event').transform((e) => [...new Set(e)]),
    enabled: z.boolean().default(true),
});

const view = (e: any) => ({
    id: String(e._id), url: e.url, description: e.description, events: e.events, enabled: e.enabled, offReason: e.offReason,
    failingSince: e.failingSince, lastSuccessAt: e.lastSuccessAt, createdAt: e.createdAt,
});
const newSecret = () => `whsec_${crypto.randomBytes(24).toString('base64url')}`;

/** `t=<seconds>,v1=<hex>`: HMAC-SHA256 of "<seconds>.<body>", so that an old message can't be sent again. */
export const signWebhook = (secret: string, body: string, at = Date.now()) => {
    const t = Math.floor(at / 1000);
    return `t=${t},v1=${crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
};

let listeners: { at: number; byCompany: Map<string, Set<string>> } | null = null;
let timer: NodeJS.Timeout | null = null;
let busy = false;

export class WebhookDeliveryService {
    // ── The company's addresses ──────────────────────────────────────────────

    static async list(companyId: string) {
        return (await WebhookEndpoint.find({ companyId }).sort({ createdAt: -1 }).lean()).map(view);
    }

    private static changed(companyId: string, actorId: string, description: string, endpointId: string, req?: any) {
        listeners = null;
        AuditLogService.log({ action: AuditAction.WEBHOOK_ENDPOINT_CHANGED, actorId, companyId, success: true, description, metadata: { endpointId }, req }).catch(() => {});
    }

    static async create(companyId: string, actorId: string, input: z.infer<typeof webhookSchema>, req?: any) {
        const url = parseOutboundUrl(input.url).toString();
        if ((await WebhookEndpoint.countDocuments({ companyId })) >= MAX_ENDPOINTS) throw AppError.badRequest(`You can have at most ${MAX_ENDPOINTS} webhooks`);
        const secret = newSecret();
        const row = await WebhookEndpoint.create({ ...input, url, companyId, secretEncrypted: encrypt(secret), createdBy: actorId });
        this.changed(companyId, actorId, `Webhook added: ${new URL(url).host}`, String(row._id), req);
        return { ...view(row), secret };
    }

    static async update(companyId: string, actorId: string, endpointId: unknown, input: z.infer<typeof webhookSchema>, req?: any) {
        const row = await WebhookEndpoint.findOne({ _id: objectId(endpointId, 'Webhook'), companyId });
        if (!row) throw AppError.notFound('Webhook not found');
        const url = parseOutboundUrl(input.url).toString();
        // Turned on again, or a new address: it starts with a clean slate.
        if ((input.enabled && !row.enabled) || url !== row.url) row.set({ failingSince: null, offReason: null });
        row.set({ url, description: input.description, events: input.events, enabled: input.enabled });
        await row.save();
        if (!input.enabled) await this.drop({ endpointId: row._id }, 'The webhook was turned off');
        this.changed(companyId, actorId, `Webhook changed: ${new URL(url).host}`, String(row._id), req);
        return view(row);
    }

    static async remove(companyId: string, actorId: string, endpointId: unknown, req?: any) {
        const row = await WebhookEndpoint.findOneAndDelete({ _id: objectId(endpointId, 'Webhook'), companyId });
        if (!row) throw AppError.notFound('Webhook not found');
        await WebhookDelivery.deleteMany({ endpointId: row._id });
        this.changed(companyId, actorId, `Webhook deleted: ${new URL(row.url).host}`, String(row._id), req);
    }

    static async replaceSecret(companyId: string, actorId: string, endpointId: unknown, req?: any) {
        const secret = newSecret();
        const row = await WebhookEndpoint.findOneAndUpdate({ _id: objectId(endpointId, 'Webhook'), companyId }, { $set: { secretEncrypted: encrypt(secret) } });
        if (!row) throw AppError.notFound('Webhook not found');
        this.changed(companyId, actorId, `Webhook secret replaced: ${new URL(row.url).host}`, String(row._id), req);
        return { secret };
    }

    static async deliveries(companyId: string, endpointId: unknown, query: any) {
        const page = pageOf(query, 50);
        const filter = { companyId, endpointId: objectId(endpointId, 'Webhook') };
        const [rows, total] = await Promise.all([
            WebhookDelivery.find(filter).sort({ createdAt: -1 }).skip(page.skip).limit(page.limit).lean(),
            WebhookDelivery.countDocuments(filter),
        ]);
        return paged(rows.map((d) => ({
            id: String(d._id), event: d.event, status: d.status, attempts: d.attempts, responseStatus: d.responseStatus, error: d.error,
            createdAt: d.createdAt, lastAttemptAt: d.lastAttemptAt, nextAttemptAt: d.status === 'PENDING' ? d.nextAttemptAt : null,
        })), total, page);
    }

    /** Sends a test message now and says what came back. */
    static async test(companyId: string, endpointId: unknown) {
        const endpoint = await WebhookEndpoint.findOne({ _id: objectId(endpointId, 'Webhook'), companyId }).select('+secretEncrypted').lean();
        if (!endpoint) throw AppError.notFound('Webhook not found');
        const row = await WebhookDelivery.create({
            companyId, endpointId: endpoint._id, event: 'ping', attempts: 1, lastAttemptAt: new Date(),
            // If the server stops during the try, the test is not repeated later.
            status: 'FAILED', payload: this.message('ping', companyId, { message: 'It works' }),
        });
        const result = await this.post(endpoint, row);
        await WebhookDelivery.updateOne({ _id: row._id }, { $set: { status: result.ok ? 'DELIVERED' : 'FAILED', responseStatus: result.status, error: result.error } });
        return { ok: result.ok, status: result.status, error: result.error };
    }

    /** "Send again" on a message that was given up. */
    static async resend(companyId: string, deliveryId: unknown) {
        const row = await WebhookDelivery.findOne({ _id: objectId(deliveryId, 'Message'), companyId, status: 'FAILED' });
        if (!row) throw AppError.notFound('Message not found');
        if (!(await WebhookEndpoint.exists({ _id: row.endpointId, enabled: true }))) throw AppError.badRequest('Turn the webhook on first');
        row.set({ status: 'PENDING', nextAttemptAt: new Date(), attempts: 0 });
        await row.save();
    }

    // ── Sending ──────────────────────────────────────────────────────────────

    private static message(event: string, companyId: string, data: unknown): string {
        return JSON.stringify({ id: `evt_${crypto.randomBytes(12).toString('hex')}`, event, companyId, createdAt: new Date().toISOString(), data });
    }

    /** Cheap: asked for every saved task. */
    static async wants(companyId: string, event: WebhookEventName): Promise<boolean> {
        if (!listeners || Date.now() - listeners.at > LISTENERS_TTL_MS) {
            const byCompany = new Map<string, Set<string>>();
            for (const e of await WebhookEndpoint.find({ enabled: true }).select('companyId events').lean()) {
                const set = byCompany.get(String(e.companyId)) ?? new Set<string>();
                e.events.forEach((name) => set.add(name));
                byCompany.set(String(e.companyId), set);
            }
            listeners = { at: Date.now(), byCompany };
        }
        return Boolean(listeners.byCompany.get(companyId)?.has(event));
    }

    static async queue(companyId: string, event: WebhookEventName, data: unknown): Promise<number> {
        const endpoints = await WebhookEndpoint.find({ companyId, enabled: true, events: event }).select('_id').lean();
        if (!endpoints.length || !(await EntitlementService.hasFeature(companyId, API_ACCESS))) return 0;
        const payload = this.message(event, companyId, data);
        await WebhookDelivery.insertMany(endpoints.map((e) => ({ companyId, endpointId: e._id, event, payload })));
        return endpoints.length;
    }

    private static drop(filter: any, reason: string) {
        return WebhookDelivery.updateMany({ ...filter, status: 'PENDING' }, { $set: { status: 'FAILED', error: reason } });
    }

    private static async post(endpoint: { url: string; secretEncrypted: string }, row: Pick<IWebhookDelivery, 'event' | 'payload'> & { _id: unknown }) {
        try {
            const res = await outboundRequest(endpoint.url, {
                method: 'POST', body: row.payload, maxBytes: 64 * 1024,
                headers: {
                    'Content-Type': 'application/json', 'User-Agent': 'WorkSphere-Webhooks/1',
                    'X-WorkSphere-Event': row.event, 'X-WorkSphere-Delivery': String(row._id),
                    'X-WorkSphere-Signature': signWebhook(decrypt(endpoint.secretEncrypted), row.payload),
                },
            });
            const ok = res.status >= 200 && res.status < 300;
            return { ok, status: res.status, error: ok ? null : `The address answered ${res.status}` };
        } catch (err: any) {
            return { ok: false, status: null, error: String(err?.message || 'No connection').slice(0, 300) };
        }
    }

    static async sendDue(now = Date.now()): Promise<number> {
        // One slow address must not make two rounds run side by side.
        if (busy) return 0;
        busy = true;
        try {
            const due = await WebhookDelivery.distinct('endpointId', { status: 'PENDING', nextAttemptAt: { $lte: new Date(now) } });
            let sent = 0;
            for (let i = 0; i < due.length; i += ENDPOINTS_AT_ONCE) {
                sent += (await Promise.all(due.slice(i, i + ENDPOINTS_AT_ONCE).map((id) => this.sendTo(id, now)))).reduce((a, b) => a + b, 0);
            }
            return sent;
        } finally {
            busy = false;
        }
    }

    /** In order, and no further than the first failure: an address that is down costs one wait per round. */
    private static async sendTo(endpointId: any, now: number): Promise<number> {
        const endpoint = await WebhookEndpoint.findById(endpointId).select('+secretEncrypted').lean();
        if (!endpoint?.enabled) {
            await this.drop({ endpointId }, 'The webhook was turned off');
            return 0;
        }
        const company: any = await Company.findById(endpoint.companyId).select('status isActive').lean();
        if (company?.status !== 'ACTIVE' || !company.isActive || !(await EntitlementService.hasFeature(String(endpoint.companyId), API_ACCESS))) {
            await this.drop({ endpointId }, "The company's plan doesn't include webhooks, or the company is not active");
            return 0;
        }
        let sent = 0;
        while (sent < PER_ENDPOINT) {
            const row = await WebhookDelivery.findOneAndUpdate(
                { endpointId, status: 'PENDING', nextAttemptAt: { $lte: new Date(now) } },
                { $set: { nextAttemptAt: new Date(Date.now() + CLAIM_MS), lastAttemptAt: new Date() }, $inc: { attempts: 1 } },
                { sort: { createdAt: 1 }, returnDocument: 'after' }
            ).lean();
            if (!row) break;
            const result = await this.post(endpoint, row);
            const outcome = { responseStatus: result.status, error: result.error };
            if (result.ok) {
                await WebhookDelivery.updateOne({ _id: row._id }, { $set: { ...outcome, status: 'DELIVERED' } });
                await WebhookEndpoint.updateOne({ _id: endpointId }, { $set: { lastSuccessAt: new Date(), failingSince: null } });
                sent++;
                continue;
            }
            const wait = RETRY_AFTER_MS[row.attempts - 1];
            await WebhookDelivery.updateOne({ _id: row._id }, { $set: { ...outcome, ...(wait ? { nextAttemptAt: new Date(now + wait) } : { status: 'FAILED' }) } });
            const since = endpoint.failingSince ?? new Date(now);
            const off = now - +since > TURN_OFF_AFTER_MS;
            await WebhookEndpoint.updateOne({ _id: endpointId }, { $set: { failingSince: since, ...(off ? { enabled: false, offReason: `Turned off after three days without success. Last problem: ${result.error}` } : {}) } });
            if (off) {
                listeners = null;
                await this.drop({ endpointId }, 'The webhook was turned off');
            }
            break;
        }
        return sent;
    }

    static start(intervalMs = 15_000) {
        if (timer) return;
        timer = setInterval(() => {
            withHeartbeat('CUSTOMER_WEBHOOKS', this.sendDue()).catch((err) => console.error('[Webhooks] failed:', err?.message));
        }, intervalMs);
        timer.unref?.();
    }

}
