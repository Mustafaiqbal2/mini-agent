// Agent Skills (https://agentskills.io/specification): discovery, validation, the catalog
// the model sees at startup, and the content it gets when it activates a skill.
//
// Progressive disclosure is the point of the spec, so this file keeps three tiers apart:
//   1. catalog  - only `name` + `description` of every skill go into the system prompt;
//   2. activate - the SKILL.md body is read and returned only when the model asks for it;
//   3. resources - files next to SKILL.md are listed on activation, read only on demand.

import { readdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";

export interface Skill {
  name: string;
  description: string;
  /** Absolute path of the SKILL.md file. */
  location: string;
  /** Absolute path of the skill's folder (the parent of SKILL.md). */
  dir: string;
  scope: "project" | "user";
}

export interface Diagnostic {
  level: "warning" | "error";
  location: string;
  message: string;
}

export interface SkillSet {
  skills: Skill[];
  diagnostics: Diagnostic[];
}

/** Where skills are looked for, highest priority first. Project skills override user skills. */
export function skillRoots(projectDir: string, homeDir = os.homedir()) {
  return [
    { dir: path.join(projectDir, ".skills"), scope: "project" as const },
    { dir: path.join(projectDir, ".agents", "skills"), scope: "project" as const },
    { dir: path.join(homeDir, ".agents", "skills"), scope: "user" as const },
  ];
}

export async function discoverSkills(projectDir: string, homeDir = os.homedir()): Promise<SkillSet> {
  const skills = new Map<string, Skill>();
  const diagnostics: Diagnostic[] = [];

  for (const root of skillRoots(projectDir, homeDir)) {
    for (const file of await findSkillFiles(root.dir)) {
      const parsed = await parseSkillFile(file);
      diagnostics.push(...parsed.diagnostics);
      if (!parsed.skill) continue;

      const existing = skills.get(parsed.skill.name);
      if (existing) {
        diagnostics.push({
          level: "warning",
          location: file,
          message: `skill "${parsed.skill.name}" is already defined at ${existing.location}; that one wins`,
        });
        continue;
      }
      skills.set(parsed.skill.name, { ...parsed.skill, scope: root.scope });
    }
  }

  const sorted = [...skills.values()].sort((a, b) => a.name.localeCompare(b.name));
  return { skills: sorted, diagnostics };
}

const MAX_DEPTH = 4;
const MAX_DIRS = 2000;
const SKIPPED_DIRS = new Set([".git", "node_modules"]);

/** Folders that contain a file named exactly SKILL.md. A skill's own subfolders are its resources, not more skills. */
async function findSkillFiles(root: string): Promise<string[]> {
  const found: string[] = [];
  const queue: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }];
  let visited = 0;

  while (queue.length > 0 && visited < MAX_DIRS) {
    const { dir, depth } = queue.shift()!;
    visited++;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);

    if (depth > 0 && entries.some((e) => e.isFile() && e.name === "SKILL.md")) {
      found.push(path.join(dir, "SKILL.md"));
      continue;
    }
    if (depth >= MAX_DEPTH) continue;
    for (const entry of entries) {
      if (entry.isDirectory() && !SKIPPED_DIRS.has(entry.name)) {
        queue.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
      }
    }
  }
  return found.sort();
}

const NAME_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

/**
 * Reads one SKILL.md. Follows the spec's "lenient validation" advice for clients:
 * cosmetic problems (name/folder mismatch, bad characters, lengths) are warnings and the
 * skill still loads; a skill without a description or with unreadable YAML is skipped,
 * because the model can't decide when to use it.
 */
export async function parseSkillFile(file: string): Promise<{ skill?: Omit<Skill, "scope">; diagnostics: Diagnostic[] }> {
  const diagnostics: Diagnostic[] = [];
  const warn = (message: string) => diagnostics.push({ level: "warning", location: file, message });
  const fail = (message: string) => {
    diagnostics.push({ level: "error", location: file, message });
    return { diagnostics };
  };

  const text = await readFile(file, "utf8");
  const match = FRONTMATTER.exec(text);
  if (!match) return fail("no YAML frontmatter (the file must start with ---)");

  const meta = parseFrontmatter(match[1]!);
  if (!meta) return fail("frontmatter is not valid YAML");

  const dir = path.dirname(file);
  const folderName = path.basename(dir);

  const description = typeof meta.description === "string" ? meta.description.trim() : "";
  if (!description) return fail("description is missing or empty");
  if (description.length > 1024) warn(`description is ${description.length} characters (max 1024)`);

  let name = typeof meta.name === "string" ? meta.name.trim() : "";
  if (!name) {
    warn(`name is missing; using the folder name "${folderName}"`);
    name = folderName;
  }
  if (name.length > 64) warn(`name is ${name.length} characters (max 64)`);
  if (!NAME_PATTERN.test(name)) {
    warn(`name "${name}" should be lowercase letters, digits and single hyphens, not starting or ending with a hyphen`);
  }
  if (name !== folderName) warn(`name "${name}" does not match its folder "${folderName}"`);

  if (typeof meta.compatibility === "string" && meta.compatibility.length > 500) {
    warn(`compatibility is ${meta.compatibility.length} characters (max 500)`);
  }
  if (meta.metadata !== undefined && !isStringMap(meta.metadata)) {
    warn("metadata should map string keys to string values");
  }

  return { skill: { name, description, location: file, dir }, diagnostics };
}

/** The most common hand-written mistake is an unquoted colon in a value; retry once with values quoted. */
function parseFrontmatter(yaml: string): Record<string, unknown> | undefined {
  for (const source of [yaml, quoteTopLevelValues(yaml)]) {
    try {
      const value: unknown = parseYaml(source);
      if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch {
      // try the next form
    }
  }
  return undefined;
}

function quoteTopLevelValues(yaml: string): string {
  return yaml.replace(/^([A-Za-z][\w-]*):[ \t]+(?!["'|>])(.+)$/gm, (_, key: string, value: string) => `${key}: ${JSON.stringify(value.trim())}`);
}

function isStringMap(value: unknown): boolean {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.values(value).every((v) => typeof v === "string");
}

/** Tier 1: what the model sees at startup. No bodies, no resources: descriptions decide activation. */
export function skillCatalog(skills: Skill[]): string {
  if (skills.length === 0) return "";
  const entries = skills
    .map((s) => `  <skill>\n    <name>${escapeXml(s.name)}</name>\n    <description>${escapeXml(s.description)}</description>\n  </skill>`)
    .join("\n");
  return `<available_skills>\n${entries}\n</available_skills>`;
}

/** Tier 2: the skill's instructions, read from disk at the moment the model activates it. */
export async function skillContent(skill: Skill): Promise<string> {
  const text = await readFile(skill.location, "utf8");
  const body = text.replace(FRONTMATTER, "").trim();
  const resources = await listResources(skill.dir);

  const resourceBlock = resources.length
    ? `\n\n<skill_resources>\n${resources.map((f) => `  <file>${escapeXml(f)}</file>`).join("\n")}\n</skill_resources>`
    : "";

  return [
    `<skill_content name="${escapeXml(skill.name)}">`,
    body,
    "",
    `Skill directory: ${skill.dir}`,
    "Relative paths in this skill are relative to the skill directory.",
  ].join("\n") + resourceBlock + "\n</skill_content>";
}

const MAX_RESOURCES = 50;

/** Tier 3 is on demand: list the skill's other files (relative paths) without reading them. */
async function listResources(dir: string): Promise<string[]> {
  const files: string[] = [];
  const walk = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      if (files.length >= MAX_RESOURCES) return;
      const full = path.join(current, entry.name);
      if (entry.isDirectory() && !SKIPPED_DIRS.has(entry.name)) await walk(full);
      else if (entry.isFile() && full !== path.join(dir, "SKILL.md")) {
        files.push(path.relative(dir, full).split(path.sep).join("/"));
      }
    }
  };
  await walk(dir);
  return files.sort();
}

function escapeXml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
