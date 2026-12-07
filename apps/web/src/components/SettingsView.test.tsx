import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createDefaultEnvironment, type Invitation } from '@mockora/shared';
import type { EmailSettings } from '@/lib/api';
import { setupDom } from '../test/dom';
import type { SettingsApi } from './SettingsView';

/** ST-1: the Settings view (Profile, Members & invites, Email delivery, Audit). */
type Harness = Awaited<ReturnType<typeof setupDom>>;
let h: Harness;
let SettingsView: typeof import('./SettingsView').SettingsView;

const email: EmailSettings = {
  provider: 'ses',
  from: 'Mockora <no-reply@example.com>',
  configured: true,
  region: 'eu-west-1',
  configurationSet: null,
  sendsEmail: true,
  publicUrl: 'https://studio.example.com',
  inviteTtlHours: 168,
  sharingEnabled: true
};

const invite = (status: Invitation['status'], id: string): Invitation => ({
  id,
  organizationId: null,
  workspaceId: 'ws',
  resourceType: 'environment',
  resourceId: 'A',
  environmentId: 'A',
  resourceLabel: 'Orders API',
  email: `${id}@example.com`,
  role: 'editor',
  invitedBy: 'session:me',
  inviterName: 'Me',
  createdAt: '',
  expiresAt: '2026-12-06T00:00:00.000Z',
  acceptedAt: null,
  acceptedBy: null,
  revokedAt: null,
  sentCount: 1,
  status
});

function api() {
  const calls = { revoke: [] as string[], resend: [] as string[] };
  const a: SettingsApi = {
    listInvitations: async () => ({
      invitations: [invite('pending', 'p1'), invite('accepted', 'a1')],
      members: [{ resourceType: 'folder', resourceId: 'f-pay', principal: 'session:bo', email: 'bo@example.com', environmentId: 'A', workspaceId: 'ws', organizationId: null, role: 'viewer', addedBy: 'session:me', createdAt: '', resourceLabel: 'Cards in Orders API' }]
    }),
    revokeInvitation: async (id) => void calls.revoke.push(id),
    resendInvitation: async (id) => {
      calls.resend.push(id);
      return { invitation: invite('pending', id), created: false, delivery: { status: 'sent', provider: 'ses' } };
    },
    getEmailSettings: async () => email
  };
  return { a, calls };
}

async function flush() {
  await h.act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function render(over: Partial<Parameters<typeof SettingsView>[0]> = {}) {
  const sections: string[] = [];
  const { a, calls } = api();
  const view = h.mount(
    <SettingsView
      section="profile"
      onSection={(s) => sections.push(s)}
      onClose={() => undefined}
      role="admin"
      authRequired
      tokensEnabled
      sharingEnabled
      user={{ sub: 'u1', email: 'tim@example.com', name: 'Tim', provider: 'oidc' }}
      organizations={[]}
      workspaces={[]}
      selectedWorkspaceId={null}
      selectedEnvId={null}
      onToast={() => undefined}
      api={a}
      {...over}
    />
  );
  await flush();
  return { view, sections, calls };
}

describe('Settings view (ST-1)', () => {
  before(async () => {
    h = await setupDom();
    ({ SettingsView } = await import('./SettingsView'));
  });
  after(() => h.close());

  it('lists the sections and switches between them', async () => {
    const { view, sections } = await render();
    const nav = [...view.container.querySelectorAll('nav button')].map((b) => b.textContent);
    assert.deepEqual(nav.slice(0, 5), ['Profile', 'API keys & tokens', 'Members & invites', 'Email delivery', 'Audit']);
    h.click(view.container.querySelectorAll('nav button')[2]!);
    assert.deepEqual(sections, ['members']);
    assert.match(view.container.textContent ?? '', /tim@example\.com/);
    assert.match(view.container.textContent ?? '', /Single sign-on/);
    view.unmount();
  });

  it('Members & invites: admins see pending invites and can resend or revoke', async () => {
    const { view, calls } = await render({ section: 'members' });
    const text = view.container.textContent ?? '';
    assert.match(text, /p1@example\.com/);
    assert.doesNotMatch(text, /a1@example\.com/, 'closed invites hidden by default');
    // U10: members with their roles, not just invitations
    const member = view.container.querySelector('[aria-label="Members"] [data-member="session:bo"]')?.textContent ?? '';
    assert.match(member, /bo@example\.com/);
    assert.match(member, /viewer/);
    // names, not ids, even for something in another workspace (the server names every row)
    assert.match(member, /folder Cards in Orders API/);
    assert.doesNotMatch(member, /\bA\b/);
    const row = view.container.querySelector('[data-invitation="p1"]')?.textContent ?? '';
    assert.match(row, /editor on environment Orders API/);
    assert.doesNotMatch(row, /\bA\b/);
    h.click([...view.container.querySelectorAll('button')].find((b) => b.textContent === 'Resend')!);
    await flush();
    h.click(view.container.querySelector('[aria-label="Revoke invitation for p1@example.com"]')!);
    await flush();
    assert.deepEqual(calls, { resend: ['p1'], revoke: ['p1'] });
    view.unmount();
  });

  it('Email delivery is read-only and shows no secret', async () => {
    const { view } = await render({ section: 'email' });
    const box = view.container.querySelector('[data-testid="email-settings"]')?.textContent ?? '';
    assert.match(box, /Amazon SES/);
    assert.match(box, /eu-west-1/);
    assert.match(box, /7 days/);
    assert.equal(view.container.querySelectorAll('[data-testid="email-settings"] input').length, 0);
    view.unmount();
  });

  it('desktop: members, email and tokens explain that the app is single-user', async () => {
    const m = await render({ section: 'members', sharingEnabled: false, desktopMode: true, user: null, authRequired: false });
    const members = m.view.container.textContent ?? '';
    assert.match(members, /Desktop is single-user, so invitations aren't available/);
    assert.doesNotMatch(members, /MOCKORA_AUTH_REQUIRED/);
    m.view.unmount();
    const e = await render({ section: 'email', sharingEnabled: false, desktopMode: true });
    assert.match(e.view.container.textContent ?? '', /Desktop is single-user, so invitation email isn't used/);
    e.view.unmount();
    const t = await render({ section: 'api-keys', tokensEnabled: false, desktopMode: true });
    assert.match(t.view.container.textContent ?? '', /MCP server reads the local token file/);
    t.view.unmount();
    const p = await render({ section: 'profile', sharingEnabled: false, desktopMode: true, user: null, authRequired: false, role: null });
    assert.match(p.view.container.textContent ?? '', /runs without sign-in/);
    p.view.unmount();
  });

  it('web without sign-in: members, email and tokens explain how to turn invitations on', async () => {
    const m = await render({ section: 'members', sharingEnabled: false, desktopMode: false, user: null, authRequired: false });
    const members = m.view.container.textContent ?? '';
    assert.match(members, /Invitations need sign-in/);
    assert.match(members, /MOCKORA_AUTH_REQUIRED=true/);
    assert.match(members, /OIDC SSO/);
    assert.match(members, /docs\/configuration\.md/);
    assert.doesNotMatch(members, /Desktop is single-user/);
    m.view.unmount();
    const e = await render({ section: 'email', sharingEnabled: false, desktopMode: false });
    assert.match(e.view.container.textContent ?? '', /Invitation email is used only when sign-in is on/);
    e.view.unmount();
    const t = await render({ section: 'api-keys', tokensEnabled: false, desktopMode: false });
    assert.match(t.view.container.textContent ?? '', /Personal API tokens need sign-in/);
    t.view.unmount();
  });

  it('audit is admin only', async () => {
    const { view } = await render({ section: 'audit', role: 'editor' });
    assert.match(view.container.textContent ?? '', /Only admins can read the audit log/);
    view.unmount();
  });

  it('Members names the environment and folder', async () => {
    const { memberResourceLabel } = await import('./SettingsView');
    const envs = [createDefaultEnvironment({ id: 'e1', name: 'Orders API', folders: [{ id: 'f1', name: 'Cards', sortOrder: 0 }] })];
    assert.equal(memberResourceLabel({ resourceType: 'environment', resourceId: 'e1', environmentId: 'e1' } as never, envs, []), 'environment Orders API');
    assert.equal(memberResourceLabel({ resourceType: 'folder', resourceId: 'f1', environmentId: 'e1' } as never, envs, []), 'folder Cards in Orders API');
    assert.equal(memberResourceLabel({ resourceType: 'environment', resourceId: 'gone' } as never, envs, []), 'environment gone');
  });
});
