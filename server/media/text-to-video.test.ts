import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { asksForNewVideo, aspectFromRequest, assistantReply, durationMsFromRequest, locateProviderMedia, MISSING_VIDEO_MODEL_MESSAGE } from "./text-to-video";

describe("text-to-video request", () => {
  it("reads a plain-language vertical request and leaves Fal endpoint ids unset in the example env", () => {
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
    const reply = assistantReply({
      userText: request,
      modelText: "Upload a video first, then ask.",
      falVideoModel: null,
      tool: null,
    });
    expect(reply).toBe(MISSING_VIDEO_MODEL_MESSAGE);
    expect(reply.toLowerCase()).not.toContain("upload");
  });
});
