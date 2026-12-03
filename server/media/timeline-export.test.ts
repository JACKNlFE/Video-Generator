import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Project } from "../../src/editor/schema";
import { consumeFfmpegProgress, exportFrameSize, planTimeline, readOutTimeMs } from "./timeline-export";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("timeline export planning", () => {
  it("uses 1080x1920 for 9:16 and a 1080-based frame for the other aspects", () => {
    expect(exportFrameSize("9:16")).toEqual({ width: 1080, height: 1920 });
    expect(exportFrameSize("16:9")).toEqual({ width: 1920, height: 1080 });
    expect(exportFrameSize("1:1")).toEqual({ width: 1080, height: 1080 });
    expect(exportFrameSize("4:5")).toEqual({ width: 1080, height: 1350 });
    expect(exportFrameSize("4:3")).toEqual({ width: 1440, height: 1080 });
  });

  it("reads a clock time from FFmpeg progress and ignores the misnamed millisecond field", () => {
    expect(readOutTimeMs("out_time=00:00:01.984000\n")).toBe(1984);
    expect(readOutTimeMs("out_time=N/A\nout_time_ms=998458\n")).toBeNull();
    const seen: number[] = [];
    const rest = consumeFfmpegProgress(
      "frame=0\nout_time_ms=998458\nout_time=N/A\nprogress=continue\nframe=30\nout_time=00:00:01.500000\nprogress=end\n",
      2_000,
      (percent) => seen.push(percent),
    );
    expect(rest).toBe("");
    expect(seen).toEqual([75]);
  });

  it("plans a 1080x1920 timeline from the aspect ratio, including a trimmed clip", () => {
    const dir = mkdtempSync(join(tmpdir(), "vg-plan-"));
    dirs.push(dir);
    writeFileSync(join(dir, "red.mp4"), "not-a-real-video");
    const ids = {
      project: "11111111-1111-4111-8111-111111111111",
      media: "22222222-2222-4222-8222-222222222222",
      track: "33333333-3333-4333-8333-333333333333",
      clip: "44444444-4444-4444-8444-444444444444",
    };
    const project: Project = {
      id: ids.project,
      name: "Vertical",
      version: 1,
      settings: { aspectRatio: "9:16", width: 720, height: 1280, frameRate: 30 },
      media: [{ id: ids.media, name: "Red", kind: "video", durationMs: 2000, fileName: "red.mp4" }],
      tracks: [{ id: ids.track, name: "Video 1", kind: "video", index: 0 }],
      clips: [{
        id: ids.clip,
        trackId: ids.track,
        mediaId: ids.media,
        name: "Red",
        timelineStartMs: 0,
        sourceInMs: 500,
        sourceOutMs: 1500,
      }],
    };
    const planned = planTimeline({
      project,
      mediaRoot: dir,
      probes: new Map([[ids.clip, { width: 640, height: 360, hasVideo: true, hasAudio: true }]]),
      fontFamily: null,
      assPath: null,
      fontsDir: null,
    });
    expect("error" in planned).toBe(false);
    if ("error" in planned) return;
    expect(planned.width).toBe(1080);
    expect(planned.height).toBe(1920);
    expect(planned.filter).toContain("trim=start=0.500:end=1.500");
    expect(planned.inputs[0]?.join(" ")).toContain("s=1080x1920");
    expect(planned.hasAudio).toBe(true);
    expect(planned.durationMs).toBe(1000);
  });
});
