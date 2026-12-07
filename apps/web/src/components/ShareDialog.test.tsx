import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Invitation, InviteResult } from '@mockora/shared';
import type { ShareState } from '@/lib/api';
import { setupDom } from '../test/dom';
import type { ShareApi } from './ShareDialog';

/** SH-5: the Share dialog with a fake API. */
type Harness = Awaited<ReturnType<typeof setupDom>>;
let h: Harness;
let ShareDialog: typeof import('./ShareDialog').ShareDialog;
let parseEmails: typeof import('./ShareDialog').parseEmails;

const inv = (over: Partial<Invitation> = {}): Invitation => ({
  id: 'i1',
  organizationId: null,
  workspaceId: 'ws',
  resourceType: 'folder',
  resourceId: 'f1',
  environmentId: 'A',
  email: 'ana@example.com',
  role: 'viewer',
  invitedBy: 'session:me',
  inviterName: 'Me',
  createdAt: '2026-11-29T00:00:00.000Z',
  expiresAt: '2026-12-06T00:00:00.000Z',
  acceptedAt: null,
  acceptedBy: null,
  revokedAt: null,
  sentCount: 1,
  status: 'pending',
  ...over
});

function state(over: Partial<ShareState> = {}): ShareState {
  return {
    resource: { type: 'folder', id: 'f1', environmentId: 'A', workspaceId: 'ws', label: 'Orders', path: '/w/ws/e/A/f/f1' },
    role: 'editor',
    canInvite: true,
    canManage: false,
    members: [],
    invitations: [],
    linkAccess: 'members',
    ...over
  };
}

function fakeApi(s: ShareState) {
  const calls: Record<string, unknown[]> = { invite: [], revoke: [], resend: [], setRole: [], remove: [], copy: [] };
  const api: ShareApi = {
    get: async () => s,
    invite: async (t, emails, role) => {
      calls.invite!.push({ t, emails, role });
      const results: InviteResult[] = emails.map((email, n) => ({
        invitation: inv({ id: `new${n}`, email, role }),
        created: true,
        delivery: { status: 'logged', provider: 'log' },
        link: `https://studio.example.com/invite#token=sample${n}`
      }));
      return { invitations: results };
    },
    revoke: async (id) => void calls.revoke!.push(id),
    resend: async (id) => {
      calls.resend!.push(id);
      return { invitation: inv(), created: false, delivery: { status: 'sent', provider: 'resend' } };
    },
    setRole: async (_t, p, r) => {
      calls.setRole!.push([p, r]);
      return { members: [] };
    },
    remove: async (_t, p) => {
      calls.remove!.push(p);
      return { members: [] };
    },
    copy: async (text) => void calls.copy!.push(text)
  };
  return { api, calls };
}

async function flush() {
  await h.act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

function type(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(h.dom.window.HTMLInputElement.prototype, 'value')!.set!;
  h.act(() => {
    setter.call(el, value);
    el.dispatchEvent(new h.dom.window.Event('input', { bubbles: true }));
  });
}

const button = (root: ParentNode, text: string) =>
  [...root.querySelectorAll('button')].find((b) => b.textContent === text) as HTMLButtonElement | undefined;

async function open(s: ShareState, extra: { sharingEnabled?: boolean; desktopMode?: boolean } = {}) {
  const toasts: string[] = [];
  const { api, calls } = fakeApi(s);
  let closed = 0;
  const view = h.mount(
    <ShareDialog
      target={{ type: 'folder', id: 'f1', environmentId: 'A' }}
      label="Alpha / Orders"
      link="https://studio.example.com/w/ws/e/A/f/f1"
      sharingEnabled={extra.sharingEnabled ?? true}
      desktopMode={extra.desktopMode}
      onClose={() => closed++}
      onToast={(kind, title) => toasts.push(`${kind}:${title}`)}
      api={api}
    />
  );
  await flush();
  return { view, calls, toasts, closed: () => closed };
}

describe('Share dialog (SH-5)', () => {
  before(async () => {
    h = await setupDom();
    ({ ShareDialog, parseEmails } = await import('./ShareDialog'));
  });
  after(() => h.close());

  it('parses a list of emails', () => {
    assert.deepEqual(parseEmails('A@x.io, b@y.io; a@x.io\nc@z.io'), { emails: ['a@x.io', 'b@y.io', 'c@z.io'], invalid: [] });
    assert.deepEqual(parseEmails('ok@x.io nope').invalid, ['nope']);
  });

  it('invites with a role and shows the invite link when no email went out', async () => {
    const { view, calls, toasts } = await open(state());
    const input = view.container.querySelector('input[aria-label="Emails to invite"]') as HTMLInputElement;
    const inviteBtn = button(view.container, 'Invite')!;
    assert.equal(inviteBtn.disabled, true, 'nothing to invite yet');
    type(input, 'bad');
    assert.match(view.container.textContent ?? '', /Not a valid email: bad/);
    assert.equal(button(view.container, 'Invite')!.disabled, true);
    type(input, 'ana@example.com, bo@example.com');
    h.click(button(view.container, 'Invite')!);
    await flush();
    assert.deepEqual(calls.invite, [
      { t: { type: 'folder', id: 'f1', environmentId: 'A' }, emails: ['ana@example.com', 'bo@example.com'], role: 'viewer' }
    ]);
    assert.ok(toasts.includes('ok:2 invitations created'));
    assert.match(view.container.textContent ?? '', /Email delivery is set to log only; copy the link below to share it\./);
    h.click(button(view.container, 'Copy invite link')!);
    await flush();
    assert.equal(calls.copy![0], 'https://studio.example.com/invite#token=sample0');
    view.unmount();
  });

  it('Copy link copies the canonical link and says who can open it', async () => {
    const { view, calls } = await open(state());
    assert.match(view.container.textContent ?? '', /Only people who can sign in to this Mockora can open it/);
    h.click(button(view.container, 'Copy link')!);
    await flush();
    assert.deepEqual(calls.copy, ['https://studio.example.com/w/ws/e/A/f/f1']);
    view.unmount();
  });

  it('a viewer can copy the link but not invite, and can only offer Viewer', async () => {
    const { view } = await open(state({ role: 'viewer', canInvite: false }));
    assert.equal((view.container.querySelector('input[aria-label="Emails to invite"]') as HTMLInputElement).disabled, true);
    assert.match(view.container.textContent ?? '', /editors and admins can invite people/);
    assert.equal(button(view.container, 'Copy link')!.disabled, false);
    view.unmount();
  });

  it('manage access: pending invites can be resent or revoked; admins change roles and remove', async () => {
    const s = state({
      canManage: true,
      members: [{ resourceType: 'folder', resourceId: 'f1', principal: 'session:bo', email: 'bo@example.com', environmentId: 'A', workspaceId: 'ws', organizationId: null, role: 'editor', addedBy: 'session:me', createdAt: '' }],
      invitations: [inv()]
    });
    const { view, calls, toasts } = await open(s);
    const text = view.container.textContent ?? '';
    assert.match(text, /bo@example\.com/);
    assert.match(text, /pending · viewer/);
    h.click(button(view.container, 'Resend')!);
    await flush();
    assert.deepEqual(calls.resend, ['i1']);
    assert.ok(toasts.includes('ok:New link sent'), 'U10: resend toast');
    h.click(view.container.querySelector('[aria-label="Revoke invitation for ana@example.com"]')!);
    await flush();
    assert.deepEqual(calls.revoke, ['i1']);
    h.click(view.container.querySelector('[aria-label="Remove bo@example.com"]')!);
    await flush();
    assert.deepEqual(calls.remove, ['session:bo']);
    assert.ok(view.container.querySelector('[aria-label="Role for bo@example.com"]'), 'role picker for admins');
    view.unmount();
  });

  it('desktop: invitations are off as single-user; Copy link still works', async () => {
    const { view } = await open(state(), { sharingEnabled: false, desktopMode: true });
    const text = view.container.querySelector('[data-testid="share-disabled"]')?.textContent ?? '';
    assert.match(text, /Desktop is single-user, so invitations aren't available/);
    assert.match(text, /Copy link still opens this folder on this machine/);
    assert.doesNotMatch(text, /MOCKORA_AUTH_REQUIRED/);
    assert.equal(view.container.querySelector('input[aria-label="Emails to invite"]'), null);
    assert.ok(button(view.container, 'Copy link'));
    assert.doesNotMatch(view.container.textContent ?? '', /Only people who can sign in/);
    view.unmount();
  });

  it('web without sign-in: invitations explain how to turn sign-in on; Copy link still works', async () => {
    const { view } = await open(state(), { sharingEnabled: false, desktopMode: false });
    const text = view.container.querySelector('[data-testid="share-disabled"]')?.textContent ?? '';
    assert.match(text, /Invitations need sign-in/);
    assert.match(text, /MOCKORA_AUTH_REQUIRED=true/);
    assert.match(text, /docs\/configuration\.md/);
    assert.doesNotMatch(text, /Desktop is single-user/);
    assert.ok(button(view.container, 'Copy link'));
    view.unmount();
  });

  it('Escape and Done close it', async () => {
    const { view, closed } = await open(state());
    h.key(h.dom.window.document.body, { key: 'Escape' });
    h.click(button(view.container, 'Done')!);
    assert.equal(closed(), 2);
    view.unmount();
  });

  it('a Resend row says a new link went out, not "already invited"', async () => {
    const { deliveryNote } = await import('./ShareDialog');
    const r = { invitation: { id: 'i', email: 'a@example.com', role: 'viewer' }, created: false, delivery: { status: 'sent' } } as unknown as InviteResult;
    assert.equal(deliveryNote({ ...r, resent: true }), 'new link emailed');
    assert.match(deliveryNote(r), /already invited/);
    assert.match(deliveryNote({ ...r, resent: true, delivery: { status: 'logged' } } as never), /^new link ready/);
  });
});
