/**
 * Read-only entitlement preflight (PR 10M): what rule entitlement-resolution would change, and
 * the configuration problems that exist today. Reads plans, features, plan features,
 * subscriptions, company settings, module access and resource counts; writes nothing.
 *
 * Output: aggregated counts and record ids only (no names, e-mail addresses, prices or payment
 * details). Run against a copy or a fixture, never as part of a deployment.
 */
import type { Db } from 'mongodb';
import { Feature } from '../super-admin/features/features.model';
import { Plan } from '../super-admin/plans/plans.model';
import { PlanFeature } from '../super-admin/plan-features/plan-features.model';
import { Subscription } from '../super-admin/subscriptions/subscription.model';
import { Company } from '../super-admin/companies/company.model';
import { CompanySettings } from '../companyadmin/settings/company-settings.model';
import { CompanyModuleAccess } from '../companyadmin/module-access/module-access.model';
import { CompanyMember } from '../companyadmin/invitations/company-member.model';
import { Project } from '../companyadmin/projects/project.model';
import { Task } from '../tasks/task.model';
import { FileModel } from '../files/file.model';
import { FEATURE_ENTITLEMENT_MAP } from '../companyadmin/settings/feature-access.service';
import { SUPPORTED_MODULES } from '../companyadmin/module-access/module-access.constants';
import {
    KNOWN_FEATURE_KEYS,
    UNCATALOGUED_FEATURE_KEYS,
    canonicalFeatureKey,
    legacyFeatureKeyCandidates,
    legacyFeatureKeyFilter,
    parsePreservedKeys,
    resolveFeatureKey,
    targetFeatureKey,
} from './feature-keys';
import { SUBSCRIPTION_STATUSES, evaluateSubscription, selectSubscription } from './subscription-validity';

export interface EntitlementPreflightOptions {
    sampleSize?: number;
    now?: Date;
    /** Keys kept on the legacy match while enforcing (default: ENTITLEMENT_PRESERVED_LEGACY_KEYS's default). */
    preservedKeys?: string;
}

export interface Counted { count: number; samples: string[] }

export interface KeyChange {
    planId: string;
    key: string;
    legacy: boolean;
    exact: boolean;
    preserved: boolean;
}

export interface EntitlementPreflightReport {
    generatedAt: string;
    readOnly: true;
    totals: Record<'plans' | 'activePlans' | 'features' | 'activeFeatures' | 'planFeatures' | 'subscriptions' | 'companies', number>;
    catalogue: {
        missingDefinitions: string[];
        duplicateKeys: Array<{ canonical: string; featureIds: string[] }>;
        unresolvedRequestedKeys: string[];
        resolvedByAlias: Array<{ requested: string; stored: string }>;
        inactiveButRequested: string[];
    };
    planMappings: {
        missing: Array<{ planId: string; keys: string[] }>;
        orphaned: Counted;
        invalidLimits: Counted;
    };
    exactMatching: {
        preservedKeys: string[];
        possibleReductions: KeyChange[];
        possibleIncreases: KeyChange[];
        /** Companies with a valid subscription on a plan with at least one change (preserved keys excluded). */
        companiesAffected: Counted & { byPlan: Record<string, number> };
        /** The same, if no key were preserved. */
        companiesAffectedWithoutPreservation: Counted;
    };
    subscriptions: {
        byStatus: Record<string, number>;
        unknownStatus: Counted;
        liveStatusPastGrace: Counted;
        inGrace: Counted;
        multipleLive: Counted;
        companiesWithoutSubscription: Counted;
        missingPlan: Counted;
    };
    featuresEnabledWithoutEntitlement: Record<string, Counted>;
    modulesEnabledWithoutEntitlement: Record<string, Counted>;
    quotas: Record<'users' | 'projects' | 'tasksPerProject' | 'storage', { overLimit: Counted; atLimit: Counted }>;
    userReviewLinks: {
        defined: boolean;
        includedByPlanLegacy: Record<string, boolean>;
        includedByPlanExact: Record<string, boolean>;
        preserved: boolean;
        companiesUsingItToday: Counted;
        companiesLosingItIfNotPreserved: Counted;
        modulesExplicitlyEnabled: Counted;
    };
}

const DEFAULT_PRESERVED = 'USER_REVIEW_LINKS';

export async function runEntitlementPreflight(db: Db, options: EntitlementPreflightOptions = {}): Promise<EntitlementPreflightReport> {
    const sampleSize = options.sampleSize ?? 10;
    const now = options.now ?? new Date();
    const preserved = parsePreservedKeys(options.preservedKeys ?? DEFAULT_PRESERVED);
    const col = (model: { collection: { collectionName: string } }) => db.collection(model.collection.collectionName);
    const counted = (ids: Iterable<unknown>): Counted => {
        const list = [...new Set([...ids].map(String))];
        return { count: list.length, samples: list.slice(0, sampleSize) };
    };
    const id = (v: unknown) => String(v);

    // ── Read (projections only) ──────────────────────────────────────────────
    const [features, plans, planFeatures, subscriptions, companyIds] = await Promise.all([
        col(Feature).find({}, { projection: { key: 1, isActive: 1 } }).toArray(),
        col(Plan).find({}, { projection: { isActive: 1, billingCycle: 1 } }).toArray(),
        col(PlanFeature).find({}, { projection: { planId: 1, featureId: 1, enabled: 1, limitType: 1, value: 1 } }).toArray(),
        col(Subscription).find({}, { projection: { companyId: 1, planId: 1, status: 1, currentPeriodEnd: 1, createdAt: 1 } }).toArray(),
        col(Company).find({}, { projection: { _id: 1 } }).map((c) => id(c._id)).toArray(),
    ]);

    const featureById = new Map(features.map((f) => [id(f._id), f]));
    const planIds = new Set(plans.map((p) => id(p._id)));
    const activeFeatures = features.filter((f) => f.isActive !== false);
    const storedKeys = activeFeatures.map((f) => String(f.key));
    const requested = [...KNOWN_FEATURE_KEYS, ...UNCATALOGUED_FEATURE_KEYS] as string[];

    // ── Catalogue ────────────────────────────────────────────────────────────
    const byCanonical = new Map<string, string[]>();
    for (const f of features) {
        const c = targetFeatureKey(f.key);
        byCanonical.set(c, [...(byCanonical.get(c) || []), id(f._id)]);
    }
    const resolutions = new Map(requested.map((key) => [key, resolveFeatureKey(key, storedKeys)]));
    const allKeys = new Set(features.map((f) => canonicalFeatureKey(f.key)));

    // ── Plan features: map per plan (canonical stored key → enabled) ─────────
    const planMap = new Map<string, Map<string, { enabled: boolean }>>();
    const orphaned: string[] = [];
    const invalidLimits: string[] = [];
    for (const pf of planFeatures) {
        const feature = featureById.get(id(pf.featureId));
        if (!feature || !planIds.has(id(pf.planId))) { orphaned.push(id(pf._id)); continue; }
        if (pf.enabled && pf.limitType === 'LIMITED' && !(typeof pf.value === 'number' && pf.value >= 0)) invalidLimits.push(id(pf._id));
        if (pf.limitType === 'UNLIMITED' && pf.value !== null && pf.value !== undefined) invalidLimits.push(id(pf._id));
        if (feature.isActive === false) continue;
        const m = planMap.get(id(pf.planId)) || new Map();
        m.set(String(feature.key), { enabled: Boolean(pf.enabled) });
        planMap.set(id(pf.planId), m);
    }

    // PlanFeature enabled, by plan and feature id (for the fallback lookup).
    const enabledFor = new Map<string, boolean>();
    for (const pf of planFeatures) enabledFor.set(`${id(pf.planId)}:${id(pf.featureId)}`, Boolean(pf.enabled));

    // The two answers hasFeature gives for a plan (entitlement.service.ts): first from the plan's
    // entitlements map, then, when that says no, the fallback lookup (getEntitlement): the first
    // active Feature (natural order) the key filter matches, and that feature's PlanFeature.
    const legacyAnswer = (m: Map<string, { enabled: boolean }>, key: string, pid?: string) => {
        const clean = key.trim().toUpperCase();
        if (m.has(clean) && m.get(clean)!.enabled) return true;
        const candidates = legacyFeatureKeyCandidates(key);
        if (!m.has(clean)) {
            for (const [k, f] of m) if ((candidates.includes(k) || candidates.includes(k.replace(/_/g, ' '))) && f.enabled) return true;
        }
        if (!pid) return false;
        const pattern = legacyFeatureKeyFilter(key).$or[1].key.$regex as RegExp;
        const first = activeFeatures.find((f) => candidates.includes(String(f.key)) || pattern.test(String(f.key)));
        return first ? enabledFor.get(`${pid}:${id(first._id)}`) === true : false;
    };
    const exactAnswer = (m: Map<string, { enabled: boolean }>, key: string) => {
        const r = resolveFeatureKey(key, m.keys());
        return r.key ? Boolean(m.get(r.key)?.enabled) : false;
    };

    const reductions: KeyChange[] = [];
    const increases: KeyChange[] = [];
    const missing: Array<{ planId: string; keys: string[] }> = [];
    const changedPlans = new Set<string>();
    const changedPlansNoPreservation = new Set<string>();
    const legacyByPlan: Record<string, boolean> = {};
    const exactByPlan: Record<string, boolean> = {};
    for (const plan of plans) {
        const pid = id(plan._id);
        const m = planMap.get(pid) || new Map();
        if (plan.isActive !== false) {
            const absent = (KNOWN_FEATURE_KEYS as readonly string[]).filter((k) => !resolveFeatureKey(k, m.keys()).key && allKeys.has(k));
            if (absent.length > 0) missing.push({ planId: pid, keys: absent });
        }
        for (const key of requested) {
            const legacy = legacyAnswer(m, key, pid);
            const exact = exactAnswer(m, key);
            if (key === 'USER_REVIEW_LINKS') { legacyByPlan[pid] = legacy; exactByPlan[pid] = exact; }
            if (legacy === exact) continue;
            const change = { planId: pid, key, legacy, exact, preserved: preserved.has(key) };
            (legacy ? reductions : increases).push(change);
            changedPlansNoPreservation.add(pid);
            if (!change.preserved) changedPlans.add(pid);
        }
    }

    // ── Subscriptions: the record that decides for each company ──────────────
    const subsByCompany = new Map<string, any[]>();
    for (const s of subscriptions) subsByCompany.set(id(s.companyId), [...(subsByCompany.get(id(s.companyId)) || []), s]);
    const byStatus: Record<string, number> = {};
    const unknown: string[] = [];
    const pastGrace: string[] = [];
    const inGrace: string[] = [];
    const missingPlan: string[] = [];
    for (const s of subscriptions) {
        const status = String(s.status || '').toUpperCase();
        byStatus[status || 'NONE'] = (byStatus[status || 'NONE'] || 0) + 1;
        if (!(SUBSCRIPTION_STATUSES as readonly string[]).includes(status)) unknown.push(id(s._id));
        const v = evaluateSubscription(s as any, now);
        if ((status === 'ACTIVE' || status === 'TRIALING') && !v.valid) pastGrace.push(id(s._id));
        if (v.inGrace) inGrace.push(id(s._id));
        if (!planIds.has(id(s.planId))) missingPlan.push(id(s._id));
    }
    const decidingPlan = new Map<string, string>(); // company → plan of a valid subscription
    const multipleLive: string[] = [];
    for (const [companyId, subs] of subsByCompany) {
        if (subs.filter((s) => ['ACTIVE', 'TRIALING'].includes(String(s.status).toUpperCase())).length > 1) multipleLive.push(companyId);
        const chosen = selectSubscription(subs);
        if (chosen && evaluateSubscription(chosen as any, now).valid) decidingPlan.set(companyId, id((chosen as any).planId));
    }
    const affected: Record<string, number> = {};
    const affectedIds: string[] = [];
    const affectedNoPreservation: string[] = [];
    for (const [companyId, pid] of decidingPlan) {
        if (changedPlans.has(pid)) { affectedIds.push(companyId); affected[pid] = (affected[pid] || 0) + 1; }
        if (changedPlansNoPreservation.has(pid)) affectedNoPreservation.push(companyId);
    }

    // ── Toggles and modules on where the plan does not include them ──────────
    const planIncludes = (companyId: string, key: string) => {
        const pid = decidingPlan.get(companyId);
        if (!pid) return false;
        const m = planMap.get(pid) || new Map();
        return preserved.has(targetFeatureKey(key)) ? legacyAnswer(m, key, pid) : exactAnswer(m, key);
    };
    const featuresEnabled: Record<string, string[]> = {};
    for (const s of await col(CompanySettings).find({}, { projection: { companyId: 1, features: 1 } }).toArray()) {
        for (const [toggle, key] of Object.entries(FEATURE_ENTITLEMENT_MAP)) {
            if (!key || s.features?.[toggle] !== true) continue;
            if (!planIncludes(id(s.companyId), key)) (featuresEnabled[toggle] ||= []).push(id(s.companyId));
        }
    }
    const modulesEnabled: Record<string, string[]> = {};
    const reviewModules: string[] = [];
    for (const a of await col(CompanyModuleAccess).find({}, { projection: { companyId: 1, globalSettings: 1 } }).toArray()) {
        for (const m of SUPPORTED_MODULES) {
            if (!m.entitlement || a.globalSettings?.[m.key] !== true) continue;
            if (m.entitlement === 'USER_REVIEW_LINKS') reviewModules.push(id(a.companyId));
            if (!planIncludes(id(a.companyId), m.entitlement)) (modulesEnabled[m.key] ||= []).push(id(a.companyId));
        }
    }

    // ── Quotas: usage against the deciding plan's limits ─────────────────────
    const limitOf = (companyId: string, key: string): number | null => {
        const pid = decidingPlan.get(companyId);
        if (!pid) return null;
        const feature = features.find((f) => canonicalFeatureKey(f.key) === key);
        const pf = feature && planFeatures.find((p) => id(p.planId) === pid && id(p.featureId) === id(feature._id));
        return pf && pf.enabled && pf.limitType === 'LIMITED' && typeof pf.value === 'number' ? pf.value : null;
    };
    const [projectCounts, memberCounts, taskCounts, storageSums] = await Promise.all([
        col(Project).aggregate([{ $match: { deletedAt: null } }, { $group: { _id: '$companyId', n: { $sum: 1 } } }]).toArray(),
        col(CompanyMember).aggregate([{ $match: { status: 'ACTIVE' } }, { $group: { _id: '$companyId', n: { $sum: 1 } } }]).toArray(),
        col(Task).aggregate([
            { $match: { isArchived: false } },
            { $group: { _id: { c: '$companyId', p: '$projectId' }, n: { $sum: 1 } } },
            { $group: { _id: '$_id.c', n: { $max: '$n' } } },
        ]).toArray(),
        col(FileModel).aggregate([{ $match: { deletedAt: null } }, { $group: { _id: '$companyId', n: { $sum: '$size' } } }]).toArray(),
    ]);
    const quota = (rows: any[], key: string, scale = 1) => {
        const over: string[] = [];
        const at: string[] = [];
        for (const row of rows) {
            if (!row._id) continue;
            const limit = limitOf(id(row._id), key);
            if (limit === null) continue;
            const usage = row.n / scale;
            if (usage > limit) over.push(id(row._id));
            else if (usage === limit) at.push(id(row._id));
        }
        return { overLimit: counted(over), atLimit: counted(at) };
    };

    const reviewUsers = new Set<string>([...reviewModules]);
    for (const [companyId, pid] of decidingPlan) if (legacyByPlan[pid]) reviewUsers.add(companyId);

    return {
        generatedAt: now.toISOString(),
        readOnly: true,
        totals: {
            plans: plans.length,
            activePlans: plans.filter((p) => p.isActive !== false).length,
            features: features.length,
            activeFeatures: activeFeatures.length,
            planFeatures: planFeatures.length,
            subscriptions: subscriptions.length,
            companies: companyIds.length,
        },
        catalogue: {
            missingDefinitions: (KNOWN_FEATURE_KEYS as readonly string[]).filter((k) => resolutions.get(k)!.status === 'UNRESOLVED'),
            duplicateKeys: [...byCanonical].filter(([, ids]) => ids.length > 1).map(([canonical, featureIds]) => ({ canonical, featureIds })),
            unresolvedRequestedKeys: requested.filter((k) => resolutions.get(k)!.status === 'UNRESOLVED'),
            resolvedByAlias: requested.flatMap((k) => { const r = resolutions.get(k)!; return r.status === 'ALIAS' ? [{ requested: k, stored: r.key }] : []; }),
            inactiveButRequested: features.filter((f) => f.isActive === false && requested.includes(targetFeatureKey(f.key))).map((f) => String(f.key)),
        },
        planMappings: { missing, orphaned: counted(orphaned), invalidLimits: counted(invalidLimits) },
        exactMatching: {
            preservedKeys: [...preserved],
            possibleReductions: reductions,
            possibleIncreases: increases,
            companiesAffected: { ...counted(affectedIds), byPlan: affected },
            companiesAffectedWithoutPreservation: counted(affectedNoPreservation),
        },
        subscriptions: {
            byStatus,
            unknownStatus: counted(unknown),
            liveStatusPastGrace: counted(pastGrace),
            inGrace: counted(inGrace),
            multipleLive: counted(multipleLive),
            companiesWithoutSubscription: counted(companyIds.filter((c) => !subsByCompany.has(c))),
            missingPlan: counted(missingPlan),
        },
        featuresEnabledWithoutEntitlement: Object.fromEntries(Object.entries(featuresEnabled).map(([k, v]) => [k, counted(v)])),
        modulesEnabledWithoutEntitlement: Object.fromEntries(Object.entries(modulesEnabled).map(([k, v]) => [k, counted(v)])),
        quotas: {
            users: quota(memberCounts, 'USERS'),
            projects: quota(projectCounts, 'PROJECTS'),
            tasksPerProject: quota(taskCounts, 'TASKS'),
            storage: quota(storageSums, 'STORAGE', 1024 ** 3),
        },
        userReviewLinks: {
            defined: resolutions.get('USER_REVIEW_LINKS')!.status !== 'UNRESOLVED',
            includedByPlanLegacy: legacyByPlan,
            includedByPlanExact: exactByPlan,
            preserved: preserved.has('USER_REVIEW_LINKS'),
            companiesUsingItToday: counted(reviewUsers),
            companiesLosingItIfNotPreserved: counted([...decidingPlan].filter(([, pid]) => legacyByPlan[pid] && !exactByPlan[pid]).map(([c]) => c)),
            modulesExplicitlyEnabled: counted(reviewModules),
        },
    };
}

/** Plain-text summary (counts only). */
export function formatEntitlementPreflight(r: EntitlementPreflightReport): string {
    const lines: string[] = [];
    const c = (x: Counted) => String(x.count);
    lines.push(`Entitlement preflight (read-only) — ${r.generatedAt}`);
    lines.push(`Plans ${r.totals.plans} (active ${r.totals.activePlans}); features ${r.totals.features} (active ${r.totals.activeFeatures}); plan features ${r.totals.planFeatures}; subscriptions ${r.totals.subscriptions}; companies ${r.totals.companies}`);
    lines.push(`Catalogue: missing ${r.catalogue.missingDefinitions.length} [${r.catalogue.missingDefinitions.join(', ')}]; duplicate keys ${r.catalogue.duplicateKeys.length}; unresolved requested ${r.catalogue.unresolvedRequestedKeys.length} [${r.catalogue.unresolvedRequestedKeys.join(', ')}]; via alias ${r.catalogue.resolvedByAlias.length}`);
    lines.push(`Plan mappings: plans missing keys ${r.planMappings.missing.length}; orphaned ${c(r.planMappings.orphaned)}; invalid limits ${c(r.planMappings.invalidLimits)}`);
    lines.push(`Exact matching: reductions ${r.exactMatching.possibleReductions.length}; increases ${r.exactMatching.possibleIncreases.length}; preserved [${r.exactMatching.preservedKeys.join(', ')}]`);
    for (const k of r.exactMatching.possibleReductions) lines.push(`  - plan ${k.planId} ${k.key}: allowed → denied${k.preserved ? ' (preserved)' : ''}`);
    for (const k of r.exactMatching.possibleIncreases) lines.push(`  + plan ${k.planId} ${k.key}: denied → allowed${k.preserved ? ' (preserved)' : ''}`);
    lines.push(`Companies affected: ${c(r.exactMatching.companiesAffected)} (without preservation ${c(r.exactMatching.companiesAffectedWithoutPreservation)})`);
    lines.push(`Subscriptions by status: ${Object.entries(r.subscriptions.byStatus).map(([k, v]) => `${k} ${v}`).join(', ')}`);
    lines.push(`  unknown status ${c(r.subscriptions.unknownStatus)}; live status past grace ${c(r.subscriptions.liveStatusPastGrace)}; in grace ${c(r.subscriptions.inGrace)}; several live ${c(r.subscriptions.multipleLive)}; none ${c(r.subscriptions.companiesWithoutSubscription)}; missing plan ${c(r.subscriptions.missingPlan)}`);
    lines.push(`Toggles on without entitlement: ${Object.entries(r.featuresEnabledWithoutEntitlement).map(([k, v]) => `${k} ${v.count}`).join(', ') || 'none'}`);
    lines.push(`Modules on without entitlement: ${Object.entries(r.modulesEnabledWithoutEntitlement).map(([k, v]) => `${k} ${v.count}`).join(', ') || 'none'}`);
    lines.push(`Quotas over / at limit: ${Object.entries(r.quotas).map(([k, v]) => `${k} ${v.overLimit.count}/${v.atLimit.count}`).join(', ')}`);
    const u = r.userReviewLinks;
    lines.push(`USER_REVIEW_LINKS: defined ${u.defined}; preserved ${u.preserved}; companies using it ${c(u.companiesUsingItToday)}; losing it without preservation ${c(u.companiesLosingItIfNotPreserved)}; module explicitly on ${c(u.modulesExplicitlyEnabled)}`);
    return lines.join('\n');
}

