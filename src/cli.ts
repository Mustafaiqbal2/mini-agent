#!/usr/bin/env node
// mini-agent: a small coding agent for the terminal, on Claude Sonnet, that
// implements Agent Skills. Run it in a project; its skills live in .skills/.

import {existsSync} from 'node:fs';
import {realpath, stat} from 'node:fs/promises';
import {createInterface} from 'node:readline/promises';
import * as ClaudeError from '@anthropic-ai/sdk/core/error';
import meowHelp from 'cli-meow-help';
import meow from 'meow';
import {Agent, DEFAULT_MODEL, systemPrompt} from './agent.js';
import {discoverSkills, skillCatalog, type Skill} from './skills.js';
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
	skills: {
		type: 'boolean',
		default: false,
		desc: 'List the skills found and any problems with them, then exit',
	},
	help: {type: 'boolean', shortFlag: 'h', desc: 'Show this help'},
	version: {type: 'boolean', shortFlag: 'v', desc: 'Show the version'},
} as const;

const help = meowHelp({
	name: 'mini-agent',
	desc: 'A small coding agent for your terminal, on Claude Sonnet, with Agent Skills.',
	commands: {
		'"<question>"': {desc: 'Ask one question and exit (same as -p)'},
		'"/<skill> …"': {desc: 'Run a skill yourself, e.g. "/welcome-me"'},
		'"/context"': {desc: 'Show what Claude has in context, tier by tier'},
		'(none)': {desc: 'Start an interactive session'},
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
	const lines = question ? [question] : session(found.skills, root, agent);
	for await (const line of lines) {
		const input = line.trim();
		if (!input) continue;
		const command = input.split(/\s+/, 1)[0]!;
		if (command === '/exit' || command === '/quit') break;
		if (command === '/skills' || command === '/help') {
			ui.printSkills(found, root, agent.activeSkills);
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
				`Unknown command ${command}. Use /skills to list available skills.`,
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

async function* session(
	skills: Skill[],
	root: string,
	agent: Agent,
): AsyncGenerator<string> {
	if (!process.stdin.isTTY) {
		yield* createInterface({input: process.stdin, crlfDelay: Infinity});
		return;
	}
	// On Windows, Esc in the picker can leave a pending console read at shutdown.
	// Let Node drain stdout and stderr before explicitly closing the process.
	if (process.platform === 'win32')
		process.once('beforeExit', code => process.exit(code));

	const history: string[] = [];
	const commands = [
		'/skills',
		'/context',
		'/clear',
		'/help',
		'/exit',
		...skills.map(s => `/${s.name}`),
	];
	let draft = '';
	while (true) {
		const line = await readLine(history, commands, draft);
		if (line === undefined) return;
		draft = '';
		if (
			process.stderr.isTTY &&
			skills.length &&
			process.env.TERM !== 'dumb' &&
			['/', '/skills'].includes(line.trim())
		) {
			draft = await ui.pickSkill(skills, root, agent.activeSkills);
			continue;
		}
		yield line;
	}
}

/** Reads one line, with history and Tab completion of /commands. Ctrl+C or Ctrl+D ends the session. */
async function readLine(
	history: string[],
	commands: string[],
	draft: string,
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
		const question = rl.question(ui.prompt());
		if (draft) rl.write(draft);
		const line = await question;
		if (line.trim()) history.unshift(line);
		return line;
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

function explain(error: unknown): string {
	if (error instanceof ClaudeError.CredentialsError) {
		return 'No Claude credentials found. Set ANTHROPIC_API_KEY, or run `ant auth login`.';
	}
	if (error instanceof ClaudeError.AuthenticationError) {
		return 'Claude rejected the credentials. Check ANTHROPIC_API_KEY.';
	}
	if (error instanceof ClaudeError.RateLimitError) {
		return 'The Claude API is rate limiting these requests. Try again in a moment.';
	}
	if (error instanceof ClaudeError.APIConnectionError) {
		return 'Could not reach the Claude API. Check your connection.';
	}
	if (error instanceof ClaudeError.APIError) {
		return `Claude API error ${error.status ?? ''}: ${error.apiMessage ?? error.message}`;
	}
	return error instanceof Error ? error.message : String(error);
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
