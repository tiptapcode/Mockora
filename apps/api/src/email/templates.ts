import { THEME } from '@mockora/shared';

/**
 * EM-2: invitation email in Mockora's theme (TH-1 tokens shared with Studio).
 * Email-client safe: table layout, inline styles, ~600px wide, light by
 * default with a prefers-color-scheme dark block, and a plain-text part.
 * No remote images: the wordmark is text. Every interpolated value is
 * HTML-escaped; the accept button and the fallback URL are the only links.
 */
export type InviteEmailInput = {
  to: string;
  inviterName: string;
  resourceLabel: string;
  role: 'viewer' | 'editor';
  link: string;
  expiresAt: string;
};

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * One line, at most 120 characters, header-safe: no control characters and
 * (L9) no bidi overrides, isolates or zero-width characters that could
 * reorder or hide text.
 */
function oneLine(s: string, max = 120): string {
  return s
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/**
 * L10: the inviter's display name is free text, so in the subject it is
 * capped at 40 characters and anything that looks like a link or a domain
 * is dropped (the body still names them, escaped).
 */
export function subjectName(name: string): string {
  return oneLine(name, 200)
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S*/gi, '')
    .replace(/\bwww\.\S*/gi, '')
    .replace(/\b[\w-]+(\.[\w-]+)*\.[a-z]{2,}\b\S*/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40)
    .trim();
}

/** "Mon, 7 Dec 2026, 14:05 UTC" — fixed format so it reads the same everywhere. */
export function formatExpiry(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${days[d.getUTCDay()]}, ${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${hh}:${mm} UTC`;
}

export function inviteEmail(input: InviteEmailInput) {
  const inviter = oneLine(input.inviterName) || 'A teammate';
  const resource = oneLine(input.resourceLabel) || 'a Mockora workspace';
  const role = input.role === 'editor' ? 'Editor' : 'Viewer';
  const roleArticle = input.role === 'editor' ? 'an editor' : 'a viewer';
  const expires = formatExpiry(input.expiresAt);
  const subject = oneLine(`${subjectName(inviter) || 'A teammate'} invited you to ${resource} on Mockora`, 180);
  const text = [
    'Mockora',
    '',
    `${inviter} invited you to ${resource} as ${roleArticle}.`,
    '',
    `Resource: ${resource}`,
    `Role: ${role}`,
    `Expires: ${expires}`,
    '',
    'Accept the invitation (you will be asked to sign in):',
    input.link,
    '',
    'The link works once, only for this email address.',
    "If you weren't expecting this, you can ignore this email."
  ].join('\n');

  const t = THEME;
  const L = t.light;
  const D = t.dark;
  const e = escapeHtml;
  const link = e(input.link);
  const row = (label: string, value: string) =>
    `<tr><td class="mk-muted" style="padding:6px 0;color:${L.muted};font-size:13px;width:96px;vertical-align:top;">${label}</td>` +
    `<td class="mk-ink" style="padding:6px 0;color:${L.ink};font-size:14px;font-weight:600;">${value}</td></tr>`;

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${e(subject)}</title>
<style>
  @media (prefers-color-scheme: dark) {
    .mk-bg { background:${D.bg} !important; }
    .mk-card { background:${D.surface} !important; border-color:${D.line} !important; }
    .mk-panel { background:${D.surface2} !important; }
    .mk-ink { color:${D.ink} !important; }
    .mk-muted { color:${D.muted} !important; }
    .mk-rule { border-color:${D.line} !important; }
  }
  @media (max-width: 620px) {
    .mk-card { padding:24px 20px !important; }
  }
</style>
</head>
<body class="mk-bg" style="margin:0;padding:0;background:${L.bg};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${e(inviter)} invited you to ${e(resource)} on Mockora.</div>
<table role="presentation" class="mk-bg" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${L.bg};">
<tr><td align="center" style="padding:32px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;">
<tr><td style="padding:0 4px 16px;font-family:${e(t.fontStack)};">
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
<td style="width:28px;height:28px;background:${t.accent};border-radius:${t.radiusSm};color:${t.onAccent};font-family:${e(t.fontStack)};font-size:16px;font-weight:700;text-align:center;line-height:28px;">M</td>
<td class="mk-ink" style="padding-left:10px;color:${L.ink};font-family:${e(t.fontStack)};font-size:18px;font-weight:700;letter-spacing:-0.01em;">Mockora</td>
</tr></table>
</td></tr>
<tr><td class="mk-card" style="background:${L.surface};border:1px solid ${L.line};border-radius:${t.radius};padding:32px;font-family:${e(t.fontStack)};">
<h1 class="mk-ink" style="margin:0 0 12px;color:${L.ink};font-size:20px;line-height:1.3;font-weight:700;">You're invited to ${e(resource)}</h1>
<p class="mk-ink" style="margin:0 0 20px;color:${L.ink};font-size:15px;line-height:1.55;"><strong>${e(inviter)}</strong> invited you to collaborate on Mockora as ${roleArticle}.</p>
<table role="presentation" class="mk-panel" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${L.surface2};border-radius:${t.radiusSm};">
<tr><td style="padding:10px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
${row('Resource', e(resource))}
${row('Role', role)}
${row('Expires', e(expires))}
</table>
</td></tr>
</table>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:24px 0 8px;"><tr>
<td style="background:${t.accent};border-radius:${t.radiusSm};">
<a href="${link}" style="display:inline-block;padding:12px 22px;color:${t.onAccent};font-family:${e(t.fontStack)};font-size:15px;font-weight:700;text-decoration:none;border-radius:${t.radiusSm};">Accept invitation</a>
</td></tr></table>
<p class="mk-muted" style="margin:16px 0 0;color:${L.muted};font-size:13px;line-height:1.5;">You'll be asked to sign in. The link works once, only for this email address.</p>
<p class="mk-muted" style="margin:12px 0 0;color:${L.muted};font-size:12px;line-height:1.5;word-break:break-all;">If the button doesn't work, paste this into your browser:<br><a class="mk-muted" href="${link}" style="color:${L.muted};">${link}</a></p>
</td></tr>
<tr><td class="mk-muted" style="padding:16px 4px 0;color:${L.muted};font-family:${e(t.fontStack)};font-size:12px;line-height:1.5;">If you weren't expecting this, you can ignore this email. Nobody gets access unless the invitation is accepted.</td></tr>
</table>
</td></tr>
</table>
</body>
</html>
`;
  return { subject, text, html };
}
