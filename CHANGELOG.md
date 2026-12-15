# mini-agent-changelog-test

## Unreleased
- Streamed answers draw as one continuous document.
- Fixed code blocks inside list items rendering away from their text.

## 3.1 (2026-12-15)
- The agent can write code: new files appear under **WRITE**, edits as a red and green diff under **EDIT**.
- Code and tables show in framed, highlighted blocks.
- Smoother intro.
- Fixed the `/context` bar going negative.

## 3.0 (2026-12-15)
- Full-screen interactive session built on Ink, with an intro and clearer turns.
- `/context` shows what Claude has in context, in Shades of Purple on every OS.
- Respects `NO_COLOR`.
- CI on Linux, macOS and Windows. Requires Node 22.12+.

## 2.0 (2026-12-13)
- Skills load when the model reads `SKILL.md`, once per session.
- Built-in skills: welcome-me, changelog-generator, internal-comms.
- Local skill browser and offline picker.
- Git history and file search tools, with no arbitrary Git arguments.
- Live progress and Markdown-rendered answers.
- Windows and Unicode skill files load correctly. Malformed skills are skipped.
- Security: real paths are checked, and inactive skills can't be reached directly.
- No automatic request retries.

## 1.0 (2026-12-11)
- First release: a Node.js CLI agent on Claude Sonnet with Agent Skills.
- Clear message when credentials are missing.
