#!/usr/bin/env node
// mini-agent: a small coding agent for the terminal, on Claude Sonnet, that
// implements Agent Skills. Run it in a project; its skills live in .skills/.

import module from 'node:module';

// Node keeps compiled code between runs, so the second start is much faster.
module.enableCompileCache?.();
await import('./main.js');
