import { Response, NextFunction } from 'express';
import { Model, Types } from 'mongoose';
import { z } from 'zod';
import { AuthenticatedRequest } from '../../auth/auth.types';
import { sendSuccess, sendError } from '../../../utils/response';
import { validateData } from '../../../middleware/validateRequest';
import { CompanyMember } from './company-member.model';
import { Invitation } from './invitation.model';

/**
 * Shared logic for company-scoped catalogs that members are assigned to:
 * Roles (CompanyMember.roleId) and Designations (CompanyMember.designationId).
 * Used by the Teams page → "Roles" and "Designations" tabs.
 */

export interface CatalogConfig {
    /** Mongoose model (CompanyRole / Designation) */
    model: Model<any>;
    /** Field on CompanyMember / Invitation that references this catalog */
    refField: 'roleId' | 'designationId';
    /** Human label, e.g. "Role" / "Designation" */
    label: string;
    /** Route param name, e.g. "roleId" / "designationId" */
    param: string;
}

export interface CreateCatalogDto {
    companyId: string;
    name: string;
    description?: string;
    createdBy: string;
}

export interface UpdateCatalogDto {
    name?: string;
    description?: string;
    isActive?: boolean;
}

export interface ListCatalogQuery {
    search?: string;
    status?: 'all' | 'active' | 'inactive';
}

/** Error carrying an HTTP status + optional details for the controller to return */
export class CatalogError extends Error {
    constructor(message: string, public statusCode: number, public details?: Record<string, unknown>) {
        super(message);
    }
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const toObjectId = (id: string) => (Types.ObjectId.isValid(id) ? new Types.ObjectId(id) : null);

// ─── Validation ──────────────────────────────────────────────────────────────

export const buildCatalogSchemas = (label: string) => ({
    create: z.object({
        name: z.string().trim().min(1, `${label} name is required`).max(100),
        description: z.string().trim().max(500).optional(),
    }),
    update: z.object({
        name: z.string().trim().min(1, `${label} name is required`).max(100).optional(),
        description: z.string().trim().max(500).optional(),
        isActive: z.boolean().optional(),
    }).refine(data => Object.keys(data).length > 0, {
        message: 'At least one field must be provided for update',
    }),
    status: z.object({
        isActive: z.boolean({ message: 'isActive is required' }),
    }),
    listQuery: z.object({
        search: z.string().trim().max(100).optional(),
        status: z.enum(['all', 'active', 'inactive']).optional(),
    }),
});

// ─── Service ─────────────────────────────────────────────────────────────────

export function createCatalogService(cfg: CatalogConfig) {
    const { model: M, refField, label } = cfg;
    const notFound = () => new CatalogError(`${label} not found`, 404);

    /** Case-insensitive duplicate-name guard within the company */
    async function assertNameAvailable(companyId: Types.ObjectId, name: string, excludeId?: Types.ObjectId) {
        const filter: Record<string, unknown> = {
            companyId,
            name: { $regex: `^${escapeRegex(name.trim())}$`, $options: 'i' },
        };
        if (excludeId) filter._id = { $ne: excludeId };
        if (await M.exists(filter)) {
            throw new CatalogError(`A ${label.toLowerCase()} named "${name.trim()}" already exists in your company`, 409);
        }
    }

    /** Active member count + pending invitation count per catalog item */
    async function usageCounts(companyId: Types.ObjectId, ids: Types.ObjectId[]) {
        if (ids.length === 0) return new Map<string, { memberCount: number; pendingInvitationCount: number }>();
        const [members, invites] = await Promise.all([
            CompanyMember.aggregate([
                { $match: { companyId, [refField]: { $in: ids }, status: { $ne: 'DELETED' } } },
                { $group: { _id: `$${refField}`, count: { $sum: 1 } } },
            ]),
            Invitation.aggregate([
                { $match: { companyId, [refField]: { $in: ids }, status: 'PENDING' } },
                { $group: { _id: `$${refField}`, count: { $sum: 1 } } },
            ]),
        ]);
        const map = new Map<string, { memberCount: number; pendingInvitationCount: number }>();
        ids.forEach(id => map.set(String(id), { memberCount: 0, pendingInvitationCount: 0 }));
        members.forEach((r: any) => { map.get(String(r._id))!.memberCount = r.count; });
        invites.forEach((r: any) => { map.get(String(r._id))!.pendingInvitationCount = r.count; });
        return map;
    }

    async function loadOwned(id: string, companyId: string) {
        const _id = toObjectId(id);
        const cid = toObjectId(companyId);
        if (!_id || !cid) throw notFound();
        const doc = await M.findOne({ _id, companyId: cid });
        if (!doc) throw notFound();
        return { doc, cid };
    }

    return {
        async create(dto: CreateCatalogDto) {
            const cid = new Types.ObjectId(dto.companyId);
            await assertNameAvailable(cid, dto.name);
            const doc = await M.create({
                companyId: cid,
                name: dto.name.trim(),
                description: dto.description?.trim(),
                createdBy: new Types.ObjectId(dto.createdBy),
            });
            return { ...doc.toObject(), memberCount: 0, pendingInvitationCount: 0 };
        },

        async listByCompany(companyId: string, query: ListCatalogQuery = {}) {
            const cid = new Types.ObjectId(companyId);
            const filter: Record<string, unknown> = { companyId: cid };
            if (query.status === 'active') filter.isActive = true;
            if (query.status === 'inactive') filter.isActive = false;
            if (query.search) filter.name = { $regex: escapeRegex(query.search), $options: 'i' };

            const items = await M.find(filter).sort({ createdAt: -1 }).lean();
            const counts = await usageCounts(cid, items.map((i: any) => i._id));
            return items.map((i: any) => ({ ...i, ...counts.get(String(i._id)) }));
        },

        async findByIdAndCompany(id: string, companyId: string) {
            const _id = toObjectId(id);
            const cid = toObjectId(companyId);
            if (!_id || !cid) return null;
            const item: any = await M.findOne({ _id, companyId: cid }).lean();
            if (!item) return null;
            const counts = await usageCounts(cid, [_id]);
            return { ...item, ...counts.get(String(_id)) };
        },

        async update(id: string, companyId: string, dto: UpdateCatalogDto) {
            const { doc, cid } = await loadOwned(id, companyId);
            if (dto.name !== undefined && dto.name.trim() !== doc.name) {
                await assertNameAvailable(cid, dto.name, doc._id);
                doc.name = dto.name.trim();
            }
            if (dto.description !== undefined) doc.description = dto.description.trim();
            if (dto.isActive !== undefined) doc.isActive = dto.isActive;
            await doc.save();
            const counts = await usageCounts(cid, [doc._id]);
            return { ...doc.toObject(), ...counts.get(String(doc._id)) };
        },

        async setStatus(id: string, companyId: string, isActive: boolean) {
            return this.update(id, companyId, { isActive });
        },

        /**
         * Deletes only if nothing references it. Otherwise 409 — the admin should
         * reassign those members (or deactivate the item instead).
         */
        async delete(id: string, companyId: string) {
            const { doc, cid } = await loadOwned(id, companyId);
            const usage = (await usageCounts(cid, [doc._id])).get(String(doc._id))!;
            if (usage.memberCount > 0 || usage.pendingInvitationCount > 0) {
                throw new CatalogError(
                    `This ${label.toLowerCase()} is assigned to ${usage.memberCount} member(s) and ${usage.pendingInvitationCount} pending invitation(s). ` +
                    `Reassign them or deactivate the ${label.toLowerCase()} instead.`,
                    409,
                    usage
                );
            }
            await M.deleteOne({ _id: doc._id, companyId: cid });
        },
    };
}

// ─── Controller ──────────────────────────────────────────────────────────────

type CatalogService = ReturnType<typeof createCatalogService>;

export function createCatalogController(cfg: CatalogConfig, service: CatalogService) {
    const schemas = buildCatalogSchemas(cfg.label);
    const lower = cfg.label.toLowerCase();

    const ctx = (req: AuthenticatedRequest) => ({
        companyId: (req.user as any)?.companyId as string | undefined,
        userId: req.user?.userId,
    });

    const handle = (res: Response, next: NextFunction, err: any) => {
        if (err instanceof CatalogError) return sendError(res, err.message, err.statusCode, err.details as any);
        if (err?.code === 11000) return sendError(res, `A ${lower} with this name already exists in your company`, 409);
        return next(err);
    };

    return {
        async create(req: AuthenticatedRequest, res: Response, next: NextFunction) {
            try {
                const parsed = validateData(schemas.create, req.body);
                if (!parsed.success) return sendError(res, 'Validation error', 422, parsed.errors);
                const { companyId, userId } = ctx(req);
                if (!companyId) return sendError(res, 'Company context not found in token', 403);
                if (!userId) return sendError(res, 'User context not found in token', 401);

                const item = await service.create({ companyId, createdBy: userId, ...parsed.data });
                return sendSuccess(res, `${cfg.label} created successfully`, item, 201);
            } catch (err) { return handle(res, next, err); }
        },

        async list(req: AuthenticatedRequest, res: Response, next: NextFunction) {
            try {
                const parsed = validateData(schemas.listQuery, req.query);
                if (!parsed.success) return sendError(res, 'Validation error', 422, parsed.errors);
                const { companyId } = ctx(req);
                if (!companyId) return sendError(res, 'Company context not found in token', 403);

                const items = await service.listByCompany(companyId, parsed.data);
                return sendSuccess(res, `${cfg.label}s fetched successfully`, items);
            } catch (err) { return handle(res, next, err); }
        },

        async getOne(req: AuthenticatedRequest, res: Response, next: NextFunction) {
            try {
                const { companyId } = ctx(req);
                if (!companyId) return sendError(res, 'Company context not found in token', 403);
                const item = await service.findByIdAndCompany(String(req.params[cfg.param]), companyId);
                if (!item) return sendError(res, `${cfg.label} not found`, 404);
                return sendSuccess(res, `${cfg.label} fetched successfully`, item);
            } catch (err) { return handle(res, next, err); }
        },

        async update(req: AuthenticatedRequest, res: Response, next: NextFunction) {
            try {
                const parsed = validateData(schemas.update, req.body);
                if (!parsed.success) return sendError(res, 'Validation error', 422, parsed.errors);
                const { companyId } = ctx(req);
                if (!companyId) return sendError(res, 'Company context not found in token', 403);

                const item = await service.update(String(req.params[cfg.param]), companyId, parsed.data);
                return sendSuccess(res, `${cfg.label} updated successfully`, item);
            } catch (err) { return handle(res, next, err); }
        },

        async setStatus(req: AuthenticatedRequest, res: Response, next: NextFunction) {
            try {
                const parsed = validateData(schemas.status, req.body);
                if (!parsed.success) return sendError(res, 'Validation error', 422, parsed.errors);
                const { companyId } = ctx(req);
                if (!companyId) return sendError(res, 'Company context not found in token', 403);

                const item = await service.setStatus(String(req.params[cfg.param]), companyId, parsed.data.isActive);
                return sendSuccess(res, `${cfg.label} ${parsed.data.isActive ? 'activated' : 'deactivated'} successfully`, item);
            } catch (err) { return handle(res, next, err); }
        },

        async delete(req: AuthenticatedRequest, res: Response, next: NextFunction) {
            try {
                const { companyId } = ctx(req);
                if (!companyId) return sendError(res, 'Company context not found in token', 403);
                await service.delete(String(req.params[cfg.param]), companyId);
                return sendSuccess(res, `${cfg.label} deleted successfully`);
            } catch (err) { return handle(res, next, err); }
        },
    };
}
