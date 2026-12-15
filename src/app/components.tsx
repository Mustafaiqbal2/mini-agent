// The pieces of the transcript: the welcome screen, messages, tool calls,
// panels and the live status line, drawn with Ink.

import cfonts from 'cfonts';
import chalk from 'chalk';
import {Box, Text, useAnimation} from 'ink';
import Gradient from 'ink-gradient';
import Spinner from 'ink-spinner';
import type {ReactNode} from 'react';
import {renderMarkdown} from '../markdown.js';
import type {Diagnostic, Skill} from '../skills.js';
import {hex, sym, unicode} from '../theme.js';
import type {ToolEvent} from '../tools.js';
import {
	approx,
	type ContextTier,
	diagnosticText,
	duration,
	headline,
	type Item,
	type Live,
	type Stats,
	tokens,
} from './model.js';

export const LOGO_COLORS = [hex.accent, hex.pink, hex.yellow];

const logos = new Map<string, string>();

/** The name in cfonts' block letters when there is room, smaller ones when there is not. */
function logoText(font: 'block' | 'tiny'): string {
	let text = logos.get(font);
	if (text === undefined) {
		const result = cfonts.render('mini-agent', {
			font,
			space: false,
			colors: ['system'],
			env: 'node',
		});
		text = result
			? result.string
					.split('\n')
					.filter(line => line.trim())
					.join('\n')
			: '';
		logos.set(font, text);
	}
	return text;
}

function Logo({columns}: {columns: number}) {
	const font = columns >= 92 ? 'block' : columns >= 44 ? 'tiny' : undefined;
	const text = unicode && font ? logoText(font) : '';
	return text ? (
		<Gradient colors={LOGO_COLORS}>
			<Text>{text}</Text>
		</Gradient>
	) : (
		<Text bold color={hex.accent}>
			mini-agent
		</Text>
	);
}

function Tip({n, children}: {n: number; children: ReactNode}) {
	return (
		<Box>
			<Box width={4} flexShrink={0}>
				<Text color={hex.faint}> {n}.</Text>
			</Box>
			<Box flexGrow={1} flexShrink={1}>
				<Text>{children}</Text>
			</Box>
		</Box>
	);
}

export type WelcomeInfo = {
	version: string;
	model: string;
	skills: Skill[];
	dir: string;
	branch?: string;
	diagnostics: Diagnostic[];
};

export function Welcome({info, columns}: {info: WelcomeInfo; columns: number}) {
	const width = Math.min(columns - 2, 76);
	const meta = [
		info.model,
		`${info.skills.length} ${info.skills.length === 1 ? 'skill' : 'skills'}`,
		...(info.branch ? [`on ${info.branch}`] : []),
	];
	return (
		<Box flexDirection="column" paddingLeft={1} marginTop={1}>
			<Logo columns={columns} />
			<Box
				borderStyle="round"
				borderColor={hex.faint}
				paddingX={1}
				flexDirection="column"
				width={width}
				marginTop={1}
			>
				<Text>
					<Text color={hex.accent}>{sym.thought} </Text>
					<Text bold>Welcome to mini-agent</Text>
					<Text color={hex.faint}> v{info.version}</Text>
				</Text>
				<Text color={hex.muted}>
					{'  '}
					{meta.join('  ·  ')}
				</Text>
				<Text color={hex.faint} wrap="truncate-start">
					{'  '}
					{info.dir}
				</Text>
				{info.skills.length > 0 && (
					<Box
						marginTop={1}
						flexWrap="wrap"
						columnGap={2}
						paddingLeft={2}
					>
						{info.skills.map(skill => (
							<Text key={skill.name} color={hex.muted}>
								<Text color={hex.faint}>{sym.off}</Text>{' '}
								{skill.name}
							</Text>
						))}
					</Box>
				)}
			</Box>
			<Box
				flexDirection="column"
				marginTop={1}
				paddingLeft={1}
				width={width}
			>
				<Text color={hex.muted}>Tips for getting started</Text>
				<Tip n={1}>
					Ask anything about this project. Claude picks the skill that
					fits.
				</Tip>
				<Tip n={2}>
					Type{' '}
					<Text color={hex.accent} bold>
						/
					</Text>{' '}
					to run a skill yourself, or{' '}
					<Text color={hex.accent} bold>
						@
					</Text>{' '}
					to point Claude at a file.
				</Tip>
				<Tip n={3}>
					<Text color={hex.accent}>/context</Text> shows exactly what
					Claude has read so far.
				</Tip>
			</Box>
			{info.diagnostics.map(d => (
				<Text key={d.location + d.message} color={hex.yellow}>
					{' '}
					{d.level === 'error' ? sym.cross : '⚠'} {d.location}{' '}
					<Text color={hex.muted}>{diagnosticText(d)}</Text>
				</Text>
			))}
		</Box>
	);
}

const TOOL_LABELS: Record<ToolEvent['kind'], string> = {
	skill: 'Skill',
	resource: 'Resource',
	read: 'Read',
	list: 'List',
	git: 'Git',
	error: 'Error',
};

function ToolLine({event}: {event: ToolEvent}) {
	const failed = Boolean(event.error) || event.kind === 'error';
	const glyph =
		event.kind === 'skill'
			? sym.skill
			: event.kind === 'resource'
				? sym.resource
				: sym.tool;
	const color = failed
		? hex.red
		: event.kind === 'skill'
			? hex.mint
			: event.kind === 'resource'
				? hex.yellow
				: hex.code;
	const label =
		event.kind === 'git' && !event.target.startsWith('git')
			? 'Search'
			: TOOL_LABELS[event.kind];
	const result = failed
		? event.error
		: event.kind === 'skill'
			? `Instructions loaded${event.detail ? ` · ${event.detail}` : ''}`
			: event.detail;
	return (
		<Box flexDirection="column">
			<Text wrap="truncate-end">
				<Text color={color}>{glyph} </Text>
				<Text
					bold
					color={event.kind === 'skill' ? hex.mint : undefined}
				>
					{label}
				</Text>
				<Text color={event.kind === 'skill' ? hex.mint : hex.muted}>
					{' '}
					{event.target}
				</Text>
			</Text>
			{result && (
				<Text color={failed ? hex.red : hex.faint} wrap="truncate-end">
					{'  '}
					{sym.result}
					{'  '}
					{result}
				</Text>
			)}
		</Box>
	);
}

export function ItemView({
	item,
	columns,
	welcome,
}: {
	item: Item;
	columns: number;
	welcome: WelcomeInfo;
}): ReactNode {
	switch (item.kind) {
		case 'welcome':
			return <Welcome info={welcome} columns={columns} />;
		case 'user':
			return (
				<Box marginTop={1} backgroundColor={hex.panel} width={columns}>
					<Text color={hex.accent} bold>
						{` ${sym.pointer} `}
					</Text>
					<Box flexGrow={1} paddingRight={1}>
						<Text color={hex.white}>{item.text}</Text>
					</Box>
				</Box>
			);
		case 'markdown':
			return (
				<Box marginTop={1}>
					<Text>{renderMarkdown(item.text, columns - 1)}</Text>
				</Box>
			);
		case 'thought':
			return (
				<Box marginTop={1}>
					<Text color={hex.muted} italic wrap="truncate-end">
						<Text color={hex.accent}>{sym.thought}</Text>{' '}
						{item.headline || 'Thought'}
						<Text color={hex.faint}>
							{' '}
							· {item.seconds.toFixed(1)}s
						</Text>
					</Text>
				</Box>
			);
		case 'tool':
			return (
				<Box marginTop={1}>
					<ToolLine event={item.event} />
				</Box>
			);
		case 'summary': {
			const parts = [
				item.loaded.length
					? chalk.hex(hex.mint)(`${item.loaded.join(', ')} loaded`)
					: 'no skill loaded',
			];
			if (item.waiting)
				parts.push(
					`${item.waiting} ${item.waiting === 1 ? 'skill' : 'skills'} on disk`,
				);
			if (item.toolCalls)
				parts.push(
					`${item.toolCalls} tool ${item.toolCalls === 1 ? 'call' : 'calls'}`,
				);
			parts.push(
				`${tokens(item.tokens)} tokens`,
				`${item.seconds.toFixed(1)}s`,
			);
			// The parts wrap as whole pieces in a narrow window.
			return (
				<Box marginTop={1}>
					<Box width={2} flexShrink={0}>
						<Text color={hex.mint}>{sym.tick}</Text>
					</Box>
					<Box flexWrap="wrap" columnGap={2}>
						{parts.map((part, i) => (
							<Text key={i} color={hex.faint}>
								{i ? `·  ${part}` : part}
							</Text>
						))}
					</Box>
				</Box>
			);
		}
		case 'notice': {
			const color =
				item.tone === 'error'
					? hex.red
					: item.tone === 'warn'
						? hex.yellow
						: hex.muted;
			const glyph =
				item.tone === 'error'
					? sym.cross
					: item.tone === 'warn'
						? '⚠'
						: sym.on;
			return (
				<Box marginTop={1}>
					<Text color={color}>
						{glyph} {item.text}
					</Text>
				</Box>
			);
		}
		case 'interrupted':
			return (
				<Box>
					<Text color={hex.yellow}>
						{'  '}
						{sym.result}
						{'  '}Interrupted
						<Text color={hex.faint}>
							{' '}
							· nothing was kept from that request
						</Text>
					</Text>
				</Box>
			);
		case 'divider':
			return (
				<Box marginTop={1}>
					<Text color={hex.faint}>
						{(unicode ? '─' : '-').repeat(3)} {item.text}{' '}
						{(unicode ? '─' : '-').repeat(
							Math.max(
								3,
								Math.min(columns, 80) - item.text.length - 6,
							),
						)}
					</Text>
				</Box>
			);
		case 'help':
			return <Help />;
		case 'context':
			return <ContextView item={item} columns={columns} />;
		case 'goodbye':
			return (
				<Goodbye
					stats={item.stats}
					model={item.model}
					columns={columns}
				/>
			);
	}
}

export const COMMANDS = [
	{name: 'skills', description: 'Browse the skills and see which are loaded'},
	{
		name: 'context',
		description: 'Show what Claude has in context, tier by tier',
	},
	{name: 'clear', description: 'Start a new conversation'},
	{name: 'help', description: 'Show commands and keyboard shortcuts'},
	{name: 'exit', description: 'Quit mini-agent'},
];

export const SHORTCUTS: [string, string][] = [
	['/', 'commands and skills'],
	['@', 'mention a file'],
	['↑ ↓', 'history'],
	['Tab', 'complete'],
	['\\ ⏎', 'new line (or Alt+⏎)'],
	['Esc', 'interrupt · close'],
	['Esc Esc', 'clear the input'],
	['Ctrl+C', 'clear · exit'],
];

function Help() {
	return (
		<Box flexDirection="column" marginTop={1} paddingLeft={1}>
			<Text bold>Commands</Text>
			{COMMANDS.map(c => (
				<Text key={c.name}>
					{'  '}
					<Text color={hex.accent}>{`/${c.name}`.padEnd(12)}</Text>
					<Text color={hex.muted}>{c.description}</Text>
				</Text>
			))}
			<Text color={hex.faint}>
				{'  '}Every skill is a command too: /welcome-me, /internal-comms
				…
			</Text>
			<Box marginTop={1}>
				<Text bold>Keys</Text>
			</Box>
			{SHORTCUTS.map(([key, text]) => (
				<Text key={key}>
					{'  '}
					<Text color={hex.code}>{key.padEnd(12)}</Text>
					<Text color={hex.muted}>{text}</Text>
				</Text>
			))}
		</Box>
	);
}

function ContextView({
	item,
	columns,
}: {
	item: Extract<Item, {kind: 'context'}>;
	columns: number;
}) {
	const bar = Math.max(20, Math.min(columns - 6, 64));
	const sum = item.tiers.reduce((n, tier) => n + tier.tokens, 0) || 1;
	let used = 0;
	const segments = item.tiers.map((tier, i) => {
		const last = i === item.tiers.length - 1;
		const cells = last
			? bar - used
			: tier.tokens
				? Math.max(1, Math.round((tier.tokens / sum) * bar))
				: 0;
		used += cells;
		return {tier, cells};
	});
	const label = 15;
	const text = Math.max(24, Math.min(columns - label - 14, 44));
	return (
		<Box flexDirection="column" marginTop={1} paddingLeft={1}>
			<Text>
				<Text bold>Context</Text>
				<Text color={hex.muted}>
					{'  '}~{tokens(sum)} tokens of skills and rules
					{item.conversation
						? `  ·  ${tokens(item.conversation)} in the last request`
						: ''}
				</Text>
			</Text>
			<Box marginY={1}>
				{segments.map(({tier, cells}) =>
					cells ? (
						<Text key={tier.label} color={tier.color}>
							{(unicode ? '█' : '#').repeat(cells)}
						</Text>
					) : null,
				)}
			</Box>
			{item.tiers.map(tier =>
				tier.rows.map((row, i) => (
					<Text key={tier.label + row.text} wrap="truncate-end">
						{i === 0 ? (
							<Text color={tier.color}>
								{unicode ? '■' : '#'}{' '}
							</Text>
						) : (
							'  '
						)}
						<Text bold={i === 0}>
							{(i === 0 ? tier.label : '').padEnd(label)}
						</Text>
						<Text color={row.on ? hex.white : hex.faint}>
							{tier.label === 'Instructions' ||
							tier.label === 'Resources'
								? `${row.on ? sym.on : sym.off} `
								: ''}
							{row.text.padEnd(text)}
						</Text>
						<Text color={row.on ? tier.color : hex.faint}>
							{i === 0 &&
							tier.tokens &&
							tier.label !== 'Instructions' &&
							tier.label !== 'Resources'
								? `~${tokens(tier.tokens)}`
								: row.size}
						</Text>
					</Text>
				)),
			)}
			<Box marginTop={1}>
				<Text color={hex.faint}>
					Skills load when used, and their files only when the
					instructions ask.
				</Text>
			</Box>
		</Box>
	);
}

function Goodbye({
	stats,
	model,
	columns,
}: {
	stats: Stats;
	model: string;
	columns: number;
}) {
	const rows: [string, string][] = [
		['Session', duration(performance.now() - stats.started)],
		['Requests', `${stats.requests} to ${model}`],
		['Tool calls', String(stats.toolCalls)],
		['Tokens', `${tokens(stats.input)} in  ·  ${tokens(stats.output)} out`],
		[
			'Skills',
			stats.skills.size ? [...stats.skills].join(', ') : 'none loaded',
		],
	];
	return (
		<Box
			flexDirection="column"
			borderStyle="round"
			borderColor={hex.faint}
			paddingX={2}
			marginTop={1}
			width={Math.min(columns - 1, 60)}
		>
			<Gradient colors={LOGO_COLORS}>
				<Text bold>Thanks for using mini-agent</Text>
			</Gradient>
			<Text> </Text>
			{rows.map(([label, value]) => (
				<Text key={label} wrap="truncate-end">
					<Text color={hex.muted}>{label.padEnd(12)}</Text>
					{value}
				</Text>
			))}
		</Box>
	);
}

/** A highlight that sweeps across the text, so a long wait still feels alive. */
export function Shimmer({text, time}: {text: string; time: number}) {
	const width = text.length + 12;
	const head = ((time / 45) % width) - 6;
	let out = '';
	for (const [i, char] of Array.from(text).entries()) {
		const glow = Math.max(0, 1 - Math.abs(i - head) / 4);
		out += chalk.hex(mix(hex.accent, '#F2E9FF', glow))(char);
	}
	return <Text>{out}</Text>;
}

function mix(from: string, to: string, t: number): string {
	const a = Number.parseInt(from.slice(1), 16);
	const b = Number.parseInt(to.slice(1), 16);
	const channel = (shift: number) =>
		Math.round(
			((a >> shift) & 255) +
				(((b >> shift) & 255) - ((a >> shift) & 255)) * t,
		);
	return `#${[16, 8, 0].map(s => channel(s).toString(16).padStart(2, '0')).join('')}`;
}

/** The streaming answer and the status line while Claude works. */
/** While text streams, a table row still being written stays hidden until its line ends. */
function settled(text: string): string {
	const cut = text.lastIndexOf('\n');
	const last = text.slice(cut + 1);
	return /^\s*\|/.test(last) ? text.slice(0, cut + 1) : text;
}

export function Activity({
	live,
	queue,
	columns,
}: {
	live: Live;
	queue: string[];
	columns: number;
}) {
	const {time} = useAnimation({interval: 60});
	const elapsed = performance.now() - live.started;
	const label =
		live.phase === 'thinking'
			? headline(live.thinking) || 'Thinking'
			: live.phase === 'writing'
				? 'Writing'
				: live.phase === 'tool'
					? live.label
					: 'Thinking';
	const preview = live.text.trim()
		? renderMarkdown(settled(live.text), columns - 1)
				.split('\n')
				.slice(-12)
				.join('\n')
		: '';
	return (
		<Box flexDirection="column">
			{preview && (
				<Box marginTop={1}>
					<Text>{preview}</Text>
				</Box>
			)}
			<Box marginTop={1}>
				<Text color={hex.accent}>
					<Spinner type="dots" />{' '}
				</Text>
				<Box flexShrink={1}>
					<Text wrap="truncate-end">
						<Shimmer text={`${label}…`} time={time} />
						<Text color={hex.faint}>
							{'  '}
							{duration(elapsed)}
							{live.outputChars
								? `  ·  ${unicode ? '↓' : 'out'} ${tokens(approx(live.outputChars))} tokens`
								: ''}
							{'  ·  '}
							<Text color={hex.muted}>esc</Text> to interrupt
						</Text>
					</Text>
				</Box>
			</Box>
			{queue.map((text, i) => (
				<Text
					key={`${i}:${text}`}
					color={hex.muted}
					wrap="truncate-end"
				>
					{'  '}
					{unicode ? '↳' : '>'} <Text color={hex.faint}>queued</Text>{' '}
					{text}
				</Text>
			))}
		</Box>
	);
}
