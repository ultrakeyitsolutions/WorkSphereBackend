import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../src/modules/timesheet/timesheet-approval.model', () => ({
    TimesheetApproval: { findOne: vi.fn(), findOneAndUpdate: vi.fn(), exists: vi.fn() },
}));
vi.mock('../src/modules/companyadmin/invitations/company-member.model', () => ({
    CompanyMember: { findOne: vi.fn() },
}));

import { Types } from 'mongoose';
import { TimesheetService } from '../src/modules/timesheet/timesheet.service';
import { TimesheetApproval } from '../src/modules/timesheet/timesheet-approval.model';
import { CompanyMember } from '../src/modules/companyadmin/invitations/company-member.model';
import { TimesheetApprovalStatus } from '../src/modules/timesheet/timesheet.types';

const companyId = new Types.ObjectId().toString();
const userId = new Types.ObjectId().toString();
const adminId = new Types.ObjectId().toString();
const lean = (v: unknown) => ({ lean: vi.fn().mockResolvedValue(v) });

const approvalDoc = (status: TimesheetApprovalStatus) => ({
    _id: new Types.ObjectId(),
    status,
    rejectionReason: undefined as string | undefined,
    save: vi.fn().mockResolvedValue(undefined),
});

beforeEach(() => {
    vi.resetAllMocks();
});

describe('Timesheet submit', () => {
    it('submits when nothing overlaps', async () => {
        vi.mocked(TimesheetApproval.findOne).mockReturnValue(lean(null) as any);
        vi.mocked(TimesheetApproval.findOneAndUpdate).mockResolvedValue({ status: 'SUBMITTED' } as any);
        const res = await TimesheetService.submitTimesheet(companyId, userId, '2026-12-01', '2026-12-07');
        expect(res.status).toBe('SUBMITTED');
        // A resubmit clears the old rejection note
        const update = vi.mocked(TimesheetApproval.findOneAndUpdate).mock.calls[0][1] as any;
        expect(update.$unset).toHaveProperty('rejectionReason');
    });

    it('blocks dates that overlap a period already waiting or approved', async () => {
        vi.mocked(TimesheetApproval.findOne).mockReturnValue(
            lean({ status: 'APPROVED', periodStart: new Date('2026-12-01T00:00:00Z'), periodEnd: new Date('2026-12-07T23:59:59Z') }) as any
        );
        await expect(TimesheetService.submitTimesheet(companyId, userId, '2026-12-05', '2026-12-11')).rejects.toThrow(/already approved/);
    });
});

describe('Timesheet review', () => {
    it('approves only a submitted timesheet', async () => {
        const doc = approvalDoc(TimesheetApprovalStatus.REJECTED);
        vi.mocked(TimesheetApproval.findOne).mockResolvedValue(doc as any);
        await expect(TimesheetService.reviewTimesheet(companyId, adminId, doc._id.toString(), 'APPROVE')).rejects.toThrow(/waiting for approval/);

        const ok = approvalDoc(TimesheetApprovalStatus.SUBMITTED);
        vi.mocked(TimesheetApproval.findOne).mockResolvedValue(ok as any);
        await TimesheetService.reviewTimesheet(companyId, adminId, ok._id.toString(), 'APPROVE');
        expect(ok.status).toBe('APPROVED');
        expect(ok.save).toHaveBeenCalled();
    });

    it('locks only an approved timesheet, and nothing changes a locked one', async () => {
        const submitted = approvalDoc(TimesheetApprovalStatus.SUBMITTED);
        vi.mocked(TimesheetApproval.findOne).mockResolvedValue(submitted as any);
        await expect(TimesheetService.reviewTimesheet(companyId, adminId, submitted._id.toString(), 'LOCK')).rejects.toThrow(/Approve the timesheet/);

        const locked = approvalDoc(TimesheetApprovalStatus.LOCKED);
        vi.mocked(TimesheetApproval.findOne).mockResolvedValue(locked as any);
        await expect(TimesheetService.reviewTimesheet(companyId, adminId, locked._id.toString(), 'REJECT', 'x')).rejects.toThrow(/locked/);
    });

    it('needs a reason to send a timesheet back', async () => {
        const doc = approvalDoc(TimesheetApprovalStatus.SUBMITTED);
        vi.mocked(TimesheetApproval.findOne).mockResolvedValue(doc as any);
        await expect(TimesheetService.reviewTimesheet(companyId, adminId, doc._id.toString(), 'REJECT', '  ')).rejects.toThrow(/reason/);
    });
});

describe('Timesheet correction', () => {
    it('refuses to change a day inside a locked timesheet', async () => {
        vi.mocked(CompanyMember.findOne).mockReturnValue(lean({ _id: 'm' }) as any);
        vi.mocked(TimesheetApproval.exists).mockResolvedValue({ _id: 'x' } as any);
        await expect(
            TimesheetService.correctDay(companyId, adminId, { userId, date: '2026-12-02', checkOut: '18:00', reason: 'Forgot' })
        ).rejects.toThrow(/locked/);
    });

    it('refuses people outside the company', async () => {
        vi.mocked(CompanyMember.findOne).mockReturnValue(lean(null) as any);
        await expect(
            TimesheetService.correctDay(companyId, adminId, { userId, date: '2026-12-02', checkOut: '18:00', reason: 'Forgot' })
        ).rejects.toThrow();
        expect(TimesheetApproval.exists).not.toHaveBeenCalled();
    });
});
