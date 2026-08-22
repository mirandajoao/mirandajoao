import Anthropic from "@anthropic-ai/sdk";
import { config } from "../config.js";
import { buildSystem } from "./prompt.js";
import { describeCall, executeTool, REQUIRES_CONFIRMATION, toolDefinitions } from "./tools.js";
import type { User } from "../db/index.js";

const client = new Anthropic({ apiKey: config.ANTHROPIC_API_KEY });

/** Trava contra loop infinito de ferramentas em uma única mensagem do usuário. */
const MAX_ITERATIONS = 8;

export interface PendingCall {
  toolUseId: string;
  name: string;
  input: unknown;
}

export type AgentOutcome =
  | { type: "reply"; text: string; messages: Anthropic.MessageParam[] }
  | {
      type: "confirm";
      description: string;
      pending: PendingCall;
      messages: Anthropic.MessageParam[];
    };

export async function runAgent(
  user: User,
  history: Anthropic.MessageParam[],
  userContent: Anthropic.ContentBlockParam[],
): Promise<AgentOutcome> {
  return loop(user, [...history, { role: "user", content: userContent }]);
}

/**
 * Retoma o loop depois que o usuário apertou Confirmar ou Cancelar. Em ambos os
 * casos precisamos devolver um tool_result para o bloco tool_use pendente — a
 * API rejeita a próxima requisição se ele ficar sem resposta.
 */
export async function resumeAgent(
  user: User,
  messages: Anthropic.MessageParam[],
  pending: PendingCall,
  approved: boolean,
): Promise<AgentOutcome> {
  const result = approved
    ? (await executeTool(user, pending.name, pending.input)).content
    : "O usuário cancelou esta ação. Não tente executá-la de novo; pergunte o que ele quer fazer.";

  const withResult: Anthropic.MessageParam[] = [
    ...messages,
    {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: pending.toolUseId, content: result }],
    },
  ];

  return loop(user, withResult);
}

async function loop(user: User, messages: Anthropic.MessageParam[]): Promise<AgentOutcome> {
  const working = [...messages];

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    const response = await client.messages.create({
      model: config.ANTHROPIC_MODEL,
      max_tokens: 16000,
      system: buildSystem(user),
      tools: toolDefinitions,
      // Uma ferramenta por vez. Chamadas paralelas obrigariam a confirmar um
      // lote de escritas de uma vez só, e o ganho de latência aqui é irrelevante.
      tool_choice: { type: "auto", disable_parallel_tool_use: true },
      messages: working,
    });

    if (response.stop_reason === "refusal") {
      return {
        type: "reply",
        text: "Não consegui processar esse pedido. Tenta reformular?",
        messages: working,
      };
    }

    working.push({ role: "assistant", content: response.content });

    if (response.stop_reason !== "tool_use") {
      return { type: "reply", text: extractText(response), messages: working };
    }

    const toolUse = response.content.find(
      (block): block is Anthropic.ToolUseBlock => block.type === "tool_use",
    );
    if (!toolUse) {
      return { type: "reply", text: extractText(response), messages: working };
    }

    if (REQUIRES_CONFIRMATION.has(toolUse.name)) {
      return {
        type: "confirm",
        description: describeCall(toolUse.name, toolUse.input, user.timezone),
        pending: { toolUseId: toolUse.id, name: toolUse.name, input: toolUse.input },
        messages: working,
      };
    }

    const outcome = await executeTool(user, toolUse.name, toolUse.input);
    working.push({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: toolUse.id, content: outcome.content }],
    });
  }

  return {
    type: "reply",
    text: "Me perdi tentando resolver isso. Pode reformular o pedido?",
    messages: working,
  };
}

function extractText(response: Anthropic.Message): string {
  const text = response.content
    .filter((block): block is Anthropic.TextBlock => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
  return text || "(sem resposta)";
}
