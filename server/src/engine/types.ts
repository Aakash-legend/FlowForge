export type NodeDef = {
  id: string;
  type: string;
  /** Optional readable alias, so prompts can say {{summary.output}} instead of a UUID. */
  name?: string;
  config: Record<string, any>;
  position?: { x: number; y: number };
};

export type EdgeDef = {
  id?: string;
  source: string;
  target: string;
  /** For conditional nodes: "true" | "false". */
  sourceHandle?: string | null;
};

export type Graph = { nodes: NodeDef[]; edges: EdgeDef[] };

export type NodeStatus = 'pending' | 'running' | 'success' | 'error' | 'skipped' | 'auth_error' | 'waiting';

export type RunEventPayload = {
  nodeId: string;
  status: NodeStatus;
  output?: unknown;
  error?: string;
  /** LLM tokens this block used (summed over loop iterations). */
  tokens?: number;
  startedAt?: Date;
  endedAt?: Date;
  /** Optional extras (taint path, dry-run would-sends, recorded input); stored in RunEvent.meta. */
  meta?: Record<string, unknown>;
};

/** One write a side-effect block would make (dry run preview). */
export type WouldSend = { service: string; target: string; payload: unknown };

export type Context = Record<string, any>;

export type NodeContext = {
  nodeId: string;
  context: Context;
  /** Outputs of the live upstream blocks, keyed by name (or id). */
  inputs: Record<string, unknown>;
  userId?: string;
  signal?: AbortSignal;
  /** How many pipelines deep this block runs (an agent calling a pipeline adds one). */
  depth: number;
  addTokens: (n: number) => void;
  /** Dry run: blocks must not write to outside services; record what they would send instead. */
  dryRun?: boolean;
  recordWouldSend?: (w: WouldSend) => void;
  /** Taint tracking is on: the policy, and whether this block read untrusted data. */
  taint?: { policy: 'allow' | 'approve' | 'block'; tainted: boolean };
};

export type NodeHandler = {
  /** Config fields that hold code and must not get {{placeholder}} substitution. */
  rawFields?: string[];
  run: (config: Record<string, any>, ctx: NodeContext) => Promise<unknown>;
  /** Taint source: its output can carry text nobody in the workspace wrote (webhooks, HTTP, documents). */
  taintSource?: (config: Record<string, any>) => boolean;
  /** Side-effect sink: what it writes to for this (resolved) config, or null when the config only reads. */
  sideEffect?: (config: Record<string, any>) => { service: string; target: string } | null;
};
