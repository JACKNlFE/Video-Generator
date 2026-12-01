import { describe, expect, it } from "vitest";
import { assistantNoteFrom } from "./assistantNote";

describe("assistant note", () => {
  it("shows the server reply, including a generation redirect, without claiming a video was made", () => {
    const redirected = "Describe the video in Video generation and choose Google Veo, Seedance, or Kling. No video was made.";
    expect(assistantNoteFrom({ configured: true, liveVerified: false, text: redirected })).toBe(redirected);
    expect(assistantNoteFrom({ configured: false, liveVerified: false, text: "The assistant is not configured." })).toContain("not configured");
    expect(assistantNoteFrom({ configured: false, liveVerified: false, text: "" })).toBe("The assistant is not configured.");
    expect(assistantNoteFrom({ configured: true, liveVerified: false, text: "" })).toBe("The assistant is SDK-backed and has not been live-verified.");
    expect(assistantNoteFrom({ configured: true, liveVerified: true, text: "The text-to-video job is queued. Fal has not returned media, so no clip was added to the timeline." })).toContain("queued");
  });
});
