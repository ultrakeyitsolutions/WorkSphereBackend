import crypto from 'crypto';
import { z } from 'zod';
import { EntitlementService } from '../../services/entitlement.service';
import { AppError } from '../../utils/AppError';
import { plainIp } from '../../utils/ip-rules';
import { AuditLogService } from '../audit-logs/audit-log.service';
import { AuditAction } from '../audit-logs/audit-log.types';
import { Company } from '../super-admin/companies/company.model';
import { objectId } from '../super-admin/shared/parse-body';
import { API_ACCESS } from './integration-features';
import { ApiKey, API_SCOPES, ApiScope } from './integration.models';

const MAX_KEYS = 20;
const DAY = 24 * 60 * 60 * 1000;
export const API_KEY_PATTERN = /^wsk_[A-Za-z0-9_-]{43}$/;
const hash = (key: string) => crypto.createHash('sha256').update(key).digest('hex');

export const apiKeySchema = z.object({
    name: z.string({ error: 'Enter a name' }).trim().min(1, 'Enter a name').max(80, 'The name can have at most 80 characters'),
    scopes: z.array(z.enum(API_SCOPES, { error: 'Unknown permission' })).min(1, 'Choose what the key may read').transform((s) => [...new Set(s)]),
    expiresInDays: z.number().int().min(1).max(730, 'A key can last at most two years').nullable().default(null),
});

export interface ApiCaller {
    keyId: string;
    companyId: string;
    companyName: string;
    scopes: ApiScope[];
}

const view = (k: any) => ({
    id: String(k._id), name: k.name, prefix: k.prefix, scopes: k.scopes, expiresAt: k.expiresAt, lastUsedAt: k.lastUsedAt, lastUsedIp: k.lastUsedIp,
    createdAt: k.createdAt, createdBy: k.createdBy?.name ?? null,
    status: k.revokedAt ? 'REVOKED' : k.expiresAt && +k.expiresAt <= Date.now() ? 'EXPIRED' : 'ACTIVE',
});

export class ApiKeyService {
    static async list(companyId: string) {
        const rows = await ApiKey.find({ companyId }).sort({ createdAt: -1 }).limit(100).populate('createdBy', 'name').lean();
        return rows.map(view);
    }

    static async create(companyId: string, actorId: string, input: z.infer<typeof apiKeySchema>, req?: any) {
        const active = await ApiKey.countDocuments({ companyId, revokedAt: null, $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] });
        if (active >= MAX_KEYS) throw AppError.badRequest(`You can have at most ${MAX_KEYS} active keys. Revoke one you no longer use.`);
        const key = `wsk_${crypto.randomBytes(32).toString('base64url')}`;
        const row = await ApiKey.create({
            companyId, name: input.name, keyHash: hash(key), prefix: key.slice(0, 10), scopes: input.scopes,
            expiresAt: input.expiresInDays ? new Date(Date.now() + input.expiresInDays * DAY) : null, createdBy: actorId,
        });
        AuditLogService.log({ action: AuditAction.API_KEY_CREATED, actorId, companyId, success: true, description: `API key "${input.name}" created`, metadata: { keyId: String(row._id), scopes: input.scopes }, req }).catch(() => {});
        return { ...view(row), key };
    }

    static async revoke(companyId: string, actorId: string, keyId: unknown, req?: any) {
        const row = await ApiKey.findOneAndUpdate({ _id: objectId(keyId, 'API key'), companyId, revokedAt: null }, { $set: { revokedAt: new Date() } });
        if (!row) throw AppError.notFound('API key not found');
        AuditLogService.log({ action: AuditAction.API_KEY_REVOKED, actorId, companyId, success: true, description: `API key "${row.name}" revoked`, metadata: { keyId: String(row._id) }, req }).catch(() => {});
    }

    /** Who is calling. Checked on every request, so revoking a key works at once. */
    static async authenticate(key: string, ip?: string): Promise<ApiCaller> {
        const row = API_KEY_PATTERN.test(key) ? await ApiKey.findOne({ keyHash: hash(key) }).lean() : null;
        if (!row || row.revokedAt || (row.expiresAt && +row.expiresAt <= Date.now())) throw new AppError('This API key is not valid', 401, { code: 'INVALID_API_KEY' });
        const company: any = await Company.findById(row.companyId).select('name status isActive').lean();
        if (!company || company.status !== 'ACTIVE' || !company.isActive) throw new AppError('This company is not active', 403, { code: 'COMPANY_NOT_ACTIVE' });
        if (!(await EntitlementService.hasFeature(String(row.companyId), API_ACCESS))) throw new AppError("The company's plan doesn't include the API", 403, { code: 'PLAN_UPGRADE_REQUIRED' });
        // Once a minute is precise enough, and keeps a busy key from writing on every request.
        if (!row.lastUsedAt || Date.now() - +row.lastUsedAt > 60_000) {
            ApiKey.updateOne({ _id: row._id }, { $set: { lastUsedAt: new Date(), lastUsedIp: plainIp(ip) || null } }, { timestamps: false }).catch(() => {});
        }
        return { keyId: String(row._id), companyId: String(row.companyId), companyName: company.name, scopes: row.scopes };
    }
}
