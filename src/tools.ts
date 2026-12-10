// The tools the model can call. The agent is read-only on purpose: it can look at the
// project and its git history, and load skills, but it can't change anything.

import { execFile } from "node:child_process";
import { readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import { skillContent, type Skill } from "./skills.js";

const run = promisify(execFile);

type Tool = Anthropic.Beta.BetaTool;
type ToolUse = Anthropic.Beta.BetaToolUseBlock;
type ToolResult = Anthropic.Beta.BetaToolResultBlockParam;

export type ToolEvent =
  | { type: "skill"; name: string }
  | { type: "tool"; name: string; summary: string };

/** A tool failure the model should see (and can recover from), as opposed to a bug. */
class ToolError extends Error {}

const MAX_FILE_CHARS = 100_000;
const MAX_GIT_CHARS = 30_000;
const MAX_LIST_ENTRIES = 300;

export class Toolbox {
  /** Skills the model has activated in this session, by name. */
  readonly activated = new Set<string>();
  readonly definitions: Tool[];
  private readonly skillsByName: Map<string, Skill>;

  constructor(
    private readonly projectDir: string,
    skills: Skill[],
    private readonly onEvent: (event: ToolEvent) => void = () => {},
  ) {
    this.skillsByName = new Map(skills.map((s) => [s.name, s]));
    this.definitions = toolDefinitions(skills);
  }

  async run(call: ToolUse): Promise<ToolResult> {
    try {
      const content = await this.dispatch(call.name, call.input as Record<string, unknown>);
      return { type: "tool_result", tool_use_id: call.id, content };
    } catch (error) {
      if (!(error instanceof ToolError) && !isFsError(error)) throw error;
      return { type: "tool_result", tool_use_id: call.id, content: error.message, is_error: true };
    }
  }

  private dispatch(name: string, input: Record<string, unknown>): Promise<string> {
    switch (name) {
      case "activate_skill":
        return this.activateSkill(String(input.name));
      case "list_files":
        return this.listFiles(String(input.path));
      case "read_file":
        return this.readFile(String(input.path));
      case "git":
        return this.git(Array.isArray(input.args) ? input.args.map(String) : []);
      default:
        throw new ToolError(`Unknown tool: ${name}`);
    }
  }

  private async activateSkill(name: string): Promise<string> {
    const skill = this.skillsByName.get(name);
    if (!skill) throw new ToolError(`No skill named "${name}".`);
    if (this.activated.has(name)) return `The ${name} skill is already loaded earlier in this conversation. Follow it from there.`;

    this.activated.add(name);
    this.onEvent({ type: "skill", name });
    return skillContent(skill);
  }

  private async listFiles(target: string): Promise<string> {
    const dir = await this.resolve(target);
    this.onEvent({ type: "tool", name: "list_files", summary: this.display(dir) });

    const entries = (await readdir(dir, { withFileTypes: true }))
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
      .sort();
    const shown = entries.slice(0, MAX_LIST_ENTRIES);
    const more = entries.length - shown.length;
    return shown.join("\n") + (more > 0 ? `\n… and ${more} more` : "") || "(empty folder)";
  }

  private async readFile(target: string): Promise<string> {
    const file = await this.resolve(target);
    if (isSecretFile(file)) throw new ToolError(`${target} looks like a secrets file, so it isn't sent to the model.`);
    this.onEvent({ type: "tool", name: "read_file", summary: this.display(file) });

    const text = await readFile(file, "utf8");
    if (text.length <= MAX_FILE_CHARS) return text;
    return `${text.slice(0, MAX_FILE_CHARS)}\n\n[truncated: showing ${MAX_FILE_CHARS} of ${text.length} characters]`;
  }

  private async git(args: string[]): Promise<string> {
    checkReadOnlyGit(args);
    const [subcommand, ...rest] = args;

    // Git can print a skill's files too (git show HEAD:.skills/x/SKILL.md, or any diff), so the
    // same rule as read_file applies: an inactive skill's files stay out of the output.
    const hidden = this.inactiveSkillDirs();
    const touched = hidden.find((dir) => rest.some((arg) => arg.replace(/\\/g, "/").includes(dir)));
    if (touched) throw new ToolError(`${touched} belongs to a skill that isn't active. Activate the skill first if the task needs it.`);
    const pathspecs = hidden.length > 0 && printsFileContents(subcommand!, rest) ? excluding(rest, hidden) : rest;

    this.onEvent({ type: "tool", name: "git", summary: `git ${args.join(" ")}` });
    const safety = ["diff", "log", "show"].includes(subcommand!) ? ["--no-ext-diff", "--no-textconv"] : [];
    try {
      const { stdout } = await run("git", ["--no-pager", "-c", "core.fsmonitor=false", subcommand!, ...safety, ...pathspecs], {
        cwd: this.projectDir,
        timeout: 15_000,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      });
      const out = stdout.trim() || "(no output)";
      return out.length <= MAX_GIT_CHARS ? out : `${out.slice(0, MAX_GIT_CHARS)}\n[truncated]`;
    } catch (error) {
      const stderr = (error as { stderr?: string }).stderr?.trim();
      throw new ToolError(stderr || (error as Error).message);
    }
  }

  /**
   * Resolves a path the model gave us and checks it may be read: it must be inside the project
   * or inside a skill the model has activated. Files of skills that aren't active stay out of
   * reach, so a skill can only enter the context through activate_skill.
   */
  private async resolve(target: string): Promise<string> {
    const real = await realpath(path.resolve(this.projectDir, target));
    const projectRoot = await realpath(this.projectDir);

    for (const skill of this.skillsByName.values()) {
      const skillDir = await realpath(skill.dir).catch(() => skill.dir);
      if (!isInside(real, skillDir)) continue;
      if (this.activated.has(skill.name)) return real;
      throw new ToolError(`${target} belongs to the ${skill.name} skill. Activate the skill first if the task needs it.`);
    }
    if (isInside(real, projectRoot)) return real;
    throw new ToolError(`${target} is outside the project.`);
  }

  /** Folders of project skills that haven't been activated, relative to the project, with / separators. */
  private inactiveSkillDirs(): string[] {
    return [...this.skillsByName.values()]
      .filter((skill) => !this.activated.has(skill.name) && isInside(skill.dir, this.projectDir))
      .map((skill) => path.relative(this.projectDir, skill.dir).split(path.sep).join("/"));
  }

  private display(file: string): string {
    return path.relative(this.projectDir, file) || ".";
  }
}

const PATCH_FLAG = /^(-p|-u|--patch|--patch-with-stat|--patch-with-raw|-U\d*|--unified(=\d+)?|--word-diff(=.+)?)$/;

/** show and diff print file contents by default; log only with a patch flag. */
function printsFileContents(subcommand: string, args: string[]): boolean {
  return subcommand === "show" || subcommand === "diff" || (subcommand === "log" && args.some((a) => PATCH_FLAG.test(a)));
}

/** Adds exclude pathspecs for the given folders, after any pathspecs the model already gave. */
function excluding(args: string[], dirs: string[]): string[] {
  const excludes = dirs.map((dir) => `:(exclude)${dir}`);
  return args.includes("--") ? [...args, ...excludes] : [...args, "--", ".", ...excludes];
}

function toolDefinitions(skills: Skill[]): Tool[] {
  const tools: Tool[] = [];
  // No skills, no activation tool: the spec says not to register it then.
  if (skills.length > 0) {
    tools.push({
      name: "activate_skill",
      description:
        "Load the full instructions of one of the available skills. Call it when the user's task matches a skill's description, before you start the task.",
      input_schema: {
        type: "object",
        properties: { name: { type: "string", enum: skills.map((s) => s.name), description: "The skill's name." } },
        required: ["name"],
        additionalProperties: false,
      },
      strict: true,
    });
  }
  tools.push(
    {
      name: "list_files",
      description: "List the files and folders in a folder of the project, or of an activated skill. Folders end with /. Use \".\" for the project root.",
      input_schema: pathSchema("Folder path, relative to the project root, or absolute."),
      strict: true,
    },
    {
      name: "read_file",
      description: "Read a text file of the project, or a file of an activated skill (use the absolute path from its skill directory).",
      input_schema: pathSchema("File path, relative to the project root, or absolute."),
      strict: true,
    },
    {
      name: "git",
      description: `Run a read-only git command in the project. Allowed subcommands: ${[...READ_ONLY_GIT].join(", ")} (tag only for listing). Pass the arguments without "git", for example ["log", "--oneline", "-20"].`,
      input_schema: {
        type: "object",
        properties: { args: { type: "array", items: { type: "string" }, description: "Arguments after \"git\"." } },
        required: ["args"],
        additionalProperties: false,
      },
      strict: true,
    },
  );
  return tools;
}

function pathSchema(description: string): Tool["input_schema"] {
  return {
    type: "object",
    properties: { path: { type: "string", description } },
    required: ["path"],
    additionalProperties: false,
  };
}

const READ_ONLY_GIT = new Set(["log", "show", "diff", "status", "describe", "shortlog", "rev-parse", "ls-files", "blame", "tag"]);
// Flags that write files or read outside the repository even on a read-only subcommand.
const BLOCKED_FLAG = /^--(output|no-index|ext-diff|textconv)\b/;
// `git tag NAME` creates a tag; only listing flags are allowed.
const TAG_LIST_FLAG = /^(-l|--list|-n\d*|--sort=.+|--contains(=.+)?|--merged(=.+)?|--no-merged(=.+)?|--points-at(=.+)?|--format=.+)$/;

export function checkReadOnlyGit(args: string[]): void {
  const [subcommand, ...rest] = args;
  if (!subcommand || !READ_ONLY_GIT.has(subcommand)) {
    throw new ToolError(`git ${subcommand ?? ""} is not allowed. Read-only subcommands only: ${[...READ_ONLY_GIT].join(", ")}.`);
  }
  const blocked = rest.find((arg) => BLOCKED_FLAG.test(arg));
  if (blocked) throw new ToolError(`git option ${blocked} is not allowed here.`);
  if (subcommand === "tag") {
    // Tag-name patterns are fine once -l/--list makes it a listing.
    const listing = rest.includes("-l") || rest.includes("--list");
    if (!rest.every((arg) => TAG_LIST_FLAG.test(arg) || (listing && !arg.startsWith("-")))) {
      throw new ToolError("git tag is only allowed for listing tags (for example: tag --list, tag --sort=-creatordate).");
    }
  }
}

const SECRET_FILE = /^(\.env(\..+)?|.*\.(pem|key|p12|pfx)|id_(rsa|ed25519|ecdsa)(\.pub)?|\.npmrc|\.netrc)$/i;

function isSecretFile(file: string): boolean {
  const name = path.basename(file);
  return SECRET_FILE.test(name) && name !== ".env.example";
}

function isInside(file: string, dir: string): boolean {
  const relative = path.relative(dir, file);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function isFsError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && typeof (error as NodeJS.ErrnoException).code === "string";
}
