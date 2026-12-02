import { describe, expect, it } from "vitest";
import { generationProgressCopy, generationProgressText, percentFromFalStatus, reportedPercent } from "./generationProgress";

describe("generation progress", () => {
  it("uses a percent only when Fal queue status reports one", () => {
    expect(percentFromFalStatus({ status: "IN_QUEUE", queue_position: 2 })).toBeNull();
    expect(percentFromFalStatus({ status: "IN_PROGRESS", logs: [] })).toBeNull();
    expect(percentFromFalStatus({ metrics: { inference_time: 3.4 } })).toBeNull();
    expect(percentFromFalStatus({ percent: 40 })).toBe(40);
    expect(percentFromFalStatus({ progress: 40 })).toBe(40);
    expect(percentFromFalStatus({ progress: 0.4 })).toBeNull();
    expect(percentFromFalStatus({ percent: "40" })).toBeNull();
    expect(percentFromFalStatus({ percent: 140 })).toBeNull();
    expect(percentFromFalStatus({ percent: -1 })).toBeNull();
    expect(percentFromFalStatus({ percent: 0 })).toBe(0);
    expect(reportedPercent(100)).toBe(100);
    expect(generationProgressCopy({ status: "queued", percent: null })).toEqual({ label: "Queued", percent: null });
    expect(generationProgressText({ label: "Queued", percent: null })).toBe("Queued");
    expect(generationProgressCopy({ status: "processing", percent: null })).toEqual({ label: "Working", percent: null });
    expect(generationProgressText({ label: "Working", percent: null })).toBe("Working");
    expect(generationProgressCopy({ status: "processing", percent: 35 })).toEqual({ label: "Working", percent: 35 });
    expect(generationProgressText({ label: "Working", percent: 35 })).toBe("Working · 35%");
    expect(generationProgressCopy({ status: "processing", percent: 0.4 })).toEqual({ label: "Working", percent: null });
    expect(generationProgressCopy({ status: "queued", percent: 0 })).toEqual({ label: "Queued", percent: 0 });
    expect(generationProgressText({ label: "Queued", percent: 0 })).toBe("Queued · 0%");
    expect(generationProgressCopy({ status: "completed", percent: 100 })).toBeNull();
    expect(generationProgressCopy({ status: "failed", percent: null })).toBeNull();
    expect(generationProgressCopy({ status: "cancelled", percent: 20 })).toBeNull();
  });
});
