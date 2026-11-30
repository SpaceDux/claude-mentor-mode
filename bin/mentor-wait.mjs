#!/usr/bin/env node
// Run in the background by the agent. Exits, and so wakes the agent, when the learner needs a reply.
import path from 'node:path';
import { sessionForPath } from '../server/registry.mjs';

const i = process.argv.indexOf('--root');
const root = path.resolve(i > -1 ? process.argv[i + 1] : process.cwd());

for (;;) {
  const session = sessionForPath(root);
  if (!session) {
    console.log('Mentor mode is not running for this repo; nothing to wait for.');
    process.exit(0);
  }
  let res;
  try {
    const r = await fetch(`http://127.0.0.1:${session.port}/api/wait?timeout=600`, {
      headers: { 'x-mentor-token': session.token },
    });
    res = await r.json();
  } catch {
    console.log('Lost the mentor server; mentor mode has probably ended.');
    process.exit(0);
  }
  if (res.timeout) continue;
  console.log(res.summary);
  process.exit(0);
}
