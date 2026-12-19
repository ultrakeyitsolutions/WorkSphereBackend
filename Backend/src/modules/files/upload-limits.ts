import { StorageConfigurationService } from '../super-admin/storage/storage-config.service';
import { AppError } from '../../utils/AppError';
import { formatBytes } from '../../utils/file-size';
import { categoryLimitBytes, FileCategory } from './file.validator';

/**
 * Size check against Super Admin → Storage → Limits for uploads that don't go
 * through FileService.upload (logos, favicons, notification sounds). Those
 * routes have their own file-type rules, so only the size limit is shared.
 * `hardCapBytes` is the route's own ceiling; the smaller of the two applies.
 */
export async function assertWithinStorageLimit(
    sizeBytes: number,
    category: FileCategory,
    hardCapBytes?: number
): Promise<void> {
    let configured: number;
    try {
        const config: any = await StorageConfigurationService.getActiveConfiguration();
        configured = categoryLimitBytes(config?.limits, category);
    } catch {
        configured = categoryLimitBytes(undefined, category);
    }
    const limit = hardCapBytes ? Math.min(configured, hardCapBytes) : configured;
    if (sizeBytes > limit) {
        throw new AppError(
            `File size (${formatBytes(sizeBytes)}) exceeds the maximum allowed size of ${formatBytes(limit)} for ${category} files.`,
            400,
            { code: 'FILE_TOO_LARGE', limitBytes: limit, sizeBytes }
        );
    }
}
