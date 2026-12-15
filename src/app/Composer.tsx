// The input box: multi-line editing, history, fuzzy menus for /commands and
// @files, collapsed pastes, and the real terminal cursor (so IMEs work too).

import chalk from 'chalk';
import {Fzf} from 'fzf';
import {
	Box,
	type DOMElement,
	Text,
	useBoxMetrics,
	useCursor,
	useInput,
	useAnimation,
	usePaste,
	useWindowSize,
} from 'ink';
import {
	type ReactNode,
	useEffect,
	useMemo,
	useReducer,
	useRef,
	useState,
} from 'react';
import {hex, sym, unicode} from '../theme.js';
import {mix, SHORTCUTS} from './components.js';
import {Editor, layout} from './editor.js';
import {projectFiles} from './files.js';
import type {Toast} from './model.js';
import {isTerminalReport} from './terminal.js';

export type MenuItem = {
	name: string;
	description: string;
	skill?: boolean;
	loaded?: boolean;
};

type Entry<T> = {item: T; positions: Set<number>};
type Menu =
	| {type: 'command'; entries: Entry<MenuItem>[]}
	| {type: 'file'; entries: Entry<string>[]; from: number};

const PASTE = /\[Pasted text #\d+ \+\d+ lines?\]/g;

export type ComposerProps = {
	items: MenuItem[];
	root: string;
	running: boolean;
	history: string[];
	status: ReactNode;
	columns: number;
	isActive: boolean;
	/** Text to put in the box, e.g. a skill picked in the browser. */
	draft?: {text: string; id: number};
	/** A message for the footer; the next key press or a few seconds clear it. */
	toast?: Toast;
	onSubmit: (text: string) => void;
	onInterrupt: () => void;
	onExit: () => void;
};

export function Composer(props: ComposerProps) {
	const {columns, running} = props;
	const {rows: windowRows} = useWindowSize();
	const [, redraw] = useReducer((n: number) => n + 1, 0);
	const editor = useRef(new Editor()).current;
	const state = useRef({
		selected: 0,
		dismissed: false,
		historyIndex: -1,
		saved: '',
		escAt: 0,
		exitArmed: false,
		shortcuts: false,
		pastes: new Map<string, string>(),
		toastSeen: 0,
	}).current;
	const toast =
		props.toast && props.toast.id !== state.toastSeen
			? props.toast
			: undefined;
	useEffect(() => {
		if (!props.toast) return;
		const timer = setTimeout(() => {
			state.toastSeen = props.toast!.id;
			redraw();
		}, 6000);
		return () => clearTimeout(timer);
	}, [props.toast?.id]);
	// While Claude works, the border breathes between purple and pink.
	const {time} = useAnimation({interval: 80, isActive: running});
	const [files, setFiles] = useState<string[] | undefined>();
	const loading = useRef(false);
	const exitTimer = useRef<NodeJS.Timeout>(undefined);

	useEffect(() => {
		if (!props.draft) return;
		editor.set(props.draft.text);
		state.dismissed = true;
		redraw();
	}, [props.draft?.id]);
	useEffect(() => () => clearTimeout(exitTimer.current), []);

	const commandFzf = useMemo(
		() =>
			new Fzf<readonly MenuItem[]>(props.items, {
				selector: (item: MenuItem) => item.name,
				casing: 'case-insensitive',
			}),
		[props.items],
	);
	const fileFzf = useMemo(
		() =>
			files &&
			new Fzf<readonly string[]>(files, {
				limit: 60,
				casing: 'case-insensitive',
			}),
		[files],
	);

	const menu = (): Menu | undefined => {
		if (state.dismissed) return undefined;
		const slash = /^\/(\S*)$/.exec(editor.value);
		if (slash) {
			const query = slash[1]!;
			if (!query)
				return {
					type: 'command',
					entries: props.items.map(item => ({
						item,
						positions: new Set(),
					})),
				};
			const found: Entry<MenuItem>[] = commandFzf
				.find(query)
				.map(({item, positions}: Entry<MenuItem>) => ({
					item,
					positions,
				}));
			const q = query.toLowerCase();
			for (const item of props.items) {
				if (
					!found.some(e => e.item === item) &&
					item.description.toLowerCase().includes(q)
				)
					found.push({item, positions: new Set()});
			}
			return {type: 'command', entries: found};
		}
		const before = editor.value.slice(0, editor.cursor);
		const mention = /(?:^|\s)@([^\s@]*)$/.exec(before);
		if (mention) {
			if (!files) {
				if (!loading.current) {
					loading.current = true;
					void projectFiles(props.root).then(setFiles);
				}
				return {
					type: 'file',
					entries: [],
					from: before.length - mention[1]!.length - 1,
				};
			}
			const query = mention[1]!;
			const entries = query
				? fileFzf!
						.find(query)
						.map(({item, positions}: Entry<string>) => ({
							item,
							positions,
						}))
				: files
						.slice(0, 60)
						.map(item => ({item, positions: new Set<number>()}));
			return {
				type: 'file',
				entries,
				from: before.length - query.length - 1,
			};
		}
		return undefined;
	};

	const edited = () => {
		state.dismissed = false;
		state.historyIndex = -1;
		state.selected = 0;
		state.shortcuts = false;
	};

	const expand = (text: string) =>
		text.replace(PASTE, token => state.pastes.get(token) ?? token);

	const submit = () => {
		const text = expand(editor.value);
		if (!text.trim()) return;
		editor.set('');
		state.pastes.clear();
		edited();
		props.onSubmit(text);
	};

	const accept = (open: Menu, run: boolean) => {
		if (open.type === 'command') {
			const entry = open.entries[state.selected];
			if (!entry) return false;
			editor.set(`/${entry.item.name}${run ? '' : ' '}`);
			edited();
			if (run) submit();
			return true;
		}
		const entry = open.entries[state.selected];
		if (!entry) return false;
		editor.replace(open.from, editor.cursor, `@${entry.item} `);
		edited();
		return true;
	};

	const recall = (direction: 1 | -1) => {
		const next = state.historyIndex + direction;
		if (next < -1 || next >= props.history.length) return;
		if (state.historyIndex === -1) state.saved = editor.value;
		state.historyIndex = next;
		editor.set(next === -1 ? state.saved : props.history[next]!);
		state.dismissed = true;
	};

	const newline = () => {
		editor.insert('\n');
		edited();
	};

	useInput(
		(input, key) => {
			if (isTerminalReport(input)) return;
			const open = menu();
			if (key.ctrl && input === 'c') {
				if (running) props.onInterrupt();
				else if (editor.value) {
					editor.set('');
					state.pastes.clear();
					edited();
				} else if (state.exitArmed) return props.onExit();
				else {
					state.exitArmed = true;
					clearTimeout(exitTimer.current);
					exitTimer.current = setTimeout(() => {
						state.exitArmed = false;
						redraw();
					}, 2000);
				}
				return redraw();
			}
			state.exitArmed = false;
			if (key.ctrl && input === 'd') {
				if (!editor.value) return props.onExit();
				editor.delete();
				edited();
			} else if (key.return) {
				if (open?.entries.length) accept(open, open.type === 'command');
				else if (key.shift || key.meta) newline();
				else if (editor.value.slice(0, editor.cursor).endsWith('\\')) {
					editor.backspace();
					newline();
				} else submit();
			} else if (key.tab) {
				if (open?.entries.length) accept(open, false);
			} else if (key.escape) {
				if (open) state.dismissed = true;
				else if (state.shortcuts) state.shortcuts = false;
				else if (running) props.onInterrupt();
				else if (editor.value) {
					const now = Date.now();
					if (now - state.escAt < 900) {
						editor.set('');
						state.pastes.clear();
						edited();
						state.escAt = 0;
					} else state.escAt = now;
				}
			} else if (key.upArrow || key.downArrow) {
				const step = key.upArrow ? -1 : 1;
				if (open?.entries.length) {
					const n = open.entries.length;
					state.selected = (state.selected + step + n) % n;
				} else if (!editor.vertical(step)) recall(key.upArrow ? 1 : -1);
			} else if (key.leftArrow && (key.ctrl || key.meta))
				editor.wordLeft();
			else if (key.rightArrow && (key.ctrl || key.meta))
				editor.wordRight();
			else if (key.leftArrow) editor.left();
			else if (key.rightArrow) editor.right();
			else if (key.home || (key.ctrl && input === 'a')) editor.home();
			else if (key.end || (key.ctrl && input === 'e')) editor.end();
			else if (
				(key.ctrl && input === 'w') ||
				(key.meta && key.backspace)
			) {
				editor.deleteWord();
				edited();
			} else if (key.backspace) {
				editor.backspace();
				edited();
			} else if (key.delete) {
				editor.delete();
				edited();
			} else if (key.ctrl && input === 'u') {
				editor.killLeft();
				edited();
			} else if (key.ctrl && input === 'k') {
				editor.killRight();
				edited();
			} else if (key.meta && input === 'b') editor.wordLeft();
			else if (key.meta && input === 'f') editor.wordRight();
			else if (input === '?' && !editor.value && !key.ctrl && !key.meta) {
				state.shortcuts = !state.shortcuts;
			} else if (input && !key.ctrl && !key.meta) {
				editor.insert(input);
				edited();
			}
			if (!key.escape) state.escAt = 0;
			if (props.toast) state.toastSeen = props.toast.id;
			redraw();
		},
		{isActive: props.isActive},
	);

	usePaste(
		text => {
			const clean = text.replace(/\r\n?/g, '\n');
			const lines = clean.split('\n').length;
			if (lines > 3 || clean.length > 800) {
				const token = `[Pasted text #${state.pastes.size + 1} +${lines} ${lines === 1 ? 'line' : 'lines'}]`;
				state.pastes.set(token, clean);
				editor.insert(token);
			} else editor.insert(clean);
			edited();
			redraw();
		},
		{isActive: props.isActive},
	);

	// Text area: the box border, one cell of padding each side, and the prompt mark.
	const inner = Math.max(10, columns - 6);
	const {rows, cursor} = layout(editor.value, editor.cursor, inner);
	const open = menu();
	if (open)
		state.selected = Math.min(
			state.selected,
			Math.max(0, open.entries.length - 1),
		);

	const ref = useRef<DOMElement>(null);
	const metrics = useBoxMetrics(ref as never);
	const {setCursorPosition} = useCursor();
	// Set during render: Ink applies it when this frame is committed. The
	// cursor is placed on the whole screen, so add up where each parent sits.
	const at = origin(ref.current);
	setCursorPosition(
		props.isActive && metrics.hasMeasured
			? {
					x: at.x + 4 + (editor.value ? cursor.column : 0),
					y: at.y + 1 + (editor.value ? cursor.row : 0),
				}
			: undefined,
	);

	const placeholder = running
		? 'Type to queue a message for when Claude finishes'
		: 'Ask about this project, or type / for commands';

	return (
		<Box ref={ref} flexDirection="column" marginTop={1}>
			<Box
				borderStyle="round"
				borderColor={
					running
						? mix(
								hex.accent,
								hex.pink,
								(1 - Math.cos(time / 450)) / 2,
							)
						: hex.accent
				}
				paddingX={1}
			>
				<Text color={running ? hex.pink : hex.accent} bold>
					{sym.pointer}{' '}
				</Text>
				<Box flexDirection="column" flexGrow={1}>
					{editor.value ? (
						rows.map((row, i) => (
							<Text key={i} wrap="truncate-end">
								{paint(row.text, i === 0)}
							</Text>
						))
					) : (
						<Text color={hex.faint} wrap="truncate-end">
							{placeholder}
						</Text>
					)}
				</Box>
			</Box>
			{open ? (
				<MenuView
					rows={windowRows}
					menu={open}
					selected={state.selected}
					loading={!files && open.type === 'file'}
				/>
			) : state.shortcuts ? (
				<Shortcuts columns={columns} />
			) : (
				<Box paddingX={2} justifyContent="space-between" gap={2}>
					<Box flexShrink={0}>
						<Text>
							{toast ? (
								<Text
									color={
										toast.tone === 'error'
											? hex.pink
											: hex.mint
									}
								>
									{toast.tone === 'error'
										? sym.cross
										: sym.tick}{' '}
									{toast.text}
								</Text>
							) : state.exitArmed ? (
								<Text color={hex.yellow}>
									Press Ctrl+C again to exit
								</Text>
							) : state.escAt ? (
								<Text color={hex.yellow}>
									Esc again to clear
								</Text>
							) : running ? (
								<Text color={hex.faint}>
									<Text color={hex.muted}>esc</Text> interrupt
									· <Text color={hex.muted}>⏎</Text> queue
								</Text>
							) : (
								<Text color={hex.faint}>? for shortcuts</Text>
							)}
						</Text>
					</Box>
					{toast ? null : <Box flexShrink={1}>{props.status}</Box>}
				</Box>
			)}
		</Box>
	);
}

/** Colours the parts of the input that mean something: a /command, @files, pastes. */
function paint(text: string, first: boolean): string {
	if (!text) return ' ';
	let out = text.replace(PASTE, token =>
		chalk.hex(hex.muted).inverse(` ${token.slice(1, -1)} `),
	);
	out = out.replace(
		/(^|\s)(@[^\s]+)/g,
		(_, space: string, file: string) => space + chalk.hex(hex.code)(file),
	);
	if (first)
		out = out.replace(/^\/\S+/, command =>
			chalk.hex(hex.accent).bold(command),
		);
	return out;
}

function highlight(
	text: string,
	positions: Set<number>,
	base: (s: string) => string,
	hit: (s: string) => string,
): string {
	return Array.from(text)
		.map((char, i) => (positions.has(i) ? hit(char) : base(char)))
		.join('');
}

function MenuView({
	rows,
	menu,
	selected,
	loading,
}: {
	rows: number;
	menu: Menu;
	selected: number;
	loading: boolean;
}) {
	if (loading) return <Text color={hex.faint}>{'  '}Finding files…</Text>;
	if (!menu.entries.length)
		return (
			<Text color={hex.faint}>
				{'  '}
				{menu.type === 'command'
					? 'No matching commands or skills'
					: 'No matching files'}
			</Text>
		);
	// As many rows as the window can spare, between 5 and 10.
	const size = Math.max(5, Math.min(10, (rows || 24) - 14));
	const start = Math.min(
		Math.max(0, selected - size + 1),
		Math.max(0, menu.entries.length - size),
	);
	const shown = menu.entries.slice(start, start + size);
	const more = menu.entries.length - shown.length;
	const accent = chalk.hex(hex.accent);
	const yellow = chalk.hex(hex.yellow).bold;
	const nameWidth =
		menu.type === 'command'
			? Math.min(
					26,
					Math.max(...menu.entries.map(e => e.item.name.length + 1)) +
						3,
				)
			: 0;
	return (
		<Box flexDirection="column" paddingLeft={1}>
			{shown.map((entry, i) => {
				const focus = start + i === selected;
				const mark = (
					<Box width={2} flexShrink={0}>
						<Text color={hex.accent} bold>
							{focus ? sym.pointer : ' '}
						</Text>
					</Box>
				);
				if (menu.type === 'file') {
					const path = entry.item as string;
					const cut = path.lastIndexOf('/') + 1;
					const text = highlight(
						path,
						entry.positions,
						(c: string) => c,
						yellow,
					);
					return (
						<Box key={path}>
							{mark}
							<Text
								wrap="truncate-start"
								color={focus ? hex.white : hex.muted}
								bold={focus}
							>
								{cut && !entry.positions.size
									? chalk.hex(hex.faint)(path.slice(0, cut)) +
										path.slice(cut)
									: text}
							</Text>
						</Box>
					);
				}
				const item = entry.item as MenuItem;
				const name = highlight(
					`/${item.name}`,
					new Set([...entry.positions].map(p => p + 1)),
					focus
						? accent.bold
						: item.loaded
							? chalk.hex(hex.mint)
							: chalk.white,
					yellow,
				);
				return (
					<Box key={item.name}>
						{mark}
						<Box width={nameWidth} flexShrink={0}>
							<Text wrap="truncate-end">{name}</Text>
						</Box>
						<Box flexGrow={1} flexShrink={1}>
							<Text
								color={focus ? hex.white : hex.muted}
								wrap="truncate-end"
							>
								{item.description.replace(/\s+/g, ' ')}
							</Text>
						</Box>
						{item.skill && (
							<Box marginLeft={2} flexShrink={0}>
								<Text
									color={item.loaded ? hex.mint : hex.faint}
								>
									{item.loaded ? `${sym.on} loaded` : 'skill'}
								</Text>
							</Box>
						)}
					</Box>
				);
			})}
			<Text color={hex.faint} wrap="truncate-end">
				{'  '}
				{more ? `${more} more  ·  ` : ''}
				{unicode ? '↑↓' : 'up/down'} choose · ⏎{' '}
				{menu.type === 'command' ? 'run' : 'insert'} · tab complete ·
				esc close
			</Text>
		</Box>
	);
}

/** Where a box sits on the screen, from the last layout. */
function origin(node: DOMElement | null | undefined): {
	x: number;
	y: number;
} {
	let x = 0;
	let y = 0;
	for (let at = node; at?.yogaNode; at = at.parentNode) {
		x += at.yogaNode.getComputedLeft();
		y += at.yogaNode.getComputedTop();
	}
	return {x, y};
}

function Shortcuts({columns}: {columns: number}) {
	const half = Math.ceil(SHORTCUTS.length / 2);
	const twoColumns = columns >= 70;
	const cell = ([key, text]: [string, string]) => (
		<Text key={key}>
			<Text color={hex.code}>{key.padEnd(12)}</Text>
			<Text color={hex.muted}>{text}</Text>
		</Text>
	);
	return twoColumns ? (
		<Box paddingX={2} columnGap={6}>
			<Box flexDirection="column">
				{SHORTCUTS.slice(0, half).map(cell)}
			</Box>
			<Box flexDirection="column">{SHORTCUTS.slice(half).map(cell)}</Box>
		</Box>
	) : (
		<Box paddingX={2} flexDirection="column">
			{SHORTCUTS.map(cell)}
		</Box>
	);
}
