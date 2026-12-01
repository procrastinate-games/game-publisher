import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isValidVersion, isValidCommit } from './schema.mjs';

export async function stampManifest({ root = process.cwd(), commit = process.env.GITHUB_SHA, notice = console.log } = {}) {
  const file = join(root, 'dist/game.json');
  const game = JSON.parse(await readFile(file, 'utf8'));
  let version;
  try {
    version = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))?.version;
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  // Replace any stale copied values; package.json and GITHUB_SHA are authoritative.
  delete game.version;
  delete game.commit;
  if (isValidVersion(version)) game.version = version;
  else notice('Notice: missing or invalid package.json version; omitting version.');
  if (isValidCommit(commit)) game.commit = commit;
  else notice('Notice: missing or invalid GITHUB_SHA; omitting commit.');
  await writeFile(file, JSON.stringify(game, null, 2) + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await stampManifest();
}
