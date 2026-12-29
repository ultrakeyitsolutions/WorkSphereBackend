/**
 * Membership records for test files that replace the models with mocks instead of
 * using a database. With `company-role` enforced, `authenticate` and the services read
 * the membership of the person in the session's company (see
 * src/modules/access-control/actor.service.ts), so a mocked user needs one too, as a
 * real member always has.
 */
import { Types } from 'mongoose';
import { vi } from 'vitest';

/** A stand-in for a Mongoose query: awaited directly or through select/lean/populate/sort/exec. */
export function queryOf<T>(value: T): any {
    const query: any = Promise.resolve(value);
    for (const method of ['select', 'lean', 'populate', 'sort', 'limit', 'skip', 'session']) {
        query[method] = () => query;
    }
    query.exec = () => Promise.resolve(value);
    return query;
}

export interface MembershipRecord {
    status?: 'ACTIVE' | 'INACTIVE' | 'SUSPENDED';
    memberType?: 'EMPLOYEE' | 'MANAGER' | 'CLIENT';
}

/**
 * Answers `CompanyMember.findOne` from a table of records.
 *
 * @param records keyed by `userId` or by `userId:companyId`; `null` means no record
 * @param fallback for everyone not in the table: an active employee by default;
 *        'original' leaves those calls to the method that was there before
 */
export function mockCompanyMembers(
    model: { findOne?: unknown },
    records: Record<string, MembershipRecord | null> = {},
    fallback: MembershipRecord | null | 'original' = { status: 'ACTIVE', memberType: 'EMPLOYEE' }
) {
    if (typeof model.findOne !== 'function') model.findOne = () => queryOf(null);
    const original = model.findOne as (...args: any[]) => any;
    return vi.spyOn(model as { findOne: (...args: any[]) => any }, 'findOne').mockImplementation(function (this: unknown, ...args: any[]) {
        const filter = args[0] ?? {};
        const userId = String(filter.userId ?? '');
        const companyId = String(filter.companyId ?? '');
        const listed = `${userId}:${companyId}` in records ? records[`${userId}:${companyId}`] : userId in records ? records[userId] : undefined;
        if (listed === undefined && fallback === 'original') return original.apply(this, args);
        const record = listed === undefined ? fallback : listed;
        if (!record || record === 'original') return queryOf(null);
        const member = { _id: new Types.ObjectId(), userId, companyId, status: 'ACTIVE', memberType: 'EMPLOYEE', ...record };
        if (filter.status && filter.status !== member.status) return queryOf(null);
        return queryOf(member);
    });
}
