import type { NodeDef } from './types.ts';
import { findPlaceholders } from './template.ts';

export type TaintPolicy = 'allow' | 'approve' | 'block';
export const TAINT_POLICIES: TaintPolicy[] = ['allow', 'approve', 'block'];

/** Why a value is untrusted: the source blocks it came from, and the blocks it came through. */
export type TaintMark = { name?: string; origins: string[]; via: string[] };
/** Kept in context.__taint (so it survives an approval pause), keyed by node id, plus "input" and "item". */
export type TaintMap = Record<string, TaintMark>;

/**
 * Keys a block reads from the context: placeholder heads in ordinary fields, and the keys an
 * expression reaches through `input.<key>` / `input["key"]`. 'all' when an expression uses
 * `input` some other way (destructuring, dynamic keys), so it could read anything.
 */
export function readsOf(node: NodeDef, rawFields: string[] = []): Set<string> | 'all' {
  const cfg = node.config ?? {};
  const refs = new Set<string>();
  const plain = Object.entries(cfg).filter(([k]) => !rawFields.includes(k)).map(([, v]) => v);
  for (const p of findPlaceholders(plain)) refs.add(p.split('.')[0]);
  for (const k of rawFields) {
    if (typeof cfg[k] !== 'string') continue;
    for (const m of cfg[k].matchAll(/(?<![\w$.])input\b(\s*(?:\?\.|\.)\s*([A-Za-z_$][\w$]*)|\s*(?:\?\.)?\[\s*(['"`])([^'"`]+)\3\s*\])?/g)) {
      if (!m[1]) return 'all';
      refs.add(m[2] ?? m[4]);
    }
  }
  return refs;
}

/** The taint a block picks up from what it reads and from the live edges into it (a tainted branch decides whether it runs). */
export function taintOf(node: NodeDef, rawFields: string[] | undefined, parents: string[], map: TaintMap, isSource: boolean): TaintMark | null {
  const reads = readsOf(node, rawFields);
  const via = new Set(parents.filter((id) => map[id]));
  for (const [key, mark] of Object.entries(map)) {
    if (key === node.id) continue;
    if (reads === 'all' || reads.has(key) || (mark.name && reads.has(mark.name))) via.add(key);
  }
  const origins = new Set([...via].flatMap((k) => map[k].origins));
  if (isSource) origins.add(node.id);
  if (!origins.size) return null;
  return { name: node.name, origins: [...origins], via: [...via] };
}

/** Readable names for the keys in a taint mark (for the run view and approval messages). */
export const describe = (ids: string[], map: TaintMap) =>
  ids.map((id) => (id === 'input' ? 'run input' : id === 'item' ? 'loop item' : map[id]?.name || id));
