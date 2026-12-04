# Architecture

The browser editor and the API share one project document shape, defined in `src/editor/schema.ts`. Phase 1 commands still go through `executeTool`. Newer caption, effect, transform, subtitle, analysis, and render commands use that same function and the same undo stack.

When `npm run server` is running, Vite proxies `/api` to `127.0.0.1:8787` and the page creates its project there. If the API is down, the page keeps a tab-local copy and says so. There is no second timeline format. The editor page does not send `APP_AUTH_TOKEN`. Video generation (`/generations`), Ask (`/agent/turns`), editor tools, uploads, and timeline export (`/editor/exports`) are accepted without that header. Other changes still require the bearer token when `APP_AUTH_TOKEN` is set. GET health stays open. A finished export is an MP4 on `MEDIA_ROOT`, downloaded from `GET /editor/exports/:id/file` without the owner token. Other media files are not listed for unsigned download. Media file names can still be signed with `MEDIA_SIGNING_SECRET`.

## Processes

- `npm run dev` serves the React editor. It has no provider keys.
- `npm run server` serves jobs, budgets, editor tools, uploads, and the assistant.
- FFmpeg runs inside media jobs, not inside the browser. Vocal separation is refused because Demucs is not installed.
- Paid providers are called only from server code, and only when that provider's key is set. This environment has no keys, so tests use mocks and label `liveVerified: false`.

## Data

- Editor sessions are JSON in the SQLite table `editor_sessions`.
- Jobs, webhook deliveries, reservations, and usage stay in the Stage 1 tables.
- Uploaded bytes go to `MEDIA_ROOT`. The project stores the file name, not the bytes.
- Captions store source-media times. Timeline times are derived from the clip's start, trim, and speed, so a move does not rewrite the words.
- Raw transcripts stay on `project.transcripts`. Caption `text` can change punctuation. `editCaptionText` rejects a change to the spoken words unless the segment is a manual overlay.
- Audio analysis is cached on `project.analyses` with method `ffmpeg-energy-v1`. Beat tools read those timestamps. They do not ask a language model where the beats are.

## Assistant

The page has two sections. Video generation posts the description and a selected text-to-video endpoint id to `POST /generations`. The three ids are Google Veo (`fal-ai/veo3.1`), Seedance (`bytedance/seedance-2.5/text-to-video`), and Kling (`fal-ai/kling-video/v3/pro/text-to-video`). An empty `FAL_VIDEO_MODEL` does not block that request. Catalog prices are unset. The route still submits the selected endpoint when `FAL_KEY` is set, after reserving the remaining room under the tightest budget that is set. A click that does not fit a set cap is refused. Empty caps stay off. No per-second price is stored. Manual editing keeps the timeline and `POST /agent/turns`, which calls the official Anthropic SDK (`client.messages.create`) with the execution model and then runs editor tools. A request that asks Ask to make a video is told to use Video generation and does not call a provider. When a queued job later returns media, the file is saved and a clip is added to the timeline. If `ANTHROPIC_API_KEY` is missing, an edit response is `configured: false`. Tests pass a fake Anthropic client and a fake Fal client. They do not call either provider.

`attachTranscript`, `storeAudioAnalysis`, and `completeRender` are server tools. They are hidden from the model so it cannot invent a transcript or mark a render finished.
