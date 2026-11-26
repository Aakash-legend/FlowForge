import type { Context, EdgeDef, Graph, NodeDef, RunEventPayload, WouldSend } from './types.ts';
import { topoSort } from './dag.ts';
import { resolveConfig } from './template.ts';
import { ApprovalPending, AuthError, InvalidGraphError, NodeExecutionError, TaintBlockedError } from './errors.ts';
import { handlers } from './nodes/index.ts';
import { redactConfig } from '../lib/templates.ts';
import { describe, taintOf, type TaintMap, type TaintMark, type TaintPolicy } from './taint.ts';

export type RunOptions = {
  userId?: string;
  signal?: AbortSignal;
  /** Called on every node status change; the worker persists these to Postgres. */
  onEvent?: (e: RunEventPayload) => Promise<void> | void;
  /** Stop before the next block once this many tokens are used. */
  maxTokens?: number | null;
  /** Continue a paused run: its saved context, and the status each block already reached. */
  resume?: { context: Context; statuses: Record<string, string> };
  /** Nesting level when an agent runs a pipeline as a tool. */
  depth?: number;
  /** Taint tracking (off when absent): what to do when untrusted data reaches a side effect, and whether the run input is untrusted. */
  taint?: { policy: TaintPolicy; inputTainted?: boolean };
  /** Dry run: side-effect blocks record what they would send instead of calling the service; approvals pass automatically. */
  dryRun?: boolean;
  /** Receives every would-send (an agent's pipeline tool passes its own up to the calling block). */
  recordWouldSend?: (w: WouldSend) => void;
  /** Keep each block's resolved config (secrets removed, size-capped) in its event, for replay. */
  recordInputs?: boolean;
};

export type RunResult = { context: Context; tokensUsed: number };

const MAX_RETRIES = 5;

/**
 * Executes a pipeline in topological order. Conditional nodes kill the edges of
 * the branch not taken; a node whose incoming edges are all dead is skipped,
 * and its own outgoing edges die with it. A loop node runs its body (everything
 * downstream of it, up to a merge node) once per item.
 */
export async function runPipeline(graph: Graph, input: unknown, opts: RunOptions = {}): Promise<RunResult> {
  const state: RunState = { tokensUsed: 0, nodeTokens: new Map(), wouldSend: new Map(), seq: 0, inputs: new Map() };
  const context: Context = opts.resume?.context ?? { input };
  // Kept in the context so it survives an approval pause.
  if (opts.taint && !context.__taint) context.__taint = opts.taint.inputTainted ? { input: { origins: ['input'], via: [] } } : {};
  try {
    await runGraph(graph, context, opts, state, true);
  } catch (err) {
    // Tokens spent before the failure still count toward the budget.
    if (err && typeof err === 'object') (err as { tokensUsed?: number }).tokensUsed = state.tokensUsed;
    if (err instanceof ApprovalPending) err.context = context;
    throw err;
  }
  return { context, tokensUsed: state.tokensUsed };
}

/** The nodes a loop repeats: reachable from it, stopping before any merge node. */
export function loopBody(graph: Graph, loopId: string): Set<string> {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const body = new Set<string>();
  const queue = graph.edges.filter((e) => e.source === loopId).map((e) => e.target);
  while (queue.length) {
    const id = queue.shift()!;
    const n = byId.get(id)!;
    if (body.has(id) || n.type === 'merge') continue;
    if (n.type === 'loop') throw new InvalidGraphError(`Loops inside loops aren't supported yet (${id} is inside ${loopId})`);
    if (n.type === 'approval') throw new InvalidGraphError(`Approval blocks can't be inside a loop (${id} is inside ${loopId})`);
    body.add(id);
    queue.push(...graph.edges.filter((e) => e.source === id).map((e) => e.target));
  }
  for (const e of graph.edges) {
    if (body.has(e.target) && e.source !== loopId && !body.has(e.source)) {
      throw new InvalidGraphError(`Block ${e.target} is inside loop ${loopId} but is also connected from ${e.source} outside it; reference outside values with {{placeholders}} instead`);
    }
  }
  return body;
}

type RunState = {
  tokensUsed: number;
  nodeTokens: Map<string, number>;
  /** Dry run: what each block would have sent, numbered in the order it happened. */
  wouldSend: Map<string, (WouldSend & { seq: number })[]>;
  seq: number;
  /** recordInputs: each block's last resolved config. */
  inputs: Map<string, unknown>;
};

const MAX_INPUT_CHARS = 64_000;
/** A config to store with the run: secrets removed, and cut down to a preview if it is very large. */
function storedInput(config: Record<string, any>) {
  const clean = redactConfig(config);
  const text = JSON.stringify(clean);
  return text.length > MAX_INPUT_CHARS ? { truncated: true, preview: text.slice(0, MAX_INPUT_CHARS) } : clean;
}

const wait = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), reject(signal.reason)), { once: true });
  });

async function runGraph(graph: Graph, context: Context, opts: RunOptions, state: RunState, top: boolean) {
  /** Event extras: the taint path and the dry-run would-sends; nothing at all when both features are off. */
  const metaFor = (id: string, mark?: (TaintMark & { held?: string }) | null) => {
    const sends = state.wouldSend.get(id);
    const input = state.inputs.get(id);
    const taint = mark && { from: describe(mark.origins, context.__taint), via: describe(mark.via, context.__taint), ...(mark.held && { held: mark.held }) };
    return taint || sends || input !== undefined ? { meta: { ...(taint && { taint }), ...(sends && { wouldSend: sends }), ...(input !== undefined && { input }) } } : {};
  };
  const order = topoSort(graph);
  for (const n of order) {
    if (!handlers[n.type]) throw new InvalidGraphError(`Unknown node type "${n.type}" on ${n.id}`);
  }
  const emit = async (e: RunEventPayload) => opts.onEvent?.(e);
  const deadEdges = new Set<number>();
  const done = new Set<string>(); // loop bodies, already run by their loop
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const alias = (n: NodeDef) => n.name || n.id;
  const store = (n: NodeDef, value: Record<string, unknown>) => {
    context[n.id] = value;
    if (n.name) context[n.name] = value;
  };

  if (top && !opts.resume) for (const n of order) await emit({ nodeId: n.id, status: 'pending' });
  const before = (top && opts.resume?.statuses) || {};
  /** Conditionals and approvals kill the edges of the branch not taken. */
  const prune = (node: NodeDef, output: unknown, outgoing: (readonly [EdgeDef, number])[]) => {
    if (node.type !== 'conditional' && node.type !== 'approval') return;
    const taken = (node.type === 'approval' ? (output as { approved?: boolean })?.approved : output) ? 'true' : 'false';
    outgoing.filter(([e]) => (e.sourceHandle ?? 'true') !== taken).forEach(([, i]) => deadEdges.add(i));
  };

  for (const node of order) {
    if (done.has(node.id)) continue;
    opts.signal?.throwIfAborted();
    const incoming = graph.edges.map((e, i) => [e, i] as const).filter(([e]) => e.target === node.id);
    const outgoing = graph.edges.map((e, i) => [e, i] as const).filter(([e]) => e.source === node.id);

    // Resuming: blocks that finished before the pause keep their results.
    if (before[node.id] === 'skipped') {
      outgoing.forEach(([, i]) => deadEdges.add(i));
      continue;
    }
    if (context[node.id] && (before[node.id] === 'success' || before[node.id] === 'error')) {
      prune(node, context[node.id].output, outgoing);
      continue;
    }

    if (incoming.length && incoming.every(([, i]) => deadEdges.has(i))) {
      outgoing.forEach(([, i]) => deadEdges.add(i));
      await emit({ nodeId: node.id, status: 'skipped' });
      continue;
    }

    // Outputs of live predecessors, keyed by name; merge nodes combine these.
    const inputs: Record<string, unknown> = {};
    for (const [e, i] of incoming) {
      const src = byId.get(e.source)!;
      if (!deadEdges.has(i) && context[src.id]) inputs[alias(src)] = context[src.id].output;
    }

    const handler = handlers[node.type];
    const cfg = node.config ?? {};
    // Taint: untrusted if it reads, or is wired after, a tainted block (or is a source itself).
    const taintMap = opts.taint ? (context.__taint as TaintMap) : undefined;
    const live = incoming.filter(([, i]) => !deadEdges.has(i)).map(([e]) => e.source);
    const mark = taintMap ? taintOf(node, handler.rawFields, live, taintMap, !!handler.taintSource?.(cfg)) : null;
    if (mark) taintMap![node.id] = mark;
    let held: string | undefined;
    const record = (w: WouldSend) => {
      const list = state.wouldSend.get(node.id) ?? [];
      list.push({ ...w, seq: state.seq++ });
      state.wouldSend.set(node.id, list);
      opts.recordWouldSend?.(w);
    };
    const meta = () => metaFor(node.id, mark && { ...mark, held });

    const tokensOf = () => state.nodeTokens.get(node.id) || undefined;
    if (opts.maxTokens && state.tokensUsed >= opts.maxTokens) {
      const err = new Error(`Token limit reached: this run used ${state.tokensUsed.toLocaleString()} of its ${opts.maxTokens.toLocaleString()}-token limit`);
      await emit({ nodeId: node.id, status: 'error', error: err.message });
      throw new NodeExecutionError(node.id, err, node.name);
    }

    const attempts = 1 + Math.min(Math.max(Math.floor(Number(cfg.retries) || 0), 0), MAX_RETRIES);
    const retryDelay = Math.min(Math.max(Number(cfg.retryDelayMs ?? 1000), 0), 30_000);
    const startedAt = new Date();
    await emit({ nodeId: node.id, status: 'running', startedAt });

    let output: unknown;
    let failure: Error | undefined;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const config = resolveConfig(cfg, context, handler.rawFields);
        if (opts.recordInputs) state.inputs.set(node.id, storedInput(config));
        const effect = handler.sideEffect?.(config) ?? null;
        if (effect && mark && opts.taint!.policy !== 'allow') {
          const why = `Untrusted data from ${describe(mark.origins, taintMap!).join(', ')} reaches ${effect.service} (${effect.target})`;
          const decision = context.__approvals?.[node.id] as { approved?: boolean } | undefined;
          // Approvals pause the whole run, which a loop body can't do.
          const canPause = opts.taint!.policy === 'approve' && top;
          if (opts.dryRun) {
            held = `${why}: a real run would ${canPause ? 'wait for approval' : 'block it'}`;
          } else if (canPause && !decision) {
            held = `${why}: waiting for approval`;
            throw new ApprovalPending(node.id, `${why}.\n\nIt would send:\n${clip(redactConfig(config), 1500)}`);
          } else if (!decision?.approved) {
            held = `${why}: ${canPause ? 'the approver rejected it' : opts.taint!.policy === 'approve' ? "blocked (approvals can't pause inside a loop)" : "blocked by the pipeline's taint policy"}`;
            throw new TaintBlockedError(held);
          } else held = `${why}: approved`;
        }
        if (opts.dryRun && effect) {
          // Never call the service (or read its credential): show the final payload instead.
          const w = { ...effect, payload: redactConfig(config) };
          record(w);
          output = { dryRun: true, wouldSend: w };
          failure = undefined;
          break;
        }
        if (opts.dryRun && node.type === 'approval' && !context.__approvals?.[node.id]) {
          record({ service: 'Approval request', target: [cfg.notifyEmail, cfg.notifySlack].filter(Boolean).join(', ') || 'in the app', payload: { message: config.message ?? '' } });
          context.__approvals = { ...context.__approvals, [node.id]: { approved: true, comment: 'Dry run: approved automatically', decidedAt: new Date().toISOString() } };
        }
        output = await handler.run(config, {
          nodeId: node.id,
          context,
          inputs,
          userId: opts.userId,
          signal: opts.signal,
          depth: opts.depth ?? 0,
          taint: opts.taint && { policy: opts.taint.policy, tainted: !!mark },
          dryRun: opts.dryRun,
          recordWouldSend: record,
          addTokens: (t) => {
            state.tokensUsed += t;
            state.nodeTokens.set(node.id, (state.nodeTokens.get(node.id) ?? 0) + t);
          },
        });
        failure = undefined;
        break;
      } catch (err) {
        failure = err instanceof Error ? err : new Error(String(err));
        // Auth problems, cancellations and approval pauses won't change on retry.
        if (failure instanceof AuthError || failure instanceof ApprovalPending || failure instanceof TaintBlockedError || opts.signal?.aborted || attempt === attempts) break;
        await wait(retryDelay * 2 ** (attempt - 1), opts.signal);
      }
    }

    if (failure instanceof ApprovalPending) {
      await emit({ nodeId: node.id, status: 'waiting', startedAt, ...meta() });
      throw failure;
    }
    if (failure) {
      const status = failure instanceof AuthError ? 'auth_error' : 'error';
      const error = attempts > 1 ? `${failure.message} (after ${attempts} attempts)` : failure.message;
      await emit({ nodeId: node.id, status, error, tokens: tokensOf(), startedAt, endedAt: new Date(), ...meta() });
      if (!cfg.continueOnFail || opts.signal?.aborted) throw new NodeExecutionError(node.id, failure, node.name);
      store(node, { output: null, error }); // downstream can branch on {{name.error}}
      continue;
    }

    if (node.type === 'loop') {
      const items = output as unknown[];
      const body = loopBody(graph, node.id);
      const sub: Graph = {
        nodes: graph.nodes.filter((n) => body.has(n.id)),
        edges: graph.edges.filter((e) => body.has(e.source) && body.has(e.target)),
      };
      const results = new Map<string, unknown[]>([...body].map((id) => [id, []]));
      if (mark) taintMap!.item = { origins: mark.origins, via: [node.id] }; // the items came from tainted data
      for (let index = 0; index < items.length; index++) {
        const iter: Context = { ...context, item: items[index], index }; // shares __taint with the outer context
        await runGraph(sub, iter, opts, state, false);
        for (const id of body) results.get(id)!.push(iter[id]?.output ?? null);
      }
      if (taintMap) delete taintMap.item;
      for (const n of sub.nodes) {
        const out = results.get(n.id)!;
        store(n, { output: out });
        done.add(n.id);
        await emit({ nodeId: n.id, status: items.length ? 'success' : 'skipped', output: out, tokens: state.nodeTokens.get(n.id) || undefined, endedAt: new Date(), ...metaFor(n.id, taintMap?.[n.id]) });
      }
      output = { count: items.length, items };
    }

    store(node, { output });
    prune(node, output, outgoing);
    await emit({ nodeId: node.id, status: 'success', output, tokens: tokensOf(), startedAt, endedAt: new Date(), ...meta() });
  }
}

const clip = (v: unknown, n: number) => {
  const s = typeof v === 'string' ? v : JSON.stringify(v, null, 2);
  return s.length > n ? s.slice(0, n) + '…' : s;
};
