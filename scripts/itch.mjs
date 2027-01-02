// Second release channel: the same build on the studio's itch.io page.
//   node itch.mjs prepare <build-dir> <package-dir>   check and pack the player files, play them in an iframe
//   node itch.mjs push <package-dir> <butler>         update the existing page through the official uploader
// itch.io has no API for creating a page, so a game joins once its page and browser channel exist.
import { appendFile, cp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ACCOUNT = 'gamestoprocrastinateto';
const CHANNEL = 'html5';
// https://itch.io/docs/creators/html5
const LIMITS = { files: 1000, path: 240, file: 200e6, total: 500e6 };

export function itchTarget(game) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(game ?? '')) throw new Error('Invalid itch-game: pass the last part of the page address, e.g. bee-rush');
  return `${ACCOUNT}/${game}`;
}

async function listFiles(root, directory = root) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Symlink in the itch.io build: ${relative(root, path)}`);
    if (entry.isDirectory()) files.push(...await listFiles(root, path));
    else files.push({ path, name: relative(root, path), size: (await stat(path)).size });
  }
  return files;
}

export async function packBuild(source, output) {
  if (resolve(source) === resolve(output)) throw new Error('The itch.io package needs its own directory');
  await rm(output, { recursive: true, force: true });
  await cp(source, output, { recursive: true });
  // Catalog files belong to the portal, not to the player.
  for (const name of ['game.json', 'cover.webp', '_headers', 'robots.txt', 'sitemap.xml', '.gitkeep']) await rm(join(output, name), { force: true });

  const files = await listFiles(output);
  const html = files.find(file => file.name === 'index.html');
  if (!html) throw new Error('The itch.io build has no index.html at its root');
  if (files.length > LIMITS.files) throw new Error(`itch.io accepts ${LIMITS.files} files, the build has ${files.length}`);
  for (const file of files) {
    if (file.name.length > LIMITS.path) throw new Error(`Path is too long for itch.io: ${file.name}`);
    if (file.size > LIMITS.file) throw new Error(`File is too large for itch.io: ${file.name}`);
    if (file.name.split('/').some(part => part.startsWith('.')) || file.name.endsWith('.map')) throw new Error(`Unexpected file in the itch.io build: ${file.name}`);
    if (file.size < 1024 && (await readFile(file.path, 'utf8')).startsWith('version https://git-lfs')) throw new Error(`Git LFS pointer instead of a file: ${file.name}`);
  }
  const total = files.reduce((sum, file) => sum + file.size, 0);
  if (total > LIMITS.total) throw new Error('The build is too large for itch.io');
  // itch.io serves the game from a subfolder, where root-relative addresses point nowhere.
  const absolute = (await readFile(html.path, 'utf8')).match(/\b(?:src|href)=["']?\/(?!\/)[^"'\s>]*/i);
  if (absolute) throw new Error(`Root-relative address breaks on itch.io (${absolute[0]}). Set base: './' in the build`);
  return { files: files.length, total };
}

// Like on itch.io: a cross-origin iframe with the game in a subfolder.
export async function smokeInFrame(directory) {
  const { chromium } = await import('@playwright/test');
  const { serveBuild } = await import('./serve.mjs');
  const game = await serveBuild(directory, '/html/1/');
  // A real server: Chromium blocks local frames inside a page fulfilled by page.route.
  const host = createServer((_, response) => response.writeHead(200, { 'Content-Type': 'text/html' }).end(
    `<body style="margin:0"><iframe src="${game.url}" width="960" height="600" style="border:0" allow="autoplay; fullscreen; gamepad"></iframe>`));
  await new Promise(done => host.listen(0, '127.0.0.1', done));
  let browser;
  try {
    browser = await chromium.launch({ headless: true, args: ['--mute-audio'] });
    const page = await browser.newPage({ viewport: { width: 960, height: 600 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('response', response => { if (response.status() >= 400 && response.url().startsWith(new URL(game.url).origin)) errors.push(`HTTP ${response.status()}: ${response.url()}`); });
    await page.goto(`http://127.0.0.1:${host.address().port}/`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(4000);
    const frame = page.frames().find(item => item.url().startsWith(game.url));
    if (!frame) throw new Error(`The game left its frame${errors.length ? `: ${errors.join('; ')}` : ''}`);
    const ready = await frame.evaluate(() => {
      const canvas = [...document.querySelectorAll('canvas')].some(el => el.width > 0 && el.height > 0 && el.getBoundingClientRect().width > 0);
      return canvas || !!document.querySelector('#app, #root, main')?.innerText.trim();
    });
    if (errors.length) throw new Error(errors.join('\n'));
    if (!ready) throw new Error('No canvas or nonempty game root inside the itch.io frame');
  } finally { await browser?.close(); await game.close(); await new Promise(done => host.close(done)); }
}

export async function readChannel(target, key, request = fetch) {
  const response = await request(`https://api.itch.io/wharf/channels?target=${encodeURIComponent(target)}`, {
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/vnd.itch.v2' }, signal: AbortSignal.timeout(20000),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.errors) throw new Error(`itch.io refused ${target}: ${body.errors?.join(', ') ?? `HTTP ${response.status}`}`);
  const channel = body.channels?.[CHANNEL];
  if (!channel?.upload) return null;
  return { upload: channel.upload.id, build: channel.head?.id ?? null, version: channel.head?.user_version ?? null };
}

// What visitors get. The API reports type "html" even while the page still plays another file, so only the page itself is proof.
export async function readPage(target, request = fetch) {
  const [account, game] = target.split('/');
  const origin = `https://${account}.itch.io/`;
  const response = await request(`${origin}${game}`, { cache: 'no-store', signal: AbortSignal.timeout(20000) });
  if (!response.ok) return { status: response.status };
  const html = await response.text();
  let [, upload, build] = html.match(/itch\.zone\/html\/(\d+)(?:-(\d+))?\//) ?? [];
  // itch.io unpacks a new build on the first visit and shows a loader meanwhile. Make that visit, so no player waits.
  const loading = !upload && html.includes('Loading game for the first time');
  const unpack = loading ? html.match(/"load_url":"([^"]+)"/)?.[1].replaceAll('\\/', '/') : null;
  if (unpack?.startsWith(origin)) {
    upload = unpack.match(/\/html_url\/(\d+)/)?.[1];
    // Unpacking goes on without us, the next look at the page tells the result.
    await request(unpack, { signal: AbortSignal.timeout(20000) }).catch(() => {});
  }
  return { status: response.status, upload: Number(upload) || null, build: Number(build) || null, loading };
}

export async function pushBuild({
  target, directory, butler, version, key, request = fetch, notice = console.log,
  run = args => execFileSync(butler, args, { stdio: 'inherit', env: { PATH: process.env.PATH, HOME: process.env.HOME, BUTLER_API_KEY: key } }),
  wait = ms => new Promise(done => setTimeout(done, ms)), attempts = 36,
}) {
  if (!version) throw new Error('Missing ITCH_VERSION');
  const before = await readChannel(target, key, request);
  // Without these checks a push could add a plain download next to the game, or update a file nobody plays.
  if (!before) throw new Error(`${target} has no ${CHANNEL} channel yet. Connect the page first, see "itch.io" in the game-publisher README`);
  let page;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await wait(5000);
    page = await readPage(target, request).catch(error => ({ status: error.message }));
    if (page.status === 200) break;
  }
  if (page.status !== 200) throw new Error(`Cannot check the page of ${target} (${typeof page.status === 'number' ? `HTTP ${page.status}` : page.status}), so nothing was uploaded. Re-run this job later`);
  if (page.upload !== before.upload) throw new Error(`The page of ${target} does not play its ${CHANNEL} channel. Tick "This file will be played in the browser" for that file on the edit page`);

  // A repeated run of the same commit has nothing to send, but still checks the page.
  const changed = before.version !== version;
  if (changed) run(['push', directory, `${target}:${CHANNEL}`, `--userversion=${version}`]);
  let state = 'the build is still processing';
  for (let attempt = 0; attempt < attempts; attempt++) {
    let now, live;
    try {
      now = await readChannel(target, key, request);
      if (now?.version === version) live = await readPage(target, request);
    } catch (error) { state = `the last check failed (${error.message})`; } // The upload is done, one failed request proves nothing.
    if (live) {
      if (live.status === 200 && live.upload === now.upload && live.build === now.build) return { changed, confirmed: true, ...now };
      // itch.io may refuse automated visitors. The upload itself is confirmed by the API.
      if (live.status === 403 || live.status === 429) {
        notice(`Warning: itch.io answered HTTP ${live.status}, so the public page was not checked`);
        return { changed, confirmed: false, ...now };
      }
      state = live.status !== 200 ? `the page answered HTTP ${live.status}` : live.loading ? 'the page is still loading it' : 'the page still plays another build';
    }
    await wait(5000);
  }
  throw new Error(`itch.io does not serve ${version} yet: ${state}. Check the edit page, then re-run this job`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [command, directory, extra] = process.argv.slice(2);
  if (command === 'prepare') {
    itchTarget(process.env.ITCH_GAME);
    const { files, total } = await packBuild(directory, extra);
    await smokeInFrame(extra);
    console.log(`itch.io package is playable in a frame: ${files} files, ${(total / 1e6).toFixed(2)} MB`);
  } else if (command === 'push') {
    const key = process.env.BUTLER_API_KEY;
    if (!key) throw new Error('Missing BUTLER_API_KEY (add the repository secret and call the workflow with secrets: inherit)');
    const target = itchTarget(process.env.ITCH_GAME);
    const result = await pushBuild({ target, directory, butler: extra, version: process.env.ITCH_VERSION, key });
    const url = `https://${ACCOUNT}.itch.io/${process.env.ITCH_GAME}`;
    const line = `${result.changed ? 'Published' : 'Already published'}: ${result.version} on ${url}${result.confirmed ? '' : ' (page not checked)'}`;
    console.log(line);
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
  } else throw new Error('Usage: itch.mjs prepare <build-dir> <package-dir> | push <package-dir> <butler>');
}
