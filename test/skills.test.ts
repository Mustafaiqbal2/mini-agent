import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { discoverSkills, parseSkillFile, skillCatalog, skillContent } from "../src/skills.js";
import { tempDir } from "./temp.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function writeSkill(root: string, folder: string, frontmatter: string, body = "# Body\nDo the thing."): Promise<string> {
  const dir = path.join(root, folder);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "SKILL.md");
  await writeFile(file, `---\n${frontmatter}\n---\n\n${body}\n`);
  return file;
}

describe("the bundled skills", () => {
  it("are all found and valid", async () => {
    const home = await tempDir();
    const { skills, diagnostics } = await discoverSkills(repoRoot, home);
    expect(skills.map((s) => s.name)).toEqual(["changelog-generator", "internal-comms", "welcome-me"]);
    expect(diagnostics).toEqual([]);
  });
});

describe("parseSkillFile", () => {
  it("reads name and description", async () => {
    const root = await tempDir();
    const file = await writeSkill(root, "pdf-tools", "name: pdf-tools\ndescription: Works with PDFs.");
    const { skill, diagnostics } = await parseSkillFile(file);
    expect(skill).toMatchObject({ name: "pdf-tools", description: "Works with PDFs.", dir: path.join(root, "pdf-tools") });
    expect(diagnostics).toEqual([]);
  });

  it("warns but still loads when the name breaks the naming rules or doesn't match its folder", async () => {
    const root = await tempDir();
    const file = await writeSkill(root, "pdf", "name: PDF--Tools\ndescription: Works with PDFs.");
    const { skill, diagnostics } = await parseSkillFile(file);
    expect(skill?.name).toBe("PDF--Tools");
    expect(diagnostics.map((d) => d.level)).toEqual(["warning", "warning"]);
    expect(diagnostics.map((d) => d.message).join(" ")).toMatch(/lowercase.*does not match its folder/s);
  });

  it("skips a skill without a description", async () => {
    const root = await tempDir();
    const { skill, diagnostics } = await parseSkillFile(await writeSkill(root, "empty", "name: empty"));
    expect(skill).toBeUndefined();
    expect(diagnostics[0]).toMatchObject({ level: "error", message: "description is missing or empty" });
  });

  it("recovers from an unquoted colon in the description", async () => {
    const root = await tempDir();
    const file = await writeSkill(root, "pdf", "name: pdf\ndescription: Use this skill when: the user mentions PDFs");
    const { skill } = await parseSkillFile(file);
    expect(skill?.description).toBe("Use this skill when: the user mentions PDFs");
  });

  it("skips a file without frontmatter", async () => {
    const root = await tempDir();
    await mkdir(path.join(root, "plain"));
    await writeFile(path.join(root, "plain", "SKILL.md"), "# Just markdown\n");
    const { skill, diagnostics } = await parseSkillFile(path.join(root, "plain", "SKILL.md"));
    expect(skill).toBeUndefined();
    expect(diagnostics[0]?.level).toBe("error");
  });
});

describe("discoverSkills", () => {
  it("lets a project skill override a user skill with the same name, and says so", async () => {
    const project = await tempDir();
    const home = await tempDir();
    await writeSkill(path.join(project, ".skills"), "deploy", "name: deploy\ndescription: Project deploy steps.");
    await writeSkill(path.join(home, ".agents", "skills"), "deploy", "name: deploy\ndescription: Personal deploy steps.");
    await writeSkill(path.join(home, ".agents", "skills"), "notes", "name: notes\ndescription: Personal notes.");

    const { skills, diagnostics } = await discoverSkills(project, home);
    expect(skills.map((s) => [s.name, s.scope, s.description])).toEqual([
      ["deploy", "project", "Project deploy steps."],
      ["notes", "user", "Personal notes."],
    ]);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toMatch(/already defined/);
  });

  it("ignores loose files and doesn't treat a skill's subfolders as more skills", async () => {
    const project = await tempDir();
    const skills = path.join(project, ".skills");
    await writeSkill(skills, "docs", "name: docs\ndescription: Writes docs.");
    await writeSkill(path.join(skills, "docs", "templates"), "inner", "name: inner\ndescription: Should not load.");
    await writeFile(path.join(skills, "README.md"), "not a skill");

    const found = await discoverSkills(project, await tempDir());
    expect(found.skills.map((s) => s.name)).toEqual(["docs"]);
  });
});

describe("progressive disclosure", () => {
  it("puts only names and descriptions in the catalog", async () => {
    const { skills } = await discoverSkills(repoRoot, await tempDir());
    const catalog = skillCatalog(skills);
    expect(catalog).toContain("<name>welcome-me</name>");
    expect(catalog).toContain("Welcomes and onboards someone");
    expect(catalog).not.toContain("Welcome to our agent!");
    expect(catalog).not.toContain("examples/3p-updates.md");
  });

  it("has no catalog at all without skills", () => {
    expect(skillCatalog([])).toBe("");
  });

  it("returns the body on activation, without frontmatter, and lists resources without reading them", async () => {
    const { skills } = await discoverSkills(repoRoot, await tempDir());
    const comms = skills.find((s) => s.name === "internal-comms")!;
    const content = await skillContent(comms);
    expect(content).toMatch(/^<skill_content name="internal-comms">/);
    expect(content).not.toMatch(/^---$/m);
    expect(content).toContain(`Skill directory: ${comms.dir}`);
    expect(content).toContain("<file>examples/3p-updates.md</file>");
    expect(content).not.toContain("3P updates stand for"); // the example file's own text stays unread
  });
});
