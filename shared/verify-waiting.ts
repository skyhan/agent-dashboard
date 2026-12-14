import { open } from 'node:fs/promises';

/** Bounded snapshot; concurrent appends are checked on the next enrichment tick. */
async function readTail(file: string, limit: number): Promise<string> {
  const fh = await open(file, 'r');
  try {
    const st = await fh.stat();
    const size = Math.min(st.size, limit);
    const buf = Buffer.alloc(size);
    const { bytesRead } = await fh.read(buf, 0, size, Math.max(0, st.size - size));
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    await fh.close();
  }
}

/**
 * Claude tool results use tool_use_id (tool calls themselves use id).
 * Keep the bounded string match: a large tool_result may start outside the window.
 */
export async function hasToolResult(file: string, toolUseId: string): Promise<boolean> {
  try {
    const text = await readTail(file, 64 * 1024);
    return new RegExp(`"tool_use_id"\\s*:\\s*"${escapeRe(toolUseId)}"`).test(text);
  } catch {
    return false;
  }
}

interface CodexRecord {
  type?: string;
  timestamp?: string;
  payload?: { type?: string; call_id?: string };
}

/**
 * Codex has a different transcript contract: response_item + *_call_output/call_id.
 * A tool result means the agent can CONTINUE (BUSY), not that the turn ended.
 * task_complete/turn_aborted after this watch mean IDLE; a later task_started
 * supersedes the old wait. Do not infer resolution from mtime, tokens, reasoning,
 * or another tool's output: parallel work can continue during a genuine prompt.
 *
 * No terminal celebration is emitted by this fallback. Missing/truncated evidence
 * leaves WAITING untouched until a hook or a subsequent complete record arrives.
 */
export async function codexWaitingState(
  file: string,
  toolUseId: string | undefined,
  sinceMs: number,
): Promise<'BUSY' | 'IDLE' | undefined> {
  try {
    const text = await readTail(file, 2 * 1024 * 1024);
    let state: 'BUSY' | 'IDLE' | undefined;
    for (const line of text.split('\n')) {
      let row: CodexRecord | null;
      try { row = JSON.parse(line) as CodexRecord | null; } catch { continue; }
      if (!row || typeof row !== 'object') continue;
      const p = row.payload;
      const ts = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN;
      // An exact call id also works with legacy records without a timestamp.
      if (toolUseId && row.type === 'response_item' && p?.call_id === toolUseId
        && (p.type === 'function_call_output' || p.type === 'custom_tool_call_output')
        && (!Number.isFinite(ts) || ts >= sinceMs)) {
        state = 'BUSY';
      }
      if (row.type !== 'event_msg' || !Number.isFinite(ts) || ts < sinceMs) continue;
      if (p?.type === 'task_complete' || p?.type === 'turn_aborted') state = 'IDLE';
      else if (p?.type === 'task_started') state = 'BUSY';
    }
    return state;
  } catch {
    return undefined;
  }
}

/** Escape regex metacharacters in tool ids. */
export function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
