import { Server as HttpServer } from 'http';
import { Server, Socket } from 'socket.io';
import { clientIp } from '../utils/client-ip';
import { verifyAccessToken } from '../utils/tokens';
import { TokenRevocationService } from '../services/token-revocation.service';
import { SuperAdminStatusService } from '../services/super-admin-status.service';
import { corsOriginCallback } from '../utils/cors-origin.util';
import { extractTenantSlugFromRequest } from '../utils/tenant-url.util';
import { TenantResolverService } from '../services/tenant-resolver.service';
import { User } from '../modules/users/user.model';
import { Company } from '../modules/super-admin/companies/company.model';
import CompanyMember from '../modules/companyadmin/invitations/company-member.model';
import { CompanyActorService } from '../modules/access-control/actor.service';
import { env } from '../config/env';
import { platformRoleOf } from '../modules/super-admin/team/platform-access';
import { PlatformSettingsService } from '../modules/super-admin/platform-settings/platform-settings.service';
import { PresenceService } from './presence.service';
import { registerChatHandlers } from '../modules/chat/chat.socket';
import { registerCallHandlers } from '../modules/calls/call.socket';
import { registerLiveMonitoringHandlers } from '../modules/companyadmin/live-monitoring/live-monitoring.socket';
import { RealtimeEventService } from '../modules/companyadmin/live-monitoring/services/realtime-event.service';
import { LiveSignal } from '../modules/companyadmin/live-monitoring/services/live-signal.service';
import { EmployeePresenceService } from '../modules/companyadmin/live-monitoring/services/employee-presence.service';
import { MONITORING_SOCKET_EVENTS } from '../modules/companyadmin/live-monitoring/live-monitoring.types';
import { FeatureRevocationService } from '../modules/companyadmin/settings/feature-revocation.service';
import { CompanyThemeRealtimeService } from '../modules/companyadmin/settings/company-theme-realtime.service';

let ioInstance: Server | null = null;


export const getSocketServer = (): Server | null => {
    return ioInstance;
};

/**
 * Sockets are authenticated once, at connect. Every SOCKET_RECHECK_MINUTES
 * (default 5) all connected users are re-checked in two batched queries, and
 * sockets of users or companies that were suspended, deactivated or deleted in
 * the meantime are disconnected — whichever code path made the change.
 */
const socketRecheckMs = () => Math.max(1, Number(process.env.SOCKET_RECHECK_MINUTES) || 5) * 60_000;

/**
 * Applies the role the user holds in the socket's company now (rule: company-role).
 * When it changed, the monitoring rooms are left; the client may ask to join again.
 * Returns false when the user no longer has access to the company.
 */
async function refreshSocketRole(socket: Socket, user: any): Promise<boolean> {
    if (!user.companyId || user.role === 'SUPER_ADMIN') return true;
    let current;
    try {
        current = await CompanyActorService.roleForId(String(user.userId), String(user.companyId), user.role);
    } catch {
        return true; // a failed lookup must not disconnect everyone; the next re-check tries again
    }
    if (current.allowed && current.role !== user.role) {
        user.role = current.role;
        socket.data.monitoringAccess = undefined;
        for (const room of [...socket.rooms]) {
            if (room === `company:${user.companyId}:monitoring` || room.startsWith(`company:${user.companyId}:employee:`)) {
                socket.leave(room);
            }
        }
    }
    return current.allowed;
}

export async function recheckConnectedSockets(io: Server): Promise<number> {
    const sockets = Array.from(io.of('/').sockets.values());
    if (sockets.length === 0) return 0;

    const userIds = new Set<string>();
    const companyIds = new Set<string>();
    for (const s of sockets) {
        const u = s.data?.user;
        if (u?.userId) userIds.add(String(u.userId));
        if (u?.companyId) companyIds.add(String(u.companyId));
    }

    const [users, companies] = await Promise.all([
        User.find({ _id: { $in: [...userIds] } }, 'isActive isDeleted status accountStatus', { lean: true }),
        companyIds.size
            ? Company.find({ _id: { $in: [...companyIds] } }, 'status isActive', { lean: true })
            : Promise.resolve([] as any[]),
    ]);
    const userOk = new Map<string, boolean>();
    for (const u of users as any[]) {
        userOk.set(
            String(u._id),
            !!u.isActive && !u.isDeleted && !['SUSPENDED', 'DEACTIVATED', 'INACTIVE'].includes(u.status) && u.accountStatus !== 'SUSPENDED'
        );
    }
    const companyOk = new Map<string, boolean>();
    for (const c of companies as any[]) {
        companyOk.set(String(c._id), !!c.isActive && c.status !== 'SUSPENDED' && c.status !== 'DELETED');
    }

    let dropped = 0;
    for (const s of sockets) {
        const u = s.data?.user;
        if (!u?.userId) continue;
        const allowed =
            userOk.get(String(u.userId)) === true &&
            (!u.companyId || u.role === 'SUPER_ADMIN' || companyOk.get(String(u.companyId)) === true);
        if (!allowed || !(await refreshSocketRole(s, u))) {
            s.emit('session:revoked', { reason: 'ACCOUNT_INACTIVE' });
            s.disconnect(true);
            dropped++;
        }
    }
    return dropped;
}

export const initSocketServer = (httpServer: HttpServer): Server => {
    const io = new Server(httpServer, {
        cors: {
            // Same origin policy as the REST API (utils/cors-origin.util.ts).
            origin: corsOriginCallback,
            credentials: true,
            methods: ['GET', 'POST'],
        },
        transports: ['websocket', 'polling'],
        pingTimeout: 20000,
        pingInterval: 25000,
    });

    // ─── Socket Authentication Middleware ───────────────────────────────────────
    io.use(async (socket: Socket, next) => {
        try {
            const ip = clientIp(socket.request);
            if (PlatformSettingsService.ipBlocked(ip)) return next(new Error('Authentication error: Access from your network is blocked.'));

            // Extract token from handshake auth or authorization header
            let token = socket.handshake.auth?.token;
            if (!token && socket.handshake.headers?.authorization) {
                token = socket.handshake.headers.authorization;
            }

            if (typeof token === 'string' && token.startsWith('Bearer ')) {
                token = token.slice(7).trim();
            }

            if (!token) {
                return next(new Error('Authentication error: Missing access token.'));
            }

            const decoded = verifyAccessToken(token);
            if (!decoded || !decoded.userId) {
                return next(new Error('Authentication error: Invalid or expired token.'));
            }
            if (TokenRevocationService.isRevoked(decoded.userId, (decoded as any).iat)) {
                return next(new Error('Authentication error: Session has ended.'));
            }

            // ── Tenant binding: a socket opened from {slug}.<platform> must belong to that company
            const hostSlug = extractTenantSlugFromRequest({ headers: socket.handshake.headers });
            if (hostSlug) {
                const tenant = await TenantResolverService.resolveBySlug(hostSlug);
                if (!tenant) return next(new Error('Authentication error: Unknown company workspace.'));
                if (tenant.status !== 'ACTIVE') return next(new Error('Authentication error: Organization account is suspended.'));
                const impersonating = !!(decoded.isImpersonating || decoded.impersonationSessionId);
                if (decoded.role === 'SUPER_ADMIN' && !impersonating) {
                    return next(new Error('Authentication error: Super Admin sessions are only valid on the main portal.'));
                }
                if (!decoded.companyId || String(decoded.companyId) !== tenant.companyId) {
                    return next(new Error('Authentication error: Session belongs to a different organization.'));
                }
            }

            // Super Admin: the account must still exist and be active.
            if (decoded.role === 'SUPER_ADMIN') {
                if (!PlatformSettingsService.superAdminIpAllowed(ip)) {
                    return next(new Error('Authentication error: Not an approved network.'));
                }
                const staff = await SuperAdminStatusService.getActive(decoded.userId);
                if (!staff) {
                    return next(new Error('Authentication error: User account is suspended or inactive.'));
                }
                if (staff.mustChangePassword || (env.SUPER_ADMIN_MFA_REQUIRED && !staff.mfaEnabled)) {
                    return next(new Error('Authentication error: Finish setting up your account first.'));
                }
                socket.data.platformRole = platformRoleOf(staff);
            }

            // Verify user in database if not SUPER_ADMIN
            if (decoded.role !== 'SUPER_ADMIN') {
                const user = await User.findById(decoded.userId).lean();
                if (!user || !user.isActive || user.isDeleted || user.status === 'SUSPENDED' || user.status === 'DEACTIVATED' || user.status === 'INACTIVE' || (user as any).accountStatus === 'SUSPENDED') {
                    return next(new Error('Authentication error: User account is suspended or inactive.'));
                }

                // Check the company the TOKEN is bound to (multi-company users).
                const tokenCompanyId = decoded.companyId || (user.companyId ? String(user.companyId) : undefined);
                if (tokenCompanyId) {
                    const company = await Company.findById(tokenCompanyId).lean();
                    if (!company || company.status === 'SUSPENDED' || company.status === 'DELETED' || !company.isActive) {
                        return next(new Error('Authentication error: Organization account is suspended.'));
                    }

                    if (decoded.role !== 'COMPANY_ADMIN' && decoded.role !== 'Admin') {
                        const member = await CompanyMember.findOne({ userId: user._id, companyId: tokenCompanyId }).lean();
                        if (member && member.status !== 'ACTIVE') {
                            return next(new Error('Authentication error: User account is suspended.'));
                        }
                        // Removed from this company (no membership row and it isn't their primary company).
                        if (!member && String(user.companyId || '') !== String(tokenCompanyId)) {
                            return next(new Error('Authentication error: No access to this organization.'));
                        }
                    }
                }
            }

            // The role held in this company, not the account-wide one (rule: company-role).
            const sessionRole = await CompanyActorService.roleForId(decoded.userId, decoded.companyId, decoded.role);
            if (!sessionRole.allowed) {
                return next(new Error('Authentication error: No access to this organization.'));
            }

            // Bind verified user securely to socket data (never trust client-supplied sender/user IDs)
            socket.data.user = sessionRole.role === decoded.role ? decoded : { ...decoded, role: sessionRole.role };
            return next();
        } catch (err: any) {
            return next(new Error(`Authentication error: ${err.message || 'Unauthorized'}`));
        }
    });

    if (process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
        setInterval(() => {
            recheckConnectedSockets(io)
                .then((n) => n && console.log(`[Socket] Disconnected ${n} socket(s) of suspended/removed accounts.`))
                .catch((err) => console.warn('[Socket] Periodic account re-check failed:', err?.message));
        }, socketRecheckMs()).unref?.();
    }

    // ─── Socket Connection & Lifecycle ──────────────────────────────────────────
    io.on('connection', (socket: Socket) => {
        const user = socket.data.user;
        if (!user || !user.userId) {
            socket.disconnect(true);
            return;
        }

        const userId = user.userId;
        const companyId = user.companyId;

        // Join personal notification room (delivers calls & unread count across all user's devices)
        socket.join(`user:${userId}`);

        // Join dedicated SuperAdmin rooms (never shared with company or employee rooms)
        if (user.role === 'SUPER_ADMIN') {
            socket.join('superadmin');
            socket.join('superadmins');

            socket.on('superadmin:notification:mark_read', async (data: { notificationId?: string }) => {
                if (data?.notificationId) {
                    try {
                        const { SuperAdminNotificationService } = await import(
                            '../modules/super-admin/notifications/super-admin-notification.service.js'
                        );
                        await SuperAdminNotificationService.markAsRead(data.notificationId, userId);
                    } catch (err: any) {
                        console.warn('[Socket] Failed marking superadmin notification as read:', err?.message);
                    }
                }
            });
        }

        // Join company room and tenant room (for company and tenant-wide presence)
        if (companyId) {
            socket.join(`company:${companyId}`);
        }
        if (user.tenantId) {
            socket.join(`tenant:${user.tenantId}`);
        }

        // Track multi-device presence
        const isFirstConnection = PresenceService.addConnection(userId, socket.id);
        EmployeePresenceService.recordHeartbeat(userId);
        if (isFirstConnection && companyId) {
            LiveSignal.invalidate(companyId);
            // Broadcast user online event to company colleagues
            socket.to(`company:${companyId}`).emit('user_online', { userId });
            // Broadcast real-time presence transition to live monitoring dashboards
            RealtimeEventService.broadcastMonitoringEvent(companyId, MONITORING_SOCKET_EVENTS.PRESENCE_UPDATED, {
                employeeId: userId,
                presenceStatus: 'ONLINE',
                lastSeenAt: new Date().toISOString(),
            });
        }

        // Maintenance mode pauses new messages here as it does in the REST API
        socket.use(([event, ...args], next) => {
            const { enabled, message } = PlatformSettingsService.maintenance();
            if (!enabled || event !== 'send_message' || user.role === 'SUPER_ADMIN') return next();
            const reply = args[args.length - 1];
            if (typeof reply === 'function') reply({ success: false, message });
        });

        // Register feature handlers. Platform staff other than owners only get their notifications.
        if (user.role !== 'SUPER_ADMIN' || socket.data.platformRole === 'OWNER') {
            registerChatHandlers(io, socket);
            registerCallHandlers(io, socket);
            registerLiveMonitoringHandlers(io, socket);
        }

        // Disconnect handler
        socket.on('disconnect', () => {
            const { isLast } = PresenceService.removeConnection(socket.id);
            if (isLast) EmployeePresenceService.recordDisconnect(userId);
            if (isLast && companyId) {
                LiveSignal.invalidate(companyId);
                // Broadcast user offline event only when last connection disconnects
                socket.to(`company:${companyId}`).emit('user_offline', { userId });
                // Broadcast real-time presence transition to live monitoring dashboards
                RealtimeEventService.broadcastMonitoringEvent(companyId, MONITORING_SOCKET_EVENTS.PRESENCE_UPDATED, {
                    employeeId: userId,
                    presenceStatus: 'OFFLINE',
                    lastSeenAt: new Date().toISOString(),
                });
            }
        });

    });

    FeatureRevocationService.initCrossWorkerSubscriber(io);
    CompanyThemeRealtimeService.initCrossWorkerSubscriber(io);

    // Initialize SuperAdmin Notification Redis Pub/Sub cross-worker subscriber
    import('../modules/super-admin/notifications/super-admin-notification-redis.service.js').then(
        ({ SuperAdminNotificationRedisService }) => {
            SuperAdminNotificationRedisService.initRedisSubscriber();
        }
    ).catch(() => {});

    ioInstance = io;
    return io;
};
export default initSocketServer;
