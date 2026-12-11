// The agent loop: stream Claude's reply, run the tools it asks for, send the
// results back, and repeat until it answers.

import Anthropic from '@anthropic-ai/sdk';
import {skillCatalog, type Skill} from './skills.js';
import {Toolbox, toolDefinitions, type ToolEvent} from './tools.js';

export const DEFAULT_MODEL = 'claude-sonnet-5-5';
const MAX_TURNS = 30;

export type AgentEvent =
	| {type: 'request'}
	| {type: 'thinking'}
	| {type: 'text'; delta: string}
	/** Text Claude wrote before it called tools. It is progress, not the answer. */
	| {type: 'narration'; text: string}
	| {type: 'retry'}
	| ToolEvent;

export type Usage = {input: number; output: number};

export type RunResult = {
	answer: string;
	stopReason: Anthropic.StopReason | null;
	usage: Usage;
	toolCalls: number;
};

export type AgentOptions = {
	client: Anthropic;
	root: string;
	skills: Skill[];
	model: string;
	onEvent: (event: AgentEvent) => void;
};

export class Agent {
	private messages: Anthropic.MessageParam[] = [];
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

	/** Starts a new conversation. */
	reset(): void {
		this.messages = [];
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
			usage.input +=
				message.usage.input_tokens +
				(message.usage.cache_read_input_tokens ?? 0) +
				(message.usage.cache_creation_input_tokens ?? 0);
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
					answer: finalAnswer(text, message.stop_reason),
					stopReason: message.stop_reason,
					usage,
					toolCalls,
				};
			}

			if (text) this.options.onEvent({type: 'narration', text});
			toolCalls += calls.length;
			// The tools are fast and read-only, so they run one by one, in the order Claude asked.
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
		for (let attempt = 0; ; attempt++) {
			this.options.onEvent({type: 'request'});
			const stream = this.options.client.messages.stream(
				{
					model: this.options.model,
					max_tokens: 32_000,
					system: this.system,
					tools: toolDefinitions,
					messages: this.messages,
					output_config: {effort: 'medium'},
					// Caches the growing conversation too, so each turn re-reads it cheaply.
					cache_control: {type: 'ephemeral'},
				},
				{signal},
			);
			stream.on('streamEvent', event => {
				if (
					event.type === 'content_block_start' &&
					event.content_block.type === 'thinking'
				) {
					this.options.onEvent({type: 'thinking'});
				}
			});
			stream.on('text', delta =>
				this.options.onEvent({type: 'text', delta}),
			);

			try {
				return await stream.finalMessage();
			} catch (error) {
				// A tool input the SDK could not parse, or a dropped stream: send the turn again,
				// twice at most. API errors (auth, rate limits, Ctrl+C) go to the caller.
				if (
					error instanceof Anthropic.APIError ||
					signal?.aborted ||
					attempt >= 2
				)
					throw error;
				this.options.onEvent({type: 'retry'});
			}
		}
	}
}

function textOf(message: Anthropic.Message): string {
	return message.content
		.filter((block): block is Anthropic.TextBlock => block.type === 'text')
		.map(block => block.text)
		.join('')
		.trim();
}

function finalAnswer(
	text: string,
	stopReason: Anthropic.StopReason | null,
): string {
	if (stopReason === 'refusal')
		return text || 'Claude declined to answer this request.';
	if (stopReason === 'max_tokens')
		return `${text}\n\n[The answer hit the output limit and was cut off.]`;
	return text;
}

export function systemPrompt(root: string, skills: Skill[]): string {
	const base = `You are mini-agent, a small coding agent that runs in the user's terminal. You are working in the project at ${root}.

You have three read-only tools: read_directory, read_file and git. You cannot edit files or run other commands. When a task needs that, tell the user exactly what to run or change.

Look before you answer. Use the tools to learn what you need, and never invent files, commands or facts that the project does not show. Call tools without commentary: the user sees only your final message, so put the whole answer there, in short, concrete Markdown.`;

	if (skills.length === 0) return base;

	return `${base}

# Skills

Skills are folders of instructions for specific tasks. The catalog below gives each skill's name, a description of when to use it, and the location of its SKILL.md.

When the user's request matches a skill's description, read that skill's SKILL.md with read_file before you do anything else. Then follow its instructions exactly, including any wording or format it requires in your answer. Paths in a skill are relative to the skill's folder. Read the skill's other files only when its instructions point you to them. Do not read a skill that the request does not call for.

${skillCatalog(skills, root)}`;
}
