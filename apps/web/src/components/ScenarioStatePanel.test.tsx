import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ScenarioView } from '../lib/api';
import { setupDom } from '../test/dom';
import { canResetScenarios, ScenarioStatePanel, scenarioStateText } from './ScenarioStatePanel';

/** SQ-6 / UI-SEQ-1: the route shows its live position / scenario state and can reset it. */
const view: ScenarioView = {
  running: true,
  scenarios: { checkout: 'Paid' },
  routes: [
    { routeId: 'seq', responseMode: 'sequential', position: 2, scenarios: [] },
    { routeId: 'pay', responseMode: 'rules', position: 0, scenarios: [{ name: 'checkout', state: 'Paid' }] }
  ]
};
const noop = () => undefined;

describe('Studio scenario panel (SQ-6, UI-SEQ-1)', () => {
  it('shows the sequence position or scenario state for this route', () => {
    assert.equal(scenarioStateText(null, 'seq'), 'Not loaded');
    assert.equal(scenarioStateText({ running: false, scenarios: {}, routes: [] }, 'seq'), 'Mock is not running');
    assert.equal(scenarioStateText(view, 'seq'), 'Next position 2');
    assert.equal(scenarioStateText(view, 'pay'), 'Mode rules · checkout: Paid');
    assert.equal(scenarioStateText(view, 'plain'), 'No sequence or scenario');
    const html = renderToStaticMarkup(<ScenarioStatePanel view={view} routeId="seq" canReset onRefresh={noop} onReset={noop} />);
    assert.match(html, /data-testid="scenario-state"/);
    assert.match(html, /Next position 2/);
  });

  it('Reset is an allow-list: editor and admin only; viewer, no role or an unknown role get none', () => {
    assert.equal(canResetScenarios('editor'), true);
    assert.equal(canResetScenarios('admin'), true);
    for (const role of ['viewer', null, undefined, 'owner', ''] as const) {
      assert.equal(canResetScenarios(role as never), false, String(role));
      const html = renderToStaticMarkup(
        <ScenarioStatePanel view={view} routeId="pay" canReset={canResetScenarios(role as never)} onRefresh={noop} onReset={noop} />
      );
      assert.doesNotMatch(html, /Reset/, String(role));
    }
  });

  it('a viewer sees the state but gets no reset buttons', () => {
    const html = renderToStaticMarkup(<ScenarioStatePanel view={view} routeId="pay" canReset={false} onRefresh={noop} onReset={noop} />);
    assert.match(html, /checkout: Paid/);
    assert.match(html, />Refresh</);
    assert.doesNotMatch(html, /Reset/);
  });

  describe('buttons', () => {
    let h: Awaited<ReturnType<typeof setupDom>>;
    before(async () => {
      h = await setupDom();
    });
    after(() => h.close());

    it('Refresh reloads, Reset scenarios resets everything, Reset <name> resets one scenario', () => {
      const calls: string[] = [];
      const v = h.mount(
        <ScenarioStatePanel
          view={view}
          routeId="pay"
          canReset
          onRefresh={() => calls.push('refresh')}
          onReset={(name) => calls.push(name ? `reset:${name}` : 'reset:all')}
        />
      );
      try {
        const buttons = [...v.container.querySelectorAll('button')];
        assert.deepEqual(buttons.map((b) => b.textContent), ['Refresh', 'Reset checkout', 'Reset scenarios']);
        for (const b of buttons) h.click(b);
        assert.deepEqual(calls, ['refresh', 'reset:checkout', 'reset:all']);
      } finally {
        v.unmount();
      }
    });
  });
});
