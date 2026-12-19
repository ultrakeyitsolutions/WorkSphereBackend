import { Types } from 'mongoose';
import { Project } from '../../companyadmin/projects/project.model';
import { ProjectStatus } from '../../companyadmin/projects/project.types';
import { Task } from '../../tasks/task.model';
import { ProjectHealthService } from '../services/project-health.service';
import {
    CompanyProjectHealthData,
    ProjectHealthCardItem,
    ProjectHealthStatus,
    ProjectCategoryHealthSummary,
    ProjectStatusDistributionItem,
    PipelineStageItem,
    ResolvedDateRange,
} from '../dashboard.types';
import { buildTaskContext, distributePercentages, liveProjectMatch, pct0 } from '../utils/dashboard-metrics';

/**
 * Project health widget + delivery pipeline.
 *
 * Projects evaluated: live projects (not deleted / archived / cancelled). With a period,
 * only projects that were running during it: started (startDate, else createdAt) on or
 * before the period end, and not completed before the period start.
 *
 * Per project
 *   progressPercentage = completed tasks / (total − cancelled) × 100; 100 when status is Completed
 *   overdueTasks       = open tasks past their due date
 *   healthStatus       = ProjectHealthService rules (completed projects are always on_track)
 *
 * Summary buckets are mutually exclusive and add up to totalEvaluated:
 *   onTrack + atRisk + delayed (not-completed projects) + completed
 *
 * Projects are listed pinned first, then by most recent activity (latest task or project update).
 */
const PIPELINE_COLORS = {
    planning: '#84cc16',
    not_started: '#94a3b8',
    in_progress: '#3b82f6',
    under_review: '#a855f7',
    completed: '#10b981',
    delayed: '#f43f5e',
};

export class ProjectHealthAnalytics {
    public static async getHealth(
        companyId: Types.ObjectId,
        statusFilter?: ProjectHealthStatus,
        page = 1,
        limit = 20,
        filterProjectId?: Types.ObjectId,
        now = new Date(),
        dateRange?: ResolvedDateRange
    ): Promise<CompanyProjectHealthData> {
        const allProjects = await Project.find(liveProjectMatch(companyId, filterProjectId)).lean();

        const projects = dateRange
            ? allProjects.filter((p) => {
                  const started = p.startDate || (p as { createdAt?: Date }).createdAt;
                  if (started && new Date(started) > dateRange.endDate) return false;
                  if (p.status === ProjectStatus.COMPLETED) {
                      const finished = p.actualEndDate || (p as { updatedAt?: Date }).updatedAt;
                      if (finished && new Date(finished) < dateRange.startDate) return false;
                  }
                  return true;
              })
            : allProjects;

        const meta = {
            generatedAt: now.toISOString(),
            timezone: dateRange ? dateRange.timezone : 'UTC',
            projectId: filterProjectId ? filterProjectId.toString() : undefined,
            dateRange: dateRange
                ? { period: dateRange.period, startDate: dateRange.startDate.toISOString(), endDate: dateRange.endDate.toISOString() }
                : undefined,
        };

        const ctx = await buildTaskContext(companyId, filterProjectId);
        const S = ctx.statuses;
        const projectIds = projects.map((p) => p._id);

        const taskStats = projectIds.length
            ? await Task.aggregate([
                  { $match: { companyId, isArchived: { $ne: true }, projectId: { $in: projectIds } } },
                  {
                      $project: {
                          projectId: 1,
                          updatedAt: 1,
                          isCancelled: { $in: [{ $ifNull: ['$statusId', null] }, S.cancelledIds] },
                          isCompletedStatus: { $in: [{ $ifNull: ['$statusId', null] }, S.completedIds] },
                          isReview: { $in: [{ $ifNull: ['$statusId', null] }, S.reviewIds] },
                          hasCompletedDate: { $eq: [{ $type: '$completedDate' }, 'date'] },
                          due: { $ifNull: ['$dueDate', '$deliveryDate'] },
                      },
                  },
                  {
                      $project: {
                          projectId: 1,
                          updatedAt: 1,
                          isCancelled: 1,
                          isReview: 1,
                          due: 1,
                          isCompleted: { $and: [{ $not: ['$isCancelled'] }, { $or: ['$hasCompletedDate', '$isCompletedStatus'] }] },
                      },
                  },
                  {
                      $group: {
                          _id: '$projectId',
                          total: { $sum: { $cond: ['$isCancelled', 0, 1] } },
                          completed: { $sum: { $cond: ['$isCompleted', 1, 0] } },
                          inReview: {
                              $sum: { $cond: [{ $and: ['$isReview', { $not: ['$isCompleted'] }, { $not: ['$isCancelled'] }] }, 1, 0] },
                          },
                          overdue: {
                              $sum: {
                                  $cond: [
                                      {
                                          $and: [
                                              { $not: ['$isCancelled'] },
                                              { $not: ['$isCompleted'] },
                                              { $eq: [{ $type: '$due' }, 'date'] },
                                              { $lt: ['$due', now] },
                                          ],
                                      },
                                      1,
                                      0,
                                  ],
                              },
                          },
                          lastActivity: { $max: '$updatedAt' },
                      },
                  },
              ])
            : [];

        type Stats = { total: number; completed: number; overdue: number; inReview: number; lastActivity?: Date };
        const statsMap = new Map<string, Stats>();
        taskStats.forEach((s) => statsMap.set(String(s._id), s));

        // ── Evaluate each project ──────────────────────────────────────────
        const evaluated = projects.map((proj) => {
            const id = String(proj._id);
            const stats = statsMap.get(id) || { total: 0, completed: 0, overdue: 0, inReview: 0 };
            const isCompleted = proj.status === ProjectStatus.COMPLETED;
            const progressPercentage = isCompleted ? 100 : pct0(stats.completed, stats.total);

            const health = ProjectHealthService.evaluate(
                {
                    projectId: id,
                    projectName: proj.name,
                    endDate: proj.endDate || null,
                    totalTasks: stats.total,
                    completedTasks: stats.completed,
                    overdueTasks: stats.overdue,
                    progressPercentage,
                    isCompleted,
                },
                now
            );

            const lastActivity = [stats.lastActivity, (proj as { updatedAt?: Date }).updatedAt]
                .filter(Boolean)
                .map((d) => new Date(d as Date).getTime());

            const item: ProjectHealthCardItem & { lastActivityAt: string | null } = {
                projectId: id,
                projectName: proj.name,
                category: (proj as { category?: string }).category || proj.type || 'Other',
                type: proj.type,
                priority: proj.priority,
                status: proj.status,
                healthStatus: health.status,
                progressPercentage,
                totalTasks: stats.total,
                completedTasks: stats.completed,
                overdueTasks: stats.overdue,
                startDate: proj.startDate ? new Date(proj.startDate).toISOString() : null,
                endDate: proj.endDate ? new Date(proj.endDate).toISOString() : null,
                reasons: health.reasons,
                lastActivityAt: lastActivity.length ? new Date(Math.max(...lastActivity)).toISOString() : null,
            };
            return { item, stats, isCompleted, isPinned: !!(proj as { isPinned?: boolean }).isPinned };
        });

        evaluated.sort((a, b) => {
            if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
            const ta = a.item.lastActivityAt ? Date.parse(a.item.lastActivityAt) : 0;
            const tb = b.item.lastActivityAt ? Date.parse(b.item.lastActivityAt) : 0;
            return tb - ta;
        });

        // ── Summary (mutually exclusive) ───────────────────────────────────
        const totalEvaluated = evaluated.length;
        const completedCount = evaluated.filter((e) => e.isCompleted).length;
        const openOnes = evaluated.filter((e) => !e.isCompleted);
        const onTrackCount = openOnes.filter((e) => e.item.healthStatus === 'on_track').length;
        const atRiskCount = openOnes.filter((e) => e.item.healthStatus === 'at_risk').length;
        const delayedCount = openOnes.filter((e) => e.item.healthStatus === 'delayed').length;
        const [onTrackPct, atRiskPct, delayedPct, completedPct] = distributePercentages([
            onTrackCount, atRiskCount, delayedCount, completedCount,
        ]);

        const statusDistribution: ProjectStatusDistributionItem[] = [
            { statusId: 'on_track', statusName: 'On Track', count: onTrackCount, percentage: onTrackPct, healthStatus: 'on_track' },
            { statusId: 'at_risk', statusName: 'At Risk', count: atRiskCount, percentage: atRiskPct, healthStatus: 'at_risk' },
            { statusId: 'delayed', statusName: 'Delayed', count: delayedCount, percentage: delayedPct, healthStatus: 'delayed' },
            { statusId: 'completed', statusName: 'Completed', count: completedCount, percentage: completedPct },
        ];

        // ── Pipeline stages (each project lands in exactly one stage) ────────
        const stageCounts = { planning: 0, not_started: 0, in_progress: 0, under_review: 0, completed: 0, delayed: 0 };
        for (const e of evaluated) {
            const startsLater = e.item.startDate ? new Date(e.item.startDate) > now : false;
            if (e.isCompleted) stageCounts.completed++;
            else if (e.item.healthStatus === 'delayed') stageCounts.delayed++;
            else if (e.item.status === ProjectStatus.ON_HOLD || startsLater) stageCounts.planning++;
            else if (e.stats.inReview > 0 || (e.stats.total > 0 && e.stats.completed === e.stats.total)) stageCounts.under_review++;
            else if (e.stats.completed > 0) stageCounts.in_progress++;
            else stageCounts.not_started++;
        }
        const stageOrder: { id: keyof typeof stageCounts; label: string }[] = [
            { id: 'planning', label: 'Planning' },
            { id: 'not_started', label: 'Not Started' },
            { id: 'in_progress', label: 'In Progress' },
            { id: 'under_review', label: 'Under Review' },
            { id: 'completed', label: 'Completed' },
            { id: 'delayed', label: 'Delayed' },
        ];
        const stagePcts = distributePercentages(stageOrder.map((s) => stageCounts[s.id]));
        const pipelineStages: PipelineStageItem[] = stageOrder.map((s, i) => ({
            id: s.id,
            label: s.label,
            count: stageCounts[s.id],
            percentage: stagePcts[i],
            color: PIPELINE_COLORS[s.id],
        }));

        // ── Categories ───────────────────────────────────────────────────────
        const categoryMap = new Map<string, Omit<ProjectCategoryHealthSummary, 'completionPercentage'>>();
        for (const e of evaluated) {
            const raw = e.item.category || e.item.type || 'Other';
            const name = typeof raw === 'string' && raw.trim() ? raw.trim() : 'Other';
            const catId = `cat-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
            let cat = categoryMap.get(catId);
            if (!cat) {
                cat = {
                    categoryId: catId, categoryName: name, totalProjects: 0, completedProjects: 0, activeProjects: 0,
                    inProgressProjects: 0, pendingProjects: 0, onHoldProjects: 0, overdueProjects: 0,
                };
                categoryMap.set(catId, cat);
            }
            cat.totalProjects++;
            if (e.isCompleted) cat.completedProjects++;
            else if (e.item.status === ProjectStatus.ON_HOLD) cat.onHoldProjects++;
            else {
                cat.activeProjects++;
                if (e.stats.completed > 0) cat.inProgressProjects++;
                else cat.pendingProjects++;
            }
            if (!e.isCompleted && (e.item.overdueTasks > 0 || e.item.healthStatus === 'delayed')) cat.overdueProjects++;
        }
        const categories: ProjectCategoryHealthSummary[] = Array.from(categoryMap.values()).map((c) => ({
            ...c,
            completionPercentage: pct0(c.completedProjects, c.totalProjects),
        }));

        // ── Filter + paginate ───────────────────────────────────────────────
        const items = evaluated.map((e) => e.item);
        const filtered = statusFilter
            ? items.filter((p) => p.healthStatus === statusFilter && (statusFilter !== 'on_track' || p.status !== ProjectStatus.COMPLETED))
            : items;
        const total = filtered.length;
        const startIndex = (page - 1) * limit;

        return {
            meta,
            summary: {
                totalEvaluated,
                onTrack: { count: onTrackCount, percentage: onTrackPct },
                atRisk: { count: atRiskCount, percentage: atRiskPct },
                delayed: { count: delayedCount, percentage: delayedPct },
                completed: { count: completedCount, percentage: completedPct },
            },
            pipeline: { totalProjects: totalEvaluated, stages: pipelineStages },
            categories,
            statusDistribution,
            projects: filtered.slice(startIndex, startIndex + limit),
            pagination: { page, limit, total, totalPages: Math.ceil(total / limit) || 1 },
        };
    }
}
