#!/usr/bin/env node
// mini-agent: a small coding agent for the terminal, on Claude Sonnet, that
// implements Agent Skills. Run it in a project; its skills live in .skills/.

import module from 'node:module';

// Node keeps compiled code between runs, so the second start is much faster.
module.enableCompileCache?.();
// NO_COLOR (no-color.org) has to reach every copy of chalk, Ink's included,
// before any of them loads.
if (process.env.NO_COLOR) process.env.FORCE_COLOR = '0';
await import('./main.js');
