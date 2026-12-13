# mini-agent

[![CI](https://github.com/Mustafaiqbal2/mini-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/Mustafaiqbal2/mini-agent/actions/workflows/ci.yml)

A read-only Node.js coding agent powered by Claude Sonnet 5.5. Ask about a project in plain English and watch which [Agent Skills](https://agentskills.io/specification) Claude opens. In the terminal, `○` means available and `●` means the instructions are in the conversation.

## Run it

Use Node 22.12 or newer, Git and Claude credentials (`ANTHROPIC_API_KEY` or `ant auth login`). From Bash, zsh or PowerShell 7+, run the following command.

```sh
git clone https://github.com/Mustafaiqbal2/mini-agent && cd mini-agent && npm ci && node dist/cli.js "new to this project what should i do"
```

From an existing checkout, `npm ci` installs and builds the CLI. Run `node dist/cli.js "<prompt>"` separately for each example so they start with empty histories.

| Prompt | What to watch for |
| --- | --- |
| `new to this project what should i do` | **welcome-me** opens. The answer starts with `> Welcome to our agent!` and gives first steps based on the project files. |
| `what's the weather?` | **No skills loaded.** Claude sees the catalog and answers without reading the welcome instructions. |
| `write a changelog for the recent commits` | **changelog-generator** opens, then `git_log` supplies the recent commits. |

To see a skill use a supporting file, try `write a 3P update for the CLI team for Dec 7-11: we shipped skill discovery, next is streaming, no blockers`. Look for **internal-comms** followed by `examples/3p-updates.md`.

Every answer ends with one line saying which skills loaded and how many stayed on disk, followed by tool calls, tokens and time.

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

## Browse without an API key

Run `node dist/cli.js` and enter `/skills`. Search by name or description. Typing `tour` finds `welcome-me`. Use the arrow keys to preview a skill, Enter to draft a command, or Esc to go back. Only submitting a prompt calls Claude.

![Recording of the local skill picker filtering by tour and drafting a welcome-me command](docs/skills.gif)

- `--skills` prints the catalog. You may see your own skills alongside the three bundled ones. `-C <folder>` points the CLI at another project.
- In a session, `/welcome-me` explicitly requests a skill. Loaded instructions stay in the conversation until `/clear` or `/exit`. Slash commands work as arguments too, including in Git Bash, which would otherwise turn `/context` into a path under the Git folder.
- Progress goes to stderr. Redirect stdout to save just the answer as Markdown. Use `-q` to hide progress.

## How Claude picks a skill

I followed the [client implementation guide](https://agentskills.io/client-implementation/adding-skills-support) and used file reads for activation.

1. **Catalog.** [Discovery](src/skills.ts) reads YAML frontmatter from `.skills/` and `.agents/skills/` in the project, then `~/.agents/skills/`, then the bundled skills. The first copy of a name wins. The catalog in the system prompt contains only names, descriptions and paths. Sonnet decides what fits the current task.
2. **Instructions.** When Claude calls [`read_file`](src/tools.ts) on a catalog entry, it gets the full, unnumbered `SKILL.md` and a list of relative resource paths. The CLI marks that skill as loaded. An explicit `/name` uses the same loader. Both paths reuse instructions already in the conversation.
3. **Resources.** The model can now open individual files in that skill. For a 3P update, it needs the 3P template. The newsletter and FAQ templates stay on disk.

[The agent loop](src/agent.ts) uses the official Anthropic SDK with `claude-sonnet-5-5` by default. It streams adaptive thinking summaries and text, requests prompt caching, validates tool inputs with Zod and sends all results from a turn back together. Cancelling or failing a request rolls back that question.

Use it in projects you trust. The agent can read files, list directories, find tracked paths and inspect commit summaries. It sends the contents it reads to the model. It has no shell or file-writing tool.

## Tests

```sh
npm test
npm run typecheck
```

No key needed. [CI](.github/workflows/ci.yml) runs them on Linux, macOS and Windows with Node 22 and 24, then runs `--help`, `--skills` and `/context` with no credentials at all. The [tests](test/) use the real SDK against a local streaming Messages API fake. They script Claude's choices and check the requests, tool results and terminal output. For example, the [weather test](test/agent.test.ts) checks that the catalog names `welcome-me` while its instructions and required header are absent. The prompts above let you test Sonnet's own judgment.

## Time spent

About two hours in total, including the first rough draft. The second pass, after reading Command Code's docs and registry more closely, brought activation through `read_file`, the terminal UI, code search and the tests against a fake API. The last hour went into the skill picker, `/context`, Git Bash support and CI on Linux, macOS and Windows.

## Challenges

- **The exact greeting.** The [registry's welcome-me](https://github.com/CommandCodeAI/agent-skills/blob/main/skills/welcome-me/SKILL.md) specifies a different greeting. I wrote [this one](.skills/welcome-me/SKILL.md) for the brief. The greeting lives in the skill. The [terminal renderer](src/ui.ts) preserves the literal `>` on quote lines.
- **A file read means two different things.** A line range is useful for source code. A partial read of a skill could leave out its most important instruction. The loader always delivers the whole skill or reports an error.
- **Git can reveal a skill accidentally.** A diff could include the entire file that introduced a skill. The changelog tool returns dates, refs and commit subjects. Search returns paths and skips the project's skill directories.

## How AI was used

I chose file-read activation, the two registry skills and the read-only scope. Claude Code helped research the spec and registry, wrote most of the initial code and tests, and checked the Sonnet settings against the API docs. I used Codex for a review pass to simplify the tools, make skill loading visible in the terminal, and test the compiled CLI against the local API fake. A last pass with Claude Code added `/context`, the end-of-run summary, Git Bash support for slash commands and CI on all three operating systems, and moved the colours to Shades of Purple.

## Skills and licenses

- [mini-agent](LICENSE) and [welcome-me](.skills/welcome-me/SKILL.md) use the MIT license.
- [changelog-generator](https://github.com/CommandCodeAI/agent-skills/tree/main/skills/changelog-generator) comes from the Command Code registry ([MIT](.skills/changelog-generator/LICENSE.txt)).
- [internal-comms](https://github.com/CommandCodeAI/agent-skills/tree/main/skills/internal-comms) comes from the same registry ([Apache-2.0](.skills/internal-comms/LICENSE.txt)).
