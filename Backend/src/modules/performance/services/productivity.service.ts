import {
    AttendanceMetricsDto,
    ProductivityRating,
    ProductivityScoreDto,
    TaskMetricsDto,
    TimeTrackingMetricsDto,
} from '../performance.types';

/** Base weights. Components without data are dropped and the rest re-normalised to sum to 1. */
export const PRODUCTIVITY_WEIGHTS = {
    production: 0.4,
    task: 0.3,
    attendance: 0.15,
    focus: 0.15,
} as const;

const clampPct = (ratio: number) => Math.min(100, Math.max(0, Math.round(ratio * 100)));

export const ratingFor = (score: number | null): ProductivityRating => {
    if (score === null) return 'NO_DATA';
    if (score >= 85) return 'EXCELLENT';
    if (score >= 70) return 'GOOD';
    if (score >= 50) return 'AVERAGE';
    return 'NEEDS_IMPROVEMENT';
};

export class ProductivityService {
    /**
     * Single source of truth for the productivity score (pure, deterministic).
     *
     * Components (each 0-100, or null when there is no data for the period):
     *  - production (40%) = tracked WORK minutes ÷ attendance worked minutes, capped at 100.
     *                       null when the user has no attendance time (nothing to compare against).
     *  - task       (30%) = tasks completed in period ÷ tasks in scope.   null when no tasks in scope.
     *  - attendance (15%) = days checked in ÷ expected working days, capped at 100.
     *                       null when there were no expected working days.
     *  - focus      (15%) = WORK ÷ (WORK + BREAK + HOLD) tracked time.    null when nothing tracked.
     *
     * score = Σ(component × weight) over non-null components, with weights re-normalised to sum to 1,
     * rounded to the nearest integer. null (rating NO_DATA) when every component is null.
     * Missing data is never treated as 0 or 100.
     */
    public static calculateScore(
        attendance: AttendanceMetricsDto,
        tracking: TimeTrackingMetricsDto,
        tasks: TaskMetricsDto
    ): ProductivityScoreDto {
        const productionScore =
            attendance.totalCheckedInMinutes > 0
                ? clampPct(tracking.workMinutes / attendance.totalCheckedInMinutes)
                : null;

        const taskScore = tasks.completionRatePercentage;

        const attendanceScore = attendance.attendanceRatePercentage;

        const focusScore =
            tracking.totalTrackedMinutes > 0
                ? clampPct(tracking.workMinutes / tracking.totalTrackedMinutes)
                : null;

        const parts: Array<[keyof typeof PRODUCTIVITY_WEIGHTS, number | null]> = [
            ['production', productionScore],
            ['task', taskScore],
            ['attendance', attendanceScore],
            ['focus', focusScore],
        ];

        const weightWithData = parts.reduce((s, [k, v]) => (v === null ? s : s + PRODUCTIVITY_WEIGHTS[k]), 0);

        const appliedWeights = { production: 0, task: 0, attendance: 0, focus: 0 };
        let score: number | null = null;

        if (weightWithData > 0) {
            let raw = 0;
            for (const [k, v] of parts) {
                if (v === null) continue;
                const w = PRODUCTIVITY_WEIGHTS[k] / weightWithData;
                appliedWeights[k] = Math.round(w * 10_000) / 10_000;
                raw += v * w;
            }
            score = Math.min(100, Math.max(0, Math.round(raw)));
        }

        return {
            score,
            rating: ratingFor(score),
            breakdown: { productionScore, taskScore, attendanceScore, focusScore },
            appliedWeights,
        };
    }
}
