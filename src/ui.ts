// How mini-agent looks in the terminal. Progress goes to stderr and the answer
// goes to stdout, so `mini-agent -p "…" > answer.md` saves only the answer.

import os from 'node:os';
import path from 'node:path';
import chalk, {chalkStderr as err} from 'chalk';
import spinners from 'cli-spinners';
import figures, {mainSymbols} from 'figures';
import {createLogUpdate} from 'log-update';
import wrapAnsi from 'wrap-ansi';
import type {AgentEvent, RunResult, Usage} from './agent.js';
import {shortPath, type SkillSet} from './skills.js';

const ACCENT = '#A699EA';
const accent = err.hex(ACCENT);
const unicode = figures.tick === mainSymbols.tick;
const spinner = unicode ? spinners.dots : spinners.line;
const PREVIEW_LINES = 6;
// Some terminals draw ✔ (U+2714) as a colour emoji; ✓ stays text.
const TICK = unicode ? '✓' : figures.tick;

/** One run, from the question to the answer: the steps, a live spinner, then the answer. */
export class RunView {
	private readonly live;
	private readonly started = performance.now();
	private readonly skills: string[] = [];
	private readonly timer?: NodeJS.Timeout;
	private state: 'thinking' | 'writing' = 'thinking';
	private preview = '';
	private frame = 0;
	private printed = false;

	constructor(private readonly quiet: boolean) {
		this.live =
			process.stderr.isTTY && !quiet
				? createLogUpdate(process.stderr)
				: undefined;
		if (this.live) {
			this.timer = setInterval(() => {
				this.frame++;
				this.render();
			}, spinner.interval);
		}
	}

	handle(event: AgentEvent): void {
		switch (event.type) {
			case 'request':
			case 'retry':
				this.state = 'thinking';
				this.preview = '';
				break;
			case 'thinking':
				this.state = 'thinking';
				break;
			case 'text':
				this.state = 'writing';
				this.preview += event.delta;
				break;
			case 'narration':
				this.preview = '';
				this.print(
					err.dim(
						`  ${figures.ellipsis} ${oneLine(event.text, width() - 6)}`,
					),
				);
				break;
			case 'tool':
				if (event.kind === 'skill' && !event.error)
					this.skills.push(event.target);
				this.print(stepLine(event));
				break;
		}
		this.render();
	}

	/** Prints the answer to stdout, then a one-line summary of the run. */
	async done(result: RunResult): Promise<void> {
		this.stop();
		if (this.printed) await write(process.stderr, '\n');
		await write(process.stdout, `${styleAnswer(result.answer)}\n`);
		if (this.quiet) return;

		const skills = this.skills.length
			? `${err.dim(this.skills.length > 1 ? 'skills' : 'skill')} ${accent(this.skills.join(', '))}`
			: err.dim('no skill');
		const parts = [
			err.dim(this.elapsed()),
			skills,
			err.dim(
				`${result.toolCalls} tool ${result.toolCalls === 1 ? 'call' : 'calls'}`,
			),
			err.dim(`${tokens(result.usage)} tokens`),
		];
		await write(
			process.stderr,
			`\n${err.green(TICK)} ${parts.join(err.dim(' · '))}\n`,
		);
	}

	async fail(message: string): Promise<void> {
		this.stop();
		await write(
			process.stderr,
			`${this.printed ? '\n' : ''}${err.red(figures.cross)} ${message}\n`,
		);
	}

	private print(line: string): void {
		if (this.quiet) return;
		this.printed = true;
		if (this.live) this.live.persist(line);
		else process.stderr.write(`${line}\n`);
	}

	private render(): void {
		if (!this.live) return;
		const status = `${accent(spinner.frames[this.frame % spinner.frames.length])} ${this.state} ${err.dim(this.elapsed())}`;
		const tail = this.preview
			.trimEnd()
			.split('\n')
			.slice(-PREVIEW_LINES)
			.filter((line, i, lines) => line || lines.length > 1)
			.map(line =>
				err.dim(
					`  ${figures.lineVertical} ${truncate(line, width() - 6)}`,
				),
			);
		this.live([...tail, status].join('\n'));
	}

	private stop(): void {
		clearInterval(this.timer);
		this.live?.clear();
		this.live?.done();
	}

	private elapsed(): string {
		return `${((performance.now() - this.started) / 1000).toFixed(1)}s`;
	}
}

function stepLine(event: Extract<AgentEvent, {type: 'tool'}>): string {
	const label = event.kind.padEnd(5);
	if (event.error) {
		// "x.ts does not exist." reads better as "x.ts  does not exist." on this line.
		const reason = event.error.startsWith(event.target)
			? event.error.slice(event.target.length).trim()
			: event.error;
		return `  ${err.red(figures.cross)} ${err.dim(label)} ${event.target}  ${err.dim(oneLine(reason, width() - event.target.length - 14))}`;
	}
	if (event.kind === 'skill') {
		return `  ${accent(figures.bullet)} ${accent(label)} ${accent.bold(event.target)}`;
	}
	return `  ${err.dim(figures.pointerSmall)} ${err.dim(label)} ${event.target}`;
}

/**
 * Colours the answer and wraps it at word boundaries for the terminal. The words
 * are never changed, so `> Welcome…` stays exactly as written, and an answer that
 * is piped or saved to a file is left byte for byte as Claude wrote it.
 */
export function styleAnswer(text: string): string {
	if (!chalk.level || !process.stdout.isTTY) return text;
	const columns = (process.stdout.columns || 80) - 1;
	let inFence = false;
	return text
		.split('\n')
		.map(line => {
			if (/^\s*```/.test(line)) {
				inFence = !inFence;
				return chalk.dim(line);
			}
			if (inFence) return chalk.cyan(line);
			// Wrapped lines of a list item or a quote line up under its text.
			const hang = /^\s*(?:[-*]|\d+\.|>)\s/.exec(line)?.[0].length ?? 0;
			return wrapAnsi(styleLine(line), columns - hang, {trim: false})
				.split('\n')
				.join(`\n${' '.repeat(hang)}`);
		})
		.join('\n');
}

function styleLine(line: string): string {
	const quote = chalk.hex(ACCENT);
	if (/^\s*>/.test(line)) return quote(line);
	if (/^#{1,6}\s/.test(line)) return chalk.bold(line);
	return line
		.replace(
			/^(\s*)([-*]|\d+\.)(\s)/,
			(_, indent, bullet, space) => `${indent}${quote(bullet)}${space}`,
		)
		.replace(/`[^`]+`/g, code => chalk.cyan(code))
		.replace(/\*\*[^*]+\*\*/g, bold => chalk.bold(bold));
}

export function banner(info: {
	version: string;
	model: string;
	skills: number;
	root: string;
	interactive: boolean;
}): void {
	const badge = err.level
		? err.bgHex(ACCENT).black.bold(' mini-agent ')
		: '[mini-agent]';
	const about = [
		`v${info.version}`,
		info.model,
		`${info.skills} ${info.skills === 1 ? 'skill' : 'skills'}`,
	].join(' · ');
	// The badge takes 13 columns and the separator 3; the folder gets what is left.
	const where = fitPath(tildify(info.root), width() - 16 - about.length);
	const meta = `${about} · ${where}`;
	const lines = [`${badge} ${err.dim(meta)}`];
	if (info.interactive) {
		lines.push(
			'',
			err.dim(
				`  Ask anything about this project. ${accent('/skills')} lists the skills, ${accent('/<skill>')} runs one,`,
			),
			err.dim(
				`  ${accent('/clear')} starts over, ${accent('/exit')} quits. Ctrl+C stops a running answer.`,
			),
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

/** The /skills list (and --skills): name, description, where SKILL.md lives, and which are loaded. */
export function printSkills(
	{skills, diagnostics: problems}: SkillSet,
	root: string,
	active: string[] = [],
): void {
	const quote = chalk.hex(ACCENT);
	const lines: string[] = [];
	if (skills.length === 0) {
		lines.push(
			chalk.dim(
				'  No skills found in .skills/, .agents/skills/ or ~/.agents/skills/.',
			),
		);
	}
	const pad = Math.max(...skills.map(s => s.name.length), 0);
	for (const skill of skills) {
		const loaded = active.includes(skill.name);
		const mark = loaded ? quote(figures.bullet) : chalk.dim(figures.bullet);
		lines.push(
			`  ${mark} ${quote.bold(skill.name.padEnd(pad))}  ${oneLine(skill.description, process.stdout.columns ? process.stdout.columns - pad - 8 : 100)}`,
			chalk.dim(
				`${' '.repeat(pad + 6)}${shortPath(skill.location, root)}${loaded ? ' · loaded' : ''}`,
			),
		);
	}
	for (const d of problems) {
		const mark =
			d.level === 'error'
				? chalk.red(figures.cross)
				: chalk.yellow(figures.warning);
		lines.push(
			`  ${mark} ${chalk.dim(shortPath(d.location, root))} ${d.message}`,
		);
	}
	process.stdout.write(`\n${lines.join('\n')}\n\n`);
}

export function prompt(): string {
	return `${accent(figures.pointer)} `;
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
