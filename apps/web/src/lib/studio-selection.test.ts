import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bootRefreshPlan, liveSelection, staysHome } from './studio-selection';
import { buildStudioPath, parseStudioPath } from './studio-path';

const envs = [
  { id: 'e-new', routes: [{ id: 'r-new' }] },
  { id: 'e-other', routes: [] }
];

describe('liveSelection (org / workspace switch)', () => {
  it('drops an env id and a route id that belong to the workspace you left', () => {
    assert.deepEqual(liveSelection(envs, 'e-old', 'r-old'), { envId: null, routeId: null });
    assert.deepEqual(liveSelection(envs, 'e-new', 'r-old'), { envId: 'e-new', routeId: null });
    assert.deepEqual(liveSelection(envs, 'e-new', 'r-new'), { envId: 'e-new', routeId: 'r-new' });
    assert.deepEqual(liveSelection([], 'e-new', 'r-new'), { envId: null, routeId: null });
  });

  it('the path written after a switch carries no stale ids', () => {
    const sel = liveSelection(envs, 'e-old', 'r-old');
    const path = buildStudioPath({ workspaceId: 'w-new', ...sel, folderId: null, tab: 'route', settings: null });
    assert.equal(path, '/w/w-new');
    assert.ok(!path.includes('e-old') && !path.includes('r-old'));
  });
});

describe('Settings links keep the current organization', () => {
  it('?settings= and the old ?tab=keys / ?tab=tokens / ?tab=audit start with the remembered workspace, not home', () => {
    for (const search of ['?settings=api-keys', '?tab=keys', '?tab=tokens', '?tab=audit', '?settings=members']) {
      const boot = parseStudioPath('/studio', search);
      assert.ok(boot.settings, search);
      assert.deepEqual(bootRefreshPlan(boot, { workspaceId: 'w-remembered' }), { workspaceId: 'w-remembered', home: false }, search);
      assert.equal(
        staysHome({ home: false }, { workspaceId: null, urlWorkspaceId: boot.workspaceId, urlEnvId: boot.envId, settings: boot.settings }),
        false,
        `${search} must not clear the organization`
      );
    }
  });

  it('plain home, and an explicit deep link, are unchanged', () => {
    const home = parseStudioPath('/', '');
    assert.deepEqual(bootRefreshPlan(home, { workspaceId: 'w-remembered' }), { workspaceId: null, home: true });
    assert.equal(staysHome({}, { workspaceId: null, urlWorkspaceId: null, urlEnvId: null, settings: null }), true);
    const deep = parseStudioPath('/w/w1/e/e1', '');
    assert.deepEqual(bootRefreshPlan(deep, { workspaceId: 'w-remembered' }), { workspaceId: 'w1', home: false });
    assert.equal(staysHome({ urgent: true }, { workspaceId: null, urlWorkspaceId: null, urlEnvId: null, settings: null }), false);
  });
});
