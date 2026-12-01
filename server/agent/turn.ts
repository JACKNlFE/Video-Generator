import type { EditorStore, ToolResult } from "../../src/editor/store";
import { fail } from "../../src/editor/store";
import { limitsFrom, reserveForOperation } from "../cost";
import type { Platform } from "../platform";
import {
  asksForNewVideo,
  assistantReply,
  CREATE_SYSTEM,
  MISSING_VIDEO_MODEL_MESSAGE,
  QUEUE_TEXT_TO_VIDEO,
  QUEUE_TEXT_TO_VIDEO_DESCRIPTION,
  queueTextToVideo,
  readVideoRequest,
  type FalQueueClient,
} from "../media/text-to-video";
import { anthropicPlanner, modelFromAnthropicClient, runAgentTurn, type AnthropicMessagesClient, type ServerTool } from "./loop";

export type AgentTurnBody = {
  configured: boolean;
  liveVerified: boolean;
  provider: string;
  text: string;
  results: ToolResult[];
  stopped: string;
};

export async function handleAgentTurn(input: {
  platform: Platform;
  store: EditorStore;
  projectId: string;
  userText: string;
  now: string;
  anthropicClient?: AnthropicMessagesClient | null;
  falClient?: FalQueueClient | null;
  fetchImpl?: typeof fetch;
}): Promise<AgentTurnBody> {
  const create = asksForNewVideo(input.userText);
  const selection = input.platform.select("llm", create ? "creative" : "execution");
  if (!input.platform.config.anthropicApiKey || !selection.ok || !selection.modelId) {
    const text = create && !input.platform.config.falVideoModel ? `The assistant is not configured. ${MISSING_VIDEO_MODEL_MESSAGE}` : "";
    return { configured: false, liveVerified: false, provider: "anthropic", text, results: [], stopped: "not-configured" };
  }
  const modelId = selection.modelId;
  const system = create ? CREATE_SYSTEM : undefined;
  const toolDescriptions = { [QUEUE_TEXT_TO_VIDEO]: QUEUE_TEXT_TO_VIDEO_DESCRIPTION };
  const model = input.anthropicClient
    ? modelFromAnthropicClient(input.anthropicClient, modelId, { system, toolDescriptions })
    : await anthropicPlanner(input.platform.config.anthropicApiKey, modelId, { system, toolDescriptions });
  const videoTool: ServerTool = {
    name: QUEUE_TEXT_TO_VIDEO,
    description: QUEUE_TEXT_TO_VIDEO_DESCRIPTION,
    run: (toolInput, projectId, expectedVersion) => {
      const parsed = readVideoRequest(toolInput, input.userText);
      if ("error" in parsed) return Promise.resolve(fail(QUEUE_TEXT_TO_VIDEO, "INVALID_EDIT", parsed.error));
      return queueTextToVideo({
        config: input.platform.config,
        db: input.platform.db,
        store: input.store,
        projectId,
        expectedVersion,
        now: input.now,
        falClient: input.falClient,
        fetchImpl: input.fetchImpl,
        ...parsed,
      });
    },
  };
  const turn = await runAgentTurn({
    model,
    store: input.store,
    projectId: input.projectId,
    userText: input.userText,
    maxIterations: 4,
    serverTools: [videoTool],
    beforeIteration: () => {
      const reserved = reserveForOperation(input.platform.db, {
        providerId: "anthropic",
        modelId,
        operation: "input_tokens",
        quantity: 1000,
        limits: limitsFrom(input.platform.config),
        now: input.now,
        projectId: input.projectId,
      });
      return reserved.ok ? { ok: true } : { ok: false, reason: "budget" };
    },
  });
  let results = turn.results;
  const called = results.some((result) => result.tool === QUEUE_TEXT_TO_VIDEO);
  if (create && !called && turn.stopped !== "missing-project" && turn.stopped !== "budget" && turn.stopped !== "cancelled") {
    const parsed = readVideoRequest({}, input.userText);
    const extra = "error" in parsed
      ? fail(QUEUE_TEXT_TO_VIDEO, "INVALID_EDIT", parsed.error)
      : await queueTextToVideo({
          config: input.platform.config,
          db: input.platform.db,
          store: input.store,
          projectId: input.projectId,
          expectedVersion: projectVersion(input.store, input.projectId),
          now: input.now,
          falClient: input.falClient,
          fetchImpl: input.fetchImpl,
          ...parsed,
        });
    results = [...results, extra];
  }
  const tool = [...results].reverse().find((result) => result.tool === QUEUE_TEXT_TO_VIDEO) ?? null;
  const text = assistantReply({
    userText: input.userText,
    modelText: turn.text,
    falVideoModel: input.platform.config.falVideoModel,
    tool,
  });
  return { configured: true, liveVerified: turn.liveVerified, provider: turn.provider, text, results, stopped: turn.stopped };
}

function projectVersion(store: EditorStore, projectId: string): number {
  return store.sessions.get(projectId)?.project.version ?? 1;
}
