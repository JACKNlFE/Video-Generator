import { existsSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join, sep } from "node:path";
import { captionTimelineRange } from "../../src/editor/captions";
import type { CaptionStyle, Clip, Project } from "../../src/editor/schema";
import { clipTimelineEndMs, timelineView } from "../../src/editor/store";
import { runProcess, runProcessStreaming } from "./ffmpeg";

/** Delivery size. 9:16 is 1080x1920. Every other aspect uses 1080 on one side. */
const EXPORT_FRAMES = {
  "9:16": { width: 1080, height: 1920 },
  "16:9": { width: 1920, height: 1080 },
  "1:1": { width: 1080, height: 1080 },
  "4:5": { width: 1080, height: 1350 },
  "4:3": { width: 1440, height: 1080 },
} as const;

const FONTS = [
  { file: "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", family: "DejaVu Sans" },
  { file: "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf", family: "Liberation Sans" },
];

export type ExportFrame = { width: number; height: number };

export function exportFrameSize(aspectRatio: Project["settings"]["aspectRatio"]): ExportFrame {
  return EXPORT_FRAMES[aspectRatio];
}

export function findExportFont(): { file: string; family: string } | null {
  return FONTS.find((font) => existsSync(font.file)) ?? null;
}

/** Clock time from an FFmpeg `-progress` block. `out_time_ms` is not used: this FFmpeg reports it in microseconds. */
export function readOutTimeMs(block: string): number | null {
  const match = /(?:^|\n)out_time=(\d+):([0-5]\d):([0-5]\d(?:\.\d+)?)(?:\n|$)/.exec(block);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  if (![hours, minutes, seconds].every((value) => Number.isFinite(value))) return null;
  return Math.round((hours * 3600 + minutes * 60 + seconds) * 1000);
}

/** Parse complete progress blocks. Returns the unparsed tail. Calls back only when `out_time` is a real clock value. */
export function consumeFfmpegProgress(
  buffer: string,
  durationMs: number,
  onPercent: (percent: number, outTimeMs: number) => void,
): string {
  let rest = buffer.replace(/\r\n/g, "\n");
  const marker = /progress=(?:continue|end)(?:\n|$)/;
  while (rest.length > 0) {
    const match = marker.exec(rest);
    if (!match) break;
    const block = rest.slice(0, match.index + match[0].length);
    rest = rest.slice(match.index + match[0].length);
    const outTimeMs = readOutTimeMs(block);
    if (outTimeMs == null || durationMs <= 0) continue;
    const percent = Math.max(0, Math.min(100, Math.round((outTimeMs / durationMs) * 100)));
    onPercent(percent, outTimeMs);
  }
  return rest.length > 16_000 ? rest.slice(-8_000) : rest;
}

export function resolveMediaFile(root: string, fileName: string | undefined): string | null {
  if (!fileName || !/^[A-Za-z0-9._-]+$/.test(fileName) || fileName !== basename(fileName)) return null;
  let rootReal: string;
  try {
    rootReal = realpathSync(root);
  } catch {
    return null;
  }
  const candidate = join(rootReal, fileName);
  if (!existsSync(candidate)) return null;
  let fileReal: string;
  try {
    fileReal = realpathSync(candidate);
  } catch {
    return null;
  }
  if (fileReal !== rootReal && !fileReal.startsWith(rootReal + sep)) return null;
  return fileReal;
}

/** Why this project cannot be exported, or null when the files are in place. */
export function exportBlocker(project: Project, mediaRoot: string): string | null {
  mkdirSync(mediaRoot, { recursive: true });
  const tracks = new Map(project.tracks.map((track) => [track.id, track]));
  const placed = project.clips.filter((clip) => tracks.has(clip.trackId));
  if (placed.length === 0 || timelineView(project).durationMs <= 0) return "The timeline has no clips to export.";
  for (const clip of placed) {
    const media = project.media.find((item) => item.id === clip.mediaId);
    if (!media) return `Clip "${clip.name}" has no media to export.`;
    if (!media.fileName) return `Clip "${clip.name}" has no media file. Generate or upload the file before exporting.`;
    if (!resolveMediaFile(mediaRoot, media.fileName)) return `The media file for "${clip.name}" is not on the server.`;
  }
  return null;
}

type Probed = { width: number; height: number; hasVideo: boolean; hasAudio: boolean };

type Visual = {
  inputIndex: number;
  clip: Clip;
  startMs: number;
  endMs: number;
  width: number;
  height: number;
  fadeInSec: number;
  fadeOutSec: number;
  wipe: boolean;
};

export type TimelinePlan = {
  inputs: string[][];
  filter: string;
  durationMs: number;
  width: number;
  height: number;
  ass: string | null;
  hasAudio: boolean;
};

export function planTimeline(input: {
  project: Project;
  mediaRoot: string;
  probes: Map<string, Probed>;
  fontFamily: string | null;
  assPath: string | null;
  fontsDir: string | null;
}): TimelinePlan | { error: string } {
  const frame = exportFrameSize(input.project.settings.aspectRatio);
  const fps = input.project.settings.frameRate;
  const durationMs = timelineView(input.project).durationMs;
  if (durationMs <= 0) return { error: "The timeline has no clips to export." };
  const tracks = new Map(input.project.tracks.map((track) => [track.id, track]));
  const inputs: string[][] = [["-f", "lavfi", "-i", `color=c=black:s=${frame.width}x${frame.height}:r=${fps}:d=${secs(durationMs + 500)}`]];
  const visuals: Visual[] = [];
  const audible: Array<{ inputIndex: number; clip: Clip }> = [];

  const clips = input.project.clips.filter((clip) => tracks.has(clip.trackId)).sort((a, b) => a.timelineStartMs - b.timelineStartMs || a.id.localeCompare(b.id));
  for (const clip of clips) {
    const track = tracks.get(clip.trackId);
    const media = input.project.media.find((item) => item.id === clip.mediaId);
    if (!track || !media?.fileName) return { error: `Clip "${clip.name}" has no media file.` };
    const path = resolveMediaFile(input.mediaRoot, media.fileName);
    const probe = input.probes.get(clip.id);
    if (!path || !probe) return { error: `The media file for "${clip.name}" is not on the server.` };
    const index = inputs.length;
    if (media.kind === "image") {
      inputs.push(["-loop", "1", "-framerate", String(fps), "-t", secs(clip.sourceOutMs + 100), "-i", path]);
    } else {
      inputs.push(["-i", path]);
    }
    const visualTrack = track.kind === "video" && media.kind !== "audio";
    if (visualTrack) {
      if (!probe.hasVideo || probe.width <= 0 || probe.height <= 0) return { error: `Clip "${clip.name}" has no picture to export.` };
      const fitted = fittedSize(probe.width, probe.height, frame.width, frame.height, clip.transform?.scale ?? 1);
      visuals.push({
        inputIndex: index,
        clip,
        startMs: clip.timelineStartMs,
        endMs: clipTimelineEndMs(clip),
        width: fitted.width,
        height: fitted.height,
        fadeInSec: (clip.fadeInMs ?? 0) / 1000,
        fadeOutSec: (clip.fadeOutMs ?? 0) / 1000,
        wipe: false,
      });
    }
    if (probe.hasAudio && (media.kind === "audio" || track.kind === "video")) audible.push({ inputIndex: index, clip });
  }

  applyTransitions(visuals);
  const hasAudio = audible.length > 0;
  if (hasAudio) {
    inputs.splice(1, 0, ["-f", "lavfi", "-i", `anullsrc=channel_layout=stereo:sample_rate=48000:d=${secs(durationMs + 500)}`]);
    for (const visual of visuals) visual.inputIndex += 1;
    for (const item of audible) item.inputIndex += 1;
  }
  const audioChains = hasAudio
    ? [
        "[1:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[bed]",
        ...audible.map((item, ordinal) => audioChain(item.inputIndex, ordinal, item.clip, item.clip.speed ?? 1)),
      ]
    : [];

  const filters: string[] = [];
  let current = "[0:v]";
  const ordered = orderVisuals(visuals, tracks);
  ordered.forEach((visual, ordinal) => {
    const label = `c${ordinal}`;
    const next = `o${ordinal}`;
    filters.push(visualChain(visual, label));
    filters.push(`${current}[${label}]${overlayFilter(visual, frame)}[${next}]`);
    current = `[${next}]`;
  });
  filters.push(`${current}format=yuv420p[vpre]`);
  const ass = captionAss(input.project, frame, input.fontFamily);
  if (ass) {
    if (!input.assPath || !input.fontsDir) return { error: "A font is not installed, so the text on the timeline cannot be burned in." };
    filters.push(`[vpre]subtitles='${filterPath(input.assPath)}':fontsdir='${filterPath(input.fontsDir)}'[vout]`);
  } else {
    filters.push("[vpre]null[vout]");
  }
  if (hasAudio) {
    const labels = ["[bed]", ...audible.map((_, index) => `[a${index}]`)];
    filters.push(...audioChains);
    filters.push(`${labels.join("")}amix=inputs=${labels.length}:duration=first:dropout_transition=0:normalize=0[aout]`);
  }
  return {
    inputs,
    filter: filters.join(";"),
    durationMs,
    width: frame.width,
    height: frame.height,
    ass,
    hasAudio,
  };
}

export async function renderTimeline(input: {
  project: Project;
  mediaRoot: string;
  outputPath: string;
  preset?: "ultrafast" | "veryfast" | "fast";
  onStart?: () => void;
  onProgress?: (percent: number, outTimeMs: number) => void;
}): Promise<{ durationMs: number; width: number; height: number; lastOutTimeMs: number | null }> {
  mkdirSync(input.mediaRoot, { recursive: true });
  const probes = new Map<string, Probed>();
  const trackIds = new Set(input.project.tracks.map((track) => track.id));
  for (const clip of input.project.clips.filter((item) => trackIds.has(item.trackId))) {
    const media = input.project.media.find((item) => item.id === clip.mediaId);
    const path = media?.fileName ? resolveMediaFile(input.mediaRoot, media.fileName) : null;
    if (!path) throw new Error(`The media file for "${clip.name}" is not on the server.`);
    try {
      probes.set(clip.id, await probePicture(path));
    } catch {
      throw new Error(`Could not read the media file for "${clip.name}".`);
    }
  }
  const font = findExportFont();
  const captions = (input.project.captions ?? []).length > 0;
  if (captions && !font) throw new Error("A font is not installed, so the text on the timeline cannot be burned in.");
  const assPath = captions ? input.outputPath.replace(/\.part\.mp4$|\.mp4$/i, ".ass") : null;
  const planned = planTimeline({
    project: input.project,
    mediaRoot: input.mediaRoot,
    probes,
    fontFamily: font?.family ?? null,
    assPath,
    fontsDir: font ? join(font.file, "..") : null,
  });
  if ("error" in planned) throw new Error(planned.error);
  if (planned.ass && assPath) writeFileSync(assPath, planned.ass);
  input.onStart?.();
  try {
    const rendered = await runExport(planned, input.outputPath, input.preset ?? "veryfast", input.onProgress);
    return { durationMs: planned.durationMs, width: planned.width, height: planned.height, lastOutTimeMs: rendered.lastOutTimeMs };
  } finally {
    if (assPath && existsSync(assPath)) unlinkSync(assPath);
  }
}

async function runExport(
  planned: TimelinePlan,
  outputPath: string,
  preset: string,
  onProgress: ((percent: number, outTimeMs: number) => void) | undefined,
): Promise<{ lastOutTimeMs: number | null }> {
  const args = ["-y", "-hide_banner"];
  for (const spec of planned.inputs) args.push(...spec);
  args.push("-filter_complex", planned.filter, "-map", "[vout]");
  if (planned.hasAudio) args.push("-map", "[aout]");
  args.push("-t", secs(planned.durationMs), "-c:v", "libx264", "-preset", preset, "-crf", "20", "-pix_fmt", "yuv420p");
  if (planned.hasAudio) args.push("-c:a", "aac", "-b:a", "160k");
  args.push("-movflags", "+faststart", "-progress", "pipe:1", "-nostats", outputPath);
  let pending = "";
  let lastOutTimeMs: number | null = null;
  const result = await runProcessStreaming("ffmpeg", args, {
    onStdout(chunk) {
      pending = consumeFfmpegProgress(pending + chunk, planned.durationMs, (percent, outTimeMs) => {
        lastOutTimeMs = outTimeMs;
        onProgress?.(percent, outTimeMs);
      });
    },
  });
  if (result.code !== 0) throw new Error(ffmpegFailure(result.stderr));
  return { lastOutTimeMs };
}

function orderVisuals(visuals: Visual[], tracks: { get(id: string): { index: number } | undefined }): Visual[] {
  return [...visuals].sort((a, b) => {
    const trackA = tracks.get(a.clip.trackId)?.index ?? 0;
    const trackB = tracks.get(b.clip.trackId)?.index ?? 0;
    return trackA - trackB || a.startMs - b.startMs || a.clip.id.localeCompare(b.clip.id);
  });
}

function applyTransitions(visuals: Visual[]): void {
  const groups = new Map<string, Visual[]>();
  for (const visual of visuals) {
    const list = groups.get(visual.clip.trackId) ?? [];
    list.push(visual);
    groups.set(visual.clip.trackId, list);
  }
  for (const group of groups.values()) {
    group.sort((a, b) => a.startMs - b.startMs);
    for (let index = 0; index < group.length; index += 1) {
      const visual = group[index];
      if (!visual) continue;
      const transition = visual.clip.transitionIn;
      if (!transition || transition.type === "cut" || transition.durationMs <= 0) continue;
      const seconds = Math.min(transition.durationMs / 1000, (visual.endMs - visual.startMs) / 1000);
      if (transition.type === "wipe") visual.wipe = true;
      if (transition.type === "fade" || transition.type === "dissolve") visual.fadeInSec = Math.max(visual.fadeInSec, seconds);
      const previous = group[index - 1];
      if (transition.type === "dissolve" && previous && Math.abs(previous.endMs - visual.startMs) <= 50) {
        previous.fadeOutSec = Math.max(previous.fadeOutSec, seconds);
      }
    }
  }
}

function visualChain(visual: Visual, label: string): string {
  const clip = visual.clip;
  const speed = clip.speed ?? 1;
  const parts = [
    `[${visual.inputIndex}:v]trim=start=${secs(clip.sourceInMs)}:end=${secs(clip.sourceOutMs)}`,
    `setpts=(PTS-STARTPTS)/${num(speed)}+${secs(visual.startMs)}/TB`,
    scaleFilter(visual),
    "setsar=1",
  ];
  const color = colorFilter(clip);
  if (color) parts.push(color);
  for (const effect of clip.effects ?? []) {
    const simple = simpleEffect(effect.type, effect.amount);
    if (simple) parts.push(simple);
  }
  const needsAlpha = (clip.opacity ?? 1) < 0.999 || visual.fadeInSec > 0 || visual.fadeOutSec > 0 || Math.abs(clip.transform?.rotation ?? 0) > 0.01 || hasFrame(clip, "rotation");
  parts.push(needsAlpha ? "format=yuva420p" : "format=yuv420p");
  if ((clip.opacity ?? 1) < 0.999) parts.push(`colorchannelmixer=aa=${num(clip.opacity ?? 1)}`);
  const playback = Math.max(0.001, (visual.endMs - visual.startMs) / 1000);
  const fadeIn = Math.min(visual.fadeInSec, playback);
  const fadeOut = Math.min(visual.fadeOutSec, Math.max(0, playback - fadeIn));
  if (fadeIn > 0) parts.push(`fade=t=in:st=${secs(visual.startMs)}:d=${num(fadeIn)}:alpha=1`);
  if (fadeOut > 0) parts.push(`fade=t=out:st=${num(visual.endMs / 1000 - fadeOut)}:d=${num(fadeOut)}:alpha=1`);
  const rotation = clip.transform?.rotation ?? 0;
  if (hasFrame(clip, "rotation")) parts.push(`rotate=a='(${keyframeExpr(clip, "rotation", rotation)})*PI/180':ow='rotw(a)':oh='roth(a)':c=none`);
  else if (Math.abs(rotation) > 0.01) parts.push(`rotate=a=${num((rotation * Math.PI) / 180)}:ow=rotw(${num((rotation * Math.PI) / 180)}):oh=roth(${num((rotation * Math.PI) / 180)}):c=none`);
  const glow = (clip.effects ?? []).filter((effect) => effect.type === "glow" && effect.amount > 0);
  if (glow.length === 0) return `${parts.join(",")}[${label}]`;
  const base = `${parts.join(",")}[g${label}0]`;
  const steps = [base];
  glow.forEach((effect, index) => {
    const from = `g${label}${index}`;
    const next = index === glow.length - 1 ? label : `g${label}${index + 1}`;
    const sigma = num(effect.amount * 12);
    steps.push(`[${from}]split[${from}a][${from}b];[${from}b]gblur=sigma=${sigma}[${from}f];[${from}a][${from}f]blend=all_mode=screen:all_opacity=${num(effect.amount)}[${next}]`);
  });
  return steps.join(";");
}

function overlayFilter(visual: Visual, frame: ExportFrame): string {
  const animated = hasFrame(visual.clip, "x") || hasFrame(visual.clip, "y") || hasFrame(visual.clip, "scale") || hasFrame(visual.clip, "rotation") || visual.wipe || Math.abs(visual.clip.transform?.rotation ?? 0) > 0.01;
  let x: string;
  let y: string;
  if (!animated) {
    x = String(Math.round((frame.width - visual.width) / 2 + (visual.clip.transform?.x ?? 0) * frame.width));
    y = String(Math.round((frame.height - visual.height) / 2 + (visual.clip.transform?.y ?? 0) * frame.height));
  } else {
    const ox = hasFrame(visual.clip, "x") ? keyframeExpr(visual.clip, "x", visual.clip.transform?.x ?? 0) : num(visual.clip.transform?.x ?? 0);
    const oy = hasFrame(visual.clip, "y") ? keyframeExpr(visual.clip, "y", visual.clip.transform?.y ?? 0) : num(visual.clip.transform?.y ?? 0);
    const restX = `(main_w-overlay_w)/2+(${ox})*main_w`;
    const restY = `(main_h-overlay_h)/2+(${oy})*main_h`;
    if (visual.wipe && visual.fadeInSec > 0) {
      const start = visual.startMs / 1000;
      const end = start + visual.fadeInSec;
      x = `'if(lt(t,${num(end)}),${restX}-overlay_w*(${num(end)}-t)/${num(visual.fadeInSec)},${restX})'`;
      y = `'${restY}'`;
    } else {
      x = `'${restX}'`;
      y = `'${restY}'`;
    }
  }
  return `overlay=x=${x}:y=${y}:enable='between(t,${secs(visual.startMs)},${secs(visual.endMs)})':eof_action=pass`;
}

function scaleFilter(visual: Visual): string {
  const clip = visual.clip;
  if (!hasFrame(clip, "scale")) return `scale=${visual.width}:${visual.height}:flags=bilinear`;
  const expr = keyframeExpr(clip, "scale", clip.transform?.scale ?? 1);
  const baseW = visual.width / (clip.transform?.scale ?? 1);
  const baseH = visual.height / (clip.transform?.scale ?? 1);
  return `scale=w='max(2,trunc((${num(baseW)})*(${expr})/2)*2)':h='max(2,trunc((${num(baseH)})*(${expr})/2)*2)':eval=frame:flags=bilinear`;
}

function audioChain(inputIndex: number, ordinal: number, clip: Clip, speed: number): string {
  const playback = Math.max(0.001, (clip.sourceOutMs - clip.sourceInMs) / speed / 1000);
  const fadeIn = Math.min((clip.fadeInMs ?? 0) / 1000, playback);
  const fadeOut = Math.min((clip.fadeOutMs ?? 0) / 1000, Math.max(0, playback - fadeIn));
  const parts = [
    `[${inputIndex}:a]atrim=start=${secs(clip.sourceInMs)}:end=${secs(clip.sourceOutMs)}`,
    "asetpts=PTS-STARTPTS",
  ];
  const tempo = atempoFilters(speed);
  if (tempo) parts.push(tempo);
  if (hasFrame(clip, "volume")) parts.push(`volume='${keyframeExpr(clip, "volume", clip.volume ?? 1)}':eval=frame`);
  else if ((clip.volume ?? 1) !== 1) parts.push(`volume=${num(clip.volume ?? 1)}`);
  if (fadeIn > 0) parts.push(`afade=t=in:st=0:d=${num(fadeIn)}`);
  if (fadeOut > 0) parts.push(`afade=t=out:st=${num(playback - fadeOut)}:d=${num(fadeOut)}`);
  parts.push("aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo");
  parts.push(`adelay=${Math.round(clip.timelineStartMs)}|${Math.round(clip.timelineStartMs)}`);
  return `${parts.join(",")}[a${ordinal}]`;
}

function atempoFilters(speed: number): string {
  if (Math.abs(speed - 1) < 0.001) return "";
  const parts: string[] = [];
  let rest = speed;
  while (rest > 100) {
    parts.push("atempo=100");
    rest /= 100;
  }
  while (rest < 0.5) {
    parts.push("atempo=0.5");
    rest /= 0.5;
  }
  parts.push(`atempo=${num(rest)}`);
  return parts.join(",");
}

function colorFilter(clip: Clip): string | null {
  const color = clip.color;
  if (!color) return null;
  if (color.brightness === 0 && color.contrast === 1 && color.saturation === 1 && color.exposure === 0) return null;
  const gamma = 2 ** -color.exposure;
  return `eq=brightness=${num(color.brightness)}:contrast=${num(color.contrast)}:saturation=${num(color.saturation)}:gamma=${num(gamma)}`;
}

function simpleEffect(type: "blur" | "sharpen" | "vignette" | "grain" | "glow", amount: number): string | null {
  if (amount <= 0 || type === "glow") return null;
  if (type === "blur") return `gblur=sigma=${num(amount * 20)}`;
  if (type === "sharpen") return `unsharp=lx=5:ly=5:la=${num(amount * 2)}`;
  if (type === "vignette") return `vignette=angle=${num((amount * Math.PI) / 2)}`;
  return `noise=alls=${Math.max(1, Math.round(amount * 40))}:allf=t`;
}

function fittedSize(srcW: number, srcH: number, canvasW: number, canvasH: number, scale: number): { width: number; height: number } {
  const ratio = fitRatio(srcW, srcH, canvasW, canvasH, scale);
  return { width: even(Math.min(canvasW, srcW * ratio)), height: even(Math.min(canvasH, srcH * ratio)) };
}

function fitRatio(srcW: number, srcH: number, canvasW: number, canvasH: number, scale: number): number {
  if (srcW <= 0 || srcH <= 0) return scale;
  return Math.min(canvasW / srcW, canvasH / srcH) * scale;
}

function captionAss(project: Project, frame: ExportFrame, fontFamily: string | null): string | null {
  const captions = project.captions ?? [];
  if (captions.length === 0 || !fontFamily) return null;
  const scale = frame.height / Math.max(1, project.settings.height);
  const tracks = project.captionTracks ?? [];
  const styles = tracks.map((track, index) => styleLine(index, track.style, fontFamily, scale));
  const clips = new Map(project.clips.map((clip) => [clip.id, clip]));
  const events = captions.flatMap((segment) => {
    const clip = clips.get(segment.clipId);
    const styleIndex = tracks.findIndex((track) => track.id === segment.trackId);
    if (!clip || styleIndex < 0) return [];
    const range = captionTimelineRange(clip, segment.sourceStartMs, segment.sourceEndMs);
    if (range.endMs <= range.startMs) return [];
    return [`Dialogue: 0,${assTime(range.startMs)},${assTime(range.endMs)},S${styleIndex},,0,0,0,,${assText(segment.text)}`];
  });
  if (events.length === 0) return null;
  return [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${frame.width}`,
    `PlayResY: ${frame.height}`,
    "WrapStyle: 0",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    ...styles,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ...events,
    "",
  ].join("\n");
}

function styleLine(index: number, style: CaptionStyle, fontFamily: string, scale: number): string {
  const alignment = style.position === "top" ? 8 : style.position === "middle" ? 5 : 2;
  const border = style.backgroundOpacity > 0 ? 3 : 1;
  const fontSize = Math.max(8, Math.round(style.fontSize * scale));
  const margin = Math.max(0, Math.round(style.safeMarginPx * scale));
  return `Style: S${index},${fontFamily},${fontSize},${assColor(style.color, 1)},${assColor(style.highlightColor, 1)},${assColor(style.outlineColor, 1)},${assColor(style.backgroundColor, style.backgroundOpacity)},0,0,0,0,100,100,0,0,${border},${num(style.outlineWidth)},0,${alignment},${margin},${margin},${margin},1`;
}

function assColor(hex: string, opacity: number): string {
  const red = hex.slice(1, 3);
  const green = hex.slice(3, 5);
  const blue = hex.slice(5, 7);
  const alpha = Math.max(0, Math.min(255, Math.round((1 - opacity) * 255)));
  return `&H${alpha.toString(16).padStart(2, "0")}${blue}${green}${red}`.toUpperCase();
}

function assTime(ms: number): string {
  const clamped = Math.max(0, Math.round(ms));
  const hours = Math.floor(clamped / 3_600_000);
  const minutes = Math.floor((clamped % 3_600_000) / 60_000);
  const seconds = Math.floor((clamped % 60_000) / 1000);
  const centis = Math.floor((clamped % 1000) / 10);
  return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(centis).padStart(2, "0")}`;
}

function assText(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\r?\n/g, "\\N").replace(/\{/g, "\\{").replace(/\}/g, "\\}");
}

function hasFrame(clip: Clip, property: "opacity" | "scale" | "x" | "y" | "rotation" | "volume"): boolean {
  return (clip.keyframes ?? []).some((frame) => frame.property === property);
}

function keyframeExpr(clip: Clip, property: "opacity" | "scale" | "x" | "y" | "rotation" | "volume", fallback: number): string {
  const points = (clip.keyframes ?? [])
    .filter((frame) => frame.property === property)
    .map((frame) => ({ t: (clip.timelineStartMs + frame.timeMs) / 1000, v: frame.value }))
    .sort((a, b) => a.t - b.t);
  if (points.length === 0) return num(fallback);
  let expr = num(points[points.length - 1]?.v ?? fallback);
  for (let index = points.length - 2; index >= 0; index -= 1) {
    const left = points[index];
    const right = points[index + 1];
    if (!left || !right) continue;
    const span = right.t - left.t || 0.001;
    expr = `if(lt(t,${num(right.t)}),${num(left.v)}+(${num(right.v)}-${num(left.v)})*(t-${num(left.t)})/${num(span)},${expr})`;
  }
  const first = points[0];
  if (!first) return num(fallback);
  return `if(lt(t,${num(first.t)}),${num(fallback)},${expr})`;
}

async function probePicture(file: string): Promise<Probed> {
  const result = await runProcess("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,width,height", "-of", "json", file]);
  if (result.code !== 0) throw new Error("ffprobe failed.");
  const parsed = JSON.parse(result.stdout.toString("utf8")) as { streams?: Array<{ codec_type?: string; width?: number; height?: number }> };
  const streams = parsed.streams ?? [];
  const video = streams.find((stream) => stream.codec_type === "video" && (stream.width ?? 0) > 0 && (stream.height ?? 0) > 0);
  return {
    width: video?.width ?? 0,
    height: video?.height ?? 0,
    hasVideo: Boolean(video),
    hasAudio: streams.some((stream) => stream.codec_type === "audio"),
  };
}

function ffmpegFailure(stderr: string): string {
  const line = stderr.split("\n").map((item) => item.trim()).reverse().find((item) => /error|invalid|failed|no such/i.test(item));
  if (!line) return "FFmpeg could not render the timeline.";
  return `FFmpeg could not render the timeline. ${line.slice(0, 240)}`;
}

function filterPath(path: string): string {
  return path.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/:/g, "\\:").replace(/,/g, "\\,");
}

function even(value: number): number {
  const rounded = Math.max(2, Math.round(value));
  return rounded % 2 === 0 ? rounded : rounded + 1;
}

function secs(ms: number): string {
  return (ms / 1000).toFixed(3);
}

function num(value: number): string {
  if (!Number.isFinite(value)) return "0.000";
  return value.toFixed(3);
}
