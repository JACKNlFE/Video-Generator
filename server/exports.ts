import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import { z } from "zod";
import type { Project } from "../src/editor/schema";
import { exportBlocker, renderTimeline } from "./media/timeline-export";

export type ExportStatus = "queued" | "preparing" | "rendering" | "completed" | "failed";

export type ExportRecord = {
  id: string;
  projectId: string;
  projectName: string;
  status: ExportStatus;
  percent: number | null;
  message: string;
  fileName: string | null;
  error: string | null;
};

export type PublicExport = {
  exportId: string;
  status: ExportStatus;
  percent: number | null;
  message: string;
  downloadPath: string | null;
};

const jobs = new Map<string, ExportRecord>();
const EXPORT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const bodySchema = z.object({ projectId: z.string().uuid() }).strict();

export function publicExport(job: ExportRecord): PublicExport {
  return {
    exportId: job.id,
    status: job.status,
    percent: job.percent,
    message: job.message,
    downloadPath: job.status === "completed" && job.fileName ? `/api/editor/exports/${job.id}/file` : null,
  };
}

export function startTimelineExport(input: { project: Project; mediaRoot: string }): { ok: true; job: PublicExport } | { ok: false; status: number; message: string } {
  const blocker = exportBlocker(input.project, input.mediaRoot);
  if (blocker) return { ok: false, status: 422, message: blocker };
  const project = structuredClone(input.project);
  const job: ExportRecord = {
    id: crypto.randomUUID(),
    projectId: project.id,
    projectName: project.name,
    status: "queued",
    percent: null,
    message: "Queued",
    fileName: null,
    error: null,
  };
  jobs.set(job.id, job);
  persist(input.mediaRoot, job);
  void runJob(job, project, input.mediaRoot);
  return { ok: true, job: publicExport(job) };
}

export function readExport(mediaRoot: string, id: string): ExportRecord | null {
  if (!EXPORT_ID.test(id)) return null;
  const live = jobs.get(id);
  if (live) return live;
  const path = join(mediaRoot, `${id}.export.json`);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as ExportRecord;
    if (!parsed || parsed.id !== id) return null;
    if (parsed.status === "queued" || parsed.status === "preparing" || parsed.status === "rendering") {
      const stopped: ExportRecord = { ...parsed, status: "failed", percent: null, message: "The export stopped before it finished.", error: "interrupted" };
      persist(mediaRoot, stopped);
      const part = join(mediaRoot, `${id}.part.mp4`);
      if (existsSync(part)) unlinkSync(part);
      return stopped;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function handleExportRequest(input: {
  method: string;
  pathname: string;
  mediaRoot: string;
  loadProject: (projectId: string) => Project | null;
  response: ServerResponse;
  send: (response: ServerResponse, status: number, body: unknown) => void;
  readJson: () => Promise<unknown>;
}): Promise<boolean> {
  const fileMatch = /^\/editor\/exports\/([^/]+)\/file$/.exec(input.pathname);
  const statusMatch = /^\/editor\/exports\/([^/]+)$/.exec(input.pathname);
  if (input.method === "POST" && input.pathname === "/editor/exports") {
    const parsed = bodySchema.safeParse(await input.readJson());
    if (!parsed.success) {
      input.send(input.response, 400, { error: { code: "validation", message: "Invalid export request." } });
      return true;
    }
    const project = input.loadProject(parsed.data.projectId);
    if (!project) {
      input.send(input.response, 404, { error: { code: "not_found", message: "Project not found." } });
      return true;
    }
    const started = startTimelineExport({ project, mediaRoot: input.mediaRoot });
    if (!started.ok) {
      input.send(input.response, started.status, { error: { code: "validation", message: started.message } });
      return true;
    }
    input.send(input.response, 202, started.job);
    return true;
  }
  if ((input.method === "GET" || input.method === "HEAD") && fileMatch?.[1]) {
    const found = exportFile(input.mediaRoot, decodeURIComponent(fileMatch[1]));
    if (!found) {
      input.send(input.response, 404, { error: { code: "not_found", message: "Export not found." } });
      return true;
    }
    if ("status" in found) {
      input.send(input.response, found.status, { error: { code: found.status === 409 ? "not_ready" : "not_found", message: found.message } });
      return true;
    }
    const stat = statSync(found.filePath);
    input.response.writeHead(200, {
      "content-type": "video/mp4",
      "content-length": stat.size,
      "content-disposition": `attachment; filename="${found.downloadName}"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    if (input.method === "HEAD") {
      input.response.end();
      return true;
    }
    const stream = createReadStream(found.filePath);
    stream.on("error", () => {
      if (!input.response.headersSent) input.response.writeHead(500);
      input.response.destroy();
    });
    stream.pipe(input.response);
    return true;
  }
  if (input.method === "GET" && statusMatch?.[1]) {
    const job = readExport(input.mediaRoot, decodeURIComponent(statusMatch[1]));
    if (!job) {
      input.send(input.response, 404, { error: { code: "not_found", message: "Export not found." } });
      return true;
    }
    input.send(input.response, 200, publicExport(job));
    return true;
  }
  if (input.pathname === "/editor/exports" || input.pathname.startsWith("/editor/exports/")) {
    input.send(input.response, 405, { error: { code: "method", message: "Export does not support that method." } });
    return true;
  }
  return false;
}

async function runJob(job: ExportRecord, project: Project, mediaRoot: string): Promise<void> {
  const part = join(mediaRoot, `${job.id}.part.mp4`);
  const fileName = `${job.id}.mp4`;
  try {
    setJob(job, mediaRoot, { status: "preparing", message: "Preparing", percent: null });
    const rendered = await renderTimeline({
      project,
      mediaRoot,
      outputPath: part,
      onStart() {
        setJob(job, mediaRoot, { status: "rendering", message: "Rendering", percent: null });
      },
      onProgress(percent) {
        job.status = "rendering";
        job.message = "Rendering";
        job.percent = percent;
      },
    });
    renameSync(part, join(mediaRoot, fileName));
    const frameMs = 1000 / Math.max(1, project.settings.frameRate);
    const reachedEnd = rendered.lastOutTimeMs != null && rendered.lastOutTimeMs + frameMs >= rendered.durationMs;
    const percent = rendered.lastOutTimeMs == null
      ? null
      : reachedEnd
        ? 100
        : Math.max(0, Math.min(100, Math.round((rendered.lastOutTimeMs / rendered.durationMs) * 100)));
    setJob(job, mediaRoot, { status: "completed", message: "Ready to download.", fileName, percent, error: null });
  } catch (error) {
    if (existsSync(part)) unlinkSync(part);
    const message = error instanceof Error && error.message ? error.message : "FFmpeg could not render the timeline.";
    setJob(job, mediaRoot, { status: "failed", message, percent: null, error: message, fileName: null });
  }
}

function exportFile(mediaRoot: string, id: string): { filePath: string; downloadName: string } | { status: number; message: string } | null {
  const job = readExport(mediaRoot, id);
  if (!job) return null;
  if (job.status !== "completed" || !job.fileName || !/^[0-9a-f-]{36}\.mp4$/i.test(job.fileName)) {
    return { status: 409, message: job.status === "failed" ? job.message : "The export is not ready." };
  }
  const filePath = join(mediaRoot, job.fileName);
  if (!existsSync(filePath)) return { status: 404, message: "The export file is missing." };
  return { filePath, downloadName: downloadName(job.projectName) };
}

function downloadName(projectName: string): string {
  const slug = projectName.normalize("NFKD").replace(/[^\w.-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 80);
  return `${slug || "timeline"}.mp4`;
}

function setJob(job: ExportRecord, mediaRoot: string, patch: Partial<ExportRecord>): void {
  Object.assign(job, patch);
  persist(mediaRoot, job);
}

function persist(mediaRoot: string, job: ExportRecord): void {
  mkdirSync(mediaRoot, { recursive: true });
  writeFileSync(join(mediaRoot, `${job.id}.export.json`), JSON.stringify({ ...job }));
}
