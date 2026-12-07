#!/usr/bin/env node
/**
 * Copy SQL migrations into dist so the API build is portable on Windows.
 */
import { cpSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const apiRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(apiRoot, 'src/db/migrations');
const dest = join(apiRoot, 'dist/db/migrations');
mkdirSync(dest, { recursive: true });
cpSync(src, dest, { recursive: true });
