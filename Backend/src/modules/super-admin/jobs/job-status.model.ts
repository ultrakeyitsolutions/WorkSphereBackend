import { Schema, model } from 'mongoose';

/** Last result of one background job. One document per job, whichever server ran it. */
export interface IJobStatus {
    _id: string;
    lastStartedAt?: Date | null;
    lastFinishedAt?: Date | null;
    lastDurationMs?: number | null;
    lastOk?: boolean | null;
    lastError?: string | null;
    lastErrorAt?: Date | null;
    failuresInARow: number;
    runs: number;
    failures: number;
    /** Set by "Run now"; the server that runs the jobs picks it up. */
    requestedAt?: Date | null;
    requestedBy?: string | null;
}

const schema = new Schema<IJobStatus>({
    _id: String,
    lastStartedAt: Date,
    lastFinishedAt: Date,
    lastDurationMs: Number,
    lastOk: Boolean,
    lastError: String,
    lastErrorAt: Date,
    failuresInARow: { type: Number, default: 0 },
    runs: { type: Number, default: 0 },
    failures: { type: Number, default: 0 },
    requestedAt: { type: Date, default: null },
    requestedBy: { type: String, default: null },
});

export const JobStatus = model<IJobStatus>('JobStatus', schema);
