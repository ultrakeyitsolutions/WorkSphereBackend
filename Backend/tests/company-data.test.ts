import { describe, it, expect, afterEach } from 'vitest';
import { env } from '../src/config/env';
import { inflateRawSync } from 'zlib';
import { buildZip } from '../src/utils/zip-writer';
import { toCsv, CompanyDataService } from '../src/modules/super-admin/companies/company-data.service';

/** Reads entries back out of a ZIP produced by buildZip (local headers only). */
function readZip(buf: Buffer) {
    const out: Record<string, string> = {};
    let p = 0;
    while (buf.readUInt32LE(p) === 0x04034b50) {
        const size = buf.readUInt32LE(p + 18);
        const nameLen = buf.readUInt16LE(p + 26);
        const extra = buf.readUInt16LE(p + 28);
        const name = buf.subarray(p + 30, p + 30 + nameLen).toString('utf8');
        const start = p + 30 + nameLen + extra;
        out[name] = inflateRawSync(buf.subarray(start, start + size)).toString('utf8');
        p = start + size;
    }
    return out;
}

describe('zip writer', () => {
    it('round-trips files and ends with a central directory', () => {
        const zip = buildZip([
            { name: 'a.csv', data: 'x,y\r\n1,2' },
            { name: 'notes/readme.txt', data: 'héllo' },
        ]);
        expect(readZip(zip)).toEqual({ 'a.csv': 'x,y\r\n1,2', 'notes/readme.txt': 'héllo' });
        expect(zip.readUInt32LE(zip.length - 22)).toBe(0x06054b50);
        expect(zip.readUInt16LE(zip.length - 22 + 10)).toBe(2);
    });
});

describe('company export CSV', () => {
    it('drops secrets, quotes values and blocks spreadsheet formulas', () => {
        const csv = toCsv([
            { name: 'Ann, B', password: 'p', refreshToken: 't', mfaSecret: 's', note: '=HYPERLINK("x")', __v: 0 },
            { name: 'Cy', extra: { a: 1 } },
        ]);
        const [header, row1, row2] = csv.replace('\uFEFF', '').split('\r\n');
        expect(header).toBe('name,note,extra');
        expect(row1).toBe(`"Ann, B","'=HYPERLINK(""x"")",`);
        expect(row2).toBe('Cy,,"{""a"":1}"');
        expect(csv).not.toMatch(/password|refreshToken|mfaSecret/);
    });
});

describe('purge schedule', () => {
    afterEach(() => {
        env.COMPANY_PURGE_AFTER_DAYS = 0;
    });

    it('is off unless COMPANY_PURGE_AFTER_DAYS is set', () => {
        expect(CompanyDataService.purgeDate({ status: 'DELETED', deletedAt: new Date() })).toBeNull();
    });

    it('is deletedAt + N days, only for deleted, not-yet-purged companies', () => {
        env.COMPANY_PURGE_AFTER_DAYS = 30;
        const deletedAt = new Date('2026-11-01T00:00:00Z');
        expect(CompanyDataService.purgeDate({ status: 'DELETED', deletedAt })?.toISOString()).toBe('2026-12-01T00:00:00.000Z');
        expect(CompanyDataService.purgeDate({ status: 'ACTIVE', deletedAt })).toBeNull();
        expect(CompanyDataService.purgeDate({ status: 'DELETED', deletedAt, purgedAt: new Date() })).toBeNull();
    });
});
