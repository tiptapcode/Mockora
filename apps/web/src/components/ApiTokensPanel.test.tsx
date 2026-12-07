import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { ReactNode } from 'react';
import { renderToStaticMarkup as renderBare } from 'react-dom/server';
import { parseStudioPath } from '../lib/studio-path';
import { setupDom } from '../test/dom';
import { ApiTokensPanel, type ApiTokensApi } from './ApiTokensPanel';
import { AuditPanel } from './AuditPanel';
import { ConfirmProvider } from './feedback/ConfirmDialog';

/** N9: a display prefix built at runtime (no token-shaped literal in git). */
const DISPLAY_PREFIX = ['mkt', Math.random().toString(36).slice(2, 6)].join('_');

const renderToStaticMarkup = (node: ReactNode) => renderBare(<ConfirmProvider>{node}</ConfirmProvider>);

/** MCP spec §8: Studio API tokens (scopes capped at role, destructive never pre-selected) and the admin audit view. */
const ws = [{ id: 'ws1', name: 'Main', organizationId: 'o1' }] as never;
const noop = () => undefined;
const checkbox = (html: string, scope: string) =>
  new RegExp(`<input type="checkbox"([^>]*)/>\\s*<span><strong>${scope}</strong>`).exec(html)?.[1] ?? '';

describe('Studio API tokens panel (MCP §8)', () => {
  it('pre-selects only read; destructive is never on by default', () => {
    const html = renderToStaticMarkup(<ApiTokensPanel workspaces={ws} defaultWorkspaceId="ws1" role="admin" onToast={noop} />);
    assert.match(checkbox(html, 'read'), /checked/);
    for (const s of ['write', 'traffic', 'destructive']) assert.doesNotMatch(checkbox(html, s), /checked/, s);
    assert.match(html, /shown once/);
  });

  it('a viewer cannot pick write or destructive (capped at role, M3)', () => {
    const html = renderToStaticMarkup(<ApiTokensPanel workspaces={ws} defaultWorkspaceId="ws1" role="viewer" onToast={noop} />);
    for (const s of ['write', 'destructive']) assert.match(checkbox(html, s), /disabled/, s);
    for (const s of ['read', 'traffic']) assert.doesNotMatch(checkbox(html, s), /disabled/, s);
  });

  it('U3 / U10: a viewer sees the role hint, and expiry reads "30 days"', () => {
    const html = renderToStaticMarkup(<ApiTokensPanel workspaces={ws} defaultWorkspaceId="ws1" role="viewer" onToast={noop} />);
    assert.match(html, /Tokens are limited to your role \(viewer\)/);
    assert.match(html, />30 days</);
    assert.doesNotMatch(html, /30, days|30<!-- --> days/);
    const admin = renderToStaticMarkup(<ApiTokensPanel workspaces={ws} defaultWorkspaceId="ws1" role="admin" onToast={noop} />);
    assert.doesNotMatch(admin, /Tokens are limited/);
  });

  it('without a signed-in role it explains desktop needs no token', () => {
    const html = renderToStaticMarkup(<ApiTokensPanel workspaces={ws} defaultWorkspaceId={null} role={null} onToast={noop} />);
    assert.match(html, /desktop needs no token/);
  });

  it('audit is admin only, and the old tokens/audit tab links open Settings (ST-1)', () => {
    assert.match(renderToStaticMarkup(<AuditPanel canAdmin={false} environmentId={null} onToast={noop} />), /Admin role required/);
    assert.equal(parseStudioPath('/studio', '?tab=tokens').settings, 'api-keys');
    assert.equal(parseStudioPath('/studio', '?tab=audit').settings, 'audit');
  });
});

describe('revoke confirmation (L9)', () => {
  let h: Awaited<ReturnType<typeof setupDom>>;
  before(async () => {
    h = await setupDom();
  });
  after(() => h.close());

  const token = {
    id: 'tok1',
    name: 'cursor-mcp',
    keyPrefix: DISPLAY_PREFIX,
    role: 'editor',
    kind: 'personal',
    scopes: ['read'],
    createdAt: new Date().toISOString(),
    expiresAt: null,
    lastUsedAt: null
  };
  function fakeApi() {
    const calls: string[] = [];
    let tokens = [token];
    const api: ApiTokensApi = {
      list: (async () => {
        calls.push('list');
        return { tokens };
      }) as never,
      create: (async () => {
        throw new Error('not used');
      }) as never,
      revoke: (async (id: string) => {
        calls.push(`revoke:${id}`);
        tokens = [];
      }) as never
    };
    return { api, calls };
  }
  const flush = async () => {
    for (let i = 0; i < 5; i++) await h.act(async () => await new Promise((r) => setTimeout(r, 0)));
  };
  const dialog = () => h.dom.window.document.querySelector('[role="alertdialog"]');
  const button = (label: string) =>
    [...h.dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;

  it('Revoke asks first; Cancel and Escape keep the token', async () => {
    const { api, calls } = fakeApi();
    const v = h.mount(
      <ConfirmProvider>
        <ApiTokensPanel workspaces={ws} defaultWorkspaceId="ws1" role="admin" onToast={noop} api={api} />
      </ConfirmProvider>
    );
    await flush();
    assert.ok(v.container.textContent?.includes('cursor-mcp'));
    h.click(v.container.querySelector('[aria-label="Revoke cursor-mcp"]')!);
    await flush();
    assert.ok(dialog(), 'confirmation shown');
    assert.match(dialog()!.textContent ?? '', /stops working immediately/);
    assert.equal(calls.includes('revoke:tok1'), false, 'nothing revoked yet');
    h.click(button('Cancel')!);
    await flush();
    assert.equal(dialog(), null);
    assert.equal(calls.includes('revoke:tok1'), false);

    h.click(v.container.querySelector('[aria-label="Revoke cursor-mcp"]')!);
    await flush();
    h.key(h.dom.window.document.body, { key: 'Escape' });
    await flush();
    assert.equal(dialog(), null);
    assert.equal(calls.includes('revoke:tok1'), false);
    v.unmount();
  });

  it('confirming revokes the token once and reloads the list', async () => {
    const { api, calls } = fakeApi();
    const toasts: string[] = [];
    const v = h.mount(
      <ConfirmProvider>
        <ApiTokensPanel
          workspaces={ws}
          defaultWorkspaceId="ws1"
          role="admin"
          onToast={(kind, title) => toasts.push(`${kind}:${title}`)}
          api={api}
        />
      </ConfirmProvider>
    );
    await flush();
    h.click(v.container.querySelector('[aria-label="Revoke cursor-mcp"]')!);
    await flush();
    h.click(button('Revoke token')!);
    await flush();
    assert.deepEqual(calls.filter((c) => c.startsWith('revoke')), ['revoke:tok1']);
    assert.equal(calls.filter((c) => c === 'list').length, 2);
    assert.deepEqual(toasts, ['ok:Token revoked']);
    assert.match(v.container.textContent ?? '', /No tokens yet/);
    v.unmount();
  });
});
