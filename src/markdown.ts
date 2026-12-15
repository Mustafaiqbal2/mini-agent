// Claude's answers, rendered for the terminal with marked and marked-terminal:
// headings, lists, tables, links and syntax-highlighted code in Shades of Purple.
// Quote lines print exactly as written, so `> Welcome to our agent!` keeps its `>`.

import chalk from 'chalk';
import type {Marked, Tokens} from 'marked';
import {hex, unicode} from './theme.js';

type Libraries = {
	Marked: typeof Marked;
	markedTerminal: typeof import('marked-terminal').markedTerminal;
};
let libraries: Libraries | undefined;
let loading: Promise<void> | undefined;

/** Loads marked in the background, so the first frame does not wait for it. */
export function preloadMarkdown(): Promise<void> {
	loading ??= Promise.all([import('marked'), import('marked-terminal')]).then(
		([marked, terminal]) => {
			libraries = {
				Marked: marked.Marked,
				markedTerminal: terminal.markedTerminal,
			};
		},
	);
	return loading;
}

const c = (color: string) => chalk.hex(color);

/** highlight.js classes, coloured like Shades of Purple in an editor. */
const highlight = {
	keyword: c(hex.orange),
	built_in: c(hex.code),
	type: c(hex.code),
	literal: c(hex.pink),
	number: c(hex.pink),
	regexp: c(hex.mint),
	string: c(hex.mint),
	subst: c(hex.white),
	symbol: c(hex.pink),
	class: c(hex.yellow),
	function: c(hex.yellow),
	title: c(hex.yellow),
	params: c(hex.white),
	comment: c(hex.accent).italic,
	doctag: c(hex.accent),
	meta: c(hex.muted),
	'meta-keyword': c(hex.orange),
	'meta-string': c(hex.mint),
	tag: c(hex.code),
	name: c(hex.code),
	attr: c(hex.yellow),
	attribute: c(hex.yellow),
	variable: c(hex.white),
	addition: c(hex.mint),
	deletion: c(hex.pink),
	default: c(hex.white),
};

const cache = new Map<number, Marked>();

function parser(width: number): Marked {
	let md = cache.get(width);
	if (md) return md;
	const {Marked, markedTerminal} = libraries!;
	md = new Marked();
	md.use(
		// The published types describe an older marked-terminal.
		markedTerminal(
			{
				width,
				reflowText: true,
				tab: 2,
				emoji: false,
				showSectionPrefix: false,
				unescape: true,
				firstHeading: c(hex.accent).bold,
				heading: c(hex.orange).bold,
				codespan: c(hex.code),
				code: c(hex.code),
				strong: chalk.bold,
				em: chalk.italic,
				del: chalk.dim.strikethrough,
				link: c(hex.code),
				href: c(hex.code).underline,
				blockquote: c(hex.yellow).bold,
				listitem: chalk.reset,
				paragraph: chalk.reset,
				table: chalk.reset,
				hr: c(hex.faint),
				tableOptions: {
					chars: unicode
						? {
								'top-left': '╭',
								'top-right': '╮',
								'bottom-left': '╰',
								'bottom-right': '╯',
							}
						: {},
					style: {head: ['bold'], border: ['grey']},
				},
			} as never,
			{theme: highlight} as never,
		) as never,
	);
	md.use({
		renderer: {
			// The skill decides the exact wording and line breaks of quotes.
			blockquote(token: Tokens.Blockquote) {
				const lines = token.raw.trimEnd().split('\n');
				return `${lines.map(line => c(hex.yellow).bold(line)).join('\n')}\n\n`;
			},
			// marked-terminal drops the inline formatting of tight list items.
			text(token: Tokens.Text | Tokens.Escape) {
				if ('tokens' in token && token.tokens?.length)
					return this.parser.parseInline(token.tokens);
				return false;
			},
		},
	});
	cache.set(width, md);
	return md;
}

/** Markdown as it should look in a terminal `width` columns wide. */
export function renderMarkdown(text: string, width = 80): string {
	if (!chalk.level || !libraries) return text;
	const out = parser(Math.max(20, width)).parse(text, {async: false});
	return polish(out).replace(/\n+$/, '');
}

/** Bullets and numbers in the accent colour, and a thin rule for `---`. */
function polish(text: string): string {
	const accent = c(hex.accent);
	return text
		.split('\n')
		.map(line => {
			const plain = line.replace(/\x1b\[[0-9;]*m/g, '');
			if (/^-{3,}$/.test(plain.trim()))
				return c(hex.faint)((unicode ? '─' : '-').repeat(plain.length));
			return line.replace(
				/^(\s*)(?:\x1b\[0m)?(\*|\d+\.)(\s)/,
				(_, indent: string, mark: string, space: string) =>
					`${indent}${accent(mark === '*' ? (unicode ? '•' : '*') : mark)}${space}`,
			);
		})
		.join('\n');
}

/**
 * While an answer streams, everything up to the last blank line outside a code
 * block is final and can be printed for good; the rest is still being written.
 */
export function splitStable(text: string): [stable: string, rest: string] {
	let inFence = false;
	let cut = 0;
	let offset = 0;
	for (const line of text.split('\n')) {
		const end = offset + line.length + 1;
		if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
		else if (!inFence && line.trim() === '' && end <= text.length)
			cut = end;
		offset = end;
	}
	const stable = text.slice(0, cut);
	return stable.trim() ? [stable, text.slice(cut)] : ['', text];
}
