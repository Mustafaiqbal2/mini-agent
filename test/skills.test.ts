import {symlink, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {describe, expect, it} from 'vitest';
import {discoverSkills, parseSkillFile, skillCatalog} from '../src/skills.js';
import {tempDir, writeSkill} from './helpers.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('the bundled skills', () => {
	it('are all found, with no problems', async () => {
		const {skills, diagnostics} = await discoverSkills(
			repo,
			await tempDir(),
		);
		expect(skills.map(s => s.name)).toEqual([
			'changelog-generator',
			'internal-comms',
			'welcome-me',
		]);
		expect(diagnostics).toEqual([]);
	});
});

describe('discoverSkills', () => {
	it('skips linked skill roots instead of advertising files that cannot be opened', async () => {
		const root = await tempDir();
		const outside = await tempDir();
		await writeSkill(outside, 'other', 'name: other\ndescription: Other.');
		await symlink(outside, path.join(root, '.skills'), 'junction');
		const {skills, diagnostics} = await discoverSkills(
			root,
			await tempDir(),
			await tempDir(),
		);
		expect(skills).toEqual([]);
		expect(diagnostics).toMatchObject([
			{location: path.join(root, '.skills')},
		]);
	});

	it('looks in .skills/, .agents/skills/ and ~/.agents/skills/, and a project skill wins', async () => {
		const root = await tempDir();
		const home = await tempDir();
		await writeSkill(root, '.skills/a', 'name: a\ndescription: Project A.');
		await writeSkill(root, '.agents/skills/b', 'name: b\ndescription: B.');
		await writeSkill(
			home,
			'.agents/skills/a',
			'name: a\ndescription: User A.',
		);
		await writeSkill(home, '.agents/skills/c', 'name: c\ndescription: C.');

		const {skills, diagnostics} = await discoverSkills(
			root,
			home,
			await tempDir(),
		);
		expect(skills.map(s => [s.name, s.scope, s.description])).toEqual([
			['a', 'project', 'Project A.'],
			['b', 'project', 'B.'],
			['c', 'user', 'C.'],
		]);
		expect(diagnostics).toHaveLength(1);
		expect(diagnostics[0]!.message).toMatch(/also defined/);
	});

	it("treats a skill's subfolders as its resources, not as more skills", async () => {
		const root = await tempDir();
		await writeSkill(root, '.skills/outer', 'name: outer\ndescription: O.');
		await writeSkill(
			root,
			'.skills/outer/inner',
			'name: inner\ndescription: I.',
		);
		const {skills} = await discoverSkills(
			root,
			await tempDir(),
			await tempDir(),
		);
		expect(skills.map(s => s.name)).toEqual(['outer']);
	});

	it('brings the built-in skills to any project, where a project skill wins', async () => {
		const root = await tempDir();
		await writeSkill(
			root,
			'.skills/welcome-me',
			'name: welcome-me\ndescription: Our own welcome.',
		);
		const {skills, diagnostics} = await discoverSkills(
			root,
			await tempDir(),
		);
		expect(skills.map(s => [s.name, s.scope])).toEqual([
			['changelog-generator', 'built-in'],
			['internal-comms', 'built-in'],
			['welcome-me', 'project'],
		]);
		expect(diagnostics).toHaveLength(1);
		expect(diagnostics[0]!.message).toMatch(/also defined/);
	});
});

describe('parseSkillFile', () => {
	it('reads folded descriptions in Windows files with a UTF-8 BOM', async () => {
		const file = path.join(await tempDir(), 'SKILL.md');
		await writeFile(
			file,
			'\uFEFF---\r\nname: demo\r\ndescription: >-\r\n  One line\r\n  and another.\r\n---\r\n# Body',
		);
		expect((await parseSkillFile(file)).skill?.description).toBe(
			'One line and another.',
		);
	});

	it('counts Unicode characters and accepts lowercase names outside ASCII', async () => {
		const file = await writeSkill(
			await tempDir(),
			'résumé-2',
			`name: résumé-2\ndescription: ${'🙂'.repeat(1024)}`,
		);
		expect((await parseSkillFile(file)).diagnostics).toEqual([]);
	});

	it('warns on length violations but keeps a usable skill', async () => {
		const name = 'a'.repeat(65);
		const file = await writeSkill(
			await tempDir(),
			name,
			`name: ${name}\ndescription: ${'x'.repeat(1025)}\ncompatibility: ""`,
		);
		const {skill, diagnostics} = await parseSkillFile(file);
		expect(skill?.name).toBe(name);
		expect(diagnostics.map(d => d.level)).toEqual([
			'warning',
			'warning',
			'warning',
		]);
	});

	it('reports an unreadable file without aborting discovery', async () => {
		const file = path.join(await tempDir(), 'missing', 'SKILL.md');
		const {skill, diagnostics} = await parseSkillFile(file);
		expect(skill).toBeUndefined();
		expect(diagnostics).toMatchObject([{level: 'error', location: file}]);
	});

	it('does not turn a broken YAML collection into a description', async () => {
		const file = await writeSkill(
			await tempDir(),
			'demo',
			'name: demo\ndescription: [unfinished',
		);
		const {skill, diagnostics} = await parseSkillFile(file);
		expect(skill).toBeUndefined();
		expect(diagnostics[0]).toMatchObject({level: 'error'});
	});

	it('warns but still loads a skill whose name breaks the rules', async () => {
		const root = await tempDir();
		const file = await writeSkill(
			root,
			'pdf',
			'name: PDF--Tools\ndescription: PDFs.',
		);
		const {skill, diagnostics} = await parseSkillFile(file);
		expect(skill?.name).toBe('PDF--Tools');
		expect(diagnostics.map(d => d.level)).toEqual(['warning', 'warning']);
	});

	it('uses the folder name when the name is missing', async () => {
		const root = await tempDir();
		const file = await writeSkill(root, 'notes', 'description: Notes.');
		expect((await parseSkillFile(file)).skill?.name).toBe('notes');
	});

	it('reads a description with an unquoted colon in it', async () => {
		const root = await tempDir();
		const file = await writeSkill(
			root,
			'x',
			'name: x\ndescription: Use when: the user asks for x.\nmetadata:\n  author: skill-author',
		);
		expect((await parseSkillFile(file)).skill?.description).toBe(
			'Use when: the user asks for x.',
		);
	});

	it('skips a skill with no description, because nothing says when to use it', async () => {
		const root = await tempDir();
		const file = await writeSkill(root, 'x', 'name: x');
		const {skill, diagnostics} = await parseSkillFile(file);
		expect(skill).toBeUndefined();
		expect(diagnostics[0]).toMatchObject({level: 'error'});
	});
});

describe('skillCatalog', () => {
	it('gives name, description and location, but not the instructions', async () => {
		const root = await tempDir();
		await writeSkill(
			root,
			'.skills/x',
			'name: x\ndescription: Use for <x> & y.',
			'SECRET INSTRUCTIONS',
		);
		const {skills} = await discoverSkills(
			root,
			await tempDir(),
			await tempDir(),
		);
		const catalog = skillCatalog(skills, root);
		expect(catalog).toContain('<name>x</name>');
		expect(catalog).toContain(
			'<description>Use for &lt;x&gt; &amp; y.</description>',
		);
		expect(catalog).toContain('<location>.skills/x/SKILL.md</location>');
		expect(catalog).not.toContain('SECRET INSTRUCTIONS');
	});
});
