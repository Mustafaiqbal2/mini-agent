// The model's tools. All three are read-only: the agent can look at the project,
// search it and read its git history, but it can't change anything.
//
// A skill is activated the simple way the spec describes: the model reads its
// SKILL.md with read_file, using the location from the catalog. The harness only
// notices that read, to show it, to list the skill's other files and to avoid
// loading the same instructions twice. Until then the skill's other files stay
// closed, and git leaves its folder out, so nothing of it reaches the context.

import {execFile} from 'node:child_process';
import {readdir, readFile, stat} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import type Anthropic from '@anthropic-ai/sdk';
import {distance} from 'fastest-levenshtein';
import {z} from 'zod';
import {shortPath, skillResources, type Skill} from './skills.js';

const MAX_LINES = 2000;
const MAX_LINE_CHARS = 2000;
const MAX_OUTPUT_BYTES = 128 * 1024;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_ENTRIES = 500;

const ReadFile = z.object({
	file_path: z
		.string()
		.describe(
			'The file to read: relative to the project root, or absolute.',
		),
	offset: z
		.number()
		.int()
		.min(1)
		.optional()
		.describe('The first line to read, counted from 1. Default 1.'),
	limit: z
		.number()
		.int()
		.min(1)
		.optional()
		.describe(`How many lines to read. Default ${MAX_LINES}.`),
});

const ReadDirectory = z.object({
	path: z
		.string()
		.describe(
			'The folder to list, relative to the project root. "." is the root.',
		),
});

const Git = z.object({
	args: z
		.array(z.string())
		.min(1)
		.describe('Arguments after `git`, e.g. ["log", "--oneline", "-20"].'),
});

const GIT_READ_ONLY = new Set([
	'log',
	'show',
	'diff',
	'status',
	'shortlog',
	'describe',
	'rev-parse',
	'ls-files',
	'blame',
	'for-each-ref',
	'grep',
]);

/** Commands that can print the contents of files, so inactive skills are left out of them. */
const SHOWS_CONTENT = new Set(['log', 'show', 'diff', 'grep']);

const TOOLS = {
	read_file: {
		schema: ReadFile,
		description: `Read a text file as numbered lines, ${MAX_LINES} lines at a time. Use offset and limit for long files. Reading a skill's SKILL.md activates that skill.`,
	},
	read_directory: {
		schema: ReadDirectory,
		description:
			'List the folders and files in one folder (not recursive).',
	},
	git: {
		schema: Git,
		description: `Run a read-only git command in the project: ${[...GIT_READ_ONLY].join(', ')}. Search the code with ["grep", "-n", "pattern"], find files with ["ls-files", "*name*"], and list tags with ["describe", "--tags"].`,
	},
};

type ToolName = keyof typeof TOOLS;

const KIND: Record<ToolName, ToolEvent['kind']> = {
	read_file: 'read',
	read_directory: 'list',
	git: 'git',
};

/** Tool definitions for the Messages API, with JSON Schemas generated from the zod schemas. */
export const toolDefinitions: Anthropic.Tool[] = Object.entries(TOOLS).map(
	([name, {schema, description}]) => {
		const {$schema, ...inputSchema} = z.toJSONSchema(schema);
		return {
			name,
			description,
			input_schema: inputSchema as Anthropic.Tool.InputSchema,
			// Inputs stream as they are generated; we validate them ourselves below.
			eager_input_streaming: true,
		};
	},
);

/** What the UI shows for each tool call. */
export type ToolEvent = {
	type: 'tool';
	kind: 'skill' | 'read' | 'list' | 'git';
	target: string;
	/** What came back, in a few words: "84 lines", "3 folders, 9 files". */
	detail?: string;
	error?: string;
};

/** A failure the model should see and can recover from, as opposed to a bug. */
class ToolError extends Error {}

export class Toolbox {
	/** Skills whose SKILL.md is in the conversation, by name. */
	readonly active = new Set<string>();
	/** Last read of each file window, to answer an unchanged re-read with a short note. */
	private readonly seen = new Map<string, number>();

	constructor(
		private readonly root: string,
		private readonly skills: Skill[],
		private readonly onEvent: (event: ToolEvent) => void,
	) {}

	/** Saves the state, so a turn that fails can be undone together with its messages. */
	snapshot(): () => void {
		const active = new Set(this.active);
		const seen = new Map(this.seen);
		return () => {
			this.active.clear();
			for (const name of active) this.active.add(name);
			this.seen.clear();
			for (const [key, value] of seen) this.seen.set(key, value);
		};
	}

	async run(
		call: Anthropic.ToolUseBlock,
	): Promise<Anthropic.ToolResultBlockParam> {
		const result = (content: string, error?: string) => ({
			type: 'tool_result' as const,
			tool_use_id: call.id,
			content,
			...(error ? {is_error: true} : {}),
		});

		const tool = TOOLS[call.name as ToolName];
		if (!tool)
			return result(
				`There is no tool named ${call.name}.`,
				'unknown tool',
			);

		// Eager input streaming skips the API's own validation, so check the input here.
		const input = tool.schema.safeParse(call.input);
		if (!input.success) {
			this.onEvent({
				type: 'tool',
				kind: KIND[call.name as ToolName],
				target: call.name,
				error: 'invalid input',
			});
			return result(
				JSON.stringify({INVALID_JSON: JSON.stringify(call.input)}),
				'invalid',
			);
		}

		const event = describe(call.name as ToolName, input.data, this.root);
		try {
			const {content, skill, detail} = await this.dispatch(
				call.name as ToolName,
				input.data,
			);
			this.onEvent(
				skill
					? {...event, kind: 'skill', target: skill, detail}
					: {...event, detail},
			);
			return result(content);
		} catch (error) {
			if (!(error instanceof ToolError)) throw error;
			this.onEvent({...event, error: error.message});
			return result(error.message, error.message);
		}
	}

	/** Forgets everything, for a new conversation. */
	reset(): void {
		this.active.clear();
		this.seen.clear();
	}

	private dispatch(
		name: ToolName,
		input: unknown,
	): Promise<{content: string; skill?: string; detail?: string}> {
		switch (name) {
			case 'read_file':
				return this.readFile(input as z.infer<typeof ReadFile>);
			case 'read_directory':
				return this.readDirectory(
					input as z.infer<typeof ReadDirectory>,
				);
			case 'git':
				return this.git(input as z.infer<typeof Git>);
		}
	}

	private async readFile({
		file_path,
		offset = 1,
		limit = MAX_LINES,
	}: z.infer<typeof ReadFile>) {
		const file = this.resolve(file_path);
		const shown = shortPath(file, this.root);
		// A skill's other files are its third tier: they load only after its SKILL.md.
		const owner = this.skills.find(s => isInside(s.dir, file));
		if (
			owner &&
			!this.active.has(owner.name) &&
			path.relative(owner.location, file) !== ''
		) {
			throw new ToolError(
				`${shown} belongs to the ${owner.name} skill. Read ${shortPath(owner.location, this.root)} first, if the task calls for that skill.`,
			);
		}
		const info = await stat(file).catch(() => undefined);
		if (!info) throw new ToolError(await this.notFound(file));
		if (info.isDirectory()) {
			throw new ToolError(
				`${shown} is a folder. Use read_directory to list it.`,
			);
		}
		if (info.size > MAX_FILE_BYTES) {
			throw new ToolError(
				`${shown} is too large to read (${Math.round(info.size / 1e6)} MB).`,
			);
		}

		const key = `${file}:${offset}:${limit}`;
		if (this.seen.get(key) === info.mtimeMs) {
			return {
				content: `${shown} has not changed since you read it. Use the earlier result.`,
				detail: 'unchanged',
			};
		}

		const bytes = await readFile(file);
		if (bytes.subarray(0, 8000).includes(0)) {
			throw new ToolError(`${shown} is a binary file.`);
		}
		const lines = bytes.toString('utf8').replace(/^﻿/, '').split(/\r?\n/);
		if (lines.at(-1) === '') lines.pop();
		if (offset > Math.max(lines.length, 1)) {
			throw new ToolError(`${shown} has only ${lines.length} lines.`);
		}

		let content = '';
		let last = offset - 1;
		for (const line of lines.slice(offset - 1, offset - 1 + limit)) {
			const clamped =
				line.length > MAX_LINE_CHARS
					? `${line.slice(0, MAX_LINE_CHARS)}…`
					: line;
			const numbered = `${String(last + 1).padStart(6)}\t${clamped}\n`;
			if (content.length + numbered.length > MAX_OUTPUT_BYTES) break;
			content += numbered;
			last++;
		}
		const partial = offset > 1 || last < lines.length;
		if (last < lines.length) {
			content += `\n[Lines ${offset}-${last} of ${lines.length}. Continue with offset=${last + 1}.]\n`;
		}
		this.seen.set(key, info.mtimeMs);
		const detail = partial
			? `lines ${offset}-${last} of ${lines.length}`
			: count(lines.length, 'line');

		// Reading a skill's SKILL.md is how the model activates it.
		const skill = this.skills.find(
			s => path.relative(s.location, file) === '',
		);
		if (!skill || this.active.has(skill.name)) return {content, detail};
		this.active.add(skill.name);
		return {
			content: content + (await skillNote(skill, this.root)),
			skill: skill.name,
			detail: `read ${shown}`,
		};
	}

	/** The user typed /<skill>: the harness loads the skill itself and puts it in the user message. */
	async loadSkill(skill: Skill): Promise<string> {
		const text = await readFile(skill.location, 'utf8');
		this.active.add(skill.name);
		this.onEvent({
			type: 'tool',
			kind: 'skill',
			target: skill.name,
			detail: `loaded by /${skill.name}`,
		});
		return [
			`<skill_content name="${skill.name}">`,
			text.trim(),
			(await skillNote(skill, this.root)).trim(),
			'</skill_content>',
		].join('\n');
	}

	private async readDirectory({path: dir}: z.infer<typeof ReadDirectory>) {
		const folder = this.resolve(dir);
		const shown = shortPath(folder, this.root);
		const entries = await readdir(folder, {withFileTypes: true}).catch(
			error => {
				throw new ToolError(
					error.code === 'ENOTDIR'
						? `${shown} is a file. Use read_file.`
						: `${shown} does not exist.`,
				);
			},
		);

		const visible = entries.filter(e => e.name !== '.git');
		const folders = visible
			.filter(e => e.isDirectory())
			.map(e => `${e.name}/`)
			.sort();
		const files = visible
			.filter(e => !e.isDirectory())
			.map(e => e.name)
			.sort();
		const listed = [...folders, ...files];
		const more =
			listed.length > MAX_ENTRIES
				? `\n[${listed.length - MAX_ENTRIES} more not shown]`
				: '';

		const counts = `${count(folders.length, 'folder')}, ${count(files.length, 'file')}`;
		return {
			content: `${shown}: ${counts}\n${listed.slice(0, MAX_ENTRIES).join('\n')}${more}`,
			detail: counts,
		};
	}

	private async git({args}: z.infer<typeof Git>) {
		const [command] = args;
		if (!GIT_READ_ONLY.has(command!)) {
			throw new ToolError(
				`git ${command} is not allowed. Read-only commands: ${[...GIT_READ_ONLY].join(', ')}.`,
			);
		}
		// These options write files, run programs or read outside the repository.
		// (-O, or --open-files-in-pager, makes git grep start a program.)
		const unsafe = args.find(
			arg =>
				/^--(output|ext-diff|no-index|exec|contents|open-files-in-pager)\b/.test(
					arg,
				) ||
				(command === 'grep' && /^-[^-]*O/.test(arg)),
		);
		if (unsafe) throw new ToolError(`The ${unsafe} option is not allowed.`);

		// A skill that isn't active must not reach the context through git either
		// (`git show` of the commit that added it, `git log -p`, `git grep`).
		const hidden = this.skills
			.filter(s => !this.active.has(s.name) && isInside(this.root, s.dir))
			.map(s => ({name: s.name, dir: shortPath(s.dir, this.root)}));
		const named = hidden.find(({dir}) =>
			args.slice(1).some(arg => arg.replace(/\\/g, '/').includes(dir)),
		);
		if (named) {
			throw new ToolError(
				`${named.dir} holds the ${named.name} skill. Read its SKILL.md with read_file first, if the task calls for that skill.`,
			);
		}
		// (--follow takes exactly one path, which the check above has already vetted.)
		const excludes =
			SHOWS_CONTENT.has(command!) && !args.includes('--follow')
				? hidden.map(({dir}) => `:(exclude)${dir}`)
				: [];
		if (excludes.length && !args.includes('--')) excludes.unshift('--');

		try {
			const {stdout} = await promisify(execFile)(
				'git',
				['--no-pager', '-c', 'color.ui=never', ...args, ...excludes],
				{cwd: this.root, timeout: 15_000, maxBuffer: 8 * 1024 * 1024},
			);
			const output =
				stdout.length > MAX_OUTPUT_BYTES
					? `${stdout.slice(0, MAX_OUTPUT_BYTES)}\n[Output cut at 128 KB. Narrow the command.]`
					: stdout;
			const lines = output.split('\n').filter(Boolean).length;
			return {
				content: output || '(no output)',
				detail: lines ? count(lines, 'line') : 'no output',
			};
		} catch (error) {
			const {code, stderr, message} = error as {
				code?: number;
				stderr?: string;
				message: string;
			};
			// git grep exits with 1, and says nothing, when nothing matches.
			if (command === 'grep' && code === 1 && !stderr?.trim()) {
				return {content: 'No matches.', detail: 'no matches'};
			}
			throw new ToolError((stderr || message).trim());
		}
	}

	/** Inside the project or a skill folder, and never a file that may hold secrets. */
	private resolve(input: string): string {
		const file = path.resolve(
			this.root,
			input.replace(/^~(?=$|[\\/])/, os.homedir()),
		);
		const allowed = [this.root, ...this.skills.map(s => s.dir)];
		if (!allowed.some(dir => isInside(dir, file))) {
			throw new ToolError(
				`${input} is outside the project, so it can't be read.`,
			);
		}
		if (SECRETS.test(path.basename(file))) {
			throw new ToolError(
				`${shortPath(file, this.root)} may hold secrets, so it is not read.`,
			);
		}
		return file;
	}

	/** "Did you mean …?": a close name in the same folder, or the same name elsewhere in the project. */
	private async notFound(file: string): Promise<string> {
		const shown = shortPath(file, this.root);
		const dir = path.dirname(file);
		const wanted = path.basename(file).toLowerCase();
		const names = await readdir(dir).catch(() => undefined);

		let close = (names ?? [])
			.filter(name => {
				const lower = name.toLowerCase();
				return (
					distance(lower, wanted) <= 2 ||
					lower.startsWith(wanted.replace(/\.[^.]*$/, '') + '.')
				);
			})
			.slice(0, 3)
			.map(name => path.join(dir, name));
		if (!close.length && isInside(this.root, file)) {
			close = await findByName(this.root, wanted);
		}

		if (close.length) {
			const paths = close.map(found => shortPath(found, this.root));
			return `${shown} does not exist. Did you mean ${paths.join(', ')}?`;
		}
		return names
			? `${shown} does not exist.`
			: `${shown} does not exist, and neither does its folder.`;
	}
}

const UNSEARCHED = new Set([
	'.git',
	'node_modules',
	'dist',
	'build',
	'coverage',
]);

/** Up to 3 files called `name` (any case), nearest first. Gives up after 2000 folders. */
async function findByName(root: string, name: string): Promise<string[]> {
	const found: string[] = [];
	const queue = [root];
	for (let visited = 0; queue.length && visited < 2000; visited++) {
		const entries = await readdir(queue[0]!, {withFileTypes: true}).catch(
			() => [],
		);
		const dir = queue.shift()!;
		for (const entry of entries) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (!UNSEARCHED.has(entry.name)) queue.push(full);
			} else if (entry.name.toLowerCase() === name) {
				found.push(full);
				if (found.length === 3) return found;
			}
		}
	}
	return found;
}

function count(n: number, noun: string): string {
	return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

const SECRETS =
	/^(\.env(\.(?!example$|sample$)[\w.-]+)?|\.npmrc|\.netrc|id_(rsa|dsa|ecdsa|ed25519)|.*\.(pem|key|p12|pfx))$/i;

function isInside(dir: string, file: string): boolean {
	const relative = path.relative(dir, file);
	return (
		relative === '' ||
		(relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative))
	);
}

/** Told to the model when a skill activates: where its relative paths point, and what else it holds. */
async function skillNote(skill: Skill, root: string): Promise<string> {
	const files = await skillResources(skill);
	const folder = shortPath(skill.dir, root);
	return [
		'',
		`[Skill "${skill.name}" is now active. Its folder is ${folder}; paths in it are relative to that folder.`,
		files.length
			? `Other files in this skill, to read only when the instructions point to them: ${files.join(', ')}]`
			: 'It has no other files.]',
	].join('\n');
}

function describe(name: ToolName, input: unknown, root: string): ToolEvent {
	switch (name) {
		case 'read_file': {
			const {file_path, offset} = input as z.infer<typeof ReadFile>;
			const target = shortPath(path.resolve(root, file_path), root);
			return {
				type: 'tool',
				kind: 'read',
				target: offset ? `${target}:${offset}` : target,
			};
		}
		case 'read_directory': {
			const target = shortPath(
				path.resolve(
					root,
					(input as z.infer<typeof ReadDirectory>).path,
				),
				root,
			);
			return {
				type: 'tool',
				kind: 'list',
				target: target === '.' ? './' : `${target}/`,
			};
		}
		case 'git':
			return {
				type: 'tool',
				kind: 'git',
				target: (input as z.infer<typeof Git>).args.join(' '),
			};
	}
}
