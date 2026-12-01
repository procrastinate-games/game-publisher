import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isValidVersion, isValidCommit } from './schema.mjs';

async function readBuildMetadata({
  root = process.cwd(),
  commit = process.env.GITHUB_SHA,
  notice = console.log,
} = {}) {
  let version;
  try {
    version = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))?.version;
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  const resolvedVersion = isValidVersion(version) ? version : undefined;
  if (!resolvedVersion) notice('Notice: missing or invalid package.json version; omitting version.');
  const resolvedCommit = isValidCommit(commit) ? commit : undefined;
  if (!resolvedCommit) notice('Notice: missing or invalid GITHUB_SHA; omitting commit.');
  return { version: resolvedVersion, commit: resolvedCommit };
}

export async function exportBuildEnv({
  root = process.cwd(),
  commit = process.env.GITHUB_SHA,
  buildDate = new Date().toISOString().slice(0, 10),
  envFile = process.env.GITHUB_ENV,
  notice = console.log,
} = {}) {
  const { version, commit: resolvedCommit } = await readBuildMetadata({ root, commit, notice });
  const lines = [`VITE_BUILD_DATE=${buildDate}`];
  if (version) lines.push(`VITE_GAME_VERSION=${version}`);
  if (resolvedCommit) lines.push(`VITE_GAME_COMMIT=${resolvedCommit}`);
  if (envFile) await appendFile(envFile, lines.join('\n') + '\n');
  return lines;
}

export async function stampManifest({ root = process.cwd(), commit = process.env.GITHUB_SHA, notice = console.log } = {}) {
  const file = join(root, 'dist/game.json');
  const game = JSON.parse(await readFile(file, 'utf8'));
  const { version, commit: resolvedCommit } = await readBuildMetadata({ root, commit, notice });
  // Replace any stale copied values; package.json and GITHUB_SHA are authoritative.
  delete game.version;
  delete game.commit;
  if (version) game.version = version;
  if (resolvedCommit) game.commit = resolvedCommit;
  await writeFile(file, JSON.stringify(game, null, 2) + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.includes('--env')) await exportBuildEnv();
  else await stampManifest();
}
