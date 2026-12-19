/**
 * Build a case-insensitive "contains" regex from user search text.
 *
 * The text is matched literally: regex metacharacters are escaped, so a search
 * like `(a+)+$` can't become a catastrophic pattern that MongoDB evaluates
 * against every document (ReDoS), and `.*` can't be used to match everything.
 * Length is capped to keep the pattern cheap.
 */
export const MAX_SEARCH_LENGTH = 100;

export function escapeRegex(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function buildSearchRegex(input: unknown): RegExp {
    const text = String(input ?? '').trim().slice(0, MAX_SEARCH_LENGTH);
    return new RegExp(escapeRegex(text), 'i');
}
