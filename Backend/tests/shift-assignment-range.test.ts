import { describe, it, expect, vi, beforeEach } from 'vitest';
import mongoose, { Types } from 'mongoose';
import { EmployeeShiftAssignmentService } from '../src/modules/shifts/employee-shift-assignment.service';
import { EmployeeShiftAssignment } from '../src/modules/shifts/employee-shift-assignment.model';
import { Shift } from '../src/modules/shifts/shift.model';
import CompanyMember from '../src/modules/companyadmin/invitations/company-member.model';
import User from '../src/modules/users/user.model';
import { AuditLogService } from '../src/modules/audit-logs/audit-log.service';
import { NotificationEventBus } from '../src/modules/notifications/notification.event-bus';

/**
 * A new assignment replaces whatever the employee had for its date range:
 * older ones are trimmed, split around a temporary change, pushed back, or cancelled.
 */
describe('Shift assignment — range replacement', () => {
    const companyId = new Types.ObjectId().toString();
    const actorId = new Types.ObjectId().toString();
    const empId = new Types.ObjectId();
    const newShiftId = new Types.ObjectId();
    const oldShiftId = new Types.ObjectId();

    let existing: any[] = [];
    let writtenOps: any[] = [];

    const chain = (value: any) => {
        const q: any = { session: () => q, select: () => q, lean: async () => value };
        return q;
    };

    beforeEach(() => {
        vi.restoreAllMocks();
        existing = [];
        writtenOps = [];

        vi.spyOn(Shift, 'findOne').mockImplementation(
            () => chain({ _id: newShiftId, name: 'Night', code: 'NGT', startTime: '22:00', endTime: '06:00', isActive: true }) as any
        );
        vi.spyOn(CompanyMember, 'find').mockImplementation(() => chain([{ userId: empId }]) as any);
        vi.spyOn(User, 'find').mockImplementation(() => chain([]) as any);
        vi.spyOn(EmployeeShiftAssignment, 'find').mockImplementation(() => chain(existing) as any);
        vi.spyOn(EmployeeShiftAssignment, 'bulkWrite').mockImplementation((async (ops: any[]) => {
            writtenOps = ops;
            return {} as any;
        }) as any);
        vi.spyOn(mongoose, 'startSession').mockResolvedValue({
            withTransaction: async (fn: () => Promise<void>) => fn(),
            endSession: async () => undefined,
        } as any);
        vi.spyOn(AuditLogService, 'log').mockImplementation(() => undefined as any);
        vi.spyOn(NotificationEventBus, 'getInstance').mockReturnValue({ publish: vi.fn() } as any);
    });

    const assign = (effectiveFrom: string, effectiveTo: string | null = null) =>
        EmployeeShiftAssignmentService.bulkAssignShift(companyId, actorId, {
            employeeIds: [empId.toString()],
            shiftId: newShiftId.toString(),
            effectiveFrom,
            effectiveTo,
        });

    const old = (from: string, to: string | null) => ({
        _id: new Types.ObjectId(),
        employeeId: empId,
        shiftId: oldShiftId,
        effectiveFrom: new Date(`${from}T00:00:00.000Z`),
        effectiveTo: to ? new Date(`${to}T23:59:59.999Z`) : null,
        status: 'ACTIVE',
    });

    const updates = () => writtenOps.filter((o) => o.updateOne).map((o) => o.updateOne.update.$set);
    const inserts = () => writtenOps.filter((o) => o.insertOne).map((o) => o.insertOne.document);

    it('stores plain calendar dates as whole UTC days', async () => {
        await assign('2030-03-10', '2030-03-12');
        const [doc] = inserts();
        expect(doc.effectiveFrom.toISOString()).toBe('2030-03-10T00:00:00.000Z');
        expect(doc.effectiveTo.toISOString()).toBe('2030-03-12T23:59:59.999Z');
        expect(doc.status).toBe('SCHEDULED');
    });

    it('a permanent change ends the previous open-ended assignment the day before', async () => {
        existing = [old('2030-01-01', null)];
        const res = await assign('2030-03-10');
        expect(updates()).toHaveLength(1);
        expect(updates()[0].effectiveTo.toISOString()).toBe('2030-03-09T23:59:59.999Z');
        expect(inserts()).toHaveLength(1);
        expect(res.replacedCount).toBe(1);
    });

    it('a temporary change inside a longer assignment splits it, so the old shift resumes afterwards', async () => {
        existing = [old('2030-01-01', null)];
        await assign('2030-03-10', '2030-03-15');
        expect(updates()[0].effectiveTo.toISOString()).toBe('2030-03-09T23:59:59.999Z');
        const [resume, created] = inserts();
        expect(resume.shiftId).toBe(oldShiftId);
        expect(resume.effectiveFrom.toISOString()).toBe('2030-03-16T00:00:00.000Z');
        expect(resume.effectiveTo).toBeNull();
        expect(created.shiftId).toEqual(newShiftId);
    });

    it('an assignment starting inside the new range but running past it is pushed back', async () => {
        existing = [old('2030-03-12', null)];
        await assign('2030-03-10', '2030-03-15');
        expect(updates()[0].effectiveFrom.toISOString()).toBe('2030-03-16T00:00:00.000Z');
    });

    it('an assignment fully covered by the new one is cancelled', async () => {
        existing = [old('2030-03-11', '2030-03-13')];
        await assign('2030-03-10');
        expect(updates()[0].status).toBe('CANCELLED');
    });

    it('rejects an end date before the start date', async () => {
        await expect(assign('2030-03-10', '2030-03-09')).rejects.toThrow(/earlier/);
    });

    it('rejects people who are not active members', async () => {
        vi.spyOn(CompanyMember, 'find').mockImplementation(() => chain([]) as any);
        await expect(assign('2030-03-10')).rejects.toThrow(/not active members/);
        expect(writtenOps).toHaveLength(0);
    });
});

describe('Shift assignment — status derived from dates', () => {
    const status = (from: string, to: string | null, stored = 'ACTIVE') =>
        EmployeeShiftAssignmentService.effectiveStatus(
            { status: stored, effectiveFrom: `${from}T00:00:00.000Z`, effectiveTo: to ? `${to}T23:59:59.999Z` : null },
            '2030-03-10'
        );

    it('is SCHEDULED before it starts, ACTIVE while running, EXPIRED after', () => {
        expect(status('2030-03-11', null)).toBe('SCHEDULED');
        expect(status('2030-03-10', '2030-03-10')).toBe('ACTIVE');
        expect(status('2030-01-01', null)).toBe('ACTIVE');
        expect(status('2030-01-01', '2030-03-09', 'ACTIVE')).toBe('EXPIRED');
        expect(status('2030-03-20', null, 'ACTIVE')).toBe('SCHEDULED'); // stale stored status is ignored
    });

    it('keeps CANCELLED', () => {
        expect(status('2030-01-01', null, 'CANCELLED')).toBe('CANCELLED');
    });
});
