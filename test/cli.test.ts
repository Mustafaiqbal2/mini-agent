import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {text} from 'node:stream/consumers';
import {fileURLToPath} from 'node:url';
import {describe, expect, it} from 'vitest';
import {
	fakeClaude,
	reply,
	seen,
	tempDir,
	writeSkill,
	type Turn,
} from './helpers.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

/** Exercise the built CLI with a clean home, no inherited credentials and a loopback API. */
async function run(args: string[], turns: Turn[] = [], stdin = '') {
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
