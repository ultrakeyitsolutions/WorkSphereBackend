import nodemailer, { Transporter } from 'nodemailer';
import { env } from './env';

// ─── Mail transporter (lazy-initialised singleton) ────────────────────────────

let _transporter: Transporter | null = null;
/** The settings it was made with: they can change on the platform settings page. */
let madeWith = '';

export interface SmtpSettings {
    host: string;
    port: number;
    username: string;
    password: string;
    encryption: string;
}

export function createSmtpTransport(s: SmtpSettings): Transporter {
    return nodemailer.createTransport({
        host: s.host,
        port: s.port,
        secure: s.encryption === 'ssl' || (s.port === 465 && s.encryption !== 'none'), // 465 (SMTPS), otherwise STARTTLS
        auth: s.username ? { user: s.username, pass: s.password } : undefined,
        tls: {
            // Always verify the mail server's certificate; a self-signed dev
            // server needs an explicit MAIL_ALLOW_SELF_SIGNED=true.
            rejectUnauthorized: process.env.MAIL_ALLOW_SELF_SIGNED !== 'true',
        },
        connectionTimeout: 10000,
        greetingTimeout: 10000,
        socketTimeout: 20000,
    });
}

export function getMailTransporter(): Transporter {
    const driver = env.MAIL_DRIVER;
    const smtp: SmtpSettings = { host: env.MAIL_HOST, port: env.MAIL_PORT, username: env.MAIL_USERNAME, password: env.MAIL_PASSWORD, encryption: env.MAIL_ENCRYPTION };
    const settings = JSON.stringify([driver, smtp]);
    if (_transporter && settings === madeWith) return _transporter;
    madeWith = settings;

    if (driver === 'smtp') {
        _transporter = createSmtpTransport(smtp);
    } else if (driver === 'sendmail') {
        _transporter = nodemailer.createTransport({ sendmail: true });
    } else {
        // Fallback: log-only (development / test)
        _transporter = nodemailer.createTransport({ jsonTransport: true });
    }

    return _transporter;
}

export const mailDefaults = {
    /** Read each time: the sender name can change on the platform settings page. */
    get from() {
        return `"${env.MAIL_FROM_NAME}" <${env.MAIL_FROM_ADDRESS}>`;
    },
};

/**
 * Validates the mail transport connection and logs actionable diagnostics.
 * Especially useful on VPS deployments (e.g. Hostinger) to quickly detect blocked outbound SMTP ports.
 */
export async function verifyMailConnection(): Promise<boolean> {
    try {
        const transporter = getMailTransporter();
        if (env.MAIL_DRIVER === 'smtp') {
            await transporter.verify();
            console.log(`[Mail] SMTP transport connection verified successfully (${env.MAIL_HOST}:${env.MAIL_PORT}, secure=${env.MAIL_ENCRYPTION === 'ssl' || env.MAIL_PORT === 465}).`);
            return true;
        }
        return true;
    } catch (error: any) {
        console.error('[Mail] CRITICAL: SMTP transport verification failed on startup:', {
            host: env.MAIL_HOST,
            port: env.MAIL_PORT,
            encryption: env.MAIL_ENCRYPTION,
            from: env.MAIL_FROM_ADDRESS,
            errorCode: error.code || error.name || 'UNKNOWN',
            command: error.command || null,
            responseCode: error.responseCode || null,
            errorMessage: error.message,
            smtpResponse: error.response || null,
            diagnosticHint: 'If deployed on a VPS/Hostinger, check if outbound mail ports 465/587 are blocked by provider firewall, or if credentials / MAIL_FROM_ADDRESS match the SMTP user.',
        });
        return false;
    }
}
