import chalk from 'chalk';
import stringWidth from 'string-width';
import {render} from 'ink-testing-library';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {Agent, type AgentEvent} from '../src/agent.js';
import {COMMANDS} from '../src/app/components.js';
import {Composer, type MenuItem} from '../src/app/Composer.js';
import {App} from '../src/app/App.js';
import {Editor, layout} from '../src/app/editor.js';
import {Intro} from '../src/app/Intro.js';
import {shares} from '../src/app/model.js';
import {isTerminalReport, wheel} from '../src/app/terminal.js';
import {explain} from '../src/errors.js';
import {preloadMarkdown, renderMarkdown, splitStable} from '../src/markdown.js';
import {discoverSkills, skillCatalog} from '../src/skills.js';
import {sym} from '../src/theme.js';
import {fakeClaude, read, reply} from './helpers.js';

const strip = (text = '') => text.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
const tick = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));
const level = chalk.level;
afterEach(() => {
	chalk.level = level;
});

const root = process.cwd();
const catalog = discoverSkills(root, root);

async function items(): Promise<MenuItem[]> {
	const {skills} = await catalog;
	return [
		...COMMANDS,
		...skills.map(s => ({
			name: s.name,
			description: s.description,
			skill: true,
		})),
	];
}

function composer(menu: MenuItem[], onSubmit = vi.fn()) {
	const view = render(
		<Composer
			items={menu}
			root={root}
			running={false}
			history={['an earlier question']}
			status={null}
			columns={100}
			isActive
			onSubmit={onSubmit}
			onInterrupt={() => {}}
			onExit={() => {}}
		/>,
	);
	return {...view, onSubmit};
}

async function type(stdin: {write: (s: string) => void}, ...keys: string[]) {
	for (const key of keys) {
		stdin.write(key);
		await tick();
	}
}

describe('editor', () => {
	it('moves and deletes by grapheme, so emoji stay whole', () => {
		const editor = new Editor();
		editor.insert('hi 👋🏽');
		editor.backspace();
		expect(editor.value).toBe('hi ');
		editor.insert('a\tb\r\nc');
		expect(editor.value).toBe('hi a    b\nc');
	});

	it('wraps to the box and finds the cursor', () => {
		const {rows, cursor} = layout('abcdef\ngh', 9, 4);
		expect(rows.map(r => r.text)).toEqual(['abcd', 'ef', 'gh']);
		expect(cursor).toEqual({row: 2, column: 2});
	});
});

describe('composer', () => {
	it('opens the menu on / and finds a skill by its description', async () => {
		const {stdin, lastFrame, onSubmit} = composer(await items());
		await type(stdin, '/');
		expect(strip(lastFrame())).toContain('/context');
		expect(strip(lastFrame())).toContain('/welcome-me');
		await type(stdin, 't', 'o', 'u', 'r');
		const frame = strip(lastFrame());
		expect(frame).toContain('/welcome-me');
		expect(frame).not.toContain('/context');
		await type(stdin, '\r');
		await tick(60);
		expect(onSubmit).toHaveBeenCalledWith('/welcome-me');
	});

	it('completes with Tab so the user can add to the command', async () => {
		const {stdin, lastFrame, onSubmit} = composer(await items());
		await type(stdin, '/', 'i', 'n', 't', 'e', '\t');
		expect(strip(lastFrame())).toContain('/internal-comms');
		await type(stdin, 'f', 'o', 'r', ' ', 'Q', '3', '\r');
		expect(onSubmit).toHaveBeenCalledWith('/internal-comms for Q3');
	});

	it('closes the menu with Esc and keeps the text', async () => {
		const {stdin, lastFrame} = composer(await items());
		await type(stdin, '/', 'c', 'l');
		expect(strip(lastFrame())).toContain('esc close');
		await type(stdin, '\x1b');
		await tick(80);
		expect(strip(lastFrame())).not.toContain('esc close');
		expect(strip(lastFrame())).toContain('/cl');
	});

	it('starts a new line after a backslash and recalls history with Up', async () => {
		const {stdin, lastFrame, onSubmit} = composer(await items());
		await type(stdin, 'a', '\\', '\r', 'b', '\r');
		expect(onSubmit).toHaveBeenCalledWith('a\nb');
		await type(stdin, '\x1b[A');
		expect(strip(lastFrame())).toContain('an earlier question');
	});

	it('collapses a long paste and sends it whole', async () => {
		const {stdin, lastFrame, onSubmit} = composer(await items());
		const pasted = ['one', 'two', 'three', 'four', 'five'].join('\n');
		await type(stdin, `\x1b[200~${pasted}\x1b[201~`);
		expect(strip(lastFrame())).toContain('Pasted text #1 +5 lines');
		await type(stdin, '\r');
		expect(onSubmit).toHaveBeenCalledWith(pasted);
	});
});

describe('markdown', () => {
	it('keeps the welcome line exactly as written', async () => {
		chalk.level = 3;
		await preloadMarkdown();
		const out = strip(
			renderMarkdown(
				'> Welcome to our agent!\n\n- Run **`npm test`**',
				80,
			),
		);
		expect(out.split('\n')[0]).toBe('> Welcome to our agent!');
		expect(out).toMatch(
			new RegExp(`${sym.bullet.replace('*', '\\*')} Run +npm test`),
		);
	});

	it('frames code blocks, also inside numbered list items, and keeps the numbers', async () => {
		chalk.level = 3;
		await preloadMarkdown();
		const out = strip(
			renderMarkdown(
				'2. Run:\n   ```sh\n   npm ci\n   ```\n   It builds too.\n3. Done.\n\n```js\nconst a = 1;\n```',
				60,
			),
		).split('\n');
		const box = sym.box;
		expect(out[0]).toBe('  2. Run:');
		expect(out[1]).toMatch(
			new RegExp(
				`^ {5}\\${box.tl}${box.h}+ sh ${box.h}+\\${box.tr}$`.replace(
					/\\\+/g,
					'\\+',
				),
			),
		);
		expect(out[2]).toBe(`     ${box.v} npm ci ${box.v}`);
		expect(out).toContain('     It builds too.');
		expect(out).toContain('  3. Done.');
		expect(out.some(line => line.includes(' js '))).toBe(true);
		expect(out).toContain(`${box.v} const a = 1; ${box.v}`);
	});

	it('fits tables to the terminal, marks task items and draws code inside quotes', async () => {
		chalk.level = 3;
		await preloadMarkdown();
		const out = strip(
			renderMarkdown(
				[
					'| Command | What it does |',
					'|---|---|',
					'| `npm test` | Runs every test, with a description long enough to need wrapping |',
					'',
					'- [x] done',
					'- [ ] open',
					'',
					'> Run:',
					'> ```sh',
					'> npm ci',
					'> ```',
				].join('\n'),
				40,
			),
		).split('\n');
		expect(
			Math.max(...out.map(line => stringWidth(line))),
		).toBeLessThanOrEqual(40);
		expect(
			out.filter(line => line.startsWith(sym.box.v)).length,
		).toBeGreaterThan(2);
		expect(out).toContain('  [x] done');
		expect(out).toContain('  [ ] open');
		expect(out).toContain(`> ${sym.box.v} npm ci ${sym.box.v}`);
	});

	it('prints finished paragraphs while the rest streams, but never splits a code block', () => {
		expect(splitStable('one\n\ntwo')).toEqual(['one\n\n', 'two']);
		expect(splitStable('```\na\n\nb')).toEqual(['', '```\na\n\nb']);
	});
});

async function app(turns: Parameters<typeof fakeClaude>[0] = []) {
	const {skills} = await catalog;
	const {client, requests} = await fakeClaude(turns);
	const listeners = new Set<(event: AgentEvent) => void>();
	const agent = new Agent({
		client,
		root,
		skills,
		model: 'claude-sonnet-5-5',
		onEvent: event => listeners.forEach(listener => listener(event)),
	});
	const view = render(
		<App
			agent={agent}
			subscribe={listener => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			}}
			skills={skills}
			root={root}
			model="claude-sonnet-5-5"
			catalog={skillCatalog(skills, root)}
			explain={explain}
			welcome={{
				version: '3.0.0',
				model: 'Sonnet 5.5',
				skills,
				dir: root,
				diagnostics: [],
			}}
		/>,
	);
	const send = async (text: string) => {
		for (const char of text) view.stdin.write(char);
		await tick();
		view.stdin.write('\r');
		await tick(80);
	};
	return {...view, requests, send};
}

describe('app', () => {
	it('runs a question end to end: the skill loads, the answer and the summary print', async () => {
		const {frames, requests, send} = await app([
			read('.skills/welcome-me/SKILL.md'),
			reply('> Welcome to our agent!\n\nStart with `npm test`.'),
		]);
		await send('new here');
		await vi.waitFor(
			() =>
				expect(strip(frames.join('\n'))).toContain('welcome-me loaded'),
			{timeout: 5000},
		);
		const screen = strip(frames.join('\n'));
		expect(screen).toMatch(/SKILL +welcome-me/);
		expect(screen).toMatch(/You +\d\d:\d\d/);
		expect(screen).toContain('Claude');
		expect(screen).toContain('Welcome to our agent!');
		expect(requests).toHaveLength(2);
	});

	it('opens /context and /help as panels that Esc closes, and keeps them out of the transcript', async () => {
		const {stdin, lastFrame, send, requests} = await app();
		await send('/context');
		await vi.waitFor(() => expect(strip(lastFrame())).toContain('CONTEXT'));
		expect(strip(lastFrame())).toContain('esc to close');
		expect(strip(lastFrame())).toMatch(/Catalog +\d skills/);
		stdin.write('\x1b');
		await vi.waitFor(() =>
			expect(strip(lastFrame())).not.toContain('CONTEXT'),
		);
		expect(strip(lastFrame())).toContain('Ask about this project');
		await send('/help');
		await vi.waitFor(() => expect(strip(lastFrame())).toContain('HELP'));
		stdin.write('\x1b');
		await vi.waitFor(() =>
			expect(strip(lastFrame())).not.toContain('HELP'),
		);
		expect(requests).toHaveLength(0);
	});

	it('says a later turn loaded nothing, even with a skill still in context', async () => {
		const {frames, send} = await app([
			read('.skills/welcome-me/SKILL.md'),
			reply('> Welcome to our agent!\n\nStart with `npm test`.'),
			reply("I can't check the weather from here."),
		]);
		await send('new here');
		await vi.waitFor(
			() =>
				expect(strip(frames.join('\n'))).toContain('welcome-me loaded'),
			{timeout: 5000},
		);
		await send("what's the weather?");
		await vi.waitFor(
			() => expect(strip(frames.join('\n'))).toContain('no skill loaded'),
			{timeout: 5000},
		);
		expect(strip(frames.at(-1)!)).toContain('welcome-me still in context');
	});

	it('shows an unknown command in the footer until the next key', async () => {
		const {stdin, lastFrame, send} = await app();
		await send('/nope');
		expect(strip(lastFrame())).toContain('Unknown command /nope');
		stdin.write('a');
		await tick(80);
		expect(strip(lastFrame())).not.toContain('Unknown command');
	});
});

describe('intro', () => {
	const props = {
		columns: 100,
		rows: 40,
		skills: ['welcome-me', 'internal-comms'],
	};

	it('types out what mini-agent is, and any key skips to the end', async () => {
		const onDone = vi.fn();
		const {stdin, lastFrame} = render(<Intro {...props} onDone={onDone} />);
		await tick(120);
		expect(strip(lastFrame())).toContain('esc to skip');
		stdin.write('x');
		await vi.waitFor(() => expect(strip(lastFrame())).toContain('Enter'));
		const screen = strip(lastFrame());
		expect(screen).toContain('Agent Skills spec');
		expect(screen).toMatch(/Catalog +every skill's name and description/);
		expect(onDone).not.toHaveBeenCalled();
		stdin.write('\r');
		expect(onDone).toHaveBeenCalledOnce();
	});

	it('closes on Esc at any point', async () => {
		const onDone = vi.fn();
		const {stdin} = render(<Intro {...props} onDone={onDone} />);
		await tick(60);
		stdin.write('\x1b');
		await vi.waitFor(() => expect(onDone).toHaveBeenCalledOnce());
	});
});

describe('terminal reports', () => {
	it('tells mouse reports and query replies apart from typing', () => {
		expect(isTerminalReport('[?0u')).toBe(true);
		expect(isTerminalReport('[<64;20;10M')).toBe(true);
		expect(isTerminalReport('[?')).toBe(false);
		expect(isTerminalReport('u')).toBe(false);
		expect(wheel('[<64;20;10M')).toBe(-1);
		expect(wheel('[<65;3;4M')).toBe(1);
		expect(wheel('[<80;3;4M')).toBe(-1);
		expect(wheel('[<0;3;4M')).toBe(0);
		expect(wheel('hello')).toBe(0);
	});
});

describe('context bar', () => {
	it('fills the bar exactly, never with a negative share', () => {
		for (const values of [
			[279, 312, 0, 0],
			[279, 312, 1450, 0],
			[279, 312, 1450, 9],
			[1, 1, 1, 100000],
			[5, 0, 0, 0],
			[0, 0, 0, 0],
		]) {
			const cells = shares(values, 72);
			expect(cells.every(n => n >= 0)).toBe(true);
			if (values.some(Boolean))
				expect(cells.reduce((a, b) => a + b)).toBe(72);
			values.forEach((value, i) => {
				if (value) expect(cells[i]).toBeGreaterThan(0);
				else expect(cells[i]).toBe(0);
			});
		}
	});
});
