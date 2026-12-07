import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildStudioPath,
  folderLink,
  isStudioHomePath,
  parseStudioPath
} from './studio-path.js';

describe('studio-path', () => {
  it('parses workspace/env/route + tab', () => {
    const withWs = parseStudioPath('/w/ws-1/e/env-2/r/route-3', '?tab=settings');
    assert.equal(withWs.workspaceId, 'ws-1');
    assert.equal(withWs.envId, 'env-2');
    assert.equal(withWs.routeId, 'route-3');
    assert.equal(withWs.tab, 'settings');
  });

  it('parses protocol tabs', () => {
    assert.equal(parseStudioPath('/e/env-1', '?tab=graphql').tab, 'graphql');
    assert.equal(parseStudioPath('/e/env-1', '?tab=soap').tab, 'soap');
    assert.equal(parseStudioPath('/e/env-1', '?tab=grpc').tab, 'grpc');
  });

  it('parses env-only deep links', () => {
    const envOnly = parseStudioPath('/e/env-9/r/route-8', '');
    assert.equal(envOnly.workspaceId, null);
    assert.equal(envOnly.envId, 'env-9');
    assert.equal(envOnly.routeId, 'route-8');
  });

  it('builds shareable paths', () => {
    assert.equal(
      buildStudioPath({
        workspaceId: 'ws-1',
        envId: 'env-2',
        routeId: 'route-3',
        tab: 'settings'
      }),
      '/w/ws-1/e/env-2/r/route-3?tab=settings'
    );
    assert.equal(
      buildStudioPath({ envId: 'env-9', routeId: 'route-8', tab: 'route' }),
      '/e/env-9/r/route-8'
    );
    assert.equal(buildStudioPath({ workspaceId: 'ws-1', tab: 'route' }), '/w/ws-1');
    assert.equal(buildStudioPath({}), '/');
  });

  it('detects home path', () => {
    assert.equal(isStudioHomePath('/'), true);
    assert.equal(isStudioHomePath('/w/ws-1'), false);
    assert.equal(isStudioHomePath('/e/env-1'), false);
  });
});

describe('studio-path folders and settings (SH-4, ST-1)', () => {
  it('parses and builds folder deep links', () => {
    const loc = parseStudioPath('/w/ws-1/e/env-2/f/fold-3', '');
    assert.equal(loc.folderId, 'fold-3');
    assert.equal(loc.routeId, null);
    assert.equal(buildStudioPath(loc), '/w/ws-1/e/env-2/f/fold-3');
    assert.equal(parseStudioPath('/e/env-2/f/fold%20x', '').folderId, 'fold x');
    assert.equal(buildStudioPath({ envId: 'e', folderId: 'a b' }), '/e/e/f/a%20b');
  });

  it('a route wins over a folder; no env means no folder', () => {
    assert.equal(buildStudioPath({ envId: 'e', routeId: 'r', folderId: 'f' }), '/e/e/r/r');
    assert.equal(parseStudioPath('/w/ws/f/x', '').folderId, null);
  });

  it('settings sections are in the query, and old env tabs open Settings', () => {
    assert.equal(parseStudioPath('/w/ws-1', '?settings=members').settings, 'members');
    assert.equal(parseStudioPath('/w/ws-1', '?settings=nope').settings, null);
    assert.equal(parseStudioPath('/e/env-1', '?tab=keys').settings, 'api-keys');
    assert.equal(parseStudioPath('/e/env-1', '?tab=tokens').settings, 'api-keys');
    assert.equal(parseStudioPath('/e/env-1', '?tab=audit').settings, 'audit');
    assert.equal(parseStudioPath('/e/env-1', '?tab=keys').tab, 'route');
    assert.equal(
      buildStudioPath({ workspaceId: 'ws', envId: 'e', tab: 'data', settings: 'email' }),
      '/w/ws/e/e?tab=data&settings=email'
    );
  });

  it('folderLink is absolute and canonical', () => {
    assert.equal(
      folderLink('https://studio.example.com/', { workspaceId: 'ws', envId: 'e1', folderId: 'f1' }),
      'https://studio.example.com/w/ws/e/e1/f/f1'
    );
    assert.equal(folderLink('http://127.0.0.1:3000', { workspaceId: null, envId: 'e1', folderId: null }), 'http://127.0.0.1:3000/e/e1');
  });
});

describe('U2: old tab links open Settings', () => {
  it('/studio?tab=keys|tokens|audit lands on /?settings=…; other params are kept', async () => {
    const { studioRedirectTarget } = await import('./studio-path');
    assert.equal(studioRedirectTarget({ tab: 'keys' }), '/?settings=api-keys');
    assert.equal(studioRedirectTarget({ tab: 'tokens' }), '/?settings=api-keys');
    assert.equal(studioRedirectTarget({ tab: 'audit', session: 's1' }), '/?session=s1&settings=audit');
    assert.equal(studioRedirectTarget({ session: 's1' }), '/?session=s1');
    assert.equal(studioRedirectTarget({}), '/');
  });

  it('/?tab=tokens parses to the Settings section', () => {
    assert.equal(parseStudioPath('/', '?tab=tokens').settings, 'api-keys');
    assert.equal(parseStudioPath('/', '?tab=keys').settings, 'api-keys');
    assert.equal(parseStudioPath('/', '?tab=audit').settings, 'audit');
  });
});
