/**
 * What a department or team leader may see and decide beyond names and structure. Each is an On / Off
 * switch in Settings → Permissions → Grant Access, off until an admin turns it on, and works only for
 * the units the person leads (unit-access.ts). Reports keep their own switches.
 */
import type { ModuleKey } from '../../companyadmin/module-access/module-access.types';

export const UNIT_WORK_VIEW = 'UNIT_WORK_VIEW';
export const UNIT_ATTENDANCE_VIEW = 'UNIT_ATTENDANCE_VIEW';
export const UNIT_LEAVE_REVIEW = 'UNIT_LEAVE_REVIEW';
export const UNIT_CORRECTION_REVIEW = 'UNIT_CORRECTION_REVIEW';

export const UNIT_SWITCHES: Array<{ key: string; label: string; help: string; page: ModuleKey; module: 'Tasks' | 'Attendance' | 'Leave'; action: 'VIEW' | 'REVIEW'; category: 'TASKS' | 'ATTENDANCE' | 'LEAVE'; routes: string[] }> = [
    { key: UNIT_WORK_VIEW, label: 'See their team’s tasks and projects', help: 'Progress, workload and activity of the department or team they lead', page: 'tasks', module: 'Tasks', action: 'VIEW', category: 'TASKS', routes: ['GET /organization-units/:kind/:id/work', 'GET /organization-units/:kind/:id/tasks', 'GET /organization-units/:kind/:id/activity'] },
    { key: UNIT_ATTENDANCE_VIEW, label: 'See their team’s attendance', help: 'Who is working, on break, late, absent or on leave in the department or team they lead', page: 'attendance', module: 'Attendance', action: 'VIEW', category: 'ATTENDANCE', routes: ['GET /organization-units/:kind/:id/attendance'] },
    { key: UNIT_LEAVE_REVIEW, label: 'Approve their team’s leave', help: 'Approve or reject leave of the department or team they lead, never their own', page: 'leave', module: 'Leave', action: 'REVIEW', category: 'LEAVE', routes: ['PATCH /organization-units/:kind/:id/approvals/leave/:requestId'] },
    { key: UNIT_CORRECTION_REVIEW, label: 'Approve their team’s attendance corrections', help: 'Approve or reject corrected check-in and check-out times, never their own', page: 'attendance', module: 'Attendance', action: 'REVIEW', category: 'ATTENDANCE', routes: ['PATCH /organization-units/:kind/:id/approvals/corrections/:requestId'] },
];
