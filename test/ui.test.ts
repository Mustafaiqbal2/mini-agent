import chalk from 'chalk';
import {afterEach, describe, expect, it} from 'vitest';
import {styleAnswer} from '../src/ui.js';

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
const level = chalk.level;
afterEach(() => {
	process.stdout.isTTY = tty;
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
});
