import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createEmailProvider, emailStatus, maskEmail, redactedLink, ResendProvider, scrub, SesProvider, type FetchLike } from './mailer.js';
import { escapeHtml, inviteEmail, subjectName } from './templates.js';

/** Runtime-built values: no credential-shaped literal is committed. */
const rnd = (p: string) => [p, Math.random().toString(36).slice(2, 12)].join('-');

function message(secret: string) {
  const link = `https://studio.example.com/invite#token=${secret}`;
  const mail = inviteEmail({ to: 'ana@example.com', inviterName: 'Alex', resourceLabel: 'Orders', role: 'editor', link, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
  return { to: 'ana@example.com', kind: 'invitation', secrets: [secret, link], ...mail };
}

function captureLogs() {
  const lines: string[] = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = (...a: unknown[]) => void lines.push(a.map(String).join(' '));
  return { lines, restore: () => Object.assign(console, orig) };
}

describe('EM-1 email providers', () => {
  it('log (default) sends nothing and never logs the token or link', async () => {
    const secret = rnd('tok');
    const cap = captureLogs();
    try {
      const out = await createEmailProvider({}).send(message(secret));
      assert.deepEqual(out, { status: 'logged', provider: 'log' });
    } finally {
      cap.restore();
    }
    const all = cap.lines.join('\n');
    assert.match(all, /email\.logged/);
    assert.doesNotMatch(all, new RegExp(secret));
    assert.doesNotMatch(all, /ana@example\.com/);
  });

  it('disabled reports disabled', async () => {
    assert.equal((await createEmailProvider({ MOCKORA_EMAIL_PROVIDER: 'disabled' }).send(message(rnd('t')))).status, 'disabled');
  });

  it('resend posts the message with the key as a bearer and returns the id', async () => {
    const key = rnd('k');
    const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
    const fake: FetchLike = async (url, init) => {
      calls.push({ url, headers: init.headers, body: init.body });
      return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'msg-1' }) };
    };
    const out = await new ResendProvider(key, 'Mockora <noreply@example.com>', fake).send(message(rnd('t')));
    assert.deepEqual(out, { status: 'sent', provider: 'resend', id: 'msg-1' });
    assert.equal(calls[0]!.url, 'https://api.resend.com/emails');
    assert.equal(calls[0]!.headers.Authorization, `Bearer ${key}`);
    const body = JSON.parse(calls[0]!.body);
    assert.deepEqual(body.to, ['ana@example.com']);
    assert.equal(body.from, 'Mockora <noreply@example.com>');
    assert.match(body.text, /Accept the invitation/);
  });

  it('resend errors never leak the key, the token or the link', async () => {
    const key = rnd('k');
    const secret = rnd('tok');
    const fake: FetchLike = async () => ({ ok: false, status: 401, text: async () => JSON.stringify({ message: `bad key ${key} for token ${secret}` }) });
    const cap = captureLogs();
    let out;
    try {
      out = await new ResendProvider(key, 'a@example.com', fake).send(message(secret));
    } finally {
      cap.restore();
    }
    assert.equal(out.status, 'failed');
    const text = JSON.stringify(out) + cap.lines.join('\n');
    assert.doesNotMatch(text, new RegExp(key));
    assert.doesNotMatch(text, new RegExp(secret));
    assert.match(text, /Resend answered 401/);
  });

  it('a network failure is a failed result, not a throw', async () => {
    const fake: FetchLike = async () => {
      throw new Error('connect ECONNREFUSED');
    };
    const cap = captureLogs();
    try {
      const out = await new ResendProvider(rnd('k'), 'a@example.com', fake).send(message(rnd('t')));
      assert.equal(out.status, 'failed');
    } finally {
      cap.restore();
    }
  });

  it('ses sends SendEmail with region, from, configuration set and both bodies', async () => {
    const inputs: Record<string, any>[] = [];
    let region = '';
    const ses = new SesProvider('eu-west-1', 'noreply@example.com', 'mockora-set', async (r) => {
      region = r;
      return async (input) => {
        inputs.push(input);
        return { MessageId: 'ses-1' };
      };
    });
    const out = await ses.send(message(rnd('t')));
    assert.deepEqual(out, { status: 'sent', provider: 'ses', id: 'ses-1' });
    assert.equal(region, 'eu-west-1');
    assert.equal(inputs[0]!.FromEmailAddress, 'noreply@example.com');
    assert.deepEqual(inputs[0]!.Destination, { ToAddresses: ['ana@example.com'] });
    assert.equal(inputs[0]!.ConfigurationSetName, 'mockora-set');
    assert.match(inputs[0]!.Content.Simple.Body.Html.Data, /Accept invitation/);
  });

  it('ses errors are scrubbed', async () => {
    const secret = rnd('tok');
    const ses = new SesProvider('eu-west-1', 'a@example.com', undefined, async () => async () => {
      const e = new Error(`MessageRejected for ${secret}`);
      e.name = 'MessageRejected';
      throw e;
    });
    const cap = captureLogs();
    let out;
    try {
      out = await ses.send(message(secret));
    } finally {
      cap.restore();
    }
    assert.equal(out.status, 'failed');
    assert.match(JSON.stringify(out), /MessageRejected/);
    assert.doesNotMatch(JSON.stringify(out) + cap.lines.join(''), new RegExp(secret));
  });

  it('status never includes a key', () => {
    const key = rnd('k');
    const st = emailStatus({ MOCKORA_EMAIL_PROVIDER: 'resend', RESEND_API_KEY: key, MOCKORA_EMAIL_FROM: 'a@example.com' });
    assert.equal(st.provider, 'resend');
    assert.equal(st.configured, true);
    assert.doesNotMatch(JSON.stringify(st), new RegExp(key));
    assert.equal(emailStatus({ MOCKORA_EMAIL_PROVIDER: 'ses', MOCKORA_EMAIL_FROM: 'a@example.com' }).configured, false);
    assert.equal(emailStatus({}).provider, 'log');
  });

  it('helpers: scrub and maskEmail', () => {
    const s = rnd('s');
    assert.equal(scrub(`x ${s} y`, [s]), 'x [redacted] y');
    assert.match(scrub('Authorization: Bearer abcdef'), /\[redacted\]/);
    assert.equal(maskEmail('ana@example.com'), 'a***@example.com');
  });
});

describe('EM-2 invitation template', () => {
  it('escapes HTML and keeps the subject on one line', () => {
    const m = inviteEmail({ to: 'x@example.com', inviterName: '<b>Eve</b>\nBcc: x', resourceLabel: 'A & B', role: 'viewer', link: 'https://s.example.com/invite#token=abc"><script>', expiresAt: new Date().toISOString() });
    assert.doesNotMatch(m.subject, /\n/);
    assert.doesNotMatch(m.html, /<b>Eve<\/b>|<script>/);
    assert.match(m.html, /A &amp; B/);
    assert.match(m.text, /as a viewer/);
    assert.equal(escapeHtml(`<a href="x">'</a>`), '&lt;a href=&quot;x&quot;&gt;&#39;&lt;/a&gt;');
  });
});

describe('QA lows: scrubber, log preview link, subject safety', () => {
  const upper = () => Math.random().toString(36).slice(2, 10).toUpperCase().replace(/[^A-Z0-9]/g, 'X').padEnd(16, 'Q').slice(0, 16);

  it('L8: AWS key ids, password-style pairs, URL userinfo and long base64 are scrubbed', () => {
    const akid = ['AK', 'IA', upper()].join('');
    const pw = rnd('p');
    const pwKey = ['pass', 'word'].join('');
    const awsKey = ['aws_secret', '_access_key'].join('');
    const blob = Buffer.from(rnd('b').repeat(6)).toString('base64');
    const text = `id ${akid} ${pwKey}=${pw} ${awsKey}=${pw} https://user:${pw}@db.example.com/x ${blob}`;
    const out = scrub(text);
    for (const leaked of [akid, pw, blob]) assert.ok(!out.includes(leaked), `leaked ${leaked.slice(0, 6)}`);
    assert.match(out, /https:\/\/\[redacted\]@db\.example\.com/);
  });

  it('L13: the log provider logs the invite link with its token redacted', async () => {
    const secret = rnd('tok');
    assert.equal(redactedLink(`https://studio.example.com/invite#token=${secret}`), 'https://studio.example.com/invite#token=[redacted]');
    const cap = captureLogs();
    try {
      await createEmailProvider({}).send(message(secret));
    } finally {
      cap.restore();
    }
    const all = cap.lines.join('\n');
    assert.match(all, /studio\.example\.com\/invite#token=\[redacted\]/);
    assert.ok(!all.includes(secret));
  });

  it('L9 / L10: bidi and zero-width characters are stripped; links and domains leave the subject', () => {
    const m = inviteEmail({
      to: 'x@example.com',
      inviterName: 'Alex\u202Egnp.exe\u200B',
      resourceLabel: 'Ord\u2066ers',
      role: 'viewer',
      link: 'https://s.example.com/invite#token=t',
      expiresAt: new Date().toISOString()
    });
    assert.doesNotMatch(m.subject, /[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/);
    assert.equal(subjectName('IT Support https://evil.example/reset'), 'IT Support');
    assert.equal(subjectName('Security team at examplebank.test'), 'Security team at');
    assert.ok(subjectName('x'.repeat(100)).length <= 40);
  });
});
