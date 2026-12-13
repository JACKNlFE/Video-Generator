/** Plain-language labels for the text-to-video endpoint ids in server/providers/fal-catalog.ts. */
export const TEXT_TO_VIDEO_MODELS = [
  { label: "Google Veo", endpointId: "fal-ai/veo3.1", supportsGenerateAudio: true },
  { label: "Seedance", endpointId: "bytedance/seedance-2.5/text-to-video", supportsGenerateAudio: false },
  { label: "Kling", endpointId: "fal-ai/kling-video/v3/pro/text-to-video", supportsGenerateAudio: false },
] as const;

export type TextToVideoEndpointId = (typeof TEXT_TO_VIDEO_MODELS)[number]["endpointId"];

export function modelSupportsGenerateAudio(endpointId: string): boolean {
  return TEXT_TO_VIDEO_MODELS.some((model) => model.endpointId === endpointId && model.supportsGenerateAudio);
}
