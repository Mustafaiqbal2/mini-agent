// The pieces of the transcript, drawn with Ink: the welcome screen, each turn
// (your prompt in a highlighted block, then Claude's thinking, tool calls,
// answer and a closing line), the panels Esc closes, and the live status.

import cfonts from 'cfonts';
import chalk from 'chalk';
import {Box, Text, useAnimation, useInput} from 'ink';
import Gradient from 'ink-gradient';
import Spinner from 'ink-spinner';
import type {ReactNode} from 'react';
import {codeBlock, renderMarkdown} from '../markdown.js';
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
	type Panel,
	shares,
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

export function Logo({
	columns,
	colors = LOGO_COLORS,
}: {
	columns: number;
	colors?: string[];
}) {
	const font = columns >= 92 ? 'block' : columns >= 44 ? 'tiny' : undefined;
	const text = unicode && font ? logoText(font) : '';
	return text ? (
		<Text>{paint(text, colors)}</Text>
	) : (
		<Text bold color={colors[0]}>
			mini-agent
		</Text>
	);
}

const painted = new Map<string, string>();

/**
 * The logo with its colours running left to right, worked out once and
 * kept: redoing it on every frame made animations stutter.
 */
function paint(text: string, colors: string[]): string {
	const key = `${colors.join()}\n${text}`;
	let out = painted.get(key);
	if (out !== undefined) return out;
	const lines = text.split('\n');
	const width = Math.max(1, ...lines.map(line => line.length));
	const steps = 32;
	const colorAt = (x: number) => {
		const t =
			(Math.round((x / width) * steps) / steps) * (colors.length - 1);
		const i = Math.min(colors.length - 2, Math.floor(t));
		return mix(colors[i]!, colors[i + 1] ?? colors[i]!, t - i);
	};
	out = lines
		.map(line => {
			let result = '';
			let run = '';
			let current = '';
			for (let x = 0; x < line.length; x++) {
				const color = colorAt(x);
				if (color !== current && run) {
					result += chalk.hex(current)(run);
					run = '';
				}
				current = color;
				run += line[x];
			}
			return run ? result + chalk.hex(current)(run) : result;
		})
		.join('\n');
	if (painted.size > 64) painted.clear();
	painted.set(key, out);
	return out;
}

/** A short label on a coloured background: the quickest thing for the eye to find. */
export function Chip({
	children,
	bg,
	fg = hex.deep,
}: {
	children: ReactNode;
	bg: string;
	fg?: string;
}) {
	return (
		<Text backgroundColor={bg} color={fg} bold>
			{' '}
			{children}{' '}
		</Text>
	);
}

function Tip({n, children}: {n: number; children: ReactNode}) {
	return (
		<Box>
			<Box width={4} flexShrink={0}>
				<Text color={hex.accent} bold>
					{' '}
					{n}.
				</Text>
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
				borderTopColor={hex.accent}
				borderLeftColor={hex.accent}
				borderRightColor={hex.pink}
				borderBottomColor={hex.pink}
				paddingX={1}
				flexDirection="column"
				width={width}
				marginTop={1}
			>
				<Text>
					<Text color={hex.orange}>{sym.thought} </Text>
					<Text bold>Welcome to mini-agent</Text>
					<Text color={hex.muted}> v{info.version}</Text>
				</Text>
				<Text>
					{'  '}
					<Text color={hex.accent}>{meta[0]}</Text>
					<Text color={hex.faint}>{'  ·  '}</Text>
					<Text color={hex.mint}>{meta[1]}</Text>
					{meta[2] ? (
						<>
							<Text color={hex.faint}>{'  ·  '}</Text>
							<Text color={hex.orange}>{meta[2]}</Text>
						</>
					) : null}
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
								<Text color={hex.accent}>{sym.off}</Text>{' '}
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
				<Text color={hex.yellow} bold>
					Tips for getting started
				</Text>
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

/** Each kind of tool call gets its own badge colour, so a run reads at a glance. */
const TOOLS: Record<string, {label: string; bg: string; fg?: string}> = {
	skill: {label: 'SKILL', bg: hex.pink, fg: hex.white},
	resource: {label: 'RESOURCE', bg: hex.orange},
	read: {label: 'READ', bg: hex.code},
	list: {label: 'LIST', bg: hex.muted},
	write: {label: 'WRITE', bg: hex.mint},
	edit: {label: 'EDIT', bg: hex.accent, fg: hex.white},
	search: {label: 'SEARCH', bg: hex.muted},
	git: {label: 'GIT', bg: hex.yellow},
	error: {label: 'ERROR', bg: hex.red, fg: hex.white},
};

function ToolLine({event, columns}: {event: ToolEvent; columns: number}) {
	const failed = Boolean(event.error) || event.kind === 'error';
	const kind =
		event.kind === 'git' && !event.target.startsWith('git')
			? 'search'
			: event.kind;
	const style = TOOLS[kind] ?? TOOLS.read!;
	const changed = event.kind === 'write' || event.kind === 'edit';
	const target =
		event.kind === 'skill'
			? hex.pink
			: event.kind === 'resource'
				? hex.orange
				: hex.white;
	const result = failed
		? event.error
		: event.kind === 'skill'
			? `Instructions loaded${event.detail ? ` · ${event.detail}` : ''}`
			: event.detail;
	return (
		<Box flexDirection="column">
			<Text wrap="truncate-end">
				<Chip
					bg={failed ? hex.red : style.bg}
					fg={failed ? hex.white : style.fg}
				>
					{style.label.padEnd(8)}
				</Chip>{' '}
				<Text
					color={failed ? hex.red : target}
					bold={event.kind === 'skill'}
				>
					{event.target}
				</Text>
			</Text>
			{result && (
				<Text
					color={
						failed
							? hex.red
							: event.kind === 'skill' || changed
								? hex.mint
								: hex.muted
					}
					wrap="truncate-end"
				>
					<Text color={hex.faint}>
						{'   '}
						{sym.result}
						{'  '}
					</Text>
					{result}
				</Text>
			)}
			{event.preview && !failed ? (
				<Box paddingLeft={6}>
					<Text>
						{codeBlock(
							event.preview.text,
							event.preview.lang,
							Math.max(20, columns - 6),
						)}
					</Text>
				</Box>
			) : null}
		</Box>
	);
}

const BAR = {
	topLeft: '',
	top: '',
	topRight: '',
	right: '',
	bottomRight: '',
	bottom: '',
	bottomLeft: '',
	left: sym.bar,
};

/** Your prompt: a tinted block with a bright gutter, so every turn is easy to find. */
function UserBlock({
	text,
	time,
	columns,
}: {
	text: string;
	time: string;
	columns: number;
}) {
	return (
		<Box
			marginTop={1}
			width={columns}
			borderStyle={BAR}
			borderTop={false}
			borderRight={false}
			borderBottom={false}
			borderLeftColor={hex.yellow}
		>
			<Box
				flexDirection="column"
				flexGrow={1}
				backgroundColor={hex.userBg}
				paddingX={1}
			>
				<Box justifyContent="space-between">
					<Text color={hex.yellow} bold>
						You
					</Text>
					<Text color={hex.muted}>{time}</Text>
				</Box>
				<Text color={hex.white} bold>
					{highlightPrompt(text)}
				</Text>
			</Box>
		</Box>
	);
}

/** A /skill command in pink and @files in cyan, as they looked while typing. */
function highlightPrompt(text: string): string {
	return text
		.replace(/^\/\S+/, command => chalk.hex(hex.pink).bold(command))
		.replace(
			/(^|\s)(@[^\s]+)/g,
			(_, space: string, file: string) =>
				space + chalk.hex(hex.code)(file),
		);
}

/** The line that closes a turn: what loaded, what it cost, then a rule to the edge. */
function Summary({
	item,
	columns,
}: {
	item: Extract<Item, {kind: 'summary'}>;
	columns: number;
}) {
	const loaded = item.loaded.length > 0;
	const label = loaded
		? `${sym.tick} ${item.loaded.join(', ')} loaded`
		: 'no skill loaded';
	const parts: string[] = [];
	if (item.kept?.length)
		parts.push(`${item.kept.join(', ')} still in context`);
	if (item.waiting)
		parts.push(
			`${item.waiting} ${item.waiting === 1 ? 'skill' : 'skills'} on disk`,
		);
	if (item.toolCalls)
		parts.push(
			`${item.toolCalls} tool ${item.toolCalls === 1 ? 'call' : 'calls'}`,
		);
	parts.push(`${tokens(item.tokens)} tokens`, `${item.seconds.toFixed(1)}s`);
	// Each piece wraps whole in a narrow window; the rule only shows when all fits on one line.
	const used =
		label.length +
		2 +
		parts.reduce((n, part, i) => n + 2 + part.length + (i ? 2 : 0), 0);
	const room = columns - used - 3;
	return (
		<Box marginTop={1} flexWrap="wrap" columnGap={2}>
			<Text>
				<Chip
					bg={loaded ? hex.mint : hex.panel}
					fg={loaded ? hex.deep : hex.muted}
				>
					{label}
				</Chip>
			</Text>
			{parts.map((part, i) => (
				<Text key={i} color={hex.muted}>
					{i ? <Text color={hex.faint}>· </Text> : null}
					{part}
				</Text>
			))}
			{room >= 3 ? (
				<Text color={hex.faint}>{sym.box.h.repeat(room)}</Text>
			) : null}
		</Box>
	);
}

/** Claude's side of a turn is indented under its header; your prompt and the header are not. */
export const INDENTED = new Set<Item['kind']>([
	'thought',
	'tool',
	'markdown',
	'summary',
	'notice',
	'interrupted',
]);

export function ItemView({
	item,
	previous,
	columns,
	welcome,
}: {
	item: Item;
	/** The kind of the item above, so tool calls in a row sit together. */
	previous?: Item['kind'];
	columns: number;
	welcome: WelcomeInfo;
}): ReactNode {
	switch (item.kind) {
		case 'welcome':
			return <Welcome info={welcome} columns={columns} />;
		case 'user':
			return (
				<UserBlock
					text={item.text}
					time={item.time}
					columns={columns}
				/>
			);
		case 'claude':
			return (
				<Box marginTop={1}>
					<Text color={hex.accent} bold>
						{sym.thought} Claude
					</Text>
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
				<Box marginTop={previous === 'claude' ? 0 : 1}>
					<Text color={hex.muted} italic wrap="truncate-end">
						<Text color={hex.orange}>{sym.thought}</Text>{' '}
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
				<Box
					marginTop={
						previous === 'tool' || previous === 'claude' ? 0 : 1
					}
				>
					<ToolLine event={item.event} columns={columns} />
				</Box>
			);
		case 'summary':
			return <Summary item={item} columns={columns} />;
		case 'notice': {
			const style =
				item.tone === 'error'
					? {
							label: 'ERROR',
							bg: hex.red,
							fg: hex.white,
							text: hex.pink,
						}
					: item.tone === 'warn'
						? {
								label: 'NOTE',
								bg: hex.yellow,
								fg: hex.deep,
								text: hex.yellow,
							}
						: {
								label: 'INFO',
								bg: hex.accent,
								fg: hex.white,
								text: hex.muted,
							};
			return (
				<Box marginTop={1}>
					<Text>
						<Chip bg={style.bg} fg={style.fg}>
							{style.label}
						</Chip>{' '}
						<Text color={style.text}>{item.text}</Text>
					</Text>
				</Box>
			);
		}
		case 'interrupted':
			return (
				<Box marginTop={1}>
					<Text>
						<Chip bg={hex.yellow}>INTERRUPTED</Chip>
						<Text color={hex.muted}>
							{'  '}nothing was kept from that request
						</Text>
					</Text>
				</Box>
			);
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
	{name: 'intro', description: 'Play the introduction again'},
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
	['PgUp PgDn', 'scroll (or the mouse wheel)'],
	['Shift+drag', 'select text'],
	['Ctrl+C', 'clear · exit'],
];

/** A panel above the composer. It is not part of the transcript: Esc, Enter or q closes it. */
export function PanelView({
	panel,
	columns,
	onClose,
}: {
	panel: Panel;
	columns: number;
	onClose: () => void;
}) {
	useInput((input, key) => {
		if (
			key.escape ||
			key.return ||
			input === 'q' ||
			(key.ctrl && input === 'c')
		)
			onClose();
	});
	const width = Math.min(columns, 96);
	const title = panel.kind === 'help' ? 'Help' : 'Context';
	const color = panel.kind === 'help' ? hex.accent : hex.code;
	return (
		<Box
			marginTop={1}
			flexDirection="column"
			borderStyle="round"
			borderColor={color}
			paddingX={2}
			width={width}
		>
			<Box justifyContent="space-between" marginBottom={1}>
				<Text>
					<Chip bg={color} fg={hex.deep}>
						{title.toUpperCase()}
					</Chip>
				</Text>
				<Text color={hex.faint}>
					<Text color={hex.muted}>esc</Text> to close
				</Text>
			</Box>
			{panel.kind === 'help' ? (
				<Help />
			) : (
				<ContextView panel={panel} columns={width - 6} />
			)}
		</Box>
	);
}

function Help() {
	return (
		<Box flexDirection="column">
			<Text bold color={hex.yellow}>
				Commands
			</Text>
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
				<Text bold color={hex.yellow}>
					Keys
				</Text>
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
	panel: item,
	columns,
}: {
	panel: Extract<Panel, {kind: 'context'}>;
	columns: number;
}) {
	const bar = Math.max(20, Math.min(columns, 72));
	const sum = item.tiers.reduce((n, tier) => n + tier.tokens, 0) || 1;
	const widths = shares(
		item.tiers.map(tier => tier.tokens),
		bar,
	);
	const segments = item.tiers.map((tier, i) => ({tier, cells: widths[i]!}));
	const label = 15;
	const text = Math.max(24, Math.min(columns - label - 12, 44));
	return (
		<Box flexDirection="column">
			<Text>
				<Text color={hex.muted}>
					~{tokens(sum)} tokens of skills and rules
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

/** A colour `t` of the way from one hex colour to another. */
export function mix(from: string, to: string, t: number): string {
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
