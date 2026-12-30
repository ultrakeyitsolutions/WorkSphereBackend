/**
 * The system emails that can be reworded on the Emails page. `subject` and `body` are the starting
 * text of the editor; the built-in, designed email is sent until a text is saved.
 *
 * In a body, {{code}} and {{link}} on a line of their own become a large code and a button.
 */
export interface EmailTemplateInfo {
    name: string;
    description: string;
    /** Placeholder → example, used for the preview and the test email. */
    variables: Record<string, string>;
    /** The email would be useless without these. */
    required: string[];
    subject: string;
    body: string;
    /** Text of the {{link}} button. */
    button?: string;
}

const NAME = { name: 'Priya Sharma' };
const LINK = 'https://app.example.com/open';
const PLAN = { planName: 'Growth', date: '15 Jan 2027', link: LINK };

const templates = {
    'password-reset': {
        name: 'Password reset code', description: 'Sent when someone forgot their password.',
        variables: { ...NAME, code: '482913' }, required: ['code'],
        subject: 'WorkSphere: Password Reset Verification Code',
        body: 'Hello {{name}},\n\nEnter this code to reset your password:\n\n{{code}}\n\nIt works once and expires in 10 minutes. If you did not ask for this, ignore this email.',
    },
    'password-changed': {
        name: 'Password changed', description: 'Confirms a new password.',
        variables: { ...NAME, email: 'priya@example.com' }, required: [],
        subject: 'WorkSphere: Your Password Has Been Changed',
        body: 'Hello {{name}},\n\nThe password of your account {{email}} was changed, and you were signed out on all devices.\n\nIf this was not you, contact your company administrator right away.',
    },
    'mfa-code': {
        name: 'Two-factor code', description: 'Confirms a request for the two-factor setup key.',
        variables: { ...NAME, code: 'K7#mPq' }, required: ['code'],
        subject: 'WorkSphere: Verification Code for MFA Key Request',
        body: 'Hello {{name}},\n\nEnter this code to receive your two-factor setup key:\n\n{{code}}\n\nIt works once and expires in 5 minutes. If you did not ask for this, change your password.',
    },
    'mfa-key': {
        name: 'Two-factor setup key', description: 'The key for setting up an authenticator app by hand.',
        variables: { ...NAME, code: 'JBSWY3DPEHPK3PXP' }, required: ['code'],
        subject: 'Your WorkSphere MFA Manual Setup Key',
        body: 'Hello {{name}},\n\nEnter this key in your authenticator app:\n\n{{code}}\n\nNever share it. WorkSphere staff will not ask for it.',
    },
    'signup-code': {
        name: 'Signup code', description: 'Confirms the email address of a new company.',
        variables: { code: '482913' }, required: ['code'],
        subject: 'Your WorkSphere signup code',
        body: 'Enter this code to confirm your email address:\n\n{{code}}\n\nIt expires in 15 minutes. If you did not sign up, ignore this email.',
    },
    'signup-received': {
        name: 'Signup received', description: 'Sent when a new company has to be approved first.',
        variables: { ...NAME, companyName: 'Acme' }, required: [],
        subject: 'We received your signup for {{companyName}}',
        body: "Hello {{name}},\n\nThank you for signing up {{companyName}}. We're checking your details and will email you as soon as your workspace is ready.",
    },
    'signup-approved': {
        name: 'Signup approved', description: 'Tells a new company that it can start.',
        variables: { ...NAME, companyName: 'Acme', link: LINK }, required: ['link'], button: 'Sign in',
        subject: 'Your workspace {{companyName}} is ready',
        body: 'Hello {{name}},\n\n{{companyName}} was approved. Sign in with the email address and password you chose.\n\n{{link}}',
    },
    'signup-rejected': {
        name: 'Signup declined', description: 'Tells a company that it was not approved.',
        variables: { ...NAME, companyName: 'Acme', reason: 'We could not confirm your company.' }, required: [],
        subject: 'Your signup for {{companyName}}',
        body: "Hello {{name}},\n\nWe can't set up a workspace for {{companyName}} at the moment.\n\n{{reason}}",
    },
    'company-welcome': {
        name: 'Welcome', description: 'Sent to the admin of a new company.',
        variables: { ...NAME, companyName: 'Acme', email: 'priya@example.com', link: LINK }, required: ['link'], button: 'Sign in',
        subject: 'Welcome to WorkSphere: your workspace "{{companyName}}" is ready',
        body: 'Welcome, {{name}}!\n\nYour workspace {{companyName}} is ready. Sign in with {{email}}.\n\n{{link}}',
    },
    invitation: {
        name: 'Invitation', description: 'Invites someone to join a company.',
        variables: { companyName: 'Acme', role: 'Member', designation: 'Designer', days: '7', link: LINK }, required: ['link'], button: 'Accept invitation',
        subject: "You're invited to join {{companyName}} on WorkSphere",
        body: 'You have been invited to join {{companyName}}.\n\nRole: {{role}}\nDesignation: {{designation}}\n\n{{link}}\n\nThis invitation expires in {{days}} days.',
    },
    'recovery-received': {
        name: 'Recovery request received', description: 'Confirms a request to restore an account.',
        variables: { ...NAME, reference: 'REC-20418', email: 'priya@example.com' }, required: [],
        subject: 'WorkSphere: Account Recovery Request Received',
        body: 'Hello {{name}},\n\nWe received a request to restore the account {{email}} (reference {{reference}}). We will email you once it has been checked.',
    },
    'recovery-approved': {
        name: 'Recovery approved', description: 'Contains the link that restores the account.',
        variables: { ...NAME, reference: 'REC-20418', link: LINK, date: '15 Jan 2027, 10:30' }, required: ['link'], button: 'Restore my account',
        subject: 'WorkSphere: Your Account Recovery Has Been Approved',
        body: 'Hello {{name}},\n\nYour request {{reference}} was approved. Use this link to restore your account:\n\n{{link}}\n\nIt works once and expires on {{date}}.',
    },
    'recovery-rejected': {
        name: 'Recovery declined', description: 'Tells someone that their account is not restored.',
        variables: { ...NAME, reference: 'REC-20418', reason: 'We could not confirm that this account is yours.' }, required: [],
        subject: 'WorkSphere: Update on Your Account Recovery Request',
        body: "Hello {{name}},\n\nWe can't approve your request {{reference}}.\n\n{{reason}}",
    },
    'recovery-completed': {
        name: 'Account restored', description: 'Confirms that the account works again.',
        variables: { ...NAME }, required: [],
        subject: 'WorkSphere: Your Account Has Been Restored',
        body: 'Hello {{name}},\n\nYour account works again. Sign in with your usual email address and password.',
    },
    'plan-ending': {
        name: 'Plan ends soon', description: 'Sent 7 days and 1 day before a plan ends.',
        variables: { ...PLAN, when: 'in 7 days' }, required: [], button: 'Renew plan',
        subject: 'Your plan ends {{when}}',
        body: 'Your {{planName}} plan ends on {{date}}. Renew before then to keep every feature running.\n\n{{link}}',
    },
    'trial-ending': {
        name: 'Trial ends soon', description: 'Sent 7 days and 1 day before a free trial ends.',
        variables: { ...PLAN, when: 'in 7 days' }, required: [], button: 'Choose a plan',
        subject: 'Your free trial ends {{when}}',
        body: 'Your free trial of {{planName}} ends on {{date}}. Choose a plan before then to keep every feature running.\n\n{{link}}',
    },
    'plan-renewing': {
        name: 'Automatic renewal soon', description: 'Sent before AutoPay charges a company.',
        variables: { ...PLAN, when: 'in 7 days' }, required: [], button: 'Open billing',
        subject: 'Your plan renews {{when}}',
        body: "Your {{planName}} plan period ends on {{date}}. We'll charge your saved payment method.\n\n{{link}}",
    },
    'plan-ended': {
        name: 'Plan ended', description: 'Sent when a plan ends and the grace period starts.',
        variables: { ...PLAN, graceEnd: '18 Jan 2027' }, required: [], button: 'Renew plan',
        subject: 'Your plan has ended',
        body: 'Your {{planName}} plan ended on {{date}}. You have until {{graceEnd}} to renew before paid features are switched off.\n\n{{link}}',
    },
    'plan-expired': {
        name: 'Plan expired', description: 'Sent when paid features are switched off.',
        variables: { ...PLAN }, required: [], button: 'Renew plan',
        subject: 'Your subscription has expired',
        body: 'The grace period of your {{planName}} plan is over and paid features are now off. Renew any time to switch them back on.\n\n{{link}}',
    },
    'signup-pay-first': {
        name: 'Signup: payment open', description: 'Sent when a new company has to pay before it can start.',
        variables: { ...PLAN }, required: [], button: 'Pay now',
        subject: 'Finish your payment for {{planName}}',
        body: 'Your workspace is ready. Pay for {{planName}} to start using it.\n\n{{link}}',
    },
    'signup-pay-later': {
        name: 'Signup: pay later', description: 'Tells a new company which plan it is on and until when.',
        variables: { ...PLAN }, required: [], button: 'Upgrade now',
        subject: '{{planName}} is on until {{date}}',
        body: 'Your team can use every feature of {{planName}} until {{date}}. Pay for a plan before then to keep working.\n\n{{link}}',
    },
    'signup-locked': {
        name: 'Signup: workspace locked', description: 'Sent when a new company did not pay in time.',
        variables: { ...PLAN }, required: [], button: 'Upgrade now',
        subject: 'Your workspace is locked',
        body: 'Your days on {{planName}} ended on {{date}}. Pay for a plan to unlock the workspace. Your data is safe.\n\n{{link}}',
    },
    'support-reply': {
        name: 'Support reply', description: 'Tells a company that its support ticket was answered.',
        variables: { ...NAME, ticket: '#1042', title: 'Cannot upload files', message: 'Thanks for the report. This is fixed now.', link: LINK }, required: ['link'], button: 'Open ticket',
        subject: 'Reply to your support ticket {{ticket}}',
        body: 'Hello {{name}},\n\nWe replied to "{{title}}":\n\n{{message}}\n\n{{link}}',
    },
    'contact-received': {
        name: 'Contact form: new message', description: 'Tells your support address that someone used the contact page. Answering it writes to that person.',
        variables: { ...NAME, email: 'priya@example.com', company: 'Acme', phone: '+91 98765 43210', topic: 'Book a demo', message: 'We are a team of 40 and would like to see the product.', link: LINK }, required: ['message'], button: 'Answer in WorkSphere',
        subject: '{{topic}}: message from {{name}}',
        body: '{{name}} wrote to you on the contact page.\n\n{{message}}\n\nEmail: {{email}}\nCompany: {{company}}\nPhone: {{phone}}\nTopic: {{topic}}\n\n{{link}}',
    },
    'contact-reply': {
        name: 'Contact form: your answer', description: 'Your answer to someone who used the contact page.',
        variables: { ...NAME, topic: 'Book a demo', message: 'Thank you for writing. Does Tuesday at 11:00 suit you?', question: 'We are a team of 40 and would like to see the product.' }, required: ['message'],
        subject: 'Re: your message to WorkSphere',
        body: 'Hello {{name}},\n\n{{message}}\n\nThe WorkSphere team\n\nYou wrote to us:\n{{question}}',
    },
} satisfies Record<string, EmailTemplateInfo>;

export type EmailTemplateKey = keyof typeof templates;
export const EMAIL_TEMPLATES: Record<EmailTemplateKey, EmailTemplateInfo> = templates;
export const isTemplateKey = (key: string): key is EmailTemplateKey => Object.prototype.hasOwnProperty.call(EMAIL_TEMPLATES, key);

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (v: string) => v.replace(/[&<>"']/g, (c) => ESCAPES[c]);
const PLACEHOLDER = /\{\{\s*([a-zA-Z]+)\s*\}\}/g;

export const placeholdersIn = (text: string): string[] => [...new Set([...text.matchAll(PLACEHOLDER)].map((m) => m[1]))];
const fill = (text: string, vars: Record<string, string>) => text.replace(PLACEHOLDER, (_all, name) => String(vars[name] ?? ''));

/** The email for a subject and body. `brand` is the name at the top. */
export function renderTemplate(key: EmailTemplateKey, content: { subject: string; body: string }, vars: Record<string, string>, brand = 'WorkSphere') {
    const info = EMAIL_TEMPLATES[key];
    const safeLink = /^https?:\/\//i.test(vars.link || '') ? vars.link : '';
    const block = (paragraph: string): string => {
        const alone = /^\{\{\s*(code|link)\s*\}\}$/.exec(paragraph.trim())?.[1];
        if (alone === 'code' && vars.code) {
            return `<p style="margin:0 0 20px;padding:16px;background:#f4f4f5;border-radius:8px;text-align:center;font:700 26px ui-monospace,Menlo,Consolas,monospace;letter-spacing:4px;color:#09090b;word-break:break-all">${escapeHtml(vars.code)}</p>`;
        }
        if (alone === 'link' && safeLink) {
            return `<p style="margin:0 0 20px"><a href="${escapeHtml(safeLink)}" style="display:inline-block;background:#2563eb;color:#fff;text-decoration:none;padding:12px 22px;border-radius:6px;font-size:14px">${escapeHtml(info.button || 'Open WorkSphere')}</a></p>`;
        }
        return `<p style="margin:0 0 16px">${escapeHtml(fill(paragraph, vars)).replace(/\n/g, '<br>')}</p>`;
    };
    const paragraphs = content.body.replace(/\r\n/g, '\n').split(/\n{2,}/).filter((p) => fill(p, vars).trim());
    // One line: a line break in a subject would add mail headers.
    const subject = fill(content.subject, vars).replace(/\s+/g, ' ').trim();
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin:0;padding:20px;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif">
<div style="max-width:560px;margin:0 auto;background:#fff;border-radius:8px;overflow:hidden">
<div style="background:#18181b;padding:20px 28px;color:#fff;font-size:18px;font-weight:600">${escapeHtml(brand)}</div>
<div style="padding:28px 28px 12px;color:#3f3f46;font-size:15px;line-height:1.6">${paragraphs.map(block).join('')}</div>
</div></body></html>`;
    return { subject, html, text: paragraphs.map((p) => fill(p, vars)).join('\n\n') };
}
