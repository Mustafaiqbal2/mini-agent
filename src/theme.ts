// Shades of Purple, Ahmad Awais's theme: purple for the interface, green for
// what is loaded, yellow for what a skill requires, cyan for code.

import chalk, {chalkStderr} from 'chalk';
import figures, {mainSymbols} from 'figures';

if (process.env.NO_COLOR || process.env.TERM === 'dumb') {
	chalk.level = chalkStderr.level = 0;
}

export const hex = {
	accent: '#B362FF',
	mint: '#A5FF90',
	yellow: '#FAD000',
	orange: '#FF9D00',
	code: '#9EFFFF',
	pink: '#FF628C',
	red: '#EC3A37',
	/** Secondary text: Shades of Purple's lavender. */
	muted: '#A599E9',
	/** Hints and borders that should stay out of the way. */
	faint: '#6C5FA8',
	panel: '#2D2B55',
	/** Behind the user's own prompts, so each turn is easy to find again. */
	userBg: '#33286E',
	deep: '#1E1E3F',
	white: '#FFFFFF',
};

/** The one-shot interface draws on stderr, so its colours follow stderr's support. */
export const err = chalkStderr;
export const accent = err.hex(hex.accent);
export const mint = err.hex(hex.mint);
export const yellow = err.hex(hex.yellow);
export const code = err.hex(hex.code);

/** Windows consoles without Unicode support get plain ASCII instead. */
export const unicode = figures.tick === mainSymbols.tick;

export const sym = {
	pointer: unicode ? '❯' : '>',
	down: unicode ? '↓' : 'v',
	bar: unicode ? '▌' : '|',
	bullet: unicode ? '•' : '*',
	on: unicode ? '●' : '+',
	off: unicode ? '○' : '-',
	tick: unicode ? '✓' : figures.tick,
	cross: figures.cross,
	ellipsis: figures.ellipsis,
	tool: unicode ? '⏺' : '*',
	skill: unicode ? '◆' : '*',
	resource: unicode ? '◇' : '-',
	result: unicode ? '⎿' : '`-',
	thought: unicode ? '✻' : '*',
	box: unicode
		? {
				tl: '╭',
				tr: '╮',
				bl: '╰',
				br: '╯',
				h: '─',
				v: '│',
				t: '┬',
				b: '┴',
				l: '├',
				r: '┤',
				x: '┼',
			}
		: {
				tl: '+',
				tr: '+',
				bl: '+',
				br: '+',
				h: '-',
				v: '|',
				t: '+',
				b: '+',
				l: '+',
				r: '+',
				x: '+',
			},
};
