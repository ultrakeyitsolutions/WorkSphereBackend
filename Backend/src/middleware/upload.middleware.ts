import { Request, Response, NextFunction, RequestHandler } from 'express';
import multer from 'multer';
import { StorageConfigurationService } from '../modules/super-admin/storage/storage-config.service';
import { MB, formatBytes, serverMaxUploadMB } from '../utils/file-size';
import { categoryLimitBytes } from '../modules/files/file.validator';

/**
 * One upload pipeline for every route that accepts files.
 *
 * The size limit comes ONLY from Super Admin → Storage → Limits (1 KB up to
 * whatever Super Admin sets, bounded by the server's UPLOAD_SERVER_MAX_MB).
 * Routes no longer carry their own fixed caps (5 MB logos, 10 MB evidence…).
 * The exact per-category limit is checked again after upload (FileService /
 * assertWithinStorageLimit); here the body is cut off at the largest
 * category limit so an oversized upload is never fully read into memory.
 */

/** Multipart framing / other form fields on top of the file itself. */
const MULTIPART_OVERHEAD_BYTES = 1 * MB;
/** Total upload bytes this process may hold in memory at once (UPLOAD_MAX_INFLIGHT_MB, default 300). */
const maxInflightBytes = () => (Number(process.env.UPLOAD_MAX_INFLIGHT_MB) || 300) * MB;

let inflightBytes = 0;

/** Largest per-category limit from the Storage settings, capped by the server maximum. */
export async function resolveMaxUploadBytes(): Promise<number> {
    let limits: any;
    try {
        const config: any = await StorageConfigurationService.getActiveConfiguration();
        limits = config?.limits;
    } catch {
        limits = undefined;
    }
    const largest = Math.max(
        categoryLimitBytes(limits, 'image'),
        categoryLimitBytes(limits, 'document'),
        categoryLimitBytes(limits, 'audio'),
        categoryLimitBytes(limits, 'video')
    );
    return Math.min(largest, Math.floor(serverMaxUploadMB() * MB));
}

const tooLarge = (res: Response, maxBytes: number) =>
    res.status(400).json({
        success: false,
        message: `File size exceeds the maximum upload size of ${formatBytes(maxBytes)}.`,
        code: 'FILE_TOO_LARGE',
    });

/** Rejects oversized bodies early and bounds the memory used by uploads in flight. */
async function guardUploadSize(req: Request, res: Response, next: NextFunction) {
    const maxBytes = await resolveMaxUploadBytes();
    const declared = Number(req.headers['content-length']);
    const hasLength = Number.isFinite(declared) && declared > 0;

    if (hasLength && declared > maxBytes + MULTIPART_OVERHEAD_BYTES) {
        res.setHeader('Connection', 'close'); // don't read a body we will reject
        return tooLarge(res, maxBytes);
    }

    const reserve = hasLength ? declared : maxBytes;
    if (inflightBytes + reserve > maxInflightBytes() && inflightBytes > 0) {
        res.setHeader('Retry-After', '5');
        return res.status(503).json({
            success: false,
            message: 'The server is busy processing other uploads. Please retry in a few seconds.',
        });
    }

    inflightBytes += reserve;
    let released = false;
    const release = () => {
        if (!released) {
            released = true;
            inflightBytes -= reserve;
        }
    };
    res.on('finish', release);
    res.on('close', release);

    (req as any).maxUploadBytes = maxBytes;
    return next();
}

const uploaders = new Map<number, multer.Multer>();
function uploaderFor(maxBytes: number): multer.Multer {
    let u = uploaders.get(maxBytes);
    if (!u) {
        u = multer({ storage: multer.memoryStorage(), limits: { fileSize: maxBytes, files: 2 } });
        uploaders.set(maxBytes, u);
    }
    return u;
}

type FileFilter = multer.Options['fileFilter'];

function withMulter(
    build: (m: multer.Multer) => RequestHandler,
    fileFilter?: FileFilter
): RequestHandler[] {
    const run: RequestHandler = (req, res, next) => {
        const maxBytes = (req as any).maxUploadBytes || Math.floor(serverMaxUploadMB() * MB);
        const base = uploaderFor(maxBytes);
        const m = fileFilter
            ? multer({ storage: multer.memoryStorage(), limits: { fileSize: maxBytes, files: 2 }, fileFilter })
            : base;
        build(m)(req, res, (err: any) => {
            if (!err) return next();
            if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') return tooLarge(res, maxBytes);
            return res.status(400).json({ success: false, message: err.message || 'Invalid upload.' });
        });
    };
    return [guardUploadSize as RequestHandler, run];
}

/** Single file in `field`, limited by the Super Admin storage settings. */
export const uploadSingle = (field = 'file', fileFilter?: FileFilter): RequestHandler[] =>
    withMulter((m) => m.single(field), fileFilter);

/** Several named fields (e.g. 'file' or 'audio'), limited by the Super Admin storage settings. */
export const uploadFields = (fields: multer.Field[], fileFilter?: FileFilter): RequestHandler[] =>
    withMulter((m) => m.fields(fields), fileFilter);
