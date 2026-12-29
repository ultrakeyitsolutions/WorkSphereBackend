/** The report file: readable labels, real numbers, percentages and dates, and text that never runs as a formula. */
import { describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import { reportDocument, reportFile } from '../src/modules/manager/services/report-file';

const meta = { reportingPeriod: { period: 'last_7_days', startDate: '2026-12-22', endDate: '2026-12-28', timezone: 'Asia/Kolkata' }, generatedAt: '2026-12-28T14:09:40.047Z' };
const doc = () => reportDocument('TEAM_PERFORMANCE', {
    meta,
    data: {
        summary: { totalTasksAssigned: 4, openTasks: 3, pendingTasks: 3, dueNext7Days: 1, taskCompletionPercentage: 25, onTimeRate: null, nested: {} },
        breakdown: [{ teamName: '=HYPERLINK("x")', teamCode: 'TECH-1', lead: { name: 'Lead' }, membersCount: 7, projectsCount: 0, totalTasks: 4, openTasks: 3, completedTasks: 1, overdueTasks: 2, blockedTasks: 0, completedInPeriod: 0, onTimeRate: null, completionPercentage: 33.3 }],
    },
});

describe('report file', () => {
    it('writes a readable CSV', async () => {
        const file = await reportFile(doc(), 'csv');
        expect(file.filename).toBe('Team_Productivity_2026-12-28.csv');
        expect(String(file.content).split('\r\n').slice(0, 11)).toEqual([
            '\uFEFFTeam Productivity report', 'Period,22 Dec 2026 to 28 Dec 2026 (last 7 days)', 'Generated,28 Dec 2026 19:39 (Asia/Kolkata)', '',
            'Summary', 'Total tasks assigned,4', 'Open tasks,3', 'Due next 7 days,1', 'Task completion,25%', 'On time rate,N/A', '',
        ]);
        expect(String(file.content)).toContain(`"'=HYPERLINK(""x"")",TECH-1`);
    });

    it('writes a formatted workbook', async () => {
        const file = await reportFile(doc(), 'xlsx');
        const book = new ExcelJS.Workbook();
        await book.xlsx.load(file.content as any);
        const sheet = book.worksheets[0];
        expect(sheet.name).toBe('Team Productivity');
        const rowOf = (text: string) => { let found = 0; sheet.eachRow((row, n) => { if (row.getCell(1).value === text) found = n; }); return sheet.getRow(found); };
        const completion = rowOf('Task completion').getCell(2);
        expect([completion.value, completion.numFmt]).toEqual([0.25, '0%']);
        const header = rowOf('Team');
        expect(header.getCell(1).font?.bold).toBe(true);
        const team = rowOf('=HYPERLINK("x")');
        expect(team.getCell(1).type).toBe(ExcelJS.ValueType.String);
        expect([team.getCell(4).value, team.getCell(12).value, team.getCell(13).value]).toEqual([7, 'N/A', 0.333]);
        // Every column fits its longest value.
        expect(sheet.getColumn(1).width).toBeGreaterThanOrEqual('Total tasks assigned'.length);
    });

    it('keeps real dates in the company time zone', async () => {
        const file = await reportFile(reportDocument('TEAM_ACTIVITY', { meta, data: { summary: { totalActivities: 1, shown: 1, activeUsers: 1 }, records: [{ createdAt: '2026-12-27T20:00:00.000Z', user: { name: 'A' }, type: 'STATUS_CHANGED', content: 'x' }] } }), 'csv');
        expect(String(file.content)).toContain('28 Dec 2026 01:30,A,Status changed');
    });
});
