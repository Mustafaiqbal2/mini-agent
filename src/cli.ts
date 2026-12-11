#!/usr/bin/env node
// mini-agent: a small coding agent for the terminal, on Claude Sonnet, that
// implements Agent Skills. Run it in a project; its skills live in .skills/.

import path from 'node:path';
import {createInterface} from 'node:readline/promises';
import {text} from 'node:stream/consumers';
import Anthropic from '@anthropic-ai/sdk';
import meowHelp from 'cli-meow-help';
import meow from 'meow';
import {Agent, DEFAULT_MODEL} from './agent.js';
import {discoverSkills, type Skill, type SkillSet} from './skills.js';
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
		default: process.env.MINI_AGENT_MODEL ?? DEFAULT_MODEL,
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
} as const;

const cli = meow(
	meowHelp({
		name: 'mini-agent',
		desc: 'A small coding agent for your terminal, on Claude Sonnet, with Agent Skills.',
		commands: {
			'"<question>"': {desc: 'Ask one question and exit (same as -p)'},
			'"/<skill> …"': {desc: 'Run a skill yourself, e.g. "/welcome-me"'},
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
	}),
	{importMeta: import.meta, flags, description: false},
);

async function main(): Promise<number> {
	const root = path.resolve(cli.flags.cwd ?? process.cwd());
	const found = await discoverSkills(root);
	if (cli.flags.skills) {
		ui.printSkills(found, root);
		return 0;
	}

	const question = (cli.flags.print ?? cli.input.join(' ')).trim();
	if (!cli.flags.quiet) {
		ui.banner({
			version: cli.pkg.version ?? '',
			model: cli.flags.model,
			skills: found.skills.length,
			root,
			interactive: !question,
		});
		ui.diagnostics(found, root);
	}

	let view: ui.RunView | undefined;
	const agent = new Agent({
		client: new Anthropic(),
		root,
		skills: found.skills,
		model: cli.flags.model,
		onEvent: event => view?.handle(event),
	});

	/** One question, start to finish. Ctrl+C stops it without ending the session. */
	const ask = async (input: string): Promise<boolean> => {
		const {skill, prompt} = parseSkillCommand(input, found.skills);
		const controller = new AbortController();
		const stop = () => controller.abort();
		process.on('SIGINT', stop);
		view = new ui.RunView(cli.flags.quiet);
		try {
			await view.done(
				await agent.run(prompt, {skill, signal: controller.signal}),
			);
			return true;
		} catch (error) {
			await view.fail(
				controller.signal.aborted ? 'Stopped.' : explain(error),
			);
			return false;
		} finally {
			process.off('SIGINT', stop);
			view = undefined;
		}
	};

	if (question) return (await ask(question)) ? 0 : 1;
	return session(agent, found, root, ask);
}

/** The interactive session: questions, /skills, /<skill>, /clear and /exit. */
async function session(
	agent: Agent,
	found: SkillSet,
	root: string,
	ask: (input: string) => Promise<boolean>,
): Promise<number> {
	// Piped input (e.g. a script of questions) is read up front, one question per line.
	const piped = process.stdin.isTTY
		? undefined
		: (await text(process.stdin)).split(/\r?\n/);
	const history: string[] = [];
	const commands = [
		'/skills',
		'/clear',
		'/help',
		'/exit',
		...found.skills.map(s => `/${s.name}`),
	];

	while (true) {
		const line = piped ? piped.shift() : await readLine(history, commands);
		if (line === undefined) return 0;
		const input = line.trim();
		if (!input) continue;
		if (piped) process.stderr.write(`${ui.prompt()}${input}\n`);

		const [command] = input.split(/\s+/);
		if (command === '/exit' || command === '/quit') return 0;
		if (command === '/skills' || command === '/help') {
			ui.printSkills(found, root, agent.activeSkills);
			continue;
		}
		if (command === '/clear') {
			agent.reset();
			ui.note('Started a new conversation.');
			continue;
		}
		if (
			command!.startsWith('/') &&
			!parseSkillCommand(input, found.skills).skill
		) {
			ui.error(
				`There is no command or skill called ${command}. /skills lists the skills.`,
			);
			continue;
		}
		await ask(input);
		process.stderr.write('\n');
	}
}

/** Reads one line, with history and Tab completion of /commands. Ctrl+C or Ctrl+D ends the session. */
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
		const line = await rl.question(ui.prompt());
		if (line.trim()) history.unshift(line);
		return line;
	} catch {
		return undefined;
	} finally {
		rl.close();
	}
}

/** "/welcome-me what next?" runs that skill directly (user-explicit activation). */
function parseSkillCommand(
	input: string,
	skills: Skill[],
): {skill?: Skill; prompt: string} {
	const match = /^\/(\S+)\s*([\s\S]*)$/.exec(input);
	const skill = match && skills.find(s => s.name === match[1]);
	return skill ? {skill, prompt: match[2]!.trim()} : {prompt: input};
}

function explain(error: unknown): string {
	if (error instanceof Anthropic.AuthenticationError) {
		return 'Claude rejected the credentials. Check ANTHROPIC_API_KEY.';
	}
	if (error instanceof Anthropic.RateLimitError) {
		return 'The Claude API is rate limiting these requests. Try again in a moment.';
	}
	if (error instanceof Anthropic.APIConnectionError) {
		return 'Could not reach the Claude API. Check your connection.';
	}
	if (error instanceof Anthropic.APIError) {
		const body = error.error as {error?: {message?: string}} | undefined;
		return `Claude API error ${error.status ?? ''}: ${body?.error?.message ?? error.message}`;
	}
	const message = error instanceof Error ? error.message : String(error);
	if (/authentication|api.?key/i.test(message)) {
		return 'No Claude credentials found. Set ANTHROPIC_API_KEY, or run `ant auth login`.';
	}
	return message;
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
