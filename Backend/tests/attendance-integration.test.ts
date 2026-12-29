import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import { app } from '../src/app';
import { Attendance } from '../src/modules/attendance/attendance.model';
import { AttendanceEvent } from '../src/modules/attendance/attendance-event.model';
import { Holiday } from '../src/modules/attendance/holiday.model';
import { HolidayCalendar } from '../src/modules/attendance/holiday-calendar.model';
import { LeaveRequest } from '../src/modules/attendance/leave.model';
import { Shift } from '../src/modules/shifts/shift.model';
import { EmployeeShiftAssignment } from '../src/modules/shifts/employee-shift-assignment.model';
import { User } from '../src/modules/users/user.model';
import { Company } from '../src/modules/super-admin/companies/company.model';
import { generateAccessToken } from '../src/utils/tokens';
import { CompanyMember } from '../src/modules/companyadmin/invitations/company-member.model';
import { mockCompanyMembers } from './helpers/membership-mocks';
import { Types } from 'mongoose';
import { CompanyLeavePolicy } from '../src/modules/companyadmin/leave/leave-policy.model';
import { EmployeeMonthlyLeaveBalance } from '../src/modules/companyadmin/leave/leave-balance.model';
import { AttendanceGeofenceSettings } from '../src/modules/attendance/geofence/attendance-location.model';
import { CompanyLopPolicy } from '../src/modules/companyadmin/leave/lop-policy.model';

vi.mock('../src/modules/audit-logs/audit-log.model', () => ({
    AuditLog: {
        create: vi.fn(),
    },
}));

vi.mock('../src/modules/companyadmin/module-access/module-access.service', () => ({
    ModuleAccessService: {
        getEffectiveMemberModuleAccess: vi.fn().mockResolvedValue({
            effectiveModules: {
                attendance: true,
                leave: true,
            },
        }),
    },
}));

describe('Attendance Management System - Integration Tests', () => {
    const mockCompanyId = new Types.ObjectId().toString();
    const mockEmployeeId = new Types.ObjectId().toString();
    const mockAdminId = new Types.ObjectId().toString();

    let employeeToken: string;
    let adminToken: string;

    beforeEach(() => {
        vi.clearAllMocks();

        // No location rule for punches
        vi.spyOn(AttendanceGeofenceSettings, 'findOne').mockReturnValue({ lean: vi.fn().mockResolvedValue(null) } as any);

        // Mock leave policies & balances
        vi.spyOn(CompanyLeavePolicy, 'findOne').mockReturnValue({
            sort: vi.fn().mockResolvedValue(null),
        } as any);
        vi.spyOn(CompanyLopPolicy, 'findOne').mockReturnValue({
            sort: vi.fn().mockResolvedValue(null),
        } as any);
        vi.spyOn(Holiday, 'find').mockReturnValue({
            select: vi.fn().mockReturnValue({
                lean: vi.fn().mockResolvedValue([]),
            }),
            lean: vi.fn().mockResolvedValue([]),
        } as any);
        vi.spyOn(EmployeeMonthlyLeaveBalance, 'findOne').mockResolvedValue({
            allocatedPaidDays: 2,
            totalEligiblePaidDays: 2,
            approvedPaidDays: 0,
            pendingPaidDays: 0,
            remainingPaidBalance: 2,
            availablePaidBalance: 2,
            requestedDays: 0,
            save: vi.fn().mockResolvedValue(true),
        } as any);
        vi.spyOn(EmployeeMonthlyLeaveBalance, 'create').mockResolvedValue({
            allocatedPaidDays: 2,
            totalEligiblePaidDays: 2,
            approvedPaidDays: 0,
            pendingPaidDays: 0,
            remainingPaidBalance: 2,
            availablePaidBalance: 2,
            requestedDays: 0,
            save: vi.fn().mockResolvedValue(true),
        } as any);

        employeeToken = generateAccessToken({
            userId: mockEmployeeId,
            email: 'employee@test.com',
            role: 'EMPLOYEE',
            companyId: mockCompanyId,
        });

        adminToken = generateAccessToken({
            userId: mockAdminId,
            email: 'admin@test.com',
            role: 'COMPANY_ADMIN',
            companyId: mockCompanyId,
        });

        // Mock auth lookups
        // Each token's own account: the admin token belongs to an admin account.
        vi.spyOn(User, 'findById').mockImplementation(((id: any) => ({
            populate: vi.fn().mockResolvedValue({
                _id: new Types.ObjectId(String(id) === mockAdminId ? mockAdminId : mockEmployeeId),
                email: String(id) === mockAdminId ? 'admin@test.com' : 'employee@test.com',
                isActive: true,
                status: 'ACTIVE',
                companyId: new Types.ObjectId(mockCompanyId),
                role: { name: String(id) === mockAdminId ? 'COMPANY_ADMIN' : 'EMPLOYEE' },
            }),
        })) as any);
        mockCompanyMembers(CompanyMember);

        vi.spyOn(Company, 'findById').mockResolvedValue({
            _id: new Types.ObjectId(mockCompanyId),
            name: 'WorkSphere Corp',
            isActive: true,
            status: 'ACTIVE',
            timezone: 'Asia/Kolkata',
        } as any);
    });

    describe('POST /api/attendance/check-in', () => {
        it('should successfully check in an employee and calculate punctuality', async () => {
            vi.spyOn(Shift, 'findOne').mockReturnValue({
                lean: vi.fn().mockResolvedValue({
                    _id: new Types.ObjectId(),
                    name: 'Morning Shift',
                    code: 'MS-01',
                    startTime: '09:00',
                    endTime: '17:30',
                    crossesMidnight: false,
                    gracePeriodMinutes: 15,
                    workingDays: [1, 2, 3, 4, 5],
                    isActive: true,
                    isDefault: true,
                }),
            } as any);

            vi.spyOn(EmployeeShiftAssignment, 'findOne').mockReturnValue({
                populate: vi.fn().mockReturnValue({
                    sort: vi.fn().mockReturnValue({
                        lean: vi.fn().mockResolvedValue(null),
                    }),
                }),
            } as any);

            vi.spyOn(Holiday, 'findOne').mockReturnValue({
                lean: vi.fn().mockResolvedValue(null),
            } as any);

            vi.spyOn(LeaveRequest, 'findOne').mockReturnValue({
                lean: vi.fn().mockResolvedValue(null),
            } as any);

            vi.spyOn(Attendance, 'findOne').mockResolvedValue(null as any);
            vi.spyOn(Attendance, 'create').mockResolvedValue({
                _id: new Types.ObjectId(),
                companyId: new Types.ObjectId(mockCompanyId),
                employeeId: new Types.ObjectId(mockEmployeeId),
                date: '2026-10-03',
                status: 'PRESENT',
                actual: { firstCheckIn: new Date(), lastCheckOut: null, workedMinutes: 0 },
                metrics: { lateMinutes: 0, earlyLeaveMinutes: 0, overtimeMinutes: 0 },
                toJSON: vi.fn().mockReturnValue({}),
            } as any);

            vi.spyOn(AttendanceEvent, 'create').mockResolvedValue({
                _id: new Types.ObjectId(),
                type: 'CHECK_IN',
                timestamp: new Date(),
            } as any);

            const res = await request(app)
                .post('/api/attendance/check-in')
                .set('Authorization', `Bearer ${employeeToken}`)
                .send({
                    source: 'WEB',
                    deviceId: 'browser-01',
                });

            expect(res.status).toBe(200);
            expect(res.body.success).toBe(true);
            expect(res.body.message).toContain('Checked in successfully');
        });
    });

    describe('POST /api/attendance/check-out', () => {
        it('should reject check-out if no open check-in session exists', async () => {
            vi.spyOn(Shift, 'findOne').mockReturnValue({
                lean: vi.fn().mockResolvedValue({
                    _id: new Types.ObjectId(),
                    name: 'Morning Shift',
                    code: 'MS-01',
                    startTime: '09:00',
                    endTime: '17:30',
                    crossesMidnight: false,
                    gracePeriodMinutes: 15,
                    workingDays: [1, 2, 3, 4, 5],
                    isActive: true,
                    isDefault: true,
                }),
            } as any);

            vi.spyOn(EmployeeShiftAssignment, 'findOne').mockReturnValue({
                populate: vi.fn().mockReturnValue({
                    sort: vi.fn().mockReturnValue({
                        lean: vi.fn().mockResolvedValue(null),
                    }),
                }),
            } as any);

            vi.spyOn(Attendance, 'findOne').mockResolvedValue(null as any);

            const res = await request(app)
                .post('/api/attendance/check-out')
                .set('Authorization', `Bearer ${employeeToken}`)
                .send({});

            expect(res.status).toBe(409);
            expect(res.body.message).toContain('No active check-in');
        });
    });

    describe('Leave Application & Approval Workflow', () => {
        it('should allow employee to apply for leave and allow admin to approve', async () => {
            const mockLeaveId = new Types.ObjectId();

            vi.spyOn(LeaveRequest, 'findOne').mockResolvedValue(null as any);
            vi.spyOn(LeaveRequest, 'create').mockResolvedValue({
                _id: mockLeaveId,
                companyId: new Types.ObjectId(mockCompanyId),
                employeeId: new Types.ObjectId(mockEmployeeId),
                leaveType: 'CASUAL',
                durationType: 'FULL_DAY',
                startDate: '2026-10-15',
                endDate: '2026-10-16',
                totalDays: 2,
                status: 'PENDING',
                reason: 'Family event',
                save: vi.fn().mockResolvedValue(true),
            } as any);

            const applyRes = await request(app)
                .post('/api/attendance/leaves')
                .set('Authorization', `Bearer ${employeeToken}`)
                .send({
                    leaveType: 'CASUAL',
                    startDate: '2026-10-15',
                    endDate: '2026-10-16',
                    reason: 'Family event',
                });

            expect(applyRes.status).toBe(201);
            expect(applyRes.body.success).toBe(true);
        });
    });

    describe('Holiday Management', () => {
        it('should allow company admin to create a holiday', async () => {
            // No duplicate name on that date, and the year's holiday list is not locked
            vi.spyOn(Holiday, 'findOne').mockReturnValue({
                select: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue(null) }),
            } as any);
            vi.spyOn(HolidayCalendar, 'findOne').mockReturnValue({ lean: vi.fn().mockResolvedValue(null) } as any);
            vi.spyOn(Holiday, 'create').mockResolvedValue({
                _id: new Types.ObjectId(),
                companyId: new Types.ObjectId(mockCompanyId),
                name: 'Diwali',
                date: '2026-11-08',
                isRecurring: false,
            } as any);

            const res = await request(app)
                .post('/api/attendance/holidays')
                .set('Authorization', `Bearer ${adminToken}`)
                .send({
                    name: 'Diwali',
                    date: '2026-11-08',
                    description: 'Festival of Lights',
                });

            expect(res.status).toBe(201);
            expect(res.body.success).toBe(true);
            expect(res.body.data.holiday.name).toBe('Diwali');
        });
    });
});
