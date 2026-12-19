/**
 * Turns any error into something a user can read.
 *
 * Messages written for users (AppError, sendError with a plain sentence) pass
 * through unchanged. Messages that come from the runtime, MongoDB, Mongoose,
 * JWT, Node or third-party libraries ("Cast to ObjectId failed…",
 * "E11000 duplicate key…", "Cannot read properties of undefined…") are swapped
 * for a plain-language message. The original stays in the server log.
 */

/** Show raw internal errors to the client (debugging only). Tests keep them so assertions can see the cause. */
export const showInternalErrors = () =>
    process.env.SHOW_INTERNAL_ERRORS === 'true' ||
    process.env.NODE_ENV === 'test' ||
    !!process.env.VITEST;

export const GENERIC_MESSAGES: Record<number, string> = {
    400: 'We could not process your request. Please check the details and try again.',
    401: 'Your session has expired. Please log in again.',
    403: "You don't have permission to perform this action.",
    404: 'The item you are looking for could not be found.',
    405: 'This action is not allowed.',
    408: 'The request took too long. Please try again.',
    409: 'This conflicts with existing data. Please refresh and try again.',
    413: 'The file or data you sent is too large.',
    415: 'This file type is not supported.',
    422: 'Some of the information provided is invalid. Please review it and try again.',
    429: 'Too many requests. Please wait a moment and try again.',
    500: 'Something went wrong on our side. Please try again.',
    502: 'A connected service is not responding. Please try again shortly.',
    503: 'The service is temporarily unavailable. Please try again shortly.',
    504: 'The request took too long. Please try again.',
};

export const genericMessage = (status: number): string =>
    GENERIC_MESSAGES[status] || (status >= 500 ? GENERIC_MESSAGES[500] : GENERIC_MESSAGES[400]);

/** "firstName" / "first_name" / "profile.firstName" → "First name" */
export const humanizeField = (field: string): string => {
    const last = String(field || '').split('.').filter(Boolean).pop() || 'value';
    const words = last
        .replace(/Id$/, '')
        .replace(/_id$/i, '')
        .replace(/[_-]+/g, ' ')
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .trim()
        .toLowerCase();
    if (!words) return 'Value';
    return words.charAt(0).toUpperCase() + words.slice(1);
};

/** Patterns that only ever appear in developer/system errors. */
const TECHNICAL_PATTERNS: RegExp[] = [
    /cast to \w+ failed/i,
    /\bE11000\b|duplicate key/i,
    /\bMongo\w*Error\b|\bMongoose\w*\b|\bBSON\w*\b|buffering timed out|topology|replica set|server selection/i,
    /\b(Type|Reference|Syntax|Range|Eval|URI)Error\b/,
    /cannot read propert|cannot set propert|is not a function|is not defined|is not iterable|is not a constructor/i,
    /unexpected token|unexpected end of json|json\.parse|in json at position/i,
    /\bE(CONNREFUSED|CONNRESET|TIMEDOUT|NOTFOUND|AI_AGAIN|NOENT|ACCES|PERM|PIPE|ADDRINUSE)\b/,
    /\bjwt\b|jsonwebtoken|invalid signature/i,
    /\bundefined\b|\bnull\b|\bNaN\b|\[object \w+\]/,
    /\bat\s+\S+\s+\(.*:\d+:\d+\)|\n\s+at\s/, // stack frames
    /[A-Za-z]:\\|\/node_modules\/|\/src\/|\.(ts|js|mjs|cjs):\d+/, // file paths
    /request failed with status code|socket hang up|getaddrinfo|\b(ssl|tls)\b|self[- ]signed certificate|certificate has expired/i,
    /path `[^`]+`|validation failed:|validator failed/i,
    /\bobjectid\b|24 character hex|12 bytes/i,
    /\bSQL|\bquery\b.*\bfailed\b|\$\w+ operator|unknown operator/i,
    /^(unexpected field|too many (files|parts|fields)|field (name|value) too long|multipart: boundary not found|unexpected end of form)$/i, // multer / busboy
];

export const isTechnicalMessage = (message: unknown): boolean => {
    if (typeof message !== 'string' || !message.trim()) return true;
    if (message.length > 300) return true;
    return TECHNICAL_PATTERNS.some((re) => re.test(message));
};

/** Best-effort translation of a known technical message into a specific friendly one. */
const translateKnownMessage = (message: string): { message: string } | null => {
    // Duplicate key: E11000 ... index: email_1 dup key: { email: "a@b.c" }
    if (/\bE11000\b|duplicate key/i.test(message)) {
        const field = message.match(/dup key:\s*\{\s*"?([\w.]+)"?\s*:/i)?.[1] || message.match(/index:\s*([\w.]+?)_\d/i)?.[1];
        return { message: field ? `${humanizeField(field)} already exists. Please use a different value.` : 'This record already exists.' };
    }
    // Cast to ObjectId failed for value "abc" (type string) at path "_id"
    const cast = message.match(/cast to (\w+) failed.*?path "?([\w.]+)"?/i);
    if (cast) {
        const field = cast[2] === '_id' ? '' : humanizeField(cast[2]);
        return { message: field ? `The value provided for ${field} is invalid.` : 'The selected item is invalid or no longer exists.' };
    }
    if (/\bobjectid\b|24 character hex|12 bytes/i.test(message)) {
        return { message: 'The selected item is invalid or no longer exists.' };
    }
    // Mongoose: "User validation failed: email: Path `email` is required."
    if (/path `[^`]+`|validation failed:/i.test(message)) {
        const parts: string[] = [];
        const re = /Path `([^`]+)`\s*(?:\(`[^`]*`\)\s*)?(is required|is invalid|is shorter than[^.,]*|is longer than[^.,]*|is less than[^.,]*|is more than[^.,]*|is not a valid enum value[^.,]*)/gi;
        let m: RegExpExecArray | null;
        while ((m = re.exec(message))) {
            const rule = m[2].toLowerCase();
            const text = rule.startsWith('is not a valid enum') ? 'has an invalid value' : rule.replace(/\s*\(.*\)/, '');
            parts.push(`${humanizeField(m[1])} ${text}`);
        }
        return { message: parts.length ? `${parts.join('. ')}.` : GENERIC_MESSAGES[400] };
    }
    if (/jwt expired/i.test(message)) {
        return { message: 'Your session has expired. Please log in again.' };
    }
    if (/\bjwt\b|jsonwebtoken|invalid signature/i.test(message)) {
        return { message: 'Your session is invalid. Please log in again.' };
    }
    if (/^unexpected field$/i.test(message)) {
        return { message: 'The file was attached to the wrong field. Please try uploading again.' };
    }
    if (/^too many files$/i.test(message)) {
        return { message: 'Too many files were uploaded at once.' };
    }
    if (/multipart|unexpected end of form|too many (parts|fields)|field (name|value) too long/i.test(message)) {
        return { message: 'The upload could not be read. Please try again.' };
    }
    if (/unexpected token|unexpected end of json|in json at position/i.test(message)) {
        return { message: 'The request data is not in a valid format.' };
    }
    if (/\bE(CONNREFUSED|TIMEDOUT|AI_AGAIN|NOTFOUND)\b|socket hang up|buffering timed out|server selection/i.test(message)) {
        return { message: 'A connected service is not responding. Please try again shortly.' };
    }
    return null;
};

/**
 * The message a client should see for an error response.
 * - A plain sentence written by a developer ("Leave request not found") is kept.
 * - 5xx: a technical message becomes the generic one.
 * - 4xx: a technical message is translated to a specific friendly one when recognised, else a generic one for the status.
 */
export const toClientMessage = (rawMessage: unknown, status: number): string => {
    const message = typeof rawMessage === 'string' ? rawMessage.trim() : '';
    if (showInternalErrors()) return message || genericMessage(status);
    if (!isTechnicalMessage(message)) return message;
    if (status >= 500) return genericMessage(status);
    return translateKnownMessage(message)?.message || genericMessage(status);
};

/** One Zod issue message, phrased for a user. */
const friendlyZodMessage = (field: string, raw: string): string => {
    const label = humanizeField(field);
    if (/^required$/i.test(raw) || /received (undefined|null)$/i.test(raw)) return `${label} is required.`;
    if (/^expected .+, received .+$/i.test(raw) || /^invalid (input|type)$/i.test(raw)) return `${label} is invalid.`;
    if (/^invalid enum value/i.test(raw)) return `${label} has an invalid value.`;
    // "String must contain at least 8 character(s)" → "Password must contain at least 8 character(s)"
    const reworded = raw.replace(/^(String|Number|Array|Date|Value)\b/, label);
    if (reworded !== raw) return reworded.endsWith('.') ? reworded : `${reworded}.`;
    return isTechnicalMessage(raw) ? `${label} is invalid.` : `${label}: ${raw}`;
};

/**
 * Builds "Email is required. Password must contain at least 8 character(s)."
 * from Zod's error.format() output ({ body: { email: { _errors: ['Required'] } } }).
 */
export const summarizeValidationErrors = (errors: any, max = 3): string | null => {
    const messages: string[] = [];
    const walk = (node: any, path: string[]) => {
        if (!node || typeof node !== 'object' || messages.length >= max) return;
        if (Array.isArray(node._errors)) {
            const field = path.filter((p) => !['body', 'query', 'params'].includes(p)).pop();
            for (const msg of node._errors) {
                if (typeof msg === 'string' && messages.length < max) {
                    messages.push(field ? friendlyZodMessage(field, msg) : (isTechnicalMessage(msg) ? GENERIC_MESSAGES[422] : msg));
                }
            }
        }
        for (const [key, child] of Object.entries(node)) {
            if (key !== '_errors') walk(child, [...path, key]);
        }
    };
    walk(errors, []);
    return messages.length ? Array.from(new Set(messages)).join(' ') : null;
};

/** Fields that only carry developer detail and must never reach the client. */
const DEV_ONLY_FIELDS = ['error', 'stack', 'trace', 'stackTrace', 'exception', 'sqlMessage', 'driverError'];

/** Removes stack traces / raw error strings from an `errors` payload, keeping field-level validation details. */
export const sanitizeErrorDetails = (errors: any, nested = false): any => {
    if (errors === undefined || errors === null || showInternalErrors()) return errors;
    // A raw string at the top is a leaked error message; inside a field map it is a field message.
    if (typeof errors === 'string') return isTechnicalMessage(errors) ? (nested ? 'Invalid value' : undefined) : errors;
    if (Array.isArray(errors)) {
        const cleaned = errors
            .map((e) => sanitizeErrorDetails(e, nested))
            .filter((e) => e !== undefined);
        return cleaned.length || nested ? cleaned : undefined;
    }
    if (typeof errors === 'object') {
        if (errors instanceof Error) return undefined;
        const out: Record<string, any> = {};
        for (const [key, value] of Object.entries(errors)) {
            if (DEV_ONLY_FIELDS.includes(key)) continue;
            const clean = sanitizeErrorDetails(value, true);
            if (clean !== undefined) out[key] = clean;
        }
        return Object.keys(out).length || nested ? out : undefined;
    }
    return errors;
};
