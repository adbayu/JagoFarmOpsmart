import { z } from "zod";
import { uuid } from "../../shared/validation.js";

/** Provider-neutral conversation turns stored in agent_message.content. */
export type ToolCall = { id: string; name: string; arguments: unknown };
export type AgentTurn =
  | { role: "user"; text: string }
  | {
      role: "assistant";
      text: string;
      toolCalls: ToolCall[];
      /** Provider-native reply kept for replay (e.g. Gemini thought signatures). */
      raw?: { provider: string; value: unknown };
    }
  | { role: "tool"; toolCallId: string; name: string; result: unknown };

/** JSON Schema subset understood by every supported provider. */
export type JsonSchema = {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
};
export type ToolSpec = {
  name: string;
  description: string;
  parameters: JsonSchema;
};
export type ModelRequest = {
  system: string;
  turns: AgentTurn[];
  tools: ToolSpec[];
};
export type ModelReply = {
  text: string;
  toolCalls: ToolCall[];
  raw?: { provider: string; value: unknown };
};

/** Adapter boundary: each provider maps neutral turns to its own API. */
export interface ChatModel {
  readonly name: string;
  complete(request: ModelRequest): Promise<ModelReply>;
}

export const proposalStatuses = [
  "PENDING",
  "APPROVED",
  "REJECTED",
  "EXECUTED",
  "FAILED",
] as const;
export type ProposalStatus = (typeof proposalStatuses)[number];

export type ProposalSummary = {
  id: string;
  conversationId: string;
  toolCallId: string;
  toolName: string;
  input: unknown;
  summary: string;
  status: ProposalStatus;
  result: unknown;
  errorCode: string | null;
  decidedAt: string | null;
  executedAt: string | null;
  rejectReason: string | null;
  createdAt: string;
};
export type MessageSummary = {
  id: string;
  seq: number;
  turn: AgentTurn;
  createdAt: string;
};
export type ConversationSummary = {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
};
export type ConversationDetail = ConversationSummary & {
  messages: MessageSummary[];
  proposals: ProposalSummary[];
};

export const createConversationInput = z.strictObject({
  title: z.string().trim().min(1).max(120).optional(),
});
export const sendMessageInput = z.strictObject({
  text: z.string().trim().min(1).max(4000),
});
export const rejectProposalInput = z.strictObject({
  reason: z.string().trim().max(500).optional(),
});
export const conversationId = uuid;
