import { once } from 'events';
import type { Writable } from 'stream';
import type { Response } from 'express';

export function csvCell(v: unknown): string {
    const text = v == null ? '' : v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v);
    // A spreadsheet would run a cell that starts with one of these as a formula. Numbers stay numbers.
    const risky = typeof v !== 'number' && /^[=+\-@\t\r]/.test(text);
    return `"${(risky ? `'${text}` : text).replace(/"/g, '""')}"`;
}

/** Writes row by row, so a large file does not fill the memory. Returns the number of rows. */
export async function writeCsv<T>(out: Writable, columns: [string, (row: T) => unknown][], rows: AsyncIterable<T> | Iterable<T>): Promise<number> {
    out.write(`\uFEFF${columns.map(([title]) => title).join(',')}\r\n`); // BOM: Excel reads it as UTF-8
    let count = 0;
    for await (const row of rows) {
        if (out.destroyed) break;
        count++;
        if (!out.write(`${columns.map(([, value]) => csvCell(value(row))).join(',')}\r\n`)) await once(out, 'drain');
    }
    return count;
}

/** Sends a CSV download. Breaks it off on an error, so half a file can't pass for a complete one. */
export async function sendCsv(res: Response, name: string, write: (out: Writable) => Promise<number>): Promise<number | null> {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}-${new Date().toISOString().slice(0, 10)}.csv"`);
    try {
        const rows = await write(res);
        res.end();
        return rows;
    } catch (err: any) {
        console.error(`[Csv] ${name} failed:`, err?.message);
        res.destroy();
        return null;
    }
}
