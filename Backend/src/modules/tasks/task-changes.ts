import { EventEmitter } from 'events';

export type TaskChange = { companyId?: string; taskId: string; kind: 'created' | 'updated' | 'completed' | 'deleted'; title?: string; projectId?: string };

/** Every saved task is announced here (see the hooks in task.model.ts), for the companies' webhooks. */
export const taskChanges = new EventEmitter() as EventEmitter & {
    emit(event: 'change', change: TaskChange): boolean;
    on(event: 'change', listener: (change: TaskChange) => void): unknown;
};
