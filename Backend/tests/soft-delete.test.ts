import { describe, it, expect, vi } from 'vitest';
import { Schema } from 'mongoose';
import { softDeletePlugin } from '../src/utils/soft-delete.plugin';
import { isCompanyAdminRole, requireDeleteReason } from '../src/modules/deletion-log/deletion-log.service';

/** Runs the plugin's registered pre-hooks for an operation against a fake query. */
function runPreHooks(op: string, ctx: any) {
    const schema = new Schema({ deletedAt: Date });
    softDeletePlugin(schema);
    const pres: any[] = (schema as any).s.hooks._pres.get(op) || [];
    pres.forEach((h) => h.fn.call(ctx));
}

const fakeQuery = (filter: Record<string, unknown> = {}, options: Record<string, unknown> = {}) => ({
    getFilter: () => filter,
    getOptions: () => options,
    where: vi.fn(),
});

describe('softDeletePlugin', () => {
    it.each(['find', 'findOne', 'countDocuments', 'distinct'])('%s hides deleted documents by default', (op) => {
        const q = fakeQuery();
        runPreHooks(op, q);
        expect(q.where).toHaveBeenCalledWith({ deletedAt: null });
    });

    it('leaves queries that already filter on deletedAt alone (restore / Deleted Items)', () => {
        const q = fakeQuery({ deletedAt: { $ne: null } });
        runPreHooks('findOne', q);
        expect(q.where).not.toHaveBeenCalled();
    });

    it('respects { withDeleted: true }', () => {
        const q = fakeQuery({}, { withDeleted: true });
        runPreHooks('find', q);
        expect(q.where).not.toHaveBeenCalled();
    });

    it('prepends a $match to aggregations', () => {
        const pipeline: any[] = [{ $group: { _id: null } }];
        runPreHooks('aggregate', { options: {}, pipeline: () => pipeline });
        expect(pipeline[0]).toEqual({ $match: { deletedAt: null } });
    });
});

describe('delete rules', () => {
    it('requires a reason of 3–500 characters', () => {
        expect(() => requireDeleteReason(undefined)).toThrow(/reason/i);
        expect(() => requireDeleteReason('  ab ')).toThrow(/at least 3/);
        expect(() => requireDeleteReason('x'.repeat(501))).toThrow(/at most 500/);
        expect(requireDeleteReason('  Duplicate task  ')).toBe('Duplicate task');
    });

    it('treats only admin roles as company admins', () => {
        expect(isCompanyAdminRole('COMPANY_ADMIN')).toBe(true);
        expect(isCompanyAdminRole('Admin')).toBe(true);
        expect(isCompanyAdminRole('SUPER_ADMIN')).toBe(true);
        expect(isCompanyAdminRole('MANAGER')).toBe(false);
        expect(isCompanyAdminRole('EMPLOYEE')).toBe(false);
        expect(isCompanyAdminRole(undefined)).toBe(false);
    });
});
