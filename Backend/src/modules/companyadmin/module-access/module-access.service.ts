import { buildSearchRegex } from '../../../utils/regex';
import { bumpPolicyRevision, memoizeInRequest } from '../../access-control/access-context';
import { Types } from 'mongoose';
import { CompanyModuleAccess } from './module-access.model';
import {
    ICompanyModuleAccessDocument,
    IModuleDefinition,
    ModuleKey,
    OverrideState,
    EffectiveEmployeeModuleAccess,
    MemberEffectiveModuleAccessResponse,
    UpdateGlobalModuleAccessDto,
    UpdateEmployeeOverrideDto,
    BulkUpdateEmployeeOverridesDto,
    SelectedMembersAccessResponse,
    AggregateModuleState,
    AggregateState,
    BulkUpdateResult,
} from './module-access.types';
import {
    SUPPORTED_MODULES,
    DEFAULT_GLOBAL_MODULE_SETTINGS,
    VALID_MODULE_KEYS,
    normalizeModuleKey,
} from './module-access.constants';
import { CompanyMember } from '../invitations/company-member.model';
import { FeatureAccessService } from '../settings/feature-access.service';
import { EntitlementService } from '../../../services/entitlement.service';
import { FeatureRevocationService } from '../settings/feature-revocation.service';
import { AppError } from '../../../utils/AppError';
import { getRedisClient, deleteKeysByPattern, createSubscriberConnection } from '../../../config/redis';
import { getSocketServer } from '../../../sockets/socket-server';
import { isAdminRoleName } from '../../permissions/effective-permissions';
import { CompanyActorService } from '../../access-control/actor.service';

export interface GetEmployeesModuleAccessQuery {
    companyId: string;
    employeeIds?: string[];
    page?: number;
    limit?: number;
    search?: string;
    departmentId?: string;
    memberType?: string;
    overrideFilter?: 'ALL' | 'WITH_OVERRIDES' | 'INHERITING';
    moduleKeyFilter?: ModuleKey;
    moduleStatusFilter?: 'ENABLED' | 'DISABLED';
}

/**
 * Safely resolves an override state while preserving the distinction between
 * explicit false ('DISABLED'), explicit true ('ENABLED'), and unconfigured ('INHERIT').
 * Prevents falsy 'false || INHERIT' coercion bugs.
 */
export function resolveOverrideState(raw: any): OverrideState {
    if (raw === undefined || raw === null) return 'INHERIT';
    if (typeof raw === 'boolean') return raw ? 'ALLOW' : 'DENY';
    if (typeof raw === 'string') {
        const upper = raw.trim().toUpperCase();
        if (upper === 'ALLOW' || upper === 'ENABLED' || upper === 'TRUE' || upper === '1') return 'ALLOW';
        if (upper === 'DENY' || upper === 'DISABLED' || upper === 'FALSE' || upper === '0') return 'DENY';
        if (upper === 'INHERIT') return 'INHERIT';
    }
    return 'INHERIT';
}

/**
 * Access for a member with no override of their own (INHERIT): the company
 * default from Module Access → Company Defaults. Manager Workspace is the
 * exception: it is only ever granted per member.
 */
function inheritedAccess(moduleKey: string, globalSettings: any): boolean {
    if (moduleKey === 'manager') return false;
    const settings = globalSettings instanceof Map ? Object.fromEntries(globalSettings) : globalSettings;
    return Boolean(settings?.[moduleKey]);
}

/**
 * The company's module settings are one document: two admins saving overrides at the same
 * moment made the second save fail (VersionError, HTTP 500). Re-read and apply again (PR 6.1).
 */
async function retryOnVersionConflict<T>(run: () => Promise<T>, attempts = 4): Promise<T> {
    for (let attempt = 1; ; attempt++) {
        try {
            return await run();
        } catch (error: any) {
            if (error?.name !== 'VersionError' || attempt >= attempts) throw error;
        }
    }
}

export class ModuleAccessService {
    private static isSubscriberInit = false;
    private static readonly REDIS_CHANNEL = 'worksphere:module_access_updated';

    /**
     * Cross-instance Redis synchronization listener
     */
    public static initRedisSubscriber(): void {
        if (this.isSubscriberInit) return;
        try {
            const redis = getRedisClient();
            if (!redis) return;
            const sub = createSubscriberConnection('ModuleAccess');
            sub.subscribe(this.REDIS_CHANNEL, (err) => {
                if (!err) {
                    this.isSubscriberInit = true;
                }
            });
            sub.on('message', (channel, message) => {
                if (channel === this.REDIS_CHANNEL) {
                    try {
                        const parsed = JSON.parse(message);
                        const companyId = parsed?.companyId;
                        const userIds = parsed?.userIds;
                        const io = getSocketServer();
                        if (io && companyId) {
                            if (userIds && userIds.length > 0) {
                                userIds.forEach((uId: string) => {
                                    io.to(`user:${uId}`).emit('member:module_access_updated', {
                                        companyId,
                                        userId: uId,
                                        timestamp: parsed?.timestamp || Date.now(),
                                    });
                                    io.to(`user:${uId}`).emit('member:permission_updated', {
                                        companyId,
                                        userId: uId,
                                        timestamp: parsed?.timestamp || Date.now(),
                                    });
                                });
                            } else {
                                io.to(`company:${companyId}`).emit('company:module_access_updated', {
                                    companyId,
                                    affectedUserIds: [],
                                    timestamp: parsed?.timestamp || Date.now(),
                                });
                                io.to(`company:${companyId}`).emit('company:permission_updated', {
                                    companyId,
                                    timestamp: parsed?.timestamp || Date.now(),
                                });
                            }
                        }
                    } catch {}
                }
            });
        } catch {
            // Redis error fallback
        }
    }

    /**
     * Retrieve supported sidebar module catalog with metadata
     */
    static getModuleCatalog(): { modules: IModuleDefinition[]; totalModules: number; categories: string[] } {
        return {
            modules: SUPPORTED_MODULES,
            totalModules: SUPPORTED_MODULES.length,
            categories: Array.from(new Set(SUPPORTED_MODULES.map((m) => m.category))),
        };
    }

    /**
     * What a person's team or department says about a page (closest setting wins; two teams that
     * disagree: Off). `allows` is undefined when no group says anything, so the company default
     * applies. Read only while the company uses the simple switches; without any group switch
     * nothing is read. Manager Workspace is never a group's to give.
     * @param userId one person; omitted: everyone of the company (admin lists).
     */
    static async groupAccess(companyId: string, record: Pick<ICompanyModuleAccessDocument, 'groupOverrides'>, userId?: string): Promise<{
        active: boolean;
        allows: (userId: string, moduleKey: string) => boolean | undefined;
    }> {
        const none = { active: false, allows: () => undefined };
        if (!record.groupOverrides?.length) return none;
        const [{ OrgPermissionEngine }, { groupModuleSet, groupModuleState }] = await Promise.all([
            import('../../organization/permissions/org-permission-engine.js'),
            import('./module-group-access.js'),
        ]);
        if (!(await OrgPermissionEngine.switchesOn(String(companyId)))) return none;
        const set = groupModuleSet(String(companyId), record.groupOverrides);
        const pathsOf = new Map<string, Awaited<ReturnType<typeof OrgPermissionEngine.paths>>>();
        if (userId) pathsOf.set(userId, await OrgPermissionEngine.paths(String(companyId), userId));
        else {
            const { OrgPermissionPolicyService } = await import('../../organization/permissions/org-permission-policy.service.js');
            for (const person of (await OrgPermissionPolicyService.companyFacts(String(companyId))).people) pathsOf.set(person.userId, person.paths);
        }
        return {
            active: true,
            allows: (id, moduleKey) => {
                const state = groupModuleState(set, pathsOf.get(id) ?? [], moduleKey).state;
                return state === 'NONE' ? undefined : state === 'ALLOW';
            },
        };
    }

    /** One page switch of a department or team (`INHERIT`: follow the wider level again). */
    static async updateGroupModuleAccess(companyId: string, targetKey: string, moduleKey: ModuleKey, state: 'ALLOW' | 'DENY' | 'INHERIT', updatedBy: string,
        /** The same page for groups and people inside the target, saved together with it. */
        inside: { groups: Array<{ targetKey: string; state: OverrideState }>; people: Array<{ ids: string[]; state: OverrideState }> } = { groups: [], people: [] },
    ): Promise<void> {
        const record = await retryOnVersionConflict(async () => {
            const doc = await this.getOrCreateCompanyModuleAccess(companyId);
            const asMap = (value: any): Map<string, OverrideState> => new Map(value instanceof Map ? value : Object.entries(value || {}));
            let entries = (doc.groupOverrides ?? []).map((g) => ({ targetKey: g.targetKey, overrides: asMap(g.overrides), updatedAt: g.updatedAt, updatedBy: g.updatedBy }));
            for (const change of [{ targetKey, state }, ...inside.groups]) {
                const own = entries.find((g) => g.targetKey === change.targetKey)?.overrides ?? new Map<string, OverrideState>();
                if (change.state === 'INHERIT') own.delete(moduleKey);
                else own.set(moduleKey, change.state);
                entries = entries.filter((g) => g.targetKey !== change.targetKey);
                if (own.size) entries.push({ targetKey: change.targetKey, overrides: own, updatedAt: new Date(), updatedBy: new Types.ObjectId(updatedBy) });
            }
            doc.groupOverrides = entries;
            for (const person of inside.people) {
                const entry = doc.employeeOverrides.find((o) => person.ids.includes(String(o.employeeId)));
                if (!entry) {
                    if (person.state !== 'INHERIT') doc.employeeOverrides.push({ employeeId: new Types.ObjectId(person.ids[0]), overrides: new Map([[moduleKey, person.state]]), updatedAt: new Date(), updatedBy: new Types.ObjectId(updatedBy) } as any);
                    continue;
                }
                const own = asMap(entry.overrides);
                if (person.state === 'INHERIT') own.delete(moduleKey);
                else own.set(moduleKey, person.state);
                entry.overrides = own as any;
            }
            if (inside.people.length) doc.markModified('employeeOverrides');
            doc.markModified('groupOverrides');
            doc.updatedBy = new Types.ObjectId(updatedBy);
            doc.auditHistory.push({
                actorId: new Types.ObjectId(updatedBy), action: 'GROUP_OVERRIDE_UPDATE', affectedModuleKeys: [moduleKey],
                details: `${targetKey}: ${moduleKey} ${state}`, timestamp: new Date(),
            });
            await doc.save();
            return doc;
        });
        await this.invalidateMemberAccessCache(companyId);
        await this.revokeLostModules(companyId, record, [moduleKey]);
    }

    /**
     * After a saved change: tells only the people who can no longer use a changed module.
     * Admins keep every module, and a member's own ALLOW wins over the company default.
     * @param userIds the people the change was about; omitted for a company default.
     */
    private static async revokeLostModules(
        companyId: string,
        record: ICompanyModuleAccessDocument,
        changedKeys: ModuleKey[],
        userIds?: string[]
    ): Promise<void> {
        if (changedKeys.length === 0) return;
        try {
            const members: any[] = await CompanyMember.find({
                companyId: new Types.ObjectId(companyId),
                ...(userIds ? { userId: { $in: userIds.map((id) => new Types.ObjectId(id)) } } : {}),
            }).select('userId').populate({ path: 'userId', select: 'role', populate: { path: 'role', select: 'name' } }).lean();
            const people: string[] = [];
            for (const { userId: account } of members) {
                if (!account) continue;
                const id = String(account._id ?? account);
                // An admin account may be an ordinary member here: ask for the role in this company.
                const isAdmin = isAdminRoleName(account.role?.name)
                    && isAdminRoleName((await CompanyActorService.resolveById(id, companyId))?.role);
                if (!isAdmin) people.push(id);
            }

            const overrides = new Map(record.employeeOverrides.map((entry) => [
                String(entry.employeeId),
                entry.overrides instanceof Map ? entry.overrides : new Map(Object.entries(entry.overrides || {})),
            ]));
            const groups = await this.groupAccess(companyId, record);
            for (const key of changedKeys) {
                const companyDefault = inheritedAccess(key, record.globalSettings);
                const lost = people.filter((id) => {
                    const own = resolveOverrideState(overrides.get(id)?.get(key));
                    return own === 'DENY' || (own === 'INHERIT' && !(groups.allows(id, key) ?? companyDefault));
                });
                if (lost.length > 0) await FeatureRevocationService.revokeEmployeeModules(companyId, lost, [key]);
            }
        } catch (err: any) {
            console.warn('[ModuleAccessService] FeatureRevocationService delegation error:', err?.message);
        }
    }

    /**
     * Invalidate cached module access and broadcast real-time sync events.
     * When userIds is provided, invalidates specific members.
     * When userIds is omitted or empty, performs company-wide invalidation (all members).
     */
    static async invalidateMemberAccessCache(
        companyId: string,
        userIds?: string[],
        revokedModules?: ModuleKey[]
    ): Promise<void> {
        bumpPolicyRevision();
        // "Revoked" closes the person's open pages: only for modules really taken away. Everyone else
        // just re-reads their access (the events below).
        if (revokedModules && revokedModules.length > 0) {
            try {
                await FeatureRevocationService.revokeEmployeeModules(companyId, userIds, revokedModules);
            } catch (err: any) {
                console.warn('[ModuleAccessService] FeatureRevocationService delegation error:', err?.message);
            }
        }
        try {
            const redis = getRedisClient();
            if (redis) {
                if (userIds && userIds.length > 0) {
                    const keys = [
                        `worksphere:cache:module_access:${companyId}:global`,
                        ...userIds.map((u) => `worksphere:cache:module_access:${companyId}:${u}`),
                    ];
                    await redis.del(...keys).catch(() => {});
                } else {
                    await deleteKeysByPattern(redis, `worksphere:cache:module_access:${companyId}:*`);
                }
                await redis.publish(
                    this.REDIS_CHANNEL,
                    JSON.stringify({
                        companyId,
                        userIds: userIds || [],
                        timestamp: Date.now(),
                    })
                ).catch(() => {});
            }
        } catch {
            // Redis error fallback
        }

        try {
            const io = getSocketServer();
            if (io) {
                if (userIds && userIds.length > 0) {
                    userIds.forEach((uId) => {
                        io.to(`user:${uId}`).emit('member:module_access_updated', {
                            companyId,
                            userId: uId,
                            timestamp: Date.now(),
                        });
                        io.to(`user:${uId}`).emit('member:permission_updated', {
                            companyId,
                            userId: uId,
                            timestamp: Date.now(),
                        });
                    });
                }
                io.to(`company:${companyId}`).emit('company:module_access_updated', {
                    companyId,
                    affectedUserIds: userIds || [],
                    timestamp: Date.now(),
                });
                io.to(`company:${companyId}`).emit('company:permission_updated', {
                    companyId,
                    timestamp: Date.now(),
                });
            }
        } catch {
            // Socket error fallback
        }
    }
    /**
     * Plan entitlement per module, looked up in parallel (one lookup is several
     * database queries, so doing them one after another made every Module Access
     * read take seconds). A failed lookup denies; `missingMeansAllowed` decides
     * what an absent entitlement record means.
     */
    private static async resolvePlanEntitlements(
        companyId: string,
        missingMeansAllowed: boolean
    ): Promise<Record<string, boolean>> {
        const result: Record<string, boolean> = {};
        await Promise.all(
            SUPPORTED_MODULES.map(async (mod) => {
                if (!mod.entitlement) {
                    result[mod.key] = true;
                    return;
                }
                try {
                    const details = await EntitlementService.getEntitlementDetails(companyId, mod.entitlement);
                    result[mod.key] = details ? Boolean(details.enabled) : missingMeansAllowed;
                } catch {
                    result[mod.key] = false;
                }
            })
        );
        return result;
    }

    /**
     * Ensure every supported module has an explicit entry in globalSettings.
     * Missing keys are backfilled from the module definition's defaultEnabled
     * and persisted so a missing setting never silently grants access.
     */
    static async backfillGlobalSettings(
        record: ICompanyModuleAccessDocument
    ): Promise<ICompanyModuleAccessDocument> {
        let changed = false;
        const settings: Record<string, boolean> = { ...(record.globalSettings || {}) };

        for (const mod of SUPPORTED_MODULES) {
            if (!(mod.key in settings)) {
                // Missing organization setting must NOT silently grant access.
                settings[mod.key] = false;
                changed = true;
            }
        }

        if (changed) {
            record.globalSettings = settings;
            if (typeof (record as any).markModified === 'function') {
                (record as any).markModified('globalSettings');
            }
            if (typeof (record as any).save === 'function') {
                await (record as any).save().catch(() => {});
            }
        }

        return record;
    }

    /**
     * Get or initialize the company module access record
     */
    static async getOrCreateCompanyModuleAccess(
        companyId: string | Types.ObjectId
    ): Promise<ICompanyModuleAccessDocument> {
        const cId = new Types.ObjectId(companyId);
        let record = await CompanyModuleAccess.findOne({ companyId: cId });

        if (!record) {
            record = await CompanyModuleAccess.create({
                companyId: cId,
                globalSettings: { ...DEFAULT_GLOBAL_MODULE_SETTINGS },
                employeeOverrides: [],
                auditHistory: [],
                schemaVersion: 1,
            }).catch(async (err: any) => {
                // Several people may open a new company at the same moment: use the record that won.
                const existing = err?.code === 11000 ? await CompanyModuleAccess.findOne({ companyId: cId }) : null;
                if (!existing) throw err;
                return existing;
            });
        } else {
            if (!record.auditHistory) {
                record.auditHistory = [];
            }
            await this.backfillGlobalSettings(record);
        }

        return record;
    }

    /**
     * Retrieve global module settings along with module availability & affected statistics
     */
    static async getGlobalModuleAccess(companyId: string) {
        const record = await this.getOrCreateCompanyModuleAccess(companyId);
        const companyFeatures = await FeatureAccessService.getCompanyFeatureFlags(companyId);

        // Fetch total active members
        const totalEmployees = await CompanyMember.countDocuments({
            companyId: new Types.ObjectId(companyId),
            status: 'ACTIVE',
        });

        const modulesWithStats = await Promise.all(
            SUPPORTED_MODULES.map(async (mod) => {
                const isGloballyEnabled = Boolean(record.globalSettings[mod.key]);
                let isPermittedByPlan = true;
                let isPermittedByCompany = true;

                if (mod.featureFlag) {
                    isPermittedByCompany = companyFeatures[mod.featureFlag] ?? true;
                }

                if (mod.entitlement) {
                    try {
                        const entDetails = await EntitlementService.getEntitlementDetails(
                            companyId,
                            mod.entitlement
                        );
                        if (entDetails && !entDetails.enabled) {
                            isPermittedByPlan = false;
                        }
                    } catch {
                        isPermittedByPlan = false;
                    }
                }

                // Count custom overrides for this module
                let enabledOverrideCount = 0;
                let disabledOverrideCount = 0;

                record.employeeOverrides.forEach((emp) => {
                    const overridesMap = emp.overrides as any;
                    const state = overridesMap instanceof Map
                        ? overridesMap.get(mod.key)
                        : overridesMap?.[mod.key];

                    if (state === 'ALLOW' || state === 'ENABLED') enabledOverrideCount++;
                    if (state === 'DENY' || state === 'DISABLED') disabledOverrideCount++;
                });

                // A member with no override follows the company default.
                const effectiveForInheriting =
                    isGloballyEnabled && isPermittedByPlan && isPermittedByCompany && mod.key !== 'manager';

                return {
                    ...mod,
                    isGloballyEnabled,
                    isPermittedByPlan,
                    isPermittedByCompany,
                    effectiveForInheriting,
                    stats: {
                        totalEmployees,
                        enabledOverrides: enabledOverrideCount,
                        disabledOverrides: disabledOverrideCount,
                        inheritingCount:
                            totalEmployees - (enabledOverrideCount + disabledOverrideCount),
                    },
                };
            })
        );

        return {
            companyId,
            globalSettings: record.globalSettings,
            modules: modulesWithStats,
            summary: {
                totalEmployees,
                totalModules: SUPPORTED_MODULES.length,
                totalCustomOverrides: record.employeeOverrides.length,
            },
        };
    }

    /**
     * Update global module visibility toggles
     */
    static async updateGlobalModuleAccess(
        companyId: string,
        dto: UpdateGlobalModuleAccessDto,
        updatedBy?: string
    ) {
        const record = await this.getOrCreateCompanyModuleAccess(companyId);
        const changedKeys: ModuleKey[] = [];

        for (const [key, enabled] of Object.entries(dto.modules)) {
            const mKey = key as ModuleKey;
            if (VALID_MODULE_KEYS.includes(mKey) && typeof enabled === 'boolean') {
                if (record.globalSettings[mKey] !== enabled) {
                    record.globalSettings[mKey] = enabled;
                    changedKeys.push(mKey);
                }
            }
        }

        if (changedKeys.length > 0) {
            (record as any).markModified?.('globalSettings');
            record.updatedBy = updatedBy ? new Types.ObjectId(updatedBy) : null;
            record.auditHistory.push({
                actorId: updatedBy ? new Types.ObjectId(updatedBy) : new Types.ObjectId(),
                action: 'GLOBAL_UPDATE',
                affectedModuleKeys: changedKeys,
                details: `Updated global visibility for ${changedKeys.join(', ')}`,
                timestamp: new Date(),
            });

            await record.save();

            // Invalidate member access caches and notify all members of updated company defaults
            await this.invalidateMemberAccessCache(companyId);
            await this.revokeLostModules(companyId, record, changedKeys.filter((k) => record.globalSettings[k] === false));
        }

        return this.getGlobalModuleAccess(companyId);
    }

    /**
     * Get paginated employees with their effective access and override details
     */
    static async getEmployeesModuleAccess(query: GetEmployeesModuleAccessQuery) {
        const {
            companyId,
            page = 1,
            limit = 20,
            search,
            memberType = 'EMPLOYEE',
            overrideFilter = 'ALL',
            moduleKeyFilter,
            moduleStatusFilter,
        } = query;

        const skip = (page - 1) * limit;
        const cObjectId = new Types.ObjectId(companyId);

        // Fetch company module access and company feature flags
        // Load the record, feature flags and plan entitlements together (each is a remote round trip).
        const [moduleAccessDoc, companyFeatures, planEntitlements] = await Promise.all([
            this.getOrCreateCompanyModuleAccess(companyId),
            FeatureAccessService.getCompanyFeatureFlags(companyId),
            this.resolvePlanEntitlements(companyId, false),
        ]);
        const groups = await this.groupAccess(companyId, moduleAccessDoc);

        // Build match filter for CompanyMember
        const memberMatch: any = {
            companyId: cObjectId,
            status: 'ACTIVE',
        };

        if (query.employeeIds && query.employeeIds.length > 0) {
            const rawObjIds = query.employeeIds.map((id) => new Types.ObjectId(id));
            memberMatch.$or = [{ userId: { $in: rawObjIds } }, { _id: { $in: rawObjIds } }];
        }

        if (memberType && memberType !== 'ALL') {
            memberMatch.memberType = memberType;
        }

        const aggregationPipeline: any[] = [
            { $match: memberMatch },
            {
                $lookup: {
                    from: 'users',
                    localField: 'userId',
                    foreignField: '_id',
                    as: 'user',
                },
            },
            { $unwind: '$user' },
            {
                $lookup: {
                    from: 'designations',
                    localField: 'designationId',
                    foreignField: '_id',
                    as: 'designation',
                },
            },
            { $unwind: { path: '$designation', preserveNullAndEmptyArrays: true } },
            {
                $lookup: {
                    from: 'companyroles',
                    localField: 'roleId',
                    foreignField: '_id',
                    as: 'role',
                },
            },
            { $unwind: { path: '$role', preserveNullAndEmptyArrays: true } },
        ];

        if (search) {
            const searchRegex = buildSearchRegex(search);
            aggregationPipeline.push({
                $match: {
                    $or: [
                        { 'user.name': searchRegex },
                        { 'user.email': searchRegex },
                        { 'designation.name': searchRegex },
                    ],
                },
            });
        }

        // Execute count pipeline
        const countResult = await CompanyMember.aggregate([
            ...aggregationPipeline,
            { $count: 'total' },
        ]);
        const total = countResult[0]?.total || 0;

        // Sorting and pagination
        aggregationPipeline.push(
            { $sort: { 'user.name': 1 } },
            { $skip: skip },
            { $limit: limit }
        );

        const memberRecords = await CompanyMember.aggregate(aggregationPipeline);

        // Build employee results with resolved effective module access
        const employees: EffectiveEmployeeModuleAccess[] = memberRecords.map((m) => {
            const userIdStr = String(m.user._id);

            // Find overrides for this employee
            const empOverrideDoc = moduleAccessDoc.employeeOverrides.find(
                (o) => String(o.employeeId) === userIdStr
            );

            const rawOverrides: Record<string, OverrideState> = {};
            if (empOverrideDoc) {
                const map = empOverrideDoc.overrides as any;
                if (map instanceof Map) {
                    map.forEach((val, k) => {
                        rawOverrides[k] = val as OverrideState;
                    });
                } else if (typeof map === 'object' && map) {
                    Object.assign(rawOverrides, map);
                }
            }

            const overrides: Record<ModuleKey, OverrideState> = {} as any;
            const effectiveAccess: Record<ModuleKey, boolean> = {} as any;
            const featureRestrictions: any = {};
            let customOverrideCount = 0;

            SUPPORTED_MODULES.forEach((mod) => {
                const overrideState = resolveOverrideState(rawOverrides[mod.key]);
                overrides[mod.key] = overrideState;
                if (overrideState !== 'INHERIT') customOverrideCount++;

                const isPlanPermitted = planEntitlements[mod.key] ?? true;
                const isCompanyPermitted = mod.featureFlag
                    ? (companyFeatures[mod.featureFlag] ?? true)
                    : true;
                featureRestrictions[mod.key] = {
                    disabledByPlan: !isPlanPermitted,
                    disabledByCompany: !isCompanyPermitted,
                };

                // Precedence Rule Execution:
                // 1. Subscription Plan restriction (hard deny)
                // 2. Company feature flag restriction (hard deny)
                // 3. Individual override DENY -> false
                // 4. Individual override ALLOW / ENABLED -> true
                // 5. INHERIT / No override -> company default
                if (!isPlanPermitted) {
                    effectiveAccess[mod.key] = false;
                } else if (!isCompanyPermitted) {
                    effectiveAccess[mod.key] = false;
                } else if (overrideState === 'DENY' || overrideState === 'DISABLED') {
                    effectiveAccess[mod.key] = false;
                } else if (overrideState === 'ALLOW' || overrideState === 'ENABLED') {
                    effectiveAccess[mod.key] = true;
                } else {
                    effectiveAccess[mod.key] = groups.allows(userIdStr, mod.key) ?? inheritedAccess(mod.key, moduleAccessDoc.globalSettings);
                }
            });

            return {
                employeeId: userIdStr,
                employeeName: m.user.name,
                employeeEmail: m.user.email,
                avatar: m.user.avatar || null,
                memberType: m.memberType,
                designationName: m.designation?.name || 'Employee',
                roleName: m.role?.name || 'Member',
                overrideCount: customOverrideCount,
                overrides,
                effectiveAccess,
                globalSettings: moduleAccessDoc.globalSettings,
                featureRestrictions,
            };
        });

        // Filter by override state in-memory if requested
        let filteredEmployees = employees;
        if (overrideFilter === 'WITH_OVERRIDES') {
            filteredEmployees = filteredEmployees.filter((e) => e.overrideCount > 0);
        } else if (overrideFilter === 'INHERITING') {
            filteredEmployees = filteredEmployees.filter((e) => e.overrideCount === 0);
        }

        if (moduleKeyFilter && moduleStatusFilter) {
            const expectEnabled = moduleStatusFilter === 'ENABLED';
            filteredEmployees = filteredEmployees.filter(
                (e) => e.effectiveAccess[moduleKeyFilter] === expectEnabled
            );
        }

        return {
            employees: filteredEmployees,
            total,
            page,
            limit,
            totalPages: Math.ceil(total / limit) || 1,
        };
    }

    /**
     * Get single employee module access details
     */
    static async getSingleEmployeeModuleAccess(companyId: string, employeeId: string) {
        const empObjectId = new Types.ObjectId(employeeId);
        let member = await CompanyMember.findOne({
            companyId: new Types.ObjectId(companyId),
            userId: empObjectId,
        }).populate('userId roleId designationId');

        if (!member) {
            member = await CompanyMember.findOne({
                companyId: new Types.ObjectId(companyId),
                _id: empObjectId,
            }).populate('userId roleId designationId');
        }

        if (!member) {
            throw AppError.notFound('Employee does not belong to this company');
        }

        const user = member.userId as any;
        const canonicalUserId = String(user?._id || member.userId);
        const [moduleAccessDoc, companyFeatures, planEntitlements] = await Promise.all([
            this.getOrCreateCompanyModuleAccess(companyId),
            FeatureAccessService.getCompanyFeatureFlags(companyId),
            this.resolvePlanEntitlements(companyId, true),
        ]);
        const groups = await this.groupAccess(companyId, moduleAccessDoc, canonicalUserId);

        const empOverrideDoc = moduleAccessDoc.employeeOverrides.find(
            (o) => String(o.employeeId) === canonicalUserId
        );

        const rawOverrides: Record<string, OverrideState> = {};
        if (empOverrideDoc) {
            const map = empOverrideDoc.overrides as any;
            if (map instanceof Map) {
                map.forEach((val, k) => {
                    rawOverrides[k] = val as OverrideState;
                });
            } else if (typeof map === 'object' && map) {
                Object.assign(rawOverrides, map);
            }
        }

        const overrides: Record<ModuleKey, OverrideState> = {} as any;
        const effectiveAccess: Record<ModuleKey, boolean> = {} as any;
        const featureRestrictions: any = {};
        let customOverrideCount = 0;

        for (const mod of SUPPORTED_MODULES) {
            const overrideState = resolveOverrideState(rawOverrides[mod.key]);
            overrides[mod.key] = overrideState;
            if (overrideState !== 'INHERIT') customOverrideCount++;

            const isPlanPermitted = planEntitlements[mod.key] ?? true;

            const isCompanyPermitted = mod.featureFlag
                ? (companyFeatures[mod.featureFlag] ?? true)
                : true;

            featureRestrictions[mod.key] = {
                disabledByPlan: !isPlanPermitted,
                disabledByCompany: !isCompanyPermitted,
            };

            if (!isPlanPermitted) {
                effectiveAccess[mod.key] = false;
            } else if (!isCompanyPermitted) {
                effectiveAccess[mod.key] = false;
            } else if (overrideState === 'DENY' || overrideState === 'DISABLED') {
                effectiveAccess[mod.key] = false;
            } else if (overrideState === 'ALLOW' || overrideState === 'ENABLED') {
                effectiveAccess[mod.key] = true;
            } else {
                effectiveAccess[mod.key] = groups.allows(canonicalUserId, mod.key) ?? inheritedAccess(mod.key, moduleAccessDoc.globalSettings);
            }
        }

        return {
            employeeId: canonicalUserId,
            memberId: String(member._id),
            employeeName: user?.name || 'Member',
            employeeEmail: user?.email || '',
            avatar: user?.avatar || null,
            memberType: member.memberType,
            designationName: (member.designationId as any)?.name || 'Employee',
            roleName: (member.roleId as any)?.name || 'Member',
            overrideCount: customOverrideCount,
            overrides,
            effectiveAccess,
            globalSettings: moduleAccessDoc.globalSettings,
            featureRestrictions,
            supportedModules: SUPPORTED_MODULES,
        };
    }

    /**
     * Retrieve access settings for multiple selected members with mixed-state analysis
     */
    static async getSelectedMembersModuleAccess(
        companyId: string,
        rawEmployeeIds: string[]
    ): Promise<SelectedMembersAccessResponse> {
        const cObjectId = new Types.ObjectId(companyId);
        const ids = Array.from(new Set(rawEmployeeIds.map((id) => String(id).trim())));

        if (ids.length === 0) {
            throw AppError.badRequest('At least one employee ID must be provided');
        }

        const idObjectIds = ids.map((id) => new Types.ObjectId(id));

        // 1. Verify tenant membership of ALL supplied IDs
        const memberDocs: any[] = [];
        const byUserId = await CompanyMember.find({
            companyId: cObjectId,
            userId: { $in: idObjectIds },
        }).populate('userId roleId designationId');

        if (Array.isArray(byUserId)) {
            memberDocs.push(...byUserId);
        }

        const matchedIds = new Set<string>();
        memberDocs.forEach((m) => {
            matchedIds.add(String(m._id));
            const u = (m.userId as any)?._id || m.userId;
            matchedIds.add(String(u));
        });

        const remainingIds = idObjectIds.filter((id) => !matchedIds.has(String(id)));
        if (remainingIds.length > 0) {
            const byId = await CompanyMember.find({
                companyId: cObjectId,
                _id: { $in: remainingIds },
            }).populate('userId roleId designationId');
            if (Array.isArray(byId)) {
                memberDocs.push(...byId);
                byId.forEach((m) => {
                    matchedIds.add(String(m._id));
                    const u = (m.userId as any)?._id || m.userId;
                    matchedIds.add(String(u));
                });
            }
        }

        const unauthorizedIds = ids.filter((id) => !matchedIds.has(id));
        if (unauthorizedIds.length > 0) {
            throw AppError.forbidden(
                `One or more employees do not belong to your company: ${unauthorizedIds.join(', ')}`
            );
        }

        // 2. Fetch company module access, features & entitlements
        // Load the record, feature flags and plan entitlements together (each is a remote round trip).
        const [moduleAccessDoc, companyFeatures, planEntitlements] = await Promise.all([
            this.getOrCreateCompanyModuleAccess(companyId),
            FeatureAccessService.getCompanyFeatureFlags(companyId),
            this.resolvePlanEntitlements(companyId, false),
        ]);
        const groups = await this.groupAccess(companyId, moduleAccessDoc);

        // 3. Compute effective access for each selected member
        const members: EffectiveEmployeeModuleAccess[] = memberDocs.map((member) => {
            const user = member.userId as any;
            const userIdStr = String(user?._id || member.userId);

            const empOverrideDoc = moduleAccessDoc.employeeOverrides.find(
                (o) => String(o.employeeId) === userIdStr
            );

            const rawOverrides: Record<string, OverrideState> = {};
            if (empOverrideDoc) {
                const map = empOverrideDoc.overrides as any;
                if (map instanceof Map) {
                    map.forEach((val, k) => {
                        rawOverrides[k] = val as OverrideState;
                    });
                } else if (typeof map === 'object' && map) {
                    Object.assign(rawOverrides, map);
                }
            }

            const overrides: Record<ModuleKey, OverrideState> = {} as any;
            const effectiveAccess: Record<ModuleKey, boolean> = {} as any;
            const featureRestrictions: any = {};
            let customOverrideCount = 0;

            SUPPORTED_MODULES.forEach((mod) => {
                const overrideState = resolveOverrideState(rawOverrides[mod.key]);
                overrides[mod.key] = overrideState;
                if (overrideState !== 'INHERIT') customOverrideCount++;

                const isPlanPermitted = planEntitlements[mod.key] ?? true;
                const isCompanyPermitted = mod.featureFlag
                    ? (companyFeatures[mod.featureFlag] ?? true)
                    : true;
                featureRestrictions[mod.key] = {
                    disabledByPlan: !isPlanPermitted,
                    disabledByCompany: !isCompanyPermitted,
                };

                if (!isPlanPermitted) {
                    effectiveAccess[mod.key] = false;
                } else if (!isCompanyPermitted) {
                    effectiveAccess[mod.key] = false;
                } else if (overrideState === 'DENY' || overrideState === 'DISABLED') {
                    effectiveAccess[mod.key] = false;
                } else if (overrideState === 'ALLOW' || overrideState === 'ENABLED') {
                    effectiveAccess[mod.key] = true;
                } else {
                    effectiveAccess[mod.key] = groups.allows(userIdStr, mod.key) ?? inheritedAccess(mod.key, moduleAccessDoc.globalSettings);
                }
            });

            return {
                employeeId: userIdStr,
                employeeName: user?.name || 'Member',
                employeeEmail: user?.email || '',
                avatar: user?.avatar || null,
                memberType: member.memberType,
                designationName: (member.designationId as any)?.name || 'Employee',
                roleName: (member.roleId as any)?.name || 'Member',
                overrideCount: customOverrideCount,
                overrides,
                effectiveAccess,
                globalSettings: moduleAccessDoc.globalSettings,
                featureRestrictions,
            };
        });

        // 4. Compute Aggregate State for each module across all selected members
        const aggregate: Record<ModuleKey, AggregateModuleState> = {} as any;
        let allEnabledModulesCount = 0;
        let allDisabledModulesCount = 0;
        let mixedModulesCount = 0;

        SUPPORTED_MODULES.forEach((mod) => {
            const isPlanPermitted = planEntitlements[mod.key] ?? true;
            const isCompanyPermitted = mod.featureFlag
                ? (companyFeatures[mod.featureFlag] ?? true)
                : true;

            let enabledCount = 0;
            let disabledCount = 0;

            members.forEach((m) => {
                if (m.effectiveAccess[mod.key]) {
                    enabledCount++;
                } else {
                    disabledCount++;
                }
            });

            let state: AggregateState;
            if (enabledCount === members.length && members.length > 0) {
                state = 'ALL_ENABLED';
                allEnabledModulesCount++;
            } else if (disabledCount === members.length && members.length > 0) {
                state = 'ALL_DISABLED';
                allDisabledModulesCount++;
            } else {
                state = 'MIXED';
                mixedModulesCount++;
            }

            const isCompanyRestricted = !isPlanPermitted || !isCompanyPermitted;
            let restrictionReason: string | null = null;
            if (!isPlanPermitted) {
                restrictionReason = 'Disabled by subscription plan';
            } else if (!isCompanyPermitted) {
                restrictionReason = 'Disabled by company feature setting';
            }

            aggregate[mod.key] = {
                moduleKey: mod.key,
                name: mod.name,
                state,
                enabledCount,
                disabledCount,
                totalCount: members.length,
                isCompanyRestricted,
                restrictionReason,
            };
        });

        return {
            members,
            aggregate,
            summary: {
                totalSelected: members.length,
                totalModules: SUPPORTED_MODULES.length,
                allEnabledModulesCount,
                allDisabledModulesCount,
                mixedModulesCount,
            },
        };
    }

    /**
     * Update individual employee module overrides
     */
    static async updateEmployeeModuleAccess(
        companyId: string,
        employeeId: string,
        dto: UpdateEmployeeOverrideDto,
        updatedBy?: string
    ) {
        return retryOnVersionConflict(() => this.updateEmployeeModuleAccessOnce(companyId, employeeId, dto, updatedBy));
    }

    private static async updateEmployeeModuleAccessOnce(
        companyId: string,
        employeeId: string,
        dto: UpdateEmployeeOverrideDto,
        updatedBy?: string
    ) {
        // 1. Verify tenant membership (supports either userId or CompanyMember _id)
        const empObjectId = new Types.ObjectId(employeeId);
        let member = await CompanyMember.findOne({
            companyId: new Types.ObjectId(companyId),
            userId: empObjectId,
        });

        if (!member) {
            member = await CompanyMember.findOne({
                companyId: new Types.ObjectId(companyId),
                _id: empObjectId,
            });
        }

        if (!member) {
            throw AppError.notFound('Employee does not belong to this organization');
        }

        const canonicalUserId = String((member.userId as any)?._id || member.userId);
        const record = await this.getOrCreateCompanyModuleAccess(companyId);
        const userObjectId = new Types.ObjectId(canonicalUserId);

        let overrideEntry = record.employeeOverrides.find(
            (o) => String(o.employeeId) === canonicalUserId
        );

        if (!overrideEntry) {
            overrideEntry = {
                employeeId: userObjectId,
                overrides: new Map(),
                updatedAt: new Date(),
                updatedBy: updatedBy ? new Types.ObjectId(updatedBy) : null,
            };
            record.employeeOverrides.push(overrideEntry);
            // push() stores a copy (a subdocument): edit that copy, or a first override is lost.
            overrideEntry = record.employeeOverrides[record.employeeOverrides.length - 1];
        }

        const overridesMap = overrideEntry.overrides instanceof Map
            ? overrideEntry.overrides
            : new Map(Object.entries(overrideEntry.overrides || {}));

        const changedKeys: ModuleKey[] = [];
        const sourceMap = dto.overrides || dto.modules || {};

        for (const [key, state] of Object.entries(sourceMap)) {
            const mKey = normalizeModuleKey(key);
            if (mKey) {
                const resolvedState: OverrideState = resolveOverrideState(state);

                if (resolvedState === 'INHERIT') {
                    overridesMap.delete(mKey);
                } else {
                    overridesMap.set(mKey, resolvedState);
                }
                changedKeys.push(mKey);
            }
        }

        overrideEntry.overrides = overridesMap;
        overrideEntry.updatedAt = new Date();
        overrideEntry.updatedBy = updatedBy ? new Types.ObjectId(updatedBy) : null;

        // Clean up empty override entries
        if (overridesMap.size === 0) {
            record.employeeOverrides = record.employeeOverrides.filter(
                (o) => String(o.employeeId) !== canonicalUserId
            );
        }

        (record as any).markModified?.('employeeOverrides');
        record.updatedBy = updatedBy ? new Types.ObjectId(updatedBy) : null;
        record.auditHistory.push({
            actorId: updatedBy ? new Types.ObjectId(updatedBy) : new Types.ObjectId(),
            action: 'EMPLOYEE_OVERRIDE_UPDATE',
            affectedModuleKeys: changedKeys,
            affectedEmployeeIds: [userObjectId],
            details: `Updated overrides for employee ${canonicalUserId}: ${changedKeys.join(', ')}`,
            timestamp: new Date(),
        });

        await record.save();

        // Invalidate cache and emit real-time sync event
        await this.invalidateMemberAccessCache(companyId, [canonicalUserId]);
        await this.revokeLostModules(companyId, record, changedKeys, [canonicalUserId]);

        return this.getSingleEmployeeModuleAccess(companyId, canonicalUserId);
    }

    /**
     * Reset a single module override for an employee back to INHERIT
     */
    static async resetEmployeeOverride(
        companyId: string,
        employeeId: string,
        moduleKey: string,
        updatedBy?: string
    ) {
        const canonicalKey = normalizeModuleKey(moduleKey);
        if (!canonicalKey) {
            throw AppError.badRequest(`Invalid module key: ${moduleKey}`);
        }

        return this.updateEmployeeModuleAccess(
            companyId,
            employeeId,
            { overrides: { [canonicalKey]: 'INHERIT' } },
            updatedBy
        );
    }

    /**
     * Reset all module overrides for an individual employee back to organization defaults (INHERIT)
     */
    static async resetAllEmployeeOverrides(
        companyId: string,
        employeeId: string,
        updatedBy?: string
    ) {
        const empObjectId = new Types.ObjectId(employeeId);
        let member = await CompanyMember.findOne({
            companyId: new Types.ObjectId(companyId),
            userId: empObjectId,
        });

        if (!member) {
            member = await CompanyMember.findOne({
                companyId: new Types.ObjectId(companyId),
                _id: empObjectId,
            });
        }

        if (!member) {
            throw AppError.notFound('Employee does not belong to this organization');
        }

        const canonicalUserId = String((member.userId as any)?._id || member.userId);
        const record = await this.getOrCreateCompanyModuleAccess(companyId);
        const userObjectId = new Types.ObjectId(canonicalUserId);

        const beforeCount = record.employeeOverrides.length;
        const removed: any = record.employeeOverrides.find((o) => String(o.employeeId) === canonicalUserId)?.overrides;
        const removedKeys = (removed instanceof Map ? Array.from(removed.keys()) : Object.keys(removed || {})) as ModuleKey[];
        record.employeeOverrides = record.employeeOverrides.filter(
            (o) => String(o.employeeId) !== canonicalUserId
        );

        if (record.employeeOverrides.length !== beforeCount) {
            record.markModified('employeeOverrides');
            record.updatedBy = updatedBy ? new Types.ObjectId(updatedBy) : null;
            record.auditHistory.push({
                actorId: updatedBy ? new Types.ObjectId(updatedBy) : new Types.ObjectId(),
                action: 'OVERRIDE_RESET',
                affectedModuleKeys: VALID_MODULE_KEYS,
                affectedEmployeeIds: [userObjectId],
                details: `Reset all module overrides to inherit for employee ${canonicalUserId}`,
                timestamp: new Date(),
            });

            await record.save();
            await this.invalidateMemberAccessCache(companyId, [canonicalUserId]);
            await this.revokeLostModules(companyId, record, removedKeys, [canonicalUserId]);
        }

        return this.getSingleEmployeeModuleAccess(companyId, canonicalUserId);
    }

    /**
     * Bulk update module overrides for multiple employees atomically
     */
    static async bulkUpdateEmployeeModuleAccess(
        companyId: string,
        dto: BulkUpdateEmployeeOverridesDto,
        updatedBy?: string
    ): Promise<BulkUpdateResult> {
        return retryOnVersionConflict(() => this.bulkUpdateEmployeeModuleAccessOnce(companyId, dto, updatedBy));
    }

    private static async bulkUpdateEmployeeModuleAccessOnce(
        companyId: string,
        dto: BulkUpdateEmployeeOverridesDto,
        updatedBy?: string
    ): Promise<BulkUpdateResult> {
        const rawIds = (dto.employeeIds || dto.memberIds || []).map((id) => String(id).trim());
        if (rawIds.length === 0) {
            throw AppError.badRequest('At least one employee or member ID must be provided');
        }

        const cObjectId = new Types.ObjectId(companyId);

        // 1. Verify tenant membership of ALL supplied IDs
        const rawObjectIds = rawIds.map((id) => new Types.ObjectId(id));
        const validMembers: any[] = [];
        const byUserId = await CompanyMember.find({
            companyId: cObjectId,
            userId: { $in: rawObjectIds },
        }).select('_id userId');

        if (Array.isArray(byUserId)) {
            validMembers.push(...byUserId);
        }

        const matchedMemberSet = new Set<string>();
        validMembers.forEach((m) => {
            matchedMemberSet.add(String(m._id));
            const u = (m.userId as any)?._id || m.userId;
            matchedMemberSet.add(String(u));
        });

        const remainingIds = rawObjectIds.filter((id) => !matchedMemberSet.has(String(id)));
        if (remainingIds.length > 0) {
            const byId = await CompanyMember.find({
                companyId: cObjectId,
                _id: { $in: remainingIds },
            }).select('_id userId');
            if (Array.isArray(byId)) {
                validMembers.push(...byId);
                byId.forEach((m) => {
                    matchedMemberSet.add(String(m._id));
                    const u = (m.userId as any)?._id || m.userId;
                    matchedMemberSet.add(String(u));
                });
            }
        }

        const unauthorizedIds = rawIds.filter((id) => !matchedMemberSet.has(id));
        if (unauthorizedIds.length > 0) {
            throw AppError.forbidden(
                `One or more employees do not belong to your company: ${unauthorizedIds.join(', ')}`
            );
        }

        // Map every selected target to their canonical User ID string
        const targetUserIds = Array.from(
            new Set(validMembers.map((m) => String((m.userId as any)?._id || m.userId)))
        );

        const record = await this.getOrCreateCompanyModuleAccess(companyId);
        const affectedModuleKeys: Set<ModuleKey> = new Set();

        // Determine what overrides to apply
        const overridesToApply: Record<ModuleKey, OverrideState> = {} as any;
        const { action, moduleKey, overrides, modules } = dto;

        if ((action === 'ENABLE' || action === 'ALLOW') && moduleKey) {
            const canonicalKey = normalizeModuleKey(moduleKey);
            if (canonicalKey) {
                overridesToApply[canonicalKey] = 'ALLOW';
                affectedModuleKeys.add(canonicalKey);
            }
        } else if ((action === 'DISABLE' || action === 'DENY') && moduleKey) {
            const canonicalKey = normalizeModuleKey(moduleKey);
            if (canonicalKey) {
                overridesToApply[canonicalKey] = 'DENY';
                affectedModuleKeys.add(canonicalKey);
            }
        } else if (action === 'RESET' && moduleKey) {
            const canonicalKey = normalizeModuleKey(moduleKey);
            if (canonicalKey) {
                overridesToApply[canonicalKey] = 'INHERIT';
                affectedModuleKeys.add(canonicalKey);
            }
        } else {
            const sourceMap = overrides || modules || {};
            for (const [k, v] of Object.entries(sourceMap)) {
                const canonicalKey = normalizeModuleKey(k);
                if (canonicalKey) {
                    const state: OverrideState = resolveOverrideState(v);
                    overridesToApply[canonicalKey] = state;
                    affectedModuleKeys.add(canonicalKey);
                }
            }
        }

        const empObjectIds = targetUserIds.map((id) => new Types.ObjectId(id));

        // Apply overrides to each target employee (preserving unspecified keys)
        for (const empId of targetUserIds) {
            let overrideEntry = record.employeeOverrides.find(
                (o) => String(o.employeeId) === String(empId)
            );

            if (!overrideEntry) {
                overrideEntry = {
                    employeeId: new Types.ObjectId(empId),
                    overrides: new Map(),
                    updatedAt: new Date(),
                    updatedBy: updatedBy ? new Types.ObjectId(updatedBy) : null,
                };
                record.employeeOverrides.push(overrideEntry);
                // As above: edit the stored copy, or a first bulk override is lost.
                overrideEntry = record.employeeOverrides[record.employeeOverrides.length - 1];
            }

            const overridesMap = overrideEntry.overrides instanceof Map
                ? overrideEntry.overrides
                : new Map(Object.entries(overrideEntry.overrides || {}));

            for (const [k, state] of Object.entries(overridesToApply)) {
                const mKey = k as ModuleKey;
                if (state === 'INHERIT') {
                    overridesMap.delete(mKey);
                } else {
                    overridesMap.set(mKey, state);
                }
            }

            overrideEntry.overrides = overridesMap;
            overrideEntry.updatedAt = new Date();
            overrideEntry.updatedBy = updatedBy ? new Types.ObjectId(updatedBy) : null;
        }

        // Clean up empty override entries
        record.employeeOverrides = record.employeeOverrides.filter((o) => {
            const map = o.overrides instanceof Map ? o.overrides : new Map(Object.entries(o.overrides || {}));
            return map.size > 0;
        });

        (record as any).markModified?.('employeeOverrides');
        record.updatedBy = updatedBy ? new Types.ObjectId(updatedBy) : null;
        record.auditHistory.push({
            actorId: updatedBy ? new Types.ObjectId(updatedBy) : new Types.ObjectId(),
            action: 'BULK_OVERRIDE_UPDATE',
            affectedModuleKeys: Array.from(affectedModuleKeys),
            affectedEmployeeIds: empObjectIds,
            details: `Bulk override update for ${targetUserIds.length} employees`,
            timestamp: new Date(),
        });

        await record.save();

        // Invalidate caches and broadcast real-time sync
        await this.invalidateMemberAccessCache(companyId, targetUserIds);
        await this.revokeLostModules(companyId, record, Array.from(affectedModuleKeys), targetUserIds);

        // Fetch updated selected members access with aggregate stats
        const selectedResults = await this.getSelectedMembersModuleAccess(companyId, targetUserIds);

        return {
            success: true,
            affectedEmployeesCount: targetUserIds.length,
            affectedModuleKeys: Array.from(affectedModuleKeys),
            message: `Successfully updated module access for ${targetUserIds.length} employee(s)`,
            aggregate: selectedResults.aggregate,
            updatedEmployees: selectedResults.members,
        };
    }

    /**
     * Get effective module access for the currently logged-in member
     * Evaluates all 5 precedence tiers in order with Redis caching and real-time synchronization.
     */
    static async getEffectiveMemberModuleAccess(
        companyId: string,
        userId: string
    ): Promise<MemberEffectiveModuleAccessResponse> {
        // Read once per request while rule access-engine is on (access-context.ts); as before otherwise.
        return memoizeInRequest(`module-access-effective:${companyId}:${userId}`, () =>
            this.computeEffectiveMemberModuleAccess(companyId, userId));
    }

    private static async computeEffectiveMemberModuleAccess(
        companyId: string,
        userId: string
    ): Promise<MemberEffectiveModuleAccessResponse> {
        const cacheKey = `worksphere:cache:module_access:${companyId}:${userId}`;
        const redis = getRedisClient();
        if (redis) {
            try {
                const cached = await redis.get(cacheKey);
                if (cached) {
                    return JSON.parse(cached);
                }
            } catch {
                // Ignore cache read error
            }
        }

        const record = await this.getOrCreateCompanyModuleAccess(companyId);
        const companyFeatures = await FeatureAccessService.getCompanyFeatureFlags(companyId);

        // Resolve all plan entitlements in parallel (instead of sequential per-module).
        // Each module with an entitlement calls getEntitlementDetails once; running them
        // concurrently via Promise.all avoids ~21 sequential DB round-trips while keeping
        // the exact same method signature (so existing mocks and behavior are preserved).
        const entitlementModules = SUPPORTED_MODULES.filter((m) => Boolean(m.entitlement));
        const entitlementResults = await Promise.all(
            entitlementModules.map((m) =>
                // PR 11A: cached like hasFeature (evicted on every plan, status and toggle change) and
                // shared within a request with the engine's module layer (same memo key).
                memoizeInRequest(`module-entitlement:${companyId}:${m.entitlement!}`, () =>
                    EntitlementService.getEntitlementDetails(companyId, m.entitlement!, { cached: true })).then((details) => ({
                    key: m.entitlement!,
                    enabled: Boolean(details?.enabled),
                }))
            )
        );
        const entitlementMap: Record<string, boolean> = {};
        for (const r of entitlementResults) {
            entitlementMap[r.key] = r.enabled;
        }

        // Find employee override record (supports matching either user ID or member document ID)
        let empOverride = record.employeeOverrides.find(
            (o) => String(o.employeeId) === String(userId)
        );

        if (!empOverride && Types.ObjectId.isValid(userId)) {
            const memberQuery: any = CompanyMember.findOne({
                companyId: new Types.ObjectId(companyId),
                userId: new Types.ObjectId(userId),
            });
            const memberDoc = typeof memberQuery?.lean === 'function'
                ? await memberQuery.lean()
                : await memberQuery;
            if (memberDoc) {
                const memberIdStr = String(memberDoc._id);
                empOverride = record.employeeOverrides.find(
                    (o) => String(o.employeeId) === memberIdStr
                );
            }
        }

        const rawOverrides: Record<string, any> = {};
        if (empOverride) {
            const map = empOverride.overrides as any;
            if (map instanceof Map) {
                map.forEach((val, k) => {
                    rawOverrides[k] = val;
                });
            } else if (typeof map === 'object' && map) {
                Object.assign(rawOverrides, map);
            }
        }

        const groups = await this.groupAccess(companyId, record, String(userId));
        const effectiveModules: Record<ModuleKey, boolean> = {} as any;
        const denialReasons: Partial<Record<ModuleKey, string>> = {};
        const restrictions: Partial<Record<ModuleKey, { code: string; message: string }>> = {};

        for (const mod of SUPPORTED_MODULES) {
            // Tier 1: Plan / Subscription entitlement (resolved in batch above)
            let isPermittedByPlan = true;
            if (mod.entitlement) {
                try {
                    const entDetails = entitlementMap[mod.entitlement];
                    if (entDetails === false) {
                        isPermittedByPlan = false;
                    }
                } catch {
                    isPermittedByPlan = false;
                }
            }

            // Tier 2: Company-level Feature Toggle
            let isCompanyPermitted = true;
            if (mod.featureFlag) {
                isCompanyPermitted = companyFeatures[mod.featureFlag] ?? true;
            }

            // Tier 3: Employee Override (Safely resolved without falsy coercion)
            const employeeOverride = resolveOverrideState(rawOverrides[mod.key]);

            // Precedence Resolution:
            // 1. Plan Entitlement (hard deny if tenant subscription doesn't include the module)
            // 2. Company feature toggle (hard deny)
            // 3. Individual member override DENY -> revoke access
            // 4. Individual member override ALLOW -> grant access
            // 5. No individual override (INHERIT) -> company default
            if (!isPermittedByPlan) {
                effectiveModules[mod.key] = false;
                denialReasons[mod.key] = 'PLAN_NOT_INCLUDED';
                restrictions[mod.key] = {
                    code: 'PLAN_NOT_INCLUDED',
                    message: 'Feature is not included in your organization subscription plan',
                };
            } else if (!isCompanyPermitted) {
                effectiveModules[mod.key] = false;
                denialReasons[mod.key] = 'FEATURE_DISABLED_BY_COMPANY';
                restrictions[mod.key] = {
                    code: 'FEATURE_DISABLED_BY_COMPANY',
                    message: 'Feature has been disabled by your organization administrator',
                };
            } else if (employeeOverride === 'DENY' || employeeOverride === 'DISABLED') {
                effectiveModules[mod.key] = false;
                denialReasons[mod.key] = 'USER_OVERRIDE_DISABLED';
                restrictions[mod.key] = {
                    code: 'USER_OVERRIDE_DISABLED',
                    message: 'Access explicitly restricted by organization administrator',
                };
            } else if (employeeOverride === 'ALLOW' || employeeOverride === 'ENABLED') {
                effectiveModules[mod.key] = true;
            } else if (groups.allows(String(userId), mod.key) === false) {
                effectiveModules[mod.key] = false;
                denialReasons[mod.key] = 'USER_OVERRIDE_DISABLED';
                restrictions[mod.key] = {
                    code: 'USER_OVERRIDE_DISABLED',
                    message: 'Turned off for your department or team by your organization administrator',
                };
            } else if (groups.allows(String(userId), mod.key) || inheritedAccess(mod.key, record.globalSettings)) {
                effectiveModules[mod.key] = true;
            } else {
                effectiveModules[mod.key] = false;
                denialReasons[mod.key] = 'NO_EXPLICIT_GRANT';
                restrictions[mod.key] = {
                    code: 'NO_EXPLICIT_GRANT',
                    message: 'Access has not been granted by your organization administrator',
                };
            }
        }

        const result: MemberEffectiveModuleAccessResponse = {
            effectiveModules,
            modulesMetadata: SUPPORTED_MODULES,
            denialReasons,
            restrictions,
        };

        // With department or team switches the answer follows the person's teams, which change without
        // touching this cache: it is worked out per request, so a move applies at once.
        if (redis && !groups.active) {
            try {
                await redis.setex(cacheKey, 60, JSON.stringify(result));
            } catch {
                // Ignore cache write error
            }
        }

        return result;
    }

    /**
     * Check if a specific module is allowed for a user or globally for the company
     */
    static async isModuleAllowed(companyId: string, moduleKey: string, userId?: string): Promise<boolean> {
        try {
            if (userId) {
                const access = await this.getEffectiveMemberModuleAccess(companyId, userId);
                return Boolean(access.effectiveModules[moduleKey as ModuleKey]);
            }

            const mod = SUPPORTED_MODULES.find((m) => m.key === moduleKey);
            if (mod?.featureFlag) {
                const companyFeatures = await FeatureAccessService.getCompanyFeatureFlags(companyId, {
                    failClosed: mod.featureFlag === 'enableManagerDashboard',
                });
                if (companyFeatures[mod.featureFlag] === false) {
                    return false;
                }
            }

            const globalAccess = await this.getGlobalModuleAccess(companyId);
            return Boolean((globalAccess as any)?.globalSettings?.[moduleKey]);
        } catch {
            return false;
        }
    }
}
