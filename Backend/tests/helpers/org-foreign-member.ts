/**
 * ORG 12: a company-B membership for cross-company checks.
 *
 * The shared access fixture deliberately creates no CompanyMember in company B (its PR 1–12
 * suites count members), and the ORG 3–11 tests, written before they were first run, looked
 * one up and got null. This returns company B's admin as a member of company B, the same
 * record a real company has, creating it once. Nothing in company A changes.
 */
import { Types } from 'mongoose';
import type { AccessFixture } from './access-fixture';

export async function companyBMember(f: AccessFixture): Promise<any> {
    const CompanyMember: any = f.models.CompanyMember;
    const userId = new Types.ObjectId(f.actors.otherAdmin.userId);
    const existing = await CompanyMember.findOne({ companyId: f.companyB._id, userId }).lean();
    if (existing) return existing;
    const created = await CompanyMember.create({ companyId: f.companyB._id, userId, memberType: 'EMPLOYEE', roleId: new Types.ObjectId(), designationId: new Types.ObjectId() });
    return created.toObject();
}

/** ORG 12: company B's admin signed in to company B (their own company), for cross-tenant requests. */
export async function asCompanyBAdmin(f: AccessFixture, method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, body?: object) {
    const user: any = await (f.models.User as any).findById(f.actors.otherAdmin.userId).lean();
    const token = f.tokenFor(user, 'COMPANY_ADMIN', f.companyB);
    return f.send(token, method, path, body);
}

/** ORG 12: a person who belongs to company B only (no record of any kind in company A). */
export async function companyBOnlyUser(f: AccessFixture): Promise<{ userId: string; companyMemberId: string }> {
    const { User, Role, CompanyMember } = f.models as any;
    const role: any = await Role.findOne({ name: 'User' }).lean();
    const email = `b-only-${Date.now()}-${Math.round(Math.random() * 1e6)}@access.example`;
    const user: any = await User.create({ name: 'B Only', email, password: 'Baseline-Only-Passw0rd!', role: role?._id, companyId: f.companyB._id });
    const member: any = await CompanyMember.create({ companyId: f.companyB._id, userId: user._id, memberType: 'EMPLOYEE', roleId: new Types.ObjectId(), designationId: new Types.ObjectId() });
    return { userId: String(user._id), companyMemberId: String(member._id) };
}
