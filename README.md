# mini-agent

A small coding agent for the terminal. It's a Node.js CLI on Claude Sonnet (`claude-sonnet-5-5`) that implements the [Agent Skills specification](https://agentskills.io/specification). It reads the project it runs in, and it loads a skill only when your request calls for it.

## Try it

You need Node 22.12+ and an Anthropic API key (`ANTHROPIC_API_KEY`, or `ant auth login`). One command clones it, installs, builds and asks the first question:

```sh
git clone https://github.com/Mustafaiqbal2/mini-agent && cd mini-agent && npm install && npm start -- "new to this project what should i do"
```

After that, `npm start -- "<prompt>"` asks one question. `npm start` alone opens an interactive session, where `/skills` lists the skills and `/exit` quits.

Example prompts:

| Prompt | What should happen |
|---|---|
| `new to this project what should i do` | Activates **welcome-me**. The answer starts with `> Welcome to our agent!`, then gives an overview of this repo and first steps taken from its real files. |
| `what's the weather?` | Loads no skill. The welcome-me instructions never enter the context. |
| `write a changelog for the recent commits` | Activates **changelog-generator**, reads `git log` and writes user-facing release notes. |
| `write a 3P update for the platform team: we shipped skill discovery, next is streaming, blocked on API keys for CI` | Activates **internal-comms**. That skill sends the agent to `examples/3p-updates.md`, which is read only at that moment. |

Lines starting with `›` go to stderr and show what the agent is doing: which skills are available, which one it activated and which files it read. The answer itself goes to stdout. Add `-q` to see only the answer, or run `npm start -- --skills` to see what was discovered and any validation warnings.

## How it implements the spec

The spec is built around progressive disclosure, so the code keeps its three tiers separate (`src/skills.ts`):

1. **Catalog (startup).** The agent scans `.skills/`, `.agents/skills/` and `~/.agents/skills/` for folders that contain a `SKILL.md`. Project skills win over user skills with the same name. Only each skill's `name` and `description` go into the system prompt, as an `<available_skills>` block. The description is the only thing the model uses to decide whether a skill applies.
2. **Instructions (activation).** When a task matches a description, the model calls the `activate_skill` tool. Only then is the `SKILL.md` body read from disk. It comes back as `<skill_content>`, together with the skill's directory and a list of its other files. A skill that's already active isn't loaded twice.
3. **Resources (on demand).** The resource files are listed, not read. The model reads one with `read_file` only when the instructions point to it.

Validation is lenient, as the spec suggests for clients:
- A name that breaks the naming rules or doesn't match its folder, or a field over its length limit, gives a warning and the skill still loads.
- A skill with no description or with unreadable YAML is skipped and reported, because the model would have no way to know when to use it.
- An unquoted colon in a description, the most common hand-written YAML mistake, is retried once with the value quoted.

When there are no skills, neither the catalog nor the `activate_skill` tool is sent.

## The gotchas

- **The registry's own `welcome-me` prints the wrong header.** The [skills registry](https://github.com/commandcodeai/agent-skills) has a `welcome-me` skill, but it requires `> Welcome to our Command Code assignment agent!`. The assignment asks for `> Welcome to our agent!`. Copying it would fail the flow, so the `welcome-me` skill here is written from scratch.
- **"Not loaded into context" rules out the easy shortcut of putting every skill body in the system prompt.** Only the catalog is sent up front. A test checks that for `what's the weather?` the welcome-me instruction text appears nowhere in any request.
- **The model could still read a skill's files directly**, which would load the skill by the back door. `read_file` and `list_files` refuse paths inside a skill until that skill has been activated. The same goes for git: `git show HEAD:.skills/...` is refused, and diffs leave out inactive skills' folders, so asking for a changelog can't pull welcome-me's instructions in through the initial commit.
- **The header has to come first.** Models often write "Let me look at the project…" before calling tools. The CLI prints that kind of in-between text to stderr as progress, so the final answer reaches stdout untouched, header on its first line.
- **The model must be Sonnet.** The default is `claude-sonnet-5-5`. `--model` or `MINI_AGENT_MODEL` can override it.

## Code

```
src/skills.ts      discovery, validation, catalog, activation content
src/tools.ts       activate_skill, list_files, read_file, read-only git; path sandbox
src/agent.ts       the tool loop and the system prompt
src/cli.ts         argument parsing, one-shot and interactive modes, error messages
src/live-check.ts  runs the example prompts against the real API and checks the outcome
test/              unit tests with a scripted stand-in for Claude
.skills/           welcome-me, changelog-generator, internal-comms
```

How it uses the Claude API:
- The tool loop is written by hand (`src/agent.ts`), so it's easy to follow:
  - It handles `tool_use`, `pause_turn`, `refusal` and `max_tokens`.
  - All tool results from one turn go back in one message.
  - A failed tool call goes back as `is_error`, so the model can recover from it.
- Tool schemas use `strict: true`, so tool inputs always match their schema.
- Effort is `medium`, which suits an agent loop on Sonnet.
- The request opts into server-side fallback (`fallbacks: "default"`). If a safety classifier declines a request, the API retries it on a fallback model instead of failing the turn.

The agent can't change anything: the file tools are read-only and git is limited to read-only subcommands. Paths outside the project are refused, and so are files like `.env` and private keys.

## Tests

```sh
npm test            # 19 unit tests, no API key needed
npm run typecheck   # src and tests
npm run live-check  # the example prompts against the real API (uses your key)
```

The unit tests drive the real agent loop with a scripted stand-in for Claude. Each step checks the request the agent sent, then returns the next reply. They cover:
- the welcome-me flow end to end;
- the weather prompt never carrying the skill body;
- resources staying out of reach until activation;
- project/user precedence;
- lenient validation;
- the path sandbox, for files and for git output;
- the read-only git rules.

## Time spent

About 40 minutes from reading the assignment to pushing this repo, working with Claude Code.

## Challenges

- **Deciding what "loaded into context" means in practice.** The catalog has to say enough for the model to pick welcome-me from a loose prompt like "new to this project what should i do", while the instructions themselves stay out until activation. Most of the welcome-me wording is about making the description match how people actually phrase that question.
- **Making the header reliable.** It isn't enough for the skill to say "start with this line". The loop also has to keep the model's in-between text out of the final answer. And the instruction has to forbid anything before the header, including a greeting or a code fence.
- **Keeping skills honest about context.** A naive `read_file` tool would let the model read `.skills/*/SKILL.md` directly and skip activation entirely. Closing that gap made the sandbox and the activation tool depend on each other.

## How AI was used

Built with Claude Code. I used it to read the spec and the registry, write the code and tests, and check the gotchas above. The design decisions are listed in the sections above.

## Skills and licenses

- `welcome-me`: written for this project (MIT).
- `changelog-generator`: from the [Command Code skills registry](https://github.com/commandcodeai/agent-skills) (MIT).
- `internal-comms`: from the same registry. It's Apache-2.0, and its `LICENSE.txt` is kept in its folder.

The rest of the code is MIT.
