// The opening: a twinkling starfield behind a terminal window that types out
// what mini-agent is and how it uses skills, so anyone trying it knows what to
// look for, then loops through example questions and the skill each one
// loads. Enter starts the session, Esc skips, any other key fast-forwards.

import chalk from 'chalk';
import {Box, Text, useAnimation, useInput} from 'ink';
import {useMemo, useRef} from 'react';
import {hex, sym} from '../theme.js';
import {Logo, LOGO_COLORS, mix} from './components.js';
import {isTerminalReport} from './terminal.js';

type Segment = [text: string, color: string, bold?: boolean];
type Line = Segment[];

/** The script. Each line types out in turn, in the colours the session uses for the same things. */
const SCRIPT: Line[] = [
	[
		['$ ', hex.mint, true],
		['mini-agent', hex.white, true],
	],
	[
		[
			'A small coding agent for your terminal, built on Claude Sonnet.',
			hex.white,
		],
	],
	[
		[
			'It follows the open Agent Skills spec and loads knowledge in tiers:',
			hex.muted,
		],
	],
	[
		['  ◆ ', hex.mint],
		['Catalog       ', hex.mint, true],
		["every skill's name and description, always", hex.muted],
	],
	[
		['  ◆ ', hex.code],
		['Instructions  ', hex.code, true],
		['the whole SKILL.md, only when a task needs it', hex.muted],
	],
	[
		['  ◆ ', hex.yellow],
		['Resources     ', hex.yellow, true],
		["a skill's own files, only when it asks for them", hex.muted],
	],
	[],
	[
		['/', hex.accent, true],
		[' commands and skills   ', hex.muted],
		['@', hex.accent, true],
		[' files   ', hex.muted],
		['/context', hex.accent, true],
		[' what Claude has read', hex.muted],
	],
	[],
	[
		[
			'Ask anything. Claude picks the skill that fits, or none at all:',
			hex.white,
		],
	],
];

/** Example questions, typed and deleted in turn, with the skill each one loads. */
const EXAMPLES: [question: string, skill?: string][] = [
	['new to this project, what should i do?', 'welcome-me'],
	["what's the weather?"],
	['turn the last few commits into a changelog', 'changelog-generator'],
	['write a status update for my team', 'internal-comms'],
];
const TYPE_MS = 42;
const DELETE_MS = 14;
const BEAT_MS = 250;
const HOLD_MS = 1900;
const GAP_MS = 350;

/** The example loop at `t` ms: which question, how much of it shows, and whether its skill does. */
function example(examples: typeof EXAMPLES, t: number) {
	const spans = examples.map(
		([question]) =>
			question.length * (TYPE_MS + DELETE_MS) +
			BEAT_MS +
			HOLD_MS +
			GAP_MS,
	);
	t %= spans.reduce((a, b) => a + b, 0);
	let index = 0;
	while (t >= spans[index]!) t -= spans[index++]!;
	const [question, skill] = examples[index]!;
	const typed = question.length * TYPE_MS;
	const shown =
		t < typed
			? Math.floor(t / TYPE_MS)
			: Math.max(
					0,
					question.length -
						Math.max(
							0,
							Math.floor(
								(t - typed - BEAT_MS - HOLD_MS) / DELETE_MS,
							),
						),
				);
	const answer = t >= typed + BEAT_MS && t < typed + BEAT_MS + HOLD_MS;
	return {question, skill, shown, answer};
}

// The card types at a steady pace, but never more than a few characters in
// one frame: a slow frame then delays the text a little instead of making it
// jump ahead, which is what made the typing look like it was buffering.
const FRAME_MS = 20;
const LOGO_MS = 700;
const CHAR_MS = 9;
const MAX_STEP = 4;
/** The pause between lines, counted in characters. */
const PAUSE = 10;
// The stars change less often than the text, so most frames only rewrite the typing line.
const SKY_MS = 110;

const length = (line: Line) => line.reduce((n, [text]) => n + text.length, 0);
const CARD_TEXT = Math.max(...SCRIPT.map(length));

/** Where each line starts, in characters typed so far (pauses included). */
const STARTS = SCRIPT.reduce<number[]>((starts, line, i) => {
	const previous = i ? starts[i - 1]! + length(SCRIPT[i - 1]!) : 0;
	starts.push(previous + (i && length(line) ? PAUSE : 0));
	return starts;
}, []);
const DONE = STARTS.at(-1)! + length(SCRIPT.at(-1)!);

/** The intro needs room for the logo and the card; smaller windows go straight to the session. */
export function introFits(columns: number, rows: number): boolean {
	return columns >= CARD_TEXT + 10 && rows >= SCRIPT.length + 18;
}

type Star = {
	x: number;
	y: number;
	layer: number;
	phase: number;
	speed: number;
	tint: string;
};

/** A small seeded generator, so the sky does not jump around between frames. */
function random(seed: number) {
	return () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const TINTS = [
	hex.white,
	hex.white,
	hex.white,
	hex.muted,
	hex.accent,
	hex.code,
	hex.pink,
];
const GLYPHS = ['·', '⋆', '✦'];

function makeStars(columns: number, rows: number): Star[] {
	const next = random(columns * 7919 + rows);
	return Array.from({length: Math.round((columns * rows) / 26)}, () => {
		const layer = next() < 0.65 ? 0 : next() < 0.75 ? 1 : 2;
		return {
			x: next() * columns,
			y: Math.floor(next() * rows),
			layer,
			phase: next() * Math.PI * 2,
			speed: 0.6 + next() * 1.8,
			tint: TINTS[Math.floor(next() * TINTS.length)]!,
		};
	});
}

/** The sky for one frame: stars twinkle, nearer ones drift, and now and then one falls. */
function sky(
	stars: Star[],
	columns: number,
	rows: number,
	time: number,
): string {
	const cells: string[][] = Array.from({length: rows}, () =>
		Array.from({length: columns}, () => ' '),
	);
	for (const star of stars) {
		const drift = star.layer * time * 0.0012;
		const x = Math.floor(
			(((star.x - drift) % columns) + columns) % columns,
		);
		const glow =
			(Math.sin((time / 1000) * star.speed + star.phase) + 1) / 2;
		const level = star.layer === 0 ? 0.15 + glow * 0.45 : 0.3 + glow * 0.7;
		cells[star.y]![x] = chalk.hex(mix(hex.deep, star.tint, level))(
			GLYPHS[star.layer],
		);
	}
	// A shooting star every few seconds, from a different place each time.
	const period = 3600;
	const index = Math.floor(time / period);
	const t = (time % period) / 900;
	if (t < 1) {
		const next = random(index + 17);
		const startX = columns * (0.45 + next() * 0.5);
		const startY = rows * next() * 0.35;
		for (let i = 0; i < 9; i++) {
			const p = t * 1.4 - i * 0.035;
			if (p < 0) continue;
			const x = Math.round(startX - p * columns * 0.35);
			const y = Math.round(startY + p * rows * 0.3);
			if (y < 0 || y >= rows || x < 0 || x >= columns) continue;
			const fade = Math.max(0, 1 - i / 9) * (1 - t * 0.6);
			cells[y]![x] = chalk.hex(mix(hex.deep, hex.white, fade))(
				i ? '·' : '✦',
			);
		}
	}
	return cells.map(row => row.join('')).join('\n');
}

function TypedLine({
	line,
	shown,
	cursor,
}: {
	line: Line;
	shown: number;
	cursor: boolean;
}) {
	let left = shown;
	const parts = line.map(([text, color, bold], i) => {
		const part = text.slice(0, Math.max(0, left));
		left -= text.length;
		return part ? (
			<Text key={i} color={color} bold={bold}>
				{part}
			</Text>
		) : null;
	});
	return (
		<Text>
			{parts}
			{cursor ? <Text color={hex.accent}>▌</Text> : null}
			{shown === 0 && !cursor ? ' ' : null}
		</Text>
	);
}

export function Intro({
	columns,
	rows,
	skills,
	onDone,
}: {
	columns: number;
	rows: number;
	/** The skills found, so the examples only name ones that exist here. */
	skills: string[];
	onDone: () => void;
}) {
	const examples = useMemo(
		() => EXAMPLES.filter(([, skill]) => !skill || skills.includes(skill)),
		[skills],
	);
	const {time} = useAnimation({interval: FRAME_MS});
	const skipped = useRef(false);
	const typed = useRef(0);
	const doneAt = useRef<number | undefined>(undefined);
	const stars = useMemo(() => makeStars(columns, rows), [columns, rows]);
	const target = Math.max(0, (time - LOGO_MS) / CHAR_MS);
	typed.current = skipped.current
		? DONE
		: Math.min(DONE, target, Math.floor(typed.current) + MAX_STEP);
	const now = typed.current;
	const done = now >= DONE;
	if (done) doneAt.current ??= time;
	const skyStep = Math.floor(time / SKY_MS);
	const night = useMemo(
		() => sky(stars, columns, rows, skyStep * SKY_MS),
		[stars, columns, rows, skyStep],
	);

	useInput((input, key) => {
		if (isTerminalReport(input)) return;
		if (key.escape || (key.return && done)) return onDone();
		if (!done) skipped.current = true;
	});

	// Twelve steps of fade are enough for the eye, and each is coloured only once.
	const fade = Math.round(Math.min(1, time / LOGO_MS) * 12) / 12;
	const blink = Math.floor(time / 530) % 2 === 0;
	const typing = SCRIPT.findIndex(
		(line, i) => now < STARTS[i]! + length(line),
	);
	const width = CARD_TEXT + 8;
	const loop = done ? example(examples, time - doneAt.current!) : undefined;
	const holding = loop?.shown === loop?.question.length;

	return (
		<Box width={columns} height={rows}>
			<Box position="absolute">
				<Text>{night}</Text>
			</Box>
			<Box
				position="absolute"
				width={columns}
				height={rows}
				flexDirection="column"
				alignItems="center"
				justifyContent="center"
			>
				<Logo
					columns={columns}
					colors={LOGO_COLORS.map(color =>
						mix(hex.deep, color, fade),
					)}
				/>
				<Box
					marginTop={1}
					width={width}
					flexDirection="column"
					borderStyle="round"
					borderColor={mix(hex.deep, hex.accent, fade)}
					backgroundColor={hex.deep}
					paddingX={3}
				>
					<Box justifyContent="space-between">
						<Text>
							<Text color="#FF5F57">●</Text>{' '}
							<Text color="#FEBC2E">●</Text>{' '}
							<Text color="#28C840">●</Text>
						</Text>
						<Text color={hex.faint}>mini-agent — what it is</Text>
						<Text>{'      '}</Text>
					</Box>
					<Text> </Text>
					{SCRIPT.map((line, i) => (
						<TypedLine
							key={i}
							line={line}
							shown={Math.max(
								0,
								Math.min(
									length(line),
									Math.floor(now - STARTS[i]!),
								),
							)}
							cursor={!done && i === typing}
						/>
					))}
					<Text>
						<Text color={hex.pink} bold>
							{sym.pointer}{' '}
						</Text>
						{loop ? (
							<>
								<Text color={hex.white}>
									{loop.question.slice(0, loop.shown)}
								</Text>
								<Text color={hex.accent}>
									{!holding || blink ? '▌' : ' '}
								</Text>
								{loop.answer ? (
									<>
										<Text color={hex.faint}>{' → '}</Text>
										{loop.skill ? (
											<Text color={hex.pink} bold>
												{loop.skill}
											</Text>
										) : (
											<Text color={hex.muted}>
												no skill needed
											</Text>
										)}
									</>
								) : null}
							</>
						) : null}
					</Text>
					<Text> </Text>
				</Box>
				<Box marginTop={1}>
					<Text color={done ? hex.white : hex.faint}>
						{'   '}
						{done ? (
							<>
								Press{' '}
								<Text
									color={hex.deep}
									backgroundColor={hex.accent}
									bold
								>
									{' Enter '}
								</Text>{' '}
								to start
							</>
						) : (
							<>
								<Text color={hex.muted}>any key</Text> to
								fast-forward ·{' '}
								<Text color={hex.muted}>esc</Text> to skip
							</>
						)}
						{'   '}
					</Text>
				</Box>
			</Box>
		</Box>
	);
}
