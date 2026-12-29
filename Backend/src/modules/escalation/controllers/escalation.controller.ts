import { Response } from 'express';
import { Types } from 'mongoose';
import { AuthenticatedRequest } from '../../auth/auth.types';
import { EscalationCase } from '../models/EscalationCase';
import { EscalationEvent } from '../models/EscalationEvent';
import { EscalationAuditService } from '../services/EscalationAuditService';
import { EscalationNotificationService } from '../services/EscalationNotificationService';
import {
    EscalationCaseStatus,
    EscalationAuditAction,
} from '../constants/escalation.constants';
import { sendSuccess, sendError } from '../../../utils/response';
import { EscalationAccess } from '../services/EscalationAccess';
import { can } from '../../access-control/can';
import { FileService } from '../../files/file.service';

const OUT_OF_SCOPE = 'Access denied: Case is outside your authorized scope';

export class EscalationController {
    /**
     * GET /api/escalations/cases
     * List escalation cases (scoped to company, with manager team isolation).
     */
    public static async listCases(req: AuthenticatedRequest, res: Response) {
        try {
            const companyId = req.currentUser?.companyId;
            if (!companyId) return sendError(res, 'Company context required', 400);

            const {
                page = 1,
                limit = 20,
                category,
                status,
                employeeId,
                assignedManager,
                severity,
                level,
                startDate,
                endDate,
                search,
                sortBy = 'createdAt',
                sortOrder = 'desc',
            } = req.query as any;

            const query: any = { companyId: new Types.ObjectId(companyId) };

            // Company Admins see everything; managers their people and the cases assigned to them.
            if (req.currentUser) {
                Object.assign(query, await EscalationAccess.caseFilter({ userId: req.currentUser.userId, companyId, role: req.currentUser.role }));
            }

            if (category) query.category = category;
            if (status) query.status = status;
            if (employeeId) query.employeeId = new Types.ObjectId(employeeId);
            if (assignedManager) query.assignedManager = new Types.ObjectId(assignedManager);
            if (level) query.escalationLevel = Number(level);

            if (startDate || endDate) {
                query.createdAt = {};
                if (startDate) query.createdAt.$gte = new Date(`${startDate}T00:00:00.000Z`);
                if (endDate) query.createdAt.$lte = new Date(`${endDate}T23:59:59.999Z`);
            }

            const pageNum = Math.max(1, Number(page));
            const limitNum = Math.min(100, Math.max(1, Number(limit)));
            const skip = (pageNum - 1) * limitNum;

            const sortOptions: any = {};
            sortOptions[sortBy] = sortOrder === 'asc' ? 1 : -1;

            const [cases, total] = await Promise.all([
                EscalationCase.find(query)
                    .populate('employeeId', 'name email avatar')
                    .populate('assignedManager', 'name email avatar')
                    .populate('resolvedBy', 'name email')
                    .populate('eventId')
                    .sort(sortOptions)
                    .skip(skip)
                    .limit(limitNum)
                    .lean(),
                EscalationCase.countDocuments(query),
            ]);

            return sendSuccess(res, 'Escalation cases retrieved', {
                cases,
                pagination: {
                    total,
                    page: pageNum,
                    limit: limitNum,
                    totalPages: Math.ceil(total / limitNum),
                },
            });
        } catch (error: any) {
            return sendError(res, error.message || 'Failed to list escalation cases', 500);
        }
    }

    /**
     * GET /api/escalations/cases/:id
     * Retrieve single escalation case with event details and audit history.
     */
    public static async getCaseById(req: AuthenticatedRequest, res: Response) {
        try {
            const companyId = req.currentUser?.companyId;
            const { id } = req.params as { id: string };

            const escalationCase = await EscalationCase.findOne({
                _id: new Types.ObjectId(id),
                companyId: new Types.ObjectId(companyId),
            })
                .populate('employeeId', 'name email avatar phoneNumber')
                .populate('assignedManager', 'name email avatar')
                .populate('resolvedBy', 'name email')
                .populate('eventId')
                .populate('ruleId')
                .lean();

            if (!escalationCase) {
                return sendError(res, 'Escalation case not found', 404);
            }

            if (!(await can(req.currentUser, 'VIEW', { type: 'ESCALATION', record: escalationCase }))) {
                return sendError(res, OUT_OF_SCOPE, 403);
            }

            const auditHistory = await EscalationAuditService.getHistoryForCase(companyId!, id);

            return sendSuccess(res, 'Case details retrieved', {
                case: escalationCase,
                auditHistory,
            });
        } catch (error: any) {
            return sendError(res, error.message || 'Failed to retrieve escalation case', 500);
        }
    }

    /**
     * POST /api/escalations/cases/:id/acknowledge
     */
    public static async acknowledgeCase(req: AuthenticatedRequest, res: Response) {
        try {
            const companyId = req.currentUser?.companyId;
            const { id } = req.params as { id: string };
            const { comment } = req.body;

            const escalationCase = await EscalationCase.findOne({
                _id: new Types.ObjectId(id),
                companyId: new Types.ObjectId(companyId),
            });

            if (!escalationCase) return sendError(res, 'Case not found', 404);
            if (!(await can(req.currentUser, 'REVIEW', { type: 'ESCALATION', record: escalationCase }))) {
                return sendError(res, OUT_OF_SCOPE, 403);
            }

            const previousStatus = escalationCase.status;
            escalationCase.status = EscalationCaseStatus.ACKNOWLEDGED;

            if (comment) {
                escalationCase.managerComments.push({
                    managerId: new Types.ObjectId(req.currentUser!.userId),
                    comment,
                    createdAt: new Date(),
                });
            }

            await escalationCase.save();

            await EscalationAuditService.log({
                companyId: companyId!,
                escalationCaseId: escalationCase._id,
                actorId: req.currentUser!.userId,
                action: EscalationAuditAction.CASE_ACKNOWLEDGED,
                previousValue: { status: previousStatus },
                newValue: { status: escalationCase.status, comment },
                reason: comment || 'Acknowledged by reviewer',
            });

            return sendSuccess(res, 'Escalation case acknowledged', escalationCase);
        } catch (error: any) {
            return sendError(res, error.message || 'Failed to acknowledge case', 500);
        }
    }

    /**
     * POST /api/escalations/cases/:id/assign
     */
    public static async assignCase(req: AuthenticatedRequest, res: Response) {
        try {
            const companyId = req.currentUser?.companyId;
            const { id } = req.params as { id: string };
            const { managerId, comment } = req.body;

            const escalationCase = await EscalationCase.findOne({
                _id: new Types.ObjectId(id),
                companyId: new Types.ObjectId(companyId),
            });

            if (!escalationCase) return sendError(res, 'Case not found', 404);

            const previousManager = escalationCase.assignedManager;
            escalationCase.assignedManager = new Types.ObjectId(managerId);

            if (comment) {
                escalationCase.managerComments.push({
                    managerId: new Types.ObjectId(req.currentUser!.userId),
                    comment,
                    createdAt: new Date(),
                });
            }

            await escalationCase.save();

            await EscalationAuditService.log({
                companyId: companyId!,
                escalationCaseId: escalationCase._id,
                actorId: req.currentUser!.userId,
                action: EscalationAuditAction.CASE_ASSIGNED,
                previousValue: { assignedManager: previousManager },
                newValue: { assignedManager: escalationCase.assignedManager },
                reason: comment || 'Case reassigned by administrator',
            });

            return sendSuccess(res, 'Case reassigned successfully', escalationCase);
        } catch (error: any) {
            return sendError(res, error.message || 'Failed to assign case', 500);
        }
    }

    /**
     * POST /api/escalations/cases/:id/resolve
     */
    public static async resolveCase(req: AuthenticatedRequest, res: Response) {
        try {
            const companyId = req.currentUser?.companyId;
            const { id } = req.params as { id: string };
            const { resolutionReason, comment } = req.body;

            const escalationCase = await EscalationCase.findOne({
                _id: new Types.ObjectId(id),
                companyId: new Types.ObjectId(companyId),
            });

            if (!escalationCase) return sendError(res, 'Case not found', 404);
            if (!(await can(req.currentUser, 'REVIEW', { type: 'ESCALATION', record: escalationCase }))) {
                return sendError(res, OUT_OF_SCOPE, 403);
            }

            const previousStatus = escalationCase.status;
            escalationCase.status = EscalationCaseStatus.RESOLVED;
            escalationCase.resolutionReason = resolutionReason;
            escalationCase.resolvedBy = new Types.ObjectId(req.currentUser!.userId);
            escalationCase.resolvedAt = new Date();

            if (comment) {
                escalationCase.managerComments.push({
                    managerId: new Types.ObjectId(req.currentUser!.userId),
                    comment,
                    createdAt: new Date(),
                });
            }

            await escalationCase.save();

            await EscalationAuditService.log({
                companyId: companyId!,
                escalationCaseId: escalationCase._id,
                actorId: req.currentUser!.userId,
                action: EscalationAuditAction.CASE_RESOLVED,
                previousValue: { status: previousStatus },
                newValue: { status: escalationCase.status, resolutionReason },
                reason: resolutionReason,
            });

            return sendSuccess(res, 'Escalation case marked as resolved', escalationCase);
        } catch (error: any) {
            return sendError(res, error.message || 'Failed to resolve case', 500);
        }
    }

    /**
     * POST /api/escalations/cases/:id/dismiss
     */
    public static async dismissCase(req: AuthenticatedRequest, res: Response) {
        try {
            const companyId = req.currentUser?.companyId;
            const { id } = req.params as { id: string };
            const { dismissalReason, comment } = req.body;

            const escalationCase = await EscalationCase.findOne({
                _id: new Types.ObjectId(id),
                companyId: new Types.ObjectId(companyId),
            });

            if (!escalationCase) return sendError(res, 'Case not found', 404);
            if (!(await can(req.currentUser, 'REVIEW', { type: 'ESCALATION', record: escalationCase }))) {
                return sendError(res, OUT_OF_SCOPE, 403);
            }

            const previousStatus = escalationCase.status;
            escalationCase.status = EscalationCaseStatus.DISMISSED;
            escalationCase.resolutionReason = dismissalReason;
            escalationCase.resolvedBy = new Types.ObjectId(req.currentUser!.userId);
            escalationCase.resolvedAt = new Date();

            if (comment) {
                escalationCase.managerComments.push({
                    managerId: new Types.ObjectId(req.currentUser!.userId),
                    comment,
                    createdAt: new Date(),
                });
            }

            await escalationCase.save();

            await EscalationAuditService.log({
                companyId: companyId!,
                escalationCaseId: escalationCase._id,
                actorId: req.currentUser!.userId,
                action: EscalationAuditAction.CASE_DISMISSED,
                previousValue: { status: previousStatus },
                newValue: { status: escalationCase.status, dismissalReason },
                reason: dismissalReason,
            });

            return sendSuccess(res, 'Escalation case dismissed', escalationCase);
        } catch (error: any) {
            return sendError(res, error.message || 'Failed to dismiss case', 500);
        }
    }

    /**
     * POST /api/escalations/cases/:id/override
     * Admin override of level, status, or deadline.
     */
    public static async overrideCase(req: AuthenticatedRequest, res: Response) {
        try {
            const companyId = req.currentUser?.companyId;
            const { id } = req.params as { id: string };
            const { escalationLevel, status, assignedManager, dueAt, reason } = req.body;

            const escalationCase = await EscalationCase.findOne({
                _id: new Types.ObjectId(id),
                companyId: new Types.ObjectId(companyId),
            });

            if (!escalationCase) return sendError(res, 'Case not found', 404);

            const previousState = escalationCase.toObject();

            if (escalationLevel) escalationCase.escalationLevel = escalationLevel;
            if (status) escalationCase.status = status;
            if (assignedManager !== undefined) {
                escalationCase.assignedManager = assignedManager ? new Types.ObjectId(assignedManager) : null;
            }
            if (dueAt) escalationCase.dueAt = new Date(dueAt);

            await escalationCase.save();

            await EscalationAuditService.log({
                companyId: companyId!,
                escalationCaseId: escalationCase._id,
                actorId: req.currentUser!.userId,
                action: EscalationAuditAction.CASE_OVERRIDDEN,
                previousValue: previousState,
                newValue: escalationCase.toObject(),
                reason,
            });

            return sendSuccess(res, 'Case overridden successfully', escalationCase);
        } catch (error: any) {
            return sendError(res, error.message || 'Failed to override case', 500);
        }
    }

    // ─── Employee Facing APIs ──────────────────────────────────────────────────

    /**
     * GET /api/escalations/my-escalations
     * Allows authenticated employee to view only their own escalation cases.
     */
    public static async getMyEscalations(req: AuthenticatedRequest, res: Response) {
        try {
            const companyId = req.currentUser?.companyId;
            const userId = req.currentUser?.userId;

            if (!companyId || !userId) return sendError(res, 'Authentication required', 401);

            const { page = 1, limit = 20, status, category } = req.query as any;

            const query: any = {
                companyId: new Types.ObjectId(companyId),
                employeeId: new Types.ObjectId(userId),
            };

            if (status) query.status = status;
            if (category) query.category = category;

            const pageNum = Math.max(1, Number(page));
            const limitNum = Math.min(50, Math.max(1, Number(limit)));
            const skip = (pageNum - 1) * limitNum;

            const [cases, total] = await Promise.all([
                EscalationCase.find(query)
                    .populate('eventId')
                    .sort({ createdAt: -1 })
                    .skip(skip)
                    .limit(limitNum)
                    .lean(),
                EscalationCase.countDocuments(query),
            ]);

            return sendSuccess(res, 'My escalations retrieved', {
                cases,
                pagination: {
                    total,
                    page: pageNum,
                    limit: limitNum,
                    totalPages: Math.ceil(total / limitNum),
                },
            });
        } catch (error: any) {
            return sendError(res, error.message || 'Failed to retrieve my escalations', 500);
        }
    }

    /**
     * GET /api/escalations/my-escalations/:id
     */
    public static async getMyEscalationById(req: AuthenticatedRequest, res: Response) {
        try {
            const companyId = req.currentUser?.companyId;
            const userId = req.currentUser?.userId;
            const { id } = req.params as { id: string };

            const escalationCase = await EscalationCase.findOne({
                _id: new Types.ObjectId(id),
                companyId: new Types.ObjectId(companyId),
                employeeId: new Types.ObjectId(userId),
            })
                .populate('eventId')
                .populate('assignedManager', 'name email avatar')
                .lean();

            if (!escalationCase) {
                return sendError(res, 'Escalation case not found or unauthorized', 404);
            }

            return sendSuccess(res, 'Escalation details retrieved', escalationCase);
        } catch (error: any) {
            return sendError(res, error.message || 'Failed to retrieve escalation details', 500);
        }
    }

    /**
     * POST /api/escalations/my-escalations/:id/explanation
     * Submit employee explanation.
     */
    public static async submitExplanation(req: AuthenticatedRequest, res: Response) {
        try {
            const companyId = req.currentUser?.companyId;
            const userId = req.currentUser?.userId;
            const { id } = req.params as { id: string };
            const { explanation } = req.body;

            const escalationCase = await EscalationCase.findOne({
                _id: new Types.ObjectId(id),
                companyId: new Types.ObjectId(companyId),
                employeeId: new Types.ObjectId(userId),
            });

            if (!escalationCase) {
                return sendError(res, 'Escalation case not found', 404);
            }

            escalationCase.employeeExplanation = {
                text: explanation,
                submittedAt: new Date(),
            };

            // Progress status to under_review once explanation submitted
            if (
                escalationCase.status === EscalationCaseStatus.PENDING ||
                escalationCase.status === EscalationCaseStatus.AWAITING_EMPLOYEE
            ) {
                escalationCase.status = EscalationCaseStatus.UNDER_REVIEW;
            }

            await escalationCase.save();

            await EscalationAuditService.log({
                companyId: companyId!,
                escalationCaseId: escalationCase._id,
                actorId: userId,
                action: EscalationAuditAction.EXPLANATION_SUBMITTED,
                newValue: { explanation },
                reason: 'Employee submitted compliance explanation',
            });

            return sendSuccess(res, 'Explanation submitted successfully', escalationCase);
        } catch (error: any) {
            return sendError(res, error.message || 'Failed to submit explanation', 500);
        }
    }

    /**
     * POST /api/escalations/my-escalations/:id/evidence
     * Attach supporting document/evidence.
     */
    public static async uploadEvidence(req: AuthenticatedRequest, res: Response) {
        try {
            const companyId = req.currentUser?.companyId;
            const userId = req.currentUser?.userId;
            const { id } = req.params as { id: string };
            const file = req.file;

            if (!file) {
                return sendError(res, 'No evidence file provided', 400);
            }

            const escalationCase = await EscalationCase.findOne({
                _id: new Types.ObjectId(id),
                companyId: new Types.ObjectId(companyId),
                employeeId: new Types.ObjectId(userId),
            });

            if (!escalationCase) {
                return sendError(res, 'Escalation case not found', 404);
            }

            // Store the file for real. This used to keep only the name and size
            // and discard the bytes, so evidence could never be opened. Going
            // through FileService applies the Storage settings' size/type limits
            // and counts the file against the company's plan storage.
            let stored;
            try {
                stored = await FileService.upload({
                    file,
                    companyId: String(companyId),
                    userId: String(userId),
                    contextType: 'DOCUMENT',
                    contextId: String(escalationCase._id),
                    folder: 'escalation-evidence',
                });
            } catch (uploadErr: any) {
                const status = uploadErr?.statusCode && uploadErr.statusCode < 500 ? uploadErr.statusCode : 500;
                return sendError(res, uploadErr?.message || 'Failed to store evidence file', status, uploadErr?.errors || uploadErr?.details);
            }

            const fileId = String(stored._id);
            const evidenceEntry = {
                fileId,
                // Authorized download through the Files module (same rules as other company files)
                fileUrl: `/api/files/${fileId}/download`,
                fileName: file.originalname,
                fileType: file.mimetype,
                fileSize: file.size,
                uploadedAt: new Date(),
            };

            escalationCase.supportingEvidence.push(evidenceEntry);
            await escalationCase.save();

            await EscalationAuditService.log({
                companyId: companyId!,
                escalationCaseId: escalationCase._id,
                actorId: userId,
                action: EscalationAuditAction.EVIDENCE_UPLOADED,
                newValue: evidenceEntry,
                reason: `Uploaded evidence file: ${file.originalname}`,
            });

            return sendSuccess(res, 'Evidence uploaded successfully', evidenceEntry);
        } catch (error: any) {
            return sendError(res, error.message || 'Failed to upload evidence', 500);
        }
    }
}
export default EscalationController;
