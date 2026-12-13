// Agent Skills (https://agentskills.io/specification): find skills, read their
// frontmatter, and build the catalog the model sees at startup.
//
// The spec is built on progressive disclosure, in three tiers:
//   1. catalog   - name, description and location of every skill, in the system prompt;
//   2. SKILL.md  - the model reads it with read_file when a task matches (see tools.ts);
//   3. resources - files next to SKILL.md, read only when the instructions point to them.

import {readdir, readFile, realpath} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parse as parseYaml} from 'yaml';

export type Skill = {
	name: string;
	description: string;
	/** Absolute path of the SKILL.md file. */
	location: string;
	/** Absolute path of the skill's folder. */
	dir: string;
	scope: 'project' | 'user' | 'built-in';
};

/** The skills that ship with mini-agent (its own .skills/ folder), so they work in any project. */
export const BUILT_IN_SKILLS = fileURLToPath(
	new URL('../.skills', import.meta.url),
);
export const PROJECT_SKILL_DIRS = ['.skills', '.agents/skills'];

export type Diagnostic = {
	level: 'warning' | 'error';
	location: string;
	message: string;
};

export type SkillSet = {skills: Skill[]; diagnostics: Diagnostic[]};

/**
 * Where skills live, highest priority first: a project skill wins over a user skill
 * with the same name, and both win over a built-in one.
 */
export function skillRoots(
	root: string,
	home = os.homedir(),
	builtIn = BUILT_IN_SKILLS,
) {
	const roots: {dir: string; scope: Skill['scope']}[] = [
		...PROJECT_SKILL_DIRS.map(dir => ({
			dir: path.join(root, dir),
			scope: 'project' as const,
		})),
		{dir: path.join(home, '.agents', 'skills'), scope: 'user'},
		{dir: builtIn, scope: 'built-in'},
	];
	// Run in mini-agent's own folder, its built-in skills are that project's skills.
	return roots.filter(
		(r, i) =>
			!roots.slice(0, i).some(e => path.relative(e.dir, r.dir) === ''),
	);
}

export async function discoverSkills(
	root: string,
	home = os.homedir(),
	builtIn = BUILT_IN_SKILLS,
): Promise<SkillSet> {
	const skills = new Map<string, Skill>();
	const diagnostics: Diagnostic[] = [];

	for (const {dir, scope} of skillRoots(root, home, builtIn)) {
		// readdir skips links below this root. Check the root itself before scanning.
		const target = await realpath(dir).catch(() => undefined);
		if (!target) continue;
		if (path.relative(dir, target) !== '') {
			diagnostics.push({
				level: 'error',
				location: dir,
				message: 'skill folder points through a link',
			});
			continue;
		}
		for (const file of await findSkillFiles(dir)) {
			const parsed = await parseSkillFile(file);
			diagnostics.push(...parsed.diagnostics);
			if (!parsed.skill) continue;

			const existing = skills.get(parsed.skill.name);
			if (existing) {
				diagnostics.push({
					level: 'warning',
					location: file,
					message: `"${parsed.skill.name}" is also defined at ${existing.location}, which wins`,
				});
				continue;
			}
			skills.set(parsed.skill.name, {...parsed.skill, scope});
		}
	}

	const sorted = [...skills.values()].sort((a, b) =>
		a.name.localeCompare(b.name),
	);
	return {skills: sorted, diagnostics};
}

const MAX_DEPTH = 4;
const SKIPPED_DIRS = new Set(['.git', 'node_modules']);

/** Every folder that holds a SKILL.md. A skill's own subfolders are its resources, not more skills. */
async function findSkillFiles(dir: string, depth = 0): Promise<string[]> {
	const entries = await readdir(dir, {withFileTypes: true}).catch(() => []);
	if (depth > 0 && entries.some(e => e.isFile() && e.name === 'SKILL.md')) {
		return [path.join(dir, 'SKILL.md')];
	}
	if (depth >= MAX_DEPTH) return [];

	const nested = await Promise.all(
		entries
			.filter(e => e.isDirectory() && !SKIPPED_DIRS.has(e.name))
			.map(e => findSkillFiles(path.join(dir, e.name), depth + 1)),
	);
	return nested.flat().sort();
}

const NAME_PATTERN = /^[\p{L}\p{N}]+(-[\p{L}\p{N}]+)*$/u;
const FRONTMATTER = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

/**
 * Reads one SKILL.md, with the lenient validation the spec suggests for clients:
 * cosmetic problems (name and folder differ, bad characters, lengths) are warnings
 * and the skill still loads. A skill with no description or unreadable YAML is
 * skipped, because the model would have no way to know when to use it.
 */
export async function parseSkillFile(
	file: string,
): Promise<{skill?: Omit<Skill, 'scope'>; diagnostics: Diagnostic[]}> {
	const diagnostics: Diagnostic[] = [];
	const warn = (message: string) =>
		diagnostics.push({level: 'warning', location: file, message});
	const fail = (message: string) => {
		diagnostics.push({level: 'error', location: file, message});
		return {diagnostics};
	};

	const checkLength = (field: string, value: string, max: number) => {
		const length = [...value].length; // Unicode characters, not UTF-16 code units.
		if (length > max) warn(`${field} is ${length} characters (max ${max})`);
	};

	const text = await readFile(file, 'utf8').catch(() => undefined);
	if (text === undefined) return fail('could not read SKILL.md');
	const match = FRONTMATTER.exec(text);
	if (!match)
		return fail('no YAML frontmatter (the file must start with ---)');

	const meta = parseFrontmatter(match[1]!);
	if (!meta) return fail('the frontmatter is not valid YAML');

	const dir = path.dirname(file);
	const folder = path.basename(dir);

	const description =
		typeof meta.description === 'string' ? meta.description.trim() : '';
	if (!description) return fail('description is missing or empty');
	checkLength('description', description, 1024);

	let name = typeof meta.name === 'string' ? meta.name.trim() : '';
	if (!name) {
		warn(`name is missing, so the folder name "${folder}" is used`);
		name = folder;
	}
	// Match the reference validator's treatment of Unicode and equivalent spellings.
	const normalized = name.normalize('NFKC');
	checkLength('name', normalized, 64);
	if (
		normalized !== normalized.toLowerCase() ||
		!NAME_PATTERN.test(normalized)
	) {
		warn(
			`name "${name}" should use lowercase letters, digits and single hyphens`,
		);
	}
	if (normalized !== folder.normalize('NFKC'))
		warn(`name "${name}" does not match its folder "${folder}"`);

	if ('compatibility' in meta) {
		if (
			typeof meta.compatibility !== 'string' ||
			!meta.compatibility.trim()
		)
			warn('compatibility should be a non-empty string');
		else checkLength('compatibility', meta.compatibility, 500);
	}

	return {skill: {name, description, location: file, dir}, diagnostics};
}

/** Repair plain values like "Use when: ..." without turning broken YAML collections into strings. */
function parseFrontmatter(yaml: string): Record<string, unknown> | undefined {
	const repaired = yaml.replace(
		/^([\w-]+):[ \t]+([\p{L}\p{N}].*:[ \t]+.+)$/gmu,
		(_, key: string, value: string) =>
			`${key}: ${JSON.stringify(value.trim())}`,
	);
	for (const source of new Set([yaml, repaired])) {
		try {
			const value: unknown = parseYaml(source);
			if (value && typeof value === 'object' && !Array.isArray(value)) {
				return value as Record<string, unknown>;
			}
		} catch {
			// Try the next form.
		}
	}
	return undefined;
}

/** Tier 1: what the model sees at startup. Descriptions decide activation; bodies stay on disk. */
export function skillCatalog(skills: Skill[], root: string): string {
	const entries = skills.map(skill =>
		[
			'  <skill>',
			`    <name>${xml(skill.name)}</name>`,
			`    <description>${xml(skill.description)}</description>`,
			`    <location>${xml(shortPath(skill.location, root))}</location>`,
			'  </skill>',
		].join('\n'),
	);
	return `<available_skills>\n${entries.join('\n')}\n</available_skills>`;
}

/** Both activation paths send the same, unnumbered instructions and a list of paths, never the resources themselves. */
export async function skillContent(
	skill: Skill,
	text: string,
	root: string,
): Promise<string> {
	const files = await skillResources(skill);
	return [
		`<skill_content name="${xml(skill.name)}">`,
		text.trim(),
		'',
		`Skill directory: ${shortPath(skill.dir, root)}. Resolve relative references against this directory.`,
		...(files.length
			? [`Other files (read only as needed): ${files.join(', ')}`]
			: []),
		'</skill_content>',
	].join('\n');
}

/** A skill's other files, relative to its folder. They stay on disk until the instructions call for them. */
export async function skillResources(skill: Skill): Promise<string[]> {
	const files: string[] = [];
	const walk = async (dir: string): Promise<void> => {
		for (const entry of await readdir(dir, {withFileTypes: true})) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory() && !SKIPPED_DIRS.has(entry.name))
				await walk(full);
			else if (entry.isFile() && full !== skill.location) {
				files.push(
					path.relative(skill.dir, full).split(path.sep).join('/'),
				);
			}
		}
	};
	await walk(skill.dir);
	return files.sort().slice(0, 50);
}

/** A path as people (and the model) should see it: relative inside the project, absolute outside. */
export function shortPath(file: string, root: string): string {
	const relative = path.relative(root, file);
	if (relative === '') return '.';
	if (relative.split(path.sep)[0] === '..' || path.isAbsolute(relative)) {
		return file;
	}
	return relative.split(path.sep).join('/');
}

function xml(text: string): string {
	return text
		.replace(/&/g, '&amp;')
		.replace(/"/g, '&quot;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;');
}
