import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const HOME_DIR = path.join(os.homedir(), '.claude', 'mentor');
const REGISTRY = path.join(HOME_DIR, 'active.json');

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

export function liveSessions() {
  try {
    const reg = JSON.parse(fs.readFileSync(REGISTRY, 'utf8'));
    return (reg.sessions ?? []).filter((s) => alive(s.pid));
  } catch {
    return [];
  }
}

function write(sessions) {
  fs.mkdirSync(HOME_DIR, { recursive: true });
  fs.writeFileSync(REGISTRY, JSON.stringify({ sessions }, null, 2), { mode: 0o600 });
}

export function register(entry) {
  write([...liveSessions().filter((s) => s.pid !== entry.pid), entry]);
}

export function unregister(pid) {
  write(liveSessions().filter((s) => s.pid !== pid));
}

// The most specific root wins so a worktree nested under the main checkout resolves to itself.
export function sessionForPath(absPath) {
  return liveSessions()
    .filter((s) => absPath === s.root || absPath.startsWith(s.root + path.sep))
    .sort((a, b) => b.root.length - a.root.length)[0];
}

export async function call(session, method, route, body) {
  const res = await fetch(`http://127.0.0.1:${session.port}${route}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-mentor-token': session.token },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(2000),
  });
  return res.json();
}
