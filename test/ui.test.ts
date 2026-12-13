import {PassThrough} from 'node:stream';
import chalk from 'chalk';
import {afterEach, describe, expect, it} from 'vitest';
import {discoverSkills} from '../src/skills.js';
import {pickSkill, skillLine, styleAnswer} from '../src/ui.js';

const ANSWER = [
	'> Welcome to our agent!',
	'',
	'## Start here',
	'',
	'- Run **`npm install`**, then `npm test`.',
	'- See [the docs](https://example.com).',
].join('\n');

const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, '');

const tty = process.stdout.isTTY;
const columns = process.stdout.columns;
const level = chalk.level;
afterEach(() => {
	process.stdout.isTTY = tty;
	process.stdout.columns = columns;
	chalk.level = level;
});

describe('styleAnswer', () => {
	it('leaves a piped answer exactly as Claude wrote it', () => {
		process.stdout.isTTY = false;
		chalk.level = 3;
		expect(styleAnswer(ANSWER)).toBe(ANSWER);
	});

	it('renders Markdown on a terminal but keeps the > header as written', () => {
		process.stdout.isTTY = true;
		chalk.level = 3;
		expect(strip(styleAnswer(ANSWER)).split('\n')).toEqual([
			'> Welcome to our agent!',
			'',
			'Start here',
			'',
			'• Run npm install, then npm test.',
			'• See the docs (https://example.com).',
		]);
	});

	it('leaves even a narrow terminal to wrap the welcome line itself', () => {
		process.stdout.isTTY = true;
		process.stdout.columns = 18;
		chalk.level = 3;
		expect(strip(styleAnswer('> Welcome to our agent!'))).toBe(
			'> Welcome to our agent!',
		);
	});
});

describe('skill browsing', () => {
	const root = process.cwd();
	const catalog = discoverSkills(root, root);

	it('finds a skill by description and returns an editable draft without loading it', async () => {
		const {skills} = await catalog;
		const input = new PassThrough();
		const output = new PassThrough();
		const draft = pickSkill(skills, root, [], input, output);
		input.write('3p');
		input.write('\r');
		expect(await draft).toBe('/internal-comms ');
		const preview = strip(output.read().toString());
		expect(preview).toContain('.skills/internal-comms/SKILL.md');
		expect(preview).not.toContain('examples/3p-updates.md');
	});

	it('lets you back out without a command', async () => {
		const {skills} = await catalog;
		const input = new PassThrough();
		const draft = pickSkill(skills, root, [], input, new PassThrough());
		input.write('\x1b');
		expect(await draft).toBe('');
	});

	it('keeps the loaded skill visible when the whole catalog does not fit', async () => {
		const {skills} = await catalog;
		const active = new Set(['welcome-me']);
		const wide = strip(skillLine(skills, active, 100));
		expect(wide).toMatch(/[●+] welcome-me/);
		expect(wide).toMatch(/[○-] internal-comms/);
		const narrow = strip(skillLine(skills, active, 40));
		expect(narrow).toContain('welcome-me');
		expect(narrow).toContain('1/3');
		expect(narrow.length).toBeLessThan(40);
	});
});
