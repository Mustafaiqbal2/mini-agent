import chalk from 'chalk';
import {render} from 'ink-testing-library';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {Agent, type AgentEvent} from '../src/agent.js';
import {COMMANDS} from '../src/app/components.js';
import {Composer, type MenuItem} from '../src/app/Composer.js';
import {App} from '../src/app/App.js';
import {Editor, layout} from '../src/app/editor.js';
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
		await type(stdin, '/', 'i', 'n', 't', '\t');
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
		expect(out).toContain(`${sym.bullet} Run npm test`);
	});

	it('prints finished paragraphs while the rest streams, but never splits a code block', () => {
		expect(splitStable('one\n\ntwo')).toEqual(['one\n\n', 'two']);
		expect(splitStable('```\na\n\nb')).toEqual(['', '```\na\n\nb']);
	});
});

describe('app', () => {
	it('runs a question end to end: the skill loads, the answer and the summary print', async () => {
		const {skills} = await catalog;
		const answer = '> Welcome to our agent!\n\nStart with `npm test`.';
		const {client, requests} = await fakeClaude([
			read('.skills/welcome-me/SKILL.md'),
			reply(answer),
		]);
		const listeners = new Set<(event: AgentEvent) => void>();
		const agent = new Agent({
			client,
			root,
			skills,
			model: 'claude-sonnet-5-5',
			onEvent: event => listeners.forEach(listener => listener(event)),
		});
		const {stdin, frames} = render(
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
		for (const char of 'new here') stdin.write(char);
		await tick();
		stdin.write('\r');
		await vi.waitFor(
			() =>
				expect(strip(frames.join('\n'))).toContain('welcome-me loaded'),
			{
				timeout: 5000,
			},
		);
		const screen = strip(frames.join('\n'));
		expect(screen).toContain('Skill welcome-me');
		expect(screen).toContain('Welcome to our agent!');
		expect(requests).toHaveLength(2);
	});
});
