// Runs the assignment's flows against the real Claude API and checks the outcome.
// Usage: npm run build && npm run live-check   (needs ANTHROPIC_API_KEY or `ant auth login`)

import path from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { Agent } from "./agent.js";
import { discoverSkills } from "./skills.js";

const projectDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const cases = [
  {
    prompt: "new to this project what should i do",
    check: (answer: string, skills: string[]) =>
      skills.includes("welcome-me") && answer.split("\n")[0]?.trim() === "> Welcome to our agent!",
    expect: 'activates welcome-me and starts with "> Welcome to our agent!"',
  },
  {
    prompt: "what's the weather?",
    check: (_: string, skills: string[]) => skills.length === 0,
    expect: "loads no skill",
  },
  {
    prompt: "write a changelog for the recent commits",
    check: (_: string, skills: string[]) => skills.includes("changelog-generator") && !skills.includes("welcome-me"),
    expect: "activates changelog-generator only",
  },
];

const { skills } = await discoverSkills(projectDir);
const anthropic = new Anthropic();
let failed = 0;

for (const c of cases) {
  // A fresh agent per prompt, so one case can't leak a loaded skill into the next.
  const agent = new Agent({ client: { create: (p) => anthropic.beta.messages.create(p) }, projectDir, skills });
  const answer = await agent.ask(c.prompt);
  const ok = c.check(answer, agent.activatedSkills);
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  "${c.prompt}" ${c.expect}`);
  console.log(`      skills loaded: ${agent.activatedSkills.join(", ") || "none"}`);
  console.log(`      answer starts: ${JSON.stringify(answer.slice(0, 80))}\n`);
}

console.log(failed ? `${failed} of ${cases.length} checks failed.` : `All ${cases.length} checks passed.`);
process.exit(failed ? 1 : 0);
