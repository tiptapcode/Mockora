import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { EnvironmentDefinition } from '@mockora/shared';
import { settingsPatch } from './settings-patch.js';

describe('Settings save body (FD-4)', () => {
  it('never carries folders, routes, data or callbacks', () => {
    const env = {
      id: 'e1',
      version: 4,
      name: 'S',
      port: 4010,
      trafficMode: 'replay',
      folders: [{ id: 'f1', name: 'F', sortOrder: 0 }],
      routes: [],
      data: [],
      callbacks: [],
      headers: []
    } as unknown as EnvironmentDefinition;
    const body = settingsPatch(env, {} as EnvironmentDefinition['protocols']);
    assert.deepEqual(JSON.parse(JSON.stringify(body)).folders, undefined);
    for (const key of ['folders', 'routes', 'data', 'callbacks', 'version', 'id']) {
      assert.equal(key in body, false, `${key} must not be sent`);
    }
    assert.equal(body.name, 'S');
    assert.equal(body.trafficMode, 'replay');
  });
});
