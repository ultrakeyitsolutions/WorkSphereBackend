/**
 * Detects which mail provider hosts an email address (from the domain's MX records)
 * and returns the SMTP settings + setup notes a company admin needs to connect it.
 *
 * Used by Settings → Email so any company can connect whatever provider it uses
 * (Gmail / Google Workspace, Outlook / Microsoft 365, Zoho, Hostinger, GoDaddy, ...).
 */
import { promises as dns } from 'dns';

export type EmailProviderId =
    | 'GOOGLE'
    | 'MICROSOFT'
    | 'ZOHO'
    | 'HOSTINGER'
    | 'GODADDY'
    | 'YAHOO'
    | 'ICLOUD'
    | 'REDIFF'
    | 'AMAZON_WORKMAIL'
    | 'OTHER';

export interface EmailProviderPreset {
    id: EmailProviderId;
    name: string;
    smtp: { host: string; port: number; secure: boolean } | null;
    /** Short steps shown to the admin before saving. */
    steps: string[];
    /** Where to create an app password / enable SMTP, if the provider has one. */
    helpUrl?: string;
    /** Typical daily sending limit, shown so admins can plan large invitation batches. */
    dailyLimit?: string;
}

export interface DetectedEmailProvider extends EmailProviderPreset {
    domain: string;
    mxHosts: string[];
    /** HIGH when an MX host matched a known provider, LOW when we fell back to OTHER. */
    confidence: 'HIGH' | 'LOW';
}

export const EMAIL_PROVIDER_PRESETS: Record<EmailProviderId, EmailProviderPreset> = {
    GOOGLE: {
        id: 'GOOGLE',
        name: 'Gmail / Google Workspace',
        smtp: { host: 'smtp.gmail.com', port: 587, secure: false },
        steps: [
            'Turn on 2-Step Verification for this Google account.',
            'Create an App Password (Google Account → Security → App passwords).',
            'Use the full email address as the username and the 16-character App Password as the password.',
        ],
        helpUrl: 'https://myaccount.google.com/apppasswords',
        dailyLimit: '~500/day (Gmail), ~2,000/day (Workspace)',
    },
    MICROSOFT: {
        id: 'MICROSOFT',
        name: 'Outlook / Microsoft 365',
        smtp: { host: 'smtp.office365.com', port: 587, secure: false },
        steps: [
            'Ask your Microsoft 365 admin to enable "Authenticated SMTP" for this mailbox (Admin center → Users → Mail → Manage email apps).',
            'Use the full email address as the username and the mailbox password (or an app password if MFA is on).',
            'If Microsoft reports that basic authentication is disabled, your tenant blocks SMTP passwords — use a sending service instead.',
        ],
        helpUrl: 'https://learn.microsoft.com/exchange/clients-and-mobile-in-exchange-online/authenticated-client-smtp-submission',
        dailyLimit: '10,000 recipients/day, 30 messages/minute',
    },
    ZOHO: {
        id: 'ZOHO',
        name: 'Zoho Mail',
        smtp: { host: 'smtp.zoho.com', port: 465, secure: true },
        steps: [
            'If your account is in India use smtp.zoho.in, EU use smtp.zoho.eu.',
            'With 2FA on, create an App-specific password (Zoho Accounts → Security → App passwords).',
            'Use the full email address as the username.',
        ],
        helpUrl: 'https://accounts.zoho.com/home#security/app_password',
    },
    HOSTINGER: {
        id: 'HOSTINGER',
        name: 'Hostinger Email',
        smtp: { host: 'smtp.hostinger.com', port: 465, secure: true },
        steps: ['Use the full email address as the username and the mailbox password.'],
    },
    GODADDY: {
        id: 'GODADDY',
        name: 'GoDaddy Professional Email',
        smtp: { host: 'smtpout.secureserver.net', port: 465, secure: true },
        steps: ['Use the full email address as the username and the mailbox password.'],
    },
    YAHOO: {
        id: 'YAHOO',
        name: 'Yahoo Mail',
        smtp: { host: 'smtp.mail.yahoo.com', port: 465, secure: true },
        steps: ['Generate an app password (Yahoo Account Security → Generate app password).'],
        helpUrl: 'https://login.yahoo.com/account/security',
    },
    ICLOUD: {
        id: 'ICLOUD',
        name: 'iCloud Mail',
        smtp: { host: 'smtp.mail.me.com', port: 587, secure: false },
        steps: ['Create an app-specific password at appleid.apple.com and use it as the password.'],
        helpUrl: 'https://appleid.apple.com/account/manage',
    },
    REDIFF: {
        id: 'REDIFF',
        name: 'Rediffmail Pro',
        smtp: { host: 'smtp.rediffmailpro.com', port: 587, secure: false },
        steps: ['Use the full email address as the username and the mailbox password.'],
    },
    AMAZON_WORKMAIL: {
        id: 'AMAZON_WORKMAIL',
        name: 'Amazon WorkMail',
        smtp: { host: 'smtp.mail.us-east-1.awsapps.com', port: 465, secure: true },
        steps: ['Replace us-east-1 with your WorkMail region.', 'Use the full email address and mailbox password.'],
    },
    OTHER: {
        id: 'OTHER',
        name: 'Other provider',
        smtp: null,
        steps: [
            'Find the "SMTP / outgoing mail server" settings in your email provider\'s help pages.',
            'Usually port 587 (SSL off) or port 465 (SSL on), and your full email address as the username.',
        ],
    },
};

/** MX host suffix → provider. Order matters only for readability; suffixes don't overlap. */
const MX_RULES: { match: RegExp; id: EmailProviderId }[] = [
    { match: /(^|\.)(google\.com|googlemail\.com)$/i, id: 'GOOGLE' },
    { match: /(^|\.)(outlook\.com|protection\.outlook\.com|hotmail\.com)$/i, id: 'MICROSOFT' },
    { match: /(^|\.)zoho\.(com|in|eu|com\.au|jp)$/i, id: 'ZOHO' },
    { match: /(^|\.)hostinger\.(com|in)$/i, id: 'HOSTINGER' },
    { match: /(^|\.)secureserver\.net$/i, id: 'GODADDY' },
    { match: /(^|\.)(yahoodns\.net|yahoo\.com)$/i, id: 'YAHOO' },
    { match: /(^|\.)icloud\.com$/i, id: 'ICLOUD' },
    { match: /(^|\.)rediffmail(pro)?\.com$/i, id: 'REDIFF' },
    { match: /(^|\.)awsapps\.com$/i, id: 'AMAZON_WORKMAIL' },
];

/** Consumer domains we know without a DNS round trip. */
const KNOWN_DOMAINS: Record<string, EmailProviderId> = {
    'gmail.com': 'GOOGLE',
    'googlemail.com': 'GOOGLE',
    'outlook.com': 'MICROSOFT',
    'hotmail.com': 'MICROSOFT',
    'live.com': 'MICROSOFT',
    'msn.com': 'MICROSOFT',
    'zoho.com': 'ZOHO',
    'zohomail.in': 'ZOHO',
    'yahoo.com': 'YAHOO',
    'yahoo.in': 'YAHOO',
    'yahoo.co.in': 'YAHOO',
    'icloud.com': 'ICLOUD',
    'me.com': 'ICLOUD',
    'rediffmail.com': 'REDIFF',
};

const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const DNS_TIMEOUT_MS = 4000;

const cache = new Map<string, { value: DetectedEmailProvider; expiresAt: number }>();
const CACHE_TTL_MS = 60 * 60 * 1000;

export const extractDomain = (emailOrDomain: string): string | null => {
    const raw = String(emailOrDomain || '').trim().toLowerCase();
    const domain = raw.includes('@') ? raw.split('@').pop() || '' : raw;
    return DOMAIN_RE.test(domain) ? domain : null;
};

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> =>
    Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error('DNS timeout')), ms))]);

export async function detectEmailProvider(emailOrDomain: string): Promise<DetectedEmailProvider | null> {
    const domain = extractDomain(emailOrDomain);
    if (!domain) return null;

    const cached = cache.get(domain);
    if (cached && cached.expiresAt > Date.now()) return cached.value;

    let mxHosts: string[] = [];
    let providerId: EmailProviderId | undefined = KNOWN_DOMAINS[domain];

    if (!providerId) {
        try {
            const records = await withTimeout(dns.resolveMx(domain), DNS_TIMEOUT_MS);
            mxHosts = records.sort((a, b) => a.priority - b.priority).map((r) => r.exchange.toLowerCase());
            for (const host of mxHosts) {
                const rule = MX_RULES.find((r) => r.match.test(host));
                if (rule) {
                    providerId = rule.id;
                    break;
                }
            }
        } catch {
            // No MX / DNS failure → fall through to OTHER.
        }
    }

    const preset = EMAIL_PROVIDER_PRESETS[providerId || 'OTHER'];
    const value: DetectedEmailProvider = {
        ...preset,
        domain,
        mxHosts,
        confidence: providerId ? 'HIGH' : 'LOW',
    };
    cache.set(domain, { value, expiresAt: Date.now() + CACHE_TTL_MS });
    return value;
}
