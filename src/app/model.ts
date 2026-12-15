// What the interactive session shows, as data: transcript items, the live
// state of a run, and small formatters shared by the components.

import {stat} from 'node:fs/promises';
import path from 'node:path';
import type {Diagnostic, Skill} from '../skills.js';
import {skillResources} from '../skills.js';
import type {ToolEvent} from '../tools.js';

export type Stats = {
	started: number;
	requests: number;
	toolCalls: number;
	input: number;
	output: number;
	skills: Set<string>;
};

export type ContextTier = {
	label: string;
	color: string;
	tokens: number;
	rows: {text: string; size: string; on: boolean}[];
};

export type ItemBody =
	| {kind: 'welcome'}
	| {kind: 'user'; text: string; time: string}
	/** Opens Claude's side of a turn. */
	| {kind: 'claude'}
	| {kind: 'markdown'; text: string}
	| {kind: 'thought'; headline: string; seconds: number}
	| {kind: 'tool'; event: ToolEvent}
	| {
			kind: 'summary';
			/** Skills this turn loaded. */
			loaded: string[];
			/** Skills an earlier turn loaded, still in context. */
			kept?: string[];
			waiting: number;
			toolCalls: number;
			tokens: number;
			seconds: number;
	  }
	| {kind: 'notice'; tone: 'info' | 'warn' | 'error'; text: string}
	| {kind: 'interrupted'}
	| {kind: 'goodbye'; stats: Stats; model: string};

/** Panels that sit above the composer until Esc closes them; they never enter the transcript. */
export type Panel =
	| {kind: 'help'}
	| {kind: 'context'; tiers: ContextTier[]; conversation: number};

/** A short message in the footer that goes away on the next key press. */
export type Toast = {tone: 'info' | 'error'; text: string; id: number};

/** The time of day as 14:05. */
export function clock(date = new Date()): string {
	return (
		`${date.getHours()}`.padStart(2, '0') +
		':' +
		`${date.getMinutes()}`.padStart(2, '0')
	);
}

export type Item = ItemBody & {id: number};

/** What a run is doing right now. Mutated by agent events, read on each animation frame. */
export type Live = {
	phase: 'waiting' | 'thinking' | 'writing' | 'tool';
	started: number;
	thinkStarted: number;
	thinking: string;
	/** Text of the current request not yet printed for good. */
	text: string;
	/** All text of the current request, to tell narration from thinking. */
	turnText: string;
	outputChars: number;
	label: string;
};

export function newLive(): Live {
	const now = performance.now();
	return {
		phase: 'waiting',
		started: now,
		thinkStarted: now,
		thinking: '',
		text: '',
		turnText: '',
		outputChars: 0,
		label: '',
	};
}

/** A thinking summary usually opens with a bold title ("**Searching the code**"): that is the line to show. */
export function headline(text: string): string {
	const title = /^\s*\*\*(.+?)\*\*/.exec(text)?.[1];
	if (title) return title;
	const first = text.trim().split('\n')[0] ?? '';
	return first.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1');
}

export function tokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

export function duration(ms: number): string {
	const s = ms / 1000;
	if (s < 60) return `${s.toFixed(1)}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m ${Math.round(s % 60)}s`;
	return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function modelName(model: string): string {
	return model.replace(
		/^(?:anthropic\/)?claude-(sonnet|opus|haiku|fable)-(\d+)[.-](\d+)$/,
		(_, family: string, major: string, minor: string) =>
			`${family[0]!.toUpperCase()}${family.slice(1)} ${major}.${minor}`,
	);
}

/** Rough size, at about four characters per token. */
export function approx(chars: number): number {
	return Math.max(1, Math.round(chars / 4));
}

/** /context: the spec's three tiers as they stand in this conversation. */
export async function contextTiers(info: {
	system: string;
	catalog: string;
	skills: Skill[];
	active: string[];
	resources: string[];
}): Promise<ContextTier[]> {
	const n = info.skills.length;
	const instructions: ContextTier = {
		label: 'Instructions',
		color: '#A5FF90',
		tokens: 0,
		rows: [],
	};
	const resources: ContextTier = {
		label: 'Resources',
		color: '#FAD000',
		tokens: 0,
		rows: [],
	};
	for (const skill of info.skills) {
		if (info.active.includes(skill.name)) {
			const size = await stat(skill.location).then(
				s => s.size,
				() => 0,
			);
			instructions.tokens += approx(size);
			instructions.rows.push({
				text: skill.name,
				size: `~${tokens(approx(size))}`,
				on: true,
			});
		} else {
			instructions.rows.push({
				text: skill.name,
				size: 'on disk',
				on: false,
			});
		}
		const files = await skillResources(skill).catch(() => [] as string[]);
		if (!files.length) continue;
		const opened = files.filter(file =>
			info.resources.includes(`${skill.name}/${file}`),
		);
		for (const file of opened) {
			const size = await stat(path.join(skill.dir, file)).then(
				s => s.size,
				() => 0,
			);
			resources.tokens += approx(size);
		}
		resources.rows.push({
			text: `${skill.name}  ${opened.length}/${files.length} files`,
			size: opened.length ? opened.join(', ') : 'on disk',
			on: opened.length > 0,
		});
	}
	return [
		{
			label: 'System prompt',
			color: '#B362FF',
			tokens: approx(info.system.length - info.catalog.length),
			rows: [{text: 'rules and tools', size: '', on: true}],
		},
		{
			label: 'Catalog',
			color: '#9EFFFF',
			tokens: n ? approx(info.catalog.length) : 0,
			rows: [
				{
					text: n
						? `${n} ${n === 1 ? 'skill' : 'skills'}: name + description`
						: 'no skills installed',
					size: '',
					on: n > 0,
				},
			],
		},
		instructions,
		resources,
	];
}

export function diagnosticText(d: Diagnostic): string {
	return d.level === 'error' ? `${d.message}, so it was skipped` : d.message;
}

/**
 * Splits `total` cells between `values` in proportion, largest remainders
 * first. Every non-zero value gets at least one cell and none goes below zero.
 */
export function shares(values: number[], total: number): number[] {
	const sum = values.reduce((a, b) => a + b, 0);
	if (!sum || total <= 0) return values.map(() => 0);
	const exact = values.map(value => (value / sum) * total);
	const cells = exact.map((x, i) =>
		values[i] ? Math.max(1, Math.floor(x)) : 0,
	);
	let left = total - cells.reduce((a, b) => a + b, 0);
	const order = exact
		.map((x, i) => ({rest: x - Math.floor(x), i}))
		.filter(({i}) => values[i])
		.sort((a, b) => b.rest - a.rest);
	for (let k = 0; left > 0 && order.length; k++, left--)
		cells[order[k % order.length]!.i]!++;
	// The one-cell minimums can overshoot: take it back from the widest.
	while (left < 0) {
		cells[cells.indexOf(Math.max(...cells))]!--;
		left++;
	}
	return cells;
}
