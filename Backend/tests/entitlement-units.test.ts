/**
 * PR 10: pure building blocks of entitlement resolution, without a database: feature key
 * resolution (10D), subscription validity (10F) and the feature decision (10I).
 */
import { describe, expect, it } from 'vitest';
import {
    APPROVED_FEATURE_ALIASES,
    KNOWN_FEATURE_KEYS,
    UNCATALOGUED_FEATURE_KEYS,
    canonicalFeatureKey,
    exactFeatureKeyFilter,
    featureKeySpellings,
    legacyFeatureKeyCandidates,
    parsePreservedKeys,
    resolveFeatureKey,
    targetFeatureKey,
} from '../src/modules/entitlements/feature-keys';
import { SUBSCRIPTION_GRACE_MS, evaluateSubscription, selectSubscription } from '../src/modules/entitlements/subscription-validity';
import { FEATURE_MESSAGES, decideFeature, decisionFromReason, reasonFromModuleDenial } from '../src/modules/entitlements/feature-decision';

const DAY = 24 * 60 * 60 * 1000;

describe('feature keys (10D)', () => {
    it('canonicalizes case, spaces and hyphens only', () => {
        expect(canonicalFeatureKey(' quick-meetings ')).toBe('QUICK_MEETINGS');
        expect(canonicalFeatureKey('Custom  Company Email')).toBe('CUSTOM_COMPANY_EMAIL');
        expect(canonicalFeatureKey(undefined)).toBe('');
    });

    it('every approved alias points at a catalogue or known uncatalogued key, never at another alias', () => {
        const targets = new Set<string>([...KNOWN_FEATURE_KEYS, ...UNCATALOGUED_FEATURE_KEYS]);
        for (const [alias, target] of Object.entries(APPROVED_FEATURE_ALIASES)) {
            expect(targets.has(target), `${alias} -> ${target}`).toBe(true);
            expect(APPROVED_FEATURE_ALIASES[target]).toBeUndefined();
            expect(targets.has(alias), `${alias} is itself a key`).toBe(false);
        }
    });

    it('resolves exact keys, approved aliases, and nothing by partial text', () => {
        const stored = ['TASKS', 'USERS', 'QUICK_MEETINGS', 'MS_TEAMS', 'CUSTOM_COMPANY_EMAIL'];
        expect(resolveFeatureKey('TASKS', stored)).toEqual({ status: 'EXACT', requested: 'TASKS', key: 'TASKS' });
        expect(resolveFeatureKey('quick meetings', stored)).toMatchObject({ status: 'EXACT', key: 'QUICK_MEETINGS' });
        expect(resolveFeatureKey('QUICK_MEETING', stored)).toMatchObject({ status: 'ALIAS', key: 'QUICK_MEETINGS' });
        expect(resolveFeatureKey('MICROSOFT_TEAMS', stored)).toMatchObject({ status: 'ALIAS', key: 'MS_TEAMS' });
        expect(resolveFeatureKey('MAX_USERS', stored)).toMatchObject({ status: 'ALIAS', key: 'USERS' });
        // The legacy filter answered these from TASKS / USERS; exact resolution refuses to guess.
        for (const key of ['TASK_TEMPLATES', 'RECURRING_TASKS', 'TASK_WORKFLOWS', 'USER_REVIEW_LINKS', 'MEMBER_DIRECTORY']) {
            expect(resolveFeatureKey(key, stored)).toMatchObject({ status: 'UNRESOLVED', key: null, reason: 'NOT_DEFINED' });
        }
        expect(resolveFeatureKey('', stored)).toMatchObject({ status: 'UNRESOLVED', reason: 'NOT_DEFINED' });
    });

    it('a stored alias spelling resolves, two different stored aliases are ambiguous', () => {
        expect(resolveFeatureKey('USERS', ['MAX_USERS'])).toMatchObject({ status: 'ALIAS', key: 'MAX_USERS' });
        expect(resolveFeatureKey('USERS', ['MAX_USERS', 'SEATS'])).toMatchObject({ status: 'UNRESOLVED', reason: 'AMBIGUOUS' });
        expect(resolveFeatureKey('USERS', ['USERS', 'MAX_USERS'])).toMatchObject({ status: 'EXACT', key: 'USERS' });
    });

    it('the exact filter lists the key and approved spellings, nothing containing it', () => {
        const filter = exactFeatureKeyFilter('task_templates');
        expect(filter.key.$in).toContain('TASK_TEMPLATES');
        expect(filter.key.$in).not.toContain('TASKS');
        const users = featureKeySpellings('USERS');
        expect(users).toEqual(expect.arrayContaining(['USERS', 'MAX_USERS', 'MAX USERS', 'SEATS']));
        expect(users[0]).toBe('USERS');
        expect(targetFeatureKey('seats')).toBe('USERS');
    });

    it('keeps the legacy candidates as they were (for off, shadow and the impact report)', () => {
        expect(legacyFeatureKeyCandidates('TASK_TEMPLATES')).toContain('TASKS');
        expect(legacyFeatureKeyCandidates('USER_REVIEW_LINKS')).toContain('USERS');
        expect(legacyFeatureKeyCandidates('CHAT')).toEqual(['CHAT']);
    });

    it('parses preserved keys; "none" and empty preserve nothing', () => {
        expect([...parsePreservedKeys('USER_REVIEW_LINKS')]).toEqual(['USER_REVIEW_LINKS']);
        expect([...parsePreservedKeys('user review, task-templates')]).toEqual(['USER_REVIEW_LINKS', 'TASK_TEMPLATES']);
        expect(parsePreservedKeys('none').size).toBe(0);
        expect(parsePreservedKeys('').size).toBe(0);
        expect(parsePreservedKeys(undefined).size).toBe(0);
    });
});

describe('subscription validity (10F)', () => {
    const now = new Date('2026-06-15T12:00:00.000Z');
    const at = (offsetMs: number) => new Date(now.getTime() + offsetMs);

    it('keeps the 3-day grace and nothing more', () => {
        expect(SUBSCRIPTION_GRACE_MS).toBe(3 * DAY);
    });

    it.each([
        ['ACTIVE', at(DAY), true, 'ACTIVE', null],
        ['TRIALING', at(DAY), true, 'TRIALING', null],
        ['ACTIVE', null, true, 'ACTIVE', null],
        ['ACTIVE', at(-DAY), true, 'GRACE', null],
        ['TRIALING', at(-3 * DAY), true, 'GRACE', null],
        ['ACTIVE', at(-3 * DAY - 1), false, 'EXPIRED', 'SUBSCRIPTION_EXPIRED'],
        ['PAST_DUE', at(DAY), false, 'PAST_DUE', 'SUBSCRIPTION_PAST_DUE'],
        ['PAUSED', at(DAY), false, 'PAUSED', 'SUBSCRIPTION_PAUSED'],
        ['CANCELLED', at(DAY), false, 'CANCELLED', 'SUBSCRIPTION_CANCELLED'],
        ['EXPIRED', at(DAY), false, 'EXPIRED', 'SUBSCRIPTION_EXPIRED'],
        ['PENDING', at(DAY), false, 'PENDING', 'SUBSCRIPTION_PENDING'],
        ['SOMETHING', at(DAY), false, 'UNKNOWN', 'SUBSCRIPTION_STATUS_UNKNOWN'],
    ])('%s ending %s → valid %s, %s', (status, end, valid, state, reason) => {
        const result = evaluateSubscription({ status, currentPeriodEnd: end }, now);
        expect(result).toMatchObject({ valid, state, reason });
        expect(result.inGrace).toBe(state === 'GRACE');
    });

    it('is timezone-independent: the same instant written two ways decides the same', () => {
        const utc = evaluateSubscription({ status: 'ACTIVE', currentPeriodEnd: '2026-06-12T12:00:00.000Z' }, now);
        const offset = evaluateSubscription({ status: 'ACTIVE', currentPeriodEnd: '2026-06-12T17:30:00.000+05:30' }, now);
        expect(utc).toEqual(offset);
        expect(utc.accessEndsAt?.toISOString()).toBe('2026-06-15T12:00:00.000Z');
        expect(utc.valid).toBe(true); // exactly at the end of grace: still valid (inclusive, as before)
    });

    it('no subscription, and an unreadable date, are handled without throwing', () => {
        expect(evaluateSubscription(null, now)).toMatchObject({ valid: false, state: 'NONE', reason: 'NO_SUBSCRIPTION' });
        expect(evaluateSubscription({ status: 'ACTIVE', currentPeriodEnd: 'not a date' }, now)).toMatchObject({ valid: true, periodEnd: null });
    });

    it('selects the live subscription with the latest period end, else the latest created', () => {
        const old = { id: 1, status: 'ACTIVE', currentPeriodEnd: at(DAY), createdAt: at(-90 * DAY) };
        const later = { id: 2, status: 'TRIALING', currentPeriodEnd: at(20 * DAY), createdAt: at(-80 * DAY) };
        const cancelled = { id: 3, status: 'CANCELLED', currentPeriodEnd: at(60 * DAY), createdAt: at(-1 * DAY) };
        expect(selectSubscription([old, later, cancelled])?.id).toBe(2);
        expect(selectSubscription([cancelled, { ...old, status: 'EXPIRED' }])?.id).toBe(3);
        expect(selectSubscription([])).toBeNull();
    });
});

describe('feature decision (10I)', () => {
    const all = { subscriptionValid: true, configured: true, planIncluded: true, settingsAvailable: true, companyEnabled: true, moduleAllowed: true, permissionHeld: true, quotaAvailable: true };

    it('allows when every layer allows', () => {
        expect(decideFeature(all)).toEqual({ available: true, state: 'ENABLED', reason: null, message: null });
        expect(decideFeature({ subscriptionValid: true })).toMatchObject({ available: true });
    });

    it('applies the layers in a fixed order and reports the first refusal', () => {
        expect(decideFeature({ ...all, subscriptionValid: false, planIncluded: false, companyEnabled: false })).toMatchObject({ state: 'SUBSCRIPTION_INACTIVE', reason: 'SUBSCRIPTION_EXPIRED' });
        expect(decideFeature({ ...all, configured: false, planIncluded: undefined })).toMatchObject({ state: 'PENDING_CONFIGURATION', reason: 'FEATURE_CONFIGURATION_MISSING' });
        // Included by a preserved legacy match: not reported as missing.
        expect(decideFeature({ ...all, configured: false, planIncluded: true })).toMatchObject({ available: true });
        expect(decideFeature({ ...all, planIncluded: false, companyEnabled: false })).toMatchObject({ state: 'UNAVAILABLE_UNDER_PLAN', reason: 'PLAN_UPGRADE_REQUIRED' });
        expect(decideFeature({ ...all, settingsAvailable: false, companyEnabled: false })).toMatchObject({ state: 'TEMPORARILY_UNAVAILABLE' });
        expect(decideFeature({ ...all, companyEnabled: false, moduleAllowed: false })).toMatchObject({ state: 'DISABLED_BY_COMPANY', reason: 'FEATURE_DISABLED_BY_ADMIN' });
        expect(decideFeature({ ...all, moduleAllowed: false, permissionHeld: false })).toMatchObject({ reason: 'MODULE_ACCESS_RESTRICTED' });
        expect(decideFeature({ ...all, permissionHeld: false, quotaAvailable: false })).toMatchObject({ reason: 'INSUFFICIENT_PERMISSION' });
        expect(decideFeature({ ...all, quotaAvailable: false })).toMatchObject({ state: 'LIMIT_REACHED', reason: 'QUOTA_LIMIT_REACHED' });
    });

    it('a member grant cannot override the plan or the company toggle', () => {
        expect(decideFeature({ ...all, planIncluded: false, permissionHeld: true, moduleAllowed: true }).available).toBe(false);
        expect(decideFeature({ ...all, companyEnabled: false, permissionHeld: true, moduleAllowed: true }).available).toBe(false);
    });

    it('uses the agreed member messages, with no plan names or billing details', () => {
        expect(FEATURE_MESSAGES.FEATURE_DISABLED_BY_ADMIN).toBe('This feature is disabled by your Company Admin.');
        expect(FEATURE_MESSAGES.PLAN_UPGRADE_REQUIRED).toBe("This feature is unavailable under your company's current subscription.");
        for (const text of Object.values(FEATURE_MESSAGES)) expect(text).not.toMatch(/\$|price|starter|professional|enterprise|card|invoice/i);
    });

    it('maps module denials', () => {
        expect(reasonFromModuleDenial(undefined, true)).toBeNull();
        expect(reasonFromModuleDenial('PLAN_NOT_INCLUDED', true)).toBe('PLAN_UPGRADE_REQUIRED');
        expect(reasonFromModuleDenial('PLAN_NOT_INCLUDED', false)).toBe('SUBSCRIPTION_EXPIRED');
        expect(reasonFromModuleDenial('FEATURE_DISABLED_BY_COMPANY', true)).toBe('FEATURE_DISABLED_BY_ADMIN');
        expect(reasonFromModuleDenial('NO_EXPLICIT_GRANT', true)).toBe('MODULE_ACCESS_RESTRICTED');
        expect(reasonFromModuleDenial('USER_OVERRIDE_DISABLED', true)).toBe('MODULE_ACCESS_RESTRICTED');
        expect(decisionFromReason(null)).toMatchObject({ available: true });
        expect(decisionFromReason('QUOTA_LIMIT_REACHED')).toMatchObject({ available: false, state: 'LIMIT_REACHED' });
    });
});
