// The interactive session, full screen: the transcript scrolls in the space
// above, the composer stays at the bottom, and panels open in its place until
// Esc closes them. When the session ends the transcript is printed to the
// normal screen, so it stays in the terminal's scrollback.

import {
	Box,
	type DOMElement,
	Text,
	useApp,
	useBoxMetrics,
	useInput,
	useStdout,
	useWindowSize,
} from 'ink';
import {
	memo,
	type ReactNode,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from 'react';
import type {Agent, AgentEvent, RunResult} from '../agent.js';
import {splitStable} from '../markdown.js';
import type {Skill} from '../skills.js';
import {hex, sym} from '../theme.js';
import {
	Activity,
	COMMANDS,
	INDENTED,
	ItemView,
	PanelView,
	type WelcomeInfo,
} from './components.js';
import {Composer, type MenuItem} from './Composer.js';
import {Intro, introFits} from './Intro.js';
import {
	clock,
	contextTiers,
	headline,
	type Item,
	type ItemBody,
	type Live,
	newLive,
	type Panel,
	type Stats,
	type Toast,
	tokens,
} from './model.js';
import {SkillsBrowser} from './SkillsBrowser.js';
import {MOUSE_OFF, MOUSE_ON, wheel} from './terminal.js';

export type AppProps = {
	agent: Agent;
	subscribe: (listener: (event: AgentEvent) => void) => () => void;
	skills: Skill[];
	root: string;
	model: string;
	welcome: WelcomeInfo;
	catalog: string;
	explain: (error: unknown) => string;
	/** Play the introduction first. */
	intro?: boolean;
	/** Filled with the transcript, so it can be printed when the session ends. */
	session?: {items: Item[]};
};

const Row = memo(function Row({
	item,
	previous,
	columns,
	welcome,
}: {
	item: Item;
	previous?: Item['kind'];
	columns: number;
	welcome: WelcomeInfo;
}) {
	const indent = INDENTED.has(item.kind) ? 2 : 0;
	return (
		<Box paddingLeft={1 + indent} paddingRight={1} flexShrink={0}>
			<ItemView
				item={item}
				previous={previous}
				columns={columns - 2 - indent}
				welcome={welcome}
			/>
		</Box>
	);
});

export function Transcript({
	items,
	columns,
	welcome,
}: {
	items: Item[];
	columns: number;
	welcome: WelcomeInfo;
}) {
	return (
		<Box flexDirection="column" flexShrink={0}>
			{items.map((item, index) => (
				<Row
					key={item.id}
					item={item}
					previous={items[index - 1]?.kind}
					columns={columns}
					welcome={welcome}
				/>
			))}
		</Box>
	);
}

/**
 * The space above the composer. Content starts at the top and, once it is
 * longer than the space, the newest line sits at the bottom; `scroll` moves
 * the view back that many lines.
 */
function Viewport({
	scroll,
	onMeasure,
	children,
}: {
	scroll: number;
	onMeasure: (content: number, view: number) => void;
	children: ReactNode;
}) {
	const outer = useRef<DOMElement>(null);
	const inner = useRef<DOMElement>(null);
	const view = useBoxMetrics(outer);
	const content = useBoxMetrics(inner);
	useEffect(() => {
		if (view.hasMeasured && content.hasMeasured)
			onMeasure(content.height, view.height);
	}, [content.height, view.height, view.hasMeasured, content.hasMeasured]);
	return (
		<Box
			ref={outer}
			flexGrow={1}
			flexShrink={1}
			minHeight={0}
			flexDirection="column"
			justifyContent="flex-end"
			overflow="hidden"
		>
			<Box
				ref={inner}
				flexDirection="column"
				flexShrink={0}
				flexGrow={1}
				marginBottom={-scroll}
			>
				{children}
				<Box flexGrow={1} />
			</Box>
		</Box>
	);
}

export function App(props: AppProps) {
	const {agent, skills} = props;
	const {exit} = useApp();
	const {columns, rows: windowRows} = useWindowSize();
	// One row short of the window: a frame that fills it exactly makes Ink
	// clear and redraw the whole screen each time (always, on Windows), where
	// a shorter one only rewrites the lines that changed.
	const rows = Math.max(1, windowRows - 1);
	const {stdout, write} = useStdout();
	const [intro, setIntro] = useState(
		Boolean(props.intro) && introFits(columns, rows),
	);
	// Lines scrolled back from the newest, and the sizes that bound it.
	const [scroll, setScroll] = useState(0);
	const size = useRef({content: 0, view: 0});
	const maxScroll = () =>
		Math.max(0, size.current.content - size.current.view);
	const scrollBy = (lines: number) =>
		setScroll(n => Math.max(0, Math.min(maxScroll(), n + lines)));
	const measured = useCallback((content: number, view: number) => {
		const grew = content - size.current.content;
		size.current = {content, view};
		// Reading back up the transcript: new lines arrive below without moving the view.
		setScroll(n =>
			Math.max(0, Math.min(Math.max(0, content - view), n && n + grew)),
		);
	}, []);
	// The wheel scrolls the transcript, not the terminal.
	useEffect(() => {
		if (!stdout.isTTY) return;
		write(MOUSE_ON);
		return () => write(MOUSE_OFF);
	}, []);
	// A resize can leave pieces of the old frame on screen. Once it settles
	// and the new layout is drawn, clear the screen: Ink's write() then draws
	// the whole frame again.
	const [repaint, setRepaint] = useState(0);
	useEffect(() => {
		if (!stdout.isTTY) return;
		let timer: NodeJS.Timeout | undefined;
		const onResize = () => {
			clearTimeout(timer);
			timer = setTimeout(() => setRepaint(n => n + 1), 120);
		};
		stdout.on('resize', onResize);
		return () => {
			clearTimeout(timer);
			stdout.off('resize', onResize);
		};
	}, []);
	useEffect(() => {
		if (!repaint) return;
		const timer = setTimeout(() => write('\x1b[2J\x1b[H'), 40);
		return () => clearTimeout(timer);
	}, [repaint]);
	useInput(
		(input, key) => {
			const page = Math.max(1, size.current.view - 2);
			const turn = wheel(input);
			if (turn) scrollBy(-3 * turn);
			else if (key.pageUp) scrollBy(page);
			else if (key.pageDown) scrollBy(-page);
		},
		{isActive: !intro},
	);
	const ids = useRef(1);
	const [items, setItems] = useState<Item[]>([{id: 0, kind: 'welcome'}]);
	const [running, setRunning] = useState(false);
	const [queue, setQueue] = useState<string[]>([]);
	const [browsing, setBrowsing] = useState(false);
	const [panel, setPanel] = useState<Panel>();
	const [toast, setToast] = useState<Toast>();
	const [active, setActive] = useState<string[]>(agent.activeSkills);
	const [draft, setDraft] = useState<{text: string; id: number}>();
	const [quitting, setQuitting] = useState(false);
	const [contextTokens, setContextTokens] = useState(0);
	const history = useRef<string[]>([]).current;
	const live = useRef<Live>(newLive());
	const controller = useRef<AbortController>(undefined);
	const stats = useRef<Stats>({
		started: performance.now(),
		requests: 0,
		toolCalls: 0,
		input: 0,
		output: 0,
		skills: new Set(),
	}).current;

	const push = useCallback((...bodies: ItemBody[]) => {
		setItems(previous => {
			const next = [...previous];
			for (const body of bodies) {
				const last = next.at(-1);
				// A streamed answer arrives in pieces; drawing them as one document
				// keeps lists, their numbers and code blocks inside them intact.
				if (body.kind === 'markdown' && last?.kind === 'markdown')
					next[next.length - 1] = {
						...last,
						text: last.text + body.text,
					};
				else next.push({...body, id: ids.current++} as Item);
			}
			return next;
		});
	}, []);

	// Agent events update the live state; finished pieces go to the transcript for good.
	useEffect(
		() =>
			props.subscribe(event => {
				const now = live.current;
				const endThought = () => {
					if (now.phase !== 'thinking') return;
					push({
						kind: 'thought',
						headline: headline(now.thinking),
						seconds: (performance.now() - now.thinkStarted) / 1000,
					});
					now.thinking = '';
					now.phase = 'waiting';
				};
				const flush = () => {
					if (now.text.trim())
						push({kind: 'markdown', text: now.text});
					now.text = '';
				};
				switch (event.type) {
					case 'request':
						stats.requests++;
						now.phase = 'waiting';
						now.turnText = '';
						break;
					case 'thinking':
						if (now.phase !== 'thinking') {
							now.phase = 'thinking';
							now.thinkStarted = performance.now();
							now.thinking = '';
						}
						now.thinking += event.delta;
						now.outputChars += event.delta.length;
						break;
					case 'text': {
						endThought();
						now.phase = 'writing';
						now.text += event.delta;
						now.turnText += event.delta;
						now.outputChars += event.delta.length;
						const [stable, rest] = splitStable(now.text);
						if (stable) {
							push({kind: 'markdown', text: stable});
							now.text = rest;
						}
						break;
					}
					case 'narration':
						endThought();
						flush();
						break;
					case 'tool':
						endThought();
						flush();
						push({kind: 'tool', event});
						stats.toolCalls++;
						if (event.kind === 'skill' && !event.error) {
							stats.skills.add(event.target);
							setActive(agent.activeSkills);
						}
						now.phase = 'tool';
						now.label = 'Working through the project';
						break;
				}
			}),
		[],
	);

	const finish = (result: RunResult, before: string[]) => {
		const now = live.current;
		if (now.phase === 'thinking') {
			push({
				kind: 'thought',
				headline: headline(now.thinking),
				seconds: (performance.now() - now.thinkStarted) / 1000,
			});
		}
		const streamed = now.turnText.trim();
		const answer = result.answer.trim();
		if (now.text.trim()) push({kind: 'markdown', text: now.text});
		// Text the stream never carried: a refusal note, or the cut-off warning.
		if (!streamed && answer) push({kind: 'markdown', text: answer});
		else if (answer.startsWith(streamed) && answer.length > streamed.length)
			push({
				kind: 'markdown',
				text: answer.slice(streamed.length).trim(),
			});
		now.text = '';
		stats.input += result.usage.input;
		stats.output += result.usage.output;
		push({
			kind: 'summary',
			loaded: agent.activeSkills.filter(name => !before.includes(name)),
			kept: before,
			waiting: skills.length - agent.activeSkills.length,
			toolCalls: result.toolCalls,
			tokens: result.usage.input + result.usage.output,
			seconds: (performance.now() - now.started) / 1000,
		});
	};

	const run = async (prompt: string, skill?: Skill) => {
		const abort = new AbortController();
		controller.current = abort;
		live.current = newLive();
		setRunning(true);
		try {
			const before = [...agent.activeSkills];
			finish(
				await agent.run(prompt, {skill, signal: abort.signal}),
				before,
			);
		} catch (error) {
			const now = live.current;
			if (now.text.trim()) push({kind: 'markdown', text: now.text});
			if (abort.signal.aborted) push({kind: 'interrupted'});
			else
				push({
					kind: 'notice',
					tone: 'error',
					text: props.explain(error),
				});
		} finally {
			controller.current = undefined;
			setContextTokens(agent.contextTokens);
			setActive(agent.activeSkills);
			setRunning(false);
		}
	};

	const notify = (tone: Toast['tone'], text: string) =>
		setToast({tone, text, id: Date.now()});

	const dispatch = async (text: string) => {
		const input = text.trim();
		const command = input.split(/\s+/, 1)[0]!;
		if (!input.startsWith('/')) {
			push({kind: 'user', text, time: clock()}, {kind: 'claude'});
			return run(text);
		}
		switch (command) {
			case '/exit':
			case '/quit':
				return quit();
			case '/clear':
				// A fresh screen for a fresh conversation, like other terminal agents.
				agent.reset();
				setActive([]);
				setContextTokens(0);
				setScroll(0);
				setItems([{id: ids.current++, kind: 'welcome'}]);
				return notify(
					'info',
					'New conversation. Claude only has the skill catalog again.',
				);
			case '/help':
				return setPanel({kind: 'help'});
			case '/intro':
				if (introFits(columns, rows)) return setIntro(true);
				return notify(
					'error',
					'The intro needs a bigger window. Make it larger and try again.',
				);
			case '/skills':
				return setBrowsing(true);
			case '/context':
				return setPanel({
					kind: 'context',
					tiers: await contextTiers({
						system: agent.systemText,
						catalog: props.catalog,
						skills,
						active: agent.activeSkills,
						resources: agent.openedResources,
					}),
					conversation: agent.contextTokens,
				});
		}
		const skill = skills.find(s => command === `/${s.name}`);
		if (!skill)
			return notify(
				'error',
				`Unknown command ${command}. Type / to see the commands and skills.`,
			);
		push({kind: 'user', text, time: clock()}, {kind: 'claude'});
		return run(input.slice(command.length).trim(), skill);
	};

	const submit = (text: string) => {
		setScroll(0);
		if (history[0] !== text) history.unshift(text);
		if (running) setQueue(q => [...q, text]);
		else void dispatch(text);
	};

	// Queued messages go out one at a time, as each run finishes.
	useEffect(() => {
		if (props.session) props.session.items = items;
	}, [items]);

	useEffect(() => {
		if (running || !queue.length || quitting) return;
		const [next, ...rest] = queue;
		setQueue(rest);
		void dispatch(next!);
	}, [running, queue, quitting]);

	const quit = () => {
		controller.current?.abort();
		push({kind: 'goodbye', stats, model: props.welcome.model});
		setQuitting(true);
	};
	useEffect(() => {
		if (!quitting) return;
		const timer = setTimeout(() => exit(), 60);
		return () => clearTimeout(timer);
	}, [quitting]);

	// The window title follows the session, like other terminal agents.
	useEffect(() => {
		const dir = props.welcome.dir.split(/[\\/]/).at(-1);
		const title = running
			? `${sym.thought} mini-agent · working`
			: `mini-agent · ${dir}`;
		if (process.stdout.isTTY) process.stdout.write(`\x1b]0;${title}\x07`);
	}, [running]);

	const menuItems: MenuItem[] = useMemo(
		() => [
			...COMMANDS,
			...skills.map(skill => ({
				name: skill.name,
				description: skill.description,
				skill: true,
				loaded: active.includes(skill.name),
			})),
		],
		[skills, active],
	);

	const dot = <Text color={hex.faint}>{'  ·  '}</Text>;
	const status = (
		<Text wrap="truncate-start">
			{skills.map(skill => (
				<Text
					key={skill.name}
					color={active.includes(skill.name) ? hex.mint : hex.faint}
				>
					{active.includes(skill.name) ? sym.on : sym.off}
				</Text>
			))}
			{active.length ? (
				<Text color={hex.mint} bold>
					{'  '}
					{active.join(', ')}
				</Text>
			) : null}
			{columns >= 72 ? (
				<>
					{skills.length || active.length ? dot : null}
					<Text color={hex.accent}>{props.welcome.model}</Text>
				</>
			) : null}
			{columns >= 96 && props.welcome.branch ? (
				<>
					{dot}
					<Text color={hex.orange}>{props.welcome.branch}</Text>
				</>
			) : null}
			{contextTokens ? (
				<>
					{dot}
					<Text color={hex.code}>{tokens(contextTokens)}</Text>
					<Text color={hex.faint}> ctx</Text>
				</>
			) : null}
		</Text>
	);

	if (intro)
		return (
			<Intro
				columns={columns}
				rows={rows}
				skills={skills.map(skill => skill.name)}
				onDone={() => setIntro(false)}
			/>
		);

	const offset = Math.min(scroll, maxScroll());
	return (
		<Box flexDirection="column" width={columns} height={rows}>
			<Viewport scroll={offset} onMeasure={measured}>
				<Transcript
					items={items}
					columns={columns}
					welcome={props.welcome}
				/>
				{running && !quitting && (
					<Box paddingLeft={3} paddingRight={1} flexShrink={0}>
						<Activity
							live={live.current}
							queue={queue}
							columns={columns - 4}
						/>
					</Box>
				)}
			</Viewport>
			{!quitting && (
				<Box flexDirection="column" paddingX={1} flexShrink={0}>
					{offset > 0 && (
						<Box justifyContent="center">
							<Text backgroundColor={hex.panel} color={hex.white}>
								{' '}
								<Text color={hex.accent} bold>
									{sym.down}
								</Text>{' '}
								{offset} more {offset === 1 ? 'line' : 'lines'}{' '}
								below
								<Text color={hex.muted}>
									{' '}
									· PgDn or the wheel{' '}
								</Text>
							</Text>
						</Box>
					)}
					{panel ? (
						<PanelView
							panel={panel}
							columns={columns - 2}
							onClose={() => setPanel(undefined)}
						/>
					) : browsing ? (
						<SkillsBrowser
							skills={skills}
							active={active}
							root={props.root}
							columns={columns - 2}
							onClose={() => setBrowsing(false)}
							onPick={name => {
								setBrowsing(false);
								setDraft({text: `/${name} `, id: Date.now()});
							}}
						/>
					) : (
						<Composer
							items={menuItems}
							root={props.root}
							running={running}
							history={history}
							status={status}
							columns={columns - 2}
							isActive
							draft={draft}
							toast={toast}
							onSubmit={submit}
							onInterrupt={() => controller.current?.abort()}
							onExit={quit}
						/>
					)}
				</Box>
			)}
		</Box>
	);
}
