import { Response } from 'express';
import { AuthenticatedRequest } from '../auth/auth.types';
import { ModuleService } from './module.service';
import { StageService } from './stage.service';
import { StatusService } from './status.service';
import { TaskTemplateService } from './task-template.service';
import { Stage } from './stage.model';
import { Module } from './module.model';
import { TaskAccessService, TaskAction } from '../access-control/task-access.service';
import { assertCan } from '../access-control/can';

// ─── Error map helper ─────────────────────────────────────────────────────────
const handleError = (res: Response, error: any) => {
    if (error?.statusCode === 403 || error?.statusCode === 404) return res.status(error.statusCode).json({ success: false, message: error.message });
    const map: Record<string, [number, string]> = {
        PROJECT_NOT_FOUND: [404, 'Project not found'],
        MODULE_NOT_FOUND: [404, 'Module not found'],
        STAGE_NOT_FOUND: [404, 'Stage not found'],
        STATUS_NOT_FOUND: [404, 'Status not found'],
        TEMPLATE_NOT_FOUND: [404, 'Template not found'],
        MODULE_ALREADY_EXISTS: [409, 'A module with this name already exists'],
        STAGE_ALREADY_EXISTS: [409, 'A stage with this name already exists'],
        STATUS_ALREADY_EXISTS: [409, 'A status with this name already exists'],
        TEMPLATE_ALREADY_EXISTS: [409, 'A template with this name already exists'],
        CANNOT_DELETE_MASTER_STAGE: [400, 'Cannot delete a system-defined master stage'],
        CANNOT_DELETE_MASTER_STATUS: [400, 'Cannot delete a system-defined master status'],
    };
    const [code, message] = map[error.message] ?? [500, 'Internal server error'];
    return res.status(code).json({ success: false, message });
};

// ─── Rule task-write: who may read and change a project's stages and modules ───
const sessionOf = (req: AuthenticatedRequest) => ({ userId: String(req.user?.userId), companyId: String(req.user?.companyId) });
const STRUCTURE_MESSAGE = "Only the project's owner, in-charge or manager, or a company admin, can change its stages and modules";
const checkProject = (req: AuthenticatedRequest, projectId: string, action: TaskAction) =>
    TaskAccessService.check(sessionOf(req), () => TaskAccessService.loadProject(projectId), action, true,
        action === 'VIEW' ? "You're not a member of this project." : STRUCTURE_MESSAGE);
/** The project the stage or module really belongs to (not the one in the URL). */
const checkPartOf = (req: AuthenticatedRequest, model: typeof Stage | typeof Module, id: string) =>
    TaskAccessService.check(sessionOf(req), async () => {
        const part: any = await (model as any).findById(id).select('projectId').lean().catch(() => null);
        return part ? TaskAccessService.loadProject(part.projectId) : null;
    }, 'STRUCTURE', true, STRUCTURE_MESSAGE);

// ══════════════════════════════════════════════
//  MODULE CONTROLLERS
// ══════════════════════════════════════════════

export const listModules = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const companyId = req.user?.companyId as string;
        const projectId = req.params.projectId as string;
        if (!companyId) return res.status(401).json({ success: false, message: 'Unauthorized' });

        await checkProject(req, projectId, 'VIEW');
        const data = await ModuleService.listModules(projectId, companyId);
        return res.status(200).json({ success: true, data });
    } catch (e: any) { return handleError(res, e); }
};

export const createModule = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const companyId = req.user?.companyId as string;
        const userId = req.user?.userId as string;
        const projectId = req.params.projectId as string;
        if (!companyId || !userId) return res.status(401).json({ success: false, message: 'Unauthorized' });

        await checkProject(req, projectId, 'STRUCTURE');
        const data = await ModuleService.createModule(projectId, req.body, companyId, userId);
        return res.status(201).json({ success: true, data });
    } catch (e: any) { return handleError(res, e); }
};

export const updateModule = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const companyId = req.user?.companyId as string;
        const moduleId = req.params.moduleId as string;
        if (!companyId) return res.status(401).json({ success: false, message: 'Unauthorized' });

        await checkPartOf(req, Module, moduleId);
        const data = await ModuleService.updateModule(moduleId, req.body, companyId);
        return res.status(200).json({ success: true, data });
    } catch (e: any) { return handleError(res, e); }
};

export const deleteModule = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const companyId = req.user?.companyId as string;
        const moduleId = req.params.moduleId as string;
        if (!companyId) return res.status(401).json({ success: false, message: 'Unauthorized' });

        await checkPartOf(req, Module, moduleId);
        const data = await ModuleService.deleteModule(moduleId, companyId);
        return res.status(200).json({ success: true, message: 'Module deleted successfully', data });
    } catch (e: any) { return handleError(res, e); }
};

// ══════════════════════════════════════════════
//  STAGE CONTROLLERS
// ══════════════════════════════════════════════

export const listStages = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const companyId = req.user?.companyId as string;
        const projectId = req.params.projectId as string;
        if (!companyId) return res.status(401).json({ success: false, message: 'Unauthorized' });

        await checkProject(req, projectId, 'VIEW');
        const data = await StageService.listStages(projectId, companyId);
        return res.status(200).json({ success: true, data });
    } catch (e: any) { return handleError(res, e); }
};

export const createStage = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const companyId = req.user?.companyId as string;
        const userId = req.user?.userId as string;
        const projectId = req.params.projectId as string;
        if (!companyId || !userId) return res.status(401).json({ success: false, message: 'Unauthorized' });

        await checkProject(req, projectId, 'STRUCTURE');
        const data = await StageService.createStage(projectId, req.body, companyId, userId);
        return res.status(201).json({ success: true, data });
    } catch (e: any) { return handleError(res, e); }
};

export const updateStage = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const companyId = req.user?.companyId as string;
        const stageId = req.params.stageId as string;
        if (!companyId) return res.status(401).json({ success: false, message: 'Unauthorized' });

        await checkPartOf(req, Stage, stageId);
        const data = await StageService.updateStage(stageId, req.body, companyId);
        return res.status(200).json({ success: true, data });
    } catch (e: any) { return handleError(res, e); }
};

export const deleteStage = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const companyId = req.user?.companyId as string;
        const stageId = req.params.stageId as string;
        if (!companyId) return res.status(401).json({ success: false, message: 'Unauthorized' });

        await checkPartOf(req, Stage, stageId);
        await StageService.deleteStage(stageId, companyId);
        return res.status(200).json({ success: true, message: 'Stage deleted successfully' });
    } catch (e: any) { return handleError(res, e); }
};

// ══════════════════════════════════════════════
//  STATUS CONTROLLERS
// ══════════════════════════════════════════════

export const listStatuses = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const companyId = req.user?.companyId as string;
        if (!companyId) return res.status(401).json({ success: false, message: 'Unauthorized' });

        const data = await StatusService.listStatuses(companyId, req.user?.userId as string | undefined);
        return res.status(200).json({ success: true, data });
    } catch (e: any) { return handleError(res, e); }
};

export const createStatus = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const companyId = req.user?.companyId as string;
        const userId = req.user?.userId as string;
        if (!companyId || !userId) return res.status(401).json({ success: false, message: 'Unauthorized' });

        const data = await StatusService.createStatus(req.body, companyId, userId);
        return res.status(201).json({ success: true, data });
    } catch (e: any) { return handleError(res, e); }
};

export const updateStatus = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const companyId = req.user?.companyId as string;
        const statusId = req.params.statusId as string;
        if (!companyId) return res.status(401).json({ success: false, message: 'Unauthorized' });

        const data = await StatusService.updateStatus(statusId, req.body, companyId);
        return res.status(200).json({ success: true, data });
    } catch (e: any) { return handleError(res, e); }
};

export const deleteStatus = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const companyId = req.user?.companyId as string;
        const statusId = req.params.statusId as string;
        if (!companyId) return res.status(401).json({ success: false, message: 'Unauthorized' });

        await StatusService.deleteStatus(statusId, companyId);
        return res.status(200).json({ success: true, message: 'Status deleted successfully' });
    } catch (e: any) { return handleError(res, e); }
};

// ══════════════════════════════════════════════
//  TASK TEMPLATE CONTROLLERS
// ══════════════════════════════════════════════

export const listTemplates = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const companyId = req.user?.companyId as string;
        if (!companyId) return res.status(401).json({ success: false, message: 'Unauthorized' });

        const data = await TaskTemplateService.listTemplates(companyId);
        return res.status(200).json({ success: true, data });
    } catch (e: any) { return handleError(res, e); }
};

export const getTemplateById = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const companyId = req.user?.companyId as string;
        const templateId = req.params.templateId as string;
        if (!companyId) return res.status(401).json({ success: false, message: 'Unauthorized' });

        const data = await TaskTemplateService.getTemplateById(templateId, companyId);
        return res.status(200).json({ success: true, data });
    } catch (e: any) { return handleError(res, e); }
};

export const createTemplate = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const companyId = req.user?.companyId as string;
        const userId = req.user?.userId as string;
        if (!companyId || !userId) return res.status(401).json({ success: false, message: 'Unauthorized' });

        const data = await TaskTemplateService.createTemplate(req.body, companyId, userId);
        return res.status(201).json({ success: true, data });
    } catch (e: any) { return handleError(res, e); }
};

export const updateTemplate = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const companyId = req.user?.companyId as string;
        const templateId = req.params.templateId as string;
        if (!companyId) return res.status(401).json({ success: false, message: 'Unauthorized' });

        await assertCan(req.user, 'EDIT', { type: 'TASK_TEMPLATE', id: templateId });
        const data = await TaskTemplateService.updateTemplate(templateId, req.body, companyId);
        return res.status(200).json({ success: true, data });
    } catch (e: any) { return handleError(res, e); }
};

export const deleteTemplate = async (req: AuthenticatedRequest, res: Response) => {
    try {
        const companyId = req.user?.companyId as string;
        const templateId = req.params.templateId as string;
        if (!companyId) return res.status(401).json({ success: false, message: 'Unauthorized' });

        await assertCan(req.user, 'DELETE', { type: 'TASK_TEMPLATE', id: templateId });
        await TaskTemplateService.deleteTemplate(templateId, companyId);
        return res.status(200).json({ success: true, message: 'Template deleted successfully' });
    } catch (e: any) { return handleError(res, e); }
};
