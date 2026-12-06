import { isRecord } from "./normalizeHelpers";

/**
 * Read-only task telemetry: status enums alone do not describe what a device is doing.
 * The reported `task` supplies its route, progress and start time for display only;
 * the platform neither schedules tasks nor sends anything back to the device.
 * An explicit `task: null` clears the task; an absent key inherits the previous frame.
 */
export interface DeviceTask {
  id: string;
  /** Device-supplied task type, for display only. */
  type: string;
  /** Named endpoints; null when not reported. */
  from: string | null;
  to: string | null;
  /** One-based current step and total; null when not reported. */
  step: number | null;
  steps: number | null;
  stepName: string;
  /** ISO start time; null when not reported. */
  startedAt: string | null;
}

const text = (value: unknown): string =>
  typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "";
const textOrNull = (value: unknown): string | null => text(value) || null;
const positiveInt = (value: unknown): number | null => {
  const number = typeof value === "string" ? Number(value) : value;
  return typeof number === "number" && Number.isInteger(number) && number > 0 ? number : null;
};

/**
 * Parse snake_case telemetry or a camelCase snapshot. An absent key inherits `fallback`;
 * null, invalid objects and missing IDs clear the task. `toIso` lets the backend apply its
 * corrected frame clock while the frontend converts snapshot timestamps directly.
 */
export const parseDeviceTask = (
  raw: Record<string, unknown>,
  fallback: DeviceTask | null | undefined,
  toIso: (value: unknown) => string | null,
): DeviceTask | null => {
  if (!("task" in raw)) return fallback ?? null;
  const task = raw.task;
  if (!isRecord(task)) return null;
  const id = text(task.id);
  if (!id) return null;
  const steps = positiveInt(task.steps);
  const step = positiveInt(task.step);
  const startedAt = task.started_at ?? task.startedAt;
  return {
    id,
    type: text(task.type),
    from: textOrNull(task.from),
    to: textOrNull(task.to),
    // A step past the total is a reporting slip; clamp it rather than show 「第 5 / 4 步」.
    step: step !== null && steps !== null ? Math.min(step, steps) : step,
    steps,
    stepName: text(task.step_name ?? task.stepName),
    startedAt: startedAt === undefined || startedAt === null ? null : toIso(startedAt),
  };
};

/** Route such as 「取货位 P03 → 卸货位 D07」; one endpoint alone, or empty if neither exists. */
export const formatTaskRoute = (task: DeviceTask): string =>
  task.from && task.to ? `${task.from} → ${task.to}` : (task.to ?? task.from ?? "");

/** Progress such as 「第 2 / 4 步 · 装货」; only the step name when counts are absent. */
export const formatTaskStep = (task: DeviceTask): string => {
  const count =
    task.step !== null && task.steps !== null ? `第 ${task.step} / ${task.steps} 步` : "";
  return [count, task.stepName].filter(Boolean).join(" · ");
};
