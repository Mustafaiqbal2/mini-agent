// Bundles the CLI into one file, so Node opens a single module instead of
// hundreds at startup. tsc still type-checks and emits the rest of dist/;
// dist/cli.js stays a tiny entry that turns on Node's compile cache first.

import {rmSync} from 'node:fs';
import {build} from 'esbuild';

// Chunk names carry a hash, so old ones would pile up between builds.
rmSync('dist/chunks', {recursive: true, force: true});

await build({
	entryPoints: ['src/main.ts'],
	outdir: 'dist',
	// The SDK and the markdown renderer become chunks loaded after the first frame.
	splitting: true,
	chunkNames: 'chunks/[name]-[hash]',
	minify: true,
	bundle: true,
	platform: 'node',
	format: 'esm',
	target: 'node22',
	jsx: 'automatic',
	legalComments: 'none',
	logLevel: 'warning',
	// cfonts reads its font files from disk at runtime, so it stays in node_modules.
	external: ['cfonts'],
	plugins: [
		{
			// React DevTools is only for Ink's DEV=true mode; a stub keeps it out.
			name: 'no-devtools',
			setup(builder) {
				builder.onResolve({filter: /^react-devtools-core$/}, () => ({
					path: 'react-devtools-core',
					namespace: 'stub',
				}));
				builder.onLoad({filter: /.*/, namespace: 'stub'}, () => ({
					contents:
						'export default {initialize() {}, connectToDevTools() {}};',
				}));
			},
		},
	],
	define: {'process.env.NODE_ENV': '"production"'},
	// Bundled CommonJS packages (React) still call require().
	banner: {
		js: "import {createRequire as __createRequire} from 'node:module';\nconst require = __createRequire(import.meta.url);",
	},
});
