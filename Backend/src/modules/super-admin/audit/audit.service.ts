import { once } from 'events';
import { csvCell } from '../../../utils/csv';
import type { Writable } from 'stream';
import { buildSearchRegex } from '../../../utils/regex';
import { Types } from 'mongoose';
import { AuditLog } from '../../audit-logs/audit-log.model';
import { PaginationParams, PaginatedResult, buildPaginationMeta } from '../shared/pagination.util';
import { AuditLogFilters } from './audit.types';
import { AppError } from '../../../utils/AppError';

const SECRET_KEY = /password|token|secret|hash|otp/i;
const withoutSecrets = (v: any): any =>
    v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).filter(([k]) => !SECRET_KEY.test(k))) : v;

export class SuperAdminAuditService {
    private static filter(filters: AuditLogFilters): any {
        const query: any = {};

        if (filters.action) {
            query.action = filters.action.toUpperCase();
        }

        if (filters.actorUserId && Types.ObjectId.isValid(filters.actorUserId)) {
            query.actorId = new Types.ObjectId(filters.actorUserId);
        }

        if (filters.actorEmail) query.actorEmail = buildSearchRegex(filters.actorEmail);
        if (filters.success === 'true' || filters.success === 'false') query.success = filters.success === 'true';

        if (filters.targetUserId && Types.ObjectId.isValid(filters.targetUserId)) {
            query.targetUserId = new Types.ObjectId(filters.targetUserId);
        }

        if (filters.companyId && Types.ObjectId.isValid(filters.companyId)) {
            query.companyId = new Types.ObjectId(filters.companyId);
        }

        if (filters.startDate || filters.endDate) {
            query.createdAt = {};
            if (filters.startDate) {
                const s = new Date(filters.startDate);
                if (!isNaN(s.getTime())) query.createdAt.$gte = s;
            }
            if (filters.endDate) {
                const e = new Date(filters.endDate);
                if (!isNaN(e.getTime())) {
                    e.setHours(23, 59, 59, 999);
                    query.createdAt.$lte = e;
                }
            }
        }

        if (filters.search) {
            const regex = buildSearchRegex(filters.search);
            query.$or = [
                { actorEmail: regex },
                { targetEmail: regex },
                { companyName: regex },
                { description: regex },
                { ipAddress: regex },
            ];
        }
        return query;
    }

    /** The filtered log as CSV, written row by row so a large log does not fill the memory. */
    public static async exportCsv(filters: AuditLogFilters, out: Writable): Promise<number> {
        const columns = ['createdAt', 'action', 'success', 'description', 'actorEmail', 'actorRole', 'targetEmail', 'companyName', 'ipAddress', 'userAgent', 'metadata'];
        out.write(`\uFEFFTime (UTC),Action,Success,Description,Done by,Role,Affected account,Company,IP address,Device,Details\r\n`);
        let rows = 0;
        const cursor = AuditLog.find(this.filter(filters)).sort({ createdAt: -1 }).select(columns.join(' ')).lean().cursor({ batchSize: 1000 });
        for await (const log of cursor as any) {
            if (out.destroyed) break;
            rows++;
            if (!out.write(`${columns.map((c) => csvCell(withoutSecrets(c === 'metadata' ? log.metadata : log[c]))).join(',')}\r\n`)) await once(out, 'drain');
        }
        return rows;
    }

    /**
     * List audit logs with comprehensive filters and search.
     */
    public static async listLogs(
        pagination: PaginationParams,
        filters: AuditLogFilters
    ): Promise<PaginatedResult<any>> {
        const query = this.filter(filters);
        const sort: any = {};
        sort[pagination.sortBy] = pagination.sortOrder === 'asc' ? 1 : -1;

        const [logs, total] = await Promise.all([
            AuditLog.find(query)
                .sort(sort)
                .skip(pagination.skip)
                .limit(pagination.limit)
                .lean(),
            AuditLog.countDocuments(query),
        ]);

        const items = logs.map((log: any) => ({
            id: log._id,
            action: log.action,
            actorId: log.actorId,
            actorEmail: log.actorEmail,
            actorRole: log.actorRole,
            targetUserId: log.targetUserId,
            targetEmail: log.targetEmail,
            companyId: log.companyId,
            companyName: log.companyName,
            metadata: log.metadata,
            ipAddress: log.ipAddress,
            userAgent: log.userAgent,
            success: log.success,
            description: log.description,
            createdAt: log.createdAt,
        }));

        return {
            items,
            pagination: buildPaginationMeta(total, pagination.page, pagination.limit),
        };
    }

    /**
     * Get single audit record safely.
     */
    public static async getLogById(auditId: string) {
        if (!Types.ObjectId.isValid(auditId)) {
            throw AppError.badRequest('Invalid audit log ID');
        }

        const log = await AuditLog.findById(auditId).lean();
        if (!log) {
            throw AppError.notFound('Audit log record not found');
        }

        // Clean metadata of any sensitive keys if accidentally present
        const sanitizedMetadata = { ...log.metadata };
        delete sanitizedMetadata.password;
        delete sanitizedMetadata.passwordHash;
        delete sanitizedMetadata.token;
        delete sanitizedMetadata.secret;

        return {
            id: log._id,
            action: log.action,
            actorId: log.actorId,
            actorEmail: log.actorEmail,
            actorRole: log.actorRole,
            targetUserId: log.targetUserId,
            targetEmail: log.targetEmail,
            companyId: log.companyId,
            companyName: log.companyName,
            metadata: sanitizedMetadata,
            ipAddress: log.ipAddress,
            userAgent: log.userAgent,
            success: log.success,
            description: log.description,
            createdAt: log.createdAt,
            updatedAt: log.updatedAt,
        };
    }
}
