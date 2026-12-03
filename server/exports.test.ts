import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "./config";
import { startServer, type ServerHandle } from "./http";
import { probeDurationMs, runProcess } from "./media/ffmpeg";
import { createPlatform } from "./platform";
import { openDatabase } from "./persist.mjs";
import type { PersistDatabase } from "./persist.d.mts";
import { resetRateLimits } from "./security";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function boot(): Promise<{ handle: ServerHandle; db: PersistDatabase; base: string; mediaRoot: string }> {
  const dir = mkdtempSync(join(tmpdir(), "vg-export-"));
  dirs.push(dir);
  const mediaRoot = join(dir, "media");
  const config = loadConfig({
    APP_AUTH_TOKEN: "owner-token",
    JOBS_DB_PATH: join(dir, "jobs.sqlite"),
    MEDIA_ROOT: mediaRoot,
    HOST: "127.0.0.1",
    FAL_KEY: "",
    ANTHROPIC_API_KEY: "",
  });
  const db = openDatabase(config.jobsDbPath);
  const platform = createPlatform(config, db);
  const handle = await startServer(platform, {
    port: 0,
    staticRoot: null,
    fetchImpl: async (url) => {
      throw new Error(`unexpected fetch ${String(url)}`);
    },
    anthropicClient: { messages: { async create() { throw new Error("Anthropic was called"); } } },
  });
  return { handle, db, base: `http://127.0.0.1:${handle.port}`, mediaRoot };
}

async function tool(base: string, name: string, input: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`${base}/editor/tools`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, input }),
  });
  const body = await response.json() as { output?: Record<string, unknown>; error?: { message?: string } };
  expect(response.status, JSON.stringify(body)).toBe(200);
  return body.output ?? {};
}

describe("timeline export", () => {
  it("refuses an empty timeline and still leaves health open without the owner token", async () => {
    resetRateLimits();
    const { handle, db, base } = await boot();
    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
    const created = await tool(base, "createProject", { name: "Empty", aspectRatio: "9:16" });
    const projectId = (created.project as { id: string }).id;
    const denied = await fetch(`${base}/jobs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "media.render", payload: {} }),
    });
    expect(denied.status).toBe(401);
    const exported = await fetch(`${base}/editor/exports`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId }),
    });
    const body = await exported.json() as { error?: { message?: string } };
    expect(exported.status).toBe(422);
    expect(body.error?.message).toMatch(/no clips/i);
    await handle.close();
    db.close();
  });

  it("renders clips, audio, text, and a trim to a downloadable 1080x1920 MP4 on the media volume", async () => {
    resetRateLimits();
    const { handle, db, base, mediaRoot } = await boot();
    const red = join(mediaRoot, "red.mp4");
    const blue = join(mediaRoot, "blue.mp4");
    const tone = join(mediaRoot, "tone.wav");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(mediaRoot, { recursive: true });
    expect((await runProcess("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=red:s=640x360:d=2:r=30", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", red])).code).toBe(0);
    expect((await runProcess("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=blue:s=480x854:d=1.2:r=30", "-f", "lavfi", "-i", "sine=frequency=880:duration=1.2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", blue])).code).toBe(0);
    expect((await runProcess("ffmpeg", ["-y", "-f", "lavfi", "-i", "sine=frequency=660:duration=1.5", "-c:a", "pcm_s16le", tone])).code).toBe(0);
    const redMs = await probeDurationMs(red);
    const blueMs = await probeDurationMs(blue);
    const toneMs = await probeDurationMs(tone);

    const created = await tool(base, "createProject", { name: "Vertical spot", aspectRatio: "9:16", width: 720, height: 1280, frameRate: 30 });
    const project = created.project as { id: string; version: number; tracks: Array<{ id: string; kind: string }> };
    let version = project.version;
    const videoTrack = project.tracks.find((track) => track.kind === "video");
    const audioTrack = project.tracks.find((track) => track.kind === "audio");
    expect(videoTrack && audioTrack).toBeTruthy();
    const redMedia = await tool(base, "importMedia", { projectId: project.id, expectedVersion: version, name: "Red", kind: "video", durationMs: redMs, fileName: "red.mp4" });
    version = redMedia.version as number;
    const blueMedia = await tool(base, "importMedia", { projectId: project.id, expectedVersion: version, name: "Blue", kind: "video", durationMs: blueMs, fileName: "blue.mp4" });
    version = blueMedia.version as number;
    const toneMedia = await tool(base, "importMedia", { projectId: project.id, expectedVersion: version, name: "Tone", kind: "audio", durationMs: toneMs, fileName: "tone.wav" });
    version = toneMedia.version as number;
    const redClip = await tool(base, "addClip", {
      projectId: project.id,
      expectedVersion: version,
      trackId: videoTrack?.id,
      mediaId: redMedia.mediaId,
      timelineStartMs: 0,
      sourceInMs: 500,
      sourceOutMs: 1500,
    });
    version = redClip.version as number;
    const blueClip = await tool(base, "addClip", {
      projectId: project.id,
      expectedVersion: version,
      trackId: videoTrack?.id,
      mediaId: blueMedia.mediaId,
      timelineStartMs: 1000,
      sourceInMs: 0,
      sourceOutMs: 1000,
    });
    version = blueClip.version as number;
    const sped = await tool(base, "setClipSpeed", { projectId: project.id, expectedVersion: version, clipId: blueClip.clipId, speed: 2 });
    version = sped.version as number;
    const audioClip = await tool(base, "addClip", {
      projectId: project.id,
      expectedVersion: version,
      trackId: audioTrack?.id,
      mediaId: toneMedia.mediaId,
      timelineStartMs: 0,
      sourceInMs: 0,
      sourceOutMs: toneMs,
    });
    version = audioClip.version as number;
    const volume = await tool(base, "setVolume", { projectId: project.id, expectedVersion: version, clipId: audioClip.clipId, volume: 0.8 });
    version = volume.version as number;
    const captionTrack = await tool(base, "addCaptionTrack", { projectId: project.id, expectedVersion: version, name: "Titles", preset: "short-form" });
    version = captionTrack.version as number;
    await tool(base, "addTextOverlay", {
      projectId: project.id,
      expectedVersion: version,
      trackId: captionTrack.trackId,
      clipId: redClip.clipId,
      text: "Hello export",
      sourceStartMs: 600,
      sourceEndMs: 1100,
    });

    const startedResponse = await fetch(`${base}/editor/exports`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: project.id }),
    });
    const started = await startedResponse.json() as { exportId: string; status: string; percent: number | null; message: string; downloadPath: string | null };
    expect(startedResponse.status).toBe(202);
    expect(started.percent).toBeNull();
    expect(started.downloadPath).toBeNull();

    let current = started;
    const deadline = Date.now() + 45_000;
    while (current.status !== "completed" && current.status !== "failed" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      const polled = await fetch(`${base}/editor/exports/${current.exportId}`);
      expect(polled.status).toBe(200);
      current = await polled.json() as typeof started;
      if (typeof current.percent === "number") expect(current.percent).toBeGreaterThanOrEqual(0);
      if (typeof current.percent === "number") expect(current.percent).toBeLessThanOrEqual(100);
    }
    expect(current.status, current.message).toBe("completed");
    expect(current.downloadPath).toBe(`/api/editor/exports/${current.exportId}/file`);
    expect(existsSync(join(mediaRoot, `${current.exportId}.mp4`))).toBe(true);
    expect(existsSync(join(mediaRoot, `${current.exportId}.part.mp4`))).toBe(false);

    const download = await fetch(`${base}${current.downloadPath}`);
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toContain("video/mp4");
    expect(download.headers.get("content-disposition")).toContain("attachment;");
    expect(download.headers.get("content-disposition")).toContain("Vertical-spot.mp4");
    const bytes = Buffer.from(await download.arrayBuffer());
    expect(bytes.subarray(0, 32).toString("latin1")).toContain("ftyp");

    const output = join(mediaRoot, `${current.exportId}.mp4`);
    const probed = await runProcess("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type,width,height", "-of", "json", output]);
    expect(probed.code).toBe(0);
    const info = JSON.parse(probed.stdout.toString("utf8")) as { format?: { duration?: string }; streams?: Array<{ codec_type?: string; width?: number; height?: number }> };
    expect(Number(info.format?.duration)).toBeGreaterThan(1.3);
    expect(Number(info.format?.duration)).toBeLessThan(1.7);
    const video = info.streams?.find((stream) => stream.codec_type === "video");
    const audio = info.streams?.find((stream) => stream.codec_type === "audio");
    expect(video).toMatchObject({ width: 1080, height: 1920 });
    expect(audio?.codec_type).toBe("audio");

    const loud = await runProcess("ffmpeg", ["-v", "info", "-i", output, "-af", "volumedetect", "-f", "null", "-"]);
    const mean = /mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/.exec(loud.stderr);
    expect(Number(mean?.[1])).toBeGreaterThan(-45);

    const frame = join(mediaRoot, "frame.raw");
    expect((await runProcess("ffmpeg", ["-y", "-ss", "0.30", "-i", output, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", frame])).code).toBe(0);
    const { readFileSync } = await import("node:fs");
    const pixels = readFileSync(frame);
    expect(pixels.length).toBe(1080 * 1920 * 3);
    const at = (x: number, y: number) => {
      const index = (y * 1080 + x) * 3;
      return [pixels[index] ?? 0, pixels[index + 1] ?? 0, pixels[index + 2] ?? 0];
    };
    const redBand = at(80, 900);
    expect(redBand[0]).toBeGreaterThan(180);
    expect(redBand[1]).toBeLessThan(40);
    let white = 0;
    for (let y = 700; y < 1300; y += 6) {
      for (let x = 200; x < 880; x += 6) {
        const [r, g, b] = at(x, y);
        if (r > 220 && g > 220 && b > 220) white += 1;
      }
    }
    expect(white).toBeGreaterThan(10);

    const later = join(mediaRoot, "later.raw");
    expect((await runProcess("ffmpeg", ["-y", "-ss", "1.20", "-i", output, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", later])).code).toBe(0);
    const bluePixels = readFileSync(later);
    const blueAt = (bluePixels[(960 * 1080 + 540) * 3 + 2] ?? 0);
    expect(blueAt).toBeGreaterThan(180);

    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
    await handle.close();
    db.close();
  });
});
