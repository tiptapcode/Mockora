import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { THEME } from '@mockora/shared';
import { formatExpiry, inviteEmail } from './templates.js';

/**
 * EM-2 / TH-1: the themed invitation email.
 */
const SAMPLE = {
  to: 'ana@example.com',
  inviterName: 'Alex',
  resourceLabel: 'Orders / Webhooks',
  role: 'editor' as const,
  link: 'https://studio.example.com/invite#token=sample',
  expiresAt: '2026-12-06T14:05:00.000Z'
};

describe('EM-2 themed invitation email', () => {
  const mail = inviteEmail(SAMPLE);

  it('has the subject and the plain-text part', () => {
    assert.equal(mail.subject, 'Alex invited you to Orders / Webhooks on Mockora');
    assert.equal(
      mail.text,
      [
        'Mockora',
        '',
        'Alex invited you to Orders / Webhooks as an editor.',
        '',
        'Resource: Orders / Webhooks',
        'Role: Editor',
        'Expires: Sun, 6 Dec 2026, 14:05 UTC',
        '',
        'Accept the invitation (you will be asked to sign in):',
        'https://studio.example.com/invite#token=sample',
        '',
        "The link works once, only for this email address.",
        "If you weren't expecting this, you can ignore this email."
      ].join('\n')
    );
  });

  it('uses the shared theme tokens (accent button, ink, muted, line, radius, font)', () => {
    assert.match(mail.html, new RegExp(`background:${THEME.accent};border-radius:${THEME.radiusSm}`));
    assert.ok(mail.html.includes(`color:${THEME.onAccent}`));
    for (const v of [THEME.light.bg, THEME.light.surface, THEME.light.ink, THEME.light.muted, THEME.light.line, THEME.radius]) {
      assert.ok(mail.html.includes(v), v);
    }
    assert.ok(mail.html.includes('DM Sans'));
  });

  it('is email-client safe: tables, 600px, dark block, no remote images or scripts', () => {
    assert.match(mail.html, /role="presentation"/);
    assert.match(mail.html, /max-width:600px/);
    assert.match(mail.html, /@media \(prefers-color-scheme: dark\)/);
    for (const v of [THEME.dark.bg, THEME.dark.surface, THEME.dark.ink, THEME.dark.muted]) assert.ok(mail.html.includes(v), v);
    assert.doesNotMatch(mail.html, /<img|<script|<link|url\(|src=/i);
    // the accept link appears only as the button and the fallback URL
    assert.equal(mail.html.match(/href="/g)?.length, 2);
  });

  it('carries inviter, resource, role and expiry in both parts', () => {
    for (const part of [mail.html, mail.text]) {
      assert.match(part, /Alex/);
      assert.match(part, /Orders \/ Webhooks/);
      assert.match(part, /Editor/);
      assert.match(part, /Sun, 6 Dec 2026, 14:05 UTC/);
    }
    assert.ok(mail.text.includes(SAMPLE.link));
    assert.equal(formatExpiry('not a date'), 'not a date');
  });
});
