type Counter = Map<string, number>;

const counters: Counter = new Map();

export function inc(name: string, by = 1) {
  counters.set(name, (counters.get(name) ?? 0) + by);
}

export function renderPrometheus(extra: Record<string, string | number> = {}) {
  const lines: string[] = [
    '# HELP mockora_up Mockora API process up',
    '# TYPE mockora_up gauge',
    'mockora_up 1'
  ];
  for (const [k, v] of Object.entries(extra)) {
    const metric = `mockora_${k.replace(/[^a-zA-Z0-9_]/g, '_')}`;
    lines.push(`# TYPE ${metric} gauge`, `${metric} ${v}`);
  }
  for (const [name, value] of counters) {
    const metric = `mockora_${name.replace(/[^a-zA-Z0-9_]/g, '_')}`;
    lines.push(`# TYPE ${metric} counter`, `${metric} ${value}`);
  }
  return lines.join('\n') + '\n';
}
