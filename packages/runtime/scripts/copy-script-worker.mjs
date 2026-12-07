#!/usr/bin/env node
/**
 * Copy the runtime script worker into dist. A Node script stays portable on Windows.
 */
import { cpSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const runtimeRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
mkdirSync(join(runtimeRoot, 'dist'), { recursive: true });
cpSync(join(runtimeRoot, 'src/script-worker.mjs'), join(runtimeRoot, 'dist/script-worker.mjs'));
