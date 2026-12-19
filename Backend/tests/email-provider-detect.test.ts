import { describe, it, expect, vi } from 'vitest';

vi.mock('dns', () => ({
    promises: {
        resolveMx: vi.fn(async (domain: string) => {
            const table: Record<string, { exchange: string; priority: number }[]> = {
                'ultrakeyit.com': [{ exchange: 'ultrakeyit-com.mail.protection.outlook.com', priority: 0 }],
                'acme.in': [{ exchange: 'aspmx.l.google.com', priority: 1 }, { exchange: 'alt1.aspmx.l.google.com', priority: 5 }],
                'zcorp.in': [{ exchange: 'mx.zoho.in', priority: 10 }],
                'selfhosted.org': [{ exchange: 'mail.selfhosted.org', priority: 10 }],
            };
            if (table[domain]) return table[domain];
            throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
        }),
    },
}));

import { detectEmailProvider, extractDomain } from '../src/modules/companyadmin/settings/email-provider-detect.service';

describe('detectEmailProvider', () => {
    it('knows consumer domains without DNS', async () => {
        const r = await detectEmailProvider('someone@gmail.com');
        expect(r?.id).toBe('GOOGLE');
        expect(r?.smtp).toEqual({ host: 'smtp.gmail.com', port: 587, secure: false });
    });

    it('detects Microsoft 365, Google Workspace and Zoho from MX records', async () => {
        expect((await detectEmailProvider('manohar.yalla@ultrakeyit.com'))?.id).toBe('MICROSOFT');
        expect((await detectEmailProvider('hr@acme.in'))?.id).toBe('GOOGLE');
        expect((await detectEmailProvider('zcorp.in'))?.id).toBe('ZOHO');
    });

    it('falls back to OTHER with low confidence for unknown or missing MX', async () => {
        const unknown = await detectEmailProvider('it@selfhosted.org');
        expect(unknown?.id).toBe('OTHER');
        expect(unknown?.confidence).toBe('LOW');
        expect((await detectEmailProvider('x@no-mx-here.dev'))?.id).toBe('OTHER');
    });

    it('rejects invalid input', async () => {
        expect(extractDomain('not an email')).toBeNull();
        expect(await detectEmailProvider('')).toBeNull();
    });
});
