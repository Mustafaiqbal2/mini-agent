// Starts the interactive session in the terminal.

import {readFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {render, renderToString} from 'ink';
import {preloadMarkdown} from '../markdown.js';
import {App, type AppProps, Transcript} from './App.js';
import type {Item} from './model.js';
import {kittyTerminal, MOUSE_OFF} from './terminal.js';

export async function startApp(
	props: AppProps,
	afterFirstFrame?: () => void,
): Promise<void> {
	const session = {items: [] as Item[]};
	const restore = () => process.stdout.write(MOUSE_OFF);
	process.once('exit', restore);
	const instance = render(<App {...props} session={session} />, {
		exitOnCtrlC: false,
		maxFps: 60,
		incrementalRendering: true,
		// A full-screen session, like other terminal agents: the composer stays
		// at the bottom and nothing is left behind on the screen.
		alternateScreen: true,
		// Only terminals known to support it are asked to report Shift+Enter:
		// a query to any other can be answered late, straight into the composer.
		...(kittyTerminal()
			? {
					kittyKeyboard: {
						mode: 'enabled' as const,
						flags: ['disambiguateEscapeCodes' as const],
					},
				}
			: {}),
	});
	// Heavier modules load once the first frame is on screen.
	setTimeout(() => {
		afterFirstFrame?.();
		void preloadMarkdown();
	}, 250);
	await instance.waitUntilExit();
	restore();
	process.stdout.write('\x1b]0;\x07');
	// Back on the normal screen, the conversation is printed once more so it
	// stays in the scrollback after the session ends.
	const columns = process.stdout.columns || 80;
	const kept = session.items.filter(item => item.kind !== 'welcome');
	if (kept.length)
		process.stdout.write(
			renderToString(
				<Transcript
					items={kept}
					columns={columns}
					welcome={props.welcome}
				/>,
				{columns},
			) + '\n',
		);
	// The console handle Ink read from can keep Node alive on Windows.
	process.stdin.pause();
	process.stdin.unref?.();
}

/** The current branch, read from .git/HEAD: no process to start, so the first frame is not held up. */
export function gitBranch(root: string): string | undefined {
	for (let dir = root; ; dir = path.dirname(dir)) {
		const dotGit = path.join(dir, '.git');
		try {
			let gitDir = dotGit;
			// A worktree or submodule has a .git file pointing at the real folder.
			const pointer = /^gitdir:\s*(.+)$/m.exec(
				readFileSync(dotGit, 'utf8'),
			);
			if (pointer) gitDir = path.resolve(dir, pointer[1]!.trim());
			const head = readFileSync(path.join(gitDir, 'HEAD'), 'utf8');
			return /^ref: refs\/heads\/(.+)$/m.exec(head)?.[1]?.trim();
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'EISDIR') {
				try {
					const head = readFileSync(
						path.join(dotGit, 'HEAD'),
						'utf8',
					);
					return /^ref: refs\/heads\/(.+)$/m.exec(head)?.[1]?.trim();
				} catch {
					return undefined;
				}
			}
		}
		if (path.dirname(dir) === dir) return undefined;
	}
}

export function tildify(dir: string): string {
	const home = os.homedir();
	return dir.startsWith(home) ? `~${dir.slice(home.length)}` : dir;
}
