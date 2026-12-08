import { z } from "zod";

const COMPLETIONS_URL = "https://openrouter.ai/api/v1/chat/completions";
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 3;
const BASE_BACKOFF_MS = 400;
const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

export type Tool = {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
};
export type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
export type ContentPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };
export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | ContentPart[] }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };
export type AssistantMessage = Extract<ChatMessage, { role: "assistant" }>;

export type ChatRequest = { messages: ChatMessage[]; tools: Tool[]; signal?: AbortSignal };
export type Chat = (request: ChatRequest) => Promise<AssistantMessage>;

const CompletionResponse = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.string().nullish(),
          tool_calls: z
            .array(
              z.object({
                id: z.string(),
                type: z.literal("function"),
                function: z.object({ name: z.string(), arguments: z.string() }),
              }),
            )
            .nullish(),
        }),
      }),
    )
    .min(1),
});

export function createOpenRouterChat(options: { apiKey: string; model: string; reasoningEffort: string }): Chat {
  return async ({ messages, tools, signal }) => {
    const body = JSON.stringify({
      model: options.model,
      messages,
      tools,
      tool_choice: "auto",
      reasoning: { effort: options.reasoningEffort },
    });
    const response = await fetchWithRetry(
      () =>
        fetch(COMPLETIONS_URL, {
          method: "POST",
          headers: {
            authorization: `Bearer ${options.apiKey}`,
            "content-type": "application/json",
            "X-Title": "Voice Browser",
          },
          body,
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        }),
      signal,
    );
    const json: unknown = await response.json();
    if (!response.ok) throw new Error(`OpenRouter returned ${response.status}: ${JSON.stringify(json).slice(0, 500)}`);
    const parsed = CompletionResponse.safeParse(json);
    if (!parsed.success) throw new Error(`Unexpected OpenRouter response: ${JSON.stringify(json).slice(0, 500)}`);
    const message = parsed.data.choices[0]?.message;
    const toolCalls = message?.tool_calls ?? [];
    return { role: "assistant", content: message?.content ?? null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) };
  };
}

/** Retries rate limits, server errors and dropped connections; never a request the caller aborted. */
async function fetchWithRetry(request: () => Promise<Response>, signal: AbortSignal | undefined): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    const outcome = await request().then(
      (response) => ({ response, error: undefined }),
      (error: unknown) => ({ response: undefined, error }),
    );
    const isLastAttempt = attempt >= MAX_ATTEMPTS || signal?.aborted === true;
    if (outcome.response && (!RETRYABLE_STATUSES.has(outcome.response.status) || isLastAttempt)) return outcome.response;
    if (outcome.error !== undefined && (isLastAttempt || isAbort(outcome.error))) {
      throw new Error("Couldn't reach OpenRouter", { cause: outcome.error });
    }
    const retryAfterSeconds = Number(outcome.response?.headers.get("retry-after"));
    const backoffMs = BASE_BACKOFF_MS * 2 ** (attempt - 1) * (0.5 + Math.random());
    await new Promise((resolve) => setTimeout(resolve, retryAfterSeconds > 0 ? retryAfterSeconds * 1_000 : backoffMs));
  }
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}
