export function assistantNoteFrom(body: { configured?: boolean; liveVerified?: boolean; text?: string } | null): string {
  const text = body?.text?.trim() ?? "";
  if (body?.configured === false) return text || "The assistant is not configured.";
  if (text) return text;
  if (body?.liveVerified) return "Claude updated the project.";
  return "The assistant is SDK-backed and has not been live-verified.";
}
