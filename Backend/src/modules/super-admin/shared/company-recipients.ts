import { Types } from 'mongoose';
import { User } from '../../users/user.model';
import { Company } from '../companies/company.model';
import CompanyMember from '../../companyadmin/invitations/company-member.model';
import { DeletionLogService } from '../../deletion-log/deletion-log.service';

export type RecipientScope = 'ADMINS' | 'ALL_USERS';

export interface Recipient {
    id: string;
    email: string | null;
    name: string | null;
}

/** Active people of one company who should receive a platform message. */
export async function companyRecipients(companyId: string, scope: RecipientScope): Promise<Recipient[]> {
    const cid = new Types.ObjectId(companyId);
    let ids: string[];
    if (scope === 'ADMINS') {
        ids = await DeletionLogService.companyAdminIds(companyId);
    } else {
        const [company, memberIds] = await Promise.all([
            Company.findById(cid).select('adminId').lean(),
            CompanyMember.find({ companyId: cid, status: 'ACTIVE' }).distinct('userId'),
        ]);
        const set = new Set(memberIds.map(String));
        if ((company as any)?.adminId) set.add(String((company as any).adminId));
        ids = [...set];
    }
    if (!ids.length) return [];

    const users = await User.find({
        _id: { $in: ids.map((id) => new Types.ObjectId(id)) },
        status: 'ACTIVE',
        isActive: { $ne: false },
    })
        .select('_id email name')
        .lean();
    return users.map((u: any) => ({ id: String(u._id), email: u.email || null, name: u.name || null }));
}
