#!/usr/bin/env node

import { createProgram } from '../src/program.js';

const program = createProgram();
await program.parseAsync(process.argv);
