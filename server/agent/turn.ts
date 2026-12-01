import type { EditorStore, ToolResult } from "../../src/editor/store";
import { limitsFrom, reserveForOperation } from "../cost";
import { asksForNewVideo, USE_GENERATION_MESSAGE } from "../media/text-to-video";
import type { Platform } from "../platform";
import { anthropicPlanner, modelFromAnthropicClient, runAgentTurn, type AnthropicMessagesClient } from "./loop";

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
}): Promise<AgentTurnBody> {
  if (asksForNewVideo(input.userText)) {
    return {
      configured: true,
      liveVerified: false,
      provider: "anthropic",
      text: USE_GENERATION_MESSAGE,
      results: [],
      stopped: "use-generation",
    };
  }
  const selection = input.platform.select("llm", "execution");
  if (!input.platform.config.anthropicApiKey || !selection.ok || !selection.modelId) {
    return { configured: false, liveVerified: false, provider: "anthropic", text: "", results: [], stopped: "not-configured" };
  }
  const modelId = selection.modelId;
  const model = input.anthropicClient
    ? modelFromAnthropicClient(input.anthropicClient, modelId)
    : await anthropicPlanner(input.platform.config.anthropicApiKey, modelId);
  const turn = await runAgentTurn({
    model,
    store: input.store,
    projectId: input.projectId,
    userText: input.userText,
    maxIterations: 4,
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
  return {
    configured: true,
    liveVerified: turn.liveVerified,
    provider: turn.provider,
    text: turn.text,
    results: turn.results,
    stopped: turn.stopped,
  };
}
