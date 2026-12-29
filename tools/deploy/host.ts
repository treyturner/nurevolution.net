import * as fs from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, promisify } from 'node:util'
import { execFile } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { assertNoSymlinks } from '../content/files.ts'
import { checkAssets } from './stage-assets.ts'
import { checkMediaHttp } from './check-media.ts'
import { checkVirtualPlayback } from './check-playback.ts'
import { imageConfigDigest } from './image-identity.ts'
import {
  atomicWrite,
  deployRelease,
  equivalentPublication,
  RecoveryRequired,
  syncDirectory,
  withLock,
  type DeploymentDriver,
} from './deploy.ts'
import {
  expectedImages,
  readRelease,
  verifyTooling,
  type DeploymentRecord,
  type PublicationRelease,
  effectiveManifest,
  publicationRelease,
} from './release.ts'
import {
  assertPublicationFeed,
  publicationArchive,
  publicationProbe,
  verifyPublication,
} from './publication.ts'
import {
  profileSchema,
  renderSite,
  replaceSite,
  type JsonObject,
} from './render-config.ts'
import { serialize, sha256 } from './manifest.ts'

export type Execute = (
  command: string,
  args: string[],
  env?: Record<string, string>,
  timeoutMs?: number,
  trimOutput?: boolean,
) => Promise<string>
const exec = promisify(execFile)
export const execute: Execute = async (
  command,
  args,
  env,
  timeoutMs = 300_000,
  trimOutput = true,
) => {
  const { stdout } = await exec(command, args, {
    env: { ...process.env, ...env },
    timeout: timeoutMs,
    maxBuffer: 2 * 1024 * 1024,
  })
  return trimOutput ? stdout.trim() : stdout
}

export async function waitReady(
  check: () => Promise<void>,
  seconds: number,
  pause: (milliseconds: number) => Promise<unknown> = delay,
) {
  const deadline = Date.now() + seconds * 1000
  let last: unknown
  do {
    try {
      await check()
      return
    } catch (error) {
      last = error
    }
    await pause(250)
  } while (Date.now() < deadline)
  throw new Error('Readiness deadline exceeded', { cause: last })
}

export interface HostPaths {
  root: string
  edgeDirectory: string
  edgeContainer: string
}

export function memoryMiB(value: string) {
  const match = /^(\d+(?:\.\d+)?)\s*(B|KiB|MiB|GiB)\s*\//.exec(value)
  if (!match) throw new Error('Cannot measure current application memory')
  return (
    Number(match[1]) *
    (
      { B: 1 / 1024 ** 2, KiB: 1 / 1024, MiB: 1, GiB: 1024 } as Record<
        string,
        number
      >
    )[match[2]!]!
  )
}
type OfflineRollback = {
  toolBundle: string
  target: DeploymentRecord
  current: DeploymentRecord
}

export async function rollbackOffline(
  paths: HostPaths,
  toolBundle: string,
  run: Execute = execute,
  request: typeof fetch = fetch,
  signal?: AbortSignal,
) {
  const state = resolve(paths.root, 'state/production')
  const read = async (file: string) =>
    JSON.parse(
      await fs.readFile(resolve(state, file), 'utf8'),
    ) as DeploymentRecord
  const [target, current] = await Promise.all([
    read('previous.json'),
    read('current.json'),
  ])
  const commit = current.release.sourceCommit
  if (resolve(toolBundle) !== resolve(paths.root, 'tooling/releases', commit))
    throw new Error(
      'Offline rollback requires the currently deployed verified bundle',
    )
  const publication = publicationRelease(current)
  if (
    !publication.configuration.publication ||
    !target.configuration.publication
  )
    throw new Error('Both releases must support publication snapshots')
  const bundle = resolve(
    paths.root,
    'tooling/releases',
    target.release.sourceCommit,
  )
  return deployOnHost(bundle, paths, run, request, publication, {
    signal,
    offline: { toolBundle, target, current },
  })
}

export async function deployOnHost(
  bundle: string,
  paths: HostPaths,
  run: Execute = execute,
  request: typeof fetch = fetch,
  selectedPublication?: PublicationRelease,
  options: {
    signal?: AbortSignal
    availableMemoryMiB?: () => Promise<number>
    offline?: OfflineRollback
  } = {},
) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/.test(paths.edgeContainer))
    throw new Error('Invalid edge container')
  await assertNoSymlinks(paths.root)
  await assertNoSymlinks(paths.edgeDirectory)
  await assertNoSymlinks(bundle)
  const stateRoot = resolve(paths.root, 'state')
  await fs.mkdir(stateRoot, { recursive: true })
  await syncDirectory(paths.root)
  return withLock(resolve(stateRoot, 'deploy.lock'), () =>
    withLock(resolve(paths.edgeDirectory, 'deploy.lock'), async () => {
      // An orphan journal still needs recovery even if its old profile is unsupported.
      const stateDirectories = await fs.readdir(stateRoot, {
        withFileTypes: true,
      })
      for (const directory of [
        stateRoot,
        ...stateDirectories
          .filter((entry) => entry.isDirectory())
          .map((entry) => resolve(stateRoot, entry.name)),
      ]) {
        try {
          await fs.access(resolve(directory, 'pending.json'))
          throw new Error('Unrecovered deployment journal')
        } catch (error) {
          if (!(
            error instanceof Error &&
            'code' in error &&
            error.code === 'ENOENT'
          ))
            throw error
        }
      }
      const legacyState = await fs.readdir(stateRoot)
      if (
        legacyState.includes('current.json') ||
        legacyState.includes('previous.json')
      )
        throw new Error(
          'Unscoped deployment state; reconcile its environment before promotion',
        )
      const profileBytes = await fs.readFile(
        resolve(paths.root, 'profile.json'),
        'utf8',
      )
      const operatorProfile = profileSchema.parse(JSON.parse(profileBytes))
      const offline = options.offline
      const profile = offline
        ? profileSchema.parse(offline.target.profile)
        : operatorProfile
      if (
        offline &&
        sha256(serialize(profile)) !== offline.target.profileSha256
      )
        throw new Error('Offline rollback profile checksum mismatch')
      const state = resolve(stateRoot, profile.environment)
      await fs.mkdir(state, { recursive: true })
      await syncDirectory(stateRoot)
      const manifestBytes = await fs.readFile(
        resolve(bundle, 'manifest.json'),
        'utf8',
      )
      const configBytes = await fs.readFile(
        resolve(bundle, 'configuration.json'),
        'utf8',
      )
      const { record, manifest, configuration } = readRelease(
        JSON.parse(await fs.readFile(resolve(bundle, 'release.json'), 'utf8')),
        manifestBytes,
        configBytes,
      )
      let toolingConfiguration = configuration
      let toolingRoot = resolve(paths.root, 'tooling')
      if (offline) {
        if (
          !isDeepStrictEqual(
            { release: record, manifest, configuration },
            {
              release: offline.target.release,
              manifest: offline.target.manifest,
              configuration: offline.target.configuration,
            },
          ) ||
          !isDeepStrictEqual(
            JSON.parse(
              await fs.readFile(resolve(state, 'previous.json'), 'utf8'),
            ),
            offline.target,
          )
        )
          throw new Error(
            'Offline rollback target changed or differs from the retained bundle',
          )
        await assertNoSymlinks(offline.toolBundle)
        toolingRoot = offline.toolBundle
        const trusted = readRelease(
          JSON.parse(
            await fs.readFile(resolve(toolingRoot, 'release.json'), 'utf8'),
          ),
          await fs.readFile(resolve(toolingRoot, 'manifest.json'), 'utf8'),
          await fs.readFile(resolve(toolingRoot, 'configuration.json'), 'utf8'),
        )
        if (
          !isDeepStrictEqual(trusted.record, offline.current.release) ||
          !isDeepStrictEqual(trusted.manifest, offline.current.manifest) ||
          !isDeepStrictEqual(
            trusted.configuration,
            offline.current.configuration,
          )
        )
          throw new Error(
            'Current record differs from the offline rollback tooling bundle',
          )
        toolingConfiguration = trusted.configuration
      }
      await verifyTooling(
        resolve(toolingRoot, 'deploy.mjs'),
        toolingConfiguration.toolingSha256,
      )
      await verifyTooling(
        fileURLToPath(import.meta.url),
        toolingConfiguration.toolingSha256,
      )
      const renderer = await fs.readFile(
        resolve(toolingRoot, 'renderer.sha256'),
        'utf8',
      )
      if (renderer.trim() !== toolingConfiguration.rendererSha256)
        throw new Error('Install the verified release tooling before promotion')
      const edgePath = resolve(paths.edgeDirectory, 'caddy.json')
      const edgeBytes = await fs.readFile(edgePath, 'utf8')
      const edge = JSON.parse(edgeBytes) as JsonObject
      const candidate: DeploymentRecord = {
        release: record,
        manifest,
        configuration,
        profile,
        profileSha256: sha256(serialize(profile)),
        edgeSha256: '',
        deployedAt: new Date().toISOString(),
        ...(selectedPublication ? { publication: selectedPublication } : {}),
      }
      const deliveryManifest = effectiveManifest(candidate)
      if (candidate.publication) {
        readRelease(
          candidate.publication.release,
          serialize(candidate.publication.manifest),
          serialize(candidate.publication.configuration),
        )
        if (
          !configuration.publication ||
          !candidate.publication.configuration.publication
        )
          throw new Error('Release lacks publication support')
      }
      const rendered = replaceSite(edge, renderSite(deliveryManifest, profile))
      candidate.edgeSha256 = sha256(serialize(rendered))
      let previous: DeploymentRecord | undefined
      try {
        previous = JSON.parse(
          await fs.readFile(resolve(state, 'current.json'), 'utf8'),
        ) as DeploymentRecord
      } catch (error) {
        if (!(
          error instanceof Error &&
          'code' in error &&
          error.code === 'ENOENT'
        ))
          throw error
      }
      if (offline && !isDeepStrictEqual(previous, offline.current))
        throw new Error('Current deployment changed before offline rollback')
      if (previous) {
        readRelease(
          previous.release,
          serialize(previous.manifest),
          serialize(previous.configuration),
        )
        const savedProfile = profileSchema.safeParse(previous.profile)
        if (
          !savedProfile.success ||
          sha256(serialize(savedProfile.data)) !== previous.profileSha256 ||
          savedProfile.data.environment !== profile.environment
        )
          throw new Error(
            'Previous deployment profile missing or inconsistent; reconcile saved state before promotion',
          )
      }
      const project = `nurevolution-${profile.environment}`
      const composePath = resolve(state, 'compose.yaml')
      const candidateComposePath = resolve(state, 'candidate.compose.yaml')
      const environment = (r: DeploymentRecord) => ({
        APP_IMAGE: expectedImages(r.release).app,
        APP_MEMORY_MIB: String(r.profile.appMemoryMiB),
        DEPLOY_ENVIRONMENT: r.profile.environment,
        WEB_ORIGIN: r.profile.webOrigin,
        MEDIA_ORIGIN: r.profile.mediaOrigin,
        VIRTUAL_PLAYBACK: String(r.profile.virtualPlayback ?? false),
        MEDIA_AUDIO_ROOT: resolve(paths.root, 'media/audio'),
        PUBLICATION_ROOT: resolve(
          paths.root,
          'publications',
          publicationRelease(r).release.sourceCommit,
        ),
      })
      const compose = (
        r: DeploymentRecord,
        args: string[],
        file = composePath,
      ) =>
        run(
          'docker',
          ['compose', '-p', project, '-f', file, ...args],
          environment(r),
        )
      const appId = (file = candidateComposePath, all = false) =>
        bounded(
          'docker',
          [
            'compose',
            '-p',
            project,
            '-f',
            file,
            'ps',
            ...(all ? ['-aq'] : ['-q', '--status', 'running']),
            'app',
          ],
          environment(candidate),
        )
      const probeName = `${project}-probe-${record.sourceCommit}`
      let deadline: number | undefined
      const remaining = () => {
        if (deadline === undefined) return undefined
        const milliseconds = deadline - Date.now()
        if (milliseconds <= 0)
          throw new Error('Deployment operation deadline exceeded')
        return milliseconds
      }
      const bounded: Execute = (command, args, env, timeout, trimOutput) =>
        run(
          command,
          args,
          env,
          Math.min(timeout ?? 300_000, remaining() ?? 300_000),
          trimOutput,
        )
      const mutate: Execute = async (command, args, env) => {
        const timeout = remaining()
        try {
          return await run(command, args, env, timeout)
        } catch (cause) {
          // A nonzero client exit does not acknowledge every daemon request.
          // In particular, transport errors can look like ordinary exit code 1.
          throw new RecoveryRequired(
            `Docker operation may still be in flight: ${args.join(' ')}`,
            { cause },
          )
        }
      }
      const composeMutation = (
        r: DeploymentRecord,
        args: string[],
        file = composePath,
      ) =>
        mutate(
          'docker',
          ['compose', '-p', project, '-f', file, ...args],
          environment(r),
        )
      const availableMemoryMiB =
        options.availableMemoryMiB ??
        (async () => {
          const mem = await fs.readFile('/proc/meminfo', 'utf8')
          return Number(/MemAvailable:\s+(\d+)/.exec(mem)?.[1]) / 1024
        })
      const memoryBudget = (r: DeploymentRecord) =>
        r.profile.appMemoryMiB + r.profile.reserveMemoryMiB
      const requireMemory = async (
        records: DeploymentRecord[],
        reclaimableMiB = 0,
      ) => {
        const available = await availableMemoryMiB()
        const required = Math.max(...records.map(memoryBudget))
        if (
          !Number.isFinite(available) ||
          available + reclaimableMiB < required
        )
          throw new Error(
            `Insufficient memory headroom: ${available} MiB available, ${reclaimableMiB} MiB reclaimable, ${required} MiB required`,
          )
      }
      const timedRequest: typeof fetch = (input, init) => {
        const timeout = remaining()
        if (timeout === undefined) return request(input, init)
        const signal = AbortSignal.timeout(timeout)
        return request(input, {
          ...init,
          signal: init?.signal
            ? AbortSignal.any([init.signal, signal])
            : signal,
        })
      }
      const runProbe = async (id: string, r: DeploymentRecord) =>
        assertPublicationFeed(
          environment(r).PUBLICATION_ROOT,
          r,
          await bounded(
            'docker',
            [
              'exec',
              id,
              'node',
              '--input-type=module',
              '-e',
              publicationProbe(r),
            ],
            undefined,
            undefined,
            false,
          ),
        )
      const waitForApp = (id: string, r: DeploymentRecord) =>
        waitReady(
          async () => {
            await bounded('docker', [
              'exec',
              id,
              'node',
              '-e',
              `const r=await fetch('http://127.0.0.1:3000/api/health',{signal:AbortSignal.timeout(4000)});const b=await r.json();if(!r.ok||b.release!==${JSON.stringify(r.release.sourceCommit)})process.exit(1)`,
            ])
          },
          Math.min(
            r.profile.readinessSeconds,
            (remaining() ?? Infinity) / 1000,
          ),
        )
      const addedAudio = (r: DeploymentRecord) => {
        const manifest = effectiveManifest(r)
        if (!previous) return []
        const accepted = offline ? manifest : effectiveManifest(previous)
        const slugs = new Set(
          manifest.episodes
            .filter(
              (item) =>
                !accepted.episodes.some((old) => isDeepStrictEqual(old, item)),
            )
            .map(({ slug }) => slug),
        )
        return manifest.assets.filter(
          (e) =>
            e.public &&
            e.asset.kind === 'audio' &&
            (!accepted.assets.some(
              (old) => old.public && isDeepStrictEqual(old.asset, e.asset),
            ) ||
              e.episodeSlugs.some((slug) => slugs.has(slug))),
        )
      }
      const probeRoutes = async (r: DeploymentRecord) => {
        const manifest = effectiveManifest(r)
        const assets = addedAudio(r)
        const slugs = new Set(
          assets.flatMap((entry) => entry.downloads.map(({ slug }) => slug)),
        )
        if (assets.length)
          await checkMediaHttp(
            {
              ...manifest,
              assets,
              episodes: manifest.episodes.filter((episode) =>
                slugs.has(episode.slug),
              ),
            },
            { web: r.profile.webOrigin, media: r.profile.mediaOrigin },
            false,
            timedRequest,
            true,
          )
      }
      const checkResource = async (url: string, r: DeploymentRecord) => {
        const path = new URL(url)
        const response = await timedRequest(
          r.profile.webOrigin + path.pathname + path.search,
          {
            method: 'HEAD',
            redirect: 'error',
            cache: 'no-store',
            signal: AbortSignal.timeout(10_000),
          },
        )
        if (!response.ok)
          throw new Error('Advertised resource unavailable: ' + path.pathname)
      }
      const confirmRoutes = async (config: JsonObject) => {
        const routes = (
          config.apps as {
            http: { servers: { https: { routes: Array<JsonObject> } } }
          }
        ).http.servers.https.routes
        const loaded = JSON.parse(
          await bounded('docker', [
            'exec',
            paths.edgeContainer,
            'wget',
            '-qO-',
            '--header=Host: localhost:2019',
            'http://127.0.0.1:2019/config/apps/http/servers/https/routes/',
          ]),
        ) as Array<JsonObject>
        const site = (r: JsonObject) => r['@id'] === 'nurevolution'
        if (!isDeepStrictEqual(loaded.filter(site), routes.filter(site)))
          throw new Error(
            'Loaded nurevolution routes differ from the verified configuration',
          )
      }
      const edgeCommand = (args: string[]) =>
        run('docker', ['exec', paths.edgeContainer, 'caddy', ...args])
      const activate = async (bytes: string, verify = false) => {
        try {
          await atomicWrite(edgePath, bytes, 0o644)
        } catch (cause) {
          throw new RecoveryRequired(
            'Cannot confirm durable Caddy configuration',
            { cause },
          )
        }
        try {
          await mutate('docker', [
            'exec',
            paths.edgeContainer,
            'caddy',
            'reload',
            '--config',
            '/etc/caddy/caddy.json',
          ])
        } catch (cause) {
          if (cause instanceof RecoveryRequired) {
            const response = cause.cause as
              | {
                  code?: number
                  killed?: boolean
                  signal?: string | null
                  stderr?: string
                }
              | undefined
            // This final CLI line reports a completed response from the Caddy
            // admin endpoint. A Docker or HTTP transport failure proves no such thing.
            if (
              response?.code === 1 &&
              !response.killed &&
              !response.signal &&
              typeof response.stderr === 'string' &&
              /^Error: sending configuration to instance: caddy responded with error: HTTP 400: \{"error":"loading config: .+"\}$/.test(
                response.stderr.trimEnd().split('\n').at(-1) ?? '',
              )
            )
              throw new Error('Caddy rejected configuration reload', {
                cause,
              })
          }
          throw cause
        }
        if (verify) await confirmRoutes(JSON.parse(bytes))
      }
      const driver: DeploymentDriver = {
        async preflight() {
          const current = previous ? await appId(composePath) : ''
          const reclaimableMiB = current
            ? memoryMiB(
                await run('docker', [
                  'stats',
                  '--no-stream',
                  '--format',
                  '{{.MemUsage}}',
                  current,
                ]),
              )
            : 0
          await requireMemory(
            previous ? [candidate, previous] : [candidate],
            reclaimableMiB,
          )
          const disk = await fs.statfs(paths.root)
          if (disk.bavail * disk.bsize < profile.minimumFreeDiskMiB * 1024 ** 2)
            throw new Error('Insufficient disk headroom')
          await checkAssets(deliveryManifest, resolve(paths.root, 'media'))
          await fs.mkdir(resolve(paths.root, 'releases'), { recursive: true })
          const edgeId = await run('docker', [
            'inspect',
            '--format',
            '{{.Image}}',
            paths.edgeContainer,
          ])
          if (
            (await imageConfigDigest(edgeId, run, paths.root)) !==
            record.caddyImageId
          ) {
            const policy = await run('docker', [
              'inspect',
              '--format',
              '{{index .Config.Labels "net.nurevolution.caddy-policy"}}',
              paths.edgeContainer,
            ])
            const binary = await run('docker', [
              'exec',
              paths.edgeContainer,
              'sha256sum',
              '/usr/bin/caddy',
            ])
            if (
              policy !== configuration.caddyDockerfileSha256 ||
              binary.split(/\s+/)[0] !== record.caddyBinarySha256
            )
              throw new Error(
                'Shared edge differs from the verified Caddy binary/build policy; reconcile separately',
              )
          }
        },
        async prepare() {
          if (!offline)
            await run('docker', ['pull', expectedImages(record).app])
          const image = JSON.parse(
            await run('docker', [
              'image',
              'inspect',
              expectedImages(record).app,
            ]),
          ) as {
            RepoDigests?: string[]
            Config?: { Labels?: Record<string, string> }
          }[]
          if (
            !image[0]?.RepoDigests?.includes(expectedImages(record).app) ||
            image[0]?.Config?.Labels?.['org.opencontainers.image.revision'] !==
              record.sourceCommit ||
            (await imageConfigDigest(
              expectedImages(record).app,
              run,
              paths.root,
            )) !== record.imageId
          )
            throw new Error('Image identity mismatch')
          if (previous)
            await run('docker', [
              'image',
              'inspect',
              expectedImages(previous.release).app,
            ])
          if (configuration.publication) {
            const publication = publicationRelease(candidate)
            const destination = environment(candidate).PUBLICATION_ROOT
            try {
              await fs.access(destination)
            } catch (error) {
              if (!(
                error instanceof Error &&
                'code' in error &&
                error.code === 'ENOENT'
              ))
                throw error
              // Extract only from the verified image. Never trust an incoming archive.
              if (publication.release.imageDigest !== record.imageDigest)
                throw new Error('Retained publication snapshot missing', {
                  cause: error,
                })
              const parent = resolve(paths.root, 'publications')
              await fs.mkdir(parent, { recursive: true, mode: 0o755 })
              const staging = await fs.mkdtemp(resolve(parent, '.extract-'))
              let container = ''
              try {
                container = (
                  await run('docker', ['create', expectedImages(record).app])
                ).trim()
                if (!container)
                  throw new Error('Missing publication extraction container', {
                    cause: error,
                  })
                await run('docker', [
                  'cp',
                  container + ':/app/.output/publication/.',
                  staging,
                ])
                await verifyPublication(staging, publication)
                await fs.chmod(staging, 0o755)
                await fs.rename(staging, destination)
                await syncDirectory(parent)
              } finally {
                if (container) await run('docker', ['rm', container])
                await fs.rm(staging, { recursive: true, force: true })
              }
            }
            await verifyPublication(destination, publication)
          }
          await atomicWrite(candidateComposePath, configuration.compose)
          await compose(candidate, ['config', '--quiet'], candidateComposePath)
          await atomicWrite(
            resolve(paths.edgeDirectory, 'candidate.json'),
            serialize(rendered),
            0o644,
          )
          await edgeCommand([
            'validate',
            '--config',
            '/etc/caddy/candidate.json',
          ])
        },
        async prepareRecovery(original, fallback) {
          if (fallback !== original) {
            const existing = await run('docker', [
              'ps',
              '-aq',
              '--filter',
              'name=^/' + probeName + '$',
            ])
            if (existing)
              throw new RecoveryRequired(
                'An unresolved fallback probe already exists: ' + probeName,
              )
          }

          if (original.configuration.publication) {
            await verifyPublication(
              environment(original).PUBLICATION_ROOT,
              publicationRelease(original),
            )
          }
          if (fallback !== original) {
            const config = serialize(
              replaceSite(
                edge,
                renderSite(effectiveManifest(fallback), fallback.profile),
              ),
            )
            fallback.edgeSha256 = sha256(config)
            await atomicWrite(
              resolve(paths.edgeDirectory, 'fallback.json'),
              config,
              0o644,
            )
            await edgeCommand([
              'validate',
              '--config',
              '/etc/caddy/fallback.json',
            ])
          }
          if (!equivalentPublication(original, candidate)) return
          const id = await appId()
          if (!id)
            throw new Error('Missing accepted app for equivalent publication')
          const [actual] = JSON.parse(
            await run('docker', ['inspect', id]),
          ) as Array<{
            Image: string
            Mounts: { Source: string; Destination: string; RW: boolean }[]
            Config: { Env: string[] }
          }>
          if (
            !actual ||
            (await imageConfigDigest(actual.Image, run, paths.root)) !==
              original.release.imageId ||
            !actual.Config.Env.includes('NUXT_PUBLICATION_ROOT=/publication') ||
            !actual.Mounts.some(
              ({ Source, Destination, RW }) =>
                Source === environment(original).PUBLICATION_ROOT &&
                Destination === '/publication' &&
                !RW,
            )
          )
            throw new Error(
              'Accepted app image or publication mount differs from the saved record',
            )
          await runProbe(id, original)
        },
        checkMemory: requireMemory,
        startWindow() {
          deadline = Date.now() + 120_000
        },
        async prepareFallback(fallback) {
          deadline = Date.now() + 60_000
          let cleanup = false
          let failure: { error: unknown } | undefined
          try {
            options.signal?.throwIfAborted()
            const id = await mutate('docker', [
              'create',
              '--name',
              probeName,
              '--label',
              'net.nurevolution.deployment-probe=' + record.sourceCommit,
              '--network',
              'none',
              '--read-only',
              '--init',
              '--memory',
              fallback.profile.appMemoryMiB + 'm',
              '--memory-swap',
              fallback.profile.appMemoryMiB + 'm',
              '--pids-limit',
              '64',
              '--cap-drop',
              'ALL',
              '--security-opt',
              'no-new-privileges:true',
              '--tmpfs',
              '/tmp:size=16m,mode=1777',
              '--mount',
              `type=bind,src=${environment(fallback).PUBLICATION_ROOT},dst=/publication,readonly`,
              '--mount',
              `type=bind,src=${environment(fallback).MEDIA_AUDIO_ROOT},dst=/media/audio,readonly`,
              '-e',
              'NUXT_PUBLICATION_ROOT=/publication',
              '-e',
              'NUXT_AUDIO_ROOT=/media/audio',
              '-e',
              'NUXT_VIRTUAL_PLAYBACK=' +
                String(fallback.profile.virtualPlayback ?? false),
              expectedImages(fallback.release).app,
            ])
            cleanup = true
            if (!id)
              throw new Error('Missing fallback verification container ID')
            options.signal?.throwIfAborted()
            await mutate('docker', ['start', probeName])
            await waitForApp(probeName, fallback)
            await runProbe(probeName, fallback)
          } catch (error) {
            if (error instanceof RecoveryRequired) throw error
            failure = { error }
          }
          try {
            deadline = Date.now() + 10_000
            if (cleanup) await mutate('docker', ['rm', '-f', probeName])
            const remainingProbe = await bounded('docker', [
              'ps',
              '-aq',
              '--filter',
              'name=^/' + probeName + '$',
            ])
            if (remainingProbe)
              throw new Error('Fallback verification container still exists')
          } catch (cause) {
            throw new RecoveryRequired(
              'Cannot confirm fallback probe cleanup: ' + probeName,
              { cause },
            )
          } finally {
            deadline = undefined
          }
          if (failure) throw failure.error
        },
        async stop() {
          try {
            if (!(await appId(candidateComposePath, true))) return
            await composeMutation(
              candidate,
              ['stop', 'app'],
              candidateComposePath,
            )
            await composeMutation(
              candidate,
              ['rm', '-f', 'app'],
              candidateComposePath,
            )
            if (await appId(candidateComposePath, true))
              throw new Error('Owned app container still exists')
          } catch (cause) {
            throw new RecoveryRequired(
              'Cannot confirm owned app has stopped: ' + project,
              { cause },
            )
          }
        },
        async start(r) {
          try {
            await atomicWrite(composePath, r.configuration.compose)
          } catch (cause) {
            throw new RecoveryRequired(
              'Cannot confirm durable app configuration',
              { cause },
            )
          }
          await composeMutation(r, [
            'up',
            '-d',
            '--no-deps',
            '--pull',
            'never',
            'app',
          ])
        },
        async ready(r) {
          const id = await appId()
          if (!id) throw new Error('Missing app container')
          await waitForApp(id, r)
          if (r.configuration.publication) await runProbe(id, r)
        },
        async activate(beforeStart) {
          await activate(serialize(rendered), beforeStart)
          if (beforeStart) await probeRoutes(candidate)
        },
        async accept(r) {
          if (r.profile.virtualPlayback)
            await checkVirtualPlayback(
              { web: r.profile.webOrigin, media: r.profile.mediaOrigin },
              timedRequest,
            )
          for (const path of [
            '/api/health',
            '/',
            '/api/episodes',
            '/feed/podcast',
          ]) {
            const response = await timedRequest(r.profile.webOrigin + path, {
              signal: AbortSignal.timeout(10_000),
              redirect: 'error',
              cache: 'no-store',
            })
            if (!response.ok)
              throw new Error(`HTTPS acceptance failed: ${path}`)
            if (path === '/api/health') {
              const body = (await response.json()) as { release?: string }
              if (body.release !== r.release.sourceCommit)
                throw new Error('HTTPS release identity mismatch')
            } else if (
              path === '/feed/podcast' &&
              r.configuration.publication
            ) {
              const feed = await assertPublicationFeed(
                environment(r).PUBLICATION_ROOT,
                r,
                await response.text(),
              )
              const original = previous?.configuration.publication
                ? await publicationArchive(
                    environment(previous).PUBLICATION_ROOT,
                    previous,
                  )
                : undefined
              for (const episode of previous ? feed.episodes : []) {
                const accepted = original?.episodes.find(
                  (item) => item.guid === episode.guid,
                )
                if (accepted?.rss.artworkUrl !== episode.rss.artworkUrl)
                  await checkResource(episode.rss.artworkUrl, r)
                if (
                  episode.rss.chaptersUrl &&
                  accepted?.rss.chaptersUrl !== episode.rss.chaptersUrl
                )
                  await checkResource(episode.rss.chaptersUrl, r)
              }
            } else await response.arrayBuffer()
          }
          const acceptedManifest = effectiveManifest(r)
          const audio = acceptedManifest.assets.find(
            (entry) =>
              entry.public &&
              entry.asset.kind === 'audio' &&
              entry.downloads.length > 0,
          )
          if (!audio)
            throw new Error(
              'No public audio available for deployment acceptance',
            )
          const audios = [...new Set([audio, ...addedAudio(r)])]
          const slugs = new Set(
            audios.flatMap((entry) => entry.downloads.map(({ slug }) => slug)),
          )
          await checkMediaHttp(
            {
              ...acceptedManifest,
              assets: [
                ...audios,
                ...acceptedManifest.assets
                  .filter(
                    (entry) => entry.public && entry.asset.kind === 'artwork',
                  )
                  .slice(0, 1),
              ],
              episodes: acceptedManifest.episodes.filter((episode) =>
                slugs.has(episode.slug),
              ),
            },
            { web: r.profile.webOrigin, media: r.profile.mediaOrigin },
            false,
            timedRequest,
          )
        },
        async restoreEdge(r) {
          await activate(
            r && r !== previous
              ? serialize(
                  replaceSite(
                    edge,
                    renderSite(effectiveManifest(r), r.profile),
                  ),
                )
              : edgeBytes,
            !!r && r !== previous,
          )
          if (r && r !== previous) await probeRoutes(r)
        },
      }
      return deployRelease(state, candidate, previous, driver, {
        signal: options.signal,
        routesBeforeStart: !!offline,
        recovery: { project, probeName, originalEdge: edge },
      })
    }),
  )
}
