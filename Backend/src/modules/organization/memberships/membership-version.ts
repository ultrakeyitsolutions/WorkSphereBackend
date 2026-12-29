/**
 * ORG 7A: Department.membershipVersion. Every write that changes who belongs to a department, or
 * how (primary flag, position, status), increments it in the same transaction, so previews that
 * captured it (transfers, swaps, membership changes) are refused as stale when it moved.
 */
import { ClientSession, Types } from 'mongoose';
import { Department } from '../department.model';

const toOid = (id: unknown) => new Types.ObjectId(String(id));

export async function bumpMembershipVersions(session: ClientSession | null, companyId: string, departmentIds: Iterable<string>): Promise<void> {
    const ids = [...new Set([...departmentIds].filter((id) => Types.ObjectId.isValid(String(id))))];
    if (!ids.length) return;
    await Department.updateMany(
        { _id: { $in: ids.map(toOid) }, companyId: toOid(companyId) },
        { $inc: { membershipVersion: 1 } },
        { session: session ?? undefined, timestamps: false },
    );
}

/** Statuses that hold a department place: a new or reactivated membership may not duplicate them. */
export const HOLDING_STATUSES = ['ACTIVE', 'SUSPENDED'] as const;
