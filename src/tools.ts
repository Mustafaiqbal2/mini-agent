// read_file is the only tool that returns file contents. The other tools
// list paths or summarize Git history, so a search cannot activate a skill.

import {execFile} from 'node:child_process';
import {readdir, readFile, realpath, stat} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import type Anthropic from '@anthropic-ai/sdk';
import {z} from 'zod';
import {
	PROJECT_SKILL_DIRS,
	shortPath,
	skillContent,
	type Skill,
} from './skills.js';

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

const GitLog = z.strictObject({
	limit: z
		.number()
		.int()
		.min(1)
		.max(100)
		.optional()
		.describe('Number of recent commits. Default 20.'),
});
const FindFiles = z.strictObject({
	containing: z
		.string()
		.min(1)
		.optional()
		.describe('Only return paths of files containing this literal text.'),
});

const TOOLS = {
	read_file: {
		schema: ReadFile,
		description: `Read a text file as numbered lines, ${MAX_LINES} lines at a time. Use offset and limit for long files. Reading a catalogued SKILL.md activates that skill in full, regardless of offset or limit.`,
	},
	read_directory: {
		schema: ReadDirectory,
		description:
			'List the folders and files in one folder (not recursive).',
	},
	git_log: {
		schema: GitLog,
		description:
			'List recent commits in this project with dates, tags and subjects. Use for changelogs.',
	},
	find_files: {
		schema: FindFiles,
		description:
			'List Git-tracked project files, optionally searching their contents. Returns paths only. For skills, use the catalog instead.',
	},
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
	kind: 'skill' | 'resource' | 'read' | 'list' | 'git' | 'error';
	target: string;
	/** What came back, in a few words: "84 lines", "3 folders, 9 files". */
	detail?: string;
	error?: string;
};

/** A tool returns the model's text together with a short description for the terminal. */
type ToolOutput = Omit<ToolEvent, 'type' | 'error'> & {content: string};

/** A failure the model can act on. */
class ToolError extends Error {}

export class Toolbox {
	/** Skills whose SKILL.md is in the conversation, by name. */
	readonly active = new Set<string>();
	/** Skill resources Claude has opened, as "skill/relative/path". */
	readonly resources = new Set<string>();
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
		const resources = new Set(this.resources);
		const seen = new Map(this.seen);
		return () => {
			this.active.clear();
			for (const name of active) this.active.add(name);
			this.resources.clear();
			for (const file of resources) this.resources.add(file);
			this.seen.clear();
			for (const [key, value] of seen) this.seen.set(key, value);
		};
	}

	async run(
		call: Anthropic.ToolUseBlock,
	): Promise<Anthropic.ToolResultBlockParam> {
		const result = {type: 'tool_result' as const, tool_use_id: call.id};
		try {
			const {content, ...event} = await this.dispatch(
				call.name,
				call.input,
			);
			this.onEvent({type: 'tool', ...event});
			return {...result, content};
		} catch (error) {
			if (!(error instanceof ToolError || error instanceof z.ZodError))
				throw error;
			const invalid = error instanceof z.ZodError;
			this.onEvent({
				type: 'tool',
				kind: 'error',
				target: call.name,
				error: invalid ? 'invalid input' : error.message,
			});
			const content = invalid
				? JSON.stringify({INVALID_JSON: JSON.stringify(call.input)})
				: error.message;
			return {...result, content, is_error: true};
		}
	}

	/** Forgets everything, for a new conversation. */
	reset(): void {
		this.active.clear();
		this.resources.clear();
		this.seen.clear();
	}

	// Eager input streaming skips server-side validation. Parse before dispatch.
	private dispatch(name: string, input: unknown): Promise<ToolOutput> {
		switch (name) {
			case 'read_file':
				return this.readFile(ReadFile.parse(input));
			case 'read_directory':
				return this.readDirectory(ReadDirectory.parse(input));
			case 'git_log':
				return this.gitLog(GitLog.parse(input));
			case 'find_files':
				return this.findFiles(FindFiles.parse(input));
			default:
				throw new ToolError(`There is no tool named ${name}.`);
		}
	}

	private async readFile({
		file_path,
		offset = 1,
		limit = MAX_LINES,
	}: z.infer<typeof ReadFile>): Promise<ToolOutput> {
		const {file, owner} = await this.resolve(file_path);
		const shown = shortPath(file, this.root);
		const label = {kind: 'read', target: shown} as const;
		const skill =
			owner && path.relative(owner.location, file) === ''
				? owner
				: undefined;
		if (skill && this.active.has(skill.name)) {
			return {
				...label,
				content: `The ${skill.name} skill is already active. Use its earlier instructions.`,
				detail: 'already active',
			};
		}
		const info = await stat(file);
		if (!info.isFile()) {
			throw new ToolError(
				info.isDirectory()
					? `${shown} is a folder. Use read_directory to list it.`
					: `${shown} is not a regular file.`,
			);
		}
		if (info.size > (skill ? MAX_OUTPUT_BYTES : MAX_FILE_BYTES)) {
			throw new ToolError(
				`${shown} is too large to read (${Math.ceil(info.size / 1024)} KB).`,
			);
		}

		const key = `${file}:${offset}:${limit}`;
		if (this.seen.get(key) === info.mtimeMs) {
			return {
				...label,
				content: `${shown} has not changed since you read it. Use the earlier result.`,
				detail: 'unchanged',
			};
		}

		const bytes = await readFile(file);
		if (bytes.subarray(0, 8000).includes(0)) {
			throw new ToolError(`${shown} is a binary file.`);
		}
		const text = bytes.toString('utf8').replace(/^\uFEFF/, '');
		// A line window must never unlock resources with half the instructions missing.
		if (skill) {
			const content = await skillContent(skill, text, this.root);
			this.active.add(skill.name);
			return {
				content,
				kind: 'skill',
				target: skill.name,
				detail: `read ${shown}`,
			};
		}

		const lines = text.split(/\r?\n/);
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

		const target = owner
			? `${owner.name}/${shortPath(file, owner.dir)}`
			: shown;
		if (owner) this.resources.add(target);
		return {content, detail, kind: owner ? 'resource' : 'read', target};
	}

	/** /name uses the same read and deduplication as model-driven activation. */
	async loadSkill(skill: Skill): Promise<string> {
		const result = await this.readFile({file_path: skill.location});
		this.onEvent({
			type: 'tool',
			kind: 'skill',
			target: skill.name,
			detail: `${result.kind === 'skill' ? 'loaded' : 'reused'} by /${skill.name}`,
		});
		return result.content;
	}

	private async readDirectory({
		path: dir,
	}: z.infer<typeof ReadDirectory>): Promise<ToolOutput> {
		const {file: folder} = await this.resolve(dir);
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

		const visible = entries.filter(
			e => e.name !== '.git' && !SECRETS.test(e.name),
		);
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
			kind: 'list',
			target: `${shown}/`,
			content: `${shown}: ${counts}\n${listed.slice(0, MAX_ENTRIES).join('\n')}${more}`,
			detail: counts,
		};
	}

	private gitLog({limit = 20}: z.infer<typeof GitLog>) {
		// Keep commits that only touched skills. No patches or file bodies.
		return this.git(`log -${limit}`, [
			'log',
			'--no-patch',
			'--format=%h %as%d %s',
			'-n',
			String(limit),
			'--',
			'.',
		]);
	}

	private findFiles({containing}: z.infer<typeof FindFiles>) {
		const args = containing
			? ['grep', '--no-textconv', '-IlF', '-e', containing]
			: ['ls-files'];
		const label = containing
			? `grep -lF ${JSON.stringify(containing)}`
			: 'ls-files';
		return this.git(label, [
			...args,
			'--',
			'.',
			...PROJECT_SKILL_DIRS.map(dir => `:(exclude)${dir}`),
		]);
	}

	private async git(target: string, args: string[]): Promise<ToolOutput> {
		try {
			const {stdout} = await promisify(execFile)(
				'git',
				[
					'--no-pager',
					'-c',
					'color.ui=never',
					'-c',
					'core.quotepath=false',
					...args,
				],
				{cwd: this.root, timeout: 15_000, maxBuffer: 8 * 1024 * 1024},
			);
			const output =
				stdout.length > MAX_OUTPUT_BYTES
					? `${stdout.slice(0, MAX_OUTPUT_BYTES)}\n[Output cut at 128 KB. Narrow the command.]`
					: stdout;
			const lines = output.split('\n').filter(Boolean).length;
			return {
				kind: 'git',
				target,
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
			if (args[0] === 'grep' && code === 1 && !stderr?.trim()) {
				return {
					kind: 'git',
					target,
					content: 'No matches.',
					detail: 'no matches',
				};
			}
			throw new ToolError((stderr || message).trim());
		}
	}

	/** Apply the same boundary to file reads, directory listings and explicit skills. */
	private async resolve(input: string) {
		const file = path.resolve(
			this.root,
			input.replace(/^~(?=$|[\\/])/, os.homedir()),
		);
		const shown = shortPath(file, this.root);
		const owner = this.skills.find(s => isInside(s.dir, file));
		if (!owner && !isInside(this.root, file)) {
			throw new ToolError(
				`${input} is outside the project, so it can't be read.`,
			);
		}
		if (
			SECRETS.test(path.basename(file)) ||
			file.split(path.sep).some(part => part.toLowerCase() === '.git')
		) {
			throw new ToolError(
				`${shown} may hold secrets, so it is not read.`,
			);
		}
		if (
			!owner &&
			PROJECT_SKILL_DIRS.some(dir =>
				isInside(path.join(this.root, dir), file),
			)
		) {
			throw new ToolError(
				`${shown} is not part of a skill in the catalog.`,
			);
		}
		if (
			owner &&
			!this.active.has(owner.name) &&
			path.relative(owner.location, file) !== ''
		) {
			throw new ToolError(
				`${shown} belongs to the ${owner.name} skill. Read ${shortPath(owner.location, this.root)} first, if the task calls for that skill.`,
			);
		}

		const target = await realpath(file).catch(() => undefined);
		if (!target)
			throw new ToolError(
				`Cannot open ${shown}. Try read_directory or find_files.`,
			);
		// A link (including a Windows junction) can bypass the path checks above.
		if (path.relative(file, target) !== '') {
			throw new ToolError(
				`${shown} points through a link. Use the original path.`,
			);
		}
		return {file: target, owner};
	}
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
