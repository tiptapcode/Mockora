import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  SETTINGS,
  emailProvider,
  inviteTtlHours,
  publicUrl,
  settingBool,
  settingInt,
  settingList,
  settingProblems,
  settingStr,
  settingsSummary,
  SettingsError,
  validateSettings
} from './config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../..');
const names = new Set<string>(SETTINGS.map((s) => s.name));

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = path.join(dir, f);
    if (statSync(p).isDirectory()) return sources(p);
    return p.endsWith('.ts') && !p.endsWith('.test.ts') ? [p] : [];
  });
}

/** A value built at runtime so no credential-shaped literal is committed. */
const fake = () => ['t', Math.random().toString(36).slice(2, 10)].join('-');

/**
 * L18: every environment variable name a source file reads: process.env.X,
 * process.env?.X, process.env['X'], globalThis.process.env.X, destructuring
 * (const { X, Y: y } = process.env) and reads through an alias
 * (const pe = process.env; pe.X, or a parameter defaulting to process.env).
 */
export function envReads(text: string): string[] {
  const out = new Set<string>();
  const PROC = String.raw`(?:globalThis\s*\.\s*)?process\s*\.\s*env`;
  const member = (base: string) => new RegExp(String.raw`${base}\s*(?:\?\.|\.)\s*([A-Z][A-Z0-9_]*)|${base}\s*(?:\?\.)?\[\s*['"\x60]([A-Z][A-Z0-9_]*)['"\x60]\s*\]`, 'g');
  for (const m of text.matchAll(member(PROC))) out.add((m[1] ?? m[2])!);
  for (const m of text.matchAll(new RegExp(String.raw`\{([^{}]*)\}\s*=\s*${PROC}\b`, 'g'))) {
    for (const part of m[1]!.split(',')) {
      const name = part.split(/[:=]/)[0]!.replace(/\.\.\./, '').trim();
      if (/^[A-Z][A-Z0-9_]*$/.test(name)) out.add(name);
    }
  }
  const aliases = new Set<string>(['env']);
  for (const m of text.matchAll(new RegExp(String.raw`\b([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=\s*${PROC}\b(?!\s*(?:\?\.|\.|\[))`, 'g'))) aliases.add(m[1]!);
  for (const alias of aliases) {
    for (const m of text.matchAll(member(String.raw`\b${alias.replace(/\$/g, '\\$')}`))) {
      const name = (m[1] ?? m[2])!;
      // the conventional `env` parameter is checked for MOCKORA_* names only
      if (alias !== 'env' || name.startsWith('MOCKORA_')) out.add(name);
    }
  }
  return [...out];
}

describe('L18: the env-read scanner', () => {
  it('finds plain, optional, bracket, destructured, globalThis and aliased reads', () => {
    const src = [
      'const a = process.env.ONE;',
      'const b = process.env?.TWO;',
      "const c = process.env['THREE'];",
      'const { FOUR, FIVE: five, ...rest } = process.env;',
      'const pe = process.env; const d = pe.SIX; const e = pe?.SEVEN;',
      'const f = globalThis.process.env .EIGHT;',
      'function g(env = process.env) { return env.MOCKORA_NINE; }'
    ].join('\n');
    assert.deepEqual(envReads(src).sort(), ['EIGHT', 'FIVE', 'FOUR', 'MOCKORA_NINE', 'ONE', 'SEVEN', 'SIX', 'THREE', 'TWO']);
  });
});

describe('CFG-1 central settings', () => {
  it('every environment variable the API reads is declared in config.ts', () => {
    const undeclared: string[] = [];
    for (const file of sources(here)) {
      const text = readFileSync(file, 'utf8');
      for (const name of envReads(text)) {
        if (!names.has(name)) undeclared.push(`${path.relative(here, file)}: ${name}`);
      }
    }
    assert.deepEqual(undeclared, []);
  });

  it('L12: MOCKORA_PUBLIC_URL must be http(s); links never use another scheme', () => {
    assert.ok(settingProblems({ MOCKORA_PUBLIC_URL: 'javascript:alert(1)' }).errors.some((p) => /http\(s\)/.test(p)));
    assert.equal(publicUrl({ MOCKORA_PUBLIC_URL: 'file:///etc' }), 'http://127.0.0.1:3000');
    assert.equal(publicUrl({ MOCKORA_PUBLIC_URL: 'https://studio.example.com/' }), 'https://studio.example.com');
  });

  it('dynamic process.env[name] reads only happen in config.ts', () => {
    const dynamic = sources(here)
      .filter((f) => !f.endsWith('config.ts'))
      .filter((f) => /process\.env\[/.test(readFileSync(f, 'utf8')));
    assert.deepEqual(dynamic, []);
  });

  it('docs/configuration.md documents every setting', () => {
    const doc = readFileSync(path.join(repo, 'docs/configuration.md'), 'utf8');
    const missing = SETTINGS.filter((s) => !doc.includes(`\`${s.name}\``)).map((s) => s.name);
    assert.deepEqual(missing, []);
  });

  it('.env.example lists the email and sharing settings with empty or safe values', () => {
    const example = readFileSync(path.join(repo, '.env.example'), 'utf8');
    for (const s of SETTINGS.filter((x) => x.group === 'email' || x.group === 'sharing' || x.name === 'MOCKORA_PUBLIC_URL')) {
      assert.match(example, new RegExp(`^#?\\s*${s.name}=`, 'm'), s.name);
    }
    for (const s of SETTINGS.filter((x) => 'secret' in x && x.secret)) {
      const line = new RegExp(`^(?:# )?${s.name}=(.*)$`, 'm').exec(example);
      if (line) assert.equal(line[1]!.replace(/#.*/, '').trim(), '', `${s.name} must be empty in .env.example`);
    }
  });

  it('the summary shows secret settings only as "set"', () => {
    const secret = fake();
    const env = { RESEND_API_KEY: secret, MOCKORA_ADMIN_API_KEY: secret, DATABASE_URL: `postgres://u:${secret}@h/db`, PORT: '4100' };
    const summary = settingsSummary(env);
    assert.equal(summary.RESEND_API_KEY, 'set');
    assert.equal(summary.MOCKORA_ADMIN_API_KEY, 'set');
    assert.equal(summary.DATABASE_URL, 'set');
    assert.equal(summary.PORT, '4100');
    assert.doesNotMatch(JSON.stringify(summary), new RegExp(secret));
    assert.equal(summary.REDIS_URL, undefined);
  });

  it('typed helpers: defaults, blanks, booleans and lists', () => {
    assert.equal(settingInt('PORT', {}), 4000);
    assert.equal(settingInt('PORT', { PORT: ' ' }), 4000);
    assert.equal(settingInt('PORT', { PORT: '4200' }), 4200);
    assert.equal(settingInt('MOCKORA_LEASE_TTL_MS', {}), undefined);
    assert.equal(settingBool('TRUST_PROXY', { TRUST_PROXY: 'TRUE' }), true);
    assert.equal(settingBool('TRUST_PROXY', { TRUST_PROXY: '0' }), false);
    assert.deepEqual(settingList('CORS_ORIGINS', { CORS_ORIGINS: ' a , ,b ' }), ['a', 'b']);
    assert.equal(settingStr('MOCKORA_OIDC_SCOPES', {}), 'openid profile email');
  });

  it('derived: email provider, public URL fallbacks and invite TTL bounds', () => {
    assert.equal(emailProvider({}), 'log');
    assert.equal(emailProvider({ MOCKORA_EMAIL_PROVIDER: 'SES' }), 'ses');
    assert.equal(publicUrl({ MOCKORA_PUBLIC_URL: 'https://studio.example.com/' }), 'https://studio.example.com');
    assert.equal(publicUrl({ MOCKORA_WEB_ORIGIN: 'https://web.example.com' }), 'https://web.example.com');
    assert.equal(publicUrl({ CORS_ORIGINS: 'https://a.example.com,https://b.example.com' }), 'https://a.example.com');
    assert.equal(publicUrl({}), 'http://127.0.0.1:3000');
    assert.equal(inviteTtlHours({}), 168);
    assert.equal(inviteTtlHours({ MOCKORA_INVITE_TTL_HOURS: '9999' }), 720);
  });

  it('validation: new settings stop startup, older ones only warn, messages never carry values', () => {
    assert.deepEqual(validateSettings({}), []);
    assert.throws(() => validateSettings({ MOCKORA_EMAIL_PROVIDER: 'pigeon' }), SettingsError);
    assert.throws(() => validateSettings({ MOCKORA_EMAIL_PROVIDER: 'resend' }), /RESEND_API_KEY is required/);
    assert.throws(() => validateSettings({ MOCKORA_EMAIL_PROVIDER: 'resend', RESEND_API_KEY: fake() }), /MOCKORA_EMAIL_FROM is required/);
    assert.throws(() => validateSettings({ MOCKORA_EMAIL_PROVIDER: 'ses', MOCKORA_EMAIL_FROM: 'a@example.com' }), /AWS_REGION/);
    assert.deepEqual(
      validateSettings({ MOCKORA_EMAIL_PROVIDER: 'ses', MOCKORA_EMAIL_FROM: 'a@example.com', AWS_REGION: 'eu-west-1' }),
      []
    );
    assert.throws(() => validateSettings({ MOCKORA_INVITE_TTL_HOURS: '0' }), /at least 1/);
    assert.throws(() => validateSettings({ MOCKORA_PUBLIC_URL: 'not a url' }), /must be a URL/);
    const { errors, warnings } = settingProblems({ RATE_LIMIT_MAX: 'lots', MOCKORA_MODE: 'weird' });
    assert.deepEqual(errors, []);
    assert.equal(warnings.length, 2);
    const secret = fake();
    const p = settingProblems({ MOCKORA_EMAIL_PROVIDER: 'resend', RESEND_API_KEY: secret });
    assert.doesNotMatch(JSON.stringify(p), new RegExp(secret));
  });
});
