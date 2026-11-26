import type { Prisma } from '@prisma/client';
import { prisma } from '../db.ts';
import { enqueueRun } from '../queue.ts';
import { HttpError } from '../api/http.ts';
import { createRun } from './create.ts';
import { handlers } from '../engine/nodes/index.ts';
import { loopBody } from '../engine/runner.ts';
import { topoSort } from '../engine/dag.ts';
import { readsOf, taintOf, type TaintMap } from '../engine/taint.ts';
import { taintPolicyFor } from '../lib/config.ts';
import type { Graph, NodeDef } from '../engine/types.ts';

/** The block and everything that uses its result: wired after it, or reading it by placeholder or expression. */
export function affectedBy(graph: Graph, startId: string): Set<string> {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const reads = new Map(graph.nodes.map((n) => [n.id, readsOf(n, handlers[n.type]?.rawFields)]));
  const hit = new Set([startId]);
  const queue = [startId];
  while (queue.length) {
    const m = byId.get(queue.shift()!)!;
    for (const n of graph.nodes) {
      if (hit.has(n.id)) continue;
      const r = reads.get(n.id)!;
      const uses = graph.edges.some((e) => e.source === m.id && e.target === n.id) || r === 'all' || r.has(m.id) || (!!m.name && r.has(m.name));
      if (uses) {
        hit.add(n.id);
        queue.push(n.id);
      }
    }
  }
  return hit;
}

type Override = { config?: Record<string, unknown> };

/**
 * Replays a finished run from one block: earlier results are reused as stored (copied events,
 * a resume checkpoint), and the block plus everything it affects runs again, optionally with an
 * edited config for this replay only. Side effects are simulated unless `real` is set.
 */
export async function createReplay(runId: string, userId: string, opts: { fromNodeId: string; override?: Override; real?: boolean; enqueue?: boolean }) {
  const run = await prisma.run.findUnique({ where: { id: runId }, include: { events: true } });
  if (!run) throw new HttpError(404, 'Run not found');
  if (['PENDING', 'RUNNING', 'WAITING'].includes(run.status)) throw new HttpError(409, 'Only finished runs can be replayed');
  const original = run.graph as unknown as Graph;
  const chosen = original.nodes.find((n) => n.id === opts.fromNodeId);
  if (!chosen) throw new HttpError(400, 'That block is not in this run');
  if (opts.override?.config !== undefined && (typeof opts.override.config !== 'object' || opts.override.config === null || Array.isArray(opts.override.config))) {
    throw new HttpError(400, 'override.config must be an object');
  }

  // The edit applies to this replay's copy of the graph only; the saved pipeline is never touched.
  const graph: Graph = {
    ...original,
    nodes: original.nodes.map((n) => (n.id === chosen.id && opts.override?.config ? { ...n, config: { ...n.config, ...opts.override.config } } : n)),
  };
  // A block inside a loop ran once per item, so the replay starts at its loop.
  const loop = graph.nodes.find((n) => n.type === 'loop' && loopBody(graph, n.id).has(chosen.id));
  const start = loop ?? chosen;

  const events = new Map(run.events.map((e) => [e.nodeId, e]));
  const rerun = affectedBy(graph, start.id);
  // Blocks that didn't finish cleanly (failed, never reached) run again too.
  for (const n of graph.nodes) if (!['success', 'skipped'].includes(events.get(n.id)?.status ?? '')) rerun.add(n.id);
  for (const n of graph.nodes) if (n.type === 'loop' && rerun.has(n.id)) for (const id of loopBody(graph, n.id)) rerun.add(id);
  const reused = graph.nodes.filter((n) => !rerun.has(n.id));

  const context: Record<string, any> = { input: run.input };
  for (const n of reused) {
    const e = events.get(n.id)!;
    if (e.status !== 'success') continue;
    context[n.id] = { output: e.output };
    if (n.name) context[n.name] = context[n.id];
  }

  // Taint marks of reused blocks are recomputed from the graph (it is static), so a replay can't launder untrusted data.
  const pipeline = run.pipelineId ? await prisma.pipeline.findUnique({ where: { id: run.pipelineId }, select: { taintPolicy: true } }) : null;
  if (taintPolicyFor(pipeline?.taintPolicy)) {
    const trigger = run.deploymentId ? (await prisma.deployment.findUnique({ where: { id: run.deploymentId }, select: { type: true } }))?.type : null;
    const map: TaintMap = trigger && trigger !== 'cron' ? { input: { origins: ['input'], via: [] } } : {};
    const reusedIds = new Set(reused.map((n) => n.id));
    for (const n of topoSort(graph)) {
      if (!reusedIds.has(n.id) || events.get(n.id)?.status !== 'success') continue;
      const parents = graph.edges.filter((e) => e.target === n.id && events.get(e.source)?.status === 'success').map((e) => e.source);
      const mark = taintOf(n, handlers[n.type]?.rawFields, parents, map, !!handlers[n.type]?.taintSource?.(n.config ?? {}));
      if (mark) map[n.id] = mark;
    }
    context.__taint = map;
  }

  const replay = await createRun({
    userId,
    graph,
    input: run.input,
    pipelineId: run.pipelineId,
    enqueue: false,
    dryRun: !opts.real,
    replay: { ofId: run.id, fromNodeId: chosen.id, checkpoint: JSON.parse(JSON.stringify({ context })) },
  });
  const copy = (n: NodeDef) => {
    const e = events.get(n.id)!;
    return {
      runId: replay.id,
      nodeId: n.id,
      status: e.status,
      output: (e.output ?? undefined) as Prisma.InputJsonValue | undefined,
      error: e.error,
      // Reused, not spent again: the tokens stay with the original run.
      tokens: 0,
      startedAt: e.startedAt,
      endedAt: e.endedAt,
      meta: { ...((e.meta as object | null) ?? {}), reused: true } as Prisma.InputJsonValue,
    };
  };
  await prisma.runEvent.createMany({
    data: [...reused.map(copy), ...graph.nodes.filter((n) => rerun.has(n.id)).map((n) => ({ runId: replay.id, nodeId: n.id, status: 'pending' }))],
  });
  if (opts.enqueue !== false) await enqueueRun(replay.id);
  return { replay, startNodeId: start.id, rerun: [...rerun] };
}
