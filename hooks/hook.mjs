#!/usr/bin/env node
// Every failure here exits 0 silently: mentor mode must never get in the way of a normal session.
import path from 'node:path';
import { call, liveSessions, sessionForPath } from '../server/registry.mjs';

const mode = process.argv[2];

async function readStdin() {
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  return JSON.parse(data || '{}');
}

async function main() {
  const input = await readStdin();
  const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();

  if (mode === 'prompt') {
    const session = sessionForPath(path.resolve(cwd)) ?? liveSessions().find((s) => s.root.startsWith(path.resolve(cwd) + path.sep));
    if (!session) return;
    const pending = await call(session, 'GET', '/api/pending');
    if (!pending.count) return;
    process.stdout.write(
      `Mentor mode is active (${pending.goal}). Unread learner activity:\n${pending.lines.map((l) => `- ${l}`).join('\n')}\nCall mentor_activity before replying.\n`,
    );
    return;
  }

  const file = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
  if (!file) return;
  const abs = path.resolve(cwd, file);
  const session = sessionForPath(abs);
  if (!session) return;

  if (mode === 'pre') {
    const guard = await call(session, 'GET', `/api/guard?file=${encodeURIComponent(abs)}`);
    if (guard.deny) {
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: guard.reason },
        }),
      );
      return;
    }
  }
  await call(session, 'POST', '/api/agent-edit', { file: abs });
}

main()
  .catch(() => {})
  .finally(() => process.exit(0));
