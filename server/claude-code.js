// Asks Claude through Claude Code, signed in once on this Mac ("claude auth login"), so meal photos are read with
// the person's Claude plan and no API key. Headless: no tools, no MCP servers, nothing saved. The same approach
// as Shutter Cloud's server/lib/claude.js.
'use strict';
const { spawn, execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/** MEAL_CLAUDE_BIN, else the newest Claude Code the Claude app keeps, else an installed one. */
function claudeProgram() {
  if (process.env.MEAL_CLAUDE_BIN) return process.env.MEAL_CLAUDE_BIN;
  const base = path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'claude-code');
  const found = [];
  try {
    for (const version of fs.readdirSync(base)) {
      for (const build of fs.readdirSync(path.join(base, version))) {
        const bin = path.join(base, version, build, 'claude.app', 'Contents', 'MacOS', 'claude');
        if (fs.existsSync(bin)) found.push({ bin, version });
      }
    }
  } catch {}
  found.sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }));
  if (found[0]) return found[0].bin;
  for (const bin of [path.join(os.homedir(), '.local', 'bin', 'claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude']) {
    if (fs.existsSync(bin)) return bin;
  }
  return null;
}

let statusCache = { at: 0, signedIn: false };
/** Whether Claude Code is signed in (checked at most once a minute: it runs a program). */
function signedIn() {
  if (Date.now() - statusCache.at < 60_000) return Promise.resolve(statusCache.signedIn);
  const program = claudeProgram();
  if (!program) return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile(program, ['auth', 'status'], { timeout: 20_000 }, (err, stdout) => {
      let ok = false;
      try { ok = !!JSON.parse(stdout).loggedIn; } catch {}
      statusCache = { at: Date.now(), signedIn: ok };
      resolve(ok);
    });
  });
}
function forget() { statusCache = { at: 0, signedIn: false }; }

/**
 * One question with pictures. images: [{ data: Buffer, mediaType }]. Returns the structured answer (matching
 * schema). Rejects with err.signedOut when Claude Code isn't signed in.
 */
function ask({ text, images = [], schema, model = 'opus', timeoutMs = 4 * 60_000 }) {
  const program = claudeProgram();
  if (!program) return Promise.reject(Object.assign(new Error('Claude Code isn\'t on this Mac'), { signedOut: true }));
  const cwd = path.join(os.tmpdir(), 'workout-claude');
  fs.mkdirSync(cwd, { recursive: true });
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--json-schema', JSON.stringify(schema), '--tools', '', '--strict-mcp-config', '--no-session-persistence',
    '--disable-slash-commands', '--model', model];
  const content = images.map((im) => ({ type: 'image', source: { type: 'base64', media_type: im.mediaType, data: im.data.toString('base64') } }));
  content.push({ type: 'text', text });
  const message = JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n';
  return new Promise((resolve, reject) => {
    const proc = spawn(program, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => proc.kill('SIGKILL'), timeoutMs);
    proc.stdout.on('data', (d) => { stdout += d; });
    proc.stderr.on('data', (d) => { stderr += d; });
    proc.stdin.on('error', () => {});
    proc.stdin.end(message);
    proc.on('error', (e) => { clearTimeout(timer); reject(e); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      const result = stdout.split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((m) => m && m.type === 'result').pop();
      if (!result) return reject(new Error(`Claude Code didn't answer (${(stderr || stdout).trim().split('\n').pop()?.slice(0, 200) || code})`));
      const why = String(result.result || result.subtype || '');
      if (result.is_error || /not logged in|please run \/login/i.test(why)) {
        const out = /not logged in|\/login|log in|sign in/i.test(why);
        if (out) forget();
        return reject(Object.assign(new Error(`Claude: ${why.slice(0, 200) || 'an error'}`), { signedOut: out }));
      }
      let answer = result.structured_output;
      if (!answer) { try { answer = JSON.parse(why.slice(why.indexOf('{'), why.lastIndexOf('}') + 1)); } catch {} }
      if (!answer) return reject(new Error('Claude\'s answer couldn\'t be read'));
      resolve(answer);
    });
  });
}

module.exports = { claudeProgram, signedIn, ask, forget };
