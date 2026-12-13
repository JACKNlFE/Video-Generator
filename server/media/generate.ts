import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AppConfig } from "../config";

export type FalGenerationInput = {
  prompt: string;
  generate_audio?: boolean;
};

export type GenerationRequest = {
  endpointId: string;
  prompt: string;
  projectId: string;
  estimateMicros: number | null;
  /** Omitted leaves Fal's default (audio on) and does not add generate_audio to the input. */
  generateAudio?: boolean;
};

/** Include generate_audio only when the caller set it, so an omitted field matches today's Fal input. */
export function falGenerationInput(prompt: string, generateAudio?: boolean): FalGenerationInput {
  if (generateAudio === undefined) return { prompt };
  return { prompt, generate_audio: generateAudio };
}

export type GenerationSubmit = {
  requestId: string;
  liveVerified: boolean;
};

export async function submitFalGeneration(config: AppConfig, request: GenerationRequest, submit?: (endpointId: string, input: FalGenerationInput) => Promise<{ request_id: string }>): Promise<{ ok: true; submission: GenerationSubmit } | { ok: false; code: "not_configured"; message: string }> {
  // A null estimate is an unset catalog price, not a reason to skip Fal. The caller reserves against configured budget caps before this runs. This does not invent a per-second price.
  if (!config.falKey) {
    return { ok: false, code: "not_configured", message: "FAL_KEY is not set. No generation was submitted." };
  }
  const send = submit ?? defaultSubmit(config.falKey);
  const submitted = await send(request.endpointId, falGenerationInput(request.prompt, request.generateAudio));
  return { ok: true, submission: { requestId: submitted.request_id, liveVerified: submit == null } };
}

function defaultSubmit(apiKey: string) {
  return async (endpointId: string, input: FalGenerationInput) => {
    const { fal } = await import("@fal-ai/client");
    fal.config({ credentials: apiKey });
    const submitted = await fal.queue.submit(endpointId, { input });
    return { request_id: submitted.request_id };
  };
}

export function saveGeneratedFile(path: string, bytes: Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
}
