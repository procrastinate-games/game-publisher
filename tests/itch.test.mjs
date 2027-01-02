import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { itchTarget, packBuild, pushBuild, readChannel, readPage, smokeInFrame } from '../scripts/itch.mjs';

async function withBuild(files, body) {
  const root = await mkdtemp(join(tmpdir(), 'itch-'));
  const source = join(root, 'dist');
  try {
    for (const [name, contents] of Object.entries(files)) {
      await mkdir(join(source, name, '..'), { recursive: true });
      await writeFile(join(source, name), contents);
    }
    await body({ source, output: join(root, 'package') });
  } finally { await rm(root, { recursive: true, force: true }); }
}
const page = '<!doctype html><main id="app"></main><script type="module" src="./assets/game.js"></script>';
const script = 'document.querySelector("#app").textContent = "ready " + location.pathname;';
const channel = (version, build = 1, upload = 7) => ({ channels: { html5: { upload: { id: upload, type: 'html' }, head: { id: build, user_version: version } } } });
const served = (build, upload = 7) => `<div data-iframe="src=&quot;https://html-classic.itch.zone/html/${upload}${build ? `-${build}` : ''}/index.html?v=1&quot;">`;
const loader = String.raw`<span>Loading game for the first time...</span><script>{"load_url":"https:\/\/a.itch.io\/b\/html_url\/7?sig=x%3D"}</script>`;
// Answers each address in turn, repeating the last one.
function itch({ api, page, visits = [] }) {
  const next = list => (list.length > 1 ? list.shift() : list[0]);
  return async url => {
    if (String(url).startsWith('https://api.itch.io/')) {
      const answer = next(api);
      return typeof answer === 'number' ? new Response('', { status: answer }) : Response.json(answer);
    }
    if (String(url).includes('/html_url/')) { visits.push(String(url)); throw new Error('The operation timed out'); }
    assert.equal(String(url), 'https://a.itch.io/b');
    const answer = next(page);
    return typeof answer === 'number' ? new Response('', { status: answer }) : new Response(answer);
  };
}

test('accepts only a plain page name of the studio account', () => {
  assert.equal(itchTarget('silk-rook'), 'gamestoprocrastinateto/silk-rook');
  for (const value of [undefined, '', 'other/game', 'bee-rush:html5', '--hidden', 'Bee Rush']) assert.throws(() => itchTarget(value), /Invalid itch-game/);
});

test('packs the player without portal files and leaves the source alone', () => withBuild({
  'index.html': page, 'assets/game.js': script, 'game.json': '{}', 'cover.webp': 'x', 'sitemap.xml': 'x',
}, async ({ source, output }) => {
  assert.equal((await packBuild(source, output)).files, 2);
  await assert.rejects(access(join(output, 'game.json')));
  await access(join(source, 'game.json'));
}));

test('rejects builds that would break or leak on itch.io', async () => {
  const cases = [
    [{ 'game.js': script }, /no index\.html/],
    [{ 'index.html': '<script src="/assets/game.js"></script>' }, /Root-relative/],
    [{ 'index.html': '<link rel=icon href=/favicon.svg>' }, /Root-relative/],
    [{ 'index.html': page, '.env': 'x' }, /Unexpected file/],
    [{ 'index.html': page, 'assets/game.js.map': '{}' }, /Unexpected file/],
    [{ 'index.html': page, 'music.mp3': 'version https://git-lfs.github.com/spec/v1\n' }, /LFS pointer/],
    [Object.fromEntries([['index.html', page], ...Array.from({ length: 1000 }, (_, i) => [`a/${i}.js`, ''])]), /1000 files/],
  ];
  for (const [files, message] of cases) await withBuild(files, ({ source, output }) => assert.rejects(packBuild(source, output), message));
  await withBuild({ 'index.html': page }, async ({ source, output }) => {
    await symlink('/etc/hosts', join(source, 'hosts'));
    await assert.rejects(packBuild(source, output), /Symlink/);
  });
  await withBuild({ 'index.html': '<a href="//example.com">ok</a>' }, ({ source, output }) => packBuild(source, output));
});

test('plays the package in a cross-origin frame and catches missing files', async () => {
  await withBuild({ 'index.html': page, 'assets/game.js': script }, async ({ source }) => smokeInFrame(source));
  await withBuild({ 'index.html': page, 'assets/game.js': `${script} fetch("/music.mp3");` }, ({ source }) => assert.rejects(smokeInFrame(source), /HTTP 404/));
});

const options = { target: 'a/b', directory: 'x', version: '1.0.1+abc', key: 'k', wait: async () => {}, notice: () => {} };

test('never pushes to a page that is not connected, plays another file or refuses the key', async () => {
  const run = () => assert.fail('must not push');
  await assert.rejects(pushBuild({ ...options, run, request: itch({ api: [{ channels: {} }] }) }), /Connect the page first/);
  // Seen on the real Silk Rook page: the API already says "html" while the old ZIP is still played.
  await assert.rejects(pushBuild({ ...options, run, request: itch({ api: [channel('1.0.0+old')], page: [served(null, 5)] }) }), /does not play its html5 channel/);
  await assert.rejects(pushBuild({ ...options, run, request: itch({ api: [channel('1.0.0+old', 1, 8)], page: [loader] }) }), /does not play its html5 channel/);
  for (const status of [403, 404, 429, 503]) await assert.rejects(pushBuild({ ...options, run, request: itch({ api: [channel('1.0.0+old')], page: [status] }) }), new RegExp(`HTTP ${status}\\), so nothing was uploaded`));
  await assert.rejects(pushBuild({ ...options, run, request: async () => Response.json({ errors: ['invalid key'] }, { status: 403 }) }), /invalid key/);
  await assert.rejects(pushBuild({ ...options, run, version: '' }), /Missing ITCH_VERSION/);
});

test('pushes once and waits until visitors get the new build', async () => {
  const calls = [];
  const visits = [];
  const run = args => calls.push(args);
  const result = await pushBuild({ ...options, run, request: itch({
    api: [channel('1.0.0+old'), channel('1.0.0+old'), channel('1.0.1+abc', 2)],
    page: [served(1), served(1), loader, served(2)],
    visits,
  }) });
  assert.deepEqual(result, { changed: true, confirmed: true, upload: 7, build: 2, version: '1.0.1+abc' });
  assert.deepEqual(calls, [['push', 'x', 'a/b:html5', '--userversion=1.0.1+abc']]);
  assert.deepEqual(visits, ['https://a.itch.io/b/html_url/7?sig=x%3D']);
  await assert.rejects(pushBuild({ ...options, run, attempts: 2, request: itch({ api: [channel('1.0.0+old'), channel('1.0.1+abc', 2)], page: [served(1)] }) }), /still plays another build/);
  await assert.rejects(pushBuild({ ...options, run, attempts: 2, request: itch({ api: [channel('1.0.0+old')], page: [served(1)] }) }), /still processing/);
});

test('a repeated run sends nothing, and a blocked page check is reported', async () => {
  const run = () => assert.fail('must not push');
  const again = await pushBuild({ ...options, run, request: itch({ api: [channel('1.0.1+abc', 2)], page: [served(2)] }) });
  assert.deepEqual([again.changed, again.confirmed], [false, true]);
  const notices = [];
  const blocked = await pushBuild({ ...options, run: () => {}, notice: line => notices.push(line), request: itch({ api: [channel('1.0.0+old'), channel('1.0.1+abc', 2)], page: [503, served(1), 403] }) });
  assert.equal(blocked.confirmed, false);
  assert.match(notices[0], /HTTP 403/);
});

test('a failed request after the upload does not fail the release', async () => {
  const calls = [];
  const result = await pushBuild({ ...options, run: args => calls.push(args), request: itch({
    api: [channel('1.0.0+old'), 502, channel('1.0.1+abc', 2)],
    page: [loader, 503, served(2)],
  }) });
  assert.deepEqual([calls.length, result.confirmed], [1, true]);
  await assert.rejects(pushBuild({ ...options, run: () => {}, attempts: 2, request: itch({ api: [channel('1.0.0+old'), 502], page: [served(1)] }) }), /last check failed \(itch\.io refused a\/b: HTTP 502/);
});

test('the workflow keeps the account key away from game code and the portal first', async () => {
  const workflow = await readFile(new URL('../.github/workflows/publish.yml', import.meta.url), 'utf8');
  const [publish, itchJob] = workflow.split(/^  itch:$/m);
  assert.ok(!publish.includes('BUTLER_API_KEY'));
  assert.equal(itchJob.match(/secrets\./g).length, 1);
  assert.ok(!/npm |inputs\.(?:test|itch-build|post-build)/.test(itchJob));
  assert.match(itchJob, /needs: publish\n    if: needs\.publish\.outputs\.itch != ''/);
  for (const step of publish.split(/^      - /m).filter(text => /inputs\.itch-|itch-package/.test(text) && text.startsWith('name:'))) assert.match(step, /outputs\.public == 'true' && inputs\.itch-game != ''/);
  assert.match(publish, /name: Check the itch\.io options/);
  assert.match(publish, /overwrite: true/);
  assert.ok(publish.indexOf('name: Hand over the itch.io package') > publish.indexOf('name: Verify live game'));
});

test('sends the key only to the API, in the authorization header', async () => {
  await readChannel('a/b', 'secret-key', async (url, { headers }) => {
    assert.ok(!String(url).includes('secret-key'));
    assert.equal(headers.Authorization, 'Bearer secret-key');
    return Response.json(channel('1.0.0'));
  });
  await readPage('a/b', async (_, init) => { assert.equal(init.headers, undefined); return new Response(loader); });
  await readPage('a/b', async url => { assert.ok(!String(url).includes('evil')); return new Response(loader.replace('a.itch.io', 'evil.example')); });
});
