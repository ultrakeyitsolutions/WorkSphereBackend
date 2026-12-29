/**
 * A report as a file: a formatted Excel workbook (the web) or CSV (the mobile app). Both come from
 * the same document, so labels, dates and percentages read the same in each.
 */
import ExcelJS from 'exceljs';
import { REPORT_TYPES, type ReportTypeKey } from '../constants/report.constants';

export type ReportFormat = 'xlsx' | 'csv';
export interface ReportFile { filename: string; contentType: string; content: string | Buffer }

type Cell = string | number | null | undefined | { percent: number | null } | { date: Date; time: boolean };
interface Table { title: string; headers: string[]; rows: Cell[][] }
interface Summary { title: string; pairs: Array<[string, Cell]> }
export interface ReportDocument { title: string; about: Array<[string, string]>; sections: Array<Table | Summary>; endDate: string }

const NONE = 'N/A';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const two = (n: number) => String(n).padStart(2, '0');
/** Dates are kept as the wall clock of the company, in UTC fields: a spreadsheet has no time zones. */
const dateText = ({ date: d, time }: { date: Date; time: boolean }) =>
    `${two(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}${time ? ` ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}` : ''}`;

/** "in_progress" → "In progress", "NON_COMPLIANCE" → "Non compliance". */
const words = (value: unknown): string => {
    const text = String(value ?? '').replace(/[_-]+/g, ' ').trim().toLowerCase();
    return text.charAt(0).toUpperCase() + text.slice(1);
};
const yesNo = (value: unknown) => (value ? 'Yes' : 'No');
const percent = (value: number | null | undefined): Cell => ({ percent: value ?? null });

/** A calendar day (YYYY-MM-DD) or an instant, in the company's time zone. */
function moment(value: unknown, timezone: string, time: boolean): Cell {
    if (!value) return null;
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return { date: new Date(`${value}T00:00:00Z`), time: false };
    const at = new Date(value as string | Date);
    if (Number.isNaN(at.getTime())) return null;
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
        timeZone: timezone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23',
    }).formatToParts(at).map((p) => [p.type, Number(p.value)]));
    return { date: new Date(Date.UTC(parts.year, parts.month - 1, parts.day, time ? parts.hour : 0, time ? parts.minute : 0)), time };
}

/** totalTasksAssigned → "Total tasks assigned"; ...Rate and ...Percentage hold percentages. */
export function summaryOf(title: string, values: Record<string, unknown> | undefined): Summary {
    const pairs = Object.entries(values ?? {})
        .filter(([key, value]) => (value === null || typeof value !== 'object') && !(key === 'pendingTasks' && 'openTasks' in values!))
        .map(([key, value]): [string, Cell] => {
            const isPercent = /(Percentage|Rate)$/.test(key);
            const label = words(key.replace(/(Percentage|Count)$/, '').replace(/([a-z])([A-Z0-9])/g, '$1 $2').replace(/(\d)([A-Z])/g, '$1 $2'));
            return [label, isPercent ? percent(value as number | null) : (value as Cell) ?? NONE];
        });
    return { title, pairs };
}

function sectionsOf(type: ReportTypeKey, data: any, timezone: string): Array<Table | Summary> {
    const day = (value: unknown) => moment(value, timezone, false);
    const time = (value: unknown) => moment(value, timezone, true);
    const table = (title: string, headers: string[], rows: any[] | undefined, cells: (row: any) => Cell[]): Table => ({ title, headers, rows: (rows ?? []).map(cells) });
    switch (type) {
        case 'TEAM_PERFORMANCE': return [
            summaryOf('Summary', data.summary),
            table('Teams', ['Team', 'Code', 'Lead', 'Members', 'Projects', 'Total tasks', 'Open', 'Completed', 'Overdue', 'Blocked', 'Completed in period', 'On time', 'Completion'], data.breakdown,
                (b) => [b.teamName, b.teamCode, b.lead?.name, b.membersCount, b.projectsCount, b.totalTasks, b.openTasks, b.completedTasks, b.overdueTasks, b.blockedTasks, b.completedInPeriod, percent(b.onTimeRate), percent(b.completionPercentage)]),
        ];
        case 'EMPLOYEE_PERFORMANCE': return [
            table('Employees', ['Employee', 'Email', 'Total tasks', 'Open', 'Completed', 'Overdue', 'Blocked', 'Reopened', 'Completed in period', 'Done on time', 'Done late', 'On time', 'Completion', 'Workload', 'Present days', 'Late days', 'Working hours'], data.records,
                (r) => [r.name, r.email, r.totalTasksAssigned, r.openTasks, r.completedTasks, r.overdueTasks, r.blockedTasks, r.reopenedTasks, r.completedInPeriod, r.completedOnTime, r.completedLate, percent(r.onTimeDeliveryPercentage), percent(r.taskCompletionPercentage), words(r.workloadStatus), r.attendance?.presentDays, r.attendance?.lateDays, r.attendance?.totalWorkingHours]),
        ];
        case 'PROJECT_PERFORMANCE': return [
            summaryOf('Summary', data.summary),
            table('Projects', ['Project', 'Status', 'Health', 'Priority', 'Owner', 'Planned end', 'Days to deadline', 'Total tasks', 'Completed', 'Open', 'Overdue', 'Blocked', 'Completed in period', 'On time', 'Progress'], data.records,
                (r) => [r.name, words(r.status), words(r.health), words(r.priority), r.owner?.name, day(r.plannedEndDate), r.daysToDeadline, r.totalTasks, r.completedTasks, r.pendingTasks, r.overdueTasks, r.blockersCount, r.completedInPeriod, percent(r.onTimeRate), percent(r.progressPercentage)]),
        ];
        case 'TASK_MANAGEMENT': return [
            summaryOf('Summary', data.metrics),
            table('By status', ['Status', 'Tasks'], data.byStatus, (s) => [words(s.state), s.count]),
            table('By priority', ['Priority', 'Open', 'Overdue'], data.byPriority, (p) => [words(p.priority), p.open, p.overdue]),
            table('By project', ['Project', 'Total', 'Open', 'Completed', 'Overdue', 'Completed in period'], data.byProject, (p) => [p.name, p.count, p.open, p.completed, p.overdue, p.completedInPeriod]),
            table('By employee', ['Employee', 'Total', 'Open', 'Completed', 'Overdue', 'Completed in period'], data.byEmployee, (e) => [e.name, e.count, e.open, e.completed, e.overdue, e.completedInPeriod]),
        ];
        case 'ATTENDANCE_TIMESHEET': return [
            summaryOf('Summary', data.summary),
            table('Employees', ['Employee', 'Email', 'Present days', 'Absent days', 'Leave days', 'Half days', 'Late check-ins', 'Late minutes', 'Early check-outs', 'Missing check-outs', 'Working hours', 'Overtime hours', 'Average hours a day', 'Attendance'], data.records,
                (r) => [r.name, r.email, r.presentDays, r.absentDays, r.leaveDays, r.halfDays, r.lateCheckIns, r.lateMinutes, r.earlyCheckOuts, r.missingCheckOuts, r.totalWorkingHours, r.overtimeHours, r.averageHoursPerDay, percent(r.attendanceRate)]),
        ];
        case 'WORKLOAD_DISTRIBUTION': return [
            summaryOf('Summary', data.summary),
            table('Employees', ['Employee', 'Email', 'Open tasks', 'Overdue', 'Blocked', 'High or critical', 'Due this week', 'Estimated open hours', 'Workload'], data.records,
                (r) => [r.name, r.email, r.activeTasks, r.overdueTasks, r.blockedTasks, r.criticalTasks, r.dueThisWeek, r.estimatedOpenHours, words(r.workloadStatus)]),
        ];
        case 'ESCALATION_COMPLIANCE': return [
            summaryOf('Summary', data.summary),
            table('Cases', ['Employee', 'Email', 'Category', 'Level', 'Status', 'Occurrences', 'Assigned manager', 'Due', 'Overdue', 'Explanation given', 'Raised', 'Resolved'], data.records,
                (r) => [r.employee?.name, r.employee?.email, words(r.category), r.escalationLevel, words(r.status), r.occurrenceCount, r.assignedManager?.name, time(r.dueAt), yesNo(r.isOverdue), yesNo(r.hasExplanation), time(r.createdAt), time(r.resolvedAt)]),
        ];
        case 'TEAM_ACTIVITY': return [
            summaryOf('Summary', { totalActivities: data.summary.totalActivities, listedBelow: data.summary.shown, activeUsers: data.summary.activeUsers }),
            table('Activity', ['When', 'Person', 'Type', 'Task', 'Project', 'Details'], data.records,
                (r) => [time(r.createdAt), r.user?.name, words(r.type), r.task ? `${r.task.number || ''} ${r.task.title || ''}`.trim() : '', r.project?.name, r.content]),
        ];
        case 'DEADLINE_DELIVERY': return [
            summaryOf('Summary', data.summary),
            table('Missed deadlines', ['Title', 'Task no.', 'Project', 'Assigned to', 'Due', 'Days overdue', 'Priority', 'Status'], data.missedDeadlines, (r) => [r.title, r.taskNumber, r.project?.name, r.assignedTo?.name, day(r.dueDate), r.delayDays, words(r.priority), words(r.state)]),
            table('Upcoming deadlines (next 7 days)', ['Title', 'Task no.', 'Project', 'Assigned to', 'Due', 'Days left', 'Priority', 'Status'], data.upcomingDeadlines, (r) => [r.title, r.taskNumber, r.project?.name, r.assignedTo?.name, day(r.dueDate), r.daysRemaining, words(r.priority), words(r.state)]),
            table('Delivered in period', ['Title', 'Task no.', 'Project', 'Assigned to', 'Due', 'Completed on', 'Delivery'], data.deliveredInPeriod, (r) => [r.title, r.taskNumber, r.project?.name, r.assignedTo?.name, day(r.dueDate), day(r.completedOn), words(r.deliveryStatus)]),
        ];
        case 'MANAGEMENT_SUMMARY': return [
            summaryOf('Overview', data.executiveSummary),
            summaryOf('Delivery', data.deliveryOverview),
            summaryOf('Deadlines', data.deadlinesOverview),
            summaryOf('Escalations', data.escalationsOverview),
            { title: 'Recommended actions', pairs: (data.recommendations ?? []).map((r: any): [string, Cell] => [words(r.severity), r.message]) },
        ];
    }
}

export function reportDocument(type: ReportTypeKey, report: { data: any; meta: { reportingPeriod: { period: string; startDate: string; endDate: string; timezone: string }; generatedAt: string } }): ReportDocument {
    const { reportingPeriod: period, generatedAt } = report.meta;
    const text = (value: unknown, time: boolean) => dateText(moment(value, period.timezone, time) as { date: Date; time: boolean });
    const range = period.startDate === period.endDate ? text(period.startDate, false) : `${text(period.startDate, false)} to ${text(period.endDate, false)}`;
    return {
        title: `${REPORT_TYPES[type].label} report`,
        about: [['Period', period.period === 'custom' ? range : `${range} (${words(period.period).toLowerCase()})`], ['Generated', `${text(generatedAt, true)} (${period.timezone})`]],
        sections: sectionsOf(type, report.data, period.timezone),
        endDate: period.endDate,
    };
}

const textOf = (cell: Cell): string => {
    if (cell === null || cell === undefined) return '';
    if (typeof cell !== 'object') return String(cell);
    return 'percent' in cell ? (cell.percent === null ? NONE : `${cell.percent}%`) : dateText(cell);
};

// ── CSV ───────────────────────────────────────────────────────────────────────

/** Escapes a CSV cell and neutralises spreadsheet formula injection. */
export const csvCell = (value: unknown): string => {
    if (value === null || value === undefined) return '';
    let s = value instanceof Date ? value.toISOString() : String(value);
    if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?%?$/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

function toCsv(doc: ReportDocument): string {
    const row = (cells: Cell[]) => cells.map((cell) => csvCell(textOf(cell))).join(',');
    const lines = [row([doc.title]), ...doc.about.map(row), ''];
    for (const section of doc.sections) {
        lines.push(row([section.title]), ...('pairs' in section ? section.pairs : [section.headers, ...section.rows]).map(row), '');
    }
    // The byte order mark makes Excel read it as UTF-8.
    return '\uFEFF' + lines.join('\r\n');
}

// ── Excel ─────────────────────────────────────────────────────────────────────

const HEADER_FILL: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F3A5F' } };
const LINE: Partial<ExcelJS.Border> = { style: 'thin', color: { argb: 'FFD9DEE5' } };
const MUTED = { argb: 'FF6B7280' };
const MIN_WIDTH = 11;
const MAX_WIDTH = 48;

/** Text is always written as text, so nothing a person typed can run as a formula. */
function write(cell: ExcelJS.Cell, value: Cell) {
    if (value !== null && typeof value === 'object') {
        if ('percent' in value) {
            cell.value = value.percent === null ? NONE : Math.round(value.percent * 100) / 10000;
            if (value.percent !== null) cell.numFmt = '0.#%';
            // "0.#%" would print 25% as "25.%".
            if (value.percent !== null && Number.isInteger(value.percent)) cell.numFmt = '0%';
        } else {
            cell.value = value.date;
            cell.numFmt = value.time ? 'dd mmm yyyy hh:mm' : 'dd mmm yyyy';
        }
    } else {
        cell.value = value ?? null;
    }
    if (cell.value === NONE) cell.font = { color: MUTED };
}

async function toWorkbook(doc: ReportDocument): Promise<Buffer> {
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet(doc.title.replace(/ report$/, '').slice(0, 31), {
        views: [{ showGridLines: false }],
        pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
    });
    const widths: number[] = [];
    const measure = (column: number, text: string) => { widths[column] = Math.min(MAX_WIDTH, Math.max(widths[column] ?? MIN_WIDTH, text.length + 3)); };

    sheet.addRow([doc.title]).font = { bold: true, size: 16 };
    for (const [label, value] of doc.about) {
        const row = sheet.addRow([label, value]);
        row.getCell(1).font = { color: MUTED };
        measure(0, label);
    }
    for (const section of doc.sections) {
        sheet.addRow([]);
        sheet.addRow([section.title]).font = { bold: true, size: 12 };
        if ('pairs' in section) {
            if (section.pairs.length === 0) sheet.addRow(['Nothing to show']).font = { color: MUTED };
            for (const [label, value] of section.pairs) {
                const row = sheet.addRow([label]);
                write(row.getCell(2), value);
                row.getCell(2).alignment = { horizontal: 'left', vertical: 'top' };
                for (const column of [1, 2]) row.getCell(column).border = { bottom: LINE };
                measure(0, label);
            }
            continue;
        }
        if (section.rows.length === 0) {
            sheet.addRow(['No records for this period']).font = { color: MUTED };
            continue;
        }
        const isText = section.headers.map((_, i) => section.rows.every((r) => typeof (r[i] ?? '') === 'string'));
        const header = sheet.addRow(section.headers);
        header.height = 32;
        section.headers.forEach((label, i) => {
            const cell = header.getCell(i + 1);
            cell.fill = HEADER_FILL;
            cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
            cell.alignment = { horizontal: isText[i] ? 'left' : 'right', vertical: 'middle', wrapText: true };
            // Long headings wrap onto two lines; a single word never breaks.
            measure(i, label.split(' ').reduce((a, b) => (a.length >= b.length ? a : b), ''));
        });
        for (const values of section.rows) {
            const row = sheet.addRow([]);
            section.headers.forEach((_, i) => {
                const cell = row.getCell(i + 1);
                write(cell, values[i]);
                cell.border = { bottom: LINE };
                cell.alignment = { horizontal: isText[i] ? 'left' : 'right', vertical: 'top', wrapText: isText[i] };
                measure(i, textOf(values[i]));
            });
        }
    }
    widths.forEach((width, i) => { sheet.getColumn(i + 1).width = width; });
    return Buffer.from(await book.xlsx.writeBuffer());
}

export async function reportFile(doc: ReportDocument, format: ReportFormat): Promise<ReportFile> {
    const filename = `${doc.title.replace(/ report$/, '').replace(/[^A-Za-z0-9]+/g, '_')}_${doc.endDate}.${format}`;
    return format === 'xlsx'
        ? { filename, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', content: await toWorkbook(doc) }
        : { filename, contentType: 'text/csv; charset=utf-8', content: toCsv(doc) };
}
