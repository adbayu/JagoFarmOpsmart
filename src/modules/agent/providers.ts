import type {
  AgentTurn,
  ChatModel,
  ModelReply,
  ModelRequest,
  ToolCall,
} from "./contracts.js";

/**
 * Provider adapters over plain fetch, so no vendor SDK is required. The API key
 * stays on the server; only the conversation and tool results are sent.
 */
export type ProviderName = "gemini" | "anthropic" | "openai";
export type ProviderConfig = {
  provider: ProviderName;
  apiKey: string;
  model: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
};

async function postJson(
  config: ProviderConfig,
  url: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<any> {
  const response = await (config.fetch ?? fetch)(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(config.timeoutMs ?? 60_000),
  });
  if (!response.ok)
    throw new Error(`${config.provider} HTTP ${response.status}`);
  return response.json();
}

const resultText = (value: unknown) => JSON.stringify(value ?? null);

function geminiModel(config: ProviderConfig): ChatModel {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.model)}:generateContent`;
  return {
    name: `gemini:${config.model}`,
    async complete({
      system,
      turns,
      tools,
    }: ModelRequest): Promise<ModelReply> {
      const contents: { role: string; parts: unknown[] }[] = [];
      const push = (role: string, parts: unknown[]) => {
        const last = contents.at(-1);
        if (last && last.role === role) last.parts.push(...parts);
        else contents.push({ role, parts });
      };
      for (const turn of turns) {
        if (turn.role === "user") push("user", [{ text: turn.text }]);
        else if (turn.role === "assistant")
          push(
            "model",
            turn.raw?.provider === "gemini" && Array.isArray(turn.raw.value)
              ? turn.raw.value
              : [
                  ...(turn.text ? [{ text: turn.text }] : []),
                  ...turn.toolCalls.map((call) => ({
                    functionCall: { name: call.name, args: call.arguments },
                  })),
                ],
          );
        else
          push("user", [
            {
              functionResponse: {
                name: turn.name,
                response: { result: turn.result },
              },
            },
          ]);
      }
      const data = await postJson(
        config,
        url,
        { "x-goog-api-key": config.apiKey },
        {
          systemInstruction: { parts: [{ text: system }] },
          contents,
          tools: [
            {
              functionDeclarations: tools.map((tool) => ({
                name: tool.name,
                description: tool.description,
                parameters: tool.parameters,
              })),
            },
          ],
        },
      );
      const parts: any[] = data?.candidates?.[0]?.content?.parts ?? [];
      return {
        text: parts
          .filter((part) => typeof part.text === "string" && !part.thought)
          .map((part) => part.text)
          .join(""),
        toolCalls: parts
          .filter((part) => part.functionCall)
          .map((part): ToolCall => ({
            id: part.functionCall.id ?? "",
            name: String(part.functionCall.name),
            arguments: part.functionCall.args ?? {},
          })),
        raw: { provider: "gemini", value: parts },
      };
    },
  };
}

function anthropicModel(config: ProviderConfig): ChatModel {
  return {
    name: `anthropic:${config.model}`,
    async complete({
      system,
      turns,
      tools,
    }: ModelRequest): Promise<ModelReply> {
      const messages: { role: string; content: unknown[] }[] = [];
      const push = (role: string, content: unknown[]) => {
        const last = messages.at(-1);
        if (last && last.role === role) last.content.push(...content);
        else messages.push({ role, content });
      };
      for (const turn of turns) {
        if (turn.role === "user")
          push("user", [{ type: "text", text: turn.text }]);
        else if (turn.role === "assistant")
          push("assistant", [
            ...(turn.text ? [{ type: "text", text: turn.text }] : []),
            ...turn.toolCalls.map((call) => ({
              type: "tool_use",
              id: call.id,
              name: call.name,
              input: call.arguments ?? {},
            })),
          ]);
        else
          push("user", [
            {
              type: "tool_result",
              tool_use_id: turn.toolCallId,
              content: resultText(turn.result),
            },
          ]);
      }
      const data = await postJson(
        config,
        "https://api.anthropic.com/v1/messages",
        { "x-api-key": config.apiKey, "anthropic-version": "2023-06-01" },
        {
          model: config.model,
          max_tokens: 2048,
          system,
          messages,
          tools: tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            input_schema: tool.parameters,
          })),
        },
      );
      const blocks: any[] = data?.content ?? [];
      return {
        text: blocks
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join(""),
        toolCalls: blocks
          .filter((block) => block.type === "tool_use")
          .map((block) => ({
            id: String(block.id),
            name: String(block.name),
            arguments: block.input ?? {},
          })),
      };
    },
  };
}

function openaiModel(config: ProviderConfig): ChatModel {
  return {
    name: `openai:${config.model}`,
    async complete({
      system,
      turns,
      tools,
    }: ModelRequest): Promise<ModelReply> {
      const messages: unknown[] = [{ role: "system", content: system }];
      for (const turn of turns as AgentTurn[]) {
        if (turn.role === "user")
          messages.push({ role: "user", content: turn.text });
        else if (turn.role === "assistant")
          messages.push({
            role: "assistant",
            content: turn.text || null,
            ...(turn.toolCalls.length
              ? {
                  tool_calls: turn.toolCalls.map((call) => ({
                    id: call.id,
                    type: "function",
                    function: {
                      name: call.name,
                      arguments: JSON.stringify(call.arguments ?? {}),
                    },
                  })),
                }
              : {}),
          });
        else
          messages.push({
            role: "tool",
            tool_call_id: turn.toolCallId,
            content: resultText(turn.result),
          });
      }
      const data = await postJson(
        config,
        "https://api.openai.com/v1/chat/completions",
        { authorization: `Bearer ${config.apiKey}` },
        {
          model: config.model,
          messages,
          tools: tools.map((tool) => ({
            type: "function",
            function: {
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
            },
          })),
        },
      );
      const message = data?.choices?.[0]?.message ?? {};
      return {
        text: typeof message.content === "string" ? message.content : "",
        toolCalls: (message.tool_calls ?? []).map((call: any) => {
          let args: unknown = {};
          try {
            args = JSON.parse(call.function?.arguments ?? "{}");
          } catch {
            args = { invalidJson: String(call.function?.arguments ?? "") };
          }
          return {
            id: String(call.id),
            name: String(call.function?.name),
            arguments: args,
          };
        }),
      };
    },
  };
}

export function createChatModel(config: ProviderConfig): ChatModel {
  if (config.provider === "gemini") return geminiModel(config);
  if (config.provider === "anthropic") return anthropicModel(config);
  return openaiModel(config);
}

/** Returns null when the agent is not configured; the API then answers 503. */
export function chatModelFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ChatModel | null {
  const provider = env.AGENT_PROVIDER?.trim().toLowerCase();
  const apiKey = env.AGENT_API_KEY?.trim();
  const model = env.AGENT_MODEL?.trim();
  if (!provider || !apiKey || !model) return null;
  if (
    provider !== "gemini" &&
    provider !== "anthropic" &&
    provider !== "openai"
  )
    throw new Error("AGENT_PROVIDER must be gemini, anthropic or openai");
  return createChatModel({ provider, apiKey, model });
}
