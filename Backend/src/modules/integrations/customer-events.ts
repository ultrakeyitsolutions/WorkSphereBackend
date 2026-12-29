import { NotificationEventBus } from '../notifications/notification.event-bus';
import { NotificationEventPayload } from '../notifications/notification.types';
import { Task } from '../tasks/task.model';
import { taskChanges } from '../tasks/task-changes';
import { ExternalData } from './external-data';
import { WebhookEventName } from './integration.models';
import { WebhookDeliveryService } from './webhook-delivery.service';

/** Several saves of one action become one message, and unfinished database work has settled. */
const SETTLE_MS = 1_000;
const MAX_WAITING = 5_000;
const STRENGTH = ['updated', 'completed', 'created', 'deleted'];

type Kind = 'created' | 'updated' | 'completed' | 'deleted';
interface Change { what: 'task' | 'project'; id: string; companyId?: string; kind: Kind; name?: string; projectId?: string }

const waiting = new Map<string, Change>();
let listening = false;

const PROJECT_KINDS: Record<string, Kind> = {
    PROJECT_CREATED: 'created', PROJECT_UPDATED: 'updated', PROJECT_STATUS_CHANGED: 'updated', PROJECT_DELETED: 'deleted',
};

export const CustomerEvents = {
    listen(): void {
        if (listening) return;
        listening = true;
        taskChanges.on('change', (c) => this.note({ what: 'task', id: c.taskId, companyId: c.companyId, kind: c.kind, name: c.title, projectId: c.projectId }));
        NotificationEventBus.getInstance().on('*', (p: NotificationEventPayload) => {
            const kind = PROJECT_KINDS[p.type];
            const id = String((p as any).projectId || (p as any).entityId || '');
            if (kind && id && p.companyId) this.note({ what: 'project', id, companyId: String(p.companyId), kind, name: (p.metadata as any)?.projectName });
        });
    },

    note(change: Change): void {
        const key = `${change.what}:${change.id}`;
        const earlier = waiting.get(key);
        if (earlier) {
            if (STRENGTH.indexOf(change.kind) > STRENGTH.indexOf(earlier.kind)) waiting.set(key, { ...earlier, ...change, companyId: change.companyId ?? earlier.companyId });
            return;
        }
        if (waiting.size >= MAX_WAITING) return;
        waiting.set(key, change);
        setTimeout(() => {
            const last = waiting.get(key)!;
            waiting.delete(key);
            this.send(last).catch((err) => console.error('[Webhooks] could not note a change:', err?.message));
        }, SETTLE_MS).unref?.();
    },

    async send(change: Change): Promise<number> {
        const event = `${change.what}.${change.kind}` as WebhookEventName;
        let companyId = change.companyId;
        // A change made without loading the task doesn't say whose it is.
        if (!companyId) companyId = String((await Task.findById(change.id).select('companyId').lean())?.companyId ?? '');
        if (!companyId || !(await WebhookDeliveryService.wants(companyId, event))) return 0;
        const data = change.kind === 'deleted'
            ? { id: change.id, ...(change.what === 'task' ? { title: change.name ?? null, projectId: change.projectId ?? null } : { name: change.name ?? null }) }
            : await (change.what === 'task' ? ExternalData.findTask(companyId, change.id) : ExternalData.findProject(companyId, change.id));
        return data ? WebhookDeliveryService.queue(companyId, event, data) : 0;
    },
};
