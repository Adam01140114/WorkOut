'use strict';

const { execFile, fork } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');

const run = promisify(execFile);
const root = path.join(__dirname, '..');
const mainRef = 'refs/remotes/origin/main';
const pollMs = 60_000;

if (process.argv[2] === '--serve' && process.send) {
  serve(process.argv[3]).catch(error => {
    console.error(error);
    process.exit(1);
  });
} else {
  supervise().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

async function serve(dir) {
  const { start } = require(path.join(dir, 'server', 'server.js'));
  const server = await start();
  const stop = () => server.close(() => process.exit(0));
  process.once('message', stop);
  process.once('disconnect', stop);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  process.send({ ready: true });
}

async function git(...args) {
  const { stdout } = await run('git', args, {
    cwd: root,
    timeout: 30_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
  });
  return stdout.trim();
}

async function stage(commit, workspace) {
  const dir = await fs.mkdtemp(path.join(workspace, 'version-'));
  const archive = dir + '.tar';
  try {
    await git('archive', '--format=tar', '-o', archive, commit);
    await run('tar', ['-xf', archive, '-C', dir], { timeout: 30_000 });
    if (process.platform === 'win32') {
      // npm is a .cmd launcher on Windows. All arguments here are fixed.
      await run('cmd.exe', ['/d', '/c', 'npm ci --ignore-scripts --no-audit --no-fund'], {
        cwd: path.join(dir, 'server'), timeout: 120_000,
      });
    } else {
      await run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], {
        cwd: path.join(dir, 'server'), timeout: 120_000,
      });
    }
    return { commit, dir };
  } catch (error) {
    await fs.rm(dir, { recursive: true, force: true });
    throw error;
  } finally {
    await fs.rm(archive, { force: true });
  }
}

async function startVersion(version, env) {
  const child = fork(__filename, ['--serve', version.dir], { env, windowsHide: true });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => fail(new Error('Server startup timed out.')), 15_000);
      function cleanup() {
        clearTimeout(timer);
        child.off('message', ready);
        child.off('exit', exited);
      }
      function fail(error) { cleanup(); reject(error); }
      function exited(code) { fail(new Error(`Server exited before startup (code ${code}).`)); }
      function ready(message) {
        if (message.ready) { cleanup(); resolve(); }
      }
      child.once('error', fail);
      child.once('exit', exited);
      child.on('message', ready);
    });
    return child;
  } catch (error) {
    await stopVersion(child);
    throw error;
  }
}

async function stopVersion(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  await new Promise(resolve => {
    const timeout = setTimeout(() => child.kill(), 10_000);
    child.once('exit', () => { clearTimeout(timeout); resolve(); });
    if (child.connected) child.send('stop', error => { if (error) child.kill(); });
    else child.kill();
  });
}

async function supervise() {
  const env = {
    ...process.env,
    DATA_DIR: path.resolve(process.env.DATA_DIR || path.join(process.env.LOCALAPPDATA || os.homedir(), 'WorkOut', 'data')),
  };
  delete env.APP_DIR; // The server must serve the frontend from the same commit as its backend.
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'workout-local-'));
  const stopping = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stopping.abort());
  let current, child;
  async function fetchMain() {
    await git('fetch', '--no-tags', 'origin', `refs/heads/main:${mainRef}`);
    return git('rev-parse', '--verify', mainRef);
  }
  try {
    let commit;
    try { commit = await fetchMain(); }
    catch (error) {
      console.warn('Could not check origin/main. Starting from the last fetched main.', error.message);
      commit = await git('rev-parse', '--verify', mainRef);
    }
    current = await stage(commit, workspace);
    child = await startVersion(current, env);
    console.log(`WorkOut is running at commit ${current.commit.slice(0, 12)}. Checking origin/main every minute.`);

    while (!stopping.signal.aborted) {
      await delay(pollMs, undefined, { signal: stopping.signal }).catch(error => {
        if (error.name !== 'AbortError') throw error;
      });
      if (stopping.signal.aborted) break;
      if (child.exitCode !== null || child.signalCode !== null) throw new Error('The local server stopped unexpectedly.');
      try {
        const latest = await fetchMain();
        if (latest === current.commit) continue;
        await git('merge-base', '--is-ancestor', current.commit, latest);
        const next = await stage(latest, workspace);
        if (stopping.signal.aborted) break;
        await stopVersion(child);
        try {
          child = await startVersion(next, env);
        } catch (error) {
          console.warn('Update could not start. Restarting the previous version.');
          child = await startVersion(current, env);
          await fs.rm(next.dir, { recursive: true, force: true });
          throw error;
        }
        const previous = current;
        current = next;
        console.log(`Updated WorkOut to ${current.commit.slice(0, 12)}. Reload the browser to use it.`);
        await fs.rm(previous.dir, { recursive: true, force: true });
      } catch (error) {
        if (child.exitCode !== null || child.signalCode !== null) throw error;
        console.warn('Update deferred:', error.message);
      }
    }
  } finally {
    await stopVersion(child);
    await fs.rm(workspace, { recursive: true, force: true });
  }
}
