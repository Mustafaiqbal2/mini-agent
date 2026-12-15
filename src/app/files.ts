// Project files for @-mentions: what Git would track, so build output and
// dependencies stay out of the list.

import {globby} from 'globby';

const LIMIT = 20_000;

export async function projectFiles(root: string): Promise<string[]> {
	try {
		const files = await globby('**/*', {
			cwd: root,
			gitignore: true,
			dot: true,
			ignore: ['**/.git/**', '**/node_modules/**'],
			followSymbolicLinks: false,
			suppressErrors: true,
		});
		return files.sort(byDepth).slice(0, LIMIT);
	} catch {
		return [];
	}
}

/** Shallow paths first, so a short query finds the obvious file. */
function byDepth(a: string, b: string): number {
	return a.split('/').length - b.split('/').length || a.localeCompare(b);
}
