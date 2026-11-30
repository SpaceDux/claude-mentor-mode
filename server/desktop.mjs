import fs from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';

const CHROMIUM_APPS = ['Google Chrome', 'Brave Browser', 'Microsoft Edge', 'Chromium'];
const PANEL_WIDTH = Number(process.env.MENTOR_PANEL_WIDTH) || 440;

function detached(cmd, args) {
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
}

function openInDefaultBrowser(url) {
  if (process.platform === 'darwin') return detached('open', [url]);
  if (process.platform === 'win32') return detached('cmd', ['/c', 'start', '', url]);
  detached('xdg-open', [url]);
}

// AppleScript bounds are measured from the top of the primary screen; AppKit frames from its bottom.
function rightEdgeBounds() {
  const js = `ObjC.import("AppKit");
    const f = $.NSScreen.mainScreen.visibleFrame;
    const H = $.NSScreen.screens.objectAtIndex(0).frame.size.height;
    JSON.stringify({ x: f.origin.x, y: f.origin.y, w: f.size.width, h: f.size.height, H });`;
  const r = spawnSync('osascript', ['-l', 'JavaScript', '-e', js], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  const { x, y, w, h, H } = JSON.parse(r.stdout);
  const width = Math.min(PANEL_WIDTH, w);
  return [Math.round(x + w - width), Math.round(H - (y + h)), Math.round(x + w), Math.round(H - y)];
}

// Chromium's --app gives a window with no tabs or address bar, which suits a panel beside the editor.
export function openPanel(url) {
  const app = process.platform === 'darwin' && CHROMIUM_APPS.find((a) => fs.existsSync(`/Applications/${a}.app`));
  if (!app) return openInDefaultBrowser(url);
  const bounds = rightEdgeBounds();
  const opener = spawn('open', ['-na', app, '--args', `--app=${url}`], { stdio: 'ignore' });
  opener.on('error', () => {});
  if (!bounds) return;
  const prefix = url.slice(0, url.indexOf('/?'));
  // `open -n` starts a short-lived browser process that hands the window to the running one; talking to
  // the app before that process quits fails with "Connection is invalid", hence the wait. The browser
  // also applies its own placement once the window shows, so the bounds are set a few times.
  const script = `
    delay 1
    tell application "${app}"
      repeat 40 times
        repeat with w in windows
          try
            if URL of active tab of w starts with "${prefix}" then
              repeat 5 times
                set bounds of w to {${bounds.join(', ')}}
                delay 0.4
              end repeat
              return
            end if
          end try
        end repeat
        delay 0.25
      end repeat
    end tell`;
  opener.on('exit', () => detached('osascript', ['-e', script]));
}

function onPath(cmd) {
  return spawnSync('/bin/sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }).status === 0;
}

let editor;
function detectEditor() {
  if (editor !== undefined) return editor;
  const zedCli = '/Applications/Zed.app/Contents/MacOS/cli';
  if (process.env.MENTOR_EDITOR) editor = { cmd: process.env.MENTOR_EDITOR, style: 'shell' };
  else if (fs.existsSync(zedCli)) editor = { cmd: zedCli, style: 'colon' };
  else if (onPath('zed')) editor = { cmd: 'zed', style: 'colon' };
  else if (onPath('cursor')) editor = { cmd: 'cursor', style: 'goto' };
  else if (onPath('code')) editor = { cmd: 'code', style: 'goto' };
  else editor = null;
  return editor;
}

export function openInEditor(absPath, line) {
  const target = line ? `${absPath}:${line}` : absPath;
  const ed = detectEditor();
  if (!ed) return detached(process.platform === 'darwin' ? 'open' : 'xdg-open', [absPath]);
  if (ed.style === 'shell') return detached('/bin/sh', ['-c', `${ed.cmd} "$1"`, 'sh', target]);
  if (ed.style === 'goto') return detached(ed.cmd, ['-g', target]);
  detached(ed.cmd, [target]);
}
