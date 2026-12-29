import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import { resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { execute, waitReady } from '../../tools/deploy/host.ts'
import { atomicWrite } from '../../tools/deploy/deploy.ts'
import { stageAssets } from '../../tools/deploy/stage-assets.ts'
import { prepareBundle } from '../../tools/deploy/build.ts'
import { serialize } from '../../tools/deploy/manifest.ts'
import {
  renderSite,
  replaceSite,
  profileSchema,
  type JsonObject,
} from '../../tools/deploy/render-config.ts'
import { copyFixtureRuntime, deliveryFixture } from './fixture.ts'
import { archiveConfigDigest } from '../../tools/deploy/image-identity.ts'
import { verifyVirtualProxy } from './virtual.ts'
import { verifyFeedResources } from './feed-resources.ts'
import { verifyPublicationRuntime } from './publication.ts'

const root = resolve('.local/delivery'),
  artifacts = resolve(root, 'artifacts')
const commit = await execute('git', ['rev-parse', 'HEAD'])
const suffix = randomBytes(5).toString('hex'),
  prefix = 'nurevolution-delivery-' + suffix
const appImage = prefix + '-app',
  caddyImage = prefix + '-caddy',
  fixtureImage = prefix + '-fixture'
const network = prefix + '-network',
  volume = prefix + '-files'
const address = process.env.NUREVOLUTION_DOCKER_ADDRESS ?? '127.0.0.1'
if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(address))
  throw new Error('Expected an IPv4 Docker address')
const containers: string[] = []
const docker = (args: string[]) => execute('docker', args)
const local = resolve(root, suffix)
const fixtureDirectory = resolve(local, 'files')
let madeNetwork = false,
  madeVolume = false
async function create(name: string, args: string[]) {
  await docker(['create', '--name', name, ...args])
  containers.push(name)
  return name
}
async function start(name: string) {
  await docker(['start', name])
}
async function port(name: string, containerPort: string) {
  return (await docker(['port', name, containerPort]))
    .split('\n')[0]!
    .split(':')
    .at(-1)!
}
async function get(url: string, init?: RequestInit) {
  return fetch(url, { signal: AbortSignal.timeout(10_000), ...init })
}
try {
  console.log(
    'Preparing the canonical delivery bundle and exact runtime images',
  )
  await execute('pnpm', ['build:deploy'])
  const { manifest, configuration } = await prepareBundle(
    artifacts,
    commit,
    new Date().toISOString(),
  )
  await docker([
    'build',
    '--provenance=false',
    '--build-arg',
    'RELEASE_COMMIT=' + commit,
    '-t',
    appImage,
    '.',
  ])
  const caddyBuild = [
    'build',
    '--provenance=false',
    '-f',
    'deploy/Caddy.Dockerfile',
    '--build-arg',
    'CADDY_POLICY_SHA256=' + configuration.caddyDockerfileSha256,
    '-t',
    caddyImage,
    'deploy',
  ]
  try {
    await docker(caddyBuild)
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !('stderr' in error) ||
      typeof error.stderr !== 'string' ||
      !/proxy\.golang\.org[^\n]*stream error:[^\n]*INTERNAL_ERROR/.test(
        error.stderr,
      )
    ) {
      throw error
    }
    console.warn('Go module proxy reset the stream. Retrying the Caddy build.')
    await docker(caddyBuild)
  }
  const compose = JSON.parse(
    await execute(
      'docker',
      ['compose', '-f', 'deploy/compose.yaml', 'config', '--format', 'json'],
      {
        APP_IMAGE: appImage,
        APP_MEMORY_MIB: '384',
        DEPLOY_ENVIRONMENT: 'production',
        WEB_ORIGIN: 'https://nurevolution.net',
        MEDIA_ORIGIN: 'https://podcast.nurevolution.net',
      },
    ),
  ) as {
    services: {
      app: {
        tmpfs: string[]
        read_only: boolean
        environment: Record<string, string>
      }
    }
  }
  assert.deepEqual(compose.services.app.tmpfs, ['/tmp:size=16m,mode=1777'])
  assert.equal(compose.services.app.read_only, true)
  assert.equal(
    compose.services.app.environment.NUXT_PUBLIC_WEB_ORIGIN,
    'https://nurevolution.net',
  )
  assert.equal(
    compose.services.app.environment.NUXT_PUBLIC_MEDIA_ORIGIN,
    'https://podcast.nurevolution.net',
  )
  await execute(
    'docker',
    ['compose', '-f', 'deploy/edge.compose.yaml', 'config', '--quiet'],
    {
      CADDY_IMAGE: caddyImage,
      CLOUDFLARE_API_TOKEN: 'synthetic-validation-only',
    },
  )
  // Exercise the initial configuration before any application routes exist.
  // Validation uses a synthetic account token; issuance uses only a local CA.
  const bootstrapConfig = JSON.parse(
    await fs.readFile('deploy/caddy/initial.example.json', 'utf8'),
  )
  await docker([
    'run',
    '--rm',
    '--network',
    'none',
    '--read-only',
    '--tmpfs',
    '/tmp',
    '--tmpfs',
    '/data',
    '--tmpfs',
    '/config',
    '-e',
    'CLOUDFLARE_API_TOKEN=cfat_' + 'A'.repeat(64),
    '-e',
    'BOOTSTRAP_JSON=' + serialize(bootstrapConfig),
    caddyImage,
    'sh',
    '-c',
    'printf %s "$BOOTSTRAP_JSON" > /tmp/bootstrap.json; exec caddy validate --config /tmp/bootstrap.json',
  ])
  const rollbackHosts = ['restored-web.example', 'restored-media.example']
  bootstrapConfig.apps.tls.certificates.automate.push(...rollbackHosts)
  for (const policy of bootstrapConfig.apps.tls.automation.policies) {
    policy.issuers = [{ module: 'internal' }]
    policy.subjects.push(...rollbackHosts)
  }
  const bootstrap = await create(prefix + '-bootstrap', [
    '--network',
    'none',
    '--add-host',
    'nurevolution.net:127.0.0.1',
    ...rollbackHosts.flatMap((host) => ['--add-host', host + ':127.0.0.1']),
    '--read-only',
    '--tmpfs',
    '/tmp',
    '--tmpfs',
    '/data',
    '--tmpfs',
    '/config',
    '-e',
    'BOOTSTRAP_JSON=' + serialize(bootstrapConfig),
    caddyImage,
    'sh',
    '-c',
    'printf %s "$BOOTSTRAP_JSON" > /tmp/bootstrap.json; exec caddy run --config /tmp/bootstrap.json',
  ])
  await start(bootstrap)
  await waitReady(async () => {
    for (const host of [
      'nurevolution.net',
      'www.nurevolution.net',
      'podcast.nurevolution.net',
      ...rollbackHosts,
    ])
      await docker([
        'exec',
        bootstrap,
        'test',
        '-s',
        `/data/caddy/certificates/local/${host}/${host}.crt`,
      ])
  }, 30)
  // The initial TLS listener must bind TCP/443 without opening QUIC UDP/443.
  const sockets = (protocol: 'tcp' | 'udp') =>
    docker([
      'exec',
      bootstrap,
      'sh',
      '-c',
      `cat /proc/net/${protocol} /proc/net/${protocol}6`,
    ])
  const httpsSocket = /^\s*\d+:\s+[0-9A-F]+:01BB\s/im
  assert.match(await sockets('tcp'), httpsSocket)
  assert.doesNotMatch(await sockets('udp'), httpsSocket)
  const legacyBootstrap = structuredClone(bootstrapConfig)
  legacyBootstrap.apps.http.servers.https.protocols = ['h1', 'h2', 'h3']
  legacyBootstrap.apps.http.servers.https.listen_protocols = [
    ['h1', 'h2', 'h3'],
  ]
  const reloadBootstrap = (value: unknown) =>
    docker([
      'exec',
      '-e',
      'BOOTSTRAP_JSON=' + serialize(value),
      bootstrap,
      'sh',
      '-c',
      'printf %s "$BOOTSTRAP_JSON" > /tmp/bootstrap.json; exec caddy reload --config /tmp/bootstrap.json',
    ])
  await reloadBootstrap(legacyBootstrap)
  assert.match(await sockets('udp'), httpsSocket)
  const promotedBootstrap = replaceSite(legacyBootstrap, {
    '@id': 'nurevolution',
    match: [{ host: ['nurevolution.net'] }],
    handle: [{ handler: 'static_response', body: 'transport ready' }],
    terminal: true,
  }) as typeof legacyBootstrap
  await reloadBootstrap(promotedBootstrap)
  await waitReady(async () => {
    assert.match(await sockets('tcp'), httpsSocket)
    assert.doesNotMatch(await sockets('udp'), httpsSocket)
  }, 10)
  const bootstrapResponse = (host = 'nurevolution.net') =>
    docker([
      'exec',
      bootstrap,
      'sh',
      '-c',
      'wget -T 5 -S -O - --no-check-certificate "$1" 2>&1',
      'sh',
      'https://' + host + '/',
    ])
  assert.match(await bootstrapResponse(), /\n\s*Alt-Svc: clear\r?\n/i)
  // Reproduce rollback by the pre-mitigation tool: replace only the site's
  // route using changed profile hosts, with no cache-clearing middleware,
  // and leave the edge policy intact. The retained policy must cover both
  // reintroduced alternate hosts, even though promotion did not serve them.
  const rollbackBootstrap = structuredClone(promotedBootstrap)
  const rollbackRoutes = rollbackBootstrap.apps.http.servers.https
    .routes as JsonObject[]
  rollbackRoutes.splice(
    rollbackRoutes.findIndex((r) => r['@id'] === 'nurevolution'),
    1,
    {
      '@id': 'nurevolution',
      match: [{ host: ['nurevolution.net', ...rollbackHosts] }],
      handle: [
        {
          handler: 'static_response',
          body: 'previous release',
          headers: { 'Alt-Svc': ['h3=":443"; ma=86400'] },
        },
      ],
      terminal: true,
    },
  )
  await reloadBootstrap(rollbackBootstrap)
  for (const host of ['nurevolution.net', ...rollbackHosts]) {
    const rollbackResponse = await bootstrapResponse(host)
    assert.match(rollbackResponse, /previous release/)
    assert.match(rollbackResponse, /\n\s*Alt-Svc: clear\r?\n/i)
    assert.doesNotMatch(rollbackResponse, /Alt-Svc:.*h3/i)
  }
  assert.match(await sockets('tcp'), httpsSocket)
  assert.doesNotMatch(await sockets('udp'), httpsSocket)
  await docker(['stop', bootstrap])
  console.log(
    'Initial edge: certificate issuance, QUIC removal and cache clearing after legacy rollback with changed hosts passed (offline local CA)',
  )
  await docker(['network', 'create', network])
  madeNetwork = true
  await docker(['volume', 'create', volume])
  madeVolume = true
  const app = await create(prefix + '-app', [
    '--network',
    network,
    '--read-only',
    '--memory',
    '384m',
    '--memory-swap',
    '384m',
    '--pids-limit',
    '64',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges:true',
    '-p',
    address + '::3000',
    appImage,
  ])
  await start(app)
  const nodeVersion = (await fs.readFile('.node-version', 'utf8')).trim()
  assert.equal(
    await docker(['exec', app, 'node', '--version']),
    'v' + nodeVersion,
    'The application image must use the declared Node runtime',
  )
  const appOrigin = 'http://' + address + ':' + (await port(app, '3000/tcp'))
  await waitReady(
    async () =>
      assert.equal((await get(appOrigin + '/api/health')).status, 200),
    30,
  )
  assert.deepEqual(await (await get(appOrigin + '/api/health')).json(), {
    healthy: true,
    release: commit,
  })
  for (const episode of manifest.episodes)
    assert.equal(
      (await get(appOrigin + '/episodes/' + episode.slug)).status,
      200,
    )
  const feed = await (await get(appOrigin + '/feed/podcast')).text()
  assert.equal((feed.match(/<item>/g) ?? []).length, 56)
  await verifyFeedResources(appOrigin, get)
  await verifyPublicationRuntime(
    appImage,
    prefix + '-publication',
    volume,
    local,
    docker,
    execute,
  )
  console.log(
    'External publication: added episode, RSS, chapters, rating, artwork and private-file isolation passed without rebuilding the app',
  )
  for (const path of [
    '/player-test',
    '/media-test',
    '/media/sample.mp3',
    '/private.json',
  ])
    assert.equal((await get(appOrigin + path)).status, 404)
  const info = JSON.parse(await docker(['inspect', app])) as {
    HostConfig: { ReadonlyRootfs: boolean; Memory: number }
    Config: { User: string }
  }[]
  assert.equal(info[0]!.Config.User, 'node')
  assert.equal(info[0]!.HostConfig.ReadonlyRootfs, true)
  console.log(
    'Exact runtime: all 56 episode URLs, feed, health, fixture isolation and memory limit passed',
  )

  const fixtureSources = resolve(local, 'source-files')
  const fixture = await deliveryFixture(fixtureSources, commit)
  const fixtureManifest = resolve(local, 'fixture-manifest.json')
  await fs.writeFile(fixtureManifest, serialize(fixture.manifest))
  const bundledAudit = JSON.parse(
    await execute(process.execPath, [
      resolve(artifacts, 'deploy.mjs'),
      'check-assets',
      '--manifest',
      fixtureManifest,
      '--destination',
      fixtureSources,
    ]),
  )
  assert.equal(bundledAudit.files, fixture.manifest.assets.length)
  console.log('Exact deployment bundle: standalone asset audit passed')
  const operatorUmask = process.umask(0o077)
  try {
    await stageAssets(
      fixture.manifest,
      {
        audio: resolve(fixtureSources, 'audio'),
        uploads: resolve(fixtureSources, 'uploads'),
      },
      fixtureDirectory,
    )
  } finally {
    process.umask(operatorUmask)
  }
  await fs.copyFile(
    resolve(fixtureSources, 'private.json'),
    resolve(fixtureDirectory, 'private.json'),
  )
  await fs.cp('test/fixtures/playback', resolve(fixtureDirectory, 'playback'), {
    recursive: true,
  })
  const context = resolve(local, 'fixture-context')
  await fs.mkdir(context, { recursive: true })
  await copyFixtureRuntime(
    'test/fixtures/media-app/.output',
    resolve(context, '.output'),
  )
  await fs.copyFile('Dockerfile', resolve(context, 'Dockerfile'))
  await fs.copyFile('.dockerignore', resolve(context, '.dockerignore'))
  await docker([
    'build',
    '--provenance=false',
    '--build-arg',
    'RELEASE_COMMIT=' + commit,
    '-t',
    fixtureImage,
    context,
  ])
  const fixtureApp = await create(prefix + '-fixture', [
    '--read-only',
    '--memory',
    '256m',
    '--memory-swap',
    '256m',
    '-v',
    volume + ':/media:ro',
    '-e',
    'NUXT_AUDIO_ROOT=/media/playback',
    '--network',
    network,
    '--network-alias',
    'nurevolution-production',
    fixtureImage,
  ])
  await start(fixtureApp)
  const edge = await create(prefix + '-edge', [
    '--cap-drop',
    'ALL',
    '--cap-add',
    'NET_BIND_SERVICE',
    '--security-opt',
    'no-new-privileges:true',
    '--network',
    network,
    '--read-only',
    '-v',
    volume + ':/media:ro',
    '-p',
    address + '::8080',
    '-p',
    address + '::8081',
    caddyImage,
    'caddy',
    'run',
    '--config',
    '/media/.edge/caddy.json',
  ])
  // Allocate the port before writing redirect origins. The idle copy container
  // makes this independent of whether the Docker daemon shares the host paths.
  const copier = await create(prefix + '-copy', [
    '-v',
    volume + ':/files',
    appImage,
    'node',
    '-e',
    'setInterval(()=>{},1000)',
  ])
  await start(copier)
  // Docker assigns published ports at start; use a reserved HTTP server first.
  await fs.mkdir(resolve(fixtureDirectory, '.edge'), { recursive: true })
  const config = {
    admin: { listen: 'localhost:2019' },
    apps: {
      http: {
        servers: {
          media: {
            listen: [':8081'],
            automatic_https: { disable: true },
            routes: [] as JsonObject[],
          },
          https: {
            listen: [':8080'],
            automatic_https: { disable: true },
            routes: [] as JsonObject[],
          },
        },
      },
    },
  }
  await atomicWrite(
    resolve(fixtureDirectory, '.edge/caddy.json'),
    serialize(config),
    0o644,
  )
  await atomicWrite(
    resolve(fixtureDirectory, '.edge/private-control.json'),
    serialize(config),
  )
  await docker(['cp', fixtureDirectory + '/.', copier + ':/files'])
  await docker([
    'exec',
    '--user',
    '0',
    copier,
    'chown',
    '-R',
    '1000:1000',
    '/files',
  ])
  for (const directory of ['/files', '/files/audio', '/files/uploads'])
    assert.equal(
      await docker(['exec', copier, 'stat', '-c', '%a:%u', directory]),
      '755:1000',
    )
  await start(edge)
  await assert.rejects(
    docker([
      'exec',
      edge,
      'caddy',
      'validate',
      '--config',
      '/media/.edge/private-control.json',
    ]),
    /permission denied/,
  )
  await docker([
    'exec',
    edge,
    'caddy',
    'validate',
    '--config',
    '/media/.edge/caddy.json',
  ])
  async function stageEdgeConfig(value: unknown) {
    const path = resolve(fixtureDirectory, '.edge/caddy.json')
    await atomicWrite(path, serialize(value), 0o644)
    await docker(['cp', path, copier + ':/files/.edge/caddy.json'])
    await docker([
      'exec',
      '--user',
      '0',
      copier,
      'chown',
      '1000:1000',
      '/files/.edge/caddy.json',
    ])
    assert.equal(
      await docker([
        'exec',
        '--user',
        '0',
        copier,
        'stat',
        '-c',
        '%a:%u',
        '/files/.edge/caddy.json',
      ]),
      '644:1000',
    )
  }
  const edgePort = await port(edge, '8080/tcp')
  const webOrigin = 'http://' + address + ':' + edgePort,
    mediaOrigin = 'http://' + address + ':' + (await port(edge, '8081/tcp'))
  const profile = profileSchema.parse({
    environment: 'production',
    webOrigin: 'https://localhost',
    mediaOrigin: 'https://127.0.0.1',
    appMemoryMiB: 384,
    reserveMemoryMiB: 256,
    minimumFreeDiskMiB: 2048,
    readinessSeconds: 30,
  })
  // Only substitute the local HTTP transport; routes/headers remain generated by
  // production code. Trusted public TLS is a separately recorded live check.
  const site = JSON.parse(
    JSON.stringify(renderSite(fixture.manifest, profile)).replaceAll(
      'https://127.0.0.1/downloads/',
      mediaOrigin + '/downloads/',
    ),
  )
  const sentinel = {
    match: [{ path: ['/sentinel'] }],
    handle: [{ handler: 'static_response', body: 'other site' }],
    terminal: true,
  }
  const productionConfig = replaceSite(config, site) as typeof config
  const transportPolicy = productionConfig.apps.http.servers.https.routes.find(
    (r) => r['@id'] === 'nurevolution-transport',
  )!
  // Production uses one listener for both hosts; local fixtures split them
  // across ports. Apply the same listener-wide policy without duplicating IDs.
  delete transportPolicy['@id']
  function localSite(host: string, source = site) {
    const value = structuredClone(source) as {
      match?: unknown
      '@id'?: string
      handle: { handler: string; routes?: { match: { host?: string[] }[] }[] }[]
    }
    delete value.match
    delete value['@id']
    const subroute = value.handle.find((h) => h.handler === 'subroute')!
    subroute.routes = subroute.routes!.filter((r) =>
      r.match[0]!.host!.includes(host),
    )
    for (const r of subroute.routes) delete r.match[0]!.host
    return value
  }
  config.apps.http.servers.https.routes = [
    transportPolicy,
    sentinel,
    localSite('localhost'),
  ]
  config.apps.http.servers.media.routes = [
    transportPolicy,
    localSite('127.0.0.1'),
  ]
  await stageEdgeConfig(config)
  await docker([
    'exec',
    edge,
    'caddy',
    'reload',
    '--config',
    '/media/.edge/caddy.json',
  ])
  await waitReady(
    async () =>
      assert.equal((await get(webOrigin + '/player-test')).status, 200),
    30,
  )
  const mp3Url = mediaOrigin + '/' + encodeURI(fixture.names[1]!)
  await verifyVirtualProxy(mediaOrigin)
  const head = await get(mp3Url, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('alt-svc'), 'clear')
  assert.equal(head.headers.get('content-length'), String(fixture.mp3.length))
  assert.equal(head.headers.get('content-disposition'), null)
  for (const [range, startByte, endByte] of [
    ['bytes=0-99', 0, 99],
    ['bytes=100-', 100, fixture.mp3.length - 1],
    ['bytes=-99', fixture.mp3.length - 99, fixture.mp3.length - 1],
  ] as const) {
    const response = await get(mp3Url, { headers: { Range: range } })
    assert.equal(response.status, 206)
    assert.equal(response.headers.get('alt-svc'), 'clear')
    assert.equal(
      response.headers.get('content-range'),
      `bytes ${startByte}-${endByte}/${fixture.mp3.length}`,
    )
    assert.deepEqual(
      Buffer.from(await response.arrayBuffer()),
      fixture.mp3.subarray(startByte, endByte + 1),
    )
  }
  assert.equal(
    (await get(mp3Url, { headers: { Range: 'bytes=999999-' } })).status,
    416,
  )
  const etag = head.headers.get('etag')!
  assert.equal(
    (await get(mp3Url, { headers: { 'If-None-Match': etag } })).status,
    304,
  )
  assert.equal(
    (
      await get(mp3Url, {
        headers: { Range: 'bytes=10-', 'If-Range': '"wrong"' },
      })
    ).status,
    200,
  )
  const first = await get(mp3Url, { headers: { Range: 'bytes=0-1023' } })
  const rest = await get(mp3Url, {
    headers: { Range: 'bytes=1024-', 'If-Range': etag },
  })
  assert.deepEqual(
    Buffer.concat([
      Buffer.from(await first.arrayBuffer()),
      Buffer.from(await rest.arrayBuffer()),
    ]),
    fixture.mp3,
  )
  for (const path of [
    '/downloads/missing',
    '/private.json',
    '/.edge/caddy.json',
    '/wp/wp-content/uploads/missing.png',
  ])
    assert.equal((await get(mediaOrigin + path)).status, 404)
  assert.equal((await get(webOrigin + '/downloads/missing')).status, 404)
  assert.equal(
    (await get(webOrigin + '/downloads/first', { method: 'POST' })).status,
    405,
  )
  assert.equal(
    (await get(webOrigin + '/downloads/first', { redirect: 'manual' })).status,
    307,
  )
  await execute(
    'pnpm',
    ['exec', 'playwright', 'test', '--config', 'playwright.delivery.config.ts'],
    { DELIVERY_WEB_ORIGIN: webOrigin },
  )
  // App replacement must not interrupt the shared edge or media.
  await docker(['stop', fixtureApp])
  assert.equal(await (await get(webOrigin + '/sentinel')).text(), 'other site')
  assert.deepEqual(
    Buffer.from(await (await get(mp3Url)).arrayBuffer()),
    fixture.mp3,
  )
  assert.equal((await get(webOrigin + '/player-test')).status, 502)
  await start(fixtureApp)
  await waitReady(
    async () =>
      assert.equal((await get(webOrigin + '/player-test')).status, 200),
    30,
  )
  const before = await docker([
    'inspect',
    '--format',
    '{{.State.StartedAt}}',
    edge,
  ])
  await docker([
    'exec',
    edge,
    'caddy',
    'reload',
    '--config',
    '/media/.edge/caddy.json',
  ])
  assert.equal(
    await docker(['inspect', '--format', '{{.State.StartedAt}}', edge]),
    before,
  )
  assert.equal(await (await get(webOrigin + '/sentinel')).text(), 'other site')
  // Exercise the exact canonical runtime through the same edge, independently
  // of the tiny catalog used by the attachment/browser fixture.
  const canonicalSite = JSON.parse(
    JSON.stringify(site).replaceAll(
      'nurevolution-production:3000',
      app + ':3000',
    ),
  )
  // Preserve the existing www redirect without relying on WordPress or its TLS.
  const wwwSite = localSite('www.nurevolution.net', canonicalSite)
  config.apps.http.servers.https.routes = [transportPolicy, sentinel, wwwSite]
  await stageEdgeConfig(config)
  await docker([
    'exec',
    edge,
    'caddy',
    'reload',
    '--config',
    '/media/.edge/caddy.json',
  ])
  for (const path of [
    '/',
    '/feed/podcast',
    '/episodes/a%20b?q=two%20words&x=1',
  ]) {
    const redirect = await get(webOrigin + path, { redirect: 'manual' })
    assert.equal(redirect.status, 301)
    assert.equal(redirect.headers.get('alt-svc'), 'clear')
    assert.equal(
      redirect.headers.get('location'),
      'https://nurevolution.net' + path,
    )
  }
  const sentinelResponse = await get(webOrigin + '/sentinel')
  assert.equal(await sentinelResponse.text(), 'other site')
  assert.equal(sentinelResponse.headers.get('alt-svc'), 'clear')
  config.apps.http.servers.https.routes = [
    transportPolicy,
    sentinel,
    localSite('localhost', canonicalSite),
  ]
  await stageEdgeConfig(config)
  await docker([
    'exec',
    edge,
    'caddy',
    'reload',
    '--config',
    '/media/.edge/caddy.json',
  ])
  assert.equal(
    (await (await get(webOrigin + '/api/health')).json()).release,
    commit,
  )
  const proxiedFeed = await get(webOrigin + '/feed/podcast')
  assert.equal(proxiedFeed.headers.get('alt-svc'), 'clear')
  await verifyFeedResources(webOrigin, get)
  assert.equal((await proxiedFeed.text()).match(/<item>/g)!.length, 56)
  const feedTag = proxiedFeed.headers.get('etag')!
  assert.ok(feedTag)
  assert.equal(
    (
      await get(webOrigin + '/feed/podcast', {
        headers: { 'If-None-Match': feedTag },
      })
    ).status,
    304,
  )
  // Invalid edge configuration must leave the active configuration intact.
  await fs.writeFile(
    resolve(fixtureDirectory, '.edge/invalid.json'),
    '{"invalid":true}',
  )
  await docker([
    'cp',
    resolve(fixtureDirectory, '.edge/invalid.json'),
    copier + ':/files/.edge/invalid.json',
  ])
  await assert.rejects(
    docker([
      'exec',
      edge,
      'caddy',
      'reload',
      '--config',
      '/media/.edge/invalid.json',
    ]),
  )
  assert.equal(await (await get(webOrigin + '/sentinel')).text(), 'other site')
  assert.equal((await get(webOrigin + '/api/health')).status, 200)
  await docker([
    'save',
    '--platform',
    'linux/amd64',
    '-o',
    resolve(artifacts, 'runtime.tar'),
    appImage,
  ])
  await docker([
    'save',
    '--platform',
    'linux/amd64',
    '-o',
    resolve(artifacts, 'caddy.tar'),
    caddyImage,
  ])
  const imageId = await archiveConfigDigest(
    resolve(artifacts, 'runtime.tar'),
    execute,
  )
  const caddyImageId = await archiveConfigDigest(
    resolve(artifacts, 'caddy.tar'),
    execute,
  )
  const caddyBinarySha256 = (
    await docker(['exec', edge, 'sha256sum', '/usr/bin/caddy'])
  ).split(/\s+/)[0]!
  await fs.writeFile(
    resolve(artifacts, 'images.json'),
    serialize({
      sourceCommit: commit,
      appTag: appImage,
      caddyTag: caddyImage,
      imageId,
      caddyImageId,
      caddyBinarySha256,
    }),
  )
  await fs.writeFile(
    resolve(artifacts, 'delivery-evidence.json'),
    serialize({
      sourceCommit: commit,
      imageId,
      caddyImageId,
      caddyBinarySha256,
      episodePages: 56,
      browserEngines: 3,
      memoryLimitMiB: 384,
      passedAt: new Date().toISOString(),
      publicTls: 'pending live rehearsal',
    }),
  )
  console.log(
    'Delivery passed: proxy, ranges/resume, three browser downloads, restart isolation; exact tested images exported',
  )
} finally {
  for (const container of containers.reverse())
    await docker(['rm', '-f', container]).catch((error) =>
      console.error('Cleanup:', error),
    )
  if (madeVolume) await docker(['volume', 'rm', volume])
  if (madeNetwork) await docker(['network', 'rm', network])
  for (const image of [appImage, caddyImage, fixtureImage])
    await docker(['image', 'rm', image]).catch(() => {})
}

console.log(await execute(process.execPath, ['test/delivery/sequential.ts']))
