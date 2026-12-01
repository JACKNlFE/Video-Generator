import { describe, expect, it } from "vitest";
import { assistantNoteFrom } from "./assistantNote";

describe("assistant note", () => {
  it("shows the server reply, including a missing Fal model, without claiming a video was made", () => {
    const missing = "Set the Railway variable FAL_VIDEO_MODEL before a clip can generate. No video was made.";
    expect(assistantNoteFrom({ configured: true, liveVerified: false, text: missing })).toBe(missing);
    expect(assistantNoteFrom({ configured: false, liveVerified: false, text: `The assistant is not configured. ${missing}` })).toContain("FAL_VIDEO_MODEL");
    expect(assistantNoteFrom({ configured: false, liveVerified: false, text: "" })).toBe("The assistant is not configured.");
    expect(assistantNoteFrom({ configured: true, liveVerified: false, text: "" })).toBe("The assistant is SDK-backed and has not been live-verified.");
    expect(assistantNoteFrom({ configured: true, liveVerified: true, text: "The text-to-video job is queued. Fal has not returned media, so no clip was added to the timeline." })).toContain("queued");
  });
});
