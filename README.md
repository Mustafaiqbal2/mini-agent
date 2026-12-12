# mini-agent

A small coding agent for the terminal. It's a Node.js CLI on Claude Sonnet (`claude-sonnet-5-5`) that implements the [Agent Skills specification](https://agentskills.io/specification). It reads the project it runs in, and it loads a skill only when your request calls for it.

## Try it

You need Node 22.12+, git, and Claude API credentials (`ANTHROPIC_API_KEY`, or `ant auth login`). One command clones it, installs, builds and asks the first question:

```sh
git clone https://github.com/Mustafaiqbal2/mini-agent && cd mini-agent && npm install && npm start -- "new to this project what should i do"
```

Example prompts, each with `npm start -- "<prompt>"`:

| Prompt | What should happen |
|---|---|
| `new to this project what should i do` | Activates **welcome-me**. The answer starts with `> Welcome to our agent!`, then explains this repo and gives first steps taken from its real files. |
| `what's the weather?` | No skill is activated. welcome-me's instructions never enter the context. |
| `write a changelog for the recent commits` | Activates **changelog-generator**, reads `git log` and writes user-facing release notes. |

The third skill, **internal-comms**, activates on something like `write a 3P update: we shipped skill discovery, next is streaming`. Its instructions then send the agent to `examples/3p-updates.md`, which is only read at that point.

I ran all four against live Sonnet 5.5 before submitting. This is the first one from a fresh clone, with the answer cut short:

```text
$ npm start -- "I'm new to this project, what should I do"

  ● skill welcome-me  read .skills/welcome-me/SKILL.md
  › list  ./  5 folders, 9 files
  › git   ls-files  27 lines
  › read  README.md  131 lines
  › read  package.json  44 lines

> Welcome to our agent!

mini-agent is a small, read-only coding agent for the terminal. It's a Node.js and TypeScript CLI on Claude Sonnet that implements the Agent Skills spec. …

✓ 9.2s · skill welcome-me · 5 tool calls · 15.7k tokens
```

While it works, the agent shows its progress on stderr. You see what Claude is doing, which skill it activated and how, and every file it read or command it ran. The answer goes to stdout, rendered as Markdown on a terminal and left raw when piped.

Other ways to run it:
- `npm start` alone opens a session. `/skills` lists the skills, `/welcome-me` runs one yourself, `/clear` starts over and `/exit` quits.
- `-q` prints only the answer, and `--skills` lists what was discovered along with any validation warnings.
- `-C <folder>` works on another project. The three skills come along, because they're built in.

## How it implements the spec

The spec is built on progressive disclosure: a short catalog first, a skill's instructions when a task needs them, and its other files only when those instructions point to them. The code keeps those three tiers apart.

1. **Discovery** (`src/skills.ts`).
   - Skill folders come from `.skills/` (the assignment's folder), `.agents/skills/`, `~/.agents/skills/`, and mini-agent's own built-in `.skills/`.
   - A project skill wins over a user skill with the same name, and both win over a built-in one. The shadowed skill gets a warning.
   - Validation is lenient, as the spec's client guide suggests. A name that breaks the rules or doesn't match its folder, or a field over its length limit, gets a warning, and the skill still loads.
   - A skill with no description, or YAML that can't be read, is skipped and reported. An unquoted colon, the usual hand-written YAML mistake, is retried once with the value quoted.
2. **Catalog.** The system prompt lists each skill's name, description and `SKILL.md` location in an `<available_skills>` block, and nothing more. Claude decides from the descriptions alone whether a skill fits. With no skills, there's no catalog at all.
3. **Activation.**
   - Claude activates a skill by reading its `SKILL.md` with `read_file`. This is the file-read approach from the spec's client guide, and the same way Command Code's own agent works.
   - The harness notices that read. It shows it, adds where the skill's relative paths point and which other files the skill has (listed, not read), and won't load the same instructions twice.
   - You can also activate a skill yourself with `/welcome-me`. Its instructions then go in with your message, wrapped in `<skill_content>`.
4. **Resources.** A skill's other files stay closed until its `SKILL.md` has been read. After that, Claude reads them when the instructions say to.

No other route lets a skill into the context either. Asking git for an inactive skill's files is refused, and `git log`, `show`, `diff` and `grep` leave those folders out. Without this, a changelog request could pull welcome-me's text in through the diff of the commit that added it.

## The gotchas

- **The registry's own `welcome-me` prints the wrong header.** The [Command Code skills registry](https://github.com/commandcodeai/agent-skills) has a `welcome-me` skill, but it requires `> Welcome to our Command Code assignment agent!`. Copied as is, it would fail the flow, so the one here is written from scratch.
- **"Should NOT be loaded into context" rules out the easy way:** putting every skill in the system prompt. Only the catalog goes up front. The tests check that a weather question sends none of welcome-me's instructions, even though its description is in the catalog.
- **The header has to come out exactly as written.** A terminal Markdown renderer would turn `> Welcome to our agent!` into a quote bar and drop the `>`. Here, quote lines print as written, and piped output is untouched. Claude's notes between tool calls go to stderr as progress, so the answer itself starts with the header.
- **The skills live in `.skills/`,** not the more common `.agents/skills/`. Both are scanned.
- **The registry has no "documentation" skill,** despite the example in the brief. I picked `changelog-generator`, which works on the repo's own git history, and `internal-comms`, which has resource files and so exercises the third tier of the spec.
- **It must be Sonnet.** The default is `claude-sonnet-5-5`. `--model` or `MINI_AGENT_MODEL` can override it.

## How it uses Claude's API

`src/agent.ts` is a hand-written tool loop on the official TypeScript SDK, so every step is visible:
- Each turn is streamed with `client.messages.stream()`, which lets the terminal show Claude thinking and writing live. `finalMessage()` gives the full reply.
- It handles the stop reasons `tool_use`, `pause_turn`, `max_tokens` and `refusal`. All tool results from one turn go back together in one message, and a failed tool goes back as `is_error` so Claude can recover from it.
- Thinking is adaptive, with `display: "summarized"`. On Sonnet 5.5, the short notes between tool calls come back as thinking, and by default that thinking is empty. Summaries are what the progress lines show.
- Effort is `medium`, the recommended level for agentic coding on Sonnet 5.5. `max_tokens` is 64k, because thinking counts toward it.
- The system prompt and the growing conversation are cached, so each turn re-reads earlier turns cheaply.
- Tool input streams eagerly and is validated with zod before a tool runs. Input that doesn't match comes back to Claude as an `INVALID_JSON` error.
- The conversation is only ever appended to. If a question fails, or you stop it with Ctrl+C, the conversation goes back to how it was before.

## The tools

The agent is read-only. It can look at and search the project, but not change it, which keeps it small and safe to run on anyone's machine. When a task needs an edit, it tells you what to change.

- **`read_file`**
  - Returns numbered lines, 2000 at a time, with a note saying where to continue.
  - A missing file gets "did you mean…", with close names in the same folder or the same name elsewhere in the project.
  - Re-reading an unchanged file returns a short note instead of the whole file again.
  - It refuses binary files, files outside the project, and files that may hold secrets (`.env`, private keys).
  - This is also the tool that activates skills.
- **`read_directory`** lists one folder.
- **`git`** runs read-only git commands: `log`, `show`, `diff`, `grep`, `ls-files` and a few more. Options that write files or start programs are refused.

## Code

```
src/skills.ts   discovery, validation, catalog
src/tools.ts    read_file, read_directory, git; skill activation; what the model may read
src/agent.ts    the tool loop and the system prompt
src/cli.ts      flags, one-shot and interactive modes, error messages
src/ui.ts       the terminal: progress on stderr, the answer on stdout
test/           tests that run the real SDK against a local fake of the Messages API
.skills/        welcome-me, changelog-generator, internal-comms
```

## Tests

```sh
npm test            # 31 tests, no API key needed
npm run typecheck   # src and tests
```

The tests start a small local server that speaks the Messages API's streaming format and point the real SDK at it. They cover:
- the welcome-me flow, where the catalog carries no instructions, they arrive only after the `SKILL.md` read, and the answer starts with the header;
- the weather prompt, where no skill is activated;
- `/skill`, follow-up questions, rollback after an API error or Ctrl+C, refusals, `max_tokens`, and the exact request settings;
- discovery, precedence and validation;
- `read_file` windows, suggestions and refusals, and skill files staying closed in both `read_file` and git;
- the terminal rendering.

## Time spent

About an hour in total, including the first rough draft. The second pass, after reading Command Code's docs and registry more closely, brought activation through `read_file`, the terminal UI, code search and the tests against a fake API.

## Challenges

- **Matching without keyword rules.** The spec leaves the choice of skill to the model, so the description does all the work. welcome-me's description is written for how people actually ask, like "new to this project what should i do", and not just "onboarding".
- **Activation by reading a file, without back doors.** My first version used a dedicated `activate_skill` tool. Activating through `read_file` is simpler and closer to the spec, but it opened other routes: a skill's resource files, and git history that contains the skill. Both now stay closed until the skill is active.
- **Sonnet 5.5 going quiet.** Its notes between tool calls arrive as thinking, which is empty by default, so the terminal showed nothing while it worked. Asking for summarized thinking turned those notes into the live progress lines.
- **Printing the header exactly.** Making answers look good in a terminal and printing `> Welcome to our agent!` exactly as written pull in opposite directions, so quote lines are the one thing the renderer leaves alone.

## How AI was used

Built with Claude Code. I set the direction: follow the spec's file-read activation, make the CLI feel right, and keep the agent small. Claude Code researched the spec and the registry with me, wrote most of the code and tests, and checked each API setting against the current Claude docs. Every change went in with tests that run it against the fake API.

## Skills and licenses

- `welcome-me`: written for this project (MIT).
- `changelog-generator`: from the [Command Code skills registry](https://github.com/commandcodeai/agent-skills) (MIT).
- `internal-comms`: from the same registry. It's Apache-2.0, and its `LICENSE.txt` is kept in its folder.

The rest of the code is MIT.
