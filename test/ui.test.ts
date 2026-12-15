import chalk from 'chalk';
import {afterEach, describe, expect, it} from 'vitest';
import {discoverSkills} from '../src/skills.js';
import {preloadMarkdown} from '../src/markdown.js';
import {sym} from '../src/theme.js';
import {skillLine, styleAnswer} from '../src/ui.js';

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

	it('renders Markdown on a terminal but keeps the > header as written', async () => {
		process.stdout.isTTY = true;
		process.stdout.columns = 80;
		chalk.level = 3;
		await preloadMarkdown();
		const lines = strip(styleAnswer(ANSWER)).split('\n');
		expect(lines[0]).toBe('> Welcome to our agent!');
		expect(lines).toContain('Start here');
		// The bullet is • where the terminal shows Unicode, * elsewhere (Windows CI).
		expect(lines).toContain(
			`  ${sym.bullet} Run npm install, then npm test.`,
		);
		expect(
			lines.some(line => line.startsWith(`  ${sym.bullet} See the docs`)),
		).toBe(true);
		expect(lines.join('\n')).not.toMatch(/\*\*|`|##/);
	});

	it('leaves even a narrow terminal to wrap the welcome line itself', async () => {
		process.stdout.isTTY = true;
		process.stdout.columns = 18;
		chalk.level = 3;
		await preloadMarkdown();
		expect(strip(styleAnswer('> Welcome to our agent!'))).toBe(
			'> Welcome to our agent!',
		);
	});
});

describe('skill browsing', () => {
	const root = process.cwd();
	const catalog = discoverSkills(root, root);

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
