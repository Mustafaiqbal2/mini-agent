// How mini-agent looks in the terminal. Progress goes to stderr and the answer
// goes to stdout, so `mini-agent -p "…" > answer.md` saves only the answer.

import {stat} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {Readable, Writable} from 'node:stream';
import {AutocompletePrompt} from '@clack/core';
import chalk, {chalkStderr as err} from 'chalk';
import spinners from 'cli-spinners';
import figures, {mainSymbols} from 'figures';
import {createLogUpdate} from 'log-update';
import wrapAnsi from 'wrap-ansi';
import type {AgentEvent, RunResult, Usage} from './agent.js';
import {
	shortPath,
	skillResources,
	type Skill,
	type SkillSet,
} from './skills.js';

if (process.env.NO_COLOR || process.env.TERM === 'dumb') {
	chalk.level = err.level = 0;
}

// Shades of Purple, Ahmad Awais's theme: purple for the interface, green for
// what is loaded, yellow for the line a skill requires, cyan for code.
const ACCENT = '#B362FF';
const YELLOW = '#FAD000';
const CODE = '#9EFFFF';
const accent = err.hex(ACCENT);
const mint = err.hex('#A5FF90');
const yellow = err.hex(YELLOW);
const unicode = figures.tick === mainSymbols.tick;
const spinner = unicode ? spinners.dots : spinners.line;
const tick = unicode ? '✓' : figures.tick;

/** The dots track instructions actually delivered to Claude, including earlier turns. */
export function skillLine(
	skills: Skill[],
	loaded: Set<string>,
	columns: number,
): string {
	const labels = skills.map(({name}) =>
		loaded.has(name)
			? mint.bold(`${unicode ? '●' : '+'} ${name}`)
			: err.dim(`${unicode ? '○' : '-'} ${name}`),
	);
	const size = skills.reduce((n, s) => n + s.name.length + 4, 9);
	if (size < columns) return `  ${accent('Skills')}   ${labels.join('  ')}`;
	const current = [...loaded].join(', ') || 'none loaded';
	return `  ${accent('Skills')}   ${mint(oneLine(current, columns - 24))}  ${err.dim(`${loaded.size}/${skills.length}`)}`;
}

export class RunView {
	private readonly live;
	private readonly started = performance.now();
	private readonly loaded: Set<string>;
	private readonly steps: string[] = [];
	private readonly timer?: NodeJS.Timeout;
	private state: 'thinking' | 'writing' = 'thinking';
	private preview = '';
	private frame = 0;

	constructor(
		private readonly quiet: boolean,
		private readonly skills: Skill[],
		active: string[],
	) {
		this.loaded = new Set(active);
		if (!quiet && process.stderr.isTTY && process.env.TERM !== 'dumb') {
			this.live = createLogUpdate(process.stderr);
			this.timer = setInterval(() => this.render(), spinner.interval);
		}
	}

	handle(event: AgentEvent): void {
		if (this.quiet) return;
		switch (event.type) {
			case 'request':
				this.state = 'thinking';
				this.preview = '';
				break;
			case 'thinking':
			case 'text': {
				const state = event.type === 'text' ? 'writing' : 'thinking';
				if (state !== this.state || !event.delta) this.preview = '';
				this.state = state;
				this.preview += event.delta;
				return; // Paint at the spinner's frame rate, not once per token.
			}
			case 'narration':
				if (!this.live)
					process.stderr.write(
						`  ${figures.ellipsis} ${oneLine(headline(event.text), width() - 6)}\n`,
					);
				return;
			case 'tool': {
				if (event.kind === 'skill' && !event.error)
					this.loaded.add(event.target);
				const step = stepLine(event);
				this.steps.push(step);
				if (!this.live) process.stderr.write(step + '\n');
				this.preview = '';
			}
		}
		this.render();
	}

	private trace(): string[] {
		return this.skills.length
			? [skillLine(this.skills, this.loaded, width()), ...this.steps]
			: this.steps;
	}

	private render(): void {
		if (!this.live) return;
		const frame = spinner.frames[this.frame++ % spinner.frames.length];
		const status = `  ${accent(frame)} ${this.state}  ${err.dim(this.elapsed())}`;
		const preview =
			this.state === 'thinking'
				? err.dim.italic(oneLine(headline(this.preview), width() - 7))
				: wrapAnsi(this.preview.trim(), Math.max(20, width() - 7))
						.split('\n')
						.slice(-4)
						.map(line => err.dim(line))
						.join('\n    ');
		this.live(
			[
				...this.trace(),
				status,
				...(preview ? [`    ${preview}`] : []),
			].join('\n'),
		);
	}

	private stop(): void {
		clearInterval(this.timer);
		if (this.live) {
			this.live.persist(this.trace().join('\n'));
			this.live.done();
		}
	}

	async done(result: RunResult): Promise<void> {
		this.stop();
		if (this.live || this.steps.length) await write(process.stderr, '\n');
		await write(process.stdout, `${styleAnswer(result.answer)}\n`);
		if (this.quiet) return;

		const parts = [contextSummary(this.skills, this.loaded)];
		if (width() >= 66) {
			const n = result.toolCalls;
			if (n) parts.push(`${n} tool ${n === 1 ? 'call' : 'calls'}`);
			parts.push(`${tokens(result.usage)} tokens`);
		}
		parts.push(this.elapsed());
		await write(
			process.stderr,
			`\n  ${mint(tick)} ${parts.join(err.dim('  ·  '))}\n`,
		);
	}

	async fail(message: string): Promise<void> {
		this.stop();
		await write(
			process.stderr,
			`\n  ${err.red(figures.cross)} ${message}\n`,
		);
	}

	private elapsed(): string {
		return `${((performance.now() - this.started) / 1000).toFixed(1)}s`;
	}
}

/** The footer's first part: which skills Claude loaded, and how many stayed on disk. */
export function contextSummary(skills: Skill[], loaded: Set<string>): string {
	if (!skills.length) return 'no skills installed';
	const waiting = skills.length - loaded.size;
	const head = loaded.size
		? mint(`${[...loaded].join(', ')} loaded`)
		: 'no skill loaded';
	if (!waiting) return head;
	const rest = `${waiting} ${waiting === 1 ? 'skill' : 'skills'} stayed on disk`;
	return `${head}${err.dim('  ·  ')}${err.dim(rest)}`;
}

/** Rough size for display, at about four characters per token. */
function approxTokens(chars: number): string {
	const n = Math.max(1, Math.round(chars / 4));
	return n >= 1000 ? `~${(n / 1000).toFixed(1)}k tokens` : `~${n} tokens`;
}

/**
 * /context: the spec's three tiers as they stand in this conversation. The
 * catalog is always there; instructions and resources only once they are used.
 */
export async function printContext(info: {
	system: string;
	catalog: string;
	skills: Skill[];
	active: string[];
	resources: string[];
}): Promise<void> {
	const purple = chalk.hex(ACCENT);
	const green = chalk.hex('#A5FF90');
	const on = unicode ? '●' : '+';
	const off = unicode ? '○' : '-';
	const label = (text: string, first: boolean) =>
		first ? purple(text.padEnd(14)) : ' '.repeat(14);
	const col = Math.max(30, ...info.skills.map(s => s.name.length + 18));
	const row = (
		head: string,
		text: string,
		size: string,
		paint = (t: string) => t,
	) => `  ${head}${paint(text.padEnd(col))}${chalk.dim(size)}`;
	const n = info.skills.length;
	const lines = [
		`  ${chalk.bold('What Claude has in context')}`,
		'',
		row(
			label('System prompt', true),
			'rules and tools',
			approxTokens(info.system.length - info.catalog.length),
		),
		row(
			label('Catalog', true),
			n
				? `${n} ${n === 1 ? 'skill' : 'skills'}: name + description`
				: 'no skills installed',
			n ? approxTokens(info.catalog.length) : '',
		),
	];
	for (const [i, skill] of info.skills.entries()) {
		const head = label('Instructions', i === 0);
		if (info.active.includes(skill.name)) {
			const size = await stat(skill.location).then(
				s => s.size,
				() => 0,
			);
			lines.push(
				row(head, `${on} ${skill.name}`, approxTokens(size), green),
			);
		} else {
			lines.push(row(head, `${off} ${skill.name}`, 'on disk', chalk.dim));
		}
	}
	let first = true;
	for (const skill of info.skills) {
		const files = await skillResources(skill).catch(() => [] as string[]);
		if (!files.length) continue;
		const opened = files.filter(file =>
			info.resources.includes(`${skill.name}/${file}`),
		);
		const text = `${opened.length ? on : off} ${skill.name}: ${opened.length} of ${files.length} files`;
		lines.push(
			row(
				label('Resources', first),
				text,
				opened.length ? opened.join(', ') : 'on disk',
				opened.length ? green : chalk.dim,
			),
		);
		first = false;
	}
	lines.push(
		'',
		chalk.dim(
			'  Skills load when used, and their files only when the instructions ask.',
		),
	);
	await write(process.stdout, `\n${lines.join('\n')}\n\n`);
}

function stepLine(event: Extract<AgentEvent, {type: 'tool'}>): string {
	const {kind, target, detail, error} = event;
	if (error)
		return `  ${err.red(figures.cross)} ${target}  ${oneLine(error, width() - target.length - 7)}`;
	const budget = kind === 'resource' ? 19 : 13;
	const note =
		detail &&
		(!process.stderr.isTTY ||
			target.length + detail.length + budget < width())
			? err.dim(`  ${detail}`)
			: '';
	if (kind === 'skill')
		return `  ${mint(figures.bullet)} ${mint.bold(`skill ${target}`)}${note}`;
	if (kind === 'resource')
		return `    ${accent('└─ resource')}  ${fitPath(target, width() - 18)}${note}`;
	const label = process.stderr.isTTY ? oneLine(target, width() - 12) : target;
	return `  ${err.dim(figures.pointerSmall)} ${err.dim(kind.padEnd(5))} ${label}${note}`;
}

/**
 * The answer as it should look in a terminal: Markdown rendered (bold, code,
 * headings, lists, links) and wrapped at word boundaries. Quote lines print
 * exactly as written, so `> Welcome to our agent!` keeps its `>`. When stdout is
 * not a terminal (a pipe or a file), the answer is the raw Markdown, byte for byte.
 */
export function styleAnswer(text: string): string {
	if (!chalk.level || !process.stdout.isTTY) return text;
	const columns = Math.max(1, (process.stdout.columns || 80) - 1);
	let inFence = false;
	const lines: string[] = [];
	for (const line of text.split('\n')) {
		if (/^\s*```/.test(line)) {
			inFence = !inFence;
			continue;
		}
		if (inFence) {
			lines.push(chalk.hex(CODE)(`  ${line}`));
			continue;
		}
		if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
			lines.push(chalk.dim('─'.repeat(Math.min(columns, 60))));
			continue;
		}
		// Leave the exact wording and line breaks of quotes to the skill.
		if (/^\s*>/.test(line)) {
			lines.push(chalk.hex(YELLOW).bold(line));
			continue;
		}
		const hang = /^\s*(?:[-*]|\d+\.)\s/.exec(line)?.[0].length ?? 0;
		lines.push(
			wrapAnsi(renderLine(line), Math.max(1, columns - hang), {
				trim: !line.startsWith(' '),
			})
				.split('\n')
				.join(`\n${' '.repeat(hang)}`),
		);
	}
	return lines.join('\n');
}

function renderLine(line: string): string {
	const quote = chalk.hex(ACCENT);
	const heading = /^#{1,6}\s+(.*)$/.exec(line);
	if (heading) return chalk.bold(inline(heading[1]!));
	// The bullet is styled after the text, so its colour codes are never read as Markdown.
	const item = /^(\s*)([-*]|\d+\.)(\s)/.exec(line);
	if (!item) return inline(line);
	const [prefix = '', indent = '', bullet = '', space = ''] = item;
	const mark = quote(bullet.length === 1 ? '•' : bullet);
	return `${indent}${mark}${space}${inline(line.slice(prefix.length))}`;
}

/** `code`, **bold** and [links](url), left to right, so nothing inside code is touched. */
function inline(text: string): string {
	return text.replace(
		/`([^`]+)`|\*\*(.+?)\*\*|\[([^\]]+)\]\(([^)\s]+)\)/g,
		(_, code?: string, bold?: string, label?: string, url?: string) => {
			if (code !== undefined) return chalk.hex(CODE)(code);
			if (bold !== undefined) return chalk.bold(inline(bold));
			return `${chalk.underline(label)} ${chalk.dim(`(${url})`)}`;
		},
	);
}

/** A thinking summary usually opens with a bold title ("**Searching the code**"): that is the line to show. */
function headline(text: string): string {
	return /^\s*\*\*(.+?)\*\*/.exec(text)?.[1] ?? plain(text);
}

/** Thinking summaries are Markdown too; the live preview shows them as plain text. */
function plain(text: string): string {
	return text.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1');
}

export function banner(info: {
	version: string;
	model: string;
	skills: number;
	root: string;
	interactive: boolean;
}): void {
	const model = info.model.replace(
		/^(?:anthropic\/)?claude-sonnet-(\d+)[.-](\d+)$/,
		'Claude Sonnet $1.$2',
	);
	const name = `${accent.bold('mini-agent')}  ${err.dim('v' + info.version)}`;
	const count = `${info.skills} ${info.skills === 1 ? 'skill' : 'skills'}`;
	const dir = fitPath(tildify(info.root), width() - 28);
	const logo = process.stderr.isTTY && unicode && width() >= 54;
	const lines = logo
		? [
				`  ${accent('▄▀▀▄')}${yellow('▀▀▄')}  ${name}  ${err.dim('·')}  ${model}`,
				`  ${accent('█  █')}${yellow('  █')}  ${err.dim(dir)}  ${err.dim('·')}  ${count}`,
			]
		: [`  ${name}  ${model}`, `  ${err.dim(dir)}  ·  ${count}`];
	if (info.interactive) {
		lines.push(
			'',
			'  Ask about this project or pick a skill.',
			width() < 76
				? accent('  /skills   /context   /clear   /exit')
				: `  ${accent('/skills')} browse   ${accent('/context')} what Claude sees   ${accent('/clear')} reset   ${accent('/exit')} quit`,
		);
	}
	process.stderr.write(`\n${lines.join('\n')}\n\n`);
}

/** Skill problems found at startup, shown before the first question. */
export function diagnostics({diagnostics}: SkillSet, root: string): void {
	for (const d of diagnostics) {
		const mark =
			d.level === 'error'
				? err.red(figures.cross)
				: err.yellow(figures.warning);
		const note =
			d.level === 'error' ? `${d.message}, so it was skipped` : d.message;
		process.stderr.write(
			`${mark} ${err.dim(shortPath(d.location, root))} ${note}\n`,
		);
	}
	if (diagnostics.length) process.stderr.write('\n');
}

function skillPreview(skill: Skill, root: string, columns: number) {
	const text = wrapAnsi(
		skill.description.replace(/\s+/g, ' '),
		Math.max(20, columns - 6),
	);
	return {
		description: '    ' + text.replaceAll('\n', '\n    '),
		location: '    ' + tildify(shortPath(skill.location, root)),
	};
}

/** Static catalog for --skills, one-shot commands and pipes. */
export function printSkills(
	found: SkillSet,
	root: string,
	active: string[] = [],
): void {
	const {skills} = found;
	const name = chalk.hex(ACCENT).bold;
	const lines = [];
	if (!skills.length)
		lines.push(
			'  No skills found in .skills/, .agents/skills/ or ~/.agents/skills/.',
		);
	for (const skill of skills) {
		const loaded = active.includes(skill.name)
			? chalk.green('  loaded')
			: '';
		const {description, location} = skillPreview(
			skill,
			root,
			process.stdout.columns || 100,
		);
		lines.push(
			`  ${name('/' + skill.name)}  ${chalk.dim(skill.scope)}${loaded}`,
			description,
			chalk.dim(location),
			'',
		);
	}
	process.stdout.write(`\n${lines.join('\n')}\n`);
}

export function prompt(): string {
	return `${accent(figures.pointer)} `;
}

/** Browse only the catalog. Picking a name drafts a command for the user to edit. */
export async function pickSkill(
	skills: Skill[],
	root: string,
	active: string[],
	input: Readable = process.stdin,
	output: Writable = process.stderr,
): Promise<string> {
	const picker = new AutocompletePrompt({
		input,
		output,
		options: skills.map(skill => ({value: skill.name, skill})),
		filter: (search, {skill}) =>
			`${skill.name} ${skill.description}`
				.toLowerCase()
				.includes(search.toLowerCase()),
		render() {
			if (this.state === 'submit' || this.state === 'cancel') return '';
			const options = this.filteredOptions;
			const index = options.findIndex(o => o.value === this.focusedValue);
			const start = Math.max(0, index - 4);
			const selected = options[index]?.skill;
			const lines = [
				`  ${accent.bold('Skills')}  ${this.userInputWithCursor}  ${err.dim(`${options.length}/${skills.length}`)}`,
				'',
			];
			for (const {skill} of options.slice(start, start + 6)) {
				const focus = selected === skill;
				const label = focus
					? accent.bold(`${figures.pointer} /${skill.name}`)
					: `  /${skill.name}`;
				const loaded = active.includes(skill.name)
					? err.green('  loaded')
					: '';
				lines.push(`  ${label}  ${err.dim(skill.scope)}${loaded}`);
			}
			if (selected) {
				const {description, location} = skillPreview(
					selected,
					root,
					width(),
				);
				lines.push('', description, err.dim(location));
			} else lines.push('    No matching skills');
			lines.push(
				'',
				err.dim(
					width() < 54
						? '  ↑↓ move   Enter insert   Esc back'
						: '  Type to filter   ↑↓ move   Enter insert   Esc back',
				),
			);
			return lines.join('\n');
		},
	});
	const name = await picker.prompt();
	return typeof name === 'string' ? `/${name} ` : '';
}

export function note(text: string): void {
	process.stderr.write(`${err.dim(text)}\n\n`);
}

export function error(text: string): void {
	process.stderr.write(`${err.red(figures.cross)} ${text}\n\n`);
}

/** Waits until the stream has taken the text, so stdout and stderr lines can't swap places. */
function write(stream: NodeJS.WriteStream, text: string): Promise<void> {
	return new Promise(resolve => stream.write(text, () => resolve()));
}

function width(): number {
	return process.stderr.columns || 80;
}

function oneLine(text: string, max: number): string {
	return truncate(text.replace(/\s+/g, ' ').trim(), max);
}

function truncate(text: string, max: number): string {
	const limit = Math.max(max, 10);
	return text.length > limit
		? `${text.slice(0, limit - 1)}${figures.ellipsis}`
		: text;
}

function tokens({input, output}: Usage): string {
	const total = input + output;
	return total >= 1000 ? `${(total / 1000).toFixed(1)}k` : String(total);
}

/** Keeps the end of a long path ("…/take-homes/mini-agent"), which is the part that says where you are. */
function fitPath(dir: string, max: number): string {
	if (dir.length <= max) return dir;
	const parts = dir.split(/[\\/]/);
	let tail = parts.pop()!;
	while (parts.length && tail.length + parts.at(-1)!.length + 3 <= max) {
		tail = `${parts.pop()}${path.sep}${tail}`;
	}
	return `${figures.ellipsis}${path.sep}${tail}`;
}

function tildify(dir: string): string {
	const home = os.homedir();
	return dir.startsWith(home) ? `~${dir.slice(home.length)}` : dir;
}
