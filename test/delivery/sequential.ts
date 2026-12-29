import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import { resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import {
  deployOnHost,
  execute,
  waitReady,
  type Execute,
} from '../../tools/deploy/host.ts'
import {
  createManifest,
  serialize,
  sha256,
} from '../../tools/deploy/manifest.ts'
import { imageConfigDigest } from '../../tools/deploy/image-identity.ts'
import {
  expectedImages,
  type DeploymentRecord,
} from '../../tools/deploy/release.ts'
import { listFiles } from '../../tools/content/files.ts'
import {
  assertPublicationFeed,
  verifyPublication,
} from '../../tools/deploy/publication.ts'
import { atomicWrite, withLock } from '../../tools/deploy/deploy.ts'
import { renderSite, replaceSite } from '../../tools/deploy/render-config.ts'
import { deliveryFixture } from './fixture.ts'

const id = 'nurevolution-serial-' + randomBytes(5).toString('hex')
const root = resolve('.local', id)
const edgeDirectory = resolve(root, 'edge')
const edgeContainer = id + '-edge'
const network = id + '-network'
const client = id + '-client'
const tooling = await fs.readFile('tools/deploy/host.ts')
const profile = {
  environment: 'production' as const,
  webOrigin: '',
  mediaOrigin: '',
  appMemoryMiB: 256,
  reserveMemoryMiB: 192,
  minimumFreeDiskMiB: 1024,
  readinessSeconds: 30,
}
const docker = (args: string[]) => execute('docker', args)
const tags = new Map<string, string>()
const builtImages: string[] = []
const fixtures: DeploymentRecord[] = []
const traces: {
  at: number
  phase: string
  app: string | null
  media: boolean
  sentinel: boolean
  apps: number
}[] = []
const deployCommands: { at: number; operation: string }[] = []
let sawNewFeed = false
let deniedNewEnclosure = false
let failCandidate = false
let active = ''

async function fetchLocal(
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
): Promise<Response> {
  const url = new URL(String(input))
  const output = await execute(
    'docker',
    [
      'exec',
      client,
      'node',
      '--input-type=module',
      '-e',
      `import https from 'node:https';
    import {readFileSync} from 'node:fs';
    const [hostname, host, path, method, headerJson] = process.argv.slice(1);
    const headers = {...JSON.parse(headerJson), host};
    https.request({hostname, port:443, servername:'localhost', path, method, headers,
      ca:readFileSync('/cert.pem'), signal:AbortSignal.timeout(2000)
    }, async (response) => {
      const chunks = [];
      for await (const chunk of response) chunks.push(chunk);
      console.log(JSON.stringify({status:response.statusCode, headers:response.headers,
        data:Buffer.concat(chunks).toString('base64')}));
    }).on('error', error => {console.error(error); process.exitCode=1}).end();`,
      edgeContainer,
      url.host,
      url.pathname + url.search,
      init?.method ?? 'GET',
      JSON.stringify(Object.fromEntries(new Headers(init?.headers))),
    ],
    undefined,
    3_000,
  )
  const { status, headers, data } = JSON.parse(output) as {
    status: number
    headers: Record<string, string>
    data: string
  }
  return new Response(
    init?.method === 'HEAD' ? null : Buffer.from(data, 'base64'),
    { status, headers },
  )
}

async function ownedApps() {
  const names = (await docker(['ps', '--format', '{{.Names}}'])).split('\n')
  return names.filter(
    (name) =>
      name.startsWith(id + '-app') ||
      fixtures.some(
        (fixture) =>
          name ===
          'nurevolution-production-probe-' + fixture.release.sourceCommit,
      ),
  ).length
}

const executeFixture: Execute = async (command, args, env, timeout, trim) => {
  const map = (value: string) =>
    tags.get(value) ?? (value === 'nurevolution-production' ? id : value)
  if (command !== 'docker') return execute(command, args, env, timeout, trim)
  if (args[0] === 'pull' && tags.has(args[1]!)) return ''
  const result = await execute(
    command,
    args.map(map),
    env &&
      Object.fromEntries(
        Object.entries(env).map(([key, value]) => [key, map(value)]),
      ),
    timeout,
    trim,
  )
  if (args[0] === 'image' && args[1] === 'inspect' && tags.has(args[2]!)) {
    // The two fixture images are built locally. The production code still checks
    // their actual archive config checksums and actual revision labels.
    const images = JSON.parse(result) as Array<{ RepoDigests: string[] }>
    images[0]!.RepoDigests = [args[2]!]
    return JSON.stringify(images)
  }
  if (
    ['start', 'create', 'rm'].includes(args[0]!) ||
    (args[0] === 'compose' &&
      (args.includes('up') || args.includes('stop') || args.includes('rm')))
  ) {
    deployCommands.push({
      at: performance.now(),
      operation: args.includes('up')
        ? 'up'
        : args.includes('stop')
          ? 'stop'
          : args[0]!,
    })
    assert.ok((await ownedApps()) <= 1)
  }
  if (args[0] === 'compose' && args.includes('up')) active = env!.APP_IMAGE!
  return result
}

async function makeRelease(
  name: string,
  episodes: number,
  source: Awaited<ReturnType<typeof deliveryFixture>>,
  caddy: string,
) {
  const commit = sha256(id + name).slice(0, 40)
  const bundle = resolve(root, name)
  const snapshot = resolve(bundle, 'publication')
  for (const path of [
    'content/episodes',
    'playback',
    'public/episode-artwork',
    'public/artwork-thumbnails',
  ])
    await fs.mkdir(resolve(snapshot, path), { recursive: true, mode: 0o755 })
  const catalog = structuredClone(source.catalog)
  catalog.episodes = catalog.episodes.slice(0, episodes)
  catalog.legacyUrls = []
  const output = async (path: string, value: unknown) =>
    fs.writeFile(resolve(snapshot, path), serialize(value), { mode: 0o644 })
  await output('content/show.json', catalog.show)
  await output('content/assets.json', {
    schemaVersion: 1,
    assets: catalog.assets,
  })
  await output('content/legacy-urls.json', { schemaVersion: 1, entries: [] })
  await fs.copyFile(
    'content/wordpress-import.json',
    resolve(snapshot, 'content/wordpress-import.json'),
  )
  for (const episode of catalog.episodes)
    await output('content/episodes/' + episode.id + '.json', episode)
  await output('playback/manifest.json', {
    schemaVersion: 1,
    generator: 'PyAV 16.1.0 / libavformat 62.3.100',
    entries: catalog.assets
      .filter((a) => a.kind === 'audio')
      .map((a) => ({
        assetId: a.id,
        sourceSha256: a.sha256,
        sourceByteLength: a.byteLength,
        mode: 'CBR',
        bitrates: [128],
        frameCount: 1,
      })),
  })
  const art = catalog.assets.find((a) => a.kind === 'artwork')!
  await fs.writeFile(
    resolve(snapshot, 'public/episode-artwork/v1-' + art.sha256 + '.jpg'),
    source.png,
  )
  await fs.writeFile(
    resolve(snapshot, 'public/artwork-thumbnails/v1-' + art.sha256 + '.webp'),
    source.png,
  )
  const manifest = createManifest(catalog, commit, '2026-09-09T00:00:00.000Z')
  const configuration = {
    schemaVersion: 1 as const,
    sourceCommit: commit,
    compose: (await fs.readFile('deploy/compose.yaml', 'utf8')).replace(
      'name: nurevolution-site',
      'name: ' + network,
    ),
    rendererSha256: sha256('fixture renderer'),
    toolingSha256: sha256(tooling),
    caddyDockerfileSha256: sha256('fixture Caddy'),
    publication: {
      version: 1 as const,
      files: await Promise.all(
        (await listFiles(snapshot)).map(async (path) => ({
          path,
          sha256: sha256(await fs.readFile(resolve(snapshot, path))),
        })),
      ),
    },
  }
  // Use two distinct images with the real built Nitro app and an image-local snapshot.
  const image = id + ':' + name
  await fs.cp('.output', resolve(bundle, 'runtime'), {
    recursive: true,
    verbatimSymlinks: true,
  })
  await fs.rm(resolve(bundle, 'runtime/publication'), {
    recursive: true,
    force: true,
  })
  await fs.writeFile(
    resolve(bundle, 'Dockerfile'),
    (await fs.readFile('Dockerfile', 'utf8')).replace(
      'COPY --chown=node:node .output/ .output/',
      [
        'COPY --chown=node:node runtime/ .output/',
        'COPY --chown=node:node publication/ .output/publication/',
      ].join('\n'),
    ),
  )
  await docker([
    'build',
    '--provenance=false',
    '--build-arg',
    'RELEASE_COMMIT=' + commit,
    '-t',
    image,
    bundle,
  ])
  builtImages.push(image)
  const digest = await imageConfigDigest(image, execute, root)
  const release = {
    schemaVersion: 1 as const,
    sourceCommit: commit,
    verifyRunUrl:
      'https://github.com/treyturner/nurevolution.net/actions/runs/1',
    imageDigest: digest,
    imageId: digest,
    caddyImageDigest: caddy,
    caddyImageId: caddy,
    caddyBinarySha256: sha256('fixture Caddy binary'),
    configurationSha256: sha256(serialize(configuration)),
    mediaManifestSha256: sha256(serialize(manifest)),
    publishedAt: '2026-09-09T00:00:00.000Z',
  }
  tags.set(expectedImages(release).app, image)
  fixtures.push({
    release,
    manifest,
    configuration,
    profile,
    profileSha256: sha256(serialize(profile)),
    edgeSha256: '',
    deployedAt: release.publishedAt,
  })
  for (const [file, data] of Object.entries({
    release,
    manifest,
    configuration,
  }))
    await fs.writeFile(resolve(bundle, file + '.json'), serialize(data))
  const retained = resolve(root, 'tooling/releases', commit)
  await fs.mkdir(retained, { recursive: true })
  for (const file of ['release.json', 'manifest.json', 'configuration.json'])
    await fs.copyFile(resolve(bundle, file), resolve(retained, file))
  await fs.writeFile(resolve(retained, 'deploy.mjs'), tooling)
  await fs.writeFile(
    resolve(retained, 'renderer.sha256'),
    configuration.rendererSha256 + '\n',
  )
  await fs.writeFile(resolve(retained, 'delivery-evidence.json'), '{}')
  await execute('python3', [
    '-c',
    `
from hashlib import sha256
from pathlib import Path
import json, sys, zipfile
directory = Path(sys.argv[1])
with zipfile.ZipFile(directory / 'artifact.zip', 'w') as archive:
    for name in ('release.json', 'manifest.json', 'configuration.json', 'deploy.mjs', 'renderer.sha256', 'delivery-evidence.json'):
        archive.write(directory / name, name)
proof = {'runId': '1', 'artifactId': 1, 'sourceCommit': directory.name,
         'archiveSha256': sha256((directory / 'artifact.zip').read_bytes()).hexdigest()}
(directory / 'provenance.json').write_text(json.dumps(proof))
`,
    retained,
  ])
  return { bundle, release }
}

await fs.mkdir(edgeDirectory, { recursive: true, mode: 0o755 })
const media = resolve(root, 'media')
try {
  const source = await deliveryFixture(media, 'a'.repeat(40))
  await fs.mkdir(resolve(root, 'tooling'))
  await fs.writeFile(resolve(root, 'tooling/deploy.mjs'), tooling)
  await fs.writeFile(
    resolve(root, 'tooling/renderer.sha256'),
    sha256('fixture renderer'),
  )
  await execute('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=localhost',
    '-addext',
    'subjectAltName=DNS:localhost,IP:127.0.0.1',
    '-keyout',
    resolve(edgeDirectory, 'key.pem'),
    '-out',
    resolve(edgeDirectory, 'cert.pem'),
  ])
  await fs.writeFile(
    resolve(edgeDirectory, 'caddy.json'),
    serialize({
      admin: { listen: 'localhost:2019' },
      apps: {
        tls: {
          certificates: {
            load_files: [
              { certificate: '/etc/caddy/cert.pem', key: '/etc/caddy/key.pem' },
            ],
          },
        },
        http: {
          servers: {
            https: {
              listen: [':443'],
              automatic_https: { disable: true },
              tls_connection_policies: [{}],
              routes: [
                {
                  match: [{ path: ['/sentinel'] }],
                  handle: [{ handler: 'static_response', body: 'sentinel' }],
                  terminal: true,
                },
              ],
            },
          },
        },
      },
    }),
    { mode: 0o644 },
  )
  await docker(['network', 'create', network])
  await docker([
    'run',
    '-d',
    '--name',
    edgeContainer,
    '--network',
    network,
    '-v',
    edgeDirectory + ':/etc/caddy:ro',
    '-v',
    media + ':/media:ro',
    'caddy:2.11.4-alpine',
    'caddy',
    'run',
    '--config',
    '/etc/caddy/caddy.json',
  ])
  await docker([
    'run',
    '-d',
    '--name',
    client,
    '--network',
    network,
    '-v',
    resolve(edgeDirectory, 'cert.pem') + ':/cert.pem:ro',
    'node:24-alpine',
    'node',
    '-e',
    'setInterval(() => {}, 60000)',
  ])
  profile.webOrigin = 'https://localhost'
  profile.mediaOrigin = 'https://127.0.0.1'
  await fs.writeFile(resolve(root, 'profile.json'), serialize(profile))
  await waitReady(async () => {
    assert.equal(
      await (await fetchLocal('https://sentinel.example/sentinel')).text(),
      'sentinel',
    )
  }, 15)
  const caddyImage = await docker([
    'inspect',
    '--format',
    '{{.Image}}',
    edgeContainer,
  ])
  const caddy = await imageConfigDigest(caddyImage, execute, root)
  const before = await makeRelease('before', 1, source, caddy)
  const after = await makeRelease('after', 2, source, caddy)
  const newest = await makeRelease('newest', 3, source, caddy)
  const oldEnclosure = '/' + encodeURI(source.names[0]!)
  const newEnclosure = '/' + encodeURI(source.names[2]!)
  const paths = { root, edgeDirectory, edgeContainer }
  const acceptRequest: typeof fetch = async (input, init) => {
    const response = await fetchLocal(input, init)
    const url = new URL(String(input))
    if (
      failCandidate &&
      active.endsWith(newest.release.imageDigest) &&
      url.pathname === '/feed/podcast'
    ) {
      const body = await response.clone().text()
      const candidate = fixtures[2]!
      await assertPublicationFeed(
        resolve(root, 'publications', newest.release.sourceCommit),
        candidate,
        body,
      )
      assert.equal(
        (
          await fetchLocal(profile.mediaOrigin + newEnclosure, {
            headers: { range: 'bytes=0-0' },
          })
        ).status,
        206,
      )
      sawNewFeed = true
    }
    if (
      failCandidate &&
      sawNewFeed &&
      active.endsWith(newest.release.imageDigest) &&
      url.pathname === new URL(profile.mediaOrigin + newEnclosure).pathname &&
      init?.method === 'HEAD'
    ) {
      failCandidate = false
      deniedNewEnclosure = true
      await response.body?.cancel()
      return new Response(
        'fixture missing newly advertised enclosure after publication',
        { status: 404 },
      )
    }
    return response
  }
  await deployOnHost(before.bundle, paths, executeFixture, acceptRequest)
  let done = false
  const sample = async (phase: string) => {
    while (!done) {
      const [app, media, sentinel, apps] = await Promise.all([
        fetchLocal(profile.webOrigin + '/api/health')
          .then(async (r) =>
            r.ok ? ((await r.json()) as { release: string }).release : null,
          )
          .catch(() => null),
        fetchLocal(profile.mediaOrigin + oldEnclosure, {
          headers: { range: 'bytes=0-0' },
        }).then(async (r) => {
          await r.arrayBuffer()
          return r.status === 206
        }),
        fetchLocal('https://sentinel.example/sentinel').then(
          async (r) => r.ok && (await r.text()) === 'sentinel',
        ),
        ownedApps(),
      ])
      traces.push({ at: performance.now(), phase, app, media, sentinel, apps })
      await delay(250)
    }
  }
  const observe = async (phase: string, operation: () => Promise<unknown>) => {
    const monitor = sample(phase)
    try {
      await delay(300)
      await operation()
      await delay(300)
    } finally {
      done = true
      await monitor
      done = false
    }
  }
  await observe('equivalent', () =>
    deployOnHost(before.bundle, paths, executeFixture, acceptRequest),
  )
  await observe('changed', () =>
    deployOnHost(after.bundle, paths, executeFixture, acceptRequest),
  )
  failCandidate = true
  await observe('failed candidate and recovery', async () => {
    await assert.rejects(
      deployOnHost(newest.bundle, paths, executeFixture, acceptRequest),
      /restored/,
    )
  })
  failCandidate = false
  assert.equal(sawNewFeed, true)
  assert.equal(deniedNewEnclosure, true)
  const saved = JSON.parse(
    await fs.readFile(resolve(root, 'state/production/current.json'), 'utf8'),
  ) as DeploymentRecord
  assert.equal(saved.release.sourceCommit, after.release.sourceCommit)
  assert.equal(
    saved.publication?.release.sourceCommit,
    newest.release.sourceCommit,
  )
  const feed = await fetchLocal(profile.webOrigin + '/feed/podcast')
  await assertPublicationFeed(
    resolve(root, 'publications', newest.release.sourceCommit),
    saved,
    await feed.text(),
  )
  assert.equal(
    (
      await fetchLocal(profile.mediaOrigin + newEnclosure, {
        headers: { range: 'bytes=0-0' },
      })
    ).status,
    206,
  )
  assert.deepEqual(
    traces.filter(
      (sample) => !sample.media || !sample.sentinel || sample.apps > 1,
    ),
    [],
  )
  assert.equal(await ownedApps(), 1)
  assert.ok(
    !(await docker(['ps', '-a', '--format', '{{.Names}}'])).includes(
      'nurevolution-production-probe-' + newest.release.sourceCommit,
    ),
  )
  // Rehearse offline operator replay with the retained original app and the most
  // recently exposed publication. Use the installed bootstrap's verification
  // functions directly, since its rollback dispatch drops the override.
  const state = resolve(root, 'state/production')
  const original = fixtures[0]!
  const selected = { ...original, publication: saved.publication }
  const intended = resolve(state, 'operator-target.json')
  await fs.writeFile(intended, serialize(selected))
  const retained = resolve(
    root,
    'tooling/releases',
    before.release.sourceCommit,
  )
  const verifyRetained = () =>
    execute('python3', [
      '-c',
      `
from pathlib import Path
from runpy import run_path
import json, sys
bootstrap = run_path('deploy/bootstrap.py')
bootstrap['for_record'](Path(sys.argv[1]), json.loads(Path(sys.argv[2]).read_text()))
`,
      root,
      intended,
    ])
  const archivedManifest = resolve(retained, 'manifest.json')
  const manifestBytes = await fs.readFile(archivedManifest)
  await fs.writeFile(archivedManifest, '{}')
  await assert.rejects(verifyRetained(), /Cached release file changed/)
  await fs.writeFile(archivedManifest, manifestBytes)
  await verifyRetained()
  assert.equal(sha256(serialize(selected.profile)), selected.profileSha256)
  assert.equal(
    await imageConfigDigest(
      tags.get(expectedImages(selected.release).app)!,
      execute,
      root,
    ),
    selected.release.imageId,
  )
  const snapshot = resolve(root, 'publications', newest.release.sourceCommit)
  await verifyPublication(snapshot, selected.publication!)
  await withLock(resolve(root, 'state/deploy.lock'), () =>
    withLock(resolve(edgeDirectory, 'deploy.lock'), async () => {
      const journal = resolve(state, 'pending.json')
      await atomicWrite(
        journal,
        serialize({
          phase: 'publication-authorized',
          original: saved,
          previous: selected,
        }),
      )
      const activeCompose = resolve(state, 'compose.yaml')
      const env = {
        APP_IMAGE: expectedImages(selected.release).app,
        APP_MEMORY_MIB: String(profile.appMemoryMiB),
        DEPLOY_ENVIRONMENT: 'production',
        WEB_ORIGIN: profile.webOrigin,
        MEDIA_ORIGIN: profile.mediaOrigin,
        PUBLICATION_ROOT: snapshot,
        MEDIA_AUDIO_ROOT: resolve(media, 'audio'),
        VIRTUAL_PLAYBACK: 'false',
      }
      const compose = (...args: string[]) =>
        executeFixture(
          'docker',
          [
            'compose',
            '-p',
            'nurevolution-production',
            '-f',
            activeCompose,
            ...args,
          ],
          env,
        )
      await compose('stop', 'app')
      await compose('rm', '-f', 'app')
      await assert.rejects(
        deployOnHost(newest.bundle, paths, executeFixture, acceptRequest),
        /lock unavailable/,
      )
      const edgePath = resolve(edgeDirectory, 'caddy.json')
      const newRoutes = replaceSite(
        JSON.parse(await fs.readFile(edgePath, 'utf8')),
        renderSite(fixtures[2]!.manifest, selected.profile),
      )
      await atomicWrite(edgePath, serialize(newRoutes), 0o644)
      await docker([
        'exec',
        edgeContainer,
        'caddy',
        'validate',
        '--config',
        '/etc/caddy/caddy.json',
      ])
      await docker([
        'exec',
        edgeContainer,
        'caddy',
        'reload',
        '--config',
        '/etc/caddy/caddy.json',
      ])
      assert.equal(
        (
          await fetchLocal(profile.mediaOrigin + newEnclosure, {
            headers: { range: 'bytes=0-0' },
          })
        ).status,
        206,
      )
      const available =
        Number(
          /MemAvailable:\s+(\d+)/.exec(
            await fs.readFile('/proc/meminfo', 'utf8'),
          )?.[1],
        ) / 1024
      assert.ok(available >= profile.appMemoryMiB + profile.reserveMemoryMiB)
      await atomicWrite(activeCompose, selected.configuration.compose)
      await compose('up', '-d', '--no-deps', '--pull', 'never', 'app')
      await waitReady(async () => {
        const response = await fetchLocal(profile.webOrigin + '/api/health')
        assert.equal(
          ((await response.json()) as { release: string }).release,
          before.release.sourceCommit,
        )
      }, 15)
      const replayed = await fetchLocal(profile.webOrigin + '/feed/podcast')
      await assertPublicationFeed(snapshot, selected, await replayed.text())
      await atomicWrite(resolve(state, 'current.json'), serialize(selected))
      await atomicWrite(resolve(state, 'previous.json'), serialize(saved))
      await execute('python3', [
        '-c',
        `
from pathlib import Path
from runpy import run_path
import sys
run_path('deploy/bootstrap.py')['activate'](Path(sys.argv[1]), sys.argv[2])
`,
        root,
        before.release.sourceCommit,
      ])
      await fs.unlink(journal)
    }),
  )
  const outages = traces.flatMap((value, index) => {
    if (
      value.app ||
      index === 0 ||
      !traces[index - 1]!.app ||
      traces[index - 1]!.phase !== value.phase
    )
      return []
    const end = traces
      .slice(index + 1)
      .find((sample) => sample.app && sample.phase === value.phase)
    return [
      {
        phase: value.phase,
        firstFailed: Math.round(value.at),
        lastGood: Math.round(traces[index - 1]!.at),
        firstRecovered: end ? Math.round(end.at) : null,
      },
    ]
  })
  console.log(
    JSON.stringify(
      {
        observedNewFeedBeforeFailure: sawNewFeed,
        rejectedMissingNewEnclosure: deniedNewEnclosure,
        verifiedOfflineRollback: true,
        maxRunningApps: Math.max(...traces.map((sample) => sample.apps)),
        HTTPSsamples: traces.length,
        outages,
        deployCommands,
      },
      null,
      2,
    ),
  )
} catch (error) {
  const logs = await docker(['logs', '--tail', '15', edgeContainer]).catch(
    () => '',
  )
  if (logs) console.error(logs)
  throw error
} finally {
  const names = (await docker(['ps', '-a', '--format', '{{.Names}}']))
    .split('\n')
    .filter(
      (name) =>
        name.startsWith(id + '-') ||
        fixtures.some(
          (f) =>
            name === 'nurevolution-production-probe-' + f.release.sourceCommit,
        ),
    )
  if (names.length) await docker(['rm', '-f', ...names])
  await docker(['network', 'rm', network]).catch(() => {})
  for (const tag of builtImages)
    await docker(['image', 'rm', tag]).catch(() => {})
  await fs.rm(root, { recursive: true, force: true })
}
