import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { stampManifest, exportBuildEnv } from '../scripts/stamp-manifest.mjs';

test('stamps only dist with package version and full GITHUB_SHA, replacing stale values', async () => {
  const root = await mkdtemp(join(tmpdir(), 'game-version-'));
  try {
    await mkdir(join(root, 'dist'));
    await mkdir(join(root, 'public'));
    const source = '{"slug":"sample","version":"9.9.9","commit":"stale","title":"Sample"}\n';
    await writeFile(join(root, 'public/game.json'), source);
    await writeFile(join(root, 'dist/game.json'), source);
    const packageFile = '{"version":"1.2.3-rc.1+build.007"}\n';
    await writeFile(join(root, 'package.json'), packageFile);
    const notices = [];
    const commit = 'abcdef0123'.repeat(4);
    await stampManifest({ root, commit, notice: (message) => notices.push(message) });
    const readManifest = async () => JSON.parse(await readFile(join(root, 'dist/game.json'), 'utf8'));
    assert.deepEqual(await readManifest(), { slug: 'sample', title: 'Sample', version: '1.2.3-rc.1+build.007', commit });
    assert.deepEqual(notices, []);
    const stamped = await readFile(join(root, 'dist/game.json'), 'utf8');
    execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/stamp-manifest.mjs', import.meta.url))], { cwd: root, env: { GITHUB_SHA: commit } });
    assert.equal(await readFile(join(root, 'dist/game.json'), 'utf8'), stamped);
    assert.equal(await readFile(join(root, 'package.json'), 'utf8'), packageFile);

    // Missing/invalid versions never stop a publish and cannot retain stale metadata.
    for (const contents of [null, '{}', '{"version":null}', '{"version":123}', '{"version":"v1.2.3"}', '{"version":"1.2.3-01"}', '{']) {
      if (contents === null) await rm(join(root, 'package.json'));
      else await writeFile(join(root, 'package.json'), contents);
      await stampManifest({ root, commit, notice: (message) => notices.push(message) });
      assert.deepEqual(await readManifest(), { slug: 'sample', title: 'Sample', commit });
      assert.match(notices.at(-1), /omitting version/);
    }
    assert.equal(notices.length, 7);
    for (const commit of ['', 'short', 'x'.repeat(40)]) {
      await stampManifest({ root, commit, notice: (message) => notices.push(message) });
      assert.equal(Object.hasOwn(await readManifest(), 'commit'), false);
      assert.match(notices.at(-1), /omitting commit/);
    }
    assert.equal(await readFile(join(root, 'public/game.json'), 'utf8'), source);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('workflow stamps the built artifact before validation and subsequent publishing checks', async () => {
  const workflow = await readFile(new URL('../.github/workflows/publish.yml', import.meta.url), 'utf8');
  const exportEnv = workflow.indexOf('node "$PLATFORM/scripts/stamp-manifest.mjs" --env');
  const stamp = workflow.indexOf('node "$PLATFORM/scripts/stamp-manifest.mjs"\n');
  assert.ok(exportEnv > 0 && exportEnv < workflow.indexOf('run: npm run build'));
  assert.ok(workflow.indexOf('run: npm run build') < stamp);
  assert.ok(stamp < workflow.indexOf('- name: Validate built metadata'));
  assert.match(workflow, /name: Stamp published version and commit\n\s+if: steps.manifest.outputs.publish == 'true'/);
  assert.match(workflow, /platform-ref:[\s\S]*default: v6/);
});

test('exportBuildEnv writes VITE_GAME_VERSION, VITE_GAME_COMMIT, and VITE_BUILD_DATE', async () => {
  const root = await mkdtemp(join(tmpdir(), 'game-env-'));
  try {
    const envFile = join(root, 'github.env');
    await writeFile(join(root, 'package.json'), '{"version":"1.3.0"}\n');
    const commit = 'a8f3c21' + '0'.repeat(33);
    await exportBuildEnv({ root, commit, buildDate: '2026-12-02', envFile });
    assert.equal(
      await readFile(envFile, 'utf8'),
      `VITE_BUILD_DATE=2026-12-02\nVITE_GAME_VERSION=1.3.0\nVITE_GAME_COMMIT=${commit}\n`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
