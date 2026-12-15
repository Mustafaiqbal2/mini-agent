// Starts the interactive session in the terminal.

import {readFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {render} from 'ink';
import {preloadMarkdown} from '../markdown.js';
import {App, type AppProps} from './App.js';

export async function startApp(
	props: AppProps,
	afterFirstFrame?: () => void,
): Promise<void> {
	const instance = render(<App {...props} />, {
		exitOnCtrlC: false,
		maxFps: 60,
		incrementalRendering: true,
		// Lets terminals that support it (kitty, WezTerm, Ghostty) report Shift+Enter.
		kittyKeyboard: {mode: 'auto', flags: ['disambiguateEscapeCodes']},
	});
	// Heavier modules load once the first frame is on screen and Ink has
	// finished asking the terminal about its keyboard (200 ms), so a key
	// pressed at startup is never caught in between.
	setTimeout(() => {
		afterFirstFrame?.();
		void preloadMarkdown();
	}, 250);
	await instance.waitUntilExit();
	process.stdout.write('\x1b]0;\x07');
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
