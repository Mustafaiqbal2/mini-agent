# mini-agent

[![CI](https://github.com/Mustafaiqbal2/mini-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/Mustafaiqbal2/mini-agent/actions/workflows/ci.yml)

A small Node.js coding agent powered by Claude Sonnet 5.5. Ask about a project in plain English and watch which [Agent Skills](https://agentskills.io/specification) Claude opens. In the terminal, `○` means available and `●` means the instructions are in the conversation.

![mini-agent in a terminal: the intro, the / menu, a question that loads welcome-me, a weather question that loads nothing, and /context](docs/demo.gif)

<sub>Recorded with the local API fake the tests use, so Claude's side of this session is scripted. Everything on screen is the real CLI.</sub>

## Run it

Use Node 22.12 or newer, Git and Claude credentials (`ANTHROPIC_API_KEY` or `ant auth login`). From Bash, zsh or PowerShell 7+, run the following command.

```sh
git clone https://github.com/Mustafaiqbal2/mini-agent && cd mini-agent && npm ci && node dist/cli.js "new to this project what should i do"
```

From an existing checkout, `npm ci` installs and builds the CLI. Run `node dist/cli.js` with no prompt for the interactive session shown above, or `node dist/cli.js "<prompt>"` for one question. Run each example below separately so it starts with an empty history.

| Prompt | What to watch for |
| --- | --- |
| `new to this project what should i do` | **welcome-me** opens. The answer starts with `> Welcome to our agent!` and gives first steps based on the project files. |
| `what's the weather?` | **No skills loaded.** Claude sees the catalog and answers without reading the welcome instructions. |
| `write a changelog for the recent commits` | **changelog-generator** opens, then `git_log` supplies the recent commits. |

To see it write code, ask for something small, such as `add a script that prints the skill catalog as JSON`. A new file appears under a **WRITE** badge as a highlighted code block, and a change to an existing file under **EDIT** as a red and green diff.

To see a skill use a supporting file, try `write a 3P update for the CLI team for Dec 7-11: we shipped skill discovery, next is streaming, no blockers`. Look for **internal-comms** followed by `examples/3p-updates.md`.

Every answer ends with one line saying which skills that question loaded, which earlier ones are still in context and how many stayed on disk, followed by tool calls, tokens and time. Ask about the weather after the welcome question and it says `no skill loaded · welcome-me still in context`.

## See what Claude has in context

Enter `/context` in a session, or run `node dist/cli.js /context`. It shows the spec's three tiers as they stand right now. Before any question, only the catalog is in context:

```text
  What Claude has in context

  System prompt rules and tools                      ~279 tokens
  Catalog       3 skills: name + description         ~312 tokens
  Instructions  ○ changelog-generator                on disk
                ○ internal-comms                     on disk
                ○ welcome-me                         on disk
  Resources     ○ changelog-generator: 0 of 1 files  on disk
                ○ internal-comms: 0 of 5 files       on disk
```

After the 3P update, `internal-comms` turns green with its size, and its resources line shows `1 of 5 files` with `examples/3p-updates.md`. The other four files and both other skills stay on disk. `/clear` empties it again.

## The interactive session

`node dist/cli.js` opens a full-screen session built on [Ink](https://github.com/vadimdemedes/ink), the React renderer behind Claude Code and Command Code's own CLI. It follows their conventions, so it should feel familiar:

- **A short introduction plays first.** Over a field of stars, a terminal window types out what mini-agent is, the three tiers it loads skills in, and then loops through example questions with the skill each one loads. Enter starts, Esc skips, and any other key fast-forwards. `/intro` plays it again, and `--no-intro` (or `MINI_AGENT_NO_INTRO=1`) turns it off.
- **The composer stays at the bottom.** The conversation scrolls above it: PgUp and PgDn or the mouse wheel scroll back, and a marker says how much is below. Shift+drag selects text. When you quit, the conversation is printed to the normal screen so it stays in your scrollback.
- **Your prompts stand out.** Each one sits in its own highlighted block with a yellow bar and the time, and Claude's side of the turn is indented under its own header, so the start of every turn is easy to find.
- **Panels close with Esc.** `/help` and `/context` open in place of the composer and close with Esc, Enter or `q`, so they never fill the transcript. Errors such as an unknown command show briefly in the footer instead.

- **`/` opens the command menu.** It fuzzy-matches commands and skills by name and description, so `/tour` finds `welcome-me`. Enter runs the highlighted entry and Tab completes it so you can add text.
- **`@` mentions a file.** The menu searches the project's files (respecting `.gitignore`) and inserts the path.
- **`/skills` opens a browser.** Use ↑↓ to see each skill's description, scope, path and supporting files, and whether it is in context. Enter drafts the command without running it. Browsing never calls Claude, so it works without an API key.
- **While Claude works** you see its thinking summaries, each tool call and its result, and the answer streaming in as formatted Markdown, with tables and code in framed, highlighted blocks labelled with their language. Esc interrupts, and anything you type meanwhile is queued for when it finishes.
- **The composer** has a real cursor, history on ↑↓, multi-line input with `\` + Enter or Alt+Enter (Shift+Enter in kitty, WezTerm and Ghostty), and collapses big pastes into one token. `?` shows every shortcut. Ctrl+C twice exits with a summary of the session.

The footer shows which skills are loaded (`○○●`), the model, the branch and the size of the last request. The window title shows when Claude is working.

The first screen appears in about a second: the CLI is bundled with esbuild, and the SDK and Markdown renderer load after the first frame. When stdin or stdout is not a terminal, or with `-q`, the CLI falls back to plain streaming output.

- `--skills` prints the catalog. You may see your own skills alongside the three bundled ones. `-C <folder>` points the CLI at another project.
- In a session, `/welcome-me` explicitly requests a skill. Loaded instructions stay in the conversation until `/clear` or `/exit`. Slash commands work as arguments too, including in Git Bash, which would otherwise turn `/context` into a path under the Git folder.
- Progress goes to stderr. Redirect stdout to save just the answer as Markdown. Use `-q` to hide progress.

## How Claude picks a skill

I followed the [client implementation guide](https://agentskills.io/client-implementation/adding-skills-support) and used file reads for activation.

1. **Catalog.** [Discovery](src/skills.ts) reads YAML frontmatter from `.skills/` and `.agents/skills/` in the project, then `~/.agents/skills/`, then the bundled skills. The first copy of a name wins. The catalog in the system prompt contains only names, descriptions and paths. Sonnet decides what fits the current task.
2. **Instructions.** When Claude calls [`read_file`](src/tools.ts) on a catalog entry, it gets the full, unnumbered `SKILL.md` and a list of relative resource paths. The CLI marks that skill as loaded. An explicit `/name` uses the same loader. Both paths reuse instructions already in the conversation.
3. **Resources.** The model can now open individual files in that skill. For a 3P update, it needs the 3P template. The newsletter and FAQ templates stay on disk.

[The agent loop](src/agent.ts) uses the official Anthropic SDK with `claude-sonnet-5-5` by default. It streams adaptive thinking summaries and text, requests prompt caching, validates tool inputs with Zod and sends all results from a turn back together. Cancelling or failing a request rolls back that question.

Use it in projects you trust. The agent can read files, list directories, find tracked paths and inspect commit summaries. It can also create files and edit them with exact find-and-replace, but only inside the project and never in `.git`, `node_modules`, secrets files or skill folders. Every change shows in the transcript as code or a diff. It sends the contents it reads to the model. It has no shell, so it tells you what to run.

## Tests

```sh
npm test
npm run typecheck
```

No key needed. [CI](.github/workflows/ci.yml) runs them on Linux, macOS and Windows with Node 22 and 24, then runs `--help`, `--skills` and `/context` with no credentials at all. The [tests](test/) use the real SDK against a local streaming Messages API fake. They script Claude's choices and check the requests, tool results and terminal output. The [interface tests](test/app.test.tsx) drive the Ink app with ink-testing-library: the `/` menu, Tab completion, history, pastes and a full question from prompt to summary. For example, the [weather test](test/agent.test.ts) checks that the catalog names `welcome-me` while its instructions and required header are absent. The prompts above let you test Sonnet's own judgment.

## Time spent

About five hours in total, including the first rough draft. The second pass, after reading Command Code's docs and registry more closely, brought activation through `read_file`, the terminal UI, code search and the tests against a fake API. Then came the skill picker, `/context`, Git Bash support and CI on Linux, macOS and Windows, and last the full-screen session, its intro and the write and edit tools.

## Challenges

- **The exact greeting.** The [registry's welcome-me](https://github.com/CommandCodeAI/agent-skills/blob/main/skills/welcome-me/SKILL.md) specifies a different greeting. I wrote [this one](.skills/welcome-me/SKILL.md) for the brief. The greeting lives in the skill. The [Markdown renderer](src/markdown.ts) preserves the literal `>` on quote lines.
- **A file read means two different things.** A line range is useful for source code. A partial read of a skill could leave out its most important instruction. The loader always delivers the whole skill or reports an error.
- **Git can reveal a skill accidentally.** A diff could include the entire file that introduced a skill. The changelog tool returns dates, refs and commit subjects. Search returns paths and skips the project's skill directories.

## How AI was used

I chose file-read activation, the two registry skills and a narrow toolset: reading, plus writing only inside the project. Claude Code helped research the spec and registry, wrote most of the initial code and tests, and checked the Sonnet settings against the API docs. I used Codex for a review pass to simplify the tools, make skill loading visible in the terminal, and test the compiled CLI against the local API fake. A later pass with Claude Code added `/context`, the end-of-run summary, Git Bash support for slash commands and CI on all three operating systems, and moved the colours to Shades of Purple. In the last pass I asked Claude Code to rebuild the interactive session on Ink, with Claude Code and Command Code as the reference, using mature libraries (Ink, marked-terminal, fzf, globby, cfonts) instead of hand-rolled ones. It checked each screen by driving the CLI in a pseudo-terminal and screenshotting it.

## Skills and licenses

- [mini-agent](LICENSE) and [welcome-me](.skills/welcome-me/SKILL.md) use the MIT license.
- [changelog-generator](https://github.com/CommandCodeAI/agent-skills/tree/main/skills/changelog-generator) comes from the Command Code registry ([MIT](.skills/changelog-generator/LICENSE.txt)).
- [internal-comms](https://github.com/CommandCodeAI/agent-skills/tree/main/skills/internal-comms) comes from the same registry ([Apache-2.0](.skills/internal-comms/LICENSE.txt)).
