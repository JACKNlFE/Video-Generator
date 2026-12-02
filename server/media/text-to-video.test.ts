import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TEXT_TO_VIDEO_MODELS } from "../../src/editor/videoModels";
import { textToVideoChoices } from "../providers/fal-catalog";
import { asksForNewVideo, aspectFromRequest, assistantReply, durationMsFromRequest, falWebhookUrl, locateProviderMedia, USE_GENERATION_MESSAGE } from "./text-to-video";

describe("text-to-video request", () => {
  it("reads a plain-language vertical request and offers only the catalog text-to-video models", () => {
    const request = "make a 10 second vertical video of a lighthouse at dusk";
    expect(asksForNewVideo(request)).toBe(true);
    expect(asksForNewVideo("Add a glow to the selected clip.")).toBe(false);
    expect(durationMsFromRequest(request)).toBe(10_000);
    expect(aspectFromRequest(request)).toBe("9:16");
    expect(locateProviderMedia({ stored: true })).toBeNull();
    expect(locateProviderMedia({ video: { url: "https://media.test/clip.mp4" } })).toEqual({ url: "https://media.test/clip.mp4" });
    const example = readFileSync(new URL("../../.env.example", import.meta.url), "utf8");
    expect(example).toMatch(/^FAL_VIDEO_MODEL=$/m);
    expect(example).toMatch(/^FAL_IMAGE_MODEL=$/m);
    const choices = textToVideoChoices();
    expect(choices.map((choice) => ({ label: choice.label, endpointId: choice.endpointId }))).toEqual([...TEXT_TO_VIDEO_MODELS]);
    expect(choices.every((choice) => choice.priceUsd === null)).toBe(true);
    const app = readFileSync(new URL("../../src/App.tsx", import.meta.url), "utf8");
    const generation = app.indexOf('data-testid="video-generation"');
    const manual = app.indexOf('data-testid="manual-editing"');
    const generate = app.indexOf('data-testid="generate-video"');
    const ask = app.indexOf(">Ask<");
    expect(generation).toBeGreaterThan(-1);
    expect(generate).toBeGreaterThan(generation);
    expect(manual).toBeGreaterThan(generate);
    expect(ask).toBeGreaterThan(manual);
    expect(app).toContain('"/api/generations"');
    expect(app).toContain("/api/generations/");
    expect(app).toContain('data-testid="generation-progress"');
    expect(app).toContain("endpointId: generationModel");
    expect(app).not.toContain("FAL_KEY");
    expect(app).not.toContain("APP_AUTH_TOKEN");
    expect(app).not.toContain("estimateMicros");
    expect(app).not.toMatch(/percent:\s*\d+/);
    expect(falWebhookUrl(null)).toBeNull();
    expect(falWebhookUrl("https://studio.example")).toBe("https://studio.example/webhooks/fal");
    expect(falWebhookUrl("https://studio.example/")).toBe("https://studio.example/webhooks/fal");
    const reply = assistantReply({
      userText: request,
      modelText: "Upload a video first, then ask.",
      tool: null,
    });
    expect(reply).toBe(USE_GENERATION_MESSAGE);
    expect(reply.toLowerCase()).not.toContain("upload");
    expect(reply).not.toContain("FAL_VIDEO_MODEL");
  });
});
