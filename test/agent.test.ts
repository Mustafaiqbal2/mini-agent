import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import type Anthropic from "@anthropic-ai/sdk";
import { beforeAll, describe, expect, it } from "vitest";
import { Agent, type AgentEvent, type ModelClient } from "../src/agent.js";
import { checkReadOnlyGit } from "../src/tools.js";
import { discoverSkills, type Skill } from "../src/skills.js";
import { tempDir } from "./temp.js";

type Params = Anthropic.Beta.MessageCreateParamsNonStreaming;
type Block = Anthropic.Beta.BetaContentBlock;

const run = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WELCOME_BODY = "Your answer must start with this exact line";

let skills: Skill[];
beforeAll(async () => {
  ({ skills } = await discoverSkills(repoRoot, await tempDir()));
});

/** A stand-in for Claude: each step checks the request it gets and returns the next reply. */
function scriptedClient(steps: ((params: Params) => Block[])[]) {
  const requests: Params[] = [];
  const client: ModelClient = {
    async create(params) {
      requests.push(structuredClone(params));
      const step = steps[requests.length - 1];
      if (!step) throw new Error("the model was called more often than scripted");
      const content = step(params);
      const stop_reason = content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn";
      return { id: "msg", type: "message", role: "assistant", model: params.model, content, stop_reason } as unknown as Anthropic.Beta.BetaMessage;
    },
  };
  return { client, requests };
}

const text = (t: string) => ({ type: "text", text: t, citations: null }) as Block;
const toolUse = (id: string, name: string, input: object) => ({ type: "tool_use", id, name, input }) as Block;

function lastToolResults(params: Params): Anthropic.Beta.BetaToolResultBlockParam[] {
  const last = params.messages.at(-1)!;
  return (last.content as Anthropic.Beta.BetaToolResultBlockParam[]).filter((b) => b.type === "tool_result");
}

describe("welcome-me flow", () => {
  it("activates the skill, loads its body only then, and returns the final answer with the header on top", async () => {
    const events: AgentEvent[] = [];
    const { client, requests } = scriptedClient([
      (params) => {
        expect(params.model).toBe("claude-sonnet-5-5");
        expect(params.system).toContain("<name>welcome-me</name>");
        expect(JSON.stringify(params)).not.toContain(WELCOME_BODY);
        return [text("Let me load the onboarding skill."), toolUse("t1", "activate_skill", { name: "welcome-me" })];
      },
      (params) => {
        const [result] = lastToolResults(params);
        expect(result?.content).toContain('<skill_content name="welcome-me">');
        expect(result?.content).toContain(WELCOME_BODY);
        return [toolUse("t2", "read_file", { path: "package.json" })];
      },
      (params) => {
        expect(lastToolResults(params)[0]?.content).toContain('"name": "mini-agent"');
        return [text("> Welcome to our agent!\n\nThis is mini-agent, a small CLI…")];
      },
    ]);

    const agent = new Agent({ client, projectDir: repoRoot, skills, onEvent: (e) => events.push(e) });
    const answer = await agent.ask("new to this project what should i do");

    expect(answer.split("\n")[0]).toBe("> Welcome to our agent!");
    expect(agent.activatedSkills).toEqual(["welcome-me"]);
    expect(events).toContainEqual({ type: "note", text: "Let me load the onboarding skill." });
    expect(events).toContainEqual({ type: "skill", name: "welcome-me" });
    expect(requests).toHaveLength(3);
  });
});

describe("unrelated prompt", () => {
  it("never puts a skill body into the context", async () => {
    const { client, requests } = scriptedClient([() => [text("I can't check live weather from here.")]]);
    const agent = new Agent({ client, projectDir: repoRoot, skills });

    expect(await agent.ask("what's the weather?")).toBe("I can't check live weather from here.");
    expect(agent.activatedSkills).toEqual([]);
    expect(JSON.stringify(requests)).not.toContain(WELCOME_BODY);
  });
});

describe("skill resources", () => {
  it("can't be read before the skill is activated, and can after", async () => {
    const example = path.join(repoRoot, ".skills", "internal-comms", "examples", "3p-updates.md");
    const { client, requests } = scriptedClient([
      () => [toolUse("t1", "read_file", { path: example })],
      () => [toolUse("t2", "activate_skill", { name: "internal-comms" }), toolUse("t3", "activate_skill", { name: "internal-comms" })],
      () => [toolUse("t4", "read_file", { path: example })],
      () => [text("Here is your 3P update.")],
    ]);
    const agent = new Agent({ client, projectDir: repoRoot, skills });
    await agent.ask("write a 3P update for the platform team");

    const [refused] = lastToolResults(requests[1]!);
    expect(refused).toMatchObject({ is_error: true });
    expect(refused?.content).toMatch(/belongs to the internal-comms skill/);

    const [first, second] = lastToolResults(requests[2]!);
    expect(first?.content).toContain('<skill_content name="internal-comms">');
    expect(second?.content).toMatch(/already loaded/);

    expect(lastToolResults(requests[3]!)[0]?.content).toContain("3P updates stand for");
  });
});

describe("file access", () => {
  it("refuses paths outside the project and secrets files", async () => {
    const parent = await tempDir();
    const project = path.join(parent, "project");
    await mkdir(project);
    await writeFile(path.join(parent, "outside.txt"), "not yours");
    await writeFile(path.join(project, ".env"), "API_KEY=secret");
    await writeFile(path.join(project, "README.md"), "hello");
    const { client, requests } = scriptedClient([
      () => [
        toolUse("t1", "read_file", { path: "../outside.txt" }),
        toolUse("t2", "read_file", { path: ".env" }),
        toolUse("t3", "read_file", { path: "README.md" }),
      ],
      () => [text("done")],
    ]);
    await new Agent({ client, projectDir: project, skills: [] }).ask("read things");

    const [outside, secret, readme] = lastToolResults(requests[1]!);
    expect(outside).toMatchObject({ is_error: true, content: expect.stringMatching(/outside the project/) });
    expect(secret).toMatchObject({ is_error: true, content: expect.stringMatching(/secrets file/) });
    expect(readme).toMatchObject({ content: "hello" });
    expect(JSON.stringify(requests)).not.toContain("API_KEY=secret");
  });

  it("offers no activate_skill tool when there are no skills", async () => {
    const { client, requests } = scriptedClient([() => [text("hi")]]);
    await new Agent({ client, projectDir: repoRoot, skills: [] }).ask("hello");
    expect(requests[0]!.tools!.map((t) => ("name" in t ? t.name : ""))).toEqual(["list_files", "read_file", "git"]);
    expect(requests[0]!.system).not.toContain("available_skills");
  });
});

describe("git and skills", () => {
  it("keeps an inactive skill's files out of git output, and lets them through once it's active", async () => {
    const project = await tempDir();
    await mkdir(path.join(project, ".skills", "demo"), { recursive: true });
    await writeFile(path.join(project, ".skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: A demo skill.\n---\nSECRET-BODY\n");
    await writeFile(path.join(project, "app.js"), "console.log('app')\n");
    const git = (...args: string[]) => run("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: project });
    await git("init", "-q");
    await git("add", ".");
    await git("commit", "-q", "-m", "first commit");

    const { skills: demoSkills } = await discoverSkills(project, await tempDir());
    const { client, requests } = scriptedClient([
      () => [toolUse("t1", "git", { args: ["show", "HEAD"] }), toolUse("t2", "git", { args: ["show", "HEAD:.skills/demo/SKILL.md"] })],
      () => [toolUse("t3", "activate_skill", { name: "demo" })],
      () => [toolUse("t4", "git", { args: ["show", "HEAD"] })],
      () => [text("done")],
    ]);
    await new Agent({ client, projectDir: project, skills: demoSkills }).ask("what changed?");

    const [show, showFile] = lastToolResults(requests[1]!);
    expect(show?.content).toContain("console.log('app')");
    expect(show?.content).not.toContain("SECRET-BODY");
    expect(showFile).toMatchObject({ is_error: true, content: expect.stringMatching(/isn't active/) });
    expect(lastToolResults(requests[3]!)[0]?.content).toContain("SECRET-BODY");
  });
});

describe("read-only git", () => {
  it("allows reading history", () => {
    expect(() => checkReadOnlyGit(["log", "--oneline", "-20"])).not.toThrow();
    expect(() => checkReadOnlyGit(["tag", "--sort=-creatordate"])).not.toThrow();
    expect(() => checkReadOnlyGit(["tag", "-l", "v1.*"])).not.toThrow();
  });

  it("refuses anything that writes", () => {
    expect(() => checkReadOnlyGit(["push"])).toThrow(/not allowed/);
    expect(() => checkReadOnlyGit(["commit", "-m", "x"])).toThrow(/not allowed/);
    expect(() => checkReadOnlyGit(["tag", "v9.9.9"])).toThrow(/only allowed for listing/);
    expect(() => checkReadOnlyGit(["log", "--output=/tmp/x"])).toThrow(/not allowed/);
    expect(() => checkReadOnlyGit(["diff", "--no-index", "/etc/hosts", "a"])).toThrow(/not allowed/);
  });
});
