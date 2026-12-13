import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const browserBin = [process.env.TSP_TEST_BROWSER_BIN, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/google-chrome', '/usr/bin/chromium']
  .find(path => path && existsSync(path));

async function bounded(promise, milliseconds, message) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(message)), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

// Chromium's inherited DevTools pipes belong to this process. The browser gets
// an explicit end-of-input during teardown, even with an attached renderer.
function connectCdp(input, output, remaining, observe) {
  const pending = new Map(), listeners = new Map(), events = [];
  let sequence = 0;
  const fail = error => { for (const entry of pending.values()) entry.reject(error); pending.clear(); };
  function dispatch(message) {
    if (message.id) {
      const entry = pending.get(message.id); pending.delete(message.id);
      if (message.error) entry?.reject(new Error('CDP ' + message.error.message)); else entry?.resolve(message.result);
    } else {
      observe(message);
      events.push(message); if (events.length > 32) events.shift();
      const key = message.sessionId + ':' + message.method;
      const listener = listeners.get(key);
      if (listener?.accept(message.params)) { listener.resolve(message.params); listeners.delete(key); }
    }
  }
  let partial = '';
  output.setEncoding('utf8').on('data', chunk => {
    const frames = (partial + chunk).split('\0');
    partial = frames.pop();
    for (const frame of frames) dispatch(JSON.parse(frame));
  });
  output.on('end', () => fail(new Error('Browser CDP connection closed')));
  input.on('error', fail);
  output.on('error', fail);
  return {
    command(method, params = {}, sessionId) {
      const id = ++sequence;
      const response = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
      input.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
      return bounded(response, remaining(), 'Browser CDP command timed out: ' + method);
    },
    event(method, sessionId, accept) {
      const previous = events.find(message => message.method === method && message.sessionId === sessionId && accept(message.params));
      if (previous) return Promise.resolve(previous.params);
      return new Promise(resolve => listeners.set(sessionId + ':' + method, { accept, resolve }));
    },
    closeBrowser() {
      if (!input.destroyed) input.end(JSON.stringify({ id: ++sequence, method: 'Browser.close' }) + '\0');
    },
    dispose() { fail(new Error('Browser fixture disposed')); input.destroy(); output.destroy(); },
  };
}

// Keep the temporary browser profile and Windows known folders on the same root.
// The CLI test runner's home can be on a different drive. Chrome does not need
// CLI settings, database credentials or Node preload hooks.
async function browserEnvironment(profile) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:PATH|SystemRoot|WINDIR|ComSpec|TEMP|TMP|TMPDIR|LANG|LC_ALL|TZ|LD_LIBRARY_PATH|XDG_RUNTIME_DIR)$/i.test(key)));
  env.HOME = profile;
  if (process.platform === 'win32') {
    env.USERPROFILE = profile;
    env.APPDATA = join(profile, 'AppData', 'Roaming');
    env.LOCALAPPDATA = join(profile, 'AppData', 'Local');
    await Promise.all([env.APPDATA, env.LOCALAPPDATA].map(folder => mkdir(folder, { recursive: true })));
  }
  return env;
}

// Uses an existing Chromium binary; no browser package, download or model service.
async function isolationFixture({ postResult = true, resultTimeout } = {}) {
    const profile = await mkdtemp(join(tmpdir(), 'team-synergy-drawio-browser-'));
    const deadline = Date.now() + 20000;
    const remaining = (reserve = 0) => Math.max(1, deadline - Date.now() - reserve);
    const workRemaining = () => remaining(3000);
    const diagnostics = { phase: 'fixture-start', parentRequests: 0, childRequests: 0, events: [], stderr: '', stdout: '' };
    const child = createServer((_request, response) => {
      diagnostics.childRequests++;
      response.setHeader('Content-Type', 'text/html');
      response.end(`<script>
        const probe = fn => { try { fn(); return false; } catch { return true; } };
        localStorage.setItem('drawio-own-origin', 'available');
        const result = {
          parentStorageBlocked: probe(() => parent.localStorage.getItem('drawio-parent-storage')),
          parentCookieBlocked: probe(() => parent.document.cookie),
          sandboxRemovalBlocked: probe(() => frameElement.removeAttribute('sandbox')),
          ownStorageAvailable: localStorage.getItem('drawio-own-origin') === 'available',
          parentCookieNotShared: !document.cookie.includes('drawio_parent_cookie=')
        };
        if (${postResult}) parent.postMessage(JSON.stringify(result), ${JSON.stringify('http://127.0.0.1:PARENT')}.replace('PARENT', location.hash.slice(1)));
      </script>`);
    });
    const parent = createServer((_request, response) => {
      diagnostics.parentRequests++;
      const childOrigin = `http://localhost:${child.address().port}`;
      response.setHeader('Content-Type', 'text/html');
      response.setHeader('Set-Cookie', 'drawio_parent_cookie=fixture; Path=/; SameSite=Lax');
      response.end(`<pre id="result">pending</pre><script>
        localStorage.setItem('drawio-parent-storage', 'fixture');
        const frame = document.createElement('iframe');
        frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-downloads');
        frame.referrerPolicy = 'no-referrer';
        window.addEventListener('message', event => {
          if (event.origin !== ${JSON.stringify(childOrigin)} || event.source !== frame.contentWindow) return;
          const result = JSON.parse(event.data);
          result.sandboxStillPresent = frame.getAttribute('sandbox') === 'allow-scripts allow-same-origin allow-downloads';
          document.getElementById('result').textContent = JSON.stringify(result);
        });
        frame.src = ${JSON.stringify(childOrigin)} + '/#' + location.port;
        document.body.append(frame);
      </script>`);
    });
    let chrome, cdp, targetId, exited, failure, cleanupError, result;
    try {
      for (const [server, host] of [[child, 'localhost'], [parent, '127.0.0.1']]) {
        await bounded(new Promise((resolve, reject) => {
          server.once('error', reject); server.listen(0, host, resolve);
        }), workRemaining(), 'Browser fixture HTTP server did not start');
      }
      diagnostics.phase = 'browser-start';
      chrome = spawn(browserBin, ['--headless=new', '--disable-gpu', '--disable-extensions', '--disable-background-networking',
        '--no-first-run', '--no-default-browser-check', `--user-data-dir=${join(profile, 'browser')}`, '--remote-debugging-pipe', 'about:blank'],
      { env: await browserEnvironment(profile), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'] });
      exited = new Promise(resolve => {
        chrome.once('exit', (code, signal) => resolve({ code, signal }));
        chrome.once('error', error => resolve({ spawnError: error.code }));
      });
      chrome.stdout.on('data', chunk => { diagnostics.stdout = (diagnostics.stdout + chunk).slice(-4096); });
      chrome.stderr.on('data', chunk => { diagnostics.stderr = (diagnostics.stderr + chunk).slice(-4096); });
      diagnostics.phase = 'cdp-connect';
      cdp = connectCdp(chrome.stdio[3], chrome.stdio[4], workRemaining, message => {
        if (['Page.frameNavigated', 'Runtime.exceptionThrown', 'Inspector.targetCrashed'].includes(message.method)) {
          diagnostics.events.push({ method: message.method, detail: message.params?.exceptionDetails?.text ?? message.params?.frame?.url });
          diagnostics.events = diagnostics.events.slice(-8);
        }
      });
      diagnostics.browser = (await cdp.command('Browser.getVersion')).product;
      ({ targetId } = await cdp.command('Target.createTarget', { url: 'about:blank' }));
      const { sessionId } = await cdp.command('Target.attachToTarget', { targetId, flatten: true });
      await cdp.command('Page.enable', {}, sessionId);
      await cdp.command('Page.setLifecycleEventsEnabled', { enabled: true }, sessionId);
      await cdp.command('Runtime.enable', {}, sessionId);
      diagnostics.phase = 'page-load';
      const navigation = await cdp.command('Page.navigate', { url: `http://127.0.0.1:${parent.address().port}/` }, sessionId);
      assert.ok(!navigation.errorText, navigation.errorText);
      // Match this navigation's loader, not an initial about:blank load event.
      const loaded = cdp.event('Page.lifecycleEvent', sessionId, event => event.name === 'load' && event.loaderId === navigation.loaderId);
      await bounded(loaded, workRemaining(), 'Browser fixture page did not load');
      diagnostics.phase = 'isolation-result';
      // Wait for the real parent postMessage handler to update its result.
      // No virtual clock, fixed delay, iframe privilege change or synthetic result.
      const evaluated = await bounded(cdp.command('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `
        new Promise(resolve => {
          let observer;
          const read = () => {
            const text = document.getElementById('result')?.textContent;
            if (text && text !== 'pending') { observer?.disconnect(); resolve(text); }
          };
          observer = new MutationObserver(read);
          observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true });
          read();
        })` }, sessionId), Math.min(workRemaining(), resultTimeout ?? Infinity), 'Browser isolation result did not arrive');
      assert.ok(!evaluated.exceptionDetails, JSON.stringify(evaluated.exceptionDetails));
      assert.equal(typeof evaluated.result?.value, 'string', 'browser must render the isolation result');
      result = JSON.parse(evaluated.result.value);
    } catch (error) {
      failure = new Error(error.message, { cause: error });
      failure.phase = diagnostics.phase;
    } finally {
      const serversClosed = Promise.all([parent, child].map(server => new Promise(resolve => {
        server.close(resolve); server.closeAllConnections();
      })));
      try {
        if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
          // Closing this page cancels the pending Runtime.evaluate when no
          // postMessage arrived. Do not join Chromium with a live page session.
          if (targetId) await bounded(cdp.command('Target.closeTarget', { targetId }), Math.min(1000, remaining(2000)),
            'Browser page did not close').catch(error => { diagnostics.pageClose = error.message; });
          cdp?.closeBrowser();
          try { await bounded(exited, remaining(2000), 'Browser did not close'); }
          catch { chrome.kill('SIGKILL'); await bounded(exited, remaining(), 'Browser did not exit after termination'); }
        }
        diagnostics.processExited = !chrome?.pid || chrome.exitCode !== null || chrome.signalCode !== null;
        if (chrome) diagnostics.exit = await exited;
      } catch (error) {
        cleanupError = error;
        diagnostics.cleanupError = error.message;
      } finally {
        cdp?.dispose(); chrome?.stdout.destroy(); chrome?.stderr.destroy();
        await serversClosed;
      }
      assert.equal(dirname(resolve(profile)), resolve(tmpdir()));
      assert.ok(profile.includes('team-synergy-drawio-browser-'));
      await rm(profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
      if (failure) {
        failure.message += '; fixture=' + JSON.stringify(diagnostics);
        failure.cleanupComplete = diagnostics.processExited === true && diagnostics.exit?.code === 0 && !cleanupError;
      }
    }
    if (failure) throw failure;
    if (cleanupError) throw new Error(`Browser cleanup failed: ${cleanupError.message}; fixture=${JSON.stringify(diagnostics)}`);
    return { result, diagnostics };
}

test('external-origin sandbox retains its own origin but cannot read parent storage/cookies or remove its sandbox',
  { skip: !browserBin, timeout: 25000 }, async t => {
    const { result, diagnostics } = await isolationFixture();
    assert.equal(diagnostics.exit.code, 0, JSON.stringify(diagnostics));
    assert.deepEqual(result, { parentStorageBlocked: true, parentCookieBlocked: true, sandboxRemovalBlocked: true,
      ownStorageAvailable: true, parentCookieNotShared: true, sandboxStillPresent: true });
    t.diagnostic(JSON.stringify({ browser: diagnostics.browser, processExited: diagnostics.processExited,
      parentRequests: diagnostics.parentRequests, childRequests: diagnostics.childRequests }));
  });

test('a missing iframe result reports its phase and closes the real browser within the fixture deadline',
  { skip: !browserBin, timeout: 25000 }, async () => {
    await assert.rejects(isolationFixture({ postResult: false, resultTimeout: 150 }), error => {
      assert.equal(error.phase, 'isolation-result');
      assert.equal(error.cleanupComplete, true, error.message);
      assert.match(error.message, /isolation result did not arrive/);
      assert.match(error.message, /"parentRequests":[1-9]/);
      assert.match(error.message, /"childRequests":[1-9]/);
      assert.match(error.message, /"stderr":/);
      return true;
    });
  });
