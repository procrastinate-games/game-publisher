import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { itchTarget, packBuild, pushBuild, readChannel, smokeInFrame } from '../scripts/itch.mjs';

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
const playable = (version, id = 1) => ({ channels: { html5: { upload: { type: 'html' }, head: { id, user_version: version } } } });
const api = (...answers) => async () => Response.json(answers.length > 1 ? answers.shift() : answers[0]);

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

test('never pushes to a page that is not connected, not playable or not ours', async () => {
  const run = () => assert.fail('must not push');
  const options = { target: 'a/b', directory: 'x', version: '1.0.0+abc', key: 'k', run };
  await assert.rejects(pushBuild({ ...options, request: api({ channels: {} }) }), /Connect the page first/);
  await assert.rejects(pushBuild({ ...options, request: api({ channels: { html5: { upload: { type: 'default' } } } }) }), /played in the browser/);
  await assert.rejects(pushBuild({ ...options, request: async () => Response.json({ errors: ['invalid key'] }, { status: 403 }) }), /invalid key/);
});

test('pushes once and waits until the new build is the live one', async () => {
  const calls = [];
  const options = { target: 'a/b', directory: 'x', version: '1.0.1+abc', key: 'k', run: args => calls.push(args), wait: async () => {} };
  const result = await pushBuild({ ...options, request: api(playable('1.0.0+old'), playable('1.0.0+old'), playable('1.0.1+abc', 2)) });
  assert.deepEqual(result, { changed: true, playable: true, build: 2, version: '1.0.1+abc' });
  assert.deepEqual(calls, [['push', 'x', 'a/b:html5', '--userversion=1.0.1+abc']]);
  await assert.rejects(pushBuild({ ...options, attempts: 2, request: api(playable('1.0.0+old')) }), /in time/);

  calls.length = 0;
  assert.equal((await pushBuild({ ...options, request: api(playable('1.0.1+abc')) })).changed, false);
  assert.deepEqual(calls, []);
});

test('sends the key only in the authorization header', async () => {
  await readChannel('a/b', 'secret-key', async (url, { headers }) => {
    assert.ok(!String(url).includes('secret-key'));
    assert.equal(headers.Authorization, 'Bearer secret-key');
    return Response.json(playable('1.0.0'));
  });
});
