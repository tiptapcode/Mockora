import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { DEFAULT_REDACTED_QUERY_PARAMS } from '@mockora/shared';
import {
  CLEAR_CASSETTE_CONFIRM,
  redactionNotice,
  TrafficPanel,
  trafficChip,
  type TrafficPanelProps
} from './TrafficPanel';

const noop = () => undefined;
function render(over: Partial<TrafficPanelProps> = {}, env: Partial<TrafficPanelProps['env']> = {}) {
  return renderToStaticMarkup(
    <TrafficPanel
      env={{ id: 'e1', trafficMode: 'mock', cassetteTargetBaseUrl: '', ...env }}
      cassetteCount={0}
      cassetteBytes={0}
      serverMode={false}
      onPatch={noop}
      onResetSession={noop}
      onClear={noop}
      onRotateToken={noop}
      onDownload={noop}
      onUpload={noop}
      {...over}
    />
  );
}

describe('Studio traffic panel (studio-traffic-ui, UI-1, UI-2)', () => {
  it('studio-traffic-ui: mode, target, matching, cassette count/size and every cassette action', () => {
    const html = render({ cassetteCount: 3, cassetteBytes: 2048 }, { trafficMode: 'replay' });
    for (const label of ['Mode', 'Cassette target URL', 'Replay matching', 'Cassette']) {
      assert.match(html, new RegExp(`<label>${label}</label>`));
    }
    for (const v of ['mock', 'record', 'replay']) assert.match(html, new RegExp(`value="${v}"`));
    assert.match(html, /3 entries · 2\.0 KB/);
    for (const action of ['Reset session', 'Clear', 'Download', 'Upload']) {
      assert.match(html, new RegExp(`>${action}<`));
    }
    assert.match(html, /type="file"/);
  });

  it('studio-traffic-ui: the active chip names the live mode; target only editable in Record', () => {
    assert.deepEqual(trafficChip({ trafficMode: 'mock' }), { mode: 'mock', label: 'Mock' });
    assert.equal(trafficChip({ trafficMode: 'replay' }).label, 'Replaying cassette');
    assert.equal(
      trafficChip({ trafficMode: 'record', cassetteTargetBaseUrl: 'https://api.example.com' }).label,
      'Recording → https://api.example.com'
    );
    assert.equal(trafficChip({ trafficMode: 'record' }).label, 'Recording (no target)');

    const record = render({}, { trafficMode: 'record' });
    assert.match(record, /data-testid="traffic-chip">Recording \(no target\)</);
    assert.match(record, /chip active/);
    assert.match(record, /Required in Record mode\./);
    assert.doesNotMatch(record, /placeholder="https:\/\/api\.example\.com" disabled/);

    const mock = render();
    assert.match(mock, /placeholder="https:\/\/api\.example\.com" disabled=""/);
    assert.doesNotMatch(mock, /Required in Record mode/);
  });

  it('studio-traffic-ui: Rotate env token only in server mode', () => {
    assert.doesNotMatch(render(), /Rotate env token/);
    assert.match(render({ serverMode: true }), /Rotate env token/);
  });

  it('UI-1: clearing a cassette asks for a destructive confirmation', () => {
    assert.equal(CLEAR_CASSETTE_CONFIRM.title, 'Clear cassette?');
    assert.equal(CLEAR_CASSETTE_CONFIRM.danger, true);
    assert.match(CLEAR_CASSETTE_CONFIRM.description, /Deletes all recorded interactions/);
  });

  it('UI-2: the secrets warning is shown and lists what is redacted', () => {
    const text = redactionNotice();
    assert.match(text, /^Recorded data can contain secrets\./);
    for (const h of ['Authorization', 'Cookie', 'Proxy-Authorization', 'X-Api-Key', 'Set-Cookie']) {
      assert.ok(text.includes(h), `mentions ${h}`);
    }
    for (const q of DEFAULT_REDACTED_QUERY_PARAMS) assert.ok(text.includes(q), `mentions ?${q}`);
    const html = render();
    assert.match(html, /data-testid="redaction-notice">Recorded data can contain secrets\./);
  });
});
