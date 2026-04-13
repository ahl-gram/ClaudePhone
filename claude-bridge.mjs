import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const CLAUDE_PATH = '/opt/homebrew/bin/claude';
const TIMEOUT_MS = 5 * 60 * 1000;
// Tools to block in safe mode — everything that can modify the filesystem
const UNSAFE_TOOLS = ['Edit', 'Write', 'Bash', 'NotebookEdit'];

export function queryClaudeCode(message, options = {}) {
  const { cwd, sessionId, safeMode } = options;

  const args = [
    '-p', message,
    '--output-format', 'stream-json',
    '--verbose',
  ];

  if (safeMode) {
    // Use --disallowed-tools (denylist) instead of --allowed-tools (allowlist)
    // because --allowed-tools has a known bug with bypassPermissions mode
    // and doesn't propagate to subagents reliably
    args.push('--disallowed-tools', ...UNSAFE_TOOLS);
  } else {
    args.push('--dangerously-skip-permissions');
  }

  if (sessionId) args.push('--resume', sessionId);

  const proc = spawn(CLAUDE_PATH, args, {
    cwd: cwd || process.cwd(),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  proc.stdin.end();

  // Handle spawn errors (e.g. binary not found) without crashing the process
  proc.on('error', () => {});

  const timer = setTimeout(() => proc.kill('SIGTERM'), TIMEOUT_MS);
  proc.on('close', () => clearTimeout(timer));

  return { proc, events: parseEvents(proc) };
}

async function* parseEvents(proc) {
  // Capture exit code as it happens, so we don't miss it after readline ends
  let exitCode = null;
  proc.on('close', (code) => { exitCode = code; });

  const rl = createInterface({ input: proc.stdout });

  for await (const line of rl) {
    if (!line.trim()) continue;
    try {
      const data = JSON.parse(line);

      if (data.type === 'system' && data.subtype === 'init') {
        yield { type: 'init', sessionId: data.session_id };
      } else if (data.type === 'assistant') {
        // Skip subagent messages — only show main agent output
        if (data.parent_tool_use_id) continue;

        const content = data.message?.content || [];
        const text = content
          .filter((b) => b.type === 'text')
          .map((b) => b.text)
          .join('');
        const tools = content
          .filter((b) => b.type === 'tool_use')
          .map((b) => b.name);

        if (text) yield { type: 'text', text };
        for (const name of tools) yield { type: 'tool_use', name };
      } else if (data.type === 'result') {
        yield {
          type: data.subtype === 'success' ? 'result' : 'error',
          text: data.result || data.error || 'No response',
          sessionId: data.session_id,
          cost: data.total_cost_usd || 0,
          duration: data.duration_ms || 0,
        };
      }
    } catch {
      // non-JSON line, skip
    }
  }

  if (exitCode && exitCode !== 0) {
    yield { type: 'error', text: `Process exited with code ${exitCode}` };
  }
}
