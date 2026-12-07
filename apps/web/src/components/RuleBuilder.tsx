'use client';

import type { ResponseRule, RuleOperator, RuleTarget } from '@mockora/shared';
import { memo } from 'react';
import { Select } from './ui/Select';

const TARGETS: RuleTarget[] = ['body', 'query', 'header', 'path', 'method', 'cookie'];
const OPERATORS: RuleOperator[] = [
  'equals',
  'not_equals',
  'contains',
  'regex',
  'null',
  'empty'
];

function RuleBuilderImpl(props: {
  rules: ResponseRule[];
  rulesOperator: 'AND' | 'OR';
  onChange: (next: { rules: ResponseRule[]; rulesOperator: 'AND' | 'OR' }) => void;
}) {
  function updateRule(id: string, patch: Partial<ResponseRule>) {
    props.onChange({
      rulesOperator: props.rulesOperator,
      rules: props.rules.map((r) => (r.id === id ? { ...r, ...patch } : r))
    });
  }

  return (
    <div className="rule-builder">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <label className="field-label">Response rules</label>
        <div className="row">
          <Select
            value={props.rulesOperator}
            onChange={(e) =>
              props.onChange({
                rules: props.rules,
                rulesOperator: e.target.value as 'AND' | 'OR'
              })
            }
          >
            <option value="OR">Match ANY (OR)</option>
            <option value="AND">Match ALL (AND)</option>
          </Select>
          <button
            type="button"
            className="btn"
            onClick={() =>
              props.onChange({
                rulesOperator: props.rulesOperator,
                rules: [
                  ...props.rules,
                  {
                    id: crypto.randomUUID(),
                    target: 'body',
                    modifier: '',
                    operator: 'equals',
                    value: ''
                  }
                ]
              })
            }
          >
            + rule
          </button>
        </div>
      </div>

      {props.rules.length === 0 ? (
        <p className="muted">No rules — default/random response selection applies.</p>
      ) : (
        <div className="rule-list">
          {props.rules.map((rule) => (
            <div key={rule.id} className="rule-row">
              <Select
                value={rule.target}
                onChange={(e) =>
                  updateRule(rule.id, { target: e.target.value as RuleTarget })
                }
              >
                {TARGETS.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </Select>
              <input
                placeholder="field / header / key"
                value={rule.modifier}
                onChange={(e) => updateRule(rule.id, { modifier: e.target.value })}
              />
              <Select
                value={rule.operator}
                onChange={(e) =>
                  updateRule(rule.id, { operator: e.target.value as RuleOperator })
                }
              >
                {OPERATORS.map((op) => (
                  <option key={op} value={op}>
                    {op}
                  </option>
                ))}
              </Select>
              <input
                placeholder="value"
                value={rule.value}
                onChange={(e) => updateRule(rule.id, { value: e.target.value })}
                disabled={rule.operator === 'null' || rule.operator === 'empty'}
              />
              <label className="invert">
                <input
                  type="checkbox"
                  checked={Boolean(rule.invert)}
                  onChange={(e) => updateRule(rule.id, { invert: e.target.checked })}
                />
                not
              </label>
              <button
                type="button"
                className="btn danger"
                onClick={() =>
                  props.onChange({
                    rulesOperator: props.rulesOperator,
                    rules: props.rules.filter((r) => r.id !== rule.id)
                  })
                }
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export const RuleBuilder = memo(RuleBuilderImpl);
