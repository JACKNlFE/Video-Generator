import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { percentFromFalStatus, reportedPercent } from "../../src/editor/generationProgress";
import { executeTool } from "../../src/editor/registry";
import { aspectRatios, MAX_MS, type Project } from "../../src/editor/schema";
import { edit, fail, type EditorStore, type ToolError, type ToolResult } from "../../src/editor/store";
import type { AppConfig } from "../config";
import { limitsFrom } from "../cost";
import { applyWebhook, budgetRoom, createJob, getJob, releaseReservation, reserve, type JobRecord, type PersistDatabase } from "../persist.mjs";
import { findTextToVideo, supportsGenerateAudio, veoSilentHoldMicros } from "../providers/fal-catalog";
import { MEDIA_EXTENSIONS } from "./ffmpeg";
import { submitFalGeneration, type FalGenerationInput } from "./generate";

export const QUEUE_TEXT_TO_VIDEO = "queueTextToVideo";

export const CHOOSE_MODEL_MESSAGE = "Choose Google Veo, Seedance, or Kling. No video was made.";

export const USE_GENERATION_MESSAGE = "Describe the video in Video generation and choose Google Veo, Seedance, or Kling. No video was made.";

type AspectRatio = (typeof aspectRatios)[number];

const aspectSchema = z.enum(aspectRatios);

const FRAMES: Record<AspectRatio, { width: number; height: number }> = {
  "16:9": { width: 1920, height: 1080 },
  "9:16": { width: 1080, height: 1920 },
  "1:1": { width: 1080, height: 1080 },
  "4:5": { width: 1080, height: 1350 },
  "4:3": { width: 1440, height: 1080 },
};

export type FalMedia = { bytes: Buffer; extension?: string } | { url: string };

export type FalQueueSnapshot = {
  state: "queued" | "processing" | "completed" | "failed";
  /** 0–100 only when Fal's queue status included a percent. Omit when it did not. */
  percent?: number;
  media?: FalMedia;
  error?: string;
};

/** Tests pass a fake. The live client is used only when no fake is injected. */
export type FalQueueClient = {
  submit(endpointId: string, input: FalGenerationInput, options?: { webhookUrl?: string }): Promise<{ request_id: string; media?: FalMedia }>;
  status?(endpointId: string, requestId: string): Promise<FalQueueSnapshot>;
};

export type GenerationPoll = {
  projectId: string | null;
  version: number | null;
  jobId: string;
  status: string;
  message: string;
  percent: number | null;
  clipId: string | null;
};

/** Public Fal callback URL. Null when WEBHOOK_BASE_URL is unset. */
export function falWebhookUrl(webhookBaseUrl: string | null): string | null {
  if (!webhookBaseUrl) return null;
  try {
    const root = webhookBaseUrl.endsWith("/") ? webhookBaseUrl : `${webhookBaseUrl}/`;
    return new URL("webhooks/fal", root).toString();
  } catch {
    return null;
  }
}

export function asksForNewVideo(text: string): boolean {
  return /\b(make|create|generate)\b/i.test(text) && /\bvideo\b/i.test(text);
}

export function durationMsFromRequest(text: string): number | null {
  const match = /(\d+(?:\.\d+)?)\s*(?:seconds|second|secs|sec|s)\b/i.exec(text);
  if (!match?.[1]) return null;
  const ms = Math.round(Number(match[1]) * 1000);
  if (!Number.isInteger(ms) || ms < 1000 || ms > MAX_MS) return null;
  return ms;
}

export function aspectFromRequest(text: string): AspectRatio {
  if (/\b(vertical|portrait|9:16)\b/i.test(text)) return "9:16";
  if (/\b(square|1:1)\b/i.test(text)) return "1:1";
  if (/\b4:5\b/.test(text)) return "4:5";
  if (/\b4:3\b/.test(text)) return "4:3";
  return "16:9";
}

export type VideoRequest = { prompt: string; durationMs: number; aspectRatio: AspectRatio };

export function readVideoRequest(input: Record<string, unknown>, userText: string): VideoRequest | { error: string } {
  const rawPrompt = typeof input.prompt === "string" && input.prompt.trim() ? input.prompt : userText;
  const prompt = rawPrompt.trim().slice(0, 2000);
  if (!prompt) return { error: "The video request was empty. No video was made." };
  const fromTool = typeof input.durationMs === "number" && Number.isFinite(input.durationMs) ? coerceDuration(input.durationMs) : null;
  const durationMs = fromTool ?? durationMsFromRequest(`${userText}\n${prompt}`);
  if (!durationMs) return { error: "Say how long the video should be, in seconds. No video was made." };
  const parsedAspect = aspectSchema.safeParse(input.aspectRatio);
  const aspectRatio = parsedAspect.success ? parsedAspect.data : aspectFromRequest(`${userText}\n${prompt}`);
  return { prompt, durationMs, aspectRatio };
}

export function jobStateMessage(status: string, placed: boolean): string {
  if (placed && status === "completed") return "The text-to-video job is completed. The clip is on the timeline.";
  if (placed) return `The clip is on the timeline. The text-to-video job is ${status}.`;
  if (status === "queued" || status === "submitted" || status === "processing") {
    return `The text-to-video job is ${status}. Fal has not returned media, so no clip was added to the timeline.`;
  }
  return `The text-to-video job is ${status}. No video was made.`;
}

export function assistantReply(input: { userText: string; modelText: string; tool: ToolResult | null }): string {
  if (asksForNewVideo(input.userText) && !input.tool) return USE_GENERATION_MESSAGE;
  if (input.tool?.tool === QUEUE_TEXT_TO_VIDEO) {
    if (input.tool.ok) {
      const message = (input.tool.output as { message?: unknown }).message;
      if (typeof message === "string" && message.trim()) return message;
    } else {
      return input.tool.error.message;
    }
  }
  return input.modelText;
}

export function locateProviderMedia(result: unknown): FalMedia | null {
  if (!result || typeof result !== "object") return null;
  const record = result as Record<string, unknown>;
  const video = record.video;
  if (video && typeof video === "object") {
    const url = (video as { url?: unknown }).url;
    if (typeof url === "string" && isHttp(url)) return { url };
  }
  if (typeof record.url === "string" && isHttp(record.url)) return { url: record.url };
  return null;
}

export function falQueueClient(apiKey: string): FalQueueClient {
  return {
    async submit(endpointId, input, options) {
      const { fal } = await import("@fal-ai/client");
      fal.config({ credentials: apiKey });
      const submitted = await fal.queue.submit(endpointId, {
        input,
        ...(options?.webhookUrl ? { webhookUrl: options.webhookUrl } : {}),
      });
      return { request_id: submitted.request_id };
    },
    async status(endpointId, requestId) {
      const { fal } = await import("@fal-ai/client");
      fal.config({ credentials: apiKey });
      const update = await fal.queue.status(endpointId, { requestId });
      const percent = percentFromFalStatus(update);
      const withPercent = percent == null ? {} : { percent };
      if (update.status === "IN_QUEUE") return { state: "queued", ...withPercent };
      if (update.status === "IN_PROGRESS") return { state: "processing", ...withPercent };
      const error = readFalError(update);
      if (error) return { state: "failed", error };
      const result = await fal.queue.result(endpointId, { requestId });
      const media = locateProviderMedia(result.data) ?? locateProviderMedia(result);
      return media ? { state: "completed", media, ...withPercent } : { state: "completed", ...withPercent };
    },
  };
}

function releaseHold(db: PersistDatabase, reservationId: string | null, now: string): void {
  if (!reservationId) return;
  releaseReservation(db, reservationId, now);
}

function reserveGeneration(db: PersistDatabase, config: AppConfig, projectId: string, endpointId: string, now: string, holdMicros: number | null): { ok: true; reservationId: string | null } | { ok: false; code: string; message: string; scope?: string } {
  const limits = limitsFrom(config);
  const runId = limits.runMicros != null ? crypto.randomUUID() : null;
  const room = budgetRoom(db, { limits, now, projectId, runId });
  if (!room.ok) return { ok: false, code: room.code, message: room.message };
  if (room.roomMicros == null) return { ok: true, reservationId: null };
  if (!Number.isInteger(room.roomMicros) || room.roomMicros <= 0) {
    const scope = room.scope ?? "budget";
    return { ok: false, code: "budget_exceeded", message: `The ${scope} spending limit would be exceeded.`, scope };
  }
  // A null hold still reserves the whole remaining room. A silent Veo hold is the audio-off rate.
  const estimatedMicros = holdMicros ?? room.roomMicros;
  const reserved = reserve(db, {
    estimatedMicros,
    limits,
    now,
    projectId,
    runId,
    providerId: "fal",
    operation: "video.generate",
    modelId: endpointId,
    unit: "usd",
  });
  if (!reserved.ok) {
    const scope = typeof reserved.scope === "string" ? reserved.scope : undefined;
    return { ok: false, code: reserved.code, message: reserved.message, scope };
  }
  return { ok: true, reservationId: reserved.reservation.id };
}

export async function queueTextToVideo(input: {
  config: AppConfig;
  db: PersistDatabase;
  store: EditorStore;
  projectId: string;
  expectedVersion: number;
  prompt: string;
  durationMs: number;
  aspectRatio: AspectRatio;
  endpointId: string;
  /** Omitted keeps Fal's audio default. False asks Veo for a silent clip. */
  generateAudio?: boolean;
  /** Catalog prices are null. The page does not send a price. Tests may still pass one; it is not used as a per-second rate. */
  estimateMicros?: number | null;
  now: string;
  falClient?: FalQueueClient | null;
  fetchImpl?: typeof fetch;
}): Promise<ToolResult> {
  const selected = findTextToVideo(input.endpointId);
  if (!selected) return fail(QUEUE_TEXT_TO_VIDEO, "INVALID_EDIT", CHOOSE_MODEL_MESSAGE, { reason: "unknown_model" });
  const endpointId = selected.endpointId;
  if (input.generateAudio !== undefined && !supportsGenerateAudio(endpointId)) {
    return fail(QUEUE_TEXT_TO_VIDEO, "INVALID_EDIT", "Only Google Veo can turn audio on or off. No video was made.", { reason: "unsupported_audio" });
  }
  if (!input.config.falKey) {
    return fail(QUEUE_TEXT_TO_VIDEO, "INVALID_EDIT", "FAL_KEY is not set. No generation was submitted. No video was made.", { reason: "not_configured" });
  }
  const silent = input.generateAudio === false;
  const held = reserveGeneration(input.db, input.config, input.projectId, endpointId, input.now, silent ? veoSilentHoldMicros() : null);
  if (!held.ok) {
    const pricing = silent && held.code === "budget_exceeded" ? " Silent Veo is counted at $0.20 per second for 8 seconds." : "";
    return fail(QUEUE_TEXT_TO_VIDEO, "INVALID_EDIT", `${held.message}${pricing} No video was made.`, { reason: held.code, scope: held.scope });
  }
  let submitted: { request_id: string; media?: FalMedia } | undefined;
  let gated: Awaited<ReturnType<typeof submitFalGeneration>>;
  try {
    gated = await submitFalGeneration(input.config, {
      endpointId,
      prompt: input.prompt,
      projectId: input.projectId,
      estimateMicros: selected.priceUsd,
      generateAudio: input.generateAudio,
    }, async (id, body) => {
      const client = input.falClient ?? falQueueClient(input.config.falKey ?? "");
      const webhookUrl = falWebhookUrl(input.config.webhookBaseUrl);
      const result = await client.submit(id, body, webhookUrl ? { webhookUrl } : undefined);
      submitted = result;
      return { request_id: result.request_id };
    });
  } catch {
    releaseHold(input.db, held.reservationId, input.now);
    return fail(QUEUE_TEXT_TO_VIDEO, "INVALID_EDIT", "The text-to-video job was not submitted. No video was made.", { reason: "submit_failed" });
  }
  if (!gated.ok) {
    releaseHold(input.db, held.reservationId, input.now);
    return fail(QUEUE_TEXT_TO_VIDEO, "INVALID_EDIT", `${gated.message} No video was made.`, { reason: gated.code });
  }
  const ready = submitted;
  if (!ready?.request_id) {
    releaseHold(input.db, held.reservationId, input.now);
    return fail(QUEUE_TEXT_TO_VIDEO, "INVALID_EDIT", "The text-to-video job was not submitted. No video was made.", { reason: "submit_failed" });
  }

  const framed = applyFrame(input.store, input.projectId, input.expectedVersion, input.aspectRatio);
  let version = framed.ok ? framed.version : input.expectedVersion;
  let generationId: string | null = null;
  if (framed.ok) {
    const recorded = executeTool(input.store, "generateVideo", {
      projectId: input.projectId,
      expectedVersion: version,
      endpointId,
      prompt: input.prompt,
    });
    if (recorded.ok) {
      version = (recorded.output as { version: number }).version;
      generationId = (recorded.output as { generationId: string }).generationId;
    }
  }

  const created = createJob(input.db, {
    now: input.now,
    kind: "video.generate",
    projectId: input.projectId,
    reservationId: held.reservationId,
    providerRequestId: ready.request_id,
    payload: {
      prompt: input.prompt,
      durationMs: input.durationMs,
      aspectRatio: input.aspectRatio,
      endpointId,
      generationId,
      ...(input.generateAudio === undefined ? {} : { generateAudio: input.generateAudio }),
    },
  });
  if (!created.ok) return fail(QUEUE_TEXT_TO_VIDEO, "INVALID_EDIT", "The text-to-video job was not stored. No video was made.");

  const loaded = await loadMedia(ready.media, input.fetchImpl ?? fetch);
  if (!loaded) {
    const suffix = framed.ok ? "" : ` ${framed.error.message}`;
    return okResult(input.projectId, version, created.job.id, created.job.status, `${jobStateMessage(created.job.status, false)}${suffix}`, null);
  }

  const placed = placeClip(input.store, input.config.mediaRoot, {
    projectId: input.projectId,
    version,
    generationId,
    durationMs: input.durationMs,
    bytes: loaded.bytes,
    extension: loaded.extension,
  });
  if (!placed.ok) return okResult(input.projectId, version, created.job.id, created.job.status, `${jobStateMessage(created.job.status, false)} ${placed.error.message}`, null);

  const completed = applyWebhook(input.db, {
    provider: "fal",
    deliveryId: `submit:${ready.request_id}`,
    providerRequestId: ready.request_id,
    now: input.now,
    outcome: "completed",
    result: { fileName: placed.fileName },
  });
  const status = completed.ok && completed.job ? completed.job.status : created.job.status;
  return okResult(input.projectId, placed.version, created.job.id, status, jobStateMessage(status, true), placed.clipId);
}

const generationPolls = new Map<string, Promise<{ ok: true; placed: boolean; poll: GenerationPoll } | { ok: false; code: string; message: string }>>();

export function pollTextToVideo(input: {
  config: AppConfig;
  db: PersistDatabase;
  store: EditorStore;
  jobId: string;
  now: string;
  falClient?: FalQueueClient | null;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: true; placed: boolean; poll: GenerationPoll } | { ok: false; code: string; message: string }> {
  const current = generationPolls.get(input.jobId);
  if (current) return current;
  const run = pollTextToVideoOnce(input).finally(() => {
    if (generationPolls.get(input.jobId) === run) generationPolls.delete(input.jobId);
  });
  generationPolls.set(input.jobId, run);
  return run;
}

async function pollTextToVideoOnce(input: {
  config: AppConfig;
  db: PersistDatabase;
  store: EditorStore;
  jobId: string;
  now: string;
  falClient?: FalQueueClient | null;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: true; placed: boolean; poll: GenerationPoll } | { ok: false; code: string; message: string }> {
  const job = getJob(input.db, input.jobId);
  if (!job || job.kind !== "video.generate") return { ok: false, code: "not_found", message: "Generation not found." };
  const fetchImpl = input.fetchImpl ?? fetch;
  if (job.status === "completed" || job.status === "failed" || job.status === "cancelled") {
    const placed = job.status === "completed" ? await attachCompletedVideo({ store: input.store, config: input.config, job, fetchImpl }) : false;
    return { ok: true, placed, poll: pollView(input.store, getJob(input.db, job.id) ?? job, null) };
  }

  const target = videoJobTarget(job);
  const client = input.falClient ?? (input.config.falKey ? falQueueClient(input.config.falKey) : null);
  if (!target || !client?.status) return { ok: true, placed: false, poll: pollView(input.store, job, null) };

  let snapshot: FalQueueSnapshot;
  try {
    snapshot = await client.status(target.endpointId, target.requestId);
  } catch {
    return { ok: true, placed: false, poll: pollView(input.store, job, null) };
  }

  const percent = reportedPercent(snapshot.percent);
  if (snapshot.state === "failed") {
    applyWebhook(input.db, {
      provider: "fal",
      deliveryId: `poll:${target.requestId}:failed`,
      providerRequestId: target.requestId,
      now: input.now,
      outcome: "failed",
      error: { code: "provider_failed", message: snapshot.error?.trim() || "Fal reported an error.", retryable: true },
    });
    return { ok: true, placed: false, poll: pollView(input.store, getJob(input.db, job.id) ?? job, null) };
  }

  if (snapshot.state === "processing" && (job.status === "queued" || job.status === "pending")) {
    applyWebhook(input.db, {
      provider: "fal",
      deliveryId: `poll:${target.requestId}:processing`,
      providerRequestId: target.requestId,
      now: input.now,
      outcome: "processing",
    });
  }

  const mediaUrl = snapshot.media && "url" in snapshot.media ? snapshot.media.url : null;
  if (snapshot.state !== "completed" || !mediaUrl) {
    return { ok: true, placed: false, poll: pollView(input.store, getJob(input.db, job.id) ?? job, percent) };
  }

  const loaded = await loadMedia({ url: mediaUrl }, fetchImpl);
  if (!loaded) return { ok: true, placed: false, poll: pollView(input.store, getJob(input.db, job.id) ?? job, percent) };

  const completed = applyWebhook(input.db, {
    provider: "fal",
    deliveryId: `poll:${target.requestId}`,
    providerRequestId: target.requestId,
    now: input.now,
    outcome: "completed",
    result: { video: { url: mediaUrl } },
  });
  const latest = getJob(input.db, job.id) ?? (completed.ok ? completed.job : null) ?? job;
  if (latest.status !== "completed") return { ok: true, placed: false, poll: pollView(input.store, latest, percent) };
  const placed = placeLoadedClip(input.store, input.config.mediaRoot, latest, loaded);
  return { ok: true, placed, poll: pollView(input.store, latest, null) };
}

export async function attachCompletedVideo(input: {
  store: EditorStore;
  config: AppConfig;
  job: JobRecord;
  fetchImpl: typeof fetch;
}): Promise<boolean> {
  if (input.job.kind !== "video.generate" || input.job.status !== "completed") return false;
  const payload = videoPayload(input.job);
  if (!payload) return false;
  const session = input.store.sessions.get(payload.projectId);
  if (!session) return false;
  const generation = payload.generationId ? (session.project.generations ?? []).find((item) => item.id === payload.generationId) : undefined;
  if (generation?.fileName) return false;
  const loaded = await loadMedia(locateProviderMedia(input.job.result) ?? undefined, input.fetchImpl);
  if (!loaded) return false;
  return placeLoadedClip(input.store, input.config.mediaRoot, input.job, loaded);
}

function pollView(store: EditorStore, job: JobRecord, percent: number | null): GenerationPoll {
  const located = locateClip(store, job);
  const terminal = job.status === "completed" || job.status === "failed" || job.status === "cancelled";
  return {
    projectId: located.projectId,
    version: located.version,
    jobId: job.id,
    status: job.status,
    message: jobStateMessage(job.status, located.placed),
    percent: terminal ? null : reportedPercent(percent),
    clipId: located.clipId,
  };
}

function locateClip(store: EditorStore, job: JobRecord): { placed: boolean; clipId: string | null; version: number | null; projectId: string | null } {
  const payload = videoPayload(job);
  const projectId = payload?.projectId ?? job.projectId;
  if (!payload) return { placed: false, clipId: null, version: null, projectId };
  const session = store.sessions.get(payload.projectId);
  if (!session) return { placed: false, clipId: null, version: null, projectId: payload.projectId };
  const generation = payload.generationId ? (session.project.generations ?? []).find((item) => item.id === payload.generationId) : undefined;
  const fileName = generation?.fileName;
  if (!fileName) return { placed: false, clipId: null, version: session.project.version, projectId: payload.projectId };
  const media = session.project.media.find((item) => item.fileName === fileName);
  const clip = media ? session.project.clips.find((item) => item.mediaId === media.id) : undefined;
  return { placed: Boolean(clip), clipId: clip?.id ?? null, version: session.project.version, projectId: payload.projectId };
}

function placeLoadedClip(store: EditorStore, mediaRoot: string, job: JobRecord, loaded: { bytes: Buffer; extension: string }): boolean {
  const payload = videoPayload(job);
  if (!payload) return false;
  const session = store.sessions.get(payload.projectId);
  if (!session) return false;
  const generation = payload.generationId ? (session.project.generations ?? []).find((item) => item.id === payload.generationId) : undefined;
  if (generation?.fileName) return false;
  const placed = placeClip(store, mediaRoot, {
    projectId: payload.projectId,
    version: session.project.version,
    generationId: payload.generationId,
    durationMs: payload.durationMs,
    bytes: loaded.bytes,
    extension: loaded.extension,
  });
  return placed.ok;
}

function videoJobTarget(job: JobRecord): { endpointId: string; requestId: string } | null {
  if (!job.providerRequestId || !job.payload || typeof job.payload !== "object") return null;
  const endpointId = (job.payload as { endpointId?: unknown }).endpointId;
  if (typeof endpointId !== "string" || !endpointId) return null;
  return { endpointId, requestId: job.providerRequestId };
}

function readFalError(status: unknown): string | null {
  if (!status || typeof status !== "object") return null;
  const error = (status as { error?: unknown }).error;
  return typeof error === "string" && error.trim() ? error.trim() : null;
}

function okResult(projectId: string, version: number, jobId: string, status: string, message: string, clipId: string | null): ToolResult {
  return { ok: true, tool: QUEUE_TEXT_TO_VIDEO, output: { projectId, version, jobId, status, message, clipId } };
}

function applyFrame(store: EditorStore, projectId: string, version: number, aspectRatio: AspectRatio): { ok: true; version: number } | { ok: false; error: ToolError } {
  const inspected = executeTool(store, "inspectProject", { projectId });
  if (!inspected.ok) return inspected;
  const project = (inspected.output as { project: Project }).project;
  const frame = FRAMES[aspectRatio];
  let current = version;
  if (project.settings.aspectRatio !== aspectRatio) {
    const aspect = executeTool(store, "setAspectRatio", { projectId, expectedVersion: current, aspectRatio });
    if (!aspect.ok) return aspect;
    current = (aspect.output as { version: number }).version;
  }
  if (project.settings.width !== frame.width || project.settings.height !== frame.height) {
    const resolution = executeTool(store, "setResolution", { projectId, expectedVersion: current, width: frame.width, height: frame.height });
    if (!resolution.ok) return resolution;
    current = (resolution.output as { version: number }).version;
  }
  return { ok: true, version: current };
}

function placeClip(store: EditorStore, mediaRoot: string, input: { projectId: string; version: number; generationId: string | null; durationMs: number; bytes: Buffer; extension: string }): { ok: true; version: number; clipId: string; fileName: string } | { ok: false; error: ToolError } {
  const session = store.sessions.get(input.projectId);
  const track = session?.project.tracks.find((item) => item.kind === "video");
  if (!track) return { ok: false, error: { code: "INVALID_EDIT", message: "The project has no video track." } };
  mkdirSync(mediaRoot, { recursive: true });
  const fileName = `${crypto.randomUUID()}.${input.extension}`;
  writeFileSync(join(mediaRoot, fileName), input.bytes);
  const imported = executeTool(store, "importMedia", {
    projectId: input.projectId,
    expectedVersion: input.version,
    name: "Generated video",
    kind: "video",
    durationMs: input.durationMs,
    fileName,
  });
  if (!imported.ok) return imported;
  const version = (imported.output as { version: number }).version;
  const mediaId = (imported.output as { mediaId: string }).mediaId;
  const clip = executeTool(store, "addClip", {
    projectId: input.projectId,
    expectedVersion: version,
    trackId: track.id,
    mediaId,
    timelineStartMs: 0,
    sourceInMs: 0,
    sourceOutMs: input.durationMs,
  });
  if (!clip.ok) return clip;
  if (!input.generationId) return { ok: true, version: (clip.output as { version: number }).version, clipId: (clip.output as { clipId: string }).clipId, fileName };
  const noted = edit(store, QUEUE_TEXT_TO_VIDEO, input.projectId, (clip.output as { version: number }).version, (draft) => {
    const generation = (draft.generations ?? []).find((item) => item.id === input.generationId);
    if (!generation) return { ok: false, error: { code: "NOT_FOUND", message: "The generation record was not found." } };
    generation.status = "completed";
    generation.fileName = fileName;
    return { ok: true, extra: {} };
  });
  if (!noted.ok) return noted;
  return { ok: true, version: noted.output.version, clipId: (clip.output as { clipId: string }).clipId, fileName };
}

async function loadMedia(media: FalMedia | undefined, fetchImpl: typeof fetch): Promise<{ bytes: Buffer; extension: string } | null> {
  if (!media) return null;
  if ("bytes" in media) {
    if (media.bytes.byteLength === 0 || media.bytes.byteLength > 100_000_000) return null;
    const extension = normalizeExtension(media.extension ?? "mp4");
    return extension ? { bytes: media.bytes, extension } : null;
  }
  let response: Response;
  try {
    response = await fetchImpl(media.url, { redirect: "manual" });
  } catch {
    return null;
  }
  if (response.status < 200 || response.status >= 300) return null;
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.byteLength === 0 || bytes.byteLength > 100_000_000) return null;
  const extension = extensionFrom(media.url, response.headers.get("content-type"));
  return extension ? { bytes, extension } : null;
}

function videoPayload(job: JobRecord): { projectId: string; durationMs: number; generationId: string | null } | null {
  if (!job.projectId || !job.payload || typeof job.payload !== "object") return null;
  const record = job.payload as { durationMs?: unknown; generationId?: unknown };
  if (typeof record.durationMs !== "number") return null;
  return {
    projectId: job.projectId,
    durationMs: record.durationMs,
    generationId: typeof record.generationId === "string" ? record.generationId : null,
  };
}

function coerceDuration(value: number): number | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  const ms = value <= 180 ? Math.round(value * 1000) : Math.round(value);
  if (!Number.isInteger(ms) || ms < 1000 || ms > MAX_MS) return null;
  return ms;
}

function extensionFrom(url: string, contentType: string | null): string | null {
  const fromType = contentType?.split(";")[0]?.trim().toLowerCase();
  if (fromType === "video/mp4") return "mp4";
  if (fromType === "video/webm") return "webm";
  if (fromType === "video/quicktime") return "mov";
  try {
    const name = new URL(url).pathname.split("/").pop() ?? "";
    return normalizeExtension(name.includes(".") ? name.split(".").pop() ?? "" : "");
  } catch {
    return null;
  }
}

function normalizeExtension(value: string): string | null {
  const extension = value.toLowerCase().replace(/^\./, "");
  return MEDIA_EXTENSIONS.has(extension) ? extension : null;
}

function isHttp(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}
