// The interactive session. Finished output goes to <Static> once and stays in
// the terminal's scrollback; only the live run and the composer redraw.

import {Box, Static, Text, useApp, useStdout, useWindowSize} from 'ink';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import type {Agent, AgentEvent, RunResult} from '../agent.js';
import {splitStable} from '../markdown.js';
import type {Skill} from '../skills.js';
import {hex, sym} from '../theme.js';
import {Activity, COMMANDS, ItemView, type WelcomeInfo} from './components.js';
import {Composer, type MenuItem} from './Composer.js';
import {
	contextTiers,
	headline,
	type Item,
	type ItemBody,
	type Live,
	newLive,
	type Stats,
	tokens,
} from './model.js';
import {SkillsBrowser} from './SkillsBrowser.js';

export type AppProps = {
	agent: Agent;
	subscribe: (listener: (event: AgentEvent) => void) => () => void;
	skills: Skill[];
	root: string;
	model: string;
	welcome: WelcomeInfo;
	catalog: string;
	explain: (error: unknown) => string;
};

export function App(props: AppProps) {
	const {agent, skills} = props;
	const {exit} = useApp();
	const {columns} = useWindowSize();
	const {stdout, write} = useStdout();
	// After the window changes width the terminal has re-wrapped everything on
	// screen its own way. Once the resizing stops, clear it and print the
	// transcript again at the new width, so nothing is left broken or doubled.
	const [epoch, setEpoch] = useState(0);
	useEffect(() => {
		if (!stdout.isTTY) return;
		let width = stdout.columns;
		let timer: NodeJS.Timeout | undefined;
		const onResize = () => {
			clearTimeout(timer);
			timer = setTimeout(() => {
				if (stdout.columns === width) return;
				width = stdout.columns;
				write('\x1b[2J\x1b[3J\x1b[H');
				setEpoch(n => n + 1);
			}, 150);
		};
		stdout.on('resize', onResize);
		return () => {
			clearTimeout(timer);
			stdout.off('resize', onResize);
		};
	}, [stdout, write]);
	const ids = useRef(1);
	const [items, setItems] = useState<Item[]>([{id: 0, kind: 'welcome'}]);
	const [running, setRunning] = useState(false);
	const [queue, setQueue] = useState<string[]>([]);
	const [browsing, setBrowsing] = useState(false);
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
		setItems(previous => [
			...previous,
			...bodies.map(body => ({...body, id: ids.current++}) as Item),
		]);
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

	const finish = (result: RunResult) => {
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
			loaded: agent.activeSkills,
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
			finish(await agent.run(prompt, {skill, signal: abort.signal}));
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

	const dispatch = async (text: string) => {
		const input = text.trim();
		const command = input.split(/\s+/, 1)[0]!;
		if (!input.startsWith('/')) {
			push({kind: 'user', text});
			return run(text);
		}
		switch (command) {
			case '/exit':
			case '/quit':
				return quit();
			case '/clear':
				agent.reset();
				setActive([]);
				setContextTokens(0);
				return push({kind: 'divider', text: 'new conversation'});
			case '/help':
				return push({kind: 'user', text: input}, {kind: 'help'});
			case '/skills':
				return setBrowsing(true);
			case '/context': {
				const tiers = await contextTiers({
					system: agent.systemText,
					catalog: props.catalog,
					skills,
					active: agent.activeSkills,
					resources: agent.openedResources,
				});
				return push(
					{kind: 'user', text: input},
					{
						kind: 'context',
						tiers,
						total: tiers.reduce((n, t) => n + t.tokens, 0),
						conversation: agent.contextTokens,
					},
				);
			}
		}
		const skill = skills.find(s => command === `/${s.name}`);
		if (!skill) {
			return push({
				kind: 'notice',
				tone: 'error',
				text: `Unknown command ${command}. Type / to see the commands and skills.`,
			});
		}
		push({kind: 'user', text});
		return run(input.slice(command.length).trim(), skill);
	};

	const submit = (text: string) => {
		if (history[0] !== text) history.unshift(text);
		if (running) setQueue(q => [...q, text]);
		else void dispatch(text);
	};

	// Queued messages go out one at a time, as each run finishes.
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
			<Text color={hex.faint}>
				{skills.length ? '  ' : ''}
				{active.length ? (
					<Text color={hex.mint}>{active.join(', ')}</Text>
				) : null}
				{[
					active.length ? ' ' : '',
					columns >= 72 ? props.welcome.model : '',
					columns >= 96 ? (props.welcome.branch ?? '') : '',
					contextTokens ? `${tokens(contextTokens)} ctx` : '',
				]
					.filter(Boolean)
					.join('  ·  ')}
			</Text>
		</Text>
	);

	return (
		<>
			<Static key={epoch} items={items}>
				{item => (
					<Box key={item.id} paddingX={1}>
						<ItemView
							item={item}
							columns={columns - 2}
							welcome={props.welcome}
						/>
					</Box>
				)}
			</Static>
			{!quitting && (
				<Box flexDirection="column" paddingX={1}>
					{running && (
						<Activity
							live={live.current}
							queue={queue}
							columns={columns - 2}
						/>
					)}
					{browsing ? (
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
					) : null}
					{!browsing && (
						<Composer
							items={menuItems}
							root={props.root}
							running={running}
							history={history}
							status={status}
							columns={columns - 2}
							isActive={!browsing}
							draft={draft}
							onSubmit={submit}
							onInterrupt={() => controller.current?.abort()}
							onExit={quit}
						/>
					)}
				</Box>
			)}
		</>
	);
}
