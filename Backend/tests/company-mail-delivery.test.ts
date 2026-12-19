import { describe, it, expect, vi, beforeEach } from 'vitest';
import mongoose, { Types } from 'mongoose';

const platformSend = vi.fn();
const platformTransport = { sendMail: platformSend };

vi.mock('../src/config/mail', () => ({
    getMailTransporter: () => platformTransport,
    mailDefaults: { from: '"WorkSphere" <no-reply@platform.test>' },
}));

vi.mock('../src/config/env', () => ({
    env: { MAIL_FROM_ADDRESS: 'no-reply@platform.test', MAIL_FROM_NAME: 'WorkSphere', NODE_ENV: 'test' },
}));

const findOneUser = vi.fn();
vi.mock('../src/modules/users/user.model', () => ({
    User: { findOne: (...args: unknown[]) => findOneUser(...args) },
}));

const resolveSender = vi.fn();
const recordDeliveryFailure = vi.fn();
vi.mock('../src/modules/companyadmin/settings/company-email.service', () => ({
    CompanyEmailService: {
        resolveSender: (...args: unknown[]) => resolveSender(...args),
        recordDeliveryFailure: (...args: unknown[]) => recordDeliveryFailure(...args),
    },
}));

import { CompanyMailDeliveryService } from '../src/modules/companyadmin/settings/company-mail-delivery.service';

const COMPANY_ID = new Types.ObjectId().toString();

const companySender = (send: ReturnType<typeof vi.fn>) => ({
    transporter: { sendMail: send },
    from: '"Acme HR" <hr@acme.test>',
    replyTo: 'hr@acme.test',
    senderEmail: 'hr@acme.test',
    senderName: 'Acme HR',
    mode: 'COMPANY',
});

const platformSender = () => ({
    transporter: platformTransport,
    from: '"WorkSphere" <no-reply@platform.test>',
    replyTo: undefined,
    senderEmail: 'no-reply@platform.test',
    senderName: 'WorkSphere',
    mode: 'PLATFORM',
});

beforeEach(() => {
    vi.clearAllMocks();
    CompanyMailDeliveryService.clearRecipientCache();
    platformSend.mockResolvedValue({ messageId: 'platform-1' });
    vi.spyOn(mongoose.connection, 'readyState', 'get').mockReturnValue(1 as any);
});

describe('CompanyMailDeliveryService', () => {
    it('uses a short cap when the database is disconnected, then sends with the platform default', async () => {
        vi.useFakeTimers();
        vi.spyOn(mongoose.connection, 'readyState', 'get').mockReturnValue(0 as any);
        resolveSender.mockReturnValue(new Promise(() => {}));

        const pending = CompanyMailDeliveryService.deliver({ companyId: COMPANY_ID, to: 'a@x.test', subject: 'Hi' });
        await vi.advanceTimersByTimeAsync(1500);
        const result = await pending;
        vi.useRealTimers();

        expect(platformSend).toHaveBeenCalledWith(expect.objectContaining({ from: '"WorkSphere" <no-reply@platform.test>' }));
        expect(result).toMatchObject({ senderMode: 'PLATFORM', fallbackUsed: false });
    });

    it('falls back to the platform default when sender resolution hangs', async () => {
        vi.useFakeTimers();
        resolveSender.mockReturnValue(new Promise(() => {}));

        const pending = CompanyMailDeliveryService.deliver({ companyId: COMPANY_ID, to: 'a@x.test', subject: 'Hi' });
        await vi.advanceTimersByTimeAsync(5000);
        const result = await pending;
        vi.useRealTimers();

        expect(platformSend).toHaveBeenCalledTimes(1);
        expect(result).toMatchObject({ senderMode: 'PLATFORM' });
    });

    it('sends through the company configuration when the company has one', async () => {
        const companySend = vi.fn().mockResolvedValue({ messageId: 'company-1' });
        resolveSender.mockResolvedValue(companySender(companySend));

        const result = await CompanyMailDeliveryService.deliver({ companyId: COMPANY_ID, to: 'a@x.test', subject: 'Hi', html: '<p>x</p>' });

        expect(resolveSender).toHaveBeenCalledWith(COMPANY_ID);
        expect(companySend).toHaveBeenCalledWith(expect.objectContaining({ from: '"Acme HR" <hr@acme.test>', replyTo: 'hr@acme.test' }));
        expect(platformSend).not.toHaveBeenCalled();
        expect(result).toMatchObject({ senderMode: 'COMPANY', fallbackUsed: false, messageId: 'company-1' });
    });

    it('uses the platform default when no company context is available', async () => {
        resolveSender.mockResolvedValue(platformSender());

        const result = await CompanyMailDeliveryService.deliver({ to: 'a@x.test', subject: 'Hi' });

        expect(resolveSender).toHaveBeenCalledWith(undefined);
        expect(platformSend).toHaveBeenCalledTimes(1);
        expect(result).toMatchObject({ senderMode: 'PLATFORM', fallbackUsed: false, companyId: null });
    });

    it('falls back to the platform with company identity when company SMTP fails', async () => {
        const companySend = vi.fn().mockRejectedValue(Object.assign(new Error('Invalid login'), { code: 'EAUTH' }));
        resolveSender.mockResolvedValue(companySender(companySend));

        const result = await CompanyMailDeliveryService.deliver({ companyId: COMPANY_ID, to: 'a@x.test', subject: 'Hi' });

        expect(platformSend).toHaveBeenCalledWith(
            expect.objectContaining({ from: '"Acme HR" <no-reply@platform.test>', replyTo: 'hr@acme.test' })
        );
        expect(recordDeliveryFailure).toHaveBeenCalledWith(COMPANY_ID, expect.any(Error));
        expect(result).toMatchObject({ senderMode: 'PLATFORM', fallbackUsed: true });
    });

    it('surfaces the error when the platform transport itself fails', async () => {
        resolveSender.mockResolvedValue(platformSender());
        platformSend.mockRejectedValue(new Error('ECONNREFUSED'));

        await expect(CompanyMailDeliveryService.deliver({ to: 'a@x.test', subject: 'Hi' })).rejects.toThrow('ECONNREFUSED');
        expect(platformSend).toHaveBeenCalledTimes(1);
    });

    it("resolves the recipient's company for account emails", async () => {
        findOneUser.mockReturnValue({ select: () => ({ lean: () => Promise.resolve({ companyId: COMPANY_ID }) }) });
        resolveSender.mockResolvedValue(platformSender());

        await CompanyMailDeliveryService.deliver({ to: 'User@X.test', subject: 'Reset', resolveCompanyFromRecipient: true });
        await CompanyMailDeliveryService.deliver({ to: 'user@x.test', subject: 'Reset', resolveCompanyFromRecipient: true });

        expect(findOneUser).toHaveBeenCalledTimes(1); // cached
        expect(findOneUser).toHaveBeenCalledWith({ email: 'user@x.test' });
        expect(resolveSender).toHaveBeenCalledWith(COMPANY_ID);
    });
});

describe('resolveSmtpSecure', () => {
    it('corrects TLS mode for the standard ports', async () => {
        const { resolveSmtpSecure } = await vi.importActual<typeof import('../src/modules/companyadmin/settings/company-email.service')>(
            '../src/modules/companyadmin/settings/company-email.service'
        );
        expect(resolveSmtpSecure(465, false)).toBe(true);
        expect(resolveSmtpSecure(587, true)).toBe(false);
        expect(resolveSmtpSecure(2525, true)).toBe(true);
        expect(resolveSmtpSecure(2525, false)).toBe(false);
    });
});
