// read_file is the only tool that returns file contents. The other tools
// list paths or summarize Git history, so a search cannot activate a skill.
// write_file and edit_file change files inside the project, never in .git,
// a secrets file or a skill folder.

import {execFile} from 'node:child_process';
import {
	mkdir,
	readdir,
	readFile,
	realpath,
	stat,
	writeFile,
} from 'node:fs/promises';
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

const WriteFile = z.strictObject({
	file_path: z
		.string()
		.min(1)
		.describe(
			'The file to create or replace, relative to the project root.',
		),
	content: z.string().describe('The complete new contents of the file.'),
});
const EditFile = z.strictObject({
	file_path: z
		.string()
		.min(1)
		.describe('The file to change, relative to the project root.'),
	old_text: z
		.string()
		.min(1)
		.describe(
			'The exact text to replace, copied from the file. It must occur exactly once: include enough surrounding lines to make it unique.',
		),
	new_text: z.string().describe('The text to put in its place.'),
});

/** How many lines of a change the terminal shows. */
const PREVIEW_LINES = 16;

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
	write_file: {
		schema: WriteFile,
		description:
			'Create a file in the project, or replace one completely, with the given contents. Folders are created as needed. To change part of an existing file, use edit_file instead.',
	},
	edit_file: {
		schema: EditFile,
		description:
			'Change part of an existing file: replace old_text, which must occur exactly once, with new_text. Read the file first so old_text matches it exactly.',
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
	kind:
		| 'skill'
		| 'resource'
		| 'read'
		| 'list'
		| 'git'
		| 'write'
		| 'edit'
		| 'error';
	target: string;
	/** What came back, in a few words: "84 lines", "3 folders, 9 files". */
	detail?: string;
	/** For a change: the new code, or a diff, to show as a code block. */
	preview?: {lang: string; text: string};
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
			case 'write_file':
				return this.writeFile(WriteFile.parse(input));
			case 'edit_file':
				return this.editFile(EditFile.parse(input));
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
	private async writeFile({
		file_path,
		content,
	}: z.infer<typeof WriteFile>): Promise<ToolOutput> {
		const {file, shown} = await this.writable(file_path);
		const existed = await stat(file).then(
			info => {
				if (!info.isFile())
					throw new ToolError(`${shown} is a folder, not a file.`);
				return true;
			},
			(error: NodeJS.ErrnoException) => {
				if (error instanceof ToolError) throw error;
				return false;
			},
		);
		await mkdir(path.dirname(file), {recursive: true});
		await writeFile(file, content, 'utf8');
		const lines = content.replace(/\n$/, '').split('\n').length;
		return {
			kind: 'write',
			target: shown,
			detail: `${existed ? 'Replaced' : 'Created'} · ${count(lines, 'line')}`,
			preview: {lang: language(file), text: clip(content)},
			content: `${existed ? 'Replaced' : 'Created'} ${shown} (${count(lines, 'line')}).`,
		};
	}

	private async editFile({
		file_path,
		old_text,
		new_text,
	}: z.infer<typeof EditFile>): Promise<ToolOutput> {
		const {file, shown} = await this.writable(file_path);
		const text = await readFile(file, 'utf8').catch(() => {
			throw new ToolError(
				`${shown} does not exist. Use write_file to create it.`,
			);
		});
		// Match on \n line endings and keep the file's own.
		const crlf = text.includes('\r\n');
		const plain = (value: string) => value.replace(/\r\n/g, '\n');
		const current = plain(text);
		const before = plain(old_text);
		const after = plain(new_text);
		const at = current.indexOf(before);
		if (at === -1)
			throw new ToolError(
				`old_text was not found in ${shown}. Read the file again and copy the text exactly.`,
			);
		if (current.indexOf(before, at + 1) !== -1)
			throw new ToolError(
				`old_text occurs more than once in ${shown}. Include more surrounding lines.`,
			);
		const next =
			current.slice(0, at) + after + current.slice(at + before.length);
		await writeFile(
			file,
			crlf ? next.replace(/\n/g, '\r\n') : next,
			'utf8',
		);
		const removed = before.split('\n');
		const added = after ? after.split('\n') : [];
		const line = current.slice(0, at).split('\n').length;
		return {
			kind: 'edit',
			target: shown,
			detail: `Line ${line} · +${added.length} −${removed.length}`,
			preview: {
				lang: 'diff',
				text: clip(
					[
						...removed.map(l => `- ${l}`),
						...added.map(l => `+ ${l}`),
					].join('\n'),
				),
			},
			content: `Edited ${shown} at line ${line}.`,
		};
	}

	/** A path the agent may write: inside the project, not in .git, a secrets file or a skill. */
	private async writable(input: string) {
		const file = path.resolve(
			this.root,
			input.replace(/^~(?=$|[\\/])/, os.homedir()),
		);
		const shown = shortPath(file, this.root);
		if (!isInside(this.root, file) || file === path.resolve(this.root))
			throw new ToolError(
				`${input} is outside the project, so it can't be written.`,
			);
		const parts = path.relative(this.root, file).split(path.sep);
		if (
			parts.some(part =>
				['.git', 'node_modules'].includes(part.toLowerCase()),
			) ||
			SECRETS.test(path.basename(file))
		)
			throw new ToolError(`${shown} is off limits for writing.`);
		if (
			PROJECT_SKILL_DIRS.some(dir =>
				isInside(path.join(this.root, dir), file),
			) ||
			this.skills.some(skill => isInside(skill.dir, file))
		)
			throw new ToolError(
				`${shown} is inside a skill. Skills are not changed from here.`,
			);
		// A link (including a Windows junction) must not lead out of the project.
		let dir = path.dirname(file);
		while (
			!(await stat(dir).then(
				() => true,
				() => false,
			))
		)
			dir = path.dirname(dir);
		const [root, real] = await Promise.all([
			realpath(this.root),
			realpath(dir),
		]);
		const target = await realpath(file).catch(() => file);
		if (!isInside(root, real) || path.relative(file, target) !== '')
			throw new ToolError(
				`${shown} points through a link. Use the original path.`,
			);
		return {file, shown};
	}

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

/** The highlight.js language for a file, from its extension. */
function language(file: string): string {
	const ext = path.extname(file).slice(1).toLowerCase();
	const names: Record<string, string> = {
		ts: 'typescript',
		tsx: 'typescript',
		js: 'javascript',
		mjs: 'javascript',
		cjs: 'javascript',
		jsx: 'javascript',
		py: 'python',
		rb: 'ruby',
		rs: 'rust',
		md: 'markdown',
		yml: 'yaml',
		sh: 'bash',
	};
	return names[ext] ?? ext;
}

/** The first lines of a change, and how many more there are. */
function clip(text: string): string {
	const lines = text.replace(/\n$/, '').split('\n');
	if (lines.length <= PREVIEW_LINES) return lines.join('\n');
	return [
		...lines.slice(0, PREVIEW_LINES),
		`… ${count(lines.length - PREVIEW_LINES, 'more line')}`,
	].join('\n');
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
