import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {describe, expect, it} from 'vitest';
import {Agent, type AgentEvent} from '../src/agent.js';
import {discoverSkills} from '../src/skills.js';
import {fakeClaude, seen, tempDir, type Turn} from './helpers.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKILL_BODY = 'Your answer must start with this exact line';

async function agentFor(turns: Turn[]) {
	const {client, requests} = await fakeClaude(turns);
	const {skills} = await discoverSkills(repo, await tempDir());
	const events: AgentEvent[] = [];
	const agent = new Agent({
		client,
		root: repo,
		skills,
		model: 'claude-sonnet-5-5',
		onEvent: event => events.push(event),
	});
	return {agent, requests, events, skills};
}

const WELCOME = '> Welcome to our agent!\n\nThis is mini-agent.';

describe('Agent', () => {
	it('activates welcome-me by reading its SKILL.md, and returns the answer as written', async () => {
		const {agent, requests, events} = await agentFor([
			{
				content: [
					{
						type: 'tool_use',
						name: 'read_file',
						input: {file_path: '.skills/welcome-me/SKILL.md'},
					},
				],
				stop_reason: 'tool_use',
			},
			{content: [{type: 'text', text: WELCOME}], stop_reason: 'end_turn'},
		]);

		const result = await agent.run('new to this project what should i do');

		expect(result.answer).toBe(WELCOME);
		expect(result.toolCalls).toBe(1);
		// The first request has the catalog entry but not the instructions.
		expect(seen(requests[0]!)).toContain(
			'<location>.skills/welcome-me/SKILL.md</location>',
		);
		expect(seen(requests[0]!)).not.toContain(SKILL_BODY);
		// The instructions arrive only as the result of the read.
		expect(seen(requests[1]!)).toContain(SKILL_BODY);
		expect(events).toContainEqual({
			type: 'tool',
			kind: 'skill',
			target: 'welcome-me',
			detail: 'read .skills/welcome-me/SKILL.md',
		});
		expect(agent.activeSkills).toEqual(['welcome-me']);
	});

	it('loads no skill for a request no skill matches', async () => {
		const {agent, requests} = await agentFor([
			{
				content: [{type: 'text', text: "I can't check the weather."}],
				stop_reason: 'end_turn',
			},
		]);
		await agent.run("what's the weather?");
		expect(requests).toHaveLength(1);
		expect(seen(requests[0]!)).not.toContain(SKILL_BODY);
		expect(agent.activeSkills).toEqual([]);
	});

	it('puts the skill in the message when the user picks it with /name', async () => {
		const {agent, requests, skills} = await agentFor([
			{content: [{type: 'text', text: WELCOME}], stop_reason: 'end_turn'},
		]);
		const welcome = skills.find(s => s.name === 'welcome-me')!;
		await agent.run('', {skill: welcome});
		const message = JSON.stringify(requests[0]!.messages[0]);
		expect(message).toContain('<skill_content name=\\"welcome-me\\">');
		expect(message).toContain(SKILL_BODY);
	});

	it('keeps the conversation going across questions', async () => {
		const {agent, requests} = await agentFor([
			{content: [{type: 'text', text: 'One.'}], stop_reason: 'end_turn'},
			{content: [{type: 'text', text: 'Two.'}], stop_reason: 'end_turn'},
		]);
		await agent.run('first');
		await agent.run('second');
		expect(requests[1]!.messages.map(m => m.role)).toEqual([
			'user',
			'assistant',
			'user',
		]);
	});

	it('undoes a failed question, so the next one starts clean', async () => {
		const {agent, requests} = await agentFor([
			{
				content: [
					{
						type: 'tool_use',
						name: 'read_file',
						input: {file_path: '.skills/welcome-me/SKILL.md'},
					},
				],
				stop_reason: 'tool_use',
			},
			{status: 400, message: 'bad request'},
			{content: [{type: 'text', text: 'Fine.'}], stop_reason: 'end_turn'},
		]);
		await expect(agent.run('new here')).rejects.toThrow(/bad request/);
		expect(agent.activeSkills).toEqual([]);

		await agent.run('hello');
		expect(requests[2]!.messages).toHaveLength(1);
	});

	it('stops on Ctrl+C and keeps nothing from that question', async () => {
		const reply: Turn = {
			content: [{type: 'text', text: 'Fine.'}],
			stop_reason: 'end_turn',
		};
		const {agent, requests} = await agentFor([reply, reply]);
		const controller = new AbortController();
		controller.abort();
		await expect(
			agent.run('slow question', {signal: controller.signal}),
		).rejects.toThrow();

		await agent.run('hello');
		expect(requests.at(-1)!.messages).toHaveLength(1);
	});

	it('stops when the output limit cuts a tool call off', async () => {
		const {agent} = await agentFor([
			{
				content: [
					{
						type: 'tool_use',
						name: 'read_file',
						input: {file_path: 'README.md'},
					},
				],
				stop_reason: 'max_tokens',
			},
		]);
		await expect(agent.run('read it')).rejects.toThrow(
			/ran out of output tokens/,
		);
	});

	it('shows the thinking before a tool call as progress, and sends it back unchanged', async () => {
		const note = 'The user is new here, so the welcome-me skill fits.';
		const {agent, requests, events} = await agentFor([
			{
				content: [
					{type: 'thinking', thinking: note},
					{
						type: 'tool_use',
						name: 'read_file',
						input: {file_path: 'README.md'},
					},
				],
				stop_reason: 'tool_use',
			},
			{content: [{type: 'text', text: 'Done.'}], stop_reason: 'end_turn'},
		]);
		await agent.run('new here');
		expect(events).toContainEqual({type: 'thinking', delta: note});
		expect(events).toContainEqual({type: 'narration', text: note});
		expect(requests[1]!.messages[1]!.content).toContainEqual({
			type: 'thinking',
			thinking: note,
			signature: 'sig',
		});
	});

	it('says why when Claude declines', async () => {
		const {agent} = await agentFor([{content: [], stop_reason: 'refusal'}]);
		const result = await agent.run('something it declines');
		expect(result.answer).toBe('Claude declined this request.');
	});

	it('sends the settings Sonnet 5.5 wants with every request', async () => {
		const {agent, requests} = await agentFor([
			{content: [{type: 'text', text: 'Hi.'}], stop_reason: 'end_turn'},
		]);
		await agent.run('hi');
		const request = requests[0]! as unknown as Record<string, unknown> &
			(typeof requests)[0];
		expect(request.stream).toBe(true);
		expect(request.max_tokens).toBe(64_000);
		expect(request.thinking).toEqual({
			type: 'adaptive',
			display: 'summarized',
		});
		expect(request.cache_control).toEqual({type: 'ephemeral'});
		expect(request.output_config).toEqual({effort: 'medium'});
		expect(
			request.tools!.every(
				t => 'eager_input_streaming' in t && t.eager_input_streaming,
			),
		).toBe(true);
	});
});
