import {mkdir, readFile, symlink, writeFile} from 'node:fs/promises';
import path from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import {describe, expect, it} from 'vitest';
import {discoverSkills} from '../src/skills.js';
import {Toolbox, type ToolEvent} from '../src/tools.js';
import {initRepo, tempDir, writeSkill} from './helpers.js';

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

	it('reuses a file window without losing a different window', async () => {
		const {call} = await setup();
		const first = {file_path: 'notes.txt', limit: 2};
		await call('read_file', first);
		expect((await call('read_file', first)).text).not.toContain('line 1');
		expect((await call('read_file', {...first, offset: 3})).text).toContain(
			'line 3',
		);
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

	it('reports oversized instructions instead of silently activating a partial skill', async () => {
		const {call, root, toolbox} = await setup();
		await writeFile(
			path.join(root, '.skills/demo/SKILL.md'),
			'x'.repeat(130 * 1024),
		);
		const result = await call('read_file', {
			file_path: '.skills/demo/SKILL.md',
		});
		expect(result.error).toBe(true);
		expect(result.text).toContain('too large');
		expect(toolbox.active.size).toBe(0);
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

	it('tells the model how to find a missing file', async () => {
		const {call} = await setup();
		const result = await call('read_file', {file_path: 'note.txt'});
		expect(result.error).toBe(true);
		expect(result.text).toContain('note.txt');
		expect(result.text).toContain('find_files');
	});

	it('keeps links from exposing outside files or inactive resources', async () => {
		const {call, root} = await setup();
		const outside = await tempDir();
		await writeFile(path.join(outside, 'one.md'), 'Outside');
		await symlink(outside, path.join(root, 'outside'), 'junction');
		await symlink(
			path.join(root, '.skills/demo/examples'),
			path.join(root, 'alias'),
			'junction',
		);
		for (const dir of ['outside', 'alias']) {
			expect(
				(await call('read_file', {file_path: `${dir}/one.md`})).error,
			).toBe(true);
			expect((await call('read_directory', {path: dir})).error).toBe(
				true,
			);
		}
	});

	it('keeps Git internals and skills outside the catalog out of file reads', async () => {
		const {call, root} = await setup();
		await mkdir(path.join(root, '.git'));
		await writeFile(path.join(root, '.git/config'), 'private');
		await writeSkill(
			root,
			'.agents/skills/demo',
			'name: demo\ndescription: Shadowed.',
		);
		for (const file_path of [
			'.git/config',
			'.agents/skills/demo/SKILL.md',
		]) {
			expect((await call('read_file', {file_path})).error).toBe(true);
		}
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
		const {call, root} = await setup();
		await writeFile(path.join(root, '.env'), 'TEST_ONLY');
		const {text} = await call('read_directory', {path: '.'});
		expect(text).toBe('.: 1 folder, 1 file\n.skills/\nnotes.txt');
	});
});

describe('Git tools', () => {
	async function repo() {
		const {call, root} = await setup();
		const git = initRepo(root);
		git('add', 'notes.txt');
		git('commit', '-qm', 'Add notes');
		git('add', '.skills');
		git('commit', '-qm', 'Add demo skill');
		return call;
	}

	it('includes skill-only commits in the changelog without any patches', async () => {
		const call = await repo();
		const {text} = await call('git_log', {});
		expect(text).toContain('Add demo skill');
		expect(text).toContain('Add notes');
		expect(text).not.toContain('Do the thing.');
		expect(text).not.toContain('line 7');
		const recent = await call('git_log', {limit: 1});
		expect(recent.text).toContain('Add demo skill');
		expect(recent.text).not.toContain('Add notes');
	});

	it('finds tracked files by literal text and leaves skills to read_file', async () => {
		const call = await repo();
		expect((await call('find_files', {})).text.trim()).toBe('notes.txt');
		expect(
			(await call('find_files', {containing: 'line 7'})).text.trim(),
		).toBe('notes.txt');
		for (const containing of ['Do the thing.', 'line .*', '--help']) {
			expect((await call('find_files', {containing})).text).toBe(
				'No matches.',
			);
		}
		await call('read_file', {file_path: '.skills/demo/SKILL.md'});
		expect((await call('find_files', {containing: 'Example.'})).text).toBe(
			'No matches.',
		);
	});

	it('accepts no raw Git commands or flags', async () => {
		const {call} = await setup();
		expect((await call('git', {args: ['show', 'HEAD']})).error).toBe(true);
		expect((await call('git_log', {args: ['--patch']})).error).toBe(true);
		expect((await call('find_files', {args: ['--no-index']})).error).toBe(
			true,
		);
	});
});

describe('write_file and edit_file', () => {
	it('creates a file, folders included, and shows the code', async () => {
		const {root, call, events} = await setup();
		const {text, error} = await call('write_file', {
			file_path: 'src/math.ts',
			content: 'export const add = (a: number, b: number) => a + b;\n',
		});
		expect(error).toBe(false);
		expect(text).toBe('Created src/math.ts (1 line).');
		expect(await readFile(path.join(root, 'src/math.ts'), 'utf8')).toBe(
			'export const add = (a: number, b: number) => a + b;\n',
		);
		expect(events.at(-1)).toMatchObject({
			kind: 'write',
			target: 'src/math.ts',
			detail: 'Created · 1 line',
			preview: {lang: 'typescript'},
		});
	});

	it('replaces exactly one match, keeps Windows line endings and shows a diff', async () => {
		const {root, call, events} = await setup();
		await writeFile(
			path.join(root, 'app.js'),
			'const a = 1;\r\nconst b = 2;\r\n',
		);
		const {text} = await call('edit_file', {
			file_path: 'app.js',
			old_text: 'const b = 2;',
			new_text: 'const b = 3;',
		});
		expect(text).toBe('Edited app.js at line 2.');
		expect(await readFile(path.join(root, 'app.js'), 'utf8')).toBe(
			'const a = 1;\r\nconst b = 3;\r\n',
		);
		expect(events.at(-1)).toMatchObject({
			kind: 'edit',
			detail: 'Line 2 · +1 −1',
			preview: {lang: 'diff', text: '- const b = 2;\n+ const b = 3;'},
		});
	});

	it('asks for more context when the text is missing or appears twice', async () => {
		const {root, call} = await setup();
		await writeFile(path.join(root, 'twice.txt'), 'x\nx\n');
		expect(
			(
				await call('edit_file', {
					file_path: 'twice.txt',
					old_text: 'x',
					new_text: 'y',
				})
			).text,
		).toContain('more than once');
		expect(
			(
				await call('edit_file', {
					file_path: 'twice.txt',
					old_text: 'z',
					new_text: 'y',
				})
			).text,
		).toContain('was not found');
		expect(
			(
				await call('edit_file', {
					file_path: 'nope.txt',
					old_text: 'z',
					new_text: 'y',
				})
			).text,
		).toContain('Use write_file');
	});

	it('never writes outside the project, into .git, secrets or skills', async () => {
		const {call} = await setup();
		for (const file_path of [
			'../outside.txt',
			'.git/config',
			'.env',
			'.skills/demo/SKILL.md',
			'.agents/skills/new/SKILL.md',
		]) {
			const {error} = await call('write_file', {file_path, content: 'x'});
			expect(error, file_path).toBe(true);
		}
	});
});
