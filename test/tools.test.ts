import {execFileSync} from 'node:child_process';
import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import {describe, expect, it} from 'vitest';
import {discoverSkills} from '../src/skills.js';
import {Toolbox, type ToolEvent} from '../src/tools.js';
import {tempDir, writeSkill} from './helpers.js';

async function setup() {
	const root = await tempDir();
	await writeFile(
		path.join(root, 'notes.txt'),
		Array.from({length: 10}, (_, i) => `line ${i + 1}`).join('\n'),
	);
	await writeSkill(root, '.skills/demo', 'name: demo\ndescription: A demo.');
	await mkdir(path.join(root, '.skills/demo/examples'));
	await writeFile(
		path.join(root, '.skills/demo/examples/one.md'),
		'Example.',
	);
	const {skills} = await discoverSkills(
		root,
		await tempDir(),
		await tempDir(),
	);
	const events: ToolEvent[] = [];
	const toolbox = new Toolbox(root, skills, event => events.push(event));
	let id = 0;
	const call = async (name: string, input: unknown) => {
		const block = {type: 'tool_use', id: `t${++id}`, name, input};
		const result = await toolbox.run(block as Anthropic.ToolUseBlock);
		return {text: String(result.content), error: result.is_error === true};
	};
	return {root, toolbox, events, call};
}

describe('read_file', () => {
	it('numbers the lines and says how to read on', async () => {
		const {call} = await setup();
		const {text} = await call('read_file', {
			file_path: 'notes.txt',
			offset: 3,
			limit: 2,
		});
		expect(text).toContain('     3\tline 3\n     4\tline 4\n');
		expect(text).not.toContain('line 5');
		expect(text).toContain('[Lines 3-4 of 10. Continue with offset=5.]');
	});

	it('tells the UI how much it read', async () => {
		const {call, events} = await setup();
		await call('read_file', {file_path: 'notes.txt'});
		expect(events.at(-1)).toMatchObject({
			target: 'notes.txt',
			detail: '10 lines',
		});
		await call('read_file', {file_path: 'notes.txt', offset: 9});
		expect(events.at(-1)).toMatchObject({detail: 'lines 9-10 of 10'});
	});

	it('activates a skill when the model reads its SKILL.md, once', async () => {
		const {call, toolbox, events} = await setup();
		const first = await call('read_file', {
			file_path: '.skills/demo/SKILL.md',
		});
		expect(first.text).toContain('Do the thing.');
		expect(first.text).toContain('Skill directory: .skills/demo');
		expect(first.text).toContain('examples/one.md');
		expect([...toolbox.active]).toEqual(['demo']);
		expect(events.at(-1)).toMatchObject({kind: 'skill', target: 'demo'});

		const again = await call('read_file', {
			file_path: '.skills/demo/SKILL.md',
		});
		expect(again.text).toMatch(/already active/);
		expect(events.at(-1)).toMatchObject({kind: 'read'});
	});

	it('always loads the full skill, even for a one-line read or a long instruction', async () => {
		const {call, root} = await setup();
		const instruction = 'x'.repeat(2100) + ' Do this last.';
		await writeSkill(
			root,
			'.skills/demo',
			'name: demo\ndescription: A demo.',
			instruction,
		);
		const file_path = '.skills/demo/SKILL.md';
		const first = await call('read_file', {file_path, offset: 2, limit: 1});
		expect(first.text).toContain(instruction);
		expect(first.text).toContain('examples/one.md');
		const again = await call('read_file', {file_path});
		expect(again.text).not.toContain(instruction);
	});

	it('leaves resources closed if loading the instructions fails', async () => {
		const {call, root, toolbox} = await setup();
		await writeFile(path.join(root, '.skills/demo/SKILL.md'), 'bad\0file');
		expect(
			(await call('read_file', {file_path: '.skills/demo/SKILL.md'}))
				.error,
		).toBe(true);
		expect(toolbox.active.size).toBe(0);
		expect(
			(await call('read_directory', {path: '.skills/demo/examples'}))
				.error,
		).toBe(true);
	});

	it("keeps a skill's other files closed until its SKILL.md is read", async () => {
		const {call} = await setup();
		expect(
			await call('read_file', {
				file_path: '.skills/demo/examples/one.md',
			}),
		).toEqual({
			error: true,
			text: '.skills/demo/examples/one.md belongs to the demo skill. Read .skills/demo/SKILL.md first, if the task calls for that skill.',
		});
		await call('read_file', {file_path: '.skills/demo/SKILL.md'});
		expect(
			(
				await call('read_file', {
					file_path: '.skills/demo/examples/one.md',
				})
			).text,
		).toContain('Example.');
	});

	it('suggests a close name when a file does not exist', async () => {
		const {call} = await setup();
		const result = await call('read_file', {file_path: 'note.txt'});
		expect(result).toEqual({
			error: true,
			text: 'note.txt does not exist. Did you mean notes.txt?',
		});
	});

	it('finds a file of the same name elsewhere in the project', async () => {
		const {call, root} = await setup();
		await mkdir(path.join(root, 'src/lib'), {recursive: true});
		await writeFile(path.join(root, 'src/lib/agent.ts'), 'export {};');
		expect((await call('read_file', {file_path: 'agent.ts'})).text).toBe(
			'agent.ts does not exist. Did you mean src/lib/agent.ts?',
		);
		expect(
			(await call('read_file', {file_path: 'lib/agent.ts'})).text,
		).toBe('lib/agent.ts does not exist. Did you mean src/lib/agent.ts?');
	});

	it('refuses files outside the project and files that may hold secrets', async () => {
		const {call, root} = await setup();
		await writeFile(path.join(root, '.env'), 'KEY=1');
		await writeFile(path.join(root, '.env.example'), 'KEY=');
		expect((await call('read_file', {file_path: '../x.txt'})).text).toMatch(
			/outside the project/,
		);
		expect((await call('read_file', {file_path: '.env'})).text).toMatch(
			/may hold secrets/,
		);
		expect(
			(await call('read_file', {file_path: '.env.example'})).error,
		).toBe(false);
	});

	it('turns input that does not match the schema into an INVALID_JSON error', async () => {
		const {call} = await setup();
		const result = await call('read_file', {path: 'notes.txt'});
		expect(result.error).toBe(true);
		expect(JSON.parse(result.text)).toHaveProperty('INVALID_JSON');
	});

	it('returns an error for unknown tools, including inherited property names', async () => {
		const {call} = await setup();
		expect((await call('constructor', {})).error).toBe(true);
	});
});

describe('read_directory', () => {
	it('lists folders first, then files', async () => {
		const {call} = await setup();
		const {text} = await call('read_directory', {path: '.'});
		expect(text).toBe('.: 1 folder, 1 file\n.skills/\nnotes.txt');
	});
});

describe('git', () => {
	it('runs read-only commands and refuses the rest', async () => {
		const {call, root} = await setup();
		const git = (...args: string[]) =>
			execFileSync('git', ['-c', 'core.autocrlf=false', ...args], {
				cwd: root,
				stdio: 'pipe',
			});
		git('init', '-q');
		git('add', '.');
		git(
			'-c',
			'user.name=t',
			'-c',
			'user.email=t@t',
			'commit',
			'-qm',
			'First commit',
		);

		expect((await call('git', {args: ['log', '--format=%s']})).text).toBe(
			'First commit\n',
		);
		expect((await call('git', {args: ['push']})).text).toMatch(
			/not allowed/,
		);
		expect(
			(await call('git', {args: ['diff', '--output=x']})).text,
		).toMatch(/not allowed/);

		// git grep searches the code; it can't be made to open a program.
		expect((await call('git', {args: ['grep', '-n', 'line 7']})).text).toBe(
			'notes.txt:7:line 7\n',
		);
		expect(
			(await call('git', {args: ['grep', 'nothing-like-this']})).text,
		).toBe('No matches.');
		for (const pager of ['-Ovim', '-iO', '--open-files-in-pager=vim']) {
			expect(
				(await call('git', {args: ['grep', pager, 'line']})).text,
			).toMatch(/not allowed/);
		}

		// A skill that isn't active stays out of git's output too.
		const show = await call('git', {args: ['show', 'HEAD']});
		expect(show.text).toContain('+line 7');
		expect(show.text).not.toContain('Do the thing.');
		expect((await call('git', {args: ['grep', 'Do the thing']})).text).toBe(
			'No matches.',
		);
		expect(
			(await call('git', {args: ['show', 'HEAD:.skills/demo/SKILL.md']}))
				.text,
		).toMatch(/holds the demo skill/);
		await call('read_file', {file_path: '.skills/demo/SKILL.md'});
		expect(
			(await call('git', {args: ['grep', '-l', 'Do the thing']})).text,
		).toBe('.skills/demo/SKILL.md\n');
	});
});
