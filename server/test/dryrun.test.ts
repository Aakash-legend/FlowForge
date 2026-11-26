import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import httpLib from 'node:http';
import httpsLib from 'node:https';
import { runPipeline } from '../src/engine/runner.ts';
import { handlers } from '../src/engine/nodes/index.ts';
import { runAgent } from '../src/engine/nodes/agent.ts';
import { triggerErrorPipeline } from '../src/runs/execute.ts';
import { redactConfig } from '../src/lib/templates.ts';
import { encrypt } from '../src/lib/crypto.ts';
import { prisma, redis } from '../src/db.ts';
import { runQueue, queueConnection } from '../src/queue.ts';
import type { Graph, RunEventPayload, WouldSend } from '../src/engine/types.ts';

after(async () => {
  await prisma.user.deleteMany({ where: { email: { startsWith: 'test-dry-' } } });
  await prisma.$disconnect();
  await runQueue.close();
  queueConnection.disconnect();
  redis.disconnect();
});

const newUser = () => prisma.user.create({ data: { email: `test-dry-${crypto.randomUUID()}@flowforge.dev`, passwordHash: '!' } });

/** Counts every outbound call: fetch (Gmail, Sheets, Slack, key-based blocks) and node:http/https (HTTP block). */
function watchNetwork() {
  const calls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any) => {
    calls.push(`fetch ${url}`);
    return new Response(JSON.stringify({ ok: true, id: 'x', records: [{ id: 'r' }], result: { message_id: 1 } }), { status: 200 });
  }) as typeof fetch;
  const r1 = mock.method(httpLib, 'request', () => {
    calls.push('http.request');
    throw new Error('network blocked in test');
  });
  const r2 = mock.method(httpsLib, 'request', () => {
    calls.push('https.request');
    throw new Error('network blocked in test');
  });
  return { calls, restore: () => ((globalThis.fetch = realFetch), r1.mock.restore(), r2.mock.restore()) };
}

/** One of every side-effect block, fed by an LLM (mock provider), plus an approval that would email someone. */
const everySink = (cred: (t: string) => string): Graph => ({
  nodes: [
    { id: 'l', name: 'draft', type: 'llm', config: { provider: 'mock', prompt: 'Write a note about {{input}}' } },
    { id: 'ok', name: 'gate', type: 'approval', config: { message: 'Send {{draft.output}}?', notifyEmail: 'boss@example.com' } },
    { id: 'gm', name: 'mail', type: 'gmail', config: { to: 'team@example.com', subject: 'Note', body: '{{draft.output}}' } },
    { id: 'sl', name: 'chat', type: 'slack', config: { channel: '#general', text: '{{draft.output}}' } },
    { id: 'sh', name: 'sheet', type: 'sheetsWrite', config: { spreadsheetId: 'S1', range: 'A1', values: '[["{{input}}"]]' } },
    { id: 'dc', name: 'disc', type: 'discord', config: { credential: cred('discord'), content: '{{draft.output}}' } },
    { id: 'tg', name: 'tele', type: 'telegram', config: { credential: cred('telegram'), chatId: '42', text: '{{draft.output}}' } },
    { id: 'no', name: 'page', type: 'notion', config: { credential: cred('notion'), databaseId: 'db1', title: '{{input}}', content: '{{draft.output}}' } },
    { id: 'gh', name: 'issue', type: 'github', config: { credential: cred('github'), repo: 'o/r', title: 'About {{input}}', body: '{{draft.output}}' } },
    { id: 'at', name: 'row', type: 'airtable', config: { credential: cred('airtable'), baseId: 'app1', table: 'Leads', fields: '{"Name": "{{input}}"}' } },
    { id: 'hp', name: 'hook', type: 'http', config: { method: 'POST', url: 'https://hooks.example.com/in?token=abc', headers: '{"Authorization":"Bearer t"}', body: '{{draft.output}}' } },
  ],
  edges: [{ source: 'l', target: 'ok' }, ...['gm', 'sl', 'sh', 'dc', 'tg', 'no', 'gh', 'at', 'hp'].map((t) => ({ source: 'ok', target: t, sourceHandle: 'true' }))],
});
const SINKS = ['gm', 'sl', 'sh', 'dc', 'tg', 'no', 'gh', 'at', 'hp'];

test('dry run: no integration makes an outbound call or reads a credential, and every would-send is recorded in order', async () => {
  const user = await newUser(); // no Google/Slack tokens and no saved credentials at all
  const net = watchNetwork();
  try {
    const g = everySink(() => 'no-such-credential');
    const events: RunEventPayload[] = [];
    const { context } = await runPipeline(g, 'Ada', { userId: user.id, dryRun: true, onEvent: (e) => void events.push(e) });
    assert.deepEqual(net.calls, [], 'no outbound call');
    for (const id of SINKS) {
      const last = events.filter((e) => e.nodeId === id).at(-1)!;
      assert.equal(last.status, 'success', `${id} would have needed a credential or token in a real run`);
      assert.equal((context[id].output as any).dryRun, true);
    }
    const sends = events.flatMap((e) => (e.status === 'success' ? ((e.meta?.wouldSend as (WouldSend & { seq: number })[]) ?? []) : []));
    assert.deepEqual(sends.map((s) => s.service), ['Approval request', 'Gmail', 'Slack', 'Google Sheets', 'Discord', 'Telegram', 'Notion', 'GitHub', 'Airtable', 'HTTP']);
    assert.deepEqual(sends.map((s) => s.seq), [...sends.keys()], 'numbered in the order they happened');
    assert.equal(sends[0].target, 'boss@example.com');
    const hp = sends.at(-1)!;
    assert.equal(hp.target, 'POST https://hooks.example.com/in?token=abc');
    assert.equal((hp.payload as any).url, 'https://hooks.example.com/in?token=%5Bredacted%5D', 'secrets are not shown');
    assert.deepEqual(JSON.parse((hp.payload as any).headers), {});
    assert.ok(sends.every((s) => !JSON.stringify(s.payload).includes('no-such-credential')));
    assert.equal(context.gate.output.approved, true, 'approvals pass automatically');

    // A GET is a read: it runs normally, even in a dry run.
    assert.equal(handlers.http.sideEffect!({ method: 'GET', url: 'https://x' }), null);
  } finally {
    net.restore();
  }
});

test('dry run: the preview payload is exactly what a real run hands the integration', async () => {
  const user = await newUser();
  const g = everySink((t) => `cred-${t}`);
  const received: Record<string, Record<string, any>> = {};
  const originals = new Map(SINKS.map((id) => [id, g.nodes.find((n) => n.id === id)!.type]).map(([id, type]) => [type, handlers[type].run]));
  for (const [type] of originals) handlers[type].run = async (config, ctx) => ((received[ctx.nodeId] = config), { ok: true });
  try {
    const real = await runPipeline(g, 'Ada', { userId: user.id, resume: undefined, onEvent: () => {} }).catch((e) => e);
    // The real run pauses at the approval; approve it and let it send.
    real.context.__approvals = { ok: { approved: true } };
    await runPipeline(g, 'Ada', { userId: user.id, resume: { context: real.context, statuses: { l: 'success' } } });
    const dry = await runPipeline(g, 'Ada', { userId: user.id, dryRun: true });
    for (const id of SINKS) {
      assert.ok(received[id], `${id} was called in the real run`);
      assert.deepEqual(dry.context[id].output.wouldSend.payload, redactConfig(received[id]), `${id}: preview matches the real call`);
    }
  } finally {
    for (const [type, run] of originals) handlers[type].run = run;
  }
});

test('dry run: what a key-based block would send matches the request a real run puts on the wire', async () => {
  const user = await newUser();
  const cred = await prisma.credential.create({ data: { userId: user.id, name: 'd', type: 'discord', secret: encrypt('https://discord.com/api/webhooks/1/abc') } });
  const g: Graph = { nodes: [{ id: 'd', type: 'discord', config: { credential: cred.id, content: 'Hello {{input}}' } }], edges: [] };
  const net = watchNetwork();
  try {
    const dry = await runPipeline(g, 'Ada', { userId: user.id, dryRun: true });
    assert.deepEqual(net.calls, []);
    const realFetch = globalThis.fetch;
    let wire: any;
    globalThis.fetch = (async (_u: any, init: any) => ((wire = JSON.parse(init.body)), realFetch('data:,{}'))) as typeof fetch;
    await runPipeline(g, 'Ada', { userId: user.id });
    assert.equal(wire.content, dry.context.d.output.wouldSend.payload.content);
  } finally {
    net.restore();
  }
});

test('dry run: agent writes and pipeline tools are simulated too; GETs still run', async () => {
  const user = await newUser();
  const inner = await prisma.pipeline.create({
    data: { userId: user.id, name: 'Notify', graph: { nodes: [{ id: 's', type: 'slack', config: { channel: '#ops', text: 'Hi {{input}}' } }], edges: [] } },
  });
  const net = watchNetwork();
  try {
    const replies = [
      '{"tool":"http_request","args":{"method":"POST","url":"https://api.example.com/orders","body":"x"}}',
      `{"tool":"pipeline_notify","args":{"input":"Ada"}}`,
      '{"answer":"done"}',
    ];
    const sends: WouldSend[] = [];
    const out = await runAgent(
      { prompt: 'go', tools: ['http', `pipeline:${inner.id}`] },
      { nodeId: 'a', context: {}, inputs: {}, userId: user.id, depth: 0, addTokens: () => {}, dryRun: true, recordWouldSend: (w) => void sends.push(w) },
      async () => ({ text: replies.shift()!, inputTokens: 1, outputTokens: 1 }),
    );
    assert.equal(out.answer, 'done');
    assert.deepEqual(net.calls, []);
    assert.deepEqual(sends.map((s) => `${s.service} ${s.target}`), ['HTTP (agent tool) POST https://api.example.com/orders', 'Slack #ops']);
    assert.deepEqual((sends[1].payload as any).text, 'Hi Ada');
  } finally {
    net.restore();
  }
});

test('dry run with taint tracking: warns instead of pausing, and still shows the payload', async () => {
  const g: Graph = {
    nodes: [
      { id: 'w', name: 'hook', type: 'webhook', config: {} },
      { id: 's', name: 'post', type: 'slack', config: { channel: '#x', text: '{{hook.output}}' } },
    ],
    edges: [{ source: 'w', target: 's' }],
  };
  const events: RunEventPayload[] = [];
  const res = await runPipeline(g, 'evil', { dryRun: true, taint: { policy: 'approve' }, onEvent: (e) => void events.push(e) });
  const meta = events.filter((e) => e.nodeId === 's').at(-1)!.meta as any;
  assert.match(meta.taint.held, /Untrusted data from hook reaches Slack \(#x\): a real run would wait for approval/);
  assert.equal(meta.wouldSend[0].payload.text, 'evil');
  assert.equal(res.context.s.output.dryRun, true);
  const blocked = await runPipeline(g, 'evil', { dryRun: true, taint: { policy: 'block' } });
  assert.equal(blocked.context.s.output.dryRun, true, 'the dry run finishes and reports the block');
});

test('normal runs are unchanged: handlers are called, no dry-run marks, and a failed dry run starts no error workflow', async () => {
  let called = 0;
  const orig = handlers.slack.run;
  handlers.slack.run = async () => (called++, { channel: 'C1', ts: '1' });
  try {
    const events: RunEventPayload[] = [];
    const { context } = await runPipeline({ nodes: [{ id: 's', type: 'slack', config: { channel: '#x', text: 'hi' } }], edges: [] }, null, { onEvent: (e) => void events.push(e) });
    assert.equal(called, 1);
    assert.deepEqual(context.s.output, { channel: 'C1', ts: '1' });
    assert.ok(events.every((e) => e.meta === undefined));
  } finally {
    handlers.slack.run = orig;
  }
  assert.equal(await triggerErrorPipeline({ id: 'r', userId: 'u', pipelineId: 'p', input: null, dryRun: true }, 'boom'), null);
});
