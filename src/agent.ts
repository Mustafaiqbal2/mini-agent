// The agent loop: stream Claude's reply, run the tools it asks for, send the
// results back, and repeat until it answers.

import type Anthropic from '@anthropic-ai/sdk';
import {skillCatalog, type Skill} from './skills.js';
import {Toolbox, toolDefinitions, type ToolEvent} from './tools.js';

export const DEFAULT_MODEL = 'claude-sonnet-5-5';
const MAX_TURNS = 30;

export type AgentEvent =
	| {type: 'request'}
	/** Claude is thinking. `delta` is the next piece of its thinking summary. */
	| {type: 'thinking'; delta: string}
	| {type: 'text'; delta: string}
	/** What Claude said or thought before it called tools: progress, not the answer. */
	| {type: 'narration'; text: string}
	| ToolEvent;

export type Usage = {input: number; output: number};

export type RunResult = {
	answer: string;
	stopReason: Anthropic.StopReason | null;
	usage: Usage;
	toolCalls: number;
};

export type AgentOptions = {
	/** A promise is fine: the interactive app starts before the SDK has loaded. */
	client: Anthropic | Promise<Anthropic>;
	root: string;
	skills: Skill[];
	model: string;
	onEvent: (event: AgentEvent) => void;
};

export class Agent {
	private messages: Anthropic.MessageParam[] = [];
	private lastInput = 0;
	private readonly system: Anthropic.TextBlockParam[];
	private readonly toolbox: Toolbox;

	constructor(private readonly options: AgentOptions) {
		this.toolbox = new Toolbox(
			options.root,
			options.skills,
			options.onEvent,
		);
		// The system prompt never changes, so it is cached once and reused on every turn.
		this.system = [
			{
				type: 'text',
				text: systemPrompt(options.root, options.skills),
				cache_control: {type: 'ephemeral'},
			},
		];
	}

	/** Skills whose instructions are in the conversation. */
	get activeSkills(): string[] {
		return [...this.toolbox.active];
	}

	/** Skill resources Claude has opened this session, as "skill/relative/path". */
	get openedResources(): string[] {
		return [...this.toolbox.resources];
	}

	/** The system prompt, so /context can measure what Claude sees before any skill loads. */
	get systemText(): string {
		return this.system[0]!.text;
	}

	/** Input tokens of the latest request: how much of the context window the conversation uses. */
	get contextTokens(): number {
		return this.lastInput;
	}

	/** Starts a new conversation. */
	reset(): void {
		this.messages = [];
		this.lastInput = 0;
		this.toolbox.reset();
	}

	/**
	 * Sends one user message and runs tools until Claude answers. With `skill`, the
	 * user picked the skill themselves (/name), so its instructions go in with the message.
	 * If the run fails, the conversation goes back to how it was before it.
	 */
	async run(
		prompt: string,
		{skill, signal}: {skill?: Skill; signal?: AbortSignal} = {},
	): Promise<RunResult> {
		const length = this.messages.length;
		const restore = this.toolbox.snapshot();
		try {
			const content = skill
				? `${await this.toolbox.loadSkill(skill)}\n\n${prompt || `Use the ${skill.name} skill.`}`
				: prompt;
			this.messages.push({role: 'user', content});
			const result = await this.loop(signal);
			// A refusal can cut a tool call off mid-way, so it is not kept in the conversation.
			if (result.stopReason === 'refusal') {
				this.messages.length = length;
				restore();
			}
			return result;
		} catch (error) {
			this.messages.length = length;
			restore();
			throw error;
		}
	}

	private async loop(signal?: AbortSignal): Promise<RunResult> {
		const usage: Usage = {input: 0, output: 0};
		let toolCalls = 0;

		for (let turn = 0; turn < MAX_TURNS; turn++) {
			const message = await this.stream(signal);
			this.lastInput =
				message.usage.input_tokens +
				(message.usage.cache_read_input_tokens ?? 0) +
				(message.usage.cache_creation_input_tokens ?? 0);
			usage.input += this.lastInput;
			usage.output += message.usage.output_tokens;

			// The reply goes back exactly as it came, thinking blocks included.
			this.messages.push({role: 'assistant', content: message.content});
			const text = textOf(message);
			const calls = message.content.filter(
				(block): block is Anthropic.ToolUseBlock =>
					block.type === 'tool_use',
			);

			if (message.stop_reason === 'pause_turn') continue;
			if (message.stop_reason === 'max_tokens' && calls.length > 0) {
				throw new Error(
					'Claude ran out of output tokens in the middle of a tool call.',
				);
			}
			if (message.stop_reason !== 'tool_use' || calls.length === 0) {
				return {
					answer: finalAnswer(text, message),
					stopReason: message.stop_reason,
					usage,
					toolCalls,
				};
			}

			// On Sonnet 5.5 most notes between tool calls come back as thinking blocks.
			const note = text || thoughtsOf(message);
			if (note) this.options.onEvent({type: 'narration', text: note});
			toolCalls += calls.length;
			// The tools are fast, and a write must land before a later read, so they run one by one, in the order Claude asked.
			const results: Anthropic.ToolResultBlockParam[] = [];
			for (const call of calls)
				results.push(await this.toolbox.run(call));
			// All results of one turn go back together, in one user message.
			this.messages.push({role: 'user', content: results});
		}
		throw new Error(
			`Claude was still calling tools after ${MAX_TURNS} turns.`,
		);
	}

	/** One request, streamed so the UI can show Claude thinking and writing as it happens. */
	private async stream(signal?: AbortSignal): Promise<Anthropic.Message> {
		this.options.onEvent({type: 'request'});
		const client = await this.options.client;
		const stream = client.messages.stream(
			{
				model: this.options.model,
				// Thinking counts toward this too.
				max_tokens: 64_000,
				system: this.system,
				tools: toolDefinitions,
				messages: this.messages,
				// Summaries instead of empty thinking blocks, so the user can see progress.
				thinking: {type: 'adaptive', display: 'summarized'},
				// The level recommended for agentic coding on Sonnet 5.5.
				output_config: {effort: 'medium'},
				// Caches the growing conversation too, so each turn re-reads it cheaply.
				cache_control: {type: 'ephemeral'},
			},
			// Leave it to the user to repeat a failed request.
			{signal, maxRetries: 0},
		);
		stream.on('streamEvent', event => {
			if (
				event.type === 'content_block_start' &&
				event.content_block.type === 'thinking'
			) {
				this.options.onEvent({type: 'thinking', delta: ''});
			}
		});
		stream.on('thinking', delta =>
			this.options.onEvent({type: 'thinking', delta}),
		);
		stream.on('text', delta => this.options.onEvent({type: 'text', delta}));

		return stream.finalMessage();
	}
}

function textOf(message: Anthropic.Message): string {
	return message.content
		.filter((block): block is Anthropic.TextBlock => block.type === 'text')
		.map(block => block.text)
		.join('')
		.trim();
}

function thoughtsOf(message: Anthropic.Message): string {
	return message.content
		.filter(
			(block): block is Anthropic.ThinkingBlock =>
				block.type === 'thinking',
		)
		.map(block => block.thinking)
		.join('\n')
		.trim();
}

function finalAnswer(text: string, message: Anthropic.Message): string {
	if (message.stop_reason === 'refusal') {
		const category = message.stop_details?.category;
		return (
			text ||
			`Claude declined this request${category ? ` (${category.replace(/_/g, ' ')})` : ''}.`
		);
	}
	if (message.stop_reason === 'max_tokens') {
		return `${text}\n\n[The answer hit the output limit and was cut off.]`;
	}
	return text;
}

export function systemPrompt(root: string, skills: Skill[]): string {
	const base = `You are mini-agent, a small coding agent that runs in the user's terminal. You are working in the project at ${root}.

Use read_directory to explore a folder, find_files to locate code, read_file to inspect it, and git_log for recent commits. When the user asks you to write or change code, do it: read a file before you change it, use edit_file for a focused change and write_file for a new file, and keep changes small. You cannot run commands, so tell the user exactly what to run to try the change. Show code in your answer in fenced code blocks with a language.

Ground project advice in the files and Git history. If the question is unrelated to the project, answer directly without inspecting files. The user sees your tool calls as progress. Make the final answer stand on its own in concise Markdown.`;

	if (skills.length === 0) return base;

	return `${base}

# Skills

Match the current request to the descriptions below. If a skill fits, read its SKILL.md with read_file first, unless its instructions are already in the conversation. Follow those instructions exactly, including any required wording and format. Resolve references relative to the skill directory and read only the supporting files you need. If no skill fits, answer normally without loading or applying one.

${skillCatalog(skills, root)}`;
}
