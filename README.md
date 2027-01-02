# game-publisher

Shared publishing for Games to Procrastinate To. Every game repository calls one reusable workflow instead of carrying its own copy of the pipeline and platform scripts.

On a push to `main` it validates `public/game.json`, installs, tests and builds the game, smoke-tests `dist/` in Chromium, deploys it to Cloudflare Workers as `pg-<repository-name>` and asks the portal (`pg-website`) to refresh. A `draft` game is checked but never published; a repository without `package.json` (a fresh template) only has its metadata checked.

## Case study: fix cloud saves without republishing every game

![Before v8, rebuild and deploy each affected game. After v8, deploy the portal once.](docs/cloud-save-deploys.svg)

**Before v8:** The publishing workflow bundled a copy of the cloud-save script into each game. A fix to that shared script meant rebuilding and redeploying each affected game.

**After v8:** The workflow ships a small loader instead. When a game is embedded on the portal, the loader fetches the shared cloud-save script from that portal at runtime.

The move to v8 required a one-time republish to install the loader. After that, a fix to the shared script can ship in one portal deploy, without rebuilding the games. Changes to a game or the loader itself still go through the game publishing workflow.

[Release v8](https://github.com/procrastinate-games/game-publisher/releases/tag/v8) · [Implementation details](#cloud-saves)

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
    uses: procrastinate-games/game-publisher/.github/workflows/publish.yml@v9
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
| `platform-ref` | `v9` | Ref of this repository's scripts. Keep it equal to the ref in `uses:`; change both only to test a branch. |
| `itch-game` | empty | Last part of the game's itch.io address. Set it to release on itch.io too, see [itch.io](#itchio). |
| `itch-build-command` | empty | Separate itch.io build, when the page needs its own layout. Empty reuses `dist/`. |
| `itch-dir` | `dist` | Directory written by `itch-build-command`. |

Example with game-specific checks:

```yaml
jobs:
  publish:
    uses: procrastinate-games/game-publisher/.github/workflows/publish.yml@v9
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
npx --yes github:procrastinate-games/game-publisher#v9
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
| `v9` | Optional second release channel: games with `itch-game` also update their itch.io page from the same push. Games with their own `cloudflare.config.ts` also get a non-publishing check by the pinned Cloudflare CLI. Everything else behaves as in `v8`. |
| `v8` | Replaces the baked-in cloud-save snippet with a tiny inline loader in `dist/index.html` that loads `<portal-origin>/pg-save/v1.js` when embedded by an allowed portal origin; cloud-save fixes now ship with portal deploys without republishing games. |
| `v7` | Filters cloud-save `localStorage` keys per game (default: keys containing `slug`; optional `cloudSaveKeys` exact/prefix list in `game.json`), keeping foreign keys out of snapshots and untouched during restore. |
| `v6` | After a cloud restore the snippet drops the game's own `localStorage` writes until the page reloads, so a save written during unload cannot overwrite the restored progress (found on staging: tiny-town-merge saves on unload). |
| `v5` | Cloud-save snapshots are sent at least every 45 s while a game keeps writing (games that autosave every few seconds never paused long enough for the 5 s debounce). |
| `v4` | Injects the `pg-save` v1 cloud-save snapshot snippet into `dist/index.html` unless `cloudSaves: false` in `game.json`. |
| `v3` | Stamps `dist/game.json` with `version`/`commit` and exports `VITE_GAME_VERSION`, `VITE_GAME_COMMIT`, `VITE_BUILD_DATE` before build/tests. |
| `v2` | Waits for authoritative DNS after connecting a new subdomain. |
| `v1` | Initial version. |

## itch.io

With `itch-game` set, a push to `main` releases the same commit on the portal and on `https://gamestoprocrastinateto.itch.io/<itch-game>`. The `publish` job packs the build without catalog files, rejects anything itch.io cannot serve (root-relative addresses, LFS pointers, size limits) and plays it in a cross-origin iframe before either channel is updated. A separate `itch` job then uploads it with the official [butler](https://itch.io/docs/butler/) and waits until the new version is live. That job can be re-run alone if itch.io is down. Re-run only the newest release: an old one stops as outdated, and if a newer `itch` job was waiting, GitHub cancels it and it needs a re-run too. `hidden` and `draft` games are never sent.

```yaml
    with:
      itch-game: bee-rush
      itch-build-command: sh scripts/build-itch.sh
      itch-dir: work/itch-io/game
```

itch.io has no API for creating or editing pages, so connect each game once:

1. Create its page by hand: text, cover, screenshots, AI disclosure. itch.io forbids mass-created pages, so add games one at a time.
2. Push the first build from a trusted machine: `butler push --hidden <package> gamestoprocrastinateto/<itch-game>:html5`. The page keeps playing its current file.
3. Open the edit page and save it once: until then a hidden browser file shows no checkboxes. Then in one save untick "This file will be played in the browser" on the old ZIP and hide it, unhide the new file and tick it. Reload and check that text, frame size and theme are unchanged.
4. Add the `BUTLER_API_KEY` secret to the game repository and `itch-game` to its `publish.yml`.
5. Push to `main`. Open the public page as a guest and play the game on both channels. Then keep a copy of the old hidden ZIP and delete it on the edit page.

Silk Rook, Prism Post and Bee Rush have released this way since 2 January 2027. Their `itch` job takes about half a minute.

Nothing is uploaded if the channel is missing, the page plays another file or the page cannot be checked, so an unfinished page never receives a stray download. Success means the public page serves the new build number.

## Game addresses and discovery

New template games set `useCustomDomain: true` in public/game.json. After publishing the tested Worker artifact, the workflow attaches `https://<repository-name>.procrastinate.games/` to `pg-<repository-name>` in the existing active platform zone, verifies the homepage and identical metadata over HTTPS, then refreshes the portal. Cloudflare manages DNS and TLS. The existing Workers Scripts Write organization token is used; no tokens are exposed to game client code. Conflicting Worker bindings fail rather than being replaced. DNS or certificate errors fail publication verification and must be investigated before retrying.

When a domain is created or re-enabled, connection waits up to two minutes for every authoritative nameserver to return an IPv4 or IPv6 address, polling directly every two seconds before HTTPS verification uses the system resolver. This avoids caching an early negative DNS answer. A timeout fails publication with the hostname and wait limit. Domains with an existing enabled binding skip this wait; HTTPS verification still checks the deployed content and metadata.

The flag is optional for backwards compatibility: existing games without it keep their workers.dev origin and saves. Do not add it to existing games without an explicit migration decision. Workers.dev remains enabled for metadata discovery even when a custom domain is used. The portal derives allowed game addresses; arbitrary metadata URLs are ignored.

For the current game list use https://procrastinate.games/catalog-manifest.json, not a hand-maintained list in this repository.

## SEO contract

Before smoke testing, the shared workflow runs scripts/seo.mjs on the built artifact. It derives exact game titles/descriptions, canonical and social metadata, VideoGame JSON-LD, robots.txt, sitemap.xml and X-Robots-Tag from validated game.json. Published games are indexable; hidden games remain noindex and have an empty sitemap. Origins and saves never change. Game READMEs must link to https://procrastinate.games/ (central template policy); preserve this when rewriting documentation. No second publishing pipeline is required.

## Cloud saves

After `scripts/seo.mjs`, the shared workflow runs [`scripts/cloud-save.mjs`](scripts/cloud-save.mjs) to inject a tiny ES5 inline loader (`<script data-pg-save="1">`) into `dist/index.html` right after a leading `<meta charset>` (or first in `<head>`). The loader sets a read-only `window.__pgSaveLoader = 1` marker and never touches storage itself.

When opened top-level (`window.parent === window`) or embedded by an unapproved origin, the loader does nothing and requests no external script. When embedded by an allowed portal origin (`https://procrastinate.games` or `https://staging.procrastinate.games`, determined from `location.ancestorOrigins[0]` with `new URL(document.referrer).origin` as fallback), it appends `<script async src="<origin>/pg-save/v1.js" data-pg-save-keys="<JSON rule>">` to `<head>` (or `document.documentElement`).

The portal-served script itself lives in `pg-website` at `public/pg-save/v1.js` and implements the `pg-save` v1 `postMessage` snapshot/restore protocol. Because games load it at runtime from the embedding portal origin, fixes and updates to the cloud-save script ship directly with portal deploys—tested on `https://staging.procrastinate.games` first—without rebuilding or republishing games.

`scripts/cloud-save.mjs` bakes the per-game `localStorage` key filter rule as a JSON string literal into the loader (`data-pg-save-keys`):

- **Default rule** (when `cloudSaveKeys` is absent): the game's `slug` string (only keys whose name contains `slug` as a literal substring are synced, for example `circuit-runner-best`, `bee-rush:best:v1`, `pg:skyline-outlaws:save`, `happy-farm-rush-v1`).
- **Explicit `cloudSaveKeys`**: optional array of 1–20 strings (1–128 characters each) in `public/game.json`, where each entry is an exact key name or a non-empty prefix ending with a single `*` (for example `["missileCommand", "littlejs.global", "tiny-town-merge:*"]`). Open-source games with generic keys (such as LittleJS `missileCommand` and `littlejs.global`) must list them explicitly in `cloudSaveKeys`.

Games whose saves live in IndexedDB rather than `localStorage` (such as `voxel-frontier` and `tidewatch`) can opt out of loader injection by setting `"cloudSaves": false` in `public/game.json` (any `cloudSaveKeys` field is still validated by the schema and ignored during injection).

## Cloudflare CLI

The shared workflow uses pinned cf 1.4.0 for a non-publishing check of dist when a game supplies cloudflare.config.ts. Run this after the final metadata, SEO and save-loader changes. Use Node 22.19 or later. Preserve the existing smoke, freshness and live checks. Wrangler still publishes with --keep-vars while the equivalent preservation of remote variables is unverified. Older callers retain the platform fallback. Release this workflow under a separately approved platform version before changing any caller pin.
