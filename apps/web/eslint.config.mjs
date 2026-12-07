// D-14: a committed ESLint config so `next lint` runs non-interactively.
// N-9: eslint stays on 9.39.x (the last 9 release; npm prints a "no longer
// supported" notice for every 9.x). ESLint 10 is blocked by the Next lint
// plugins: eslint-plugin-react, -jsx-a11y and -import only declare peer
// eslint <=9, so eslint-config-next@16 still pulls 9.x in. Revisit when they
// support 10.
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FlatCompat } from '@eslint/eslintrc';

const compat = new FlatCompat({ baseDirectory: dirname(fileURLToPath(import.meta.url)) });

const config = [
  { ignores: ['.next/**', 'node_modules/**', 'out/**', 'next-env.d.ts'] },
  ...compat.extends('next/core-web-vitals', 'next/typescript')
];

export default config;
