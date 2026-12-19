/** 1 KB / 1 MB in bytes (binary units, as everywhere in the storage code). */
export const KB = 1024;
export const MB = 1024 * KB;
export const GB = 1024 * MB;

/** Smallest limit Super Admin can configure, for per-file uploads and plan storage: 1 KB. */
export const MIN_LIMIT_BYTES = KB;
/** The same minimum expressed in MB (the unit of the Storage settings): 1 / 1024. */
export const MIN_FILE_LIMIT_MB = MIN_LIMIT_BYTES / MB; // 0.0009765625

/**
 * Largest single upload this server accepts (UPLOAD_SERVER_MAX_MB, default
 * 1024 MB). Uploads are held in memory while they are sent to storage, so
 * this is a server capacity setting, not a business rule: Super Admin's
 * per-file limits can be set anywhere from 1 KB up to this value.
 */
export const serverMaxUploadMB = (): number => {
    const v = Number(process.env.UPLOAD_SERVER_MAX_MB);
    return Number.isFinite(v) && v > 0 ? v : 1024;
};

/** Default per-category limits (MB), used when a stored limit is missing or invalid. */
export const DEFAULT_FILE_LIMITS_MB = {
    imageMaxSizeMB: 15,
    documentMaxSizeMB: 30,
    audioMaxSizeMB: 30,
    videoMaxSizeMB: 100,
} as const;

/** Human-readable size: "512 B", "10 KB", "1.5 MB", "2 GB". */
export function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
    if (bytes < KB) return `${Math.round(bytes)} B`;
    const units: Array<[number, string]> = [
        [GB, 'GB'],
        [MB, 'MB'],
        [KB, 'KB'],
    ];
    for (const [size, label] of units) {
        if (bytes >= size) {
            const v = bytes / size;
            return `${Number(v.toFixed(v >= 100 ? 0 : 2))} ${label}`;
        }
    }
    return `${bytes} B`;
}

/** A configured MB limit as bytes; falls back when missing, zero, negative or not a number. */
export function limitMbToBytes(limitMB: unknown, fallbackMB: number): number {
    const v = Number(limitMB);
    const mb = Number.isFinite(v) && v > 0 ? Math.max(v, MIN_FILE_LIMIT_MB) : fallbackMB;
    return Math.floor(mb * MB);
}

/** Bytes per plan storage unit (STORAGE feature unit: GB by default; MB, KB and B also accepted). */
export function storageUnitBytes(unit?: string | null): number {
    switch (String(unit || 'GB').toUpperCase()) {
        case 'MB':
            return MB;
        case 'KB':
            return KB;
        case 'B':
        case 'BYTES':
            return 1;
        default:
            return GB;
    }
}
