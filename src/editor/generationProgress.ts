/** A percent Fal actually reported. Queue position and elapsed time are not percents. */
export function reportedPercent(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) return null;
  // A fraction in (0, 1) is not a 0–100 percent. Do not scale it.
  if (value > 0 && value < 1) return null;
  return value;
}

/** Read a percent from a Fal queue status object. Ignores queue position and metrics. */
export function percentFromFalStatus(status: unknown): number | null {
  if (!status || typeof status !== "object") return null;
  const record = status as Record<string, unknown>;
  return reportedPercent(record.percent) ?? reportedPercent(record.progress);
}

export type GenerationProgressCopy = { label: "Queued" | "Working"; percent: number | null };

/** Hide the indicator once the job is finished. Otherwise show Queued, Working, and a percent only when Fal reported one. */
export function generationProgressCopy(input: { status: string; percent: number | null }): GenerationProgressCopy | null {
  if (input.status === "completed" || input.status === "failed" || input.status === "cancelled") return null;
  const percent = reportedPercent(input.percent);
  const label = input.status === "processing" ? "Working" : "Queued";
  return { label, percent };
}

export function generationProgressText(copy: GenerationProgressCopy): string {
  if (copy.percent == null) return copy.label;
  return `${copy.label} · ${formatReportedPercent(copy.percent)}`;
}

export function formatReportedPercent(percent: number): string {
  return `${percent}%`;
}
