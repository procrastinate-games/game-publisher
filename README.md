# game-publisher

Shared publishing for Games to Procrastinate To. Every game repository calls one reusable workflow instead of carrying its own copy of the pipeline and platform scripts.

On a push to `main` it validates `public/game.json`, installs, tests and builds the game, smoke-tests `dist/` in Chromium, deploys it to Cloudflare Workers as `pg-<repository-name>` and asks the portal (`pg-website`) to refresh. A `draft` game is checked but never published; a repository without `package.json` (a fresh template) only has its metadata checked.

## Use it in a game

`.github/workflows/publish.yml` in the game repository:

```yaml
name: Publish game
on:
  push:
    branches: [main]
  workflow_dispatch:
permissions:
  contents: read
jobs:
  publish:
    uses: procrastinate-games/game-publisher/.github/workflows/publish.yml@v7
    secrets: inherit
```

`secrets: inherit` passes the organization secrets `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and `PORTAL_DISPATCH_TOKEN`.

### Inputs

| Input | Default | Use |
| --- | --- | --- |
| `test-command` | `npm run test --if-present` | Game checks before the build. |
| `post-build-command` | empty | Game checks after the build, e.g. browser regressions against `dist/`. |
| `runs-on` | `ubuntu-latest` | Runner label. |
| `node-version` | `24` | Node.js for the game build. |
| `platform-ref` | `v7` | Ref of this repository's scripts. Keep it equal to the ref in `uses:`; change both only to test a branch. |

Example with game-specific checks:

```yaml
jobs:
  publish:
    uses: procrastinate-games/game-publisher/.github/workflows/publish.yml@v7
    secrets: inherit
    with:
      test-command: npm run test:unit
      post-build-command: npm run test:browser
```

Commands run as written in the calling repository; keep them in that repository's own workflow file.

## The game's side of the contract

- npm project; `npm ci` and `npm run build` work; the build writes the whole game to `dist/`, including `dist/game.json` copied from `public/game.json`.
- `public/game.json` passes [`scripts/schema.mjs`](scripts/schema.mjs); `slug` equals the repository name; `status` is `draft`, `published` or `hidden`.
- Optional `wrangler.jsonc` in the game. Without one, [`wrangler.default.jsonc`](wrangler.default.jsonc) is used. The Worker name always comes from the repository name.

Local check before pushing, from the game repository:

```bash
npx --yes github:procrastinate-games/game-publisher#v7
```

## Releasing changes

### Pilot branch `next`

While a platform change is being tested on staging, only the pilot game may follow the branch `next` instead of a tag: `uses: ...publish.yml@next` with `platform-ref: next` in its `publish.yml`. `next` contains `main` plus reviewed changes not yet released; it can be updated without a new tag. All other games stay on tags. When the pilot passes, cut one tag from `main` and move the pilot back to that tag. Do not point other games at `next`.

### Tags

Each game follows the version tag in its own `publish.yml`. Published tags are never moved. After a change lands on `main` and its tests pass, release the next version:

1. In the same change, set the `platform-ref` default in `.github/workflows/publish.yml` and the examples above to the new version.
2. Tag the merged commit: `git tag v<N> <commit> && git push origin v<N>`.
3. Move games one at a time by changing `@v<N-1>` to `@v<N>` in their `publish.yml`. To roll one game back, restore its previous version.

| Version | Change |
| --- | --- |
| `v7` | Filters cloud-save `localStorage` keys per game (default: keys containing `slug`; optional `cloudSaveKeys` exact/prefix list in `game.json`), keeping foreign keys out of snapshots and untouched during restore. |
| `v6` | After a cloud restore the snippet drops the game's own `localStorage` writes until the page reloads, so a save written during unload cannot overwrite the restored progress (found on staging: tiny-town-merge saves on unload). |
| `v5` | Cloud-save snapshots are sent at least every 45 s while a game keeps writing (games that autosave every few seconds never paused long enough for the 5 s debounce). |
| `v4` | Injects the `pg-save` v1 cloud-save snapshot snippet into `dist/index.html` unless `cloudSaves: false` in `game.json`. |
| `v3` | Stamps `dist/game.json` with `version`/`commit` and exports `VITE_GAME_VERSION`, `VITE_GAME_COMMIT`, `VITE_BUILD_DATE` before build/tests. |
| `v2` | Waits for authoritative DNS after connecting a new subdomain. |
| `v1` | Initial version. |

## Game addresses and discovery

New template games set `useCustomDomain: true` in public/game.json. After publishing the tested Worker artifact, the workflow attaches `https://<repository-name>.procrastinate.games/` to `pg-<repository-name>` in the existing active platform zone, verifies the homepage and identical metadata over HTTPS, then refreshes the portal. Cloudflare manages DNS and TLS. The existing Workers Scripts Write organization token is used; no tokens are exposed to game client code. Conflicting Worker bindings fail rather than being replaced. DNS or certificate errors fail publication verification and must be investigated before retrying.

When a domain is created or re-enabled, connection waits up to two minutes for every authoritative nameserver to return an IPv4 or IPv6 address, polling directly every two seconds before HTTPS verification uses the system resolver. This avoids caching an early negative DNS answer. A timeout fails publication with the hostname and wait limit. Domains with an existing enabled binding skip this wait; HTTPS verification still checks the deployed content and metadata.

The flag is optional for backwards compatibility: existing games without it keep their workers.dev origin and saves. Do not add it to existing games without an explicit migration decision. Workers.dev remains enabled for metadata discovery even when a custom domain is used. The portal derives allowed game addresses; arbitrary metadata URLs are ignored.

For the current game list use https://procrastinate.games/catalog-manifest.json, not a hand-maintained list in this repository.

## SEO contract

Before smoke testing, the shared workflow runs scripts/seo.mjs on the built artifact. It derives exact game titles/descriptions, canonical and social metadata, VideoGame JSON-LD, robots.txt, sitemap.xml and X-Robots-Tag from validated game.json. Published games are indexable; hidden games remain noindex and have an empty sitemap. Origins and saves never change. Game READMEs must link to https://procrastinate.games/ (central template policy); preserve this when rewriting documentation. No second publishing pipeline is required.

## Cloud saves

After `scripts/seo.mjs`, the shared workflow runs [`scripts/cloud-save.mjs`](scripts/cloud-save.mjs) to inject [`cloud-save/snippet.js`](cloud-save/snippet.js) as the first child of `<head>` in `dist/index.html` using the `pg-save` v1 `postMessage` protocol. When hosted inside an allowed portal parent (`https://procrastinate.games` or `https://staging.procrastinate.games`) in `cloud` mode, it wraps `Storage.prototype` (`setItem`, `removeItem`, `clear`) to send debounced `localStorage` snapshots (5 s after the last write, at most every 45 s while the game keeps writing, plus on `visibilitychange` hidden and `pagehide`) and applies `pg-save:restore` payloads with one reload; a `sessionStorage` flag blocks another restore only during the load right after a restore, so later loads in the same tab accept it again. After a restore it ignores the game's own `localStorage` writes until the reload, so an unload save cannot overwrite the restored progress. Only `setItem`, `removeItem` and `clear` are observed; property-style writes (`localStorage[key] = value`, used by LittleJS) are captured only by the next snapshot and are not blocked after a restore.

`scripts/cloud-save.mjs` bakes a per-game `localStorage` key filter into the injected snippet so foreign keys on the origin (for example from browser extensions) are never included in snapshots or hashes, are kept untouched on `restore()`, and are ignored if present in an older cloud payload. Calling `localStorage.clear()` from the game still triggers a snapshot.

- **Default rule** (when `cloudSaveKeys` is absent): only keys whose name contains the game's `slug` as a literal substring are synced (for example `circuit-runner-best`, `bee-rush:best:v1`, `pg:skyline-outlaws:save`, `happy-farm-rush-v1`).
- **Explicit `cloudSaveKeys`**: optional array of 1–20 strings (1–128 characters each) in `public/game.json`, where each entry is an exact key name or a non-empty prefix ending with a single `*` (for example `["missileCommand", "littlejs.global", "tiny-town-merge:*"]`). Open-source games with generic keys (such as LittleJS `missileCommand` and `littlejs.global`) must list them explicitly in `cloudSaveKeys`.

Outside the portal—when opened top-level (`window.parent === window`), embedded by an unapproved origin, put in `guest` mode, or if no `pg-save:mode` reply arrives within 3 seconds—the snippet stays passive, does not wrap `localStorage`, and sends no further messages. Games whose saves live in IndexedDB rather than `localStorage` (such as `voxel-frontier` and `tidewatch`) can opt out of injection by setting `"cloudSaves": false` in `public/game.json` (any `cloudSaveKeys` field is still validated by the schema and ignored during injection).
