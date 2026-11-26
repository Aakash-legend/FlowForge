import { test, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { handlers } from '../src/engine/nodes/index.ts';
import { executeRun } from '../src/runs/execute.ts';
import { createRun } from '../src/runs/create.ts';
import { createReplay, affectedBy } from '../src/runs/replay.ts';
import { prisma, redis } from '../src/db.ts';
import { runQueue, queueConnection } from '../src/queue.ts';
import type { Graph } from '../src/engine/types.ts';

after(async () => {
  await prisma.user.deleteMany({ where: { email: { startsWith: 'test-replay-' } } });
  await prisma.$disconnect();
  await runQueue.close();
  queueConnection.disconnect();
  redis.disconnect();
});

/** Stub the outside world: count calls to the HTTP, LLM and Slack handlers. */
const calls = { http: 0, llm: [] as string[], slack: [] as string[] };
const saved = { http: handlers.http.run, llm: handlers.llm.run, slack: handlers.slack.run };
const env = { replay: process.env.FEATURE_REPLAY, taint: process.env.FEATURE_TAINT };
const restoreEnv = (k: string, v: string | undefined) => (v === undefined ? delete process.env[k] : (process.env[k] = v));
beforeEach(() => {
  calls.http = 0;
  calls.llm = [];
  calls.slack = [];
  handlers.http.run = async () => (calls.http++, { title: 'Release 2.0' });
  handlers.llm.run = async (c) => (calls.llm.push(c.prompt), `LLM(${c.prompt})`);
  handlers.slack.run = async (c) => (calls.slack.push(c.text), { channel: 'C1', ts: '1' });
  process.env.FEATURE_REPLAY = 'true';
  delete process.env.FEATURE_TAINT; // these tests set taint per pipeline, whatever the server default
});
afterEach(() => {
  Object.assign(handlers.http, { run: saved.http });
  Object.assign(handlers.llm, { run: saved.llm });
  Object.assign(handlers.slack, { run: saved.slack });
  restoreEnv('FEATURE_REPLAY', env.replay);
  restoreEnv('FEATURE_TAINT', env.taint);
});

const graph: Graph = {
  nodes: [
    { id: 'f', name: 'fetch', type: 'http', config: { method: 'GET', url: 'https://api.example.com/releases/latest' } },
    { id: 's', name: 'sum', type: 'llm', config: { provider: 'mock', prompt: 'Summarise {{fetch.output.title}}' } },
    { id: 'p', name: 'post', type: 'slack', config: { channel: '#news', text: '{{sum.output}}' } },
  ],
  edges: [{ source: 'f', target: 's' }, { source: 's', target: 'p' }],
};

async function originalRun(g = graph, taintPolicy?: string) {
  const user = await prisma.user.create({ data: { email: `test-replay-${crypto.randomUUID()}@flowforge.dev`, passwordHash: '!' } });
  const pipeline = await prisma.pipeline.create({ data: { userId: user.id, name: 'Release news', graph: g, ...(taintPolicy && { taintPolicy }) } });
  const run = await createRun({ userId: user.id, graph: g, input: null, pipelineId: pipeline.id, enqueue: false });
  await executeRun(run.id);
  return { user, pipeline, run };
}
const eventsOf = async (runId: string) => Object.fromEntries((await prisma.runEvent.findMany({ where: { runId } })).map((e) => [e.nodeId, e]));

test('runs record each block input (secrets removed) when FEATURE_REPLAY is on, and not when off', async () => {
  const { run } = await originalRun({ ...graph, nodes: graph.nodes.map((n) => (n.id === 'f' ? { ...n, config: { ...n.config, headers: '{"Authorization":"Bearer secret-t"}' } } : n)) });
  const ev = await eventsOf(run.id);
  assert.deepEqual((ev.s.meta as any).input, { provider: 'mock', prompt: 'Summarise Release 2.0' });
  assert.ok(!JSON.stringify(ev.f.meta).includes('secret-t'));

  delete process.env.FEATURE_REPLAY;
  const off = await originalRun();
  for (const e of Object.values(await eventsOf(off.run.id))) assert.equal(e.meta, null, 'nothing extra stored with the flag off');
});

test('replay reuses earlier outputs without re-calling them, applies the override to the replay only, and simulates side effects by default', async () => {
  const { user, pipeline, run } = await originalRun();
  assert.deepEqual([calls.http, calls.llm.length, calls.slack.length], [1, 1, 1]);

  const { replay, rerun } = await createReplay(run.id, user.id, { fromNodeId: 's', override: { config: { prompt: 'Shout {{fetch.output.title}}' } }, enqueue: false });
  assert.deepEqual(rerun.sort(), ['p', 's']);
  assert.equal(replay.dryRun, true, 'replays are dry runs unless asked otherwise');
  const done = await executeRun(replay.id);
  assert.equal(done.status, 'SUCCESS', done.error ?? '');

  assert.equal(calls.http, 1, 'the HTTP block was not called again');
  assert.deepEqual(calls.llm, ['Summarise Release 2.0', 'Shout Release 2.0'], 'the LLM ran again with the edited prompt');
  assert.equal(calls.slack.length, 1, 'no real Slack post from the replay');
  const ev = await eventsOf(replay.id);
  assert.equal((ev.f.meta as any).reused, true);
  assert.deepEqual(ev.f.output, { title: 'Release 2.0' });
  assert.equal(ev.f.tokens, 0, 'reused blocks do not count tokens again');
  assert.equal((ev.p.output as any).wouldSend.payload.text, 'LLM(Shout Release 2.0)');

  // The saved pipeline and the original run are untouched.
  const p = await prisma.pipeline.findUniqueOrThrow({ where: { id: pipeline.id } });
  assert.equal((p.graph as any).nodes[1].config.prompt, 'Summarise {{fetch.output.title}}');
  const orig = await prisma.run.findUniqueOrThrow({ where: { id: run.id } });
  assert.equal((orig.graph as any).nodes[1].config.prompt, 'Summarise {{fetch.output.title}}');
  const r = await prisma.run.findUniqueOrThrow({ where: { id: replay.id } });
  assert.deepEqual([r.replayOfId, r.replayFromNodeId, (r.graph as any).nodes[1].config.prompt], [run.id, 's', 'Shout {{fetch.output.title}}']);
});

test('a real replay (explicitly requested) sends; replaying from the first block reruns everything', async () => {
  const { user, run } = await originalRun();
  const real = await createReplay(run.id, user.id, { fromNodeId: 's', real: true, enqueue: false });
  assert.equal(real.replay.dryRun, false);
  await executeRun(real.replay.id);
  assert.deepEqual(calls.slack, ['LLM(Summarise Release 2.0)', 'LLM(Summarise Release 2.0)']);

  const all = await createReplay(run.id, user.id, { fromNodeId: 'f', enqueue: false });
  assert.deepEqual(all.rerun.sort(), ['f', 'p', 's']);
});

test('replay refuses unfinished runs, unknown blocks and bad overrides', async () => {
  const { user, run } = await originalRun();
  await assert.rejects(createReplay(run.id, user.id, { fromNodeId: 'nope', enqueue: false }), /not in this run/);
  await assert.rejects(createReplay(run.id, user.id, { fromNodeId: 's', override: { config: [] as any }, enqueue: false }), /must be an object/);
  await prisma.run.update({ where: { id: run.id }, data: { status: 'RUNNING' } });
  await assert.rejects(createReplay(run.id, user.id, { fromNodeId: 's', enqueue: false }), /Only finished runs/);
});

test('affectedBy follows edges and placeholder/expression references; a block in a loop replays from its loop', async () => {
  const g: Graph = {
    nodes: [
      { id: 'a', name: 'a', type: 'transform', config: { expression: '1' } },
      { id: 'b', name: 'b', type: 'transform', config: { expression: '2' } },
      { id: 'c', type: 'llm', config: { prompt: 'uses {{a.output}}' } }, // no edge from a
      { id: 'd', type: 'transform', config: { expression: 'input.b.output' } },
    ],
    edges: [{ source: 'a', target: 'b' }],
  };
  assert.deepEqual([...affectedBy(g, 'a')].sort(), ['a', 'b', 'c', 'd']);
  assert.deepEqual([...affectedBy(g, 'c')], ['c']);

  const looped: Graph = {
    nodes: [
      { id: 'L', name: 'each', type: 'loop', config: { items: '[1, 2]' } },
      { id: 'x', name: 'x', type: 'transform', config: { expression: 'input.item * 10' } },
      { id: 'm', name: 'all', type: 'merge', config: {} },
    ],
    edges: [{ source: 'L', target: 'x' }, { source: 'x', target: 'm' }],
  };
  const { user, run } = await originalRun(looped);
  const { startNodeId, replay } = await createReplay(run.id, user.id, { fromNodeId: 'x', override: { config: { expression: 'input.item * 100' } }, enqueue: false });
  assert.equal(startNodeId, 'L');
  await executeRun(replay.id);
  assert.deepEqual((await eventsOf(replay.id)).m.output, [100, 200]);
});

test('replay keeps taint: reused blocks are re-marked, so a real replay still meets the policy', async () => {
  const g: Graph = {
    nodes: [
      { id: 'w', name: 'hook', type: 'webhook', config: {} },
      { id: 's', name: 'sum', type: 'llm', config: { provider: 'mock', prompt: 'Summarise {{hook.output}}' } },
      { id: 'p', name: 'post', type: 'slack', config: { channel: '#news', text: '{{sum.output}}' } },
    ],
    edges: [{ source: 'w', target: 's' }, { source: 's', target: 'p' }],
  };
  const { user, pipeline, run } = await originalRun(g); // taint off: it sent
  assert.equal(calls.slack.length, 1);
  await prisma.pipeline.update({ where: { id: pipeline.id }, data: { taintPolicy: 'block' } });
  const { replay } = await createReplay(run.id, user.id, { fromNodeId: 'p', real: true, enqueue: false });
  const done = await executeRun(replay.id);
  assert.equal(done.status, 'ERROR');
  assert.match(done.error!, /Untrusted data from hook reaches Slack/);
  assert.equal(calls.slack.length, 1, 'the replay did not send');
});
