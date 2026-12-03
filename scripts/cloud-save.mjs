// Inject the pg-save v1 snapshot snippet into built game HTML, never game source.
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { validateCloudSaveKeys } from './schema.mjs';

const SNIPPET_URL = new URL('../cloud-save/snippet.js', import.meta.url);
const DEFAULT_ORIGINS_LITERAL = '["https://procrastinate.games","https://staging.procrastinate.games"]';
const DEFAULT_KEYS_LITERAL = 'K=null';

function serializeJsLiteral(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function buildSnippet(rawSnippet, { allowedOrigins, keyRule }) {
  let code = rawSnippet;
  if (allowedOrigins !== undefined) {
    if (!Array.isArray(allowedOrigins) || allowedOrigins.some(origin => {
      try {
        const parsed = new URL(origin);
        return parsed.origin !== origin || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:');
      } catch {
        return true;
      }
    })) {
      throw new Error('allowedOrigins must be an array of http(s) origins');
    }
    if (!code.includes(DEFAULT_ORIGINS_LITERAL)) {
      throw new Error('Snippet allowed-origins marker not found');
    }
    code = code.replace(DEFAULT_ORIGINS_LITERAL, () => serializeJsLiteral(allowedOrigins));
  }
  if (!code.includes(DEFAULT_KEYS_LITERAL)) {
    throw new Error('Snippet key-filter marker not found');
  }
  return code.replace(DEFAULT_KEYS_LITERAL, () => `K=${serializeJsLiteral(keyRule)}`).trim();
}

export async function prepareCloudSave(root = 'dist', { allowedOrigins } = {}) {
  const manifest = JSON.parse(await readFile(resolve(root, 'game.json'), 'utf8'));
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('game.json must be an object');
  }
  if (manifest.cloudSaves !== undefined && typeof manifest.cloudSaves !== 'boolean') {
    throw new Error('Invalid cloudSaves');
  }
  const label = manifest.slug ?? root;
  if (manifest.cloudSaves === false) {
    console.log(`Cloud save skipped for ${label}: cloudSaves is false`);
    return { injected: false };
  }

  let keyRule;
  if (manifest.cloudSaveKeys !== undefined) {
    validateCloudSaveKeys(manifest.cloudSaveKeys);
    keyRule = manifest.cloudSaveKeys;
  } else {
    if (typeof manifest.slug !== 'string' || !manifest.slug) {
      throw new Error('game.json needs a slug or cloudSaveKeys');
    }
    keyRule = manifest.slug;
  }

  const indexPath = resolve(root, 'index.html');
  let html = await readFile(indexPath, 'utf8');
  if (!/<head\b[^>]*>/i.test(html) || !/<\/head>/i.test(html)) {
    throw new Error('Game HTML needs a head element');
  }
  if (/<script\b[^>]*\bdata-pg-save\s*=\s*["']?1["']?[^>]*>/i.test(html)) {
    console.log(`Cloud save already injected for ${label}`);
    return { injected: false };
  }

  const rawSnippet = await readFile(SNIPPET_URL, 'utf8');
  const code = buildSnippet(rawSnippet, { allowedOrigins, keyRule });
  if (/<\/script/i.test(code)) {
    throw new Error('Cloud save snippet must not contain </script');
  }

  const tag = `<script data-pg-save="1">${code}</script>\n`;
  // Keep <meta charset> first so the encoding stays inside the browser's 1024-byte prescan;
  // the snippet still runs before any other script in the head.
  const charsetFirst = /(<head\b[^>]*>\s*<meta\b[^>]*\bcharset\s*=[^>]*>)/i;
  html = charsetFirst.test(html)
    ? html.replace(charsetFirst, match => `${match}${tag}`)
    : html.replace(/<head\b[^>]*>/i, match => `${match}${tag}`);
  await writeFile(indexPath, html);
  console.log(`Cloud save injected for ${label}`);
  return { injected: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await prepareCloudSave();
}
