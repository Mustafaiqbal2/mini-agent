// The agent loop: one conversation with Claude, tools run locally, skills loaded on demand.

import type Anthropic from "@anthropic-ai/sdk";
import { skillCatalog, type Skill } from "./skills.js";
import { Toolbox, type ToolEvent } from "./tools.js";

export const DEFAULT_MODEL = "claude-sonnet-5-5";
const MAX_TOOL_ROUNDS = 25;

type CreateParams = Anthropic.Beta.MessageCreateParamsNonStreaming;
type Message = Anthropic.Beta.BetaMessage;

/** The one call the agent makes. The CLI passes the Anthropic SDK; tests pass a scripted fake. */
export interface ModelClient {
  create(params: CreateParams): Promise<Message>;
}

export type AgentEvent = ToolEvent | { type: "note"; text: string };

export interface AgentOptions {
  client: ModelClient;
  projectDir: string;
  skills: Skill[];
  model?: string;
  onEvent?: (event: AgentEvent) => void;
}

export class Agent {
  private readonly messages: Anthropic.Beta.BetaMessageParam[] = [];
  private readonly toolbox: Toolbox;
  private readonly system: string;
  private readonly model: string;

  constructor(private readonly options: AgentOptions) {
    this.model = options.model ?? DEFAULT_MODEL;
    this.toolbox = new Toolbox(options.projectDir, options.skills, options.onEvent);
    this.system = systemPrompt(options.projectDir, options.skills);
  }

  /** Names of the skills loaded into the context so far. */
  get activatedSkills(): string[] {
    return [...this.toolbox.activated];
  }

  /** Sends one user message and runs tools until Claude answers. Returns the final answer's text. */
  async ask(prompt: string): Promise<string> {
    this.messages.push({ role: "user", content: prompt });

    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const response = await this.options.client.create({
        model: this.model,
        max_tokens: 16_000,
        system: this.system,
        tools: this.toolbox.definitions,
        messages: this.messages,
        output_config: { effort: "medium" },
        // If a safety classifier declines a request, the API retries it on a fallback model.
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
      });
      // History is append-only: the response goes back exactly as it came (thinking blocks included).
      this.messages.push({ role: "assistant", content: response.content });
      const text = textOf(response);

      switch (response.stop_reason) {
        case "tool_use": {
          // Text written between tool calls is progress, not the answer: report it separately.
          if (text) this.options.onEvent?.({ type: "note", text });
          const calls = response.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
          const results = await Promise.all(calls.map((call) => this.toolbox.run(call)));
          this.messages.push({ role: "user", content: results });
          continue;
        }
        case "pause_turn":
          continue;
        case "refusal":
          return text || "Claude declined to answer this request.";
        case "max_tokens":
          return `${text}\n\n[The answer hit the length limit and was cut off.]`;
        default:
          return text;
      }
    }
    throw new Error(`Stopped after ${MAX_TOOL_ROUNDS} rounds of tool calls without an answer.`);
  }
}

function textOf(message: Message): string {
  return message.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
}

export function systemPrompt(projectDir: string, skills: Skill[]): string {
  const base = `You are mini-agent, a small coding agent running in the user's terminal, in the project at ${projectDir}.

You can look around the project with list_files, read_file and read-only git commands. You can't edit files or run other commands; when a task needs that, say exactly what the user should run or change.

Use your tools to find what you need before you answer. The user only sees your final message, so put the whole answer there, in plain Markdown, short and concrete. Don't invent commands, files or facts the project doesn't show.`;

  if (skills.length === 0) return base;

  return `${base}

# Skills

The following skills provide specialized instructions for specific tasks. When a task matches a skill's description, call the activate_skill tool with the skill's name to load its full instructions, before you start on the task. Don't activate a skill the task doesn't call for. Once a skill is loaded, follow its instructions exactly, including any wording or format it requires for your answer. When a skill references relative paths, resolve them against the skill's directory and use absolute paths in tool calls.

${skillCatalog(skills)}`;
}
