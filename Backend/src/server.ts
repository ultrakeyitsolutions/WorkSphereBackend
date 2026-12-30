// Sentry must load before every other module so it can instrument them (Express, Mongoose, http).
import './instrument';
import http from 'http';
import { app } from './app';
import { connectDatabase } from './config/database';
import { env } from './config/env';
import { initSocketServer } from './sockets/socket-server';
import { NotificationEventHandler } from './modules/notifications/notification.event-handler';
import { LiveMonitoringEventHandler } from './modules/companyadmin/live-monitoring/live-monitoring.event-handler';
import { MeetingSchedulerJob } from './modules/meetings/meeting-scheduler.job';
import { StickyNoteReminderJob } from './modules/sticky-notes/sticky-note-reminder.service';
import { EscalationSchedulerJob } from './modules/escalation/jobs/escalationScheduler';
import { SubscriptionLifecycleJob } from './modules/super-admin/subscriptions/subscription-lifecycle.job';
import { SubscriptionScheduledStopService } from './modules/super-admin/subscriptions/subscription-scheduled-stop.service';
import { RecurringTaskScheduler } from './modules/tasks/recurring-task.scheduler';
import { CompanyPurgeJob } from './modules/super-admin/companies/company-data.service';
import { verifyMailConnection } from './config/mail';
import { EntitlementService } from './services/entitlement.service';
import { StorageConfigurationService } from './modules/super-admin/storage/storage-config.service';
import { ModuleAccessService } from './modules/companyadmin/module-access/module-access.service';
import { InvitationEmailWorker } from './modules/companyadmin/invitations/invitation-worker';
import { AuthContextCache } from './services/auth-context-cache.service';
import { TokenRevocationService } from './services/token-revocation.service';
import { dropRetiredIndexes, scheduleBackgroundIndexSync } from './database/ensure-indexes';
import { startJobsWhenLeader } from './utils/job-leader';
import { DelegationScheduler } from './modules/organization/delegations/delegation.scheduler';
import { ApprovalScheduler } from './modules/organization/approvals/approval.scheduler';
import { ensureWhiteLabelingFeature } from './modules/super-admin/white-label/white-label.entitlement';
import { startOrganizationPlanAccess } from './modules/organization/organization-plan';
import { PlatformSettingsService } from './modules/super-admin/platform-settings/platform-settings.service';
import { JobMonitorService } from './modules/super-admin/jobs/job-monitor.service';
import { AnnouncementService } from './modules/super-admin/announcements/announcement.service';
import { WeeklyReportService } from './modules/super-admin/reports/weekly-report.service';
import { WebhookDeliveryService } from './modules/integrations/webhook-delivery.service';
import { CustomerEvents } from './modules/integrations/customer-events';
import { ensureChatFeatures } from './modules/chat/chat-features';
import { ensureIntegrationFeatures } from './modules/integrations/integration-features';
import { AuditRetentionJob } from './modules/super-admin/audit/audit-retention.job';
import { PaymentWebhookRetryJob } from './modules/payments/workers/payment-webhook-retry.job';
import { PaymentReconciliationWorker } from './modules/payments/workers/payment-reconciliation.worker';
import { installConsoleBridge } from './config/logger';
import { installObservabilityShutdown } from './utils/observability-shutdown';

const PORT = process.env.PORT || 5000;

// Better Stack: existing console.error/warn calls are also shipped (scrubbed) when configured.
installConsoleBridge();
// Flush Sentry / PostHog / logs on SIGTERM/SIGINT before exiting.
installObservabilityShutdown();

const startServer = async () => {
    try {
        
        // Time spent loading code before this line (imports, route files, models)
        const modulesLoadedAt = process.uptime();
        await connectDatabase();
        const databaseReadyAt = process.uptime();

        // Settings changed on screen replace the .env values before anything uses them
        await PlatformSettingsService.start();

        // White-Labeling plan feature: create it and set it per plan (semi-annual / yearly only) if missing
        try {
            const wl = await ensureWhiteLabelingFeature();
            if (wl.featureCreated || wl.plansConfigured) {
                console.log(`[WhiteLabel] feature ${wl.featureCreated ? 'created' : 'ok'}, ${wl.plansConfigured} plan(s) configured`);
            }
        } catch (err: any) {
            console.error('[WhiteLabel] could not prepare the plan feature:', err?.message);
        }

        // API access and single sign-on as plan features: create them if missing. In development
        // `npm run db:seed` does it, so a developer's server never changes the plans on its own.
        if (env.NODE_ENV === 'production') {
            await ensureIntegrationFeatures().catch((err: any) => console.error('[Integrations] could not prepare the plan features:', err?.message));
        }

        if (env.NODE_ENV === 'production') {
            await ensureChatFeatures().catch((err: any) => console.error('[Chat] could not prepare the plan features:', err?.message));
        }

        // Organization features by plan (only with ORGANIZATION_FOUNDATION_MODE=plan)
        try {
            await startOrganizationPlanAccess();
        } catch (err: any) {
            console.error('[OrganizationFoundation] could not prepare plan access:', err?.message);
        }

        // Initialize notification and live monitoring event handlers
        NotificationEventHandler.getInstance().initialize();
        LiveMonitoringEventHandler.getInstance().initialize();

        // Initialize cross-worker entitlement invalidation subscriber
        EntitlementService.initRedisSubscriber();

        // Initialize cross-worker storage configuration invalidation subscriber
        StorageConfigurationService.initRedisSubscriber();

        // Initialize cross-worker module access permission subscriber
        ModuleAccessService.initRedisSubscriber();

        // Cross-worker eviction of the cached per-request auth context
        AuthContextCache.initRedisSubscriber();

        // Cross-worker "tokens issued before X are revoked" cut-offs
        TokenRevocationService.initRedisSubscriber();

        // The invitation email queue is in memory per process, so its worker runs everywhere.
        InvitationEmailWorker.start();

        // Every run of a background job is recorded for Super Admin → Background jobs
        JobMonitorService.listen();

        // Changes that companies' webhooks are told about happen on every server
        CustomerEvents.listen();

        // Background jobs run on ONE process across all servers (Redis lock),
        // and their first tick waits JOB_STARTUP_DELAY_MS.
        void startJobsWhenLeader(() => {
            // Initialize meeting reminder scheduler
            MeetingSchedulerJob.start();

            // Initialize sticky note reminder scheduler
            StickyNoteReminderJob.start();

            // Initialize workforce compliance escalation scheduler
            EscalationSchedulerJob.start();

            // Billing reminders (7d / 1d), grace notice, auto-expiry and optional auto-suspend
            SubscriptionLifecycleJob.start();
            SubscriptionScheduledStopService.start().catch((err) => console.error('[ScheduledStop] start failed:', err?.message));

            // Recurring tasks: create the next task of every due rule
            RecurringTaskScheduler.start();

            // Erase deleted companies' data after COMPANY_PURGE_AFTER_DAYS (off unless set)
            CompanyPurgeJob.start();

            // ORG 8 / ORG 9: delegation activation and expiry, approval reminders, deadlines and
            // escalation (both idempotent; they do nothing for companies whose rule is off)
            DelegationScheduler.start();
            ApprovalScheduler.start();

            // Payment events that could not be processed, old audit log entries, and "Run now"
            PaymentWebhookRetryJob.start();
            PaymentReconciliationWorker.start();
            AuditRetentionJob.start();
            AnnouncementService.start();
            WeeklyReportService.start();
            WebhookDeliveryService.start();
            JobMonitorService.start();
        });

        // Create HTTP server wrapping Express
        const httpServer = http.createServer(app);

        // Attach Socket.IO real-time server
        initSocketServer(httpServer);

        // Start listening
        httpServer.listen(PORT, () => {
            console.log(`Server is running on port ${PORT} in ${env.NODE_ENV} environment with Socket.IO.`);
            console.log(
                `[Startup] ready in ${process.uptime().toFixed(2)}s ` +
                    `(loading code ${modulesLoadedAt.toFixed(2)}s, database ${(databaseReadyAt - modulesLoadedAt).toFixed(2)}s, ` +
                    `rest ${(process.uptime() - databaseReadyAt).toFixed(2)}s)`
            );
            // Run background SMTP connection check for operational diagnostics
            verifyMailConnection().catch((err) => {
                console.error('[Server] Mail verification error:', err);
            });
            // Drop indexes removed from schemas (e.g. the old 90-day activity TTL) — once, on instance 0
            if (process.env.NODE_APP_INSTANCE === undefined || process.env.NODE_APP_INSTANCE === '0') {
                dropRetiredIndexes().catch((err) => console.error('[Indexes] drop retired failed:', err?.message));
            }
            // autoIndex is off in production: create missing indexes once, in the background
            scheduleBackgroundIndexSync();
        });
    } catch (error) {
        console.error('Failed to start the server:', error);
        process.exit(1);
    }
};

startServer();
