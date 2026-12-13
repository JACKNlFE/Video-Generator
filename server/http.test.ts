import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AnthropicMessagesClient } from "./agent/loop";
import { loadConfig } from "./config";
import { startServer, type ServerHandle } from "./http";
import { runProcess } from "./media/ffmpeg";
import { queueTextToVideo, type FalQueueClient, type FalQueueSnapshot } from "./media/text-to-video";
import { editorFor } from "./studio";
import { resetRateLimits } from "./security";
import { mediaWorkerSignature } from "./webhooks";
import { createPlatform } from "./platform";
import { listReservations, openDatabase } from "./persist.mjs";
import type { PersistDatabase } from "./persist.d.mts";
import { resolveInside } from "./static";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const fixedNow = () => new Date(1764100000 * 1000);

async function boot(env: Record<string, string> = {}, fetchImpl?: typeof fetch, staticRoot: string | null = null, clients: { anthropicClient?: AnthropicMessagesClient | null; falClient?: FalQueueClient | null } = {}): Promise<{ handle: ServerHandle; db: PersistDatabase; base: string; config: ReturnType<typeof loadConfig> }> {
  const dir = mkdtempSync(join(tmpdir(), "vg-http-"));
  dirs.push(dir);
  const config = loadConfig({ ...env, JOBS_DB_PATH: join(dir, "jobs.sqlite"), MEDIA_ROOT: join(dir, "media"), HOST: "127.0.0.1" });
  const db = openDatabase(config.jobsDbPath);
  const platform = createPlatform(config, db);
  const handle = await startServer(platform, { port: 0, now: fixedNow, fetchImpl, staticRoot, ...clients });
  return { handle, db, base: `http://127.0.0.1:${handle.port}`, config };
}

function rawGet(port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method: "GET" }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("http api", () => {
  it("starts with no optional keys and reports provider status", async () => {
    const { handle, db, base } = await boot();
    const health = await fetch(`${base}/health`);
    const body = await health.json() as { ok: boolean; reports: Array<{ providerId: string; status: string }> };
    expect(health.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.reports.find((report) => report.providerId === "anthropic")?.status).toBe("not configured");
    expect(body.reports.find((report) => report.providerId === "sqlite")?.status).toBe("connected and verified");
    const viaApi = await fetch(`${base}/api/health`);
    expect(viaApi.status).toBe(200);
    const address = handle.server.address();
    expect(address && typeof address === "object" ? address.address : "").toBe("127.0.0.1");
    await handle.close();
    db.close();
  });

  it("accepts a job and leaves it queued", async () => {
    const { handle, db, base } = await boot();
    const created = await fetch(`${base}/jobs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "media.probe", payload: { name: "city" }, idempotencyKey: "probe-1" }),
    });
    const first = await created.json() as { job: { id: string; status: string }; replayed: boolean; runsInsideRequest: boolean };
    expect(created.status).toBe(202);
    expect(first.job.status).toBe("queued");
    expect(first.runsInsideRequest).toBe(false);
    const replay = await fetch(`${base}/jobs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "media.probe", payload: { name: "city" }, idempotencyKey: "probe-1" }),
    });
    const second = await replay.json() as { replayed: boolean; job: { id: string } };
    expect(second.replayed).toBe(true);
    expect(second.job.id).toBe(first.job.id);
    const fetched = await fetch(`${base}/jobs/${first.job.id}`);
    expect(fetched.status).toBe(200);
    await handle.close();
    db.close();
  });

  it("enforces a daily budget on the reservation route", async () => {
    const { handle, db, base } = await boot({ MAX_DAILY_SPEND_USD: "1.00" });
    const body = { amountUsd: "0.60", providerId: "anthropic", operation: "input_tokens", projectId: "p1" };
    const first = await fetch(`${base}/budgets/reservations`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const second = await fetch(`${base}/budgets/reservations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...body, amountUsd: "0.50" }),
    });
    expect(first.status).toBe(201);
    expect(second.status).toBe(409);
    const denied = await second.json() as { error: { code: string } };
    expect(denied.error.code).toBe("budget_exceeded");
    await handle.close();
    db.close();
  });

  it("accepts a signed Fal webhook and ignores a second delivery", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const jwk = publicKey.export({ format: "jwk" }) as { x: string };
    const { handle, db, base } = await boot({}, async () => Response.json({ keys: [{ x: jwk.x }] }));
    const queued = await fetch(`${base}/jobs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "image.generate", providerRequestId: "req-1", payload: {} }),
    });
    const job = await queued.json() as { job: { id: string } };
    const raw = Buffer.from(JSON.stringify({ request_id: "req-1", status: "OK", payload: { stored: true } }));
    const timestamp = "1764100000";
    const message = Buffer.from(["req-1", "user-1", timestamp, createHash("sha256").update(raw).digest("hex")].join("\n"));
    const signature = sign(null, message, privateKey).toString("hex");
    const headers = {
      "content-type": "application/json",
      "x-fal-webhook-request-id": "req-1",
      "x-fal-webhook-user-id": "user-1",
      "x-fal-webhook-timestamp": timestamp,
      "x-fal-webhook-signature": signature,
    };
    const accepted = await fetch(`${base}/webhooks/fal`, { method: "POST", headers, body: raw });
    const rejected = await fetch(`${base}/webhooks/fal`, { method: "POST", headers: { ...headers, "x-fal-webhook-signature": "00" }, body: raw });
    const replay = await fetch(`${base}/webhooks/fal`, { method: "POST", headers, body: raw });
    expect(accepted.status).toBe(200);
    expect(rejected.status).toBe(401);
    expect(replay.status).toBe(200);
    const replayBody = await replay.json() as { duplicate: boolean };
    expect(replayBody.duplicate).toBe(true);
    const current = await fetch(`${base}/jobs/${job.job.id}`);
    const stored = await current.json() as { job: { status: string; result: { stored: boolean } } };
    expect(stored.job.status).toBe("completed");
    expect(stored.job.result).toEqual({ stored: true });
    await handle.close();
    db.close();
  });

  it("requires the configured AssemblyAI and media worker secrets", async () => {
    const { handle, db, base } = await boot({
      ASSEMBLYAI_WEBHOOK_HEADER_NAME: "X-Webhook-Secret",
      ASSEMBLYAI_WEBHOOK_HEADER_VALUE: "secret-value",
      MEDIA_WORKER_SECRET: "worker-secret",
    });
    const queued = await fetch(`${base}/jobs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "audio.transcribe", providerRequestId: "tr-1", payload: {} }),
    });
    const job = await queued.json() as { job: { id: string } };
    const missing = await fetch(`${base}/webhooks/assemblyai`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "tr-1", status: "completed" }) });
    expect(missing.status).toBe(401);
    const accepted = await fetch(`${base}/webhooks/assemblyai`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-webhook-secret": "secret-value" },
      body: JSON.stringify({ id: "tr-1", status: "completed" }),
    });
    expect(accepted.status).toBe(200);
    const render = await fetch(`${base}/jobs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "media.render", payload: {} }),
    });
    const renderJob = await render.json() as { job: { id: string } };
    const raw = Buffer.from(JSON.stringify({ progress: 40 }));
    const timestamp = "1764100000";
    const progress = await fetch(`${base}/jobs/${renderJob.job.id}/progress`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-media-worker-timestamp": timestamp,
        "x-media-worker-signature": mediaWorkerSignature("worker-secret", timestamp, raw),
      },
      body: raw,
    });
    expect(progress.status).toBe(200);
    const progressed = await progress.json() as { job: { status: string; progress: number } };
    expect(progressed.job).toMatchObject({ status: "processing", progress: 40 });
    const completedProgress = await fetch(`${base}/jobs/${job.job.id}/progress`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-media-worker-timestamp": timestamp,
        "x-media-worker-signature": mediaWorkerSignature("worker-secret", timestamp, raw),
      },
      body: raw,
    });
    expect(completedProgress.status).toBe(409);
    await handle.close();
    db.close();
  });

  it("serves the built editor and the API on one origin", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vg-static-"));
    dirs.push(dir);
    const root = join(dir, "dist");
    mkdirSync(join(root, "assets"), { recursive: true });
    writeFileSync(join(root, "index.html"), "<!doctype html><div id=\"root\"></div>");
    writeFileSync(join(root, "assets", "app.js"), "console.log('editor')");
    writeFileSync(join(dir, "secret.txt"), "volume-secret");
    const { handle, db, base } = await boot({}, undefined, root);
    const page = await fetch(`${base}/`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(await page.text()).toContain('id="root"');
    const script = await fetch(`${base}/assets/app.js`);
    expect(script.status).toBe(200);
    expect(script.headers.get("content-type")).toContain("javascript");
    expect(await script.text()).toContain("editor");
    const health = await fetch(`${base}/api/health`);
    expect(health.status).toBe(200);
    const body = await health.json() as { ok: boolean };
    expect(body.ok).toBe(true);
    const created = await fetch(`${base}/api/jobs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "media.probe", payload: { name: "city" } }),
    });
    expect(created.status).toBe(202);
    const deep = await fetch(`${base}/library`, { headers: { accept: "text/html" } });
    expect(await deep.text()).toContain('id="root"');
    const missing = await fetch(`${base}/assets/missing.js`);
    expect(missing.status).toBe(404);
    const missingBody = await missing.json() as { error: { code: string } };
    expect(missingBody.error.code).toBe("not_found");
    expect(resolveInside(root, "/../secret.txt")).toBeNull();
    expect(resolveInside(root, "/%2e%2e/secret.txt")).toBeNull();
    const escaped = await rawGet(handle.port, "/../secret.txt");
    const encoded = await rawGet(handle.port, "/%2e%2e/secret.txt");
    expect(escaped.body).not.toContain("volume-secret");
    expect(encoded.body).not.toContain("volume-secret");
    await handle.close();
    db.close();
  });

  it("binds 0.0.0.0 when Railway sets PORT", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vg-bind-"));
    dirs.push(dir);
    const config = loadConfig({
      PORT: "8080",
      HOST: "127.0.0.1",
      RAILWAY_ENVIRONMENT: "production",
      JOBS_DB_PATH: join(dir, "jobs.sqlite"),
      MEDIA_ROOT: join(dir, "media"),
    });
    expect(config.host).toBe("0.0.0.0");
    const db = openDatabase(config.jobsDbPath);
    const handle = await startServer(createPlatform(config, db), { port: 0, staticRoot: null });
    const address = handle.server.address();
    expect(address && typeof address === "object" ? address.address : "").toBe("0.0.0.0");
    await handle.close();
    db.close();
  });

  it("submits a selected text-to-video model when prices are unset and budget caps are empty", async () => {
    resetRateLimits();
    let modelCalls = 0;
    const falCalls: Array<{ endpointId: string; input: { prompt: string } }> = [];
    const anthropicClient: AnthropicMessagesClient = {
      messages: {
        async create() {
          modelCalls += 1;
          throw new Error("Anthropic was called");
        },
      },
    };
    const falClient: FalQueueClient = {
      async submit(endpointId, input) {
        falCalls.push({ endpointId, input });
        return { request_id: "req-page" };
      },
    };
    const { handle, db, base } = await boot(
      {
        ANTHROPIC_API_KEY: "configured-for-test",
        APP_AUTH_TOKEN: "owner-token",
        FAL_KEY: "test-key",
        FAL_VIDEO_MODEL: "",
        DEFAULT_PROJECT_BUDGET_USD: "",
        MAX_RUN_SPEND_USD: "",
        MAX_DAILY_SPEND_USD: "",
        MAX_MONTHLY_SPEND_USD: "",
      },
      async (url) => { throw new Error(`unexpected fetch ${String(url)}`); },
      null,
      { anthropicClient, falClient },
    );
    const created = await fetch(`${base}/editor/tools`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "createProject", input: { name: "Empty" } }),
    });
    const projectId = (await created.json() as { output: { project: { id: string } } }).output.project.id;
    const generated = await fetch(`${base}/generations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        projectId,
        prompt: "a 10 second vertical video of a lighthouse at dusk",
        endpointId: "fal-ai/veo3.1",
      }),
    });
    const body = await generated.json() as { jobId: string; message: string; status: string };
    expect(generated.status).toBe(202);
    expect(body.status).toBe("queued");
    expect(body.message).toContain("no clip was added");
    expect(body.message).not.toContain("FAL_VIDEO_MODEL");
    expect(falCalls).toEqual([{ endpointId: "fal-ai/veo3.1", input: { prompt: "a 10 second vertical video of a lighthouse at dusk" } }]);
    expect(modelCalls).toBe(0);
    expect(listReservations(db)).toEqual([]);
    const job = await (await fetch(`${base}/jobs/${body.jobId}`)).json() as { job: { reservationId: string | null; payload: Record<string, unknown> } };
    expect(job.job.reservationId).toBeNull();
    expect(job.job.payload).toMatchObject({ endpointId: "fal-ai/veo3.1" });
    expect(JSON.stringify(job.job.payload)).not.toContain("estimate");
    expect(job.job.payload).not.toHaveProperty("priceUsd");
    const unknown = await fetch(`${base}/generations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId, prompt: "a 10 second video of a lighthouse", endpointId: "owner-selected-video-model" }),
    });
    const rejected = await unknown.json() as { error: { code: string; message: string } };
    expect(unknown.status).toBe(400);
    expect(rejected.error.code).toBe("unknown_model");
    expect(rejected.error.message).not.toContain("FAL_VIDEO_MODEL");
    expect(falCalls).toHaveLength(1);
    const asked = await fetch(`${base}/agent/turns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId, text: "make a 10 second vertical video of a lighthouse at dusk" }),
    });
    const turn = await asked.json() as { text: string };
    expect(asked.status).toBe(200);
    expect(turn.text).toContain("Video generation");
    expect(turn.text).toContain("No video was made");
    expect(modelCalls).toBe(0);
    const inspected = await fetch(`${base}/editor/tools`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "inspectProject", input: { projectId } }),
    });
    const view = await inspected.json() as { output: { project: { clips: unknown[]; media: unknown[] } } };
    expect(view.output.project.clips).toEqual([]);
    expect(view.output.project.media).toEqual([]);
    const locked = await fetch(`${base}/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "media.probe", payload: {} }) });
    expect(locked.status).toBe(401);
    await handle.close();
    db.close();
  });

  it("reserves the tightest remaining budget before the fake Fal submit and refuses when a set cap has no room", async () => {
    resetRateLimits();
    const falCalls: string[] = [];
    const falClient: FalQueueClient = {
      async submit(endpointId) {
        falCalls.push(endpointId);
        return { request_id: `req-${falCalls.length}` };
      },
    };
    const { handle, db, base } = await boot(
      { FAL_KEY: "test-key", FAL_VIDEO_MODEL: "", DEFAULT_PROJECT_BUDGET_USD: "0.40", MAX_RUN_SPEND_USD: "0.25", MAX_DAILY_SPEND_USD: "1.00" },
      async (url) => { throw new Error(`unexpected fetch ${String(url)}`); },
      null,
      { falClient },
    );
    const created = await fetch(`${base}/editor/tools`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "createProject", input: { name: "Budget" } }),
    });
    const projectId = (await created.json() as { output: { project: { id: string } } }).output.project.id;
    const body = { projectId, prompt: "a 4 second video of a kite", endpointId: "bytedance/seedance-2.5/text-to-video" };
    const first = await fetch(`${base}/generations`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect(first.status).toBe(202);
    const second = await fetch(`${base}/generations`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect(second.status).toBe(202);
    const third = await fetch(`${base}/generations`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const denied = await third.json() as { error: { code: string; message: string } };
    expect(third.status).toBe(409);
    expect(denied.error.code).toBe("budget_exceeded");
    expect(denied.error.message).toContain("project");
    expect(denied.error.message).toContain("No video was made");
    expect(falCalls).toEqual(["bytedance/seedance-2.5/text-to-video", "bytedance/seedance-2.5/text-to-video"]);
    const held = listReservations(db).filter((row) => row.status === "reserved");
    expect(held.map((row) => row.estimatedMicros).sort((left, right) => left - right)).toEqual([150_000, 250_000]);
    expect(held[0]?.runId).toEqual(expect.any(String));
    expect(held[1]?.runId).toEqual(expect.any(String));
    expect(held[0]?.runId).not.toBe(held[1]?.runId);
    expect(held.every((row) => row.providerId === "fal" && row.modelId === "bytedance/seedance-2.5/text-to-video")).toBe(true);
    await handle.close();
    db.close();
  });

  it("does not call Fal when a set budget is zero or the key is missing", async () => {
    resetRateLimits();
    let falCalls = 0;
    const falClient: FalQueueClient = { async submit() { falCalls += 1; throw new Error("Fal was called"); } };
    const zero = await boot(
      { FAL_KEY: "test-key", MAX_DAILY_SPEND_USD: "0" },
      async (url) => { throw new Error(`unexpected fetch ${String(url)}`); },
      null,
      { falClient },
    );
    const created = await fetch(`${zero.base}/editor/tools`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "createProject", input: { name: "Zero" } }),
    });
    const projectId = (await created.json() as { output: { project: { id: string } } }).output.project.id;
    const blocked = await fetch(`${zero.base}/generations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId, prompt: "a 4 second video of a kite", endpointId: "fal-ai/veo3.1" }),
    });
    const body = await blocked.json() as { error: { code: string; message: string } };
    expect(blocked.status).toBe(409);
    expect(body.error.code).toBe("budget_exceeded");
    expect(body.error.message).toContain("daily");
    expect(falCalls).toBe(0);
    expect(listReservations(zero.db)).toEqual([]);
    await zero.handle.close();
    zero.db.close();

    resetRateLimits();
    const missing = await boot(
      { MAX_DAILY_SPEND_USD: "1.00" },
      async (url) => { throw new Error(`unexpected fetch ${String(url)}`); },
      null,
      { falClient },
    );
    const again = await fetch(`${missing.base}/editor/tools`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "createProject", input: { name: "No key" } }),
    });
    const otherId = (await again.json() as { output: { project: { id: string } } }).output.project.id;
    const refused = await fetch(`${missing.base}/generations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: otherId, prompt: "a 4 second video of a kite", endpointId: "fal-ai/veo3.1" }),
    });
    const missingBody = await refused.json() as { error: { code: string; message: string } };
    expect(refused.status).toBe(400);
    expect(missingBody.error.code).toBe("not_configured");
    expect(missingBody.error.message).toContain("FAL_KEY");
    expect(falCalls).toBe(0);
    expect(listReservations(missing.db)).toEqual([]);
    await missing.handle.close();
    missing.db.close();
  });

  it("releases the budget hold when the fake Fal client rejects the submit", async () => {
    resetRateLimits();
    const { handle, db, base, config } = await boot(
      { FAL_KEY: "test-key", MAX_DAILY_SPEND_USD: "1.00" },
      async (url) => { throw new Error(`unexpected fetch ${String(url)}`); },
      null,
    );
    const created = await fetch(`${base}/editor/tools`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "createProject", input: { name: "Retry" } }),
    });
    const projectId = (await created.json() as { output: { project: { id: string } } }).output.project.id;
    const failed = await queueTextToVideo({
      config,
      db,
      store: editorFor(db),
      projectId,
      expectedVersion: 1,
      prompt: "a kite",
      durationMs: 4_000,
      aspectRatio: "16:9",
      endpointId: "fal-ai/veo3.1",
      now: fixedNow().toISOString(),
      falClient: { async submit() { throw new Error("Fal rejected the submit"); } },
    });
    expect(failed.ok).toBe(false);
    expect(listReservations(db).map((row) => row.status)).toEqual(["released"]);
    let calls = 0;
    const retried = await queueTextToVideo({
      config,
      db,
      store: editorFor(db),
      projectId,
      expectedVersion: 1,
      prompt: "a kite",
      durationMs: 4_000,
      aspectRatio: "16:9",
      endpointId: "fal-ai/veo3.1",
      now: fixedNow().toISOString(),
      falClient: { async submit() { calls += 1; return { request_id: "req-retry" }; } },
    });
    expect(retried.ok).toBe(true);
    expect(calls).toBe(1);
    const held = listReservations(db).filter((row) => row.status === "reserved");
    expect(held).toHaveLength(1);
    expect(held[0]?.estimatedMicros).toBe(1_000_000);
    await handle.close();
    db.close();
  });

  it("queues a fake Fal job for the selected endpoint when an estimate is explicit and FAL_VIDEO_MODEL is empty", async () => {
    resetRateLimits();
    const falCalls: Array<{ endpointId: string; input: { prompt: string } }> = [];
    const falClient: FalQueueClient = {
      async submit(endpointId, input) {
        falCalls.push({ endpointId, input });
        return { request_id: "req-video-1", media: { bytes: Buffer.from("fake-mp4"), extension: "mp4" } };
      },
    };
    const { handle, db, base, config } = await boot(
      { FAL_KEY: "test-key", FAL_VIDEO_MODEL: "" },
      async (url) => { throw new Error(`unexpected fetch ${String(url)}`); },
      null,
      { falClient },
    );
    const created = await fetch(`${base}/editor/tools`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "createProject", input: { name: "Empty" } }),
    });
    const projectId = (await created.json() as { output: { project: { id: string } } }).output.project.id;
    const queued = await queueTextToVideo({
      config,
      db,
      store: editorFor(db),
      projectId,
      expectedVersion: 1,
      prompt: "lighthouse at dusk, vertical, 10 seconds",
      durationMs: 10_000,
      aspectRatio: "9:16",
      endpointId: "fal-ai/kling-video/v3/pro/text-to-video",
      estimateMicros: 1,
      now: fixedNow().toISOString(),
      falClient,
    });
    expect(queued.ok).toBe(true);
    if (!queued.ok) throw new Error("queue");
    const body = queued.output as { jobId: string; message: string };
    expect(body.message).toContain("completed");
    expect(body.message).toContain("timeline");
    expect(body.message.toLowerCase()).not.toContain("upload");
    expect(falCalls).toEqual([{ endpointId: "fal-ai/kling-video/v3/pro/text-to-video", input: { prompt: "lighthouse at dusk, vertical, 10 seconds" } }]);
    const jobId = body.jobId;
    const job = await (await fetch(`${base}/jobs/${jobId}`)).json() as { job: { status: string; payload: Record<string, unknown> } };
    expect(job.job.status).toBe("completed");
    expect(job.job.payload).toMatchObject({ endpointId: "fal-ai/kling-video/v3/pro/text-to-video", durationMs: 10_000, aspectRatio: "9:16" });
    expect(job.job.payload).not.toHaveProperty("priceUsd");
    expect(JSON.stringify(job.job.payload)).not.toContain("estimate");
    const inspected = await fetch(`${base}/editor/tools`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "inspectProject", input: { projectId } }),
    });
    const view = await inspected.json() as { output: { project: { settings: { aspectRatio: string; width: number; height: number }; clips: Array<{ sourceInMs: number; sourceOutMs: number }>; media: Array<{ durationMs: number; fileName?: string }> } } };
    expect(view.output.project.settings).toMatchObject({ aspectRatio: "9:16", width: 1080, height: 1920 });
    expect(view.output.project.clips[0]).toMatchObject({ sourceInMs: 0, sourceOutMs: 10_000 });
    expect(view.output.project.media[0]).toMatchObject({ durationMs: 10_000 });
    expect(view.output.project.media[0]?.fileName).toMatch(/\.mp4$/);
    await handle.close();
    db.close();
  });

  it("adds the clip when a later Fal webhook returns media", async () => {
    resetRateLimits();
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const jwk = publicKey.export({ format: "jwk" }) as { x: string };
    const fetched: string[] = [];
    const falClient: FalQueueClient = { async submit() { return { request_id: "req-later" }; } };
    const fetchImpl: typeof fetch = async (url) => {
      const href = String(url);
      fetched.push(href);
      if (href.includes("clip.mp4")) return new Response(Buffer.from("later-mp4"), { status: 200, headers: { "content-type": "video/mp4" } });
      return Response.json({ keys: [{ x: jwk.x }] });
    };
    const { handle, db, base, config } = await boot(
      { FAL_KEY: "test-key", FAL_VIDEO_MODEL: "" },
      fetchImpl,
      null,
      { falClient },
    );
    const created = await fetch(`${base}/editor/tools`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "createProject", input: { name: "Later" } }),
    });
    const projectId = (await created.json() as { output: { project: { id: string } } }).output.project.id;
    const queued = await queueTextToVideo({
      config,
      db,
      store: editorFor(db),
      projectId,
      expectedVersion: 1,
      prompt: "a kite",
      durationMs: 10_000,
      aspectRatio: "9:16",
      endpointId: "bytedance/seedance-2.5/text-to-video",
      estimateMicros: 1,
      now: fixedNow().toISOString(),
      falClient,
      fetchImpl,
    });
    expect(queued.ok).toBe(true);
    if (!queued.ok) throw new Error("queue");
    const body = queued.output as { message: string };
    expect(body.message).toContain("queued");
    expect(body.message).toContain("no clip was added");
    const raw = Buffer.from(JSON.stringify({ request_id: "req-later", status: "OK", payload: { video: { url: "https://media.test/clip.mp4" } } }));
    const timestamp = "1764100000";
    const message = Buffer.from(["req-later", "user-1", timestamp, createHash("sha256").update(raw).digest("hex")].join("\n"));
    const signature = sign(null, message, privateKey).toString("hex");
    const hooked = await fetch(`${base}/webhooks/fal`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-fal-webhook-request-id": "req-later",
        "x-fal-webhook-user-id": "user-1",
        "x-fal-webhook-timestamp": timestamp,
        "x-fal-webhook-signature": signature,
      },
      body: raw,
    });
    expect(hooked.status).toBe(200);
    const inspected = await fetch(`${base}/editor/tools`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "inspectProject", input: { projectId } }),
    });
    const view = await inspected.json() as { output: { project: { clips: Array<{ sourceOutMs: number }> } } };
    expect(view.output.project.clips).toHaveLength(1);
    expect(view.output.project.clips[0]?.sourceOutMs).toBe(10_000);
    expect(fetched.some((href) => href.includes("clip.mp4"))).toBe(true);
    expect(fetched.some((href) => href.includes("api.fal.ai") || href.includes("queue.fal.run"))).toBe(false);
    await handle.close();
    db.close();
  });

  it("polls the fake Fal queue, shows a reported percent, and places the clip when the video URL exists", async () => {
    resetRateLimits();
    const submits: Array<{ endpointId: string; webhookUrl: string | null }> = [];
    const snapshots: FalQueueSnapshot[] = [
      { state: "queued" },
      { state: "processing" },
      { state: "processing", percent: 35 },
      { state: "processing", percent: 0.4 },
      { state: "completed", media: { url: "https://media.test/clip.mp4" }, percent: 35 },
    ];
    let statusCalls = 0;
    const falClient: FalQueueClient = {
      async submit(endpointId, _input, options) {
        submits.push({ endpointId, webhookUrl: options?.webhookUrl ?? null });
        return { request_id: "req-progress" };
      },
      async status() {
        const snapshot = snapshots[Math.min(statusCalls, snapshots.length - 1)] ?? { state: "queued" };
        statusCalls += 1;
        return snapshot;
      },
    };
    const fetched: string[] = [];
    const { handle, db, base } = await boot(
      { FAL_KEY: "test-key", FAL_VIDEO_MODEL: "", WEBHOOK_BASE_URL: "https://studio.example", MAX_DAILY_SPEND_USD: "1.00", APP_AUTH_TOKEN: "owner-token" },
      async (url) => {
        const href = String(url);
        fetched.push(href);
        if (href === "https://media.test/clip.mp4") return new Response(Buffer.from("progress-mp4"), { status: 200, headers: { "content-type": "video/mp4" } });
        throw new Error(`unexpected fetch ${href}`);
      },
      null,
      { falClient },
    );
    const created = await fetch(`${base}/editor/tools`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "createProject", input: { name: "Progress" } }),
    });
    const projectId = (await created.json() as { output: { project: { id: string } } }).output.project.id;
    const generated = await fetch(`${base}/generations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId, prompt: "a 10 second video of a lighthouse", endpointId: "fal-ai/veo3.1" }),
    });
    const queued = await generated.json() as { jobId: string; status: string; message: string };
    expect(generated.status).toBe(202);
    expect(queued.status).toBe("queued");
    expect(queued.message).toContain("no clip was added");
    expect(submits).toEqual([{ endpointId: "fal-ai/veo3.1", webhookUrl: "https://studio.example/webhooks/fal" }]);

    const queuedPoll = await fetch(`${base}/generations/${queued.jobId}`);
    const queuedBody = await queuedPoll.json() as { status: string; percent: number | null; message: string };
    expect(queuedPoll.status).toBe(200);
    expect(queuedBody.status).toBe("queued");
    expect(queuedBody.percent).toBeNull();
    expect(queuedBody.message).not.toMatch(/\d+%/);

    const working = await fetch(`${base}/generations/${queued.jobId}`);
    const workingBody = await working.json() as { status: string; percent: number | null; message: string };
    expect(workingBody.status).toBe("processing");
    expect(workingBody.percent).toBeNull();
    expect(workingBody.message).toContain("processing");
    expect(workingBody.message).not.toMatch(/\d+%/);

    const reported = await fetch(`${base}/generations/${queued.jobId}`);
    const reportedBody = await reported.json() as { status: string; percent: number | null; message: string };
    expect(reportedBody.status).toBe("processing");
    expect(reportedBody.percent).toBe(35);
    expect(reportedBody.message).not.toContain("%");

    const fraction = await fetch(`${base}/generations/${queued.jobId}`);
    const fractionBody = await fraction.json() as { status: string; percent: number | null };
    expect(fractionBody.status).toBe("processing");
    expect(fractionBody.percent).toBeNull();
    expect(JSON.stringify(fractionBody)).not.toContain("0.4");

    const done = await fetch(`${base}/generations/${queued.jobId}`);
    const doneBody = await done.json() as { status: string; percent: number | null; message: string; clipId: string | null };
    expect(done.status).toBe(200);
    expect(doneBody.status).toBe("completed");
    expect(doneBody.percent).toBeNull();
    expect(doneBody.message).toContain("timeline");
    expect(doneBody.clipId).toEqual(expect.any(String));
    expect(statusCalls).toBe(5);

    const again = await fetch(`${base}/generations/${queued.jobId}`);
    const againBody = await again.json() as { status: string; clipId: string | null };
    expect(againBody.status).toBe("completed");
    expect(againBody.clipId).toBe(doneBody.clipId);
    expect(statusCalls).toBe(5);
    expect(fetched).toEqual(["https://media.test/clip.mp4"]);

    const inspected = await fetch(`${base}/editor/tools`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "inspectProject", input: { projectId } }),
    });
    const view = await inspected.json() as { output: { project: { clips: Array<{ id: string; sourceOutMs: number }> } } };
    expect(view.output.project.clips).toHaveLength(1);
    expect(view.output.project.clips[0]).toMatchObject({ id: doneBody.clipId, sourceOutMs: 10_000 });
    const held = listReservations(db).filter((row) => row.status === "reserved");
    expect(held).toHaveLength(1);
    expect(held[0]?.estimatedMicros).toBe(1_000_000);
    expect(held.every((row) => row.actualMicros == null)).toBe(true);
    const job = await (await fetch(`${base}/jobs/${queued.jobId}`)).json() as { job: { payload: Record<string, unknown> } };
    expect(job.job.payload).not.toHaveProperty("priceUsd");
    expect(JSON.stringify(job.job.payload)).not.toContain("estimate");
    await handle.close();
    db.close();
  });

  it("marks the job failed from the fake Fal status and keeps the budget reservation", async () => {
    resetRateLimits();
    let statusCalls = 0;
    const falClient: FalQueueClient = {
      async submit() {
        return { request_id: "req-fail" };
      },
      async status() {
        statusCalls += 1;
        return { state: "failed", error: "Fal rejected the video." };
      },
    };
    const { handle, db, base } = await boot(
      { FAL_KEY: "test-key", MAX_DAILY_SPEND_USD: "1.00", APP_AUTH_TOKEN: "owner-token" },
      async (url) => { throw new Error(`unexpected fetch ${String(url)}`); },
      null,
      { falClient },
    );
    const created = await fetch(`${base}/editor/tools`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "createProject", input: { name: "Fail" } }),
    });
    const projectId = (await created.json() as { output: { project: { id: string } } }).output.project.id;
    const generated = await fetch(`${base}/generations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId, prompt: "a 4 second video of a kite", endpointId: "fal-ai/kling-video/v3/pro/text-to-video" }),
    });
    const queued = await generated.json() as { jobId: string };
    const failed = await fetch(`${base}/generations/${queued.jobId}`);
    const body = await failed.json() as { status: string; percent: number | null; message: string; clipId: string | null };
    expect(failed.status).toBe(200);
    expect(body.status).toBe("failed");
    expect(body.percent).toBeNull();
    expect(body.clipId).toBeNull();
    expect(body.message).toContain("failed");
    expect(body.message).toContain("No video was made");
    expect(body.message).not.toMatch(/\d+%/);
    expect(statusCalls).toBe(1);
    const inspected = await fetch(`${base}/editor/tools`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "inspectProject", input: { projectId } }),
    });
    const view = await inspected.json() as { output: { project: { clips: unknown[] } } };
    expect(view.output.project.clips).toEqual([]);
    expect(listReservations(db).map((row) => row.status)).toEqual(["reserved"]);
    const again = await fetch(`${base}/generations/${queued.jobId}`);
    const againBody = await again.json() as { status: string };
    expect(againBody.status).toBe("failed");
    expect(statusCalls).toBe(1);
    await handle.close();
    db.close();
  });

  it("still edits an uploaded clip without generating a video", async () => {
    resetRateLimits();
    let falCalls = 0;
    let modelId = "";
    const { handle, db, base } = await boot(
      { ANTHROPIC_API_KEY: "configured-for-test", APP_AUTH_TOKEN: "owner-token" },
      async (url) => { throw new Error(`unexpected fetch ${String(url)}`); },
      null,
      {
        falClient: { async submit() { falCalls += 1; throw new Error("Fal was called"); } },
        anthropicClient: {
          messages: {
            async create(body) {
              modelId = body.model;
              const clipId = body.messages[0]?.content.match(/clip:(\S+)/)?.[1];
              return { stop_reason: "end_turn", content: [{ type: "tool_use", name: "applyEffect", input: { clipId, type: "glow", amount: 0.4 } }] };
            },
          },
        },
      },
    );
    const created = await fetch(`${base}/editor/tools`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "createProject", input: { name: "Edit" } }),
    });
    const project = (await created.json() as { output: { project: { id: string; tracks: Array<{ id: string; kind: string }> } } }).output.project;
    const trackId = project.tracks.find((track) => track.kind === "video")?.id;
    const media = await fetch(`${base}/editor/tools`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "registerMedia", input: { projectId: project.id, expectedVersion: 1, name: "City", kind: "video", durationMs: 4000 } }),
    });
    const mediaId = (await media.json() as { output: { mediaId: string } }).output.mediaId;
    const clip = await fetch(`${base}/editor/tools`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "addClip", input: { projectId: project.id, expectedVersion: 2, trackId, mediaId, timelineStartMs: 0, sourceOutMs: 4000 } }),
    });
    const clipId = (await clip.json() as { output: { clipId: string } }).output.clipId;
    const asked = await fetch(`${base}/agent/turns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: project.id, text: `Add a glow to the selected clip. clip:${clipId}` }),
    });
    const body = await asked.json() as { text: string; results: Array<{ ok: boolean; tool: string }> };
    expect(asked.status).toBe(200);
    expect(modelId).toBe("claude-sonnet-5-5");
    expect(falCalls).toBe(0);
    expect(body.results.some((result) => result.ok && result.tool === "applyEffect")).toBe(true);
    const inspected = await fetch(`${base}/editor/tools`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "inspectProject", input: { projectId: project.id } }),
    });
    const view = await inspected.json() as { output: { project: { clips: Array<{ effects?: Array<{ type: string }> }> } } };
    expect(view.output.project.clips[0]?.effects?.[0]?.type).toBe("glow");
    await handle.close();
    db.close();
  });

  it("keeps an omitted generateAudio request on the full remaining budget hold", async () => {
    resetRateLimits();
    const falCalls: Array<{ endpointId: string; input: { prompt: string; generate_audio?: boolean } }> = [];
    const falClient: FalQueueClient = {
      async submit(endpointId, input) {
        falCalls.push({ endpointId, input });
        return { request_id: `req-audio-${falCalls.length}` };
      },
    };
    const { handle, db, base } = await boot(
      { FAL_KEY: "test-key", MAX_DAILY_SPEND_USD: "3.20" },
      async (url) => { throw new Error(`unexpected fetch ${String(url)}`); },
      null,
      { falClient },
    );
    const created = await fetch(`${base}/editor/tools`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "createProject", input: { name: "Audio on" } }),
    });
    const projectId = (await created.json() as { output: { project: { id: string } } }).output.project.id;
    const body = { projectId, prompt: "a 8 second video of a kite", endpointId: "fal-ai/veo3.1" };
    const first = await fetch(`${base}/generations`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect(first.status).toBe(202);
    const second = await fetch(`${base}/generations`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect(second.status).toBe(409);
    expect(falCalls).toEqual([{ endpointId: "fal-ai/veo3.1", input: { prompt: "a 8 second video of a kite" } }]);
    expect(falCalls[0]?.input).not.toHaveProperty("generate_audio");
    expect(listReservations(db).map((row) => row.estimatedMicros)).toEqual([3_200_000]);
    await handle.close();
    db.close();

    resetRateLimits();
    const explicitCalls: Array<{ prompt: string; generate_audio?: boolean }> = [];
    const explicitServer = await boot(
      { FAL_KEY: "test-key", MAX_DAILY_SPEND_USD: "3.20" },
      async (url) => { throw new Error(`unexpected fetch ${String(url)}`); },
      null,
      {
        falClient: {
          async submit(_endpointId, input) {
            explicitCalls.push(input);
            return { request_id: "req-explicit" };
          },
        },
      },
    );
    const explicitProject = await fetch(`${explicitServer.base}/editor/tools`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "createProject", input: { name: "Audio explicit" } }),
    });
    const explicitId = (await explicitProject.json() as { output: { project: { id: string } } }).output.project.id;
    const explicit = await fetch(`${explicitServer.base}/generations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: explicitId, prompt: "a 8 second video of a kite", endpointId: "fal-ai/veo3.1", generateAudio: true }),
    });
    expect(explicit.status).toBe(202);
    expect(explicitCalls).toEqual([{ prompt: "a 8 second video of a kite", generate_audio: true }]);
    expect(listReservations(explicitServer.db).map((row) => row.estimatedMicros)).toEqual([3_200_000]);
    await explicitServer.handle.close();
    explicitServer.db.close();
  });

  it("submits silent Veo with generate_audio false and lets two clips fit under one audio hold", async () => {
    resetRateLimits();
    const dir = mkdtempSync(join(tmpdir(), "vg-silent-"));
    dirs.push(dir);
    const silentPath = join(dir, "silent.mp4");
    const encoded = await runProcess("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=black:s=64x64:d=0.2", "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", silentPath]);
    expect(encoded.code).toBe(0);
    const silentBytes = readFileSync(silentPath);
    const falCalls: Array<{ endpointId: string; input: { prompt: string; generate_audio?: boolean } }> = [];
    const falClient: FalQueueClient = {
      async submit(endpointId, input) {
        falCalls.push({ endpointId, input });
        return { request_id: `req-silent-${falCalls.length}`, media: { bytes: silentBytes, extension: "mp4" } };
      },
    };
    const { handle, db, base, config } = await boot(
      { FAL_KEY: "test-key", MAX_DAILY_SPEND_USD: "3.20" },
      async (url) => { throw new Error(`unexpected fetch ${String(url)}`); },
      null,
      { falClient },
    );
    const created = await fetch(`${base}/editor/tools`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "createProject", input: { name: "Silent" } }),
    });
    const projectId = (await created.json() as { output: { project: { id: string } } }).output.project.id;
    const body = { projectId, prompt: "a 8 second video of a kite", endpointId: "fal-ai/veo3.1", generateAudio: false };
    const first = await fetch(`${base}/generations`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const firstBody = await first.json() as { status: string; jobId: string };
    expect(first.status).toBe(202);
    expect(firstBody.status).toBe("completed");
    const second = await fetch(`${base}/generations`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect(second.status).toBe(202);
    const third = await fetch(`${base}/generations`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const denied = await third.json() as { error: { code: string; message: string } };
    expect(third.status).toBe(409);
    expect(denied.error.code).toBe("budget_exceeded");
    expect(denied.error.message).toContain("daily");
    expect(denied.error.message).toContain("$0.20");
    expect(denied.error.message).toContain("No video was made");
    expect(falCalls.map((call) => call.input)).toEqual([
      { prompt: "a 8 second video of a kite", generate_audio: false },
      { prompt: "a 8 second video of a kite", generate_audio: false },
    ]);
    const held = listReservations(db).filter((row) => row.status === "reserved");
    expect(held.map((row) => row.estimatedMicros)).toEqual([1_600_000, 1_600_000]);
    const job = await (await fetch(`${base}/jobs/${firstBody.jobId}`)).json() as { job: { payload: Record<string, unknown> } };
    expect(job.job.payload).toMatchObject({ endpointId: "fal-ai/veo3.1", generateAudio: false });
    expect(job.job.payload).not.toHaveProperty("priceUsd");
    expect(JSON.stringify(job.job.payload)).not.toContain("estimate");
    const inspected = await fetch(`${base}/editor/tools`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "inspectProject", input: { projectId } }),
    });
    const view = await inspected.json() as { output: { project: { media: Array<{ fileName?: string }> } } };
    const fileName = view.output.project.media[0]?.fileName;
    expect(fileName).toMatch(/\.mp4$/);
    const stored = join(config.mediaRoot, fileName ?? "");
    const probed = await runProcess("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type", "-of", "json", stored]);
    expect(probed.code).toBe(0);
    const info = JSON.parse(probed.stdout.toString("utf8")) as { streams?: Array<{ codec_type?: string }> };
    expect(info.streams?.some((stream) => stream.codec_type === "video")).toBe(true);
    expect(info.streams?.some((stream) => stream.codec_type === "audio")).toBe(false);

    const kling = await fetch(`${base}/generations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId, prompt: "a 8 second video of a kite", endpointId: "fal-ai/kling-video/v3/pro/text-to-video", generateAudio: false }),
    });
    const klingBody = await kling.json() as { error: { code: string; message: string } };
    expect(kling.status).toBe(400);
    expect(klingBody.error.code).toBe("unsupported_audio");
    expect(klingBody.error.message).toContain("Google Veo");
    const snake = await fetch(`${base}/generations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId, prompt: "a 8 second video of a kite", endpointId: "fal-ai/veo3.1", generate_audio: false }),
    });
    const snakeBody = await snake.json() as { error: { code: string } };
    expect(snake.status).toBe(400);
    expect(snakeBody.error.code).toBe("validation");
    expect(falCalls).toHaveLength(2);
    await handle.close();
    db.close();

    resetRateLimits();
    let blockedCalls = 0;
    const tight = await boot(
      { FAL_KEY: "test-key", MAX_DAILY_SPEND_USD: "1.00" },
      async (url) => { throw new Error(`unexpected fetch ${String(url)}`); },
      null,
      { falClient: { async submit() { blockedCalls += 1; return { request_id: "req-tight" }; } } },
    );
    const again = await fetch(`${tight.base}/editor/tools`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "createProject", input: { name: "Tight" } }),
    });
    const tightId = (await again.json() as { output: { project: { id: string } } }).output.project.id;
    const blocked = await fetch(`${tight.base}/generations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: tightId, prompt: "a 4 second video of a kite", endpointId: "fal-ai/veo3.1", generateAudio: false }),
    });
    const blockedBody = await blocked.json() as { error: { code: string; message: string } };
    expect(blocked.status).toBe(409);
    expect(blockedBody.error.code).toBe("budget_exceeded");
    expect(blockedBody.error.message).toContain("$0.20");
    expect(blockedCalls).toBe(0);
    expect(listReservations(tight.db)).toEqual([]);
    const open = await fetch(`${tight.base}/generations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: tightId, prompt: "a 4 second video of a kite", endpointId: "fal-ai/veo3.1" }),
    });
    expect(open.status).toBe(202);
    expect(blockedCalls).toBe(1);
    await tight.handle.close();
    tight.db.close();

    resetRateLimits();
    const openCalls: Array<{ generate_audio?: boolean }> = [];
    const uncapped = await boot(
      { FAL_KEY: "test-key", MAX_DAILY_SPEND_USD: "" },
      async (url) => { throw new Error(`unexpected fetch ${String(url)}`); },
      null,
      {
        falClient: {
          async submit(_endpointId, input) {
            openCalls.push(input);
            return { request_id: "req-open" };
          },
        },
      },
    );
    const uncappedProject = await fetch(`${uncapped.base}/editor/tools`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "createProject", input: { name: "Uncapped" } }),
    });
    const uncappedId = (await uncappedProject.json() as { output: { project: { id: string } } }).output.project.id;
    const uncappedResponse = await fetch(`${uncapped.base}/generations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: uncappedId, prompt: "a 10 second video of a kite", endpointId: "fal-ai/veo3.1", generateAudio: false }),
    });
    expect(uncappedResponse.status).toBe(202);
    expect(openCalls).toEqual([{ prompt: "a 10 second video of a kite", generate_audio: false }]);
    expect(listReservations(uncapped.db)).toEqual([]);
    await uncapped.handle.close();
    uncapped.db.close();
  });
});
