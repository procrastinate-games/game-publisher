import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { LOADER_SOURCE, prepareCloudSave } from '../scripts/cloud-save.mjs';
import { serveBuild } from '../scripts/serve.mjs';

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

test('loader is ES5-compatible, under 600 bytes minified, and hardcoded to production origins', () => {
  assert.doesNotMatch(LOADER_SOURCE, /<\/script/i);
  assert.match(LOADER_SOURCE, /https:\/\/procrastinate\.games/);
  assert.match(LOADER_SOURCE, /https:\/\/staging\.procrastinate\.games/);
  assert.doesNotMatch(LOADER_SOURCE, /(?<!\.)\b(const|let|class|async|await)\b|=>|`/);
  const rawBytes = Buffer.byteLength(LOADER_SOURCE, 'utf8');
  assert.ok(rawBytes < 600, `Expected raw loader < 600 bytes, got ${rawBytes}`);
  const minified = execFileSync(ESBUILD_BIN, ['--loader=js', '--target=es5', '--minify'], {
    input: LOADER_SOURCE,
    encoding: 'utf8',
  });
  const minifiedBytes = Buffer.byteLength(minified.trim(), 'utf8');
  assert.ok(minifiedBytes < 600, `Expected minified loader < 600 bytes, got ${minifiedBytes}`);
});

test('prepareCloudSave injects as first child of head, is idempotent, skips opt-out, and requires head', async () => {
  const root = await mkdtemp(join(tmpdir(), 'game-cloud-save-'));
  try {
    await writeFile(join(root, 'game.json'), JSON.stringify(sampleManifest));
    await writeFile(
      join(root, 'index.html'),
      '<!doctype html><html><head><script>window.__theme=1;</script><title>Game</title></head><body><canvas></canvas></body></html>',
    );

    const firstResult = await prepareCloudSave(root);
    assert.deepEqual(firstResult, { injected: true });
    const firstPass = await readFile(join(root, 'index.html'), 'utf8');
    assert.match(firstPass, /<head><script data-pg-save="1">[\s\S]*<\/script>\n<script>window\.__theme=1;<\/script>/);
    assert.equal((firstPass.match(/data-pg-save="1"/g) || []).length, 1);
    assert.match(firstPass, /https:\/\/procrastinate\.games/);
    assert.match(firstPass, /https:\/\/staging\.procrastinate\.games/);

    const secondResult = await prepareCloudSave(root);
    assert.deepEqual(secondResult, { injected: false });
    assert.equal(await readFile(join(root, 'index.html'), 'utf8'), firstPass);

    await writeFile(join(root, 'game.json'), JSON.stringify({ ...sampleManifest, cloudSaves: false, cloudSaveKeys: ['ignored-key'] }));
    await writeFile(join(root, 'index.html'), '<html><head><title>OptOut</title></head><body></body></html>');
    const origLog = console.log;
    const logs = [];
    console.log = (...args) => logs.push(args.join(' '));
    try {
      const optOutResult = await prepareCloudSave(root);
      assert.deepEqual(optOutResult, { injected: false });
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

test('prepareCloudSave bakes default slug filter and explicit cloudSaveKeys with safe literal escaping', async () => {
  const root = await mkdtemp(join(tmpdir(), 'game-cloud-keys-'));
  try {
    // Default rule bakes slug as a JSON string literal
    await writeFile(join(root, 'game.json'), JSON.stringify({ ...sampleManifest, slug: 'my.game-1+v2' }));
    await writeFile(join(root, 'index.html'), '<!doctype html><html><head><title>Game</title></head><body></body></html>');
    await prepareCloudSave(root);
    const defaultHtml = await readFile(join(root, 'index.html'), 'utf8');
    assert.ok(defaultHtml.includes('K="\\"my.game-1+v2\\""'));
    assert.doesNotMatch(defaultHtml, /K=null/);

    // Explicit cloudSaveKeys bakes JSON array literal and escapes <, U+2028, and U+2029
    const keys = ['missileCommand', 'littlejs.global', 'tiny-town-merge:*', '</script>', 'a\u2028b\u2029c'];
    await writeFile(join(root, 'game.json'), JSON.stringify({ ...sampleManifest, cloudSaveKeys: keys }));
    await writeFile(join(root, 'index.html'), '<!doctype html><html><head><title>Game</title></head><body></body></html>');
    await prepareCloudSave(root);
    const explicitHtml = await readFile(join(root, 'index.html'), 'utf8');
    assert.ok(
      explicitHtml.includes('K="[\\"missileCommand\\",\\"littlejs.global\\",\\"tiny-town-merge:*\\",\\"\\u003c/script>\\",\\"a\\u2028b\\u2029c\\"]"'),
    );
    assert.equal((explicitHtml.match(/<\/script>/gi) || []).length, 1);
    assert.doesNotMatch(explicitHtml, /[\u2028\u2029]/);

    // Rejects invalid cloudSaveKeys, missing slug when cloudSaveKeys is absent, and invalid allowedOrigins
    await writeFile(join(root, 'game.json'), JSON.stringify({ ...sampleManifest, cloudSaveKeys: ['bad*key'] }));
    await writeFile(join(root, 'index.html'), '<!doctype html><html><head><title>Game</title></head><body></body></html>');
    await assert.rejects(() => prepareCloudSave(root), /cloudSaveKeys/);

    await writeFile(join(root, 'game.json'), JSON.stringify({ status: 'published' }));
    await assert.rejects(() => prepareCloudSave(root), /slug/);

    await writeFile(join(root, 'game.json'), JSON.stringify(sampleManifest));
    await assert.rejects(() => prepareCloudSave(root, { allowedOrigins: ['ftp://example.com'] }), /allowedOrigins/);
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
    '<!doctype html><html><head><script>window.__themeFirstCheck = window.__pgSaveLoader === 1;</script><title>Test</title></head><body><main>Game</main></body></html>',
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

test('browser: top-level window sets read-only __pgSaveLoader, appends no script element, and leaves storage untouched', async () => {
  const fixture = await setupFixture();
  const page = await browser.newPage();
  try {
    await page.goto(fixture.gameUrl, { waitUntil: 'load' });
    const info = await page.evaluate(() => {
      const before = window.__pgSaveLoader;
      let threwReassign = false;
      try {
        (function () {
          'use strict';
          window.__pgSaveLoader = 99;
        })();
      } catch {
        threwReassign = true;
      }
      localStorage.setItem('a', '1');
      const result = {
        marker: before,
        afterMarker: window.__pgSaveLoader,
        threwReassign,
        themeSawMarker: window.__themeFirstCheck,
        loaderScripts: document.querySelectorAll('script[data-pg-save="1"]').length,
        injectedScripts: document.querySelectorAll('script[src*="/pg-save/v1.js"], script[data-pg-save-keys]').length,
        setItemNative: Function.prototype.toString.call(Storage.prototype.setItem).includes('[native code]'),
        stored: localStorage.getItem('a'),
        length: localStorage.length,
      };
      localStorage.clear();
      return result;
    });
    assert.deepEqual(info, {
      marker: 1,
      afterMarker: 1,
      threwReassign: true,
      themeSawMarker: true,
      loaderScripts: 1,
      injectedScripts: 0,
      setItemNative: true,
      stored: '1',
      length: 1,
    });
  } finally {
    await page.close();
    await fixture.close();
  }
});

test('browser: parent on a non-allowed origin appends no script element and leaves storage untouched', async () => {
  const prodFixture = await setupFixture(); // production origins only
  const otherFixture = await setupFixture({ allowedOrigins: ['https://allowed.example'] });
  const requestedUrls = [];
  const parentServer = await startHtmlServer((req, res) => {
    requestedUrls.push(req.url);
    if (req.url === '/pg-save/v1.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' }).end('window.__unexpectedLoad = true;');
      return;
    }
    const targetUrl = req.url === '/other' ? otherFixture.gameUrl : prodFixture.gameUrl;
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><html><body><iframe id="game" src="${targetUrl}"></iframe></body></html>`);
  });
  const page = await browser.newPage();
  try {
    for (const [path, gameUrl] of [['/', prodFixture.gameUrl], ['/other', otherFixture.gameUrl]]) {
      await page.goto(parentServer.origin + path, { waitUntil: 'networkidle' });
      const frame = page.frame({ url: gameUrl });
      const info = await frame.evaluate(() => ({
        marker: window.__pgSaveLoader,
        injectedScripts: document.querySelectorAll('script[src*="/pg-save/v1.js"], script[data-pg-save-keys]').length,
        unexpectedLoad: !!window.__unexpectedLoad,
        setItemNative: Function.prototype.toString.call(Storage.prototype.setItem).includes('[native code]'),
      }));
      assert.deepEqual(info, {
        marker: 1,
        injectedScripts: 0,
        unexpectedLoad: false,
        setItemNative: true,
      });
    }
    assert.equal(requestedUrls.includes('/pg-save/v1.js'), false);
  } finally {
    await page.close();
    await parentServer.close();
    await prodFixture.close();
    await otherFixture.close();
  }
});

test('browser: parent on an allowed origin appends exactly one async script with baked data-pg-save-keys', async () => {
  const requestedUrls = [];
  let currentGameUrl = '';
  const parentServer = await startHtmlServer((req, res) => {
    requestedUrls.push(req.url);
    if (req.url === '/pg-save/v1.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' }).end(
        'window.__v1ScriptKeys = document.currentScript && document.currentScript.getAttribute("data-pg-save-keys");',
      );
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><html><body>
      <iframe id="game" src="${currentGameUrl}"></iframe>
    </body></html>`);
  });

  const slugFixture = await setupFixture({
    allowedOrigins: [parentServer.origin],
    manifest: { ...sampleManifest, slug: 'my.game-1+v2' },
  });
  const keys = ['missileCommand', 'littlejs.global', 'tiny-town-merge:*', '</script>', 'a\u2028b\u2029c'];
  const keysFixture = await setupFixture({
    allowedOrigins: [parentServer.origin],
    manifest: { ...sampleManifest, slug: 'littlejs-test', cloudSaveKeys: keys },
  });

  const page = await browser.newPage();
  try {
    // 1. Default slug rule
    currentGameUrl = slugFixture.gameUrl;
    await page.goto(parentServer.url, { waitUntil: 'networkidle' });
    const slugFrame = page.frame({ url: slugFixture.gameUrl });
    await slugFrame.waitForFunction(() => window.__v1ScriptKeys !== undefined);
    const slugInfo = await slugFrame.evaluate(() => {
      const scripts = [...document.querySelectorAll('script[src$="/pg-save/v1.js"]')];
      const keyed = [...document.querySelectorAll('script[data-pg-save-keys]')];
      const el = scripts[0];
      return {
        marker: window.__pgSaveLoader,
        srcCount: scripts.length,
        keyedCount: keyed.length,
        inHead: el?.parentElement === document.head,
        asyncProp: el?.async,
        hasAsyncAttr: el?.hasAttribute('async'),
        srcAttr: el?.getAttribute('src'),
        keysAttr: el?.getAttribute('data-pg-save-keys'),
        seenByScript: window.__v1ScriptKeys,
        setItemNative: Function.prototype.toString.call(Storage.prototype.setItem).includes('[native code]'),
      };
    });
    assert.equal(slugInfo.marker, 1);
    assert.equal(slugInfo.srcCount, 1);
    assert.equal(slugInfo.keyedCount, 1);
    assert.equal(slugInfo.inHead, true);
    assert.equal(slugInfo.asyncProp, true);
    assert.equal(slugInfo.hasAsyncAttr, true);
    assert.equal(slugInfo.srcAttr, `${parentServer.origin}/pg-save/v1.js`);
    assert.equal(slugInfo.seenByScript, slugInfo.keysAttr);
    assert.equal(JSON.parse(slugInfo.keysAttr), 'my.game-1+v2');
    assert.equal(slugInfo.setItemNative, true);

    // 2. Explicit cloudSaveKeys rule
    currentGameUrl = keysFixture.gameUrl;
    await page.goto(parentServer.url, { waitUntil: 'networkidle' });
    const keysFrame = page.frame({ url: keysFixture.gameUrl });
    await keysFrame.waitForFunction(() => window.__v1ScriptKeys !== undefined);
    const keysInfo = await keysFrame.evaluate(() => {
      const scripts = [...document.querySelectorAll('script[src$="/pg-save/v1.js"]')];
      const el = scripts[0];
      return {
        count: scripts.length,
        srcAttr: el?.getAttribute('src'),
        keysAttr: el?.getAttribute('data-pg-save-keys'),
      };
    });
    assert.equal(keysInfo.count, 1);
    assert.equal(keysInfo.srcAttr, `${parentServer.origin}/pg-save/v1.js`);
    assert.deepEqual(JSON.parse(keysInfo.keysAttr), keys);
    assert.equal(requestedUrls.filter(u => u === '/pg-save/v1.js').length, 2);
  } finally {
    await page.close();
    await parentServer.close();
    await slugFixture.close();
    await keysFixture.close();
  }
});

test('browser: falls back to document.referrer when ancestorOrigins is unavailable, and still uses ancestorOrigins when referrer is suppressed', async () => {
  let currentGameUrl = '';
  const parentServer = await startHtmlServer((req, res) => {
    if (req.url === '/pg-save/v1.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' }).end('window.__v1Loaded = true;');
      return;
    }
    const refAttr = req.url === '/no-referrer' ? ' referrerpolicy="no-referrer"' : '';
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><html><body>
      <iframe id="game" src="${currentGameUrl}"${refAttr}></iframe>
    </body></html>`);
  });
  const fixture = await setupFixture({ allowedOrigins: [parentServer.origin] });
  currentGameUrl = fixture.gameUrl;

  // 1. Simulated unavailable ancestorOrigins (empty DOMStringList) -> referrer fallback succeeds
  const ctxEmpty = await browser.newContext();
  await ctxEmpty.addInitScript(gameOrigin => {
    if (location.origin === gameOrigin) {
      Object.defineProperty(DOMStringList.prototype, 'length', { get: () => 0, configurable: true });
      Object.defineProperty(DOMStringList.prototype, '0', { get: () => undefined, configurable: true });
    }
  }, fixture.gameOrigin);
  const pageEmpty = await ctxEmpty.newPage();
  try {
    await pageEmpty.goto(parentServer.url, { waitUntil: 'networkidle' });
    const frame = pageEmpty.frame({ url: fixture.gameUrl });
    await frame.waitForFunction(() => window.__v1Loaded === true);
    const info = await frame.evaluate(() => ({
      ancestorLen: location.ancestorOrigins.length,
      referrerOrigin: new URL(document.referrer).origin,
      scripts: [...document.querySelectorAll('script[src$="/pg-save/v1.js"]')].map(s => ({
        src: s.getAttribute('src'),
        keys: s.getAttribute('data-pg-save-keys'),
      })),
    }));
    assert.equal(info.ancestorLen, 0);
    assert.equal(info.referrerOrigin, parentServer.origin);
    assert.deepEqual(info.scripts, [{ src: `${parentServer.origin}/pg-save/v1.js`, keys: '"sample"' }]);

    // Without ancestorOrigins AND without referrer -> no script appended
    await pageEmpty.goto(`${parentServer.origin}/no-referrer`, { waitUntil: 'networkidle' });
    const noRefFrame = pageEmpty.frame({ url: fixture.gameUrl });
    assert.equal(await noRefFrame.evaluate(() => document.querySelectorAll('script[src*="/pg-save/v1.js"]').length), 0);
  } finally {
    await ctxEmpty.close();
  }

  // 2. Simulated throwing ancestorOrigins -> error is guarded and referrer fallback still succeeds
  const ctxThrow = await browser.newContext();
  await ctxThrow.addInitScript(gameOrigin => {
    if (location.origin === gameOrigin) {
      Object.defineProperty(DOMStringList.prototype, 'length', {
        get() { throw new Error('Blocked'); },
        configurable: true,
      });
    }
  }, fixture.gameOrigin);
  const pageThrow = await ctxThrow.newPage();
  try {
    await pageThrow.goto(parentServer.url, { waitUntil: 'networkidle' });
    const frame = pageThrow.frame({ url: fixture.gameUrl });
    await frame.waitForFunction(() => window.__v1Loaded === true);
    assert.equal(await frame.evaluate(() => document.querySelectorAll('script[src$="/pg-save/v1.js"]').length), 1);
  } finally {
    await ctxThrow.close();
  }

  // 3. Normal ancestorOrigins with suppressed referrer -> ancestorOrigins[0] still succeeds
  const pageNormal = await browser.newPage();
  try {
    await pageNormal.goto(`${parentServer.origin}/no-referrer`, { waitUntil: 'networkidle' });
    const frame = pageNormal.frame({ url: fixture.gameUrl });
    await frame.waitForFunction(() => window.__v1Loaded === true);
    assert.equal(await frame.evaluate(() => document.referrer), '');
    assert.equal(await frame.evaluate(() => document.querySelectorAll('script[src$="/pg-save/v1.js"]').length), 1);
  } finally {
    await pageNormal.close();
    await parentServer.close();
    await fixture.close();
  }
});
