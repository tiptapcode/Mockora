import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { describe, it } from 'node:test';
import {
  createDefaultEnvironment,
  createDefaultResponse,
  createDefaultRoute,
  createDefaultSseConfig,
  type EnvironmentDefinition,
  type SseConfig
} from '@mockora/shared';
import { MockServer, type MockServerOptions } from './mock-server.js';
import { resolveSseStart } from './sse.js';

type Frame = { id?: string; event?: string; data: string; at: number };
type SseResult = { status: number; headers: http.IncomingHttpHeaders; frames: Frame[]; comments: number; ended: 'clean' | 'aborted'; openedAt: number };

/** Minimal SSE reader: frames with arrival times, comments, and how the stream ended. */
function readSse(port: number, path: string, headers: Record<string, string> = {}, opts: { stopAfterMs?: number } = {}) {
  return new Promise<SseResult>((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path, headers: { accept: 'text/event-stream', ...headers } }, (res) => {
      const openedAt = Date.now();
      const out: SseResult = { status: res.statusCode ?? 0, headers: res.headers, frames: [], comments: 0, ended: 'clean', openedAt };
      let buf = '';
      let done = false;
      const finish = (how: 'clean' | 'aborted') => {
        if (done) return;
        done = true;
        out.ended = how;
        resolve(out);
      };
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buf += chunk;
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const f: Frame = { data: '', at: Date.now() - openedAt };
          const data: string[] = [];
          let comment = true;
          for (const line of block.split('\n')) {
            if (line.startsWith(':')) continue;
            comment = false;
            const [k, ...rest] = line.split(':');
            const v = rest.join(':').replace(/^ /, '');
            if (k === 'id') f.id = v;
            else if (k === 'event') f.event = v;
            else if (k === 'data') data.push(v);
          }
          if (comment) out.comments += 1;
          else {
            f.data = data.join('\n');
            out.frames.push(f);
          }
        }
      });
      res.on('end', () => finish('clean'));
      res.on('aborted', () => finish('aborted'));
      res.on('error', () => finish('aborted'));
      res.on('close', () => finish(res.complete ? 'clean' : 'aborted'));
      if (opts.stopAfterMs) setTimeout(() => { req.destroy(); finish('aborted'); }, opts.stopAfterMs);
    });
    req.on('error', reject);
  });
}

function sseEnv(port: number, sse: Partial<SseConfig>, extra: Partial<EnvironmentDefinition> = {}, script?: string) {
  return createDefaultEnvironment({
    id: `env-sse-${port}`,
    port,
    hostname: '127.0.0.1',
    cors: false,
    routes: [
      createDefaultRoute({
        method: 'GET',
        path: '/stream',
        responses: [
          createDefaultResponse({ mode: 'sse', sse: createDefaultSseConfig(sse), ...(script ? { script: { source: script } } : {}) })
        ]
      })
    ],
    ...extra
  });
}

async function withServer<T>(e: EnvironmentDefinition, fn: (s: MockServer) => Promise<T>, opts: MockServerOptions = {}) {
  const s = new MockServer(e, opts);
  await s.start();
  try {
    return await fn(s);
  } finally {
    await s.stop();
  }
}

const three = [
  { event: 'tick', data: 'one', delayMs: 50 },
  { event: 'tick', data: 'two', delayMs: 100 },
  { event: 'tick', data: 'three', delayMs: 150 }
];

describe('§14.3 SSE responses', () => {
  it('SE-1 / E1: 3 events arrive in order with their delays (±50 ms), unbuffered, then close', async () => {
    await withServer(sseEnv(5631, { events: three }), async (s) => {
      const r = await readSse(5631, '/stream');
      assert.equal(r.status, 200);
      assert.match(String(r.headers['content-type']), /^text\/event-stream/);
      assert.equal(r.headers['cache-control'], 'no-cache, no-transform');
      assert.deepEqual(r.frames.map((f) => f.data), ['one', 'two', 'three']);
      const expected = [50, 150, 300];
      r.frames.forEach((f, i) => assert.ok(Math.abs(f.at - expected[i]!) <= 50, `event ${i} at ${f.at}ms, expected ~${expected[i]}`));
      assert.equal(r.ended, 'clean', 'SE-3 close after the last event');
      // E14: synthesized ids carry the session epoch and the 0-based index
      assert.deepEqual(r.frames.map((f) => f.id), [0, 1, 2].map((i) => `${s.sessionEpoch}.${i}`));
    });
  });

  it('E14: the wire carries the configured id verbatim and `<epoch>.<index>` otherwise', async () => {
    const events = [{ data: 'a', id: 'evt-a' }, { data: 'b' }, { data: 'c', id: 'evt-c' }];
    await withServer(sseEnv(5632, { events }), async (s) => {
      const r = await readSse(5632, '/stream');
      assert.deepEqual(r.frames.map((f) => f.id), ['evt-a', `${s.sessionEpoch}.1`, 'evt-c']);
    });
  });

  it('E2: Last-Event-ID with a configured id resumes from the next event', async () => {
    const events = ['a', 'b', 'c', 'd'].map((d) => ({ data: d, id: `id-${d}` }));
    await withServer(sseEnv(5633, { events }), async () => {
      const r = await readSse(5633, '/stream', { 'last-event-id': 'id-b' });
      assert.deepEqual(r.frames.map((f) => f.data), ['c', 'd']);
      assert.ok(!r.frames.some((f) => f.event === 'mockora-reset'));
    });
  });

  it('E10: events without ids resume by index in the same epoch', async () => {
    const events = ['a', 'b', 'c', 'd'].map((d) => ({ data: d }));
    await withServer(sseEnv(5634, { events }), async (s) => {
      const r = await readSse(5634, '/stream', { 'last-event-id': `${s.sessionEpoch}.1` });
      assert.deepEqual(r.frames.map((f) => f.data), ['c', 'd']);
      assert.deepEqual(r.frames.map((f) => f.id), [`${s.sessionEpoch}.2`, `${s.sessionEpoch}.3`]);
    });
  });

  it('E11: Last-Event-ID from a different epoch restarts at 0 behind a mockora-reset event', async () => {
    const events = ['a', 'b', 'c'].map((d) => ({ data: d }));
    await withServer(sseEnv(5635, { events }), async (s) => {
      const old = s.sessionEpoch;
      await s.resetCassetteSession(); // SS-2: new session epoch
      const r = await readSse(5635, '/stream', { 'last-event-id': `${old}.1` });
      assert.equal(r.frames[0]!.event, 'mockora-reset');
      assert.equal(JSON.parse(r.frames[0]!.data).reason, 'epoch_changed');
      assert.deepEqual(r.frames.slice(1).map((f) => f.data), ['a', 'b', 'c']);
    });
  });

  it('E12: an unknown id in the current epoch gets the same reset', async () => {
    const events = ['a', 'b'].map((d) => ({ data: d, id: `id-${d}` }));
    await withServer(sseEnv(5636, { events }), async (s) => {
      for (const id of ['id-zzz', `${s.sessionEpoch}.0` /* names an event that has its own id */, `${s.sessionEpoch}.9`]) {
        const r = await readSse(5636, '/stream', { 'last-event-id': id });
        assert.equal(r.frames[0]!.event, 'mockora-reset', id);
        assert.equal(JSON.parse(r.frames[0]!.data).reason, 'unknown_id');
        assert.deepEqual(r.frames.slice(1).map((f) => f.data), ['a', 'b']);
      }
    });
  });

  it('E15: a malformed synthesized id counts as unknown and resets', async () => {
    const events = ['a', 'b'].map((d) => ({ data: d }));
    await withServer(sseEnv(5637, { events }), async (s) => {
      for (const id of [`${s.sessionEpoch}.x1`, `${s.sessionEpoch}.`, `${s.sessionEpoch}.01`, `${s.sessionEpoch}.-1`]) {
        const r = await readSse(5637, '/stream', { 'last-event-id': id });
        assert.equal(r.frames[0]!.event, 'mockora-reset', id);
        assert.equal(JSON.parse(r.frames[0]!.data).reason, 'malformed_id');
        assert.deepEqual(r.frames.slice(1).map((f) => f.data), ['a', 'b']);
      }
    });
    // pure function: resume only for a well-formed id of the current epoch
    const ep = '6f1c7a2e-1111-4222-8333-944455556666';
    assert.deepEqual(resolveSseStart(`${ep}.0`, [{ data: 'a' }, { data: 'b' }], ep), { kind: 'resume', index: 1 });
    assert.equal(resolveSseStart(`${ep}.1e0`, [{ data: 'a' }, { data: 'b' }], ep).kind, 'reset');
  });

  it('E3 / E13: a drop after event N closes with no final event; same-epoch resume continues at the next index', async () => {
    const events = ['a', 'b', 'c', 'd'].map((d) => ({ data: d }));
    await withServer(sseEnv(5638, { events, dropAfter: 2 }), async (s) => {
      const first = await readSse(5638, '/stream');
      assert.deepEqual(first.frames.map((f) => f.data), ['a', 'b']);
      assert.equal(first.ended, 'aborted', 'connection cut, no terminating chunk');
      const last = first.frames.at(-1)!.id!;
      assert.equal(last, `${s.sessionEpoch}.1`);
      const resumed = await readSse(5638, '/stream', { 'last-event-id': last });
      assert.deepEqual(resumed.frames.map((f) => f.data), ['c', 'd']);
      assert.equal(resumed.ended, 'clean');
      // E9 / SE-10: one journal entry per stream, closed with count and reason
      const entries = (await s.listRequests()).requests;
      assert.equal(entries.length, 2);
      assert.deepEqual(entries.map((e) => e.stream), [
        { open: false, events: 2, endReason: 'dropped' },
        { open: false, events: 2, endReason: 'completed' }
      ]);
    });
  });

  it('E9: the journal entry exists while the stream is open (open: true, events: 0)', async () => {
    await withServer(sseEnv(5639, { events: [{ data: 'late', delayMs: 300 }] }), async (s) => {
      const reading = readSse(5639, '/stream');
      await new Promise((r) => setTimeout(r, 100));
      assert.deepEqual((await s.listRequests()).requests[0]!.stream, { open: true, events: 0 });
      await reading;
      assert.deepEqual((await s.listRequests()).requests[0]!.stream, { open: false, events: 1, endReason: 'completed' });
    });
  });

  it('E5: the stream cap refuses the next stream with 503; streams past the duration cap are closed', async () => {
    const e = sseEnv(5640, { events: [{ data: 'x' }], afterLast: 'keep-open' });
    await withServer(
      e,
      async (s) => {
        const a = readSse(5640, '/stream');
        const b = readSse(5640, '/stream');
        await new Promise((r) => setTimeout(r, 100));
        const third = await fetch('http://127.0.0.1:5640/stream');
        assert.equal(third.status, 503);
        assert.equal(third.headers.get('retry-after'), '2');
        assert.equal(((await third.json()) as { reason: string }).reason, 'stream_limit');
        const [ra, rb] = await Promise.all([a, b]);
        for (const r of [ra, rb]) {
          assert.deepEqual(r.frames.map((f) => f.data), ['x']);
          assert.ok(r.frames.length === 1);
        }
        const reasons = (await s.listRequests()).requests.filter((x) => x.stream).map((x) => x.stream!.endReason);
        assert.deepEqual(reasons, ['max_duration', 'max_duration']);
      },
      { sseLimits: { maxConcurrentStreams: 2, maxStreamMs: 400 } }
    );
  });

  it('SE-7: the per-stream event cap ends the stream', async () => {
    const events = Array.from({ length: 10 }, (_, i) => ({ data: String(i) }));
    await withServer(
      sseEnv(5641, { events }),
      async (s) => {
        const r = await readSse(5641, '/stream');
        assert.equal(r.frames.length, 3);
        assert.equal((await s.listRequests()).requests[0]!.stream!.endReason, 'max_events');
      },
      { sseLimits: { maxEventsPerStream: 3 } }
    );
  });

  it('E7 / SE-3: keep-alive comments on an open stream (keep-open after the last event)', async () => {
    await withServer(
      sseEnv(5642, { events: [{ data: 'only' }], afterLast: 'keep-open' }),
      async () => {
        const r = await readSse(5642, '/stream', {}, { stopAfterMs: 380 });
        assert.deepEqual(r.frames.map((f) => f.data), ['only']);
        assert.ok(r.comments >= 3, `comments ${r.comments}`);
      },
      { sseLimits: { keepAliveMs: 100 } }
    );
  });

  it('SE-6 / E6: a script stream sends events; one that hangs is closed by the sandbox timeout', async () => {
    const good = `export default async function handler(event, context) {
      context.send({ event: 'n', data: '1' });
      await context.faults.delay(20);
      context.send({ event: 'n', data: { two: 2 }, id: 'custom' });
      context.end();
    }`;
    await withServer(sseEnv(5643, { source: 'script' }, {}, good), async (s) => {
      const r = await readSse(5643, '/stream');
      assert.deepEqual(r.frames.map((f) => f.data), ['1', '{"two":2}']);
      assert.deepEqual(r.frames.map((f) => f.id), [`${s.sessionEpoch}.0`, 'custom']);
      assert.equal(r.ended, 'clean');
    });
    const hang = `export default async function handler(event, context) {
      context.send({ data: 'first' });
      await new Promise(() => {});
    }`;
    await withServer(
      sseEnv(5644, { source: 'script' }, {}, hang),
      async (s) => {
        const t = Date.now();
        const r = await readSse(5644, '/stream');
        assert.deepEqual(r.frames.map((f) => f.data), ['first']);
        assert.ok(Date.now() - t < 2000);
        assert.equal((await s.listRequests()).requests[0]!.stream!.endReason, 'script_timeout');
      },
      { sseLimits: { scriptIdleMs: 300 } }
    );
  });

  it('E8: a script that floods past the 1 MB buffer is dropped and logged', async () => {
    const flood = `export default async function handler(event, context) {
      const big = 'x'.repeat(256 * 1024);
      for (let i = 0; i < 900; i++) context.send({ data: big });
      context.end();
    }`;
    const warnings: string[] = [];
    await withServer(
      sseEnv(5645, { source: 'script' }, {}, flood),
      async (s) => {
        // a client that sends the request and then never reads
        const sock = net.connect(5645, '127.0.0.1');
        await new Promise<void>((r) => sock.once('connect', () => r()));
        sock.write('GET /stream HTTP/1.1\r\nHost: x\r\nAccept: text/event-stream\r\n\r\n');
        sock.pause();
        const deadline = Date.now() + 8000;
        while (Date.now() < deadline) {
          const st = (await s.listRequests()).requests[0]?.stream;
          if (st && !st.open) break;
          await new Promise((r) => setTimeout(r, 50));
        }
        sock.destroy();
        assert.equal((await s.listRequests()).requests[0]!.stream!.endReason, 'backpressure');
        assert.ok(warnings.some((w) => w === 'sse_backpressure'));
      },
      { onWarning: (code) => warnings.push(code) }
    );
  });
});
