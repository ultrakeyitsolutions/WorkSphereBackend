import { Response } from 'express';
import { AuthenticatedRequest } from '../auth/auth.types';
import { NotificationPreferenceService } from './notification-preference.service';
import { NotificationType } from './notification.types';

const prefService = new NotificationPreferenceService();

/**
 * GET /api/v1/company/notification-preferences
 * Retrieves all notification settings for the company grouped by category.
 */
export const getCompanyNotificationPreferences = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const companyId = req.user?.companyId;

        if (!companyId) {
            return res.status(401).json({ success: false, message: 'Unauthorized: missing company context' });
        }

        const preferences = await prefService.getCompanyPreferences(companyId);

        return res.status(200).json({
            success: true,
            data: preferences,
        });
    } catch (err: any) {
        return res.status(500).json({ success: false, message: 'Failed to fetch notification preferences', error: err.message });
    }
};

/**
 * PATCH /api/v1/company/notification-preferences/:type
 * Updates preference settings (enabled, channels, template, style) for a specific notification type.
 */
export const updateCompanyNotificationPreference = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const companyId = req.user?.companyId;
        const userId = req.user?.userId;
        const notificationType = req.params.type as NotificationType;
        const { enabled, channels, style, template } = req.body;

        if (!companyId || !userId) {
            return res.status(401).json({ success: false, message: 'Unauthorized' });
        }

        const updated = await prefService.updatePreference(
            companyId,
            notificationType,
            { enabled, channels, style, template },
            userId
        );

        return res.status(200).json({
            success: true,
            message: 'Notification preference updated successfully',
            data: updated,
        });
    } catch (err: any) {
        return res.status(400).json({ success: false, message: err.message || 'Failed to update notification preference' });
    }
};

/**
 * PATCH /api/v1/company/notification-preferences/bulk
 * Body: { types: string[], enabled?: boolean, inApp?: boolean, push?: boolean, email?: boolean }.
 * Turns those types on/off and/or any of their channels, at once.
 */
export const bulkUpdateCompanyNotificationPreferences = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const companyId = req.user?.companyId;
        const userId = req.user?.userId;
        const { types, enabled, inApp, push, email } = req.body ?? {};

        if (!companyId || !userId) {
            return res.status(401).json({ success: false, message: 'Unauthorized' });
        }
        const badFlag = (v: unknown) => v !== undefined && typeof v !== 'boolean';
        const flags = [enabled, inApp, push, email];
        if (!Array.isArray(types) || types.length === 0 || types.length > 500 || flags.some(badFlag) || flags.every((f) => f === undefined)) {
            return res.status(400).json({ success: false, message: 'Choose which notifications to change.' });
        }

        const updated = await prefService.setForTypes(companyId, types.map(String), { enabled, inApp, push, email }, userId);
        return res.status(200).json({ success: true, message: 'Notification settings saved', data: { updated } });
    } catch (err: any) {
        return res.status(400).json({ success: false, message: err.message || 'Failed to update notifications' });
    }
};
