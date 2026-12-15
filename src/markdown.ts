// Claude's answers, rendered for the terminal with marked and marked-terminal:
// headings, lists, tables, links and syntax-highlighted code in Shades of Purple.
// Quote lines print exactly as written, so `> Welcome to our agent!` keeps its `>`.

import chalk from 'chalk';
import {highlight as colorize, supportsLanguage} from 'cli-highlight';
import type {Marked, Tokens} from 'marked';
import stringWidth from 'string-width';
import wrapAnsi from 'wrap-ansi';
import {hex, sym, unicode} from './theme.js';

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
				firstHeading: (text: string) =>
					c(hex.accent)(unicode ? '▌ ' : '# ') +
					c(hex.accent).bold(text),
				heading: (text: string) =>
					c(hex.orange)(unicode ? '▍ ' : '# ') +
					c(hex.orange).bold(text),
				codespan: (text: string) =>
					chalk.bgHex(hex.panel).hex(hex.code)(` ${text} `),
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
			// Code sits in its own frame, labelled with its language, like other terminal agents.
			code(token: Tokens.Code) {
				return `${codeBlock(token.text, token.lang ?? '', width)}\n\n`;
			},
			// The skill decides the exact wording and line breaks of quotes.
			blockquote(token: Tokens.Blockquote) {
				const quote = c(hex.yellow).bold;
				if (
					token.tokens.every(
						t => t.type === 'paragraph' || t.type === 'space',
					)
				) {
					const lines = token.raw.trimEnd().split('\n');
					return `${lines.map(line => quote(line)).join('\n')}\n\n`;
				}
				// A quote that holds code, a list or a table is drawn, with the quote mark kept.
				const inner = parser(Math.max(20, width - 2))
					.parse(token.text, {async: false})
					.replace(/\n+$/, '');
				return `${inner
					.split('\n')
					.map(line => quote('>') + (line ? ` ${line}` : ''))
					.join('\n')}\n\n`;
			},
			// Tables shrink their widest columns and wrap cells to fit the terminal.
			table(token: Tokens.Table) {
				const cells = (row: Tokens.TableCell[]) =>
					row.map(cell => this.parser.parseInline(cell.tokens));
				return `${drawTable(
					cells(token.header).map(text => chalk.bold(text)),
					token.rows.map(cells),
					token.align,
					width,
				)}\n\n`;
			},
			// Lists get a hanging indent, so wrapped lines stay under their text,
			// and a code block or nested list inside an item sits under its text.
			list(token: Tokens.List) {
				const start = Number(token.start) || 1;
				const marks = token.items.map((item, i) =>
					item.task
						? item.checked
							? '[x]'
							: '[ ]'
						: token.ordered
							? `${start + i}.`
							: sym.bullet,
				);
				const markWidth = Math.max(...marks.map(m => m.length));
				const room = Math.max(10, width - 3 - markWidth);
				const pad = ' '.repeat(markWidth + 1);
				const items = token.items.map((item, i) => {
					const color = item.task
						? item.checked
							? hex.mint
							: hex.muted
						: hex.accent;
					const mark = c(color)(marks[i]!.padStart(markWidth));
					const lines: string[] = [];
					const lead = () => (lines.length ? pad.slice(1) : mark);
					for (const t of item.tokens) {
						if (t.type === 'space') continue;
						if (t.type === 'text' || t.type === 'paragraph') {
							const text =
								'tokens' in t && t.tokens
									? this.parser.parseInline(t.tokens)
									: (t as Tokens.Text).text;
							for (const line of wrapAnsi(text, room, {
								trim: true,
							}).split('\n'))
								lines.push(`  ${lead()} ${line}`);
							continue;
						}
						// Any other block is rendered on its own at the item's width.
						const nested = t.type === 'list';
						const indent = nested ? pad : `  ${pad}`;
						const raw = t.raw.replace(
							new RegExp(
								`^ {0,${/^ */.exec(t.raw)![0].length}}`,
								'gm',
							),
							'',
						);
						const inner = parser(
							Math.max(20, width - indent.length),
						)
							.parse(raw, {async: false})
							.replace(/\n+$/, '');
						if (!lines.length) lines.push(`  ${mark}`);
						for (const line of inner.split('\n'))
							lines.push(line ? indent + line : '');
					}
					if (!lines.length) lines.push(`  ${mark}`);
					return lines.join('\n');
				});
				return `${items.join('\n')}\n\n`;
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

/** Code highlighted in the theme's colours, in a rounded frame with its language on top. */
export function codeBlock(code: string, lang: string, width: number): string {
	const language = lang.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
	let body = code.replace(/\t/g, '  ').replace(/\n+$/, '');
	if (chalk.level) {
		try {
			body = colorize(body, {
				language:
					language && supportsLanguage(language)
						? language
						: undefined,
				ignoreIllegals: true,
				theme: highlight,
			});
		} catch {
			// Unknown or broken input: show it uncoloured.
		}
	}
	const room = Math.max(10, width - 4);
	const lines = body
		.split('\n')
		.flatMap(line =>
			wrapAnsi(line, room, {hard: true, trim: false}).split('\n'),
		);
	const inner = Math.min(
		room,
		Math.max(language.length + 4, ...lines.map(line => stringWidth(line))),
	);
	const box = sym.box;
	const border = c(hex.faint);
	const label = language ? `${box.h} ${c(hex.accent).bold(language)} ` : '';
	const top =
		border(box.tl) +
		border(label ? box.h : '') +
		label.replace(box.h, border(box.h)) +
		border(
			box.h.repeat(
				Math.max(0, inner + 2 - (label ? language.length + 4 : 0)),
			),
		) +
		border(box.tr);
	return [
		top,
		...lines.map(
			line =>
				`${border(box.v)} ${line}${' '.repeat(Math.max(0, inner - stringWidth(line)))} ${border(box.v)}`,
		),
		border(box.bl + box.h.repeat(inner + 2) + box.br),
	].join('\n');
}

/** A table in a rounded frame no wider than `width`; long cells wrap inside their column. */
export function drawTable(
	header: string[],
	rows: string[][],
	align: Array<'center' | 'left' | 'right' | null>,
	width: number,
): string {
	const columns = header.length;
	const all = [header, ...rows];
	const widths = header.map((_, i) =>
		Math.max(1, ...all.map(row => stringWidth(row[i] ?? ''))),
	);
	// Each column costs its text plus " │ "; give back space from the widest first.
	const room = Math.max(columns * 3, width - (columns * 3 + 1));
	while (widths.reduce((a, b) => a + b, 0) > room) {
		const widest = widths.indexOf(Math.max(...widths));
		if (widths[widest]! <= 3) break;
		widths[widest]!--;
	}
	const box = sym.box;
	const border = c(hex.faint);
	const rule = (left: string, middle: string, right: string) =>
		border(
			left + widths.map(w => box.h.repeat(w + 2)).join(middle) + right,
		);
	const line = (row: string[]) => {
		const wrapped = widths.map((w, i) =>
			wrapAnsi(row[i] ?? '', w, {hard: true, trim: true}).split('\n'),
		);
		const height = Math.max(...wrapped.map(cell => cell.length));
		return Array.from({length: height}, (_, y) =>
			[
				border(box.v),
				...wrapped.map((cell, i) => {
					const text = cell[y] ?? '';
					const gap = Math.max(0, widths[i]! - stringWidth(text));
					const left =
						align[i] === 'right'
							? gap
							: align[i] === 'center'
								? Math.floor(gap / 2)
								: 0;
					return ` ${' '.repeat(left)}${text}${' '.repeat(gap - left)} ${border(box.v)}`;
				}),
			].join(''),
		).join('\n');
	};
	return [
		rule(box.tl, box.t, box.tr),
		line(header),
		rule(box.l, box.x, box.r),
		...rows.map(line),
		rule(box.bl, box.b, box.br),
	].join('\n');
}

/** Markdown as it should look in a terminal `width` columns wide. */
export function renderMarkdown(text: string, width = 80): string {
	if (!chalk.level || !libraries) return text.replace(/^\n+|\n+$/g, '');
	const out = parser(Math.max(20, width)).parse(text, {async: false});
	return polish(out).replace(/\n+$/, '');
}

/** Bullets and numbers in the accent colour, purple table borders, and a thin rule for `---`. */
function polish(text: string): string {
	const accent = c(hex.accent);
	// cli-table3 draws borders in grey; Shades of Purple's faint purple fits better.
	const [border = ''] = c(hex.faint)('|').split('|');
	return text
		.split('\n')
		.map(line => {
			line = line.replaceAll('\x1b[90m', border);
			const plain = line.replace(/\x1b\[[0-9;]*m/g, '');
			if (/^-{3,}$/.test(plain.trim()))
				return c(hex.faint)((unicode ? '─' : '-').repeat(plain.length));
			return line.replace(
				/^(\s*)(?:\x1b\[0m)?(\*|\d+\.)(\s)/,
				(_, indent: string, mark: string, space: string) =>
					`${indent}${accent(mark === '*' ? sym.bullet : mark)}${space}`,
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
