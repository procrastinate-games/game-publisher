import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { prepareCloudSave } from '../scripts/cloud-save.mjs';
import { serveBuild } from '../scripts/serve.mjs';

const SNIPPET_PATH = fileURLToPath(new URL('../cloud-save/snippet.js', import.meta.url));
const ESBUILD_BIN = fileURLToPath(new URL('../node_modules/.bin/esbuild', import.meta.url));
const WORKFLOW_PATH = fileURLToPath(new URL('../.github/workflows/publish.yml', import.meta.url));

const sampleManifest = {
  schemaVersion: 1,
  slug: 'sample',
  status: 'published',
  title: 'Sample Game',
  shortDescription: 'Play',
  description: 'An original browser game.',
  primaryCategory: 'Casual',
  categories: ['Casual'],
  dimension: '2D',
  controls: ['Tap'],
  languages: 'English',
  saveNote: 'Local',
  coverAlt: 'Game cover',
  accent: 'lime',
};

function sha256(str) {
  return createHash('sha256').update(str, 'utf8').digest('hex');
}

async function startHtmlServer(handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    url: `http://127.0.0.1:${port}/`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

test('snippet is ES5-compatible, under 3.5 KB minified, and hardcoded to production origins', async () => {
  const source = await readFile(SNIPPET_PATH, 'utf8');
  assert.doesNotMatch(source, /<\/script/i);
  assert.match(source, /https:\/\/procrastinate\.games/);
  assert.match(source, /https:\/\/staging\.procrastinate\.games/);
  assert.doesNotMatch(source, /\b(const|let|class|async|await)\b|=>|`/);
  const minified = execFileSync(ESBUILD_BIN, [SNIPPET_PATH, '--minify'], { encoding: 'utf8' });
  assert.ok(Buffer.byteLength(minified, 'utf8') < 3584, `Expected < 3584 bytes, got ${Buffer.byteLength(minified, 'utf8')}`);
});

test('prepareCloudSave injects as first child of head, is idempotent, skips opt-out, and requires head', async () => {
  const root = await mkdtemp(join(tmpdir(), 'game-cloud-save-'));
  try {
    await writeFile(join(root, 'game.json'), JSON.stringify(sampleManifest));
    await writeFile(
      join(root, 'index.html'),
      '<!doctype html><html><head><script>window.__theme=1;</script><title>Game</title></head><body><canvas></canvas></body></html>',
    );

    await prepareCloudSave(root);
    const firstPass = await readFile(join(root, 'index.html'), 'utf8');
    assert.match(firstPass, /<head><script data-pg-save="1">[\s\S]*<\/script>\n<script>window\.__theme=1;<\/script>/);
    assert.equal((firstPass.match(/data-pg-save/g) || []).length, 1);
    assert.match(firstPass, /https:\/\/procrastinate\.games/);
    assert.match(firstPass, /https:\/\/staging\.procrastinate\.games/);

    await prepareCloudSave(root);
    assert.equal(await readFile(join(root, 'index.html'), 'utf8'), firstPass);

    await writeFile(join(root, 'game.json'), JSON.stringify({ ...sampleManifest, cloudSaves: false, cloudSaveKeys: ['ignored-key'] }));
    await writeFile(join(root, 'index.html'), '<html><head><title>OptOut</title></head><body></body></html>');
    const origLog = console.log;
    const logs = [];
    console.log = (...args) => logs.push(args.join(' '));
    try {
      await prepareCloudSave(root);
    } finally {
      console.log = origLog;
    }
    assert.match(logs.join('\n'), /skipped/i);
    assert.doesNotMatch(await readFile(join(root, 'index.html'), 'utf8'), /data-pg-save/);

    await writeFile(join(root, 'game.json'), JSON.stringify(sampleManifest));
    await writeFile(
      join(root, 'index.html'),
      '<!DOCTYPE html><html><HEAD lang="en">\n  <meta charset="UTF-8" />\n  <script>window.__theme=1;</script></HEAD><body></body></html>',
    );
    await prepareCloudSave(root);
    assert.match(
      await readFile(join(root, 'index.html'), 'utf8'),
      /<HEAD lang="en">\s*<meta charset="UTF-8" \/><script data-pg-save="1">[\s\S]*<\/script>\n\s*<script>window\.__theme=1;/,
    );

    await writeFile(join(root, 'index.html'), '<html><body>No head</body></html>');
    await assert.rejects(() => prepareCloudSave(root), /head/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('prepareCloudSave bakes default slug filter (literal, regex-safe) and explicit cloudSaveKeys', async () => {
  const root = await mkdtemp(join(tmpdir(), 'game-cloud-keys-'));
  try {
    // Default rule bakes slug literal (including regex metacharacters)
    await writeFile(join(root, 'game.json'), JSON.stringify({ ...sampleManifest, slug: 'my.game-1+v2' }));
    await writeFile(join(root, 'index.html'), '<!doctype html><html><head><title>Game</title></head><body></body></html>');
    await prepareCloudSave(root);
    const defaultHtml = await readFile(join(root, 'index.html'), 'utf8');
    assert.match(defaultHtml, /K="my\.game-1\+v2"/);
    assert.doesNotMatch(defaultHtml, /K=null/);

    // Explicit cloudSaveKeys bakes array and escapes < to avoid </script injection break
    const keys = ['missileCommand', 'littlejs.global', 'tiny-town-merge:*', '</script>'];
    await writeFile(join(root, 'game.json'), JSON.stringify({ ...sampleManifest, cloudSaveKeys: keys }));
    await writeFile(join(root, 'index.html'), '<!doctype html><html><head><title>Game</title></head><body></body></html>');
    await prepareCloudSave(root);
    const explicitHtml = await readFile(join(root, 'index.html'), 'utf8');
    assert.ok(explicitHtml.includes('K=["missileCommand","littlejs.global","tiny-town-merge:*","\\u003c/script>"]'));
    assert.equal((explicitHtml.match(/<\/script>/gi) || []).length, 1);

    // Rejects invalid cloudSaveKeys and missing slug when cloudSaveKeys is absent
    await writeFile(join(root, 'game.json'), JSON.stringify({ ...sampleManifest, cloudSaveKeys: ['bad*key'] }));
    await writeFile(join(root, 'index.html'), '<!doctype html><html><head><title>Game</title></head><body></body></html>');
    await assert.rejects(() => prepareCloudSave(root), /cloudSaveKeys/);

    await writeFile(join(root, 'game.json'), JSON.stringify({ status: 'published' }));
    await assert.rejects(() => prepareCloudSave(root), /slug/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('publish workflow runs cloud-save right after seo with the same publish condition', async () => {
  const workflow = await readFile(WORKFLOW_PATH, 'utf8');
  const seoIdx = workflow.indexOf('node "$PLATFORM/scripts/seo.mjs"');
  const cloudIdx = workflow.indexOf('node "$PLATFORM/scripts/cloud-save.mjs"');
  const installIdx = workflow.indexOf('- name: Install publishing tools');
  assert.ok(seoIdx > 0 && cloudIdx > seoIdx && cloudIdx < installIdx);
  assert.match(workflow, /name: Inject cloud save snippet\n\s+if: steps\.manifest\.outputs\.publish == 'true'\n\s+run: node "\$PLATFORM\/scripts\/cloud-save\.mjs"/);
});

let browser;
before(async () => {
  browser = await chromium.launch({ headless: true });
});
after(async () => {
  await browser?.close();
});

async function setupFixture({ allowedOrigins, manifest = sampleManifest } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'game-cloud-browser-'));
  await writeFile(join(root, 'game.json'), JSON.stringify(manifest));
  await writeFile(
    join(root, 'index.html'),
    '<!doctype html><html><head><script>window.__themeFirstCheck = !!window.__pgSave;</script><title>Test</title></head><body><main>Game</main></body></html>',
  );
  await prepareCloudSave(root, allowedOrigins ? { allowedOrigins } : undefined);
  const gameServer = await serveBuild(root);
  return {
    root,
    gameUrl: gameServer.url,
    gameOrigin: new URL(gameServer.url).origin,
    close: async () => {
      await gameServer.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test('browser: top-level window stays passive and exposes read-only __pgSave marker', async () => {
  const fixture = await setupFixture();
  const page = await browser.newPage();
  try {
    await page.goto(fixture.gameUrl, { waitUntil: 'load' });
    const info = await page.evaluate(() => {
      const before = window.__pgSave;
      let threwReassign = false;
      try {
        (function () {
          'use strict';
          window.__pgSave = { v: 99 };
        })();
      } catch {
        threwReassign = true;
      }
      localStorage.setItem('a', '1');
      const result = {
        v: before?.v,
        afterV: window.__pgSave?.v,
        threwReassign,
        themeSawMarker: window.__themeFirstCheck,
        setItemNative: Function.prototype.toString.call(Storage.prototype.setItem).includes('[native code]'),
        stored: localStorage.getItem('a'),
        length: localStorage.length,
      };
      localStorage.clear();
      return result;
    });
    assert.equal(info.v, 1);
    assert.equal(info.afterV, 1);
    assert.equal(info.threwReassign, true);
    assert.equal(info.themeSawMarker, true);
    assert.equal(info.setItemNative, true);
    assert.equal(info.stored, '1');
    assert.equal(info.length, 1);
  } finally {
    await page.close();
    await fixture.close();
  }
});

test('browser: production snippet stays passive under unapproved test parent origin', async () => {
  const fixture = await setupFixture(); // no allowedOrigins override -> production origins only
  const parentServer = await startHtmlServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><html><body>
      <script>
        window.__msgs = [];
        window.addEventListener('message', e => window.__msgs.push({ origin: e.origin, data: e.data }));
      </script>
      <iframe id="game" src="${fixture.gameUrl}"></iframe>
    </body></html>`);
  });
  const page = await browser.newPage();
  try {
    await page.goto(parentServer.url, { waitUntil: 'networkidle' });
    await page.evaluate(() => {
      document.getElementById('game').contentWindow.postMessage({ type: 'pg-save:mode', v: 1, mode: 'cloud' }, '*');
    });
    await page.waitForTimeout(3200);
    const msgs = await page.evaluate(() => window.__msgs);
    assert.deepEqual(msgs, []);
    const frame = page.frame({ url: fixture.gameUrl });
    const native = await frame.evaluate(() => {
      localStorage.setItem('k', 'v');
      const ok = Function.prototype.toString.call(Storage.prototype.setItem).includes('[native code]') && localStorage.getItem('k') === 'v';
      localStorage.clear();
      return ok;
    });
    assert.equal(native, true);
  } finally {
    await page.close();
    await parentServer.close();
    await fixture.close();
  }
});

test('browser: cloud mode handshake, 5s debounce, hash dedupe, visibilitychange/pagehide flush, and localStorage parity', async () => {
  let fixture;
  const parentServer = await startHtmlServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><html><body>
      <script>
        window.__msgs = [];
        window.addEventListener('message', e => window.__msgs.push({ origin: e.origin, data: e.data }));
      </script>
      <iframe id="game" src="${fixture.gameUrl}"></iframe>
    </body></html>`);
  });
  fixture = await setupFixture({ allowedOrigins: [parentServer.origin] });
  const page = await browser.newPage();
  try {
    await page.goto(parentServer.url, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.__msgs.some(m => m.data?.type === 'pg-save:hello'));
    const hello = await page.evaluate(() => window.__msgs.find(m => m.data?.type === 'pg-save:hello'));
    assert.deepEqual(hello, { origin: fixture.gameOrigin, data: { type: 'pg-save:hello', v: 1 } });

    await page.evaluate(gameOrigin => {
      document.getElementById('game').contentWindow.postMessage({ type: 'pg-save:mode', v: 1, mode: 'cloud' }, gameOrigin);
    }, fixture.gameOrigin);

    await page.waitForFunction(() => window.__msgs.some(m => m.data?.type === 'pg-save:snapshot'));
    const initialSnap = await page.evaluate(() => window.__msgs.find(m => m.data?.type === 'pg-save:snapshot').data);
    assert.deepEqual(initialSnap, {
      type: 'pg-save:snapshot',
      v: 1,
      data: {},
      hash: sha256('{}'),
      hashAlg: 'sha-256',
    });

    const frame = page.frame({ url: fixture.gameUrl });
    // Verify localStorage semantics, error preservation, and sessionStorage isolation
    const behavior = await frame.evaluate(() => {
      let missingArgError = false;
      try {
        localStorage.setItem('onlyOneArg');
      } catch (e) {
        missingArgError = e instanceof TypeError;
      }
      sessionStorage.setItem('sessionOnly', 'ignored');
      const r1 = localStorage.setItem('sample-b', '2');
      const r2 = localStorage.setItem('sample-a', '1');
      return {
        missingArgError,
        r1Undefined: r1 === undefined,
        r2Undefined: r2 === undefined,
        a: localStorage.getItem('sample-a'),
        b: localStorage.getItem('sample-b'),
        length: localStorage.length,
      };
    });
    assert.deepEqual(behavior, {
      missingArgError: true,
      r1Undefined: true,
      r2Undefined: true,
      a: '1',
      b: '2',
      length: 2,
    });

    // Wait 1.5s: debounce should not have fired yet; then touch again to reset 5s timer
    await page.waitForTimeout(1500);
    assert.equal(await page.evaluate(() => window.__msgs.filter(m => m.data?.type === 'pg-save:snapshot').length), 1);
    await frame.evaluate(() => localStorage.setItem('sample-c', '3'));
    await page.waitForTimeout(3800);
    assert.equal(await page.evaluate(() => window.__msgs.filter(m => m.data?.type === 'pg-save:snapshot').length), 1);

    // Wait remaining debounce time for 5s flush
    await page.waitForFunction(() => window.__msgs.filter(m => m.data?.type === 'pg-save:snapshot').length === 2, null, { timeout: 3000 });
    const debouncedSnap = await page.evaluate(() => window.__msgs.filter(m => m.data?.type === 'pg-save:snapshot')[1].data);
    assert.deepEqual(debouncedSnap, {
      type: 'pg-save:snapshot',
      v: 1,
      data: { 'sample-a': '1', 'sample-b': '2', 'sample-c': '3' },
      hash: sha256('{"sample-a":"1","sample-b":"2","sample-c":"3"}'),
      hashAlg: 'sha-256',
    });

    // Hash dedupe: writing same value and triggering visibilitychange hidden must NOT send a snapshot
    await frame.evaluate(() => {
      localStorage.setItem('sample-a', '1');
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
            document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => window.__msgs.filter(m => m.data?.type === 'pg-save:snapshot').length), 2);

    // removeItem + visibilitychange hidden flushes immediately
    await frame.evaluate(() => {
      localStorage.removeItem('sample-b');
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForFunction(() => window.__msgs.filter(m => m.data?.type === 'pg-save:snapshot').length === 3, null, { timeout: 1000 });
    const visSnap = await page.evaluate(() => window.__msgs.filter(m => m.data?.type === 'pg-save:snapshot')[2].data);
    assert.deepEqual(visSnap.data, { 'sample-a': '1', 'sample-c': '3' });
    assert.equal(visSnap.hash, sha256('{"sample-a":"1","sample-c":"3"}'));

    // clear + pagehide flushes immediately
    await frame.evaluate(() => {
      localStorage.clear();
      window.dispatchEvent(new Event('pagehide'));
    });
    await page.waitForFunction(() => window.__msgs.filter(m => m.data?.type === 'pg-save:snapshot').length === 4, null, { timeout: 1000 });
    const clearedSnap = await page.evaluate(() => window.__msgs.filter(m => m.data?.type === 'pg-save:snapshot')[3].data);
    assert.deepEqual(clearedSnap.data, {});
    assert.equal(clearedSnap.hash, sha256('{}'));
    assert.equal(await frame.evaluate(() => localStorage.length), 0);

    // Canonical string matches the server for symbol-prefixed and numeric-suffixed keys
    await frame.evaluate(() => {
      localStorage.setItem('sample-10', 'x');
      localStorage.setItem('sample-2', 'y');
      localStorage.setItem('sample--a', 'z');
      window.dispatchEvent(new Event('pagehide'));
    });
    await page.waitForFunction(() => window.__msgs.filter(m => m.data?.type === 'pg-save:snapshot').length === 5, null, { timeout: 1000 });
    const numericSnap = await page.evaluate(() => window.__msgs.filter(m => m.data?.type === 'pg-save:snapshot')[4].data);
    const serverCanonical = data =>
      '{' + Object.keys(data).sort().map(k => JSON.stringify(k) + ':' + JSON.stringify(data[k])).join(',') + '}';
    assert.equal(numericSnap.hash, sha256(serverCanonical({ 'sample-10': 'x', 'sample-2': 'y', 'sample--a': 'z' })));
    assert.equal(numericSnap.hash, sha256('{"sample--a":"z","sample-10":"x","sample-2":"y"}'));
  } finally {
    await page.close();
    await parentServer.close();
    await fixture.close();
  }
});

test('browser: restore writes string keys, reloads once, skips a restore during the next load only', async () => {
  let fixture;
  const parentServer = await startHtmlServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><html><body>
      <script>
        window.__msgs = [];
        window.__loads = 0;
        window.addEventListener('message', e => window.__msgs.push(e.data));
      </script>
      <iframe id="game" src="${fixture.gameUrl}" onload="window.__loads++"></iframe>
    </body></html>`);
  });
  fixture = await setupFixture({ allowedOrigins: [parentServer.origin] });
  const page = await browser.newPage();
  try {
    await page.goto(parentServer.url, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.__msgs.some(m => m.type === 'pg-save:hello'));
    const frame = page.frame({ url: fixture.gameUrl });
    await frame.evaluate(() => localStorage.setItem('sample-stale', 'old'));

    await page.evaluate(gameOrigin => {
      const w = document.getElementById('game').contentWindow;
      w.postMessage({ type: 'pg-save:mode', v: 1, mode: 'cloud' }, gameOrigin);
      w.postMessage({ type: 'pg-save:restore', v: 1, data: { 'sample-score': '42', 'sample-level': '3', 'sample-badNum': 123, 'sample-badNull': null } }, gameOrigin);
    }, fixture.gameOrigin);

    // Wait for reload to finish (loads === 2) and second hello
    await page.waitForFunction(() => window.__loads === 2 && window.__msgs.filter(m => m.type === 'pg-save:hello').length === 2);
    const msgsAfterFirst = await page.evaluate(() => window.__msgs);
    assert.ok(msgsAfterFirst.some(m => m.type === 'pg-save:restored' && m.v === 1));

    const restoredFrame = page.frame({ url: fixture.gameUrl });
    const state = await restoredFrame.evaluate(() => ({
      stale: localStorage.getItem('sample-stale'),
      score: localStorage.getItem('sample-score'),
      level: localStorage.getItem('sample-level'),
      badNum: localStorage.getItem('sample-badNum'),
      length: localStorage.length,
      flag: sessionStorage.getItem('pg-save:restored'),
    }));
    assert.deepEqual(state, { stale: null, score: '42', level: '3', badNum: null, length: 2, flag: null });

    // Second restore in the same session must be skipped and must not reload
    await page.evaluate(gameOrigin => {
      const w = document.getElementById('game').contentWindow;
      w.postMessage({ type: 'pg-save:mode', v: 1, mode: 'cloud' }, gameOrigin);
      w.postMessage({ type: 'pg-save:restore', v: 1, data: { 'sample-score': '999' } }, gameOrigin);
    }, fixture.gameOrigin);
    await page.waitForFunction(() => window.__msgs.some(m => m.type === 'pg-save:restore-skipped'));
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => window.__loads), 2);
    assert.equal(await restoredFrame.evaluate(() => localStorage.getItem('sample-score')), '42');

    // A later load accepts a restore again (the guard is per load, not per tab session)
    await page.evaluate(() => {
      const f = document.getElementById('game');
      f.src = f.src;
    });
    await page.waitForFunction(() => window.__loads === 3 && window.__msgs.filter(m => m.type === 'pg-save:hello').length === 3);
    await page.evaluate(gameOrigin => {
      const w = document.getElementById('game').contentWindow;
      w.postMessage({ type: 'pg-save:mode', v: 1, mode: 'cloud' }, gameOrigin);
      w.postMessage({ type: 'pg-save:restore', v: 1, data: { 'sample-score': '7' } }, gameOrigin);
    }, fixture.gameOrigin);
    await page.waitForFunction(() => window.__loads === 4 && window.__msgs.filter(m => m.type === 'pg-save:restored').length === 2);
    assert.equal(await page.frame({ url: fixture.gameUrl }).evaluate(() => localStorage.getItem('sample-score')), '7');
  } finally {
    await page.close();
    await parentServer.close();
    await fixture.close();
  }
});

test('browser: guest mode, 3s timeout, wrong-origin, wrong-source, and wrong-version messages keep storage unwrapped', async () => {
  let fixture;
  const untrustedServer = await startHtmlServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><html><body>
      <script>window.__msgs = []; window.addEventListener('message', e => window.__msgs.push(e.data));</script>
      <iframe id="game" src="${fixture.gameUrl}"></iframe>
    </body></html>`);
  });
  let parentOrigin = '';
  const parentServer = await startHtmlServer((req, res) => {
    if (req.url === '/sibling.html') {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><html><body>
        <script>
          window.addEventListener('message', e => {
            window.parent.frames[0].postMessage(e.data, '*');
          });
        </script>
      </body></html>`);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><html><body>
      <script>window.__msgs = []; window.addEventListener('message', e => window.__msgs.push(e.data));</script>
      <iframe id="game" src="${fixture.gameUrl}"></iframe>
      <iframe id="sibling" src="${parentOrigin}/sibling.html"></iframe>
    </body></html>`);
  });
  parentOrigin = parentServer.origin;
  fixture = await setupFixture({ allowedOrigins: [parentServer.origin] });

  const page = await browser.newPage();
  try {
    // 1. Untrusted parent origin cannot trigger cloud mode even when parent posts mode:cloud
    await page.goto(untrustedServer.url, { waitUntil: 'networkidle' });
    await page.evaluate(gameOrigin => {
      document.getElementById('game').contentWindow.postMessage({ type: 'pg-save:mode', v: 1, mode: 'cloud' }, gameOrigin);
    }, fixture.gameOrigin);
    await page.waitForTimeout(300);
    assert.deepEqual(await page.evaluate(() => window.__msgs), []);
    assert.equal(
      await page.frame({ url: fixture.gameUrl }).evaluate(() => Function.prototype.toString.call(Storage.prototype.setItem).includes('[native code]')),
      true,
    );

    // 2. Allowed parent: ignore wrong-version, wrong-prefix, and same-origin non-parent sibling source
    await page.goto(parentServer.url, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.__msgs.some(m => m.type === 'pg-save:hello'));
    await page.evaluate(gameOrigin => {
      const gameWin = document.getElementById('game').contentWindow;
      gameWin.postMessage({ type: 'pg-save:mode', v: 2, mode: 'cloud' }, gameOrigin);
      gameWin.postMessage({ type: 'other:mode', v: 1, mode: 'cloud' }, gameOrigin);
      document.getElementById('sibling').contentWindow.postMessage({ type: 'pg-save:mode', v: 1, mode: 'cloud' }, '*');
    }, fixture.gameOrigin);
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => window.__msgs.some(m => m.type === 'pg-save:snapshot')), false);
    assert.equal(
      await page.frame({ url: fixture.gameUrl }).evaluate(() => Function.prototype.toString.call(Storage.prototype.setItem).includes('[native code]')),
      true,
    );

    // 3. Guest mode stays passive and leaves localStorage operations intact
    await page.evaluate(gameOrigin => {
      document.getElementById('game').contentWindow.postMessage({ type: 'pg-save:mode', v: 1, mode: 'guest' }, gameOrigin);
    }, fixture.gameOrigin);
    await page.waitForTimeout(200);
    const guestCheck = await page.frame({ url: fixture.gameUrl }).evaluate(() => {
      localStorage.setItem('g', '1');
      const len1 = localStorage.length;
      const val = localStorage.getItem('g');
      localStorage.removeItem('g');
      localStorage.setItem('g2', '2');
      localStorage.clear();
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      return {
        native: Function.prototype.toString.call(Storage.prototype.setItem).includes('[native code]'),
        len1,
        val,
        lenEnd: localStorage.length,
      };
    });
    assert.deepEqual(guestCheck, { native: true, len1: 1, val: '1', lenEnd: 0 });
    await page.waitForTimeout(200);
    assert.equal(await page.evaluate(() => window.__msgs.some(m => m.type === 'pg-save:snapshot')), false);

    // 4. Allowed parent sends no mode reply -> 3s timeout makes snippet passive
    await page.goto(parentServer.url, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.__msgs.some(m => m.type === 'pg-save:hello'));
    await page.waitForTimeout(3200);
    await page.evaluate(gameOrigin => {
      document.getElementById('game').contentWindow.postMessage({ type: 'pg-save:mode', v: 1, mode: 'cloud' }, gameOrigin);
    }, fixture.gameOrigin);
    await page.waitForTimeout(200);
    assert.equal(await page.evaluate(() => window.__msgs.some(m => m.type === 'pg-save:snapshot')), false);
    assert.equal(
      await page.frame({ url: fixture.gameUrl }).evaluate(() => Function.prototype.toString.call(Storage.prototype.setItem).includes('[native code]')),
      true,
    );
  } finally {
    await page.close();
    await parentServer.close();
    await untrustedServer.close();
    await fixture.close();
  }
});

test('browser: unavailable localStorage reports pg-save:unavailable once and fallback hash works without crypto.subtle', async () => {
  let fixture;
  const parentServer = await startHtmlServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><html><body>
      <script>window.__msgs = []; window.addEventListener('message', e => window.__msgs.push(e.data));</script>
      <iframe id="game" src="${fixture.gameUrl}"></iframe>
    </body></html>`);
  });
  fixture = await setupFixture({ allowedOrigins: [parentServer.origin] });

  // Unavailable localStorage
  const ctx1 = await browser.newContext();
  await ctx1.addInitScript(gameOrigin => {
    if (location.origin === gameOrigin) {
      Object.defineProperty(window, 'localStorage', {
        get() { throw new DOMException('Blocked', 'SecurityError'); },
      });
    }
  }, fixture.gameOrigin);
  const page1 = await ctx1.newPage();
  try {
    await page1.goto(parentServer.url, { waitUntil: 'networkidle' });
    await page1.waitForFunction(() => window.__msgs.some(m => m.type === 'pg-save:unavailable'));
    await page1.waitForTimeout(200);
    const msgs = await page1.evaluate(() => window.__msgs);
    assert.deepEqual(msgs, [{ type: 'pg-save:unavailable', v: 1 }]);
  } finally {
    await ctx1.close();
  }

  // Fallback hash when crypto.subtle is unavailable
  const ctx2 = await browser.newContext();
  await ctx2.addInitScript(gameOrigin => {
    if (location.origin === gameOrigin && window.crypto) {
      Object.defineProperty(window.crypto, 'subtle', { value: undefined, configurable: true });
    }
  }, fixture.gameOrigin);
  const page2 = await ctx2.newPage();
  try {
    await page2.goto(parentServer.url, { waitUntil: 'networkidle' });
    await page2.waitForFunction(() => window.__msgs.some(m => m.type === 'pg-save:hello'));
    await page2.evaluate(gameOrigin => {
      document.getElementById('game').contentWindow.postMessage({ type: 'pg-save:mode', v: 1, mode: 'cloud' }, gameOrigin);
    }, fixture.gameOrigin);
    await page2.waitForFunction(() => window.__msgs.some(m => m.type === 'pg-save:snapshot'));
    const snap = await page2.evaluate(() => window.__msgs.find(m => m.type === 'pg-save:snapshot'));
    assert.equal(snap.hashAlg, 'djb2-32');
    assert.match(snap.hash, /^[0-9a-f]{8}$/);
  } finally {
    await ctx2.close();
    await parentServer.close();
    await fixture.close();
  }
});

test('browser: a game that writes every second still sends a snapshot within 45 s', async () => {
  let fixture;
  const parentServer = await startHtmlServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><html><body>
      <script>
        window.__msgs = [];
        window.addEventListener('message', e => window.__msgs.push(e.data));
      </script>
      <iframe id="game" src="${fixture.gameUrl}"></iframe>
    </body></html>`);
  });
  fixture = await setupFixture({ allowedOrigins: [parentServer.origin] });
  const page = await browser.newPage();
  try {
    await page.clock.install();
    await page.goto(parentServer.url, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.__msgs.some(m => m.type === 'pg-save:hello'));
    await page.evaluate(gameOrigin => {
      document.getElementById('game').contentWindow.postMessage({ type: 'pg-save:mode', v: 1, mode: 'cloud' }, gameOrigin);
    }, fixture.gameOrigin);
    await page.waitForFunction(() => window.__msgs.filter(m => m.type === 'pg-save:snapshot').length === 1);

    const frame = page.frame({ url: fixture.gameUrl });
    await frame.evaluate(() => {
      let n = 0;
      setInterval(() => localStorage.setItem('sample-tick', String(++n)), 1000);
    });
    // Writes never pause for 5 s, so only the 45 s cap can flush.
    await page.clock.runFor(30_000);
    await page.waitForTimeout(200);
    assert.equal(await page.evaluate(() => window.__msgs.filter(m => m.type === 'pg-save:snapshot').length), 1);
    await page.clock.runFor(16_000);
    await page.waitForFunction(() => window.__msgs.filter(m => m.type === 'pg-save:snapshot').length === 2, null, { timeout: 2000 });
    const snap = await page.evaluate(() => window.__msgs.filter(m => m.type === 'pg-save:snapshot')[1]);
    assert.ok(Number(snap.data['sample-tick']) >= 40);
  } finally {
    await page.close();
    await parentServer.close();
    await fixture.close();
  }
});

test('browser: game writes during unload after a restore cannot overwrite restored progress', async () => {
  let fixture;
  const parentServer = await startHtmlServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><html><body>
      <script>
        window.__msgs = [];
        window.__loads = 0;
        window.addEventListener('message', e => window.__msgs.push(e.data));
      </script>
      <iframe id="game" src="${fixture.gameUrl}" onload="window.__loads++"></iframe>
    </body></html>`);
  });
  fixture = await setupFixture({ allowedOrigins: [parentServer.origin] });
  const page = await browser.newPage();
  try {
    await page.goto(parentServer.url, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.__msgs.some(m => m.type === 'pg-save:hello'));
    const frame = page.frame({ url: fixture.gameUrl });
    // A game that keeps its state in memory and saves it on every unload/hide.
    await frame.evaluate(() => {
      localStorage.setItem('sample-save', 'fresh');
      const save = () => localStorage.setItem('sample-save', 'fresh');
      window.addEventListener('pagehide', save);
      window.addEventListener('beforeunload', save);
      document.addEventListener('visibilitychange', save);
    });
    await page.evaluate(gameOrigin => {
      const w = document.getElementById('game').contentWindow;
      w.postMessage({ type: 'pg-save:mode', v: 1, mode: 'cloud' }, gameOrigin);
    }, fixture.gameOrigin);
    await page.waitForFunction(() => window.__msgs.some(m => m.type === 'pg-save:snapshot'));
    await page.evaluate(gameOrigin => {
      document.getElementById('game').contentWindow.postMessage({ type: 'pg-save:restore', v: 1, data: { 'sample-save': 'cloud' } }, gameOrigin);
    }, fixture.gameOrigin);
    await page.waitForFunction(() => window.__loads === 2);
    assert.equal(await page.frame({ url: fixture.gameUrl }).evaluate(() => localStorage.getItem('sample-save')), 'cloud');
  } finally {
    await page.close();
    await parentServer.close();
    await fixture.close();
  }
});

test('browser: foreign keys are excluded from snapshots/hashes and preserved untouched across restore (literal slug filter)', async () => {
  let fixture;
  const parentServer = await startHtmlServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><html><body>
      <script>
        window.__msgs = [];
        window.__loads = 0;
        window.addEventListener('message', e => window.__msgs.push(e.data));
      </script>
      <iframe id="game" src="${fixture.gameUrl}" onload="window.__loads++"></iframe>
    </body></html>`);
  });
  fixture = await setupFixture({
    allowedOrigins: [parentServer.origin],
    manifest: { ...sampleManifest, slug: 'my.game-1' },
  });
  const page = await browser.newPage();
  try {
    await page.goto(parentServer.url, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.__msgs.some(m => m.type === 'pg-save:hello'));
    const frame = page.frame({ url: fixture.gameUrl });
    await frame.evaluate(() => {
      localStorage.setItem('cdc.wallet.providerConfig', '{"chain":"eth"}');
      localStorage.setItem('extendedvaluekey', 'ext-secret');
      localStorage.setItem('eyJhbGciOiJIUzI1NiJ9.payload.sig', 'jwt-token');
      localStorage.setItem('myXgame-1-save', 'regex-false-positive');
      localStorage.setItem('pg:my.game-1:save', 'v1');
      localStorage.setItem('my.game-1-stale', 'old');
    });

    await page.evaluate(gameOrigin => {
      document.getElementById('game').contentWindow.postMessage({ type: 'pg-save:mode', v: 1, mode: 'cloud' }, gameOrigin);
    }, fixture.gameOrigin);
    await page.waitForFunction(() => window.__msgs.some(m => m.type === 'pg-save:snapshot'));
    const snap = await page.evaluate(() => window.__msgs.find(m => m.type === 'pg-save:snapshot'));
    assert.deepEqual(snap.data, { 'my.game-1-stale': 'old', 'pg:my.game-1:save': 'v1' });
    assert.equal(snap.hash, sha256('{"my.game-1-stale":"old","pg:my.game-1:save":"v1"}'));

    // Writing a new foreign key must not change the snapshot or hash
    await frame.evaluate(() => {
      localStorage.setItem('another.foreign.key', 'ignored');
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => window.__msgs.filter(m => m.type === 'pg-save:snapshot').length), 1);

    // Restore deletes only matching keys, keeps foreign keys untouched, and ignores foreign keys in payload
    await page.evaluate(gameOrigin => {
      document.getElementById('game').contentWindow.postMessage({
        type: 'pg-save:restore',
        v: 1,
        data: {
          'pg:my.game-1:save': 'restored-v2',
          'cdc.wallet.providerConfig': 'stale-cloud-leak',
          'extendedvaluekey': 'stale-ext',
          'myXgame-1-save': 'should-not-write',
        },
      }, gameOrigin);
    }, fixture.gameOrigin);
    await page.waitForFunction(() => window.__loads === 2 && window.__msgs.filter(m => m.type === 'pg-save:hello').length === 2);

    const afterRestore = await page.frame({ url: fixture.gameUrl }).evaluate(() => ({
      wallet: localStorage.getItem('cdc.wallet.providerConfig'),
      ext: localStorage.getItem('extendedvaluekey'),
      jwt: localStorage.getItem('eyJhbGciOiJIUzI1NiJ9.payload.sig'),
      another: localStorage.getItem('another.foreign.key'),
      regexMiss: localStorage.getItem('myXgame-1-save'),
      stale: localStorage.getItem('my.game-1-stale'),
      save: localStorage.getItem('pg:my.game-1:save'),
      length: localStorage.length,
    }));
    assert.deepEqual(afterRestore, {
      wallet: '{"chain":"eth"}',
      ext: 'ext-secret',
      jwt: 'jwt-token',
      another: 'ignored',
      regexMiss: 'regex-false-positive',
      stale: null,
      save: 'restored-v2',
      length: 6,
    });
  } finally {
    await page.close();
    await parentServer.close();
    await fixture.close();
  }
});

test('browser: explicit cloudSaveKeys exact and prefix rules filter snapshots and restore', async () => {
  let fixture;
  const parentServer = await startHtmlServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><html><body>
      <script>
        window.__msgs = [];
        window.__loads = 0;
        window.addEventListener('message', e => window.__msgs.push(e.data));
      </script>
      <iframe id="game" src="${fixture.gameUrl}" onload="window.__loads++"></iframe>
    </body></html>`);
  });
  fixture = await setupFixture({
    allowedOrigins: [parentServer.origin],
    manifest: {
      ...sampleManifest,
      slug: 'littlejs-test',
      cloudSaveKeys: ['missileCommand', 'littlejs.global', 'tiny-town-merge:*', '10', '2', '-a'],
    },
  });
  const page = await browser.newPage();
  try {
    await page.goto(parentServer.url, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.__msgs.some(m => m.type === 'pg-save:hello'));
    const frame = page.frame({ url: fixture.gameUrl });
    await frame.evaluate(() => {
      localStorage.setItem('missileCommand', '100');
      localStorage.setItem('missileCommand2', 'no-partial-exact');
      localStorage.setItem('littlejs.global', 'g1');
      localStorage.setItem('littlejsXglobal', 'no-regex-dot');
      localStorage.setItem('tiny-town-merge:v1', 'board1');
      localStorage.setItem('xtiny-town-merge:v1', 'no-midstring-prefix');
      localStorage.setItem('tiny-town-merge', 'no-colon');
      localStorage.setItem('littlejs-test-save', 'slug-overridden');
      localStorage.setItem('cdc.wallet.providerConfig', 'wallet');
      localStorage.setItem('10', 'x');
      localStorage.setItem('2', 'y');
      localStorage.setItem('-a', 'z');
    });

    await page.evaluate(gameOrigin => {
      document.getElementById('game').contentWindow.postMessage({ type: 'pg-save:mode', v: 1, mode: 'cloud' }, gameOrigin);
    }, fixture.gameOrigin);
    await page.waitForFunction(() => window.__msgs.some(m => m.type === 'pg-save:snapshot'));
    const snap = await page.evaluate(() => window.__msgs.find(m => m.type === 'pg-save:snapshot'));
    assert.deepEqual(snap.data, {
      '-a': 'z',
      '10': 'x',
      '2': 'y',
      'littlejs.global': 'g1',
      'missileCommand': '100',
      'tiny-town-merge:v1': 'board1',
    });
    assert.equal(
      snap.hash,
      sha256('{"-a":"z","10":"x","2":"y","littlejs.global":"g1","missileCommand":"100","tiny-town-merge:v1":"board1"}'),
    );

    // Restore removes only matching keys and writes only matching keys from payload
    await page.evaluate(gameOrigin => {
      document.getElementById('game').contentWindow.postMessage({
        type: 'pg-save:restore',
        v: 1,
        data: {
          'missileCommand': '250',
          'tiny-town-merge:v2': 'board2',
          'missileCommand2': 'ignored',
          'littlejs-test-save': 'ignored',
          'cdc.wallet.providerConfig': 'ignored',
        },
      }, gameOrigin);
    }, fixture.gameOrigin);
    await page.waitForFunction(() => window.__loads === 2 && window.__msgs.filter(m => m.type === 'pg-save:hello').length === 2);

    const afterRestore = await page.frame({ url: fixture.gameUrl }).evaluate(() => ({
      mc: localStorage.getItem('missileCommand'),
      mc2: localStorage.getItem('missileCommand2'),
      ljGlobal: localStorage.getItem('littlejs.global'),
      ljRegex: localStorage.getItem('littlejsXglobal'),
      ttmV1: localStorage.getItem('tiny-town-merge:v1'),
      ttmV2: localStorage.getItem('tiny-town-merge:v2'),
      slugOverridden: localStorage.getItem('littlejs-test-save'),
      wallet: localStorage.getItem('cdc.wallet.providerConfig'),
      k10: localStorage.getItem('10'),
    }));
    assert.deepEqual(afterRestore, {
      mc: '250',
      mc2: 'no-partial-exact',
      ljGlobal: null,
      ljRegex: 'no-regex-dot',
      ttmV1: null,
      ttmV2: 'board2',
      slugOverridden: 'slug-overridden',
      wallet: 'wallet',
      k10: null,
    });
  } finally {
    await page.close();
    await parentServer.close();
    await fixture.close();
  }
});
