import {spawn} from 'node:child_process';
import {mkdir} from 'node:fs/promises';
import path from 'node:path';
import {once} from 'node:events';
import {text} from 'node:stream/consumers';
import {fileURLToPath} from 'node:url';
import {describe, expect, it} from 'vitest';
import {
	fakeClaude,
	read,
	reply,
	seen,
	tempDir,
	writeSkill,
	type Turn,
} from './helpers.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

/** Exercise the built CLI with a clean home, no inherited credentials and a loopback API. */
async function run(
	args: string[],
	turns: Turn[] = [],
	stdin = '',
	env: Record<string, string> = {},
) {
	const home = await tempDir();
	const {client, requests} = await fakeClaude(turns);
	const child = spawn(process.execPath, [cli, ...args], {
		windowsHide: true,
		env: {
			PATH: process.env.PATH,
			SystemRoot: process.env.SystemRoot,
			USERPROFILE: home,
			HOME: home,
			ANTHROPIC_BASE_URL: client.baseURL,
			ANTHROPIC_API_KEY: 'test-key',
			...env,
		},
	});
	child.stdin.end(stdin);
	const [[code], stdout, stderr] = await Promise.all([
		once(child, 'close'),
		text(child.stdout),
		text(child.stderr),
	]);
	return {code, stdout, stderr, requests};
}

describe('CLI', () => {
	it('keeps narration and tool progress off stdout, including a batch of calls', async () => {
		const answer = '> Welcome to our agent!\n\nTry `npm test`.';
		const result = await run(
			['new to this project what should i do'],
			[
				{
					content: [
						{type: 'text', text: 'Checking the project.'},
						{
							type: 'tool_use',
							name: 'read_file',
							input: {file_path: '.skills/welcome-me/SKILL.md'},
						},
						{
							type: 'tool_use',
							name: 'read_file',
							input: {file_path: 'package.json'},
						},
					],
					stop_reason: 'tool_use',
				},
				reply(answer),
			],
		);
		expect(result.code).toBe(0);
		expect(result.stdout).toBe(answer + '\n');
		expect(result.stderr).toContain('Checking the project.');
		expect(result.stderr).toContain('skill welcome-me');
		expect(result.stderr).toContain('package.json');
		expect(result.requests[0]!.model).toBe('claude-sonnet-5-5');
		expect(result.requests[1]!.messages.at(-1)!.content).toMatchObject([
			{
				tool_use_id: 'toolu_2',
				content: expect.stringContaining('> Welcome to our agent!'),
			},
			{
				tool_use_id: 'toolu_3',
				content: expect.stringContaining('"mini-agent"'),
			},
		]);
	});

	it('honors -C and explicit activation without a model round trip for discovery', async () => {
		const root = await tempDir();
		await writeSkill(
			root,
			'.skills/demo',
			'name: demo\ndescription: Demo.',
			'Use this local example.',
		);
		const result = await run(
			['-q', '-C', root, '-p', '/demo please'],
			[reply('Done.')],
		);
		expect(result).toMatchObject({code: 0, stdout: 'Done.\n', stderr: ''});
		expect(result.requests).toHaveLength(1);
		expect(seen(result.requests[0]!)).toContain('Use this local example.');
		expect(seen(result.requests[0]!)).toContain('please');
	});

	it('lists skills locally in one-shot mode', async () => {
		const result = await run(['/skills'], [reply('unexpected request')]);
		expect(result.requests).toHaveLength(0);
		expect(result.stdout).toContain('welcome-me');
		expect(result.code).toBe(0);
	});

	it('shows the context tiers locally, before any skill is loaded', async () => {
		const result = await run(['/context'], [reply('unexpected request')]);
		expect(result.requests).toHaveLength(0);
		expect(result.code).toBe(0);
		expect(result.stdout).toMatch(
			/Catalog\s+3 skills: name \+ description/,
		);
		expect(result.stdout).toMatch(/[-○] welcome-me\s+on disk/);
		expect(result.stdout).toMatch(/internal-comms: 0 of 5 files\s+on disk/);
	});

	it('shows a skill and its opened resource in /context once Claude used them', async () => {
		const result = await run(
			['-q'],
			[
				read('.skills/internal-comms/SKILL.md'),
				read('.skills/internal-comms/examples/3p-updates.md'),
				reply('Update drafted.'),
			],
			'write a 3p update\n/context\n/exit\n',
		);
		expect(result.code).toBe(0);
		expect(result.stdout).toMatch(/[+●] internal-comms\s+~\d/);
		expect(result.stdout).toMatch(/[-○] welcome-me\s+on disk/);
		expect(result.stdout).toMatch(
			/internal-comms: 1 of 5 files\s+examples\/3p-updates\.md/,
		);
	});

	it('ends a run with which skills loaded and which stayed on disk', async () => {
		const result = await run(
			['new to this project what should i do'],
			[
				read('.skills/welcome-me/SKILL.md'),
				reply('> Welcome to our agent!'),
			],
		);
		expect(result.code).toBe(0);
		expect(result.stderr).toContain('welcome-me loaded');
		expect(result.stderr).toContain('2 skills stayed on disk');
	});

	it.runIf(process.platform === 'win32')(
		'undoes Git Bash turning "/context" into a path under the Git folder',
		async () => {
			const git = await tempDir();
			await mkdir(path.join(git, 'usr', 'bin'), {recursive: true});
			const env = {MSYSTEM: 'MINGW64', EXEPATH: path.join(git, 'bin')};
			const context = await run(
				[`${git.split(path.sep).join('/')}/context`],
				[reply('unexpected request')],
				'',
				env,
			);
			expect(context.requests).toHaveLength(0);
			expect(context.stdout).toContain('Catalog');
			const typo = await run(
				[`${git.split(path.sep).join('/')}/welcom-me`],
				[reply('unexpected request')],
				'',
				env,
			);
			expect(typo.requests).toHaveLength(0);
			expect(typo.stderr).toContain('Unknown command /welcom-me');
		},
	);

	it.each([
		['/welcom-me'],
		['--skils'],
		['--print'],
		['-C', 'missing-dir', 'hello'],
	])(
		'rejects bad input like %s before spending a request',
		async (...args) => {
			const result = await run(args, [reply('unexpected request')]);
			expect(result.requests).toHaveLength(0);
			expect(result.code).not.toBe(0);
			expect(result.stdout).toBe('');
			expect(result.stderr).toContain(
				args[0] === '-C' ? 'missing-dir' : args[0],
			);
		},
	);

	it('keeps piped sessions quiet and drops prior instructions on /clear', async () => {
		const result = await run(
			['-q'],
			[reply('First.'), reply('Second.')],
			"/welcome-me\n/clear\nwhat's the weather?\n/exit\n",
		);
		expect(result).toMatchObject({
			code: 0,
			stderr: '',
			stdout: 'First.\nSecond.\n',
		});
		expect(seen(result.requests[1]!)).not.toContain(
			'> Welcome to our agent!',
		);
	});

	it.each([{status: 429, message: 'busy'}, {emptyStream: true}] as Turn[])(
		'stops on an API or stream error without retrying',
		async failure => {
			const result = await run(
				['-q', 'hello'],
				[failure, reply('Unexpected retry')],
			);
			expect(result.requests).toHaveLength(1);
			expect(result.code).toBe(1);
			expect(result.stdout).toBe('');
			expect(result.stderr.trim()).not.toBe('');
		},
	);
});
