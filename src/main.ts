// The command line: flags, one-shot questions, piped input, and the
// interactive app when both ends are a terminal.

import {existsSync} from 'node:fs';
import {realpath, stat} from 'node:fs/promises';
import {createInterface} from 'node:readline/promises';
import meowHelp from 'cli-meow-help';
import meow from 'meow';
import {Agent, type AgentEvent, DEFAULT_MODEL, systemPrompt} from './agent.js';
import {explain} from './errors.js';
import {discoverSkills, shortPath, skillCatalog, type Skill} from './skills.js';
import * as ui from './ui.js';

const flags = {
	print: {
		type: 'string',
		shortFlag: 'p',
		desc: 'Ask one question, print the answer and exit',
	},
	model: {
		type: 'string',
		shortFlag: 'm',
		desc: `Claude model to use (default: ${DEFAULT_MODEL})`,
	},
	cwd: {
		type: 'string',
		shortFlag: 'C',
		desc: 'Project folder to work in (default: the current folder)',
	},
	quiet: {
		type: 'boolean',
		shortFlag: 'q',
		default: false,
		desc: 'Print only the answer',
	},
	intro: {
		type: 'boolean',
		default: true,
		desc: 'Play the short introduction when the session starts (--no-intro to skip)',
	},
	skills: {
		type: 'boolean',
		default: false,
		desc: 'List the skills found and any problems with them, then exit',
	},
	help: {type: 'boolean', shortFlag: 'h', desc: 'Show this help'},
	version: {type: 'boolean', shortFlag: 'v', desc: 'Show the version'},
} as const;

/** Built-in commands, listed in the / menu before the skills. */
const COMMANDS = [
	{name: 'skills', description: 'Browse the skills and see which are loaded'},
	{
		name: 'context',
		description: 'Show what Claude has in context, tier by tier',
	},
	{name: 'clear', description: 'Start a new conversation'},
	{name: 'intro', description: 'Play the introduction again'},
	{name: 'help', description: 'Show commands, skills and keys'},
	{name: 'exit', description: 'Quit'},
];

const help = meowHelp({
	name: 'mini-agent',
	desc: 'A small coding agent for your terminal, on Claude Sonnet, with Agent Skills.',
	commands: {
		'"<question>"': {desc: 'Ask one question and exit (same as -p)'},
		'"/<skill> …"': {desc: 'Run a skill yourself, e.g. "/welcome-me"'},
		'"/context"': {desc: 'Show what Claude has in context, tier by tier'},
		'(none)': {
			desc: 'Start an interactive session. Type / for commands and skills',
		},
	},
	flags,
	defaults: false,
	header: undefined,
	footer: [
		'Examples:',
		'  $ mini-agent "new to this project what should i do"',
		'  $ mini-agent -p "write a changelog for the recent commits"',
		'  $ mini-agent "/welcome-me"',
	].join('\n'),
});

async function main(): Promise<number> {
	const cli = meow(help, {
		importMeta: import.meta,
		flags,
		description: false,
		allowUnknownFlags: false,
	});
	const {
		cwd = process.cwd(),
		quiet,
		print,
		model = process.env.MINI_AGENT_MODEL || DEFAULT_MODEL,
	} = cli.flags;
	if (cli.flags.help) cli.showHelp(0);
	if (cli.flags.version) cli.showVersion();
	if (!model.trim()) throw new Error('--model needs a model name.');
	if (print !== undefined && !print.trim())
		throw new Error('--print needs a question.');

	const root = cwd && (await realpath(cwd).catch(() => undefined));
	if (!root || !(await stat(root)).isDirectory()) {
		throw new Error(`Cannot open project folder "${cwd}". Check --cwd.`);
	}
	const found = await discoverSkills(root);
	const question = [print, ...cli.input]
		.map(arg => arg && fromGitBash(arg))
		.join(' ')
		.trim();
	if (cli.flags.skills || question === '/skills') {
		ui.diagnostics(found, root);
		ui.printSkills(found, root);
		return 0;
	}
	if (question === '/help') {
		ui.printHelp(COMMANDS, found.skills);
		return 0;
	}
	const catalog = found.skills.length ? skillCatalog(found.skills, root) : '';
	if (question === '/context') {
		await ui.printContext({
			system: systemPrompt(root, found.skills),
			catalog,
			skills: found.skills,
			active: [],
			resources: [],
		});
		return 0;
	}

	// A terminal on both ends gets the full interactive app.
	const app =
		!question &&
		!quiet &&
		Boolean(process.stdin.isTTY && process.stdout.isTTY) &&
		process.env.TERM !== 'dumb';
	if (app) {
		// The SDK loads while the first frame is drawn; the first question waits for it if needed.
		let loadClient = () => {};
		const client = new Promise<import('@anthropic-ai/sdk').default>(
			(resolve, reject) => {
				loadClient = () =>
					void import('@anthropic-ai/sdk').then(
						({default: Anthropic}) => resolve(new Anthropic()),
						reject,
					);
			},
		);
		// A failed load is reported by the first request that needs the client.
		client.catch(() => {});
		const view = await import('./app/index.js');
		const listeners = new Set<(event: AgentEvent) => void>();
		const agent = new Agent({
			client,
			root,
			skills: found.skills,
			model,
			onEvent: event => listeners.forEach(listener => listener(event)),
		});
		await view.startApp(
			{
				agent,
				subscribe: listener => {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
				skills: found.skills,
				root,
				model,
				catalog,
				explain,
				intro: cli.flags.intro && !process.env['MINI_AGENT_NO_INTRO'],
				welcome: {
					version: cli.pkg.version ?? '',
					model: ui.modelName(model),
					skills: found.skills,
					dir: view.tildify(root),
					branch: view.gitBranch(root),
					diagnostics: found.diagnostics.map(d => ({
						...d,
						location: shortPath(d.location, root),
					})),
				},
			},
			loadClient,
		);
		// Nothing else should keep the process open once the session ends.
		setImmediate(() => process.exit(0));
		return 0;
	}

	const interactive = !question && Boolean(process.stdin.isTTY);
	if (!quiet) {
		ui.banner({
			version: cli.pkg.version ?? '',
			model,
			skills: found.skills.length,
			root,
			interactive,
		});
		ui.diagnostics(found, root);
	}
	if (
		!question &&
		!process.stdin.isTTY &&
		process.env.TERM_PROGRAM === 'mintty'
	) {
		ui.note(
			"Git Bash's window gives Node no console, so there is no interactive prompt here. Run `winpty node dist/cli.js`, or use Windows Terminal. Reading lines from stdin instead.",
		);
	}

	// Local commands such as --help and --skills need neither the SDK nor credentials.
	const {default: Anthropic} = await import('@anthropic-ai/sdk');
	let view: ui.RunView | undefined;
	const agent = new Agent({
		client: new Anthropic(),
		root,
		skills: found.skills,
		model,
		onEvent: event => view?.handle(event),
	});

	// One command path for arguments, piped lines and the interactive prompt.
	const lines = question ? [question] : session(found.skills);
	for await (const line of lines) {
		const input = line.trim();
		if (!input) continue;
		const command = input.split(/\s+/, 1)[0]!;
		if (command === '/exit' || command === '/quit') break;
		if (command === '/skills') {
			ui.printSkills(found, root, agent.activeSkills);
			continue;
		}
		if (command === '/help') {
			ui.printHelp(COMMANDS, found.skills);
			continue;
		}
		if (command === '/context') {
			await ui.printContext({
				system: agent.systemText,
				catalog,
				skills: found.skills,
				active: agent.activeSkills,
				resources: agent.openedResources,
			});
			continue;
		}
		if (command === '/clear') {
			agent.reset();
			if (!quiet) ui.note('Started a new conversation.');
			continue;
		}

		const skill = found.skills.find(s => command === `/${s.name}`);
		if (command.startsWith('/') && !skill) {
			ui.error(
				`Unknown command ${command}. Type / to see the commands and skills.`,
			);
			if (!interactive) return 1;
			continue;
		}
		const prompt = skill ? input.slice(command.length).trim() : input;
		const controller = new AbortController();
		const stop = () => controller.abort();
		process.on('SIGINT', stop);
		view = new ui.RunView(quiet, found.skills, agent.activeSkills);
		try {
			await view.done(
				await agent.run(prompt, {skill, signal: controller.signal}),
			);
		} catch (error) {
			await view.fail(
				controller.signal.aborted ? 'Stopped.' : explain(error),
			);
			if (!interactive) return 1;
		} finally {
			process.off('SIGINT', stop);
			view = undefined;
		}
		if (interactive && !quiet) process.stderr.write('\n');
	}
	return 0;
}

/** Lines from a pipe, or a plain prompt when the terminal cannot run the app. */
async function* session(skills: Skill[]): AsyncGenerator<string> {
	if (!process.stdin.isTTY) {
		yield* createInterface({input: process.stdin, crlfDelay: Infinity});
		return;
	}
	// On Windows, a console read left pending at shutdown can keep the process open.
	// Let Node drain stdout and stderr before explicitly closing the process.
	if (process.platform === 'win32')
		process.once('beforeExit', code => process.exit(code));

	const history: string[] = [];
	const commands = [
		...COMMANDS.map(c => `/${c.name}`),
		...skills.map(s => `/${s.name}`),
	];
	while (true) {
		const line = await readLine(history, commands);
		if (line === undefined) return;
		if (line.trim() && history[0] !== line) history.unshift(line);
		yield line;
	}
}

/** A plain prompt for terminals that cannot draw the input box. Tab completes /commands. */
async function readLine(
	history: string[],
	commands: string[],
): Promise<string | undefined> {
	const rl = createInterface({
		input: process.stdin,
		output: process.stderr,
		history: [...history],
		completer: (line: string): [string[], string] => [
			line.startsWith('/')
				? commands.filter(c => c.startsWith(line))
				: [],
			line,
		],
	});
	rl.on('SIGINT', () => rl.close());
	try {
		return await rl.question(ui.prompt());
	} catch {
		return undefined;
	} finally {
		rl.close();
	}
}

/**
 * Git Bash rewrites an argument like "/context" into "C:/Program Files/Git/context"
 * before Node sees it. Turn our own slash commands back into what was typed.
 */
function fromGitBash(arg: string): string {
	if (process.platform !== 'win32' || !process.env.MSYSTEM) return arg;
	const slashes = (text: string) => text.replaceAll('\\', '/');
	const roots = [process.env.EXEPATH, 'C:/Program Files/Git']
		.filter((dir): dir is string => Boolean(dir))
		.map(dir => slashes(dir).replace(/\/(?:usr\/)?bin\/?$/i, ''))
		.filter(dir => existsSync(`${dir}/usr/bin`));
	const typed = slashes(arg);
	for (const root of roots) {
		const prefix = `${root}/`.toLowerCase();
		if (!typed.toLowerCase().startsWith(prefix)) continue;
		const rest = arg.slice(prefix.length);
		// One word, then the end or a space: a command, not a path into the Git folder.
		if (/^[\w-]+(?:\s|$)/.test(rest)) return `/${rest}`;
	}
	return arg;
}

main().then(
	code => {
		process.exitCode = code;
	},
	error => {
		ui.error(explain(error));
		process.exitCode = 1;
	},
);
