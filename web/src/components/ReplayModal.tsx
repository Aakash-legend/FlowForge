import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { api, errorMessage } from '../lib/api';
import { usePipeline } from '../store/pipelineStore';
import { Button, Label, Modal, Textarea } from './ui';

type RunEvent = { nodeId: string; status: string; output: unknown; error: string | null; startedAt: string | null; meta: { reused?: boolean; input?: unknown } | null };
type RunDetail = { id: string; graph: { nodes: { id: string; type: string; name?: string; config: Record<string, unknown> }[] }; events: RunEvent[]; replayFromNodeId?: string | null };

const show = (v: unknown) => (v === undefined || v === null ? '—' : typeof v === 'string' ? v : JSON.stringify(v, null, 2));

/** Re-run a past run from one block, optionally with an edited config, without touching the saved pipeline. */
export function ReplayModal({ open, onOpenChange, runId, nodeId }: { open: boolean; onOpenChange: (o: boolean) => void; runId: string; nodeId: string }) {
  const [run, setRun] = useState<RunDetail | null>(null);
  const [text, setText] = useState('');
  const [real, setReal] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const node = run?.graph.nodes.find((n) => n.id === nodeId);
  const original = node ? JSON.stringify(node.config, null, 2) : '';

  useEffect(() => {
    if (!open) return;
    setReal(false);
    setConfirming(false);
    api<{ run: RunDetail }>(`/api/runs/${runId}`)
      .then(({ run }) => {
        setRun(run);
        setText(JSON.stringify(run.graph.nodes.find((n) => n.id === nodeId)?.config ?? {}, null, 2));
      })
      .catch((e) => toast.error(errorMessage(e)));
  }, [open, runId, nodeId]);

  const recorded = run?.events.find((e) => e.nodeId === nodeId)?.meta?.input;

  const submit = async () => {
    let config: unknown;
    try {
      config = JSON.parse(text);
    } catch {
      return toast.error('The settings must be valid JSON');
    }
    if (real && !confirming) return setConfirming(true);
    setBusy(true);
    try {
      const body = { fromNodeId: nodeId, real, ...(text.trim() !== original.trim() && { override: { config } }) };
      const res = await api<{ runId: string }>(`/api/runs/${runId}/replay`, { method: 'POST', json: body });
      usePipeline.getState().startRun(res.runId, { dryRun: !real, replayOf: { runId, fromNodeId: nodeId } });
      onOpenChange(false);
      toast.success(real ? 'Replay started for real' : 'Dry-run replay started');
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onOpenChange={onOpenChange} title={`Replay from ${node?.name ?? 'this block'}`} description="Earlier blocks keep their stored results. This block and everything after it run again. Your edits apply to this replay only; the saved pipeline doesn't change." wide>
      {!run ? (
        <p className="text-[13px] text-muted">Loading…</p>
      ) : (
        <div className="space-y-4">
          {recorded !== undefined && (
            <div>
              <Label>What this block received last time</Label>
              <pre className="max-h-40 overflow-auto rounded-md bg-sunken p-2.5 font-mono text-[11.5px] whitespace-pre-wrap break-words">{show(recorded)}</pre>
            </div>
          )}
          <div>
            <Label htmlFor="replay-config" hint="Change the prompt, model or any other setting for this replay.">
              Settings for the replay
            </Label>
            <Textarea id="replay-config" mono rows={10} value={text} onChange={(e) => (setText(e.target.value), setConfirming(false))} />
          </div>
          <label className="flex items-start gap-2 text-[13px]">
            <input type="checkbox" className="mt-0.5" checked={real} onChange={(e) => (setReal(e.target.checked), setConfirming(false))} />
            <span>
              Send for real. <span className="text-muted">Without this, every email, message and write is simulated and shown in a preview.</span>
            </span>
          </label>
          {confirming && (
            <p className="rounded-md border border-st-error/50 p-2.5 text-[13px] text-st-error" role="alert">
              This replay will really send emails, post messages and write data. Click “Confirm real replay” to go ahead.
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button variant={real ? 'danger' : 'primary'} loading={busy} onClick={submit}>
              {real ? (confirming ? 'Confirm real replay' : 'Replay for real') : 'Dry-run replay'}
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}

/** Original and replayed outputs side by side, for every block the replay ran again. */
export function ReplayDiff({ open, onOpenChange, runId, originalId }: { open: boolean; onOpenChange: (o: boolean) => void; runId: string; originalId: string }) {
  const [runs, setRuns] = useState<[RunDetail, RunDetail] | null>(null);
  useEffect(() => {
    if (!open) return;
    Promise.all([api<{ run: RunDetail }>(`/api/runs/${originalId}`), api<{ run: RunDetail }>(`/api/runs/${runId}`)])
      .then(([a, b]) => setRuns([a.run, b.run]))
      .catch((e) => toast.error(errorMessage(e)));
  }, [open, runId, originalId]);

  const rows = runs
    ? runs[1].events
        .filter((e) => !e.meta?.reused)
        .sort((a, b) => (a.startedAt ?? '9').localeCompare(b.startedAt ?? '9'))
        .map((after) => {
          const before = runs[0].events.find((e) => e.nodeId === after.nodeId);
          const node = runs[1].graph.nodes.find((n) => n.id === after.nodeId);
          const was = show(before?.error ?? before?.output);
          const now = show(after.error ?? after.output);
          const configChanged = JSON.stringify(runs[0].graph.nodes.find((n) => n.id === after.nodeId)?.config) !== JSON.stringify(node?.config);
          return { id: after.nodeId, name: node?.name ?? after.nodeId, was, now, same: was === now, configChanged };
        })
    : [];

  return (
    <Modal open={open} onOpenChange={onOpenChange} title="Original vs replay" description="Each block the replay ran again, with its output in the original run and in the replay." wide>
      {!runs ? (
        <p className="text-[13px] text-muted">Loading…</p>
      ) : (
        <div className="max-h-[65vh] space-y-3 overflow-auto" data-testid="replay-diff">
          {rows.map((r) => (
            <div key={r.id} className="rounded-md border border-line">
              <div className="flex items-center gap-2 border-b border-line px-2.5 py-1.5 text-[12px]">
                <span className="flex-1 font-mono font-medium">{r.name}</span>
                {r.configChanged && <span className="rounded bg-sunken px-1.5 text-[11px] text-muted">settings edited</span>}
                <span className={`rounded px-1.5 text-[11px] font-medium ${r.same ? 'bg-sunken text-muted' : 'bg-st-waiting/15 text-st-waiting'}`}>{r.same ? 'same' : 'changed'}</span>
              </div>
              <div className="grid gap-px bg-line sm:grid-cols-2">
                {[
                  ['Original', r.was],
                  ['Replay', r.now],
                ].map(([label, value]) => (
                  <div key={label} className="min-w-0 bg-surface p-2.5">
                    <p className="mb-1 text-[11px] font-medium text-faint">{label}</p>
                    <pre className="max-h-52 overflow-auto font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words">{value}</pre>
                  </div>
                ))}
              </div>
            </div>
          ))}
          {rows.length === 0 && <p className="text-[13px] text-muted">No blocks ran again.</p>}
        </div>
      )}
    </Modal>
  );
}
