#!/usr/bin/env node
// mini-agent: ask a question about the project you're in. Skills come from .skills/ in that project.

import path from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import { Agent, DEFAULT_MODEL, type AgentEvent } from "./agent.js";
import { discoverSkills, type SkillSet } from "./skills.js";

const HELP = `Usage: mini-agent [options] [prompt]

  mini-agent "I'm new to this project, what should I do?"   one question, then exit
  mini-agent                                                 interactive session (/skills, /exit)

Options:
  -C, --cwd <dir>     project folder to work in (default: the current folder)
  -m, --model <id>    Claude model (default: ${DEFAULT_MODEL}, or $MINI_AGENT_MODEL)
      --skills        list the skills found and any problems with them, then exit
  -q, --quiet         don't show what the agent is doing, only its answer
  -h, --help          show this help

Needs ANTHROPIC_API_KEY (or an \`ant auth login\` profile).`;

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      cwd: { type: "string", short: "C" },
      model: { type: "string", short: "m" },
      skills: { type: "boolean" },
      quiet: { type: "boolean", short: "q" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(HELP);
    return 0;
  }

  const projectDir = path.resolve(values.cwd ?? process.cwd());
  const found = await discoverSkills(projectDir);
  if (values.skills) {
    printSkills(found, projectDir);
    return found.diagnostics.some((d) => d.level === "error") ? 1 : 0;
  }

  const trace = values.quiet ? () => {} : (line: string) => process.stderr.write(dim(`› ${line}`) + "\n");
  for (const d of found.diagnostics) trace(`${d.level}: ${path.relative(projectDir, d.location)}: ${d.message}`);
  trace(
    found.skills.length
      ? `${found.skills.length} skills available (descriptions only): ${found.skills.map((s) => s.name).join(", ")}`
      : "no skills found",
  );

  const anthropic = new Anthropic();
  const agent = new Agent({
    client: { create: (params) => anthropic.beta.messages.create(params) },
    projectDir,
    skills: found.skills,
    model: values.model ?? process.env.MINI_AGENT_MODEL ?? DEFAULT_MODEL,
    onEvent: (event) => trace(describe(event)),
  });

  const prompt = positionals.join(" ").trim();
  if (prompt) {
    console.log(await agent.ask(prompt));
    trace(`skills loaded into context: ${agent.activatedSkills.join(", ") || "none"}`);
    return 0;
  }
  return interactive(agent, found, projectDir);
}

async function interactive(agent: Agent, found: SkillSet, projectDir: string): Promise<number> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  console.log(`mini-agent in ${projectDir}. Ask anything; /skills lists skills, /exit quits.`);
  try {
    while (true) {
      const line = (await rl.question("\n> ")).trim();
      if (!line) continue;
      if (line === "/exit" || line === "/quit") return 0;
      if (line === "/skills") {
        printSkills(found, projectDir);
        console.log(`Loaded in this session: ${agent.activatedSkills.join(", ") || "none"}`);
        continue;
      }
      try {
        console.log(`\n${await agent.ask(line)}`);
      } catch (error) {
        console.error(explain(error));
      }
    }
  } catch (error) {
    // Ctrl+D / Ctrl+C close the prompt.
    if ((error as { code?: string }).code === "ABORT_ERR") return 0;
    throw error;
  } finally {
    rl.close();
  }
}

function describe(event: AgentEvent): string {
  switch (event.type) {
    case "skill":
      return `activated skill: ${event.name} (SKILL.md loaded into context)`;
    case "tool":
      return `${event.name}: ${event.summary}`;
    case "note":
      return event.text.replace(/\s+/g, " ");
  }
}

function printSkills({ skills, diagnostics }: SkillSet, projectDir: string): void {
  if (skills.length === 0) console.log("No skills found (looked in .skills/, .agents/skills/ and ~/.agents/skills/).");
  for (const skill of skills) {
    console.log(`${skill.name}  (${skill.scope}: ${path.relative(projectDir, skill.location)})\n  ${skill.description}\n`);
  }
  for (const d of diagnostics) console.log(`${d.level}: ${d.location}: ${d.message}`);
}

function explain(error: unknown): string {
  if (error instanceof Anthropic.AuthenticationError) return "Claude rejected the credentials. Check ANTHROPIC_API_KEY.";
  if (error instanceof Anthropic.RateLimitError) return "Rate limited by the Claude API. Try again in a moment.";
  if (error instanceof Anthropic.APIError) return `Claude API error ${error.status ?? ""}: ${error.message}`;
  if (error instanceof Error && /resolve authentication/i.test(error.message)) {
    return "No Claude credentials found. Set ANTHROPIC_API_KEY, or run `ant auth login`.";
  }
  return error instanceof Error ? error.message : String(error);
}

function dim(text: string): string {
  return process.stderr.isTTY ? `\x1b[2m${text}\x1b[0m` : text;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(explain(error));
    process.exit(1);
  },
);
