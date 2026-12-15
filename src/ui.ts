// How mini-agent looks in the terminal. Progress goes to stderr and the answer
// goes to stdout, so `mini-agent -p "…" > answer.md` saves only the answer.

import {stat} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import chalk from 'chalk';
import spinners from 'cli-spinners';
import figures from 'figures';
import {createLogUpdate} from 'log-update';
import stringWidth from 'string-width';
import wrapAnsi from 'wrap-ansi';
import type {AgentEvent, RunResult, Usage} from './agent.js';
import {preloadMarkdown, renderMarkdown} from './markdown.js';
import {
	shortPath,
	skillResources,
	type Skill,
	type SkillSet,
} from './skills.js';
import {accent, code, err, hex, mint, sym, unicode, yellow} from './theme.js';

const ACCENT = hex.accent;
const YELLOW = hex.yellow;
const CODE = hex.code;
const spinner = unicode ? spinners.dots : spinners.line;
const tick = sym.tick;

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
		const stop = width() >= 60 ? err.dim('  ·  Ctrl+C to stop') : '';
		const status = `  ${accent(frame)} ${accent.italic(this.state)}  ${err.dim(this.elapsed())}${stop}`;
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
		await preloadMarkdown();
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
	return `  ${code(figures.pointerSmall)} ${code(kind.padEnd(5))} ${label}${note}`;
}

/** On a terminal the answer is Markdown, drawn the same way as in the app; piped, it stays exactly as Claude wrote it. */
export function styleAnswer(text: string): string {
	if (!chalk.level || !process.stdout.isTTY) return text;
	return renderMarkdown(
		text,
		Math.max(20, (process.stdout.columns || 80) - 1),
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

export function modelName(model: string): string {
	return model.replace(
		/^(?:anthropic\/)?claude-(sonnet|opus|haiku)-(\d+)[.-](\d+)$/,
		(_, family: string, major: string, minor: string) =>
			`Claude ${family[0]!.toUpperCase()}${family.slice(1)} ${major}.${minor}`,
	);
}

/** The welcome panel. One-shot runs and narrow or plain terminals get two quiet lines. */
export function banner(info: {
	version: string;
	model: string;
	skills: number;
	root: string;
	interactive: boolean;
}): void {
	const model = modelName(info.model);
	const name = `${accent.bold('mini-agent')} ${err.dim('v' + info.version)}`;
	const count = `${info.skills} ${info.skills === 1 ? 'skill' : 'skills'}`;
	const columns = width();
	const panel =
		info.interactive && process.stderr.isTTY && unicode && columns >= 50;
	if (!panel) {
		const dir = fitPath(tildify(info.root), columns - 28);
		process.stderr.write(
			`\n  ${name}  ${model}\n  ${err.dim(dir)}  ${err.dim('·')}  ${count}\n\n`,
		);
		return;
	}
	const inner = Math.min(columns - 5, 78);
	const dir = fitPath(tildify(info.root), inner - 11);
	const rows = [
		`${accent('▄▀▀▄')}${yellow('▀▀▄')}  ${name}`,
		`${accent('█  █')}${yellow('  █')}  ${model} ${err.dim('·')} ${mint(count)}`,
		`         ${err.dim(dir)}`,
	];
	const used = Math.max(...rows.map(row => stringWidth(row)));
	const size = Math.min(inner, used + 2);
	const {box} = sym;
	const border = accent;
	const lines = [
		border(box.tl + box.h.repeat(size + 2) + box.tr),
		...rows.map(
			row =>
				`${border(box.v)} ${row}${' '.repeat(Math.max(0, size - stringWidth(row)))} ${border(box.v)}`,
		),
		border(box.bl + box.h.repeat(size + 2) + box.br),
		'',
		`  ${err.dim('Type')} ${accent.bold('/')} ${err.dim('for commands and skills, or just ask about this project.')}`,
	];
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
	return `${accent.bold(sym.pointer)} `;
}

/** /help: the commands, the skills and the keys, in one screen. */
export function printHelp(
	commands: {name: string; description: string}[],
	skills: Skill[],
): void {
	const name = chalk.hex(ACCENT).bold;
	const columns = process.stdout.columns || 100;
	const all = [...commands, ...skills];
	const pad = Math.min(24, Math.max(...all.map(c => c.name.length)) + 3);
	const row = (label: string, text: string) =>
		`    ${name(label.padEnd(pad))}${oneLine(text, columns - pad - 6)}`;
	const keys: [string, string][] = [
		['/', 'open the menu; type to filter it'],
		['↑ ↓', 'choose in the menu, or go through history'],
		['Tab', 'complete a command so you can add to it'],
		['\\ then Enter', 'start a new line (or Ctrl+J)'],
		['Ctrl+C', 'stop Claude, clear the line, or exit'],
		['Ctrl+L', 'clear the screen'],
	];
	const lines = [
		`  ${chalk.bold('Commands')}`,
		...commands.map(c => row(`/${c.name}`, c.description)),
		'',
		`  ${chalk.bold('Skills')}`,
		...(skills.length
			? skills.map(s => row(`/${s.name}`, s.description))
			: [chalk.dim('    No skills found.')]),
		'',
		`  ${chalk.bold('Keys')}`,
		...keys.map(
			([key, text]) =>
				`    ${chalk.hex(CODE)(key.padEnd(pad))}${chalk.dim(text)}`,
		),
	];
	process.stdout.write(`\n${lines.join('\n')}\n\n`);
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
