import { emailProvider, sesRegion, settingStr, type EmailProviderName } from '../config.js';
import { log } from '../ops/logger.js';

/**
 * EM-1: outgoing email behind one small interface. Providers: `log` (dev
 * default: writes a line, sends nothing), `resend` (HTTP API via fetch),
 * `ses` (AWS SES v2 SendEmail, default credential chain) and `disabled`.
 *
 * A message lists `secrets` (for an invite: the raw token and the link that
 * carries it). They are scrubbed from every log line and error message, so
 * neither a provider error nor the log provider ever prints them.
 */
export type EmailMessage = {
  to: string;
  subject: string;
  text: string;
  html: string;
  /** Values that must never appear in logs or errors (tokens, links that carry them). */
  secrets?: string[];
  /** What the message is, for logs and provider tags (e.g. "invitation"). */
  kind: string;
};

export type DeliveryResult =
  | { status: 'sent'; provider: EmailProviderName; id?: string }
  | { status: 'logged'; provider: 'log' }
  | { status: 'disabled'; provider: 'disabled' }
  | { status: 'failed'; provider: EmailProviderName; error: string };

export interface EmailProvider {
  readonly name: EmailProviderName;
  send(msg: EmailMessage): Promise<DeliveryResult>;
}

/** Replace every secret (and anything that looks like a bearer value) in a message. */
export function scrub(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 4) out = out.split(s).join('[redacted]');
  }
  return out
    .replace(
      /(authorization|api[-_ ]?key|token|secret|password|passwd|pwd|aws_secret_access_key|aws_session_token|access[-_ ]?key[-_ ]?id|credential)(["']?\s*[:=]\s*["']?)[^\s"',}&]+/gi,
      '$1$2[redacted]'
    )
    .replace(/bearer\s+[^\s"',}]+/gi, 'Bearer [redacted]')
    // L8: AWS access key ids, URL userinfo, long base64/hex runs
    .replace(/\b(AKIA|ASIA)[0-9A-Z]{12,}\b/g, '[redacted]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+(:[^\s/@]*)?@/gi, '$1[redacted]@')
    .replace(/[A-Za-z0-9+/_-]{40,}={0,2}/g, '[redacted]')
    .slice(0, 300);
}

/** L13: an invite link with its token replaced, safe to log. */
export function redactedLink(link: string): string | null {
  try {
    const u = new URL(link);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.hash) u.hash = /token=/i.test(u.hash) ? u.hash.replace(/(token=)[^&]*/gi, '$1[redacted]') : '#[redacted]';
    for (const k of [...u.searchParams.keys()]) if (/token|key|secret/i.test(k)) u.searchParams.set(k, '[redacted]');
    u.username = '';
    u.password = '';
    return u.toString().replace(/%5Bredacted%5D/gi, '[redacted]');
  } catch {
    return null;
  }
}

/** user@example.com → u***@example.com (for logs). */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at <= 0) return '***';
  return `${email[0]}***${email.slice(at)}`;
}

class LogProvider implements EmailProvider {
  readonly name = 'log' as const;
  async send(msg: EmailMessage): Promise<DeliveryResult> {
    log.info('email.logged', {
      kind: msg.kind,
      to: maskEmail(msg.to),
      subject: scrub(msg.subject, msg.secrets),
      // the body carries the invite link; only a redacted copy is logged
      preview: scrub(msg.text, msg.secrets).slice(0, 200),
      // L13: where the link points (token redacted) so testers can see it was built
      links: (msg.secrets ?? []).map(redactedLink).filter((l): l is string => Boolean(l))
    });
    return { status: 'logged', provider: 'log' };
  }
}

class DisabledProvider implements EmailProvider {
  readonly name = 'disabled' as const;
  async send(): Promise<DeliveryResult> {
    return { status: 'disabled', provider: 'disabled' };
  }
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export class ResendProvider implements EmailProvider {
  readonly name = 'resend' as const;
  constructor(
    private apiKey: string,
    private from: string,
    private fetchImpl: FetchLike = fetch as unknown as FetchLike,
    private endpoint = 'https://api.resend.com/emails'
  ) {}

  async send(msg: EmailMessage): Promise<DeliveryResult> {
    const secrets = [...(msg.secrets ?? []), this.apiKey];
    try {
      const res = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: this.from,
          to: [msg.to],
          subject: msg.subject,
          text: msg.text,
          html: msg.html,
          tags: [{ name: 'kind', value: msg.kind.replace(/[^a-zA-Z0-9_-]/g, '_') }]
        }),
        signal: AbortSignal.timeout(10_000)
      });
      const body = await res.text().catch(() => '');
      if (!res.ok) {
        let detail = '';
        try {
          detail = String((JSON.parse(body) as { message?: unknown }).message ?? '');
        } catch {
          /* not JSON */
        }
        return this.failed(`Resend answered ${res.status}${detail ? `: ${detail}` : ''}`, secrets, msg);
      }
      let id: string | undefined;
      try {
        id = String((JSON.parse(body) as { id?: unknown }).id ?? '') || undefined;
      } catch {
        /* no id */
      }
      return { status: 'sent', provider: 'resend', id };
    } catch (err) {
      return this.failed(err instanceof Error ? err.message : String(err), secrets, msg);
    }
  }

  private failed(error: string, secrets: string[], msg: EmailMessage): DeliveryResult {
    const safe = scrub(error, secrets);
    log.warn('email.failed', { provider: 'resend', kind: msg.kind, to: maskEmail(msg.to), error: safe });
    return { status: 'failed', provider: 'resend', error: safe };
  }
}

/** The part of SESv2Client the provider uses (tests pass a fake). */
export type SesSend = (input: Record<string, unknown>) => Promise<{ MessageId?: string }>;

async function defaultSesSend(region: string): Promise<SesSend> {
  const { SESv2Client, SendEmailCommand } = await import('@aws-sdk/client-sesv2');
  // default credential chain: env, shared profile, instance / task / IRSA role
  const client = new SESv2Client({ region });
  return (input) => client.send(new SendEmailCommand(input as never));
}

export class SesProvider implements EmailProvider {
  readonly name = 'ses' as const;
  private sender: Promise<SesSend> | null = null;
  constructor(
    private region: string,
    private from: string,
    private configurationSet?: string,
    private makeSend: (region: string) => Promise<SesSend> = defaultSesSend
  ) {}

  async send(msg: EmailMessage): Promise<DeliveryResult> {
    try {
      this.sender ??= this.makeSend(this.region);
      const send = await this.sender;
      const out = await send({
        FromEmailAddress: this.from,
        Destination: { ToAddresses: [msg.to] },
        Content: {
          Simple: {
            Subject: { Data: msg.subject, Charset: 'UTF-8' },
            Body: { Text: { Data: msg.text, Charset: 'UTF-8' }, Html: { Data: msg.html, Charset: 'UTF-8' } }
          }
        },
        EmailTags: [{ Name: 'kind', Value: msg.kind.replace(/[^a-zA-Z0-9_-]/g, '_') }],
        ...(this.configurationSet ? { ConfigurationSetName: this.configurationSet } : {})
      });
      return { status: 'sent', provider: 'ses', id: out.MessageId };
    } catch (err) {
      const name = err instanceof Error ? err.name : 'Error';
      const safe = scrub(`${name}: ${err instanceof Error ? err.message : String(err)}`, msg.secrets);
      log.warn('email.failed', { provider: 'ses', kind: msg.kind, to: maskEmail(msg.to), error: safe });
      return { status: 'failed', provider: 'ses', error: safe };
    }
  }
}

/** The provider the settings select. Never throws: a bad config was caught at startup. */
export function createEmailProvider(env: Record<string, string | undefined> = process.env): EmailProvider {
  const name = emailProvider(env);
  const from = settingStr('MOCKORA_EMAIL_FROM', env) ?? '';
  if (name === 'resend') return new ResendProvider(settingStr('RESEND_API_KEY', env) ?? '', from);
  if (name === 'ses') return new SesProvider(sesRegion(env) ?? '', from, settingStr('MOCKORA_SES_CONFIGURATION_SET', env));
  if (name === 'disabled') return new DisabledProvider();
  return new LogProvider();
}

/** Read-only status for Settings → Email delivery (never a key). */
export function emailStatus(env: Record<string, string | undefined> = process.env) {
  const provider = emailProvider(env);
  const from = settingStr('MOCKORA_EMAIL_FROM', env) ?? null;
  const configured =
    provider === 'resend'
      ? Boolean(from && settingStr('RESEND_API_KEY', env))
      : provider === 'ses'
        ? Boolean(from && sesRegion(env))
        : provider === 'log';
  return {
    provider,
    from,
    configured,
    region: provider === 'ses' ? sesRegion(env) ?? null : null,
    configurationSet: provider === 'ses' ? settingStr('MOCKORA_SES_CONFIGURATION_SET', env) ?? null : null,
    sendsEmail: provider === 'resend' || provider === 'ses'
  };
}
