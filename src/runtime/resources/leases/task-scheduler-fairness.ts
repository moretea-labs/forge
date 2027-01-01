export type ResourceTaskPriority = 'low' | 'normal' | 'high' | 'critical';

export const RESOURCE_TASK_PRIORITY_WEIGHTS: Readonly<Record<ResourceTaskPriority, number>> = Object.freeze({
  low: 10,
  normal: 50,
  high: 80,
  critical: 100,
});

export const RESOURCE_TASK_AGING_STEP_MS = 60_000;
export const RESOURCE_TASK_AGING_POINTS_PER_STEP = 10;
export const RESOURCE_TASK_MAX_AGING_BOOST = 40;

export interface AgedResourceTaskLike {
  priority: ResourceTaskPriority;
  priorityScore: number;
  createdAt: string;
}

/**
 * Deterministic bounded wait-time aging to prevent starvation of lower-priority
 * queued tasks under continuous high-priority load, while preserving strict
 * emergency precedence for `critical` tasks.
 */
export function effectiveResourceTaskPriorityScore(task: AgedResourceTaskLike, nowMs: number): number {
  if (task.priority === 'critical') return task.priorityScore;
  const createdMs = Date.parse(task.createdAt);
  if (!Number.isFinite(createdMs) || !Number.isFinite(nowMs)) return task.priorityScore;
  const waitMs = Math.max(0, nowMs - createdMs);
  const agingBoost = Math.min(
    RESOURCE_TASK_MAX_AGING_BOOST,
    Math.floor(waitMs / RESOURCE_TASK_AGING_STEP_MS) * RESOURCE_TASK_AGING_POINTS_PER_STEP,
  );
  return Math.min(RESOURCE_TASK_PRIORITY_WEIGHTS.critical - 1, task.priorityScore + agingBoost);
}

export function sortQueuedResourceTasks<T extends AgedResourceTaskLike>(tasks: readonly T[], nowMs: number): T[] {
  return [...tasks].sort((left, right) => {
    const rightScore = effectiveResourceTaskPriorityScore(right, nowMs);
    const leftScore = effectiveResourceTaskPriorityScore(left, nowMs);
    if (rightScore !== leftScore) return rightScore - leftScore;
    return Date.parse(left.createdAt) - Date.parse(right.createdAt);
  });
}
