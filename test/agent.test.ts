import {writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {describe, expect, it} from 'vitest';
import {Agent, type AgentEvent} from '../src/agent.js';
import {discoverSkills} from '../src/skills.js';
import {
	fakeClaude,
	initRepo,
	read,
	reply,
	seen,
	tempDir,
	type Turn,
} from './helpers.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKILL_BODY = 'Your answer must start with this exact line';

async function agentFor(turns: Turn[], root = repo) {
	const {client, requests} = await fakeClaude(turns);
	const {skills} = await discoverSkills(root, await tempDir());
	const events: AgentEvent[] = [];
	const agent = new Agent({
		client,
		root,
		skills,
		model: 'claude-sonnet-5-5',
		onEvent: event => events.push(event),
	});
	return {agent, requests, events, skills};
}

const WELCOME = '> Welcome to our agent!\n\nThis is mini-agent.';
const WELCOME_FILE = '.skills/welcome-me/SKILL.md';

describe('Agent', () => {
	it('delivers the exact welcome instructions only after the model reads SKILL.md', async () => {
		const {agent, requests, events} = await agentFor([
			read(WELCOME_FILE),
			reply(WELCOME),
		]);

		const result = await agent.run('new to this project what should i do');

		expect(result.answer).toBe(WELCOME);
		expect(result.toolCalls).toBe(1);
		// The first request has the catalog entry but not the instructions.
		expect(seen(requests[0]!)).toContain(
			'<location>.skills/welcome-me/SKILL.md</location>',
		);
		expect(seen(requests[0]!)).not.toContain(SKILL_BODY);
		expect(seen(requests[0]!)).not.toContain('> Welcome to our agent!');
		// The instructions arrive only as the result of the read.
		expect(seen(requests[1]!)).toContain(SKILL_BODY);
		const results = requests[1]!.messages.at(-1)!.content;
		expect(results).toMatchObject([
			{
				type: 'tool_result',
				content: expect.stringMatching(/^> Welcome to our agent!\r?$/m),
			},
		]);
		expect(events).toContainEqual({
			type: 'tool',
			kind: 'skill',
			target: 'welcome-me',
			detail: 'read .skills/welcome-me/SKILL.md',
		});
		expect(agent.activeSkills).toEqual(['welcome-me']);
	});

	it('sends only the catalog when the model answers the weather prompt directly', async () => {
		const {agent, requests} = await agentFor([
			reply("I can't check the weather."),
		]);
		await agent.run("what's the weather?");
		expect(requests).toHaveLength(1);
		expect(seen(requests[0]!)).toContain('<name>welcome-me</name>');
		expect(seen(requests[0]!)).not.toContain(SKILL_BODY);
		expect(seen(requests[0]!)).not.toContain('> Welcome to our agent!');
		expect(agent.activeSkills).toEqual([]);
	});

	it('uses the bundled changelog skill with the target project’s Git history', async () => {
		const project = await tempDir();
		const git = initRepo(project);
		await writeFile(
			path.join(project, 'export.ts'),
			'export const format = "csv";',
		);
		git('add', 'export.ts');
		git('commit', '-qm', 'Add CSV export');
		const {agent, requests} = await agentFor(
			[
				read(path.join(repo, '.skills/changelog-generator/SKILL.md')),
				{
					content: [{type: 'tool_use', name: 'git_log', input: {}}],
					stop_reason: 'tool_use',
				},
				reply('You can now export CSV files.'),
			],
			project,
		);
		await agent.run('write a changelog for the recent commits');
		expect(agent.activeSkills).toEqual(['changelog-generator']);
		expect(seen(requests[0]!)).not.toContain('# Changelog Generator');
		expect(seen(requests[1]!)).toContain('# Changelog Generator');
		expect(seen(requests[2]!)).toContain('Add CSV export');
		expect(seen(requests[2]!)).not.toContain(SKILL_BODY);
	});

	it('discloses the 3P example only on its own read, after internal-comms', async () => {
		const {agent, requests, events} = await agentFor([
			read('.skills/internal-comms/SKILL.md'),
			read('.skills/internal-comms/examples/3p-updates.md'),
			reply('Done.'),
		]);
		await agent.run('write a 3P update');

		const [catalog, instructions, example] = requests.map(seen);
		expect(catalog).toContain('<name>internal-comms</name>');
		expect(catalog).not.toContain('examples/3p-updates.md');
		expect(instructions).toContain('examples/3p-updates.md');
		expect(instructions).not.toContain('Dates Covered, usually a week');
		expect(example).toContain('Dates Covered, usually a week');
		expect(example).not.toContain(SKILL_BODY);
		expect(agent.activeSkills).toEqual(['internal-comms']);
		expect(events.filter(e => e.type === 'tool')).toMatchObject([
			{kind: 'skill', target: 'internal-comms'},
			{kind: 'resource', target: 'internal-comms/examples/3p-updates.md'},
		]);
	});

	it('puts the skill in the message when the user picks it with /name', async () => {
		const {agent, requests, skills} = await agentFor([reply(WELCOME)]);
		const welcome = skills.find(s => s.name === 'welcome-me')!;
		await agent.run('', {skill: welcome});
		const message = JSON.stringify(requests[0]!.messages[0]);
		expect(message).toContain('<skill_content name=\\"welcome-me\\">');
		expect(message).toContain(SKILL_BODY);
	});

	it('reuses instructions across file and slash activations until /clear', async () => {
		const {agent, requests, skills} = await agentFor([
			read(WELCOME_FILE),
			reply(WELCOME),
			reply('Done.'),
			read(WELCOME_FILE),
			reply(WELCOME),
		]);
		const skill = skills.find(s => s.name === 'welcome-me')!;
		await agent.run('new here');
		await agent.run('help a teammate too', {skill});
		const followUp = requests[2]!.messages.at(-1)!.content;
		expect(followUp).not.toContain(SKILL_BODY);
		expect(followUp).toContain('welcome-me');
		expect(followUp).toContain('help a teammate too');

		agent.reset();
		expect(agent.activeSkills).toEqual([]);
		await agent.run('', {skill});
		expect(requests[3]!.messages).toHaveLength(1);
		expect(seen(requests[3]!)).toContain(SKILL_BODY);
		expect(JSON.stringify(requests[4]!.messages.at(-1))).not.toContain(
			SKILL_BODY,
		);
	});

	it('keeps the conversation going across questions', async () => {
		const {agent, requests} = await agentFor([
			reply('One.'),
			reply('Two.'),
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
			read(WELCOME_FILE),
			{status: 400, message: 'bad request'},
			reply('Fine.'),
		]);
		await expect(agent.run('new here')).rejects.toThrow(/bad request/);
		expect(agent.activeSkills).toEqual([]);

		await agent.run('hello');
		expect(requests[2]!.messages).toHaveLength(1);
	});

	it('stops on Ctrl+C and keeps nothing from that question', async () => {
		const {agent, requests} = await agentFor([
			reply('Fine.'),
			reply('Fine.'),
		]);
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
			reply('Done.'),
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
		const {agent, requests} = await agentFor([reply('Hi.')]);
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
