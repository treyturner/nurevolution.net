# Development and contribution

Run commands from the repository root. This guide contains setup, verification, architecture, and dependency-maintenance details. See the [documentation index](README.md), [current status](STATUS.md), and [roadmap](../ROADMAP.md) for context. Historical milestone records retain the tool versions and outcomes of their original runs.

## Setup

Use Node.js **24.21.0** from `mise.toml` and `.node-version`, pnpm **12.3.4** from `package.json`, and Python **3.14.4** from `.python-version`. Python runs the existing M0 audit unit tests using only its standard library; no pip dependencies are needed. The repository's mise configuration selects Node without changing other projects' defaults:

```sh
mise install
mise exec -- corepack enable
mise exec -- pnpm install --frozen-lockfile
mise exec -- pnpm exec playwright install --with-deps chromium firefox webkit
mise exec -- pnpm verify
```

With [mise shell activation](https://mise.jdx.dev/cli/activate.html) or its shims already configured, the ordinary `node` and `pnpm` commands below use the project pin. Otherwise prefix them with `mise exec --`. Python remains separately pinned; mise does not replace the system Python used by host services. CI reads `.node-version` with `setup-node`, and the application image uses its pinned Node base image. Neither depends on an interactive shell.

Browser installation is a one-time environment setup step; repeat it after changing Playwright versions. Linux system dependency installation may need elevated privileges. If Corepack shims are unavailable on your PATH, invoke pnpm as `corepack pnpm`, or install shims in a writable directory with `corepack enable --install-directory <directory>` and add that directory to PATH.

Ordinary application verification needs no private migration source, live production feed, or deployment credentials. Dependency/browser installation uses the network; Docker is required for delivery checks. Dependencies are pinned exactly and `pnpm-lock.yaml` is the installation source of truth. Do not replace it with a different package manager's lockfile.

The version marker in `.nuxtrc` records the completed Nuxt test-utils setup so verification does not create a setup file or launch its installer. Keep it aligned when intentionally upgrading test-utils.

## Development and commands

In development, the player loads artwork and MP3s through same-origin `/__dev/assets/` URLs. The server searches the worktree for originals whose filename, byte length, and SHA-256 match the public catalog. Tracked files, untracked files, and ignored media under `.local/` are all eligible; there is no need to upload media or commit large originals before previewing an episode. The file index refreshes after one second, and changed files are reverified. Keep originals anywhere inside this worktree, preserving their original filenames. Symlinks, credentials, Git internals, dependencies, and build outputs are excluded.

When an artwork original is absent, development uses its committed feed JPEG. Audio absent from the worktree redirects to its canonical media URL so the older archive remains playable without a complete local audio collection. Explicit `NUXT_PUBLIC_WEB_ORIGIN` and `NUXT_PUBLIC_MEDIA_ORIGIN` overrides still take precedence. The dev routes support HEAD and byte-range seeking and are disabled in production builds; canonical API metadata and RSS URLs remain unchanged. Browser assets in `public/` are served from the worktree as usual, including untracked files.

```sh
mise exec -- pnpm dev
```

The development command always listens on `0.0.0.0:3001`. Open `http://localhost:3001` locally. In the Coder workspace, use the same command and the authenticated [preview URL](https://3001--main--dev--treyturner.coder.treyturner.info/). If port 3001 is already occupied, startup fails with a message to reuse or stop the existing server instead of selecting another port. Vue and CSS edits update through HMR; changes to project configuration may restart the development server. Stop it with Ctrl-C. The development server allows `.coder.treyturner.info`; keep authentication enabled. The archive restores its locally saved episode/position within 24 hours of the last document visit, always paused; otherwise it selects the latest episode. Direct episode URLs take precedence. Mobile uses Episodes/Tracklist tabs.

| Command                                               | Behavior                                                                                                                                                                                              |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm prepare`                                        | Generate Nuxt types and ESLint configuration; also runs during installation.                                                                                                                          |
| `pnpm dev`                                            | Start the Nuxt development server on fixed port 3001, accessible through the authenticated Coder preview URL.                                                                                         |
| `pnpm format`                                         | Rewrite maintained files with Prettier; review documentation changes.                                                                                                                                 |
| `pnpm format:check`                                   | Check formatting without edits.                                                                                                                                                                       |
| `pnpm lint`                                           | Check source, tests, and tooling with Nuxt ESLint.                                                                                                                                                    |
| `pnpm typecheck`                                      | Strict Nuxt checks plus explicit test, fixture, and tooling checks.                                                                                                                                   |
| `pnpm test`                                           | Run Node unit tests and Nuxt runtime tests once.                                                                                                                                                      |
| `pnpm test:migration`                                 | Run the deterministic M0 audit unit tests without private source access.                                                                                                                              |
| `pnpm check:migration`                                | Validate the public M0 inventory and legacy URL map; exit 2 means valid artifacts contain documented blockers.                                                                                        |
| `pnpm import:wordpress`                               | Dry-run the frozen WordPress import; `--write` creates missing files; `--check` compares without edits.                                                                                               |
| `pnpm check:content`                                  | Validate authoring, references, safe descriptions, publication rules, and protected historical fields.                                                                                                |
| `pnpm check:thumbnails`                               | Validate the complete committed thumbnail set without original media or network access.                                                                                                               |
| `pnpm generate:thumbnails --uploads <directory>`      | Regenerate small list thumbnails from verified original artwork; commit the results with content changes.                                                                                             |
| `pnpm check:episode-artwork`                          | Validate committed feed JPEGs and their provenance manifest offline, including complete coverage and retained public paths.                                                                           |
| `pnpm generate:episode-artwork --uploads <directory>` | Generate feed-compatible JPEGs from hash-verified originals; commit images and the manifest together.                                                                                                 |
| `pnpm check:playback`                                 | Validate committed playback indexes against the canonical assets.                                                                                                                                     |
| `pnpm check:feed`                                     | Generate and independently parse the complete RSS, checking canonical fields and all protected historical identities without network or media access.                                                 |
| `pnpm test:coverage`                                  | Run those tests and enforce coverage thresholds.                                                                                                                                                      |
| `pnpm build`                                          | Validate content, thumbnails, feed artwork, RSS, and playback indexes, then produce the portable SSR Node application in `.output/`.                                                                  |
| `pnpm build:fixture`                                  | Build the independent test-only media application.                                                                                                                                                    |
| `pnpm test:e2e`                                       | Build the media fixture and run all browser projects; requires a current normal production build.                                                                                                     |
| `pnpm verify`                                         | Run preparation, formatting, lint, types, migration/operations tests, coverage, content/feed/artwork/playback validation, production builds, browser tests, and Docker delivery, stopping on failure. |

The canonical local and CI gate is **`pnpm verify`**, including local Docker integration tests (`pnpm test:delivery`). Use the workspace's configured Docker socket; test HTTP access through published container ports is a separate requirement. See [Docker socket and test HTTP setup](#release-and-host-contracts) before setting an address override. The gate prepares its generated prerequisites and builds both applications without a hand-started server. It does not install dependencies, rewrite maintained files, accept snapshots, or contact the legacy site.

`pnpm test:operations`, also included in that gate, checks the Python host credential helpers and Discord notifier without cloud credentials or network access. The Docker delivery checks validate the Cloudflare account-token format and certificate automation before application routes exist, using an offline local CA.

For focused work:

```sh
pnpm exec vitest run --project unit
pnpm exec vitest run --project nuxt
pnpm build
pnpm build:fixture
pnpm exec playwright test --project chromium
```

Run the normal production build locally with `node .output/server/index.mjs`. This validates the portable Node target; it is separate from live deployment and release acceptance.

## Application and test boundaries

- `app/` contains the SSR archive, request-scoped navigation model, persistent player session, mobile tabs, and audio adapter/controller.
- `content/` holds 55 episode records, 156 assets, show metadata, legacy URL mappings, and deterministic import provenance. See [editing and reconciliation](CONTENT.md).
- `shared/content/` defines strict schemas and pure public selection/projections. `server/content/` validates and loads the catalog; `server/api/` exposes show, episode summaries, and detail. Nitro packages the archive as server assets, independent of the production working directory.
- `tools/content/` imports only frozen public M0 inputs plus the Praxis evidence. The default import is a dry run; explicit writes create missing files without overwriting existing ones. Ordinary validation permits later editorial changes and protects historical subscriber identity.
- `tools/migration/` contains the standard-library audit command and tests. The shared gate runs both its unit tests and the public artifact check; feed capture, database export, and source reconciliation remain explicit private-workspace operations.
- `test/unit/` tests adapter behavior in Node with controlled media events and promises.
- `test/nuxt/` mounts the real application and shell through Nuxt test utilities and happy-dom.
- `test/e2e/` checks production SSR/hydration, unknown-route status, keyboard focus, narrow-screen text scaling, fixture isolation, and real browser media behavior.
- `test/fixtures/media-app/` is a separate Nuxt app importing the production adapter, player/list components, and download handler. Its routes and media fixtures must return 404 in the normal production app.

`createAudioAdapter(element)` accepts an existing `HTMLAudioElement` or the narrow `AudioPort` interface. `load(url)` sets and loads a source without invoking play. `play()` returns the native promise, including rejection; `pause()` pauses. `subscribe()` returns an unsubscribe function. Disposal pauses and removes only the adapter's listeners, and is idempotent. Operations after disposal throw synchronously; create a new adapter to start a new lifecycle. Imports and construction never create browser globals or playback state. The adapter also exposes the native media snapshot needed by the player controller. Custom seek/volume controls, local restoration, interactive tracks, and automatic advancement down the displayed episode list share that session. See the [player guide](PLAYER.md) for selection, retry, and download behavior.

The committed audio fixture is an original, deterministic two-second, mono, 22,050 Hz, 16-bit PCM WAV containing a quiet 440 Hz tone, generated with `node tools/generate-audio-fixture.mjs`. No recording or third-party licensed asset is used. The fixture is muted in browser tests. Its provenance is also recorded [alongside the fixture](../test/fixtures/media-app/README.md). M4 adds a small original MP3 fixture for the production player and attachment-download tests. These tests establish application/browser integration, not historical MP3 delivery or physical-device compatibility.

## M8 development and acceptance

Timestamp-link parsing and Media Session integration live in `app/services/`, with the existing player and route transaction remaining the state owners. Browser compatibility settings are shared by the archive and media fixture. Feature-removal tests exercise fallbacks; current headless WebKit does not emulate Safari 14.3. Test that device against a production build, not only the HMR server. Keep a separate immutable copy of `.output` for an owner preview while rebuilding or running the gate in the working tree.

Episode feed artwork is generated explicitly from verified originals. Builds and CI only check committed JPEGs and `tools/content/episode-artwork-manifest.json`, without fetching original images. Follow [content authoring](CONTENT.md#m8-episode-feed-artwork-and-chapters) for generation and retention. The shared chapter serializer feeds both the public chapter endpoint and the RSS version hint. Follow the [two-release rollout order](FEED-VALIDATION.md#m8-resource-support-and-rollout) before any authorized production promotion.

Timestamp links use the current browser origin, including its scheme, hostname, and port, so links copied in a workspace preview reopen that preview directly. RSS resource URLs retain the canonical production origin. A preview's canonical RSS chapter/artwork references do not make undeployed production resources available. Actual podcast-client acceptance is separate from the automated resource checks and remains pending until those resources are reachable by the client. Do not change the canonical feed identity to make a preview subscription work.

The [M8 evidence record](milestones/evidence/M08-local-verification.json) records local gates, historical Safari-only review, the consolidated PR, observed iPad behavior, and outstanding physical/UI/client acceptance. The milestone remains open, and this work does not authorize deployment.

## Release and host contracts

Use the Node pin from Setup for the application image and deployment helper. Delivery verification checks the running container against that pin. The bootstrap verifies the helper runtime at the absolute path recorded in node-runtime.json.

`pnpm verify` ends with the local Docker integration suite, `pnpm test:delivery`. The suite builds the application image from the already tested `.output`, builds Caddy 2.11.4 with the pinned Cloudflare module, exercises them with tiny original fixtures, and exports the exact images plus metadata in `.local/delivery/artifacts/`. It removes its temporary containers, network, and fixture volume afterward. The check runs locally without cloud credentials. The 384 MiB container limit applies to this test only.

Use the workspace's preconfigured Docker CLI connection through its mounted Unix socket. Run `docker info` to verify daemon access. Inspect the Docker context and any `DOCKER_HOST` or `DOCKER_CONTEXT` override if it fails. Socket paths depend on the workspace. The tests use this connection to build images and manage their temporary containers. The delivery runner copies fixtures through isolated Docker volumes, so the daemon need not share workspace paths. Do not use the public droplet as an ordinary CI Docker daemon.

HTTP access to the test containers is separate from Docker socket access. The runner publishes ephemeral ports on `127.0.0.1` by default and sends HTTP/browser requests to them from the workspace. Leave `NUREVOLUTION_DOCKER_ADDRESS` unset when those ports are reachable at the workspace's localhost. If the Docker daemon runs in a separate network namespace, set that variable to a verified IPv4 interface on the Docker host that the workspace can reach. The runner uses it both to bind the temporary published ports and to construct test HTTP URLs. It does not select the Docker daemon or enable a TCP Docker API.

Resolve and verify the address for the current workspace instead of copying a private IP from a previous run. In workspaces with a Docker service named `docker`, `getent ahostsv4 docker` shows its current IPv4 address. Confirm that service hosts the daemon exposed by the socket before using it. Private IPs can identify unrelated containers on other networks. Historical verification records retain the addresses used for those runs.

## Coverage and browser execution

Vitest includes every executable `app/**/*.{ts,vue}`, `shared/**/*.ts`, `server/**/*.ts`, and `tools/content/**/*.ts`, and `tools/deploy/**/*.ts` file, including unimported files. Only declaration files are excluded within those source patterns. Tests, generated output, dependencies, and declarative project configuration are outside the production-source patterns. No application subsystem is excluded. Python migration tooling is tested by `test:migration` separately from V8 application coverage. Generated migration reports/manifests retain the audit tool’s canonical formatting and are excluded from Prettier; maintained documentation remains checked.

Coverage thresholds are **95% statements, lines, and functions; 90% branches**, with automatic threshold updates disabled. Reports appear in `coverage/index.html` and `coverage/lcov.info` as well as the terminal. Add meaningful behavioral tests as code grows; do not lower thresholds to make a gate pass.

Playwright runs Chromium, Firefox, and WebKit against the built Node application on `127.0.0.1:3100`, isolated media app on `127.0.0.1:3101`, and a second application instance with development delivery origins on `127.0.0.1:3102`. Override these with `NUREVOLUTION_TEST_PORT`, `NUREVOLUTION_MEDIA_TEST_PORT`, and `NUREVOLUTION_DEV_TEST_PORT`. Playwright owns all three servers, stops them after testing, and fails if a port is already occupied. Local runs use two workers; CI uses one. Neither retries automatically. Media assertions wait for state/events rather than fixed sleeps.

The browser report is `playwright-report/index.html`; failed tests retain screenshots and traces under `test-results/`. Inspect with `pnpm exec playwright show-report` or `pnpm exec playwright show-trace <trace.zip>`.

## Dependency choices and CI

The pinned Nuxt 4.5.2, Vue 3.5.43, and Vue Router 5.3.1 set uses standard SSR and Nitro's Node server preset. TypeScript 6.0.3 is within the selected ESLint parser's supported range. Vitest 4.1.11 uses `@nuxt/test-utils` 4.3.2 and the matching V8 coverage provider. Direct versions and their rationale are recorded in the [M1 toolchain contract](milestones/M01-foundation-and-verification.md#toolchain-and-dependency-contract).

`pnpm-workspace.yaml` allows only the version-specific `esbuild@0.28.2` and `unrs-resolver@1.12.2` installation scripts to prepare their platform binaries. It supplies `cac@6.7.14` through `@nuxt/cli@3.37.0` to `@bomb.sh/tab@0.0.19`, whose optional peer requires `^6.7.14`; other tooling requires cac 7. This preserves the declared peer range without changing unrelated consumers or ignoring conflicts. Reassess this narrow extension when upgrading that package.

The [Verify workflow](../.github/workflows/verify.yml) runs on pull requests and pushes to `main`. A small `changes` job compares the complete PR diff from its merge base or the push's before/after commits. If every changed path ends in `.md`, the existing `verify` check runs only Markdown formatting with the exact Prettier version declared in `package.json`, using `pnpm dlx` without installing the application dependencies. This honors the repository's Prettier configuration and ignore rules. The expensive jobs and image/release publication are skipped at job or step level, so Markdown-only PRs still report a passing or failing formatting result. CodeQL retains its independent triggers.

Any non-Markdown change runs full verification, including workflow/configuration changes and JSON under `docs/` that supplies migration inputs or test evidence. Both paths of renames are considered; unavailable or empty diffs default to full verification. The `verify` check also fails if scope detection fails. Full verification uses Ubuntu 24.04, the declared Node/Python runtimes, a frozen installation, all three browsers, and exactly `pnpm verify`. Actions are pinned to verified commit SHAs, verification permissions are read-only, and available coverage/browser artifacts are retained for 14 days. PR verification needs no deployment secrets. After successful full main verification, a separate job publishes the exact tested application/Caddy images; the completed successful main push run automatically triggers production promotion using that exact release artifact and environment-scoped credentials. Markdown-only runs do not publish or deploy. Automatic promotion skips superseded commits, and manual promotion remains available; see [deployment behavior](#automatic-and-manual-promotion). Separate Verify jobs also audit playback indexing, container image identity, temporary Headscale clients, and Headscale backup/restore tooling. A local successful run is separate evidence from an actual remote Actions run.

[Dependabot](../.github/dependabot.yml) checks npm dependencies (including the pnpm lockfile) and SHA-pinned GitHub Actions every Monday at 09:00 UTC. It allows up to three open npm version-update PRs and one Actions version-update PR. Minor/patch npm updates share a group; Nuxt/Vue and Vitest major updates each have their own group to keep related packages together, while other majors remain individual PRs. All Actions version updates share one group. Security updates have a separate group per ecosystem and are not held to the weekly version-update schedule or its PR limits; The owner confirmed Dependabot security alerts enabled on 2026-09-18. Automatic security-update PRs additionally require their repository setting; enabling alerts alone does not confirm that setting. Nothing auto-merges.

Node type-definition major updates are ignored until the declared Node runtime is deliberately upgraded. Dependency PRs must preserve the pinned toolchain and frozen installation; check the version-specific build-script approvals and `cac` extension in `pnpm-workspace.yaml` when their packages change. Container/runtime upgrades remain coordinated manual changes because their versions also appear in deployment policy, image digests, and verification fixtures. Python operational tools use the standard library. The offline [virtual playback indexer](operations/virtual-playback.md) separately pins PyAV and requires a complete audio audit when its muxer version changes.

[CodeQL](../.github/workflows/codeql.yml) scans GitHub Actions, JavaScript/TypeScript (including Vue), and Python on PRs targeting `main`, pushes to `main`, Sundays at 12:20 UTC, and manual dispatch. Each language runs independently with the default query suite and no application build or dependency installation. Only the analysis job receives permission to upload security results; it needs no deployment secrets. This workflow uses **advanced setup**: keep CodeQL default setup disabled in repository settings so it does not conflict with workflow uploads. These workflows are on `main`; their schedules are active, subject to GitHub schedule availability and inactivity rules.

## Release identity and provenance

Use Docker’s containerd image store. The `imageId` and `caddyImageId` release fields mean the SHA-256 of the original Linux/amd64 image configuration bytes, which bind the runtime configuration and filesystem layer digests. Docker's displayed `Id` can instead identify a manifest and is not a portable comparison. Verification reads the configuration from the tested export. Publication checks the loaded image the same way. The host checks the actual local image configuration, the exact registry reference, and the application's source label. The shared edge is checked using its running container's actual image reference, with the existing binary/build-policy fallback for an independently rebuilt edge.

The identity check streams one Linux/amd64 image at a time through Docker’s platform-specific save and tar. Reserve disk space for one uncompressed image on the release filesystem. Use a private directory on disk and remove the export on every exit. The CI identity job exercises save, load, push and pull before publication.

The release bundle contains `release.json`, `manifest.json`, `configuration.json`, `deploy.mjs`, `renderer.sha256`, and delivery evidence. Release records bind the source SHA, successful verification URL, both image IDs/digests, and exact manifest/configuration hashes. Configuration binds the Compose template, complete `deploy.mjs` executable hash, and renderer/Caddy build fingerprints. The deployment tool is bundled before configuration hashing. Publication and release verification reject changed executable bytes. The host deployment record retains the accepted operator profile with a hash of its canonical JSON, plus a separate rendered edge configuration hash, because hostnames and measured resource limits belong to the environment. Recovery acceptance uses that saved profile's website and media origins even if the next deployment changes them.

PR jobs have no cloud secrets or publication privileges. The publisher runs only after a successful trusted main push, loads the tested archives, verifies image IDs, and pushes without rebuilding. Release artifacts are retained for 90 days. Keep current/previous bundles on the host and in the independent backup before artifacts expire. Retain their GHCR images. Missing/expired artifacts require a new verified main publication before workflow promotion, rather than bypassing provenance checks.

## Automatic and manual promotion

**Deploy verified release** listens for completion of **Verify** on `main`. It automatically promotes only successful `push` runs from this repository whose `publish` job succeeded and which contain exactly one nonexpired `release-<source SHA>` artifact. It selects the triggering Verify run's ID and commit, not the deployment workflow's own SHA. PR runs, failures, cancellations and docs-only runs do not enter the production deployment job. A successful publisher with a missing/expired bundle is an error, not a silent skip.

A read-only selection job validates the source before entering the production environment. The production job queues with other promotions and does not cancel an in-progress deployment. It repeats source validation after acquiring deployment concurrency, and skips automatic releases whose SHA no longer matches current `main`. This prevents late completions and old Verify reruns from automatically restoring an older release. A newer docs-only push can also supersede a waiting release. Manually select that verified release if it still needs promotion. Missing readiness flags, credentials or host prerequisites fail the deployment rather than bypassing the existing checks.

Manual **Run workflow** on `main` remains available with `verify_run_id` and `source_commit`. It uses the same provenance, publication, artifact and host checks, but deliberately allows an older verified commit. Use it to retry a failed deployment without rebuilding, or select an earlier compatible release. A successful Verify badge alone does not confirm deployment. Inspect the deployment run, accepted host record and `/api/health`.

The application uses the accepted profile’s `webOrigin` and `mediaOrigin` for browser artwork and audio requests. The host passes them through Compose as `NUXT_PUBLIC_WEB_ORIGIN` and `NUXT_PUBLIC_MEDIA_ORIGIN`. Rollback restores the previous profile’s values. Canonical content, API records, RSS enclosures, and page identity links remain unchanged. Production artwork comes from `nurevolution.net` and audio from `podcast.nurevolution.net`. Local/workspace development may override browser delivery origins without adding a hosted deployment environment. The bootstrap selects the matching verified release tooling, including the Compose variables required by that release.

### Publication and recovery

Promotion locks the site and shared edge and verifies capacity, media, image identity and the complete proxy configuration before replacing the app. The transaction journals the candidate and prior records. Acceptance covers health, server-rendered pages, API, RSS, artwork, enclosure ranges, redirects and downloads. Keep public episode GUIDs and enclosures stable across promotion and rollback.

Retain current and previous release artifacts, profile, images, media, verified publication snapshots and any referenced override together. For a changed catalog the tool stops the app before probing the previous code with the new snapshot in isolation. It removes that probe before starting a public app. A code rollback preserves the accepted publication. See [publication snapshots](operations/rollback.md#publication-snapshots) and [interrupted deployment recovery](operations/rollback.md).

After a content change, verify a [backup](operations/backup-restore.md) that includes the new media and publication. A scheduled backup can predate the running release. Preserve the [M5 delivery record](milestones/M05-production-delivery.md), [M6 cutover](milestones/evidence/M06-cutover.json) and [retirement evidence](milestones/evidence/M06-retirement.json) as historical observations.
