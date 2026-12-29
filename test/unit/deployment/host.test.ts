import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import {
  deployOnHost,
  rollbackOffline,
  execute,
  waitReady,
  memoryMiB,
  type Execute,
} from '../../../tools/deploy/host.ts'
import { serialize, sha256 } from '../../../tools/deploy/manifest.ts'
import type { Profile } from '../../../tools/deploy/render-config.ts'
import {
  releaseFixture,
  imageConfiguration,
  imageArchiveCommands,
} from './fixtures.ts'
import profile from '../../../deploy/profile.example.json'
import edge from '../../../deploy/caddy/initial.example.json'
import * as playbackAudit from '../../../tools/deploy/check-playback'
import { serializePodcastRss } from '../../../server/rss/serialize.ts'
import { publicationArchive } from '../../../tools/deploy/publication.ts'
import { prepareBundle } from '../../../tools/deploy/build.ts'
import type { DeploymentRecord } from '../../../tools/deploy/release.ts'

vi.mock('../../../tools/deploy/stage-assets.ts', () => ({
  checkAssets: vi.fn(async () => ({ files: 156 })),
}))
const directories: string[] = []
afterEach(async () => {
  for (const directory of directories.splice(0))
    await fs.rm(directory, { recursive: true, force: true })
  vi.restoreAllMocks()
})
async function fixture(publication = false) {
  const root = await fs.mkdtemp(resolve(tmpdir(), 'nurevolution-host-'))
  directories.push(root)
  const edgeDirectory = resolve(root, 'edge'),
    bundle = resolve(root, 'bundle')
  for (const dir of [edgeDirectory, bundle, resolve(root, 'tooling')])
    await fs.mkdir(dir)
  const record: DeploymentRecord = releaseFixture()
  const tooling = await fs.readFile(
    new URL('../../../tools/deploy/host.ts', import.meta.url),
  )
  record.configuration.toolingSha256 = sha256(tooling)
  const snapshot = resolve(root, 'source-snapshot')
  if (publication) {
    await fs.writeFile(resolve(bundle, 'deploy.mjs'), tooling)
    const prepared = await prepareBundle(
      bundle,
      record.release.sourceCommit,
      new Date().toISOString(),
      snapshot,
    )
    record.configuration = prepared.configuration
    record.manifest = prepared.manifest
    record.release.mediaManifestSha256 = sha256(serialize(record.manifest))
  }
  record.release.configurationSha256 = sha256(serialize(record.configuration))
  await fs.writeFile(resolve(root, 'tooling/deploy.mjs'), tooling)
  for (const key of ['release', 'configuration', 'manifest'] as const)
    await fs.writeFile(resolve(bundle, key + '.json'), serialize(record[key]))
  await fs.writeFile(resolve(root, 'profile.json'), serialize(profile))
  await fs.writeFile(
    resolve(root, 'tooling/renderer.sha256'),
    record.configuration.rendererSha256,
  )
  await fs.writeFile(resolve(edgeDirectory, 'caddy.json'), serialize(edge))
  const archive = imageArchiveCommands((image) =>
    imageConfiguration(
      image === record.release.caddyImageId
        ? 'caddy'
        : image.startsWith('ghcr.io/')
          ? 'app'
          : 'other',
    ),
  )
  let running = false
  let activeRoot = snapshot
  let probeRoot = snapshot
  let activeCommit = record.release.sourceCommit
  let originalCommit = activeCommit
  let originalDigest = record.release.imageDigest
  const feed = async (source: string) =>
    serializePodcastRss(await publicationArchive(source, record))
  const run = vi.fn<Execute>(async (command, args, env) => {
    const output = archive(command, args)
    if (output !== undefined) return output
    if (args[0] === 'create') {
      const mount = args.find((value) =>
        value.endsWith(',dst=/publication,readonly'),
      )
      if (mount)
        probeRoot = mount.slice(
          'type=bind,src='.length,
          -',dst=/publication,readonly'.length,
        )
      return 'extract-container'
    }
    if (args[0] === 'cp') {
      await fs.cp(snapshot, args[2]!, { recursive: true })
      return ''
    }
    if (args[0] === 'exec' && args.includes('--input-type=module'))
      return feed(args[1]?.includes('-probe-') ? probeRoot : activeRoot)
    if (args[0] === 'exec' && args.includes('wget'))
      return JSON.stringify(
        JSON.parse(
          await fs.readFile(resolve(edgeDirectory, 'caddy.json'), 'utf8'),
        ).apps.http.servers.https.routes,
      )
    if (args[0] === 'inspect' && args[1] === 'app-container')
      return JSON.stringify([
        {
          Image: 'ghcr.io/old',
          Config: { Env: ['NUXT_PUBLICATION_ROOT=/publication'] },
          Mounts: [
            { Source: activeRoot, Destination: '/publication', RW: false },
          ],
        },
      ])
    if (args[0] === 'inspect') return record.release.caddyImageId
    if (args[0] === 'image')
      return JSON.stringify([
        {
          Id: record.release.imageId,
          RepoDigests: [
            'ghcr.io/treyturner/nurevolution.net@' + record.release.imageDigest,
          ],
          Config: {
            Labels: {
              'org.opencontainers.image.revision': record.release.sourceCommit,
            },
          },
        },
      ])
    if (args[0] === 'compose') {
      if (args.includes('ps')) return running ? 'app-container' : ''
      if (args.includes('stop')) running = false
      if (args.includes('up')) {
        running = true
        activeRoot = env!.PUBLICATION_ROOT!
        activeCommit = env!.APP_IMAGE!.endsWith(originalDigest)
          ? originalCommit
          : record.release.sourceCommit
      }
    }
    if (args[0] === 'stats') return '128MiB / 384MiB'
    return ''
  })
  const respond = async (
    input: Parameters<typeof fetch>[0],
    init: Parameters<typeof fetch>[1],
    currentProfile: Pick<Profile, 'webOrigin' | 'mediaOrigin'>,
  ) => {
    const url = new URL(String(input))
    if (
      ![currentProfile.webOrigin, currentProfile.mediaOrigin].includes(
        url.origin,
      )
    )
      return new Response(null, { status: 404 })
    if (
      url.origin === currentProfile.webOrigin &&
      url.pathname.startsWith('/downloads/')
    )
      return new Response(null, {
        status: 307,
        headers: { location: currentProfile.mediaOrigin + url.pathname },
      })
    const entry = record.manifest.assets.find(
      (item) =>
        new URL(item.asset.url).pathname === url.pathname ||
        item.downloads.some(
          (download) => '/downloads/' + download.slug === url.pathname,
        ),
    )
    if (entry) {
      const download = entry.downloads.find(
        (item) => '/downloads/' + item.slug === url.pathname,
      )
      const headers: Record<string, string> = {
        'content-length': String(entry.asset.byteLength),
        'content-type': download
          ? 'application/octet-stream'
          : entry.asset.mediaType,
      }
      if (download) headers['content-disposition'] = download.disposition
      if (init?.method === 'HEAD') return new Response(null, { headers })
      const length = Math.min(1024, entry.asset.byteLength)
      return new Response(new Uint8Array(length), {
        status: 206,
        headers: {
          ...headers,
          'content-length': String(length),
          'content-range': `bytes 0-${length - 1}/${entry.asset.byteLength}`,
        },
      })
    }
    return new Response(
      url.pathname === '/api/health'
        ? JSON.stringify({ release: activeCommit })
        : url.pathname === '/feed/podcast' && publication
          ? await feed(activeRoot)
          : 'ok',
    )
  }
  const request = vi.fn<typeof fetch>(async (input, init) =>
    respond(
      input,
      init,
      JSON.parse(await fs.readFile(resolve(root, 'profile.json'), 'utf8')),
    ),
  )
  const paths = { root, edgeDirectory, edgeContainer: 'shared-edge' }
  const changePublication = async (remappedAudio = false) => {
    originalCommit = record.release.sourceCommit
    originalDigest = record.release.imageDigest
    const show = resolve(snapshot, 'content/show.json')
    const raw = JSON.parse(await fs.readFile(show, 'utf8'))
    raw.title += ' fixture'
    await fs.writeFile(show, serialize(raw))
    record.configuration.publication!.files.find(
      (entry) => entry.path === 'content/show.json',
    )!.sha256 = sha256(await fs.readFile(show))
    if (remappedAudio) {
      const target = record.manifest.assets
        .filter((entry) => entry.public && entry.asset.kind === 'audio')
        .at(-1)!.asset
      target.sha256 = sha256(
        'fixture media bytes updated at the same enclosure',
      )
      for (const path of [
        'content/assets.json',
        'playback/manifest.json',
      ] as const) {
        const file = resolve(snapshot, path)
        const document = JSON.parse(await fs.readFile(file, 'utf8'))
        if (path === 'content/assets.json') {
          document.assets.find(
            (asset: { id: string }) => asset.id === target.id,
          ).sha256 = target.sha256
        } else {
          document.entries.find(
            (entry: { assetId: string }) => entry.assetId === target.id,
          ).sourceSha256 = target.sha256
        }
        const bytes = serialize(document)
        await fs.writeFile(file, bytes)
        record.configuration.publication!.files.find(
          (entry) => entry.path === path,
        )!.sha256 = sha256(bytes)
      }
    }
    record.release.sourceCommit =
      record.configuration.sourceCommit =
      record.manifest.sourceCommit =
        'b'.repeat(40)
    record.release.imageDigest = 'sha256:' + '9'.repeat(64)
    record.release.configurationSha256 = sha256(serialize(record.configuration))
    record.release.mediaManifestSha256 = sha256(serialize(record.manifest))
    for (const key of ['release', 'configuration', 'manifest'] as const)
      await fs.writeFile(resolve(bundle, key + '.json'), serialize(record[key]))
  }
  return {
    root,
    paths,
    bundle,
    run,
    request,
    respond,
    record,
    changePublication,
  }
}

it('verifies equivalent publication inside the accepted app before stopping it', async () => {
  const f = await fixture(true)
  await deployOnHost(f.bundle, f.paths, f.run, f.request)
  f.run.mockClear()
  await deployOnHost(f.bundle, f.paths, f.run, f.request)
  expect(
    f.run.mock.calls.some(([, a]) => a[0] === 'cp' || a[0] === 'create'),
  ).toBe(false)
  const probe = f.run.mock.calls.findIndex(
    ([, a]) => a[0] === 'exec' && a.includes('--input-type=module'),
  )
  const stop = f.run.mock.calls.findIndex(([, a]) => a.includes('stop'))
  expect(probe).toBeGreaterThanOrEqual(0)
  expect(probe).toBeLessThan(stop)
  const saved = JSON.parse(
    await fs.readFile(
      resolve(f.root, 'state/production/previous.json'),
      'utf8',
    ),
  )
  expect(saved.release).toEqual(f.record.release)
  expect(saved.publication).toBeUndefined()
})

it('checks actual memory around a sequential changed-publication swap', async () => {
  const f = await fixture(true)
  await fs.writeFile(
    resolve(f.root, 'profile.json'),
    serialize({ ...profile, appMemoryMiB: 256, reserveMemoryMiB: 192 }),
  )
  await deployOnHost(f.bundle, f.paths, f.run, f.request)
  await f.changePublication()
  f.run.mockClear()
  const memory = vi.fn(async () => 448).mockResolvedValueOnce(411)
  await deployOnHost(f.bundle, f.paths, f.run, f.request, undefined, {
    availableMemoryMiB: memory,
  })
  const commands = f.run.mock.calls.map(([, args]) => args)
  const find = (predicate: (args: string[]) => boolean) =>
    commands.findIndex(predicate)
  const stop = find((a) => a.includes('stop'))
  const probe = find((a) => a[0] === 'start' && a[1]!.includes('-probe-'))
  const remove = find(
    (a) => a[0] === 'rm' && a[2]?.includes('-probe-') === true,
  )
  const loaded = find((a) => a.includes('wget'))
  const candidate = find((a) => a.includes('up'))
  expect(stop).toBeLessThan(probe)
  expect(probe).toBeLessThan(remove)
  expect(remove).toBeLessThan(loaded)
  expect(loaded).toBeLessThan(candidate)
  expect(memory).toHaveBeenCalledTimes(3)
})

it('rejects a tampered cached snapshot before stopping the app', async () => {
  const f = await fixture(true)
  await deployOnHost(f.bundle, f.paths, f.run, f.request)
  await fs.writeFile(
    resolve(
      f.root,
      'publications',
      f.record.release.sourceCommit,
      'content/show.json',
    ),
    '{}',
  )
  f.run.mockClear()
  await expect(
    deployOnHost(f.bundle, f.paths, f.run, f.request),
  ).rejects.toThrow('checksum')
  expect(f.run.mock.calls.some(([, a]) => a.includes('stop'))).toBe(false)
})

it('cleans an unsuccessful isolated probe and restarts the original app', async () => {
  const f = await fixture(true)
  await deployOnHost(f.bundle, f.paths, f.run, f.request)
  await f.changePublication()
  const original = f.run.getMockImplementation()!
  f.run.mockClear().mockImplementation(async (command, args, ...rest) => {
    if (
      args[0] === 'exec' &&
      args[1]?.includes('-probe-') &&
      args.includes('--input-type=module')
    )
      throw new Error('Fallback content mismatch')
    return original(command, args, ...rest)
  })
  await expect(
    deployOnHost(f.bundle, f.paths, f.run, f.request),
  ).rejects.toThrow('restored')
  expect(f.run.mock.calls.some(([, a]) => a.includes('stop'))).toBe(true)
  expect(
    f.run.mock.calls.some(
      ([, a]) => a[0] === 'rm' && a[2]?.includes('-probe-'),
    ),
  ).toBe(true)
  const current = JSON.parse(
    await fs.readFile(resolve(f.root, 'state/production/current.json'), 'utf8'),
  )
  expect(current.release.sourceCommit).not.toBe(f.record.release.sourceCommit)
  expect(current.publication).toBeUndefined()
})

it('runs bounded commands and waits through transient readiness failures', async () => {
  expect(memoryMiB('0.125GiB / 384MiB')).toBe(128)
  expect(memoryMiB('1024KiB / 384MiB')).toBe(1)
  expect(memoryMiB('1048576B / 384MiB')).toBe(1)
  await expect(
    Promise.resolve().then(() => memoryMiB('unknown')),
  ).rejects.toThrow('measure')
  expect(
    await execute(
      process.execPath,
      ['-e', 'process.stdout.write(process.env.M5_TEST!)'],
      { M5_TEST: 'ok' },
    ),
  ).toBe('ok')
  await expect(
    execute(process.execPath, ['-e', 'process.exit(2)']),
  ).rejects.toThrow()
  const check = vi
    .fn()
    .mockRejectedValueOnce(new Error('starting'))
    .mockResolvedValue(undefined)
  await waitReady(check, 1, async () => {})
  expect(check).toHaveBeenCalledTimes(2)
  await expect(
    waitReady(
      async () => {
        throw new Error('failed')
      },
      0,
      async () => {},
    ),
  ).rejects.toThrow('deadline')
})

it('validates/pulls the exact image and deploys the owned app, route and HTTPS protocol policy', async () => {
  const f = await fixture()
  const edgePath = resolve(f.paths.edgeDirectory, 'caddy.json')
  const legacyEdge = structuredClone(edge)
  Object.assign(legacyEdge.apps.http.servers.https, {
    protocols: ['h1', 'h2', 'h3'],
    listen_protocols: [['h3']],
  })
  await fs.writeFile(edgePath, serialize(legacyEdge))
  await deployOnHost(f.bundle, f.paths, f.run, f.request)
  const deployedEdge = JSON.parse(await fs.readFile(edgePath, 'utf8'))
  expect(deployedEdge.apps.http.servers.https.protocols).toEqual(['h1', 'h2'])
  expect(deployedEdge.apps.http.servers.https).not.toHaveProperty(
    'listen_protocols',
  )
  for (const name of ['candidate.json', 'caddy.json'])
    expect(
      (await fs.stat(resolve(f.paths.edgeDirectory, name))).mode & 0o777,
    ).toBe(0o644)
  expect(
    (await fs.stat(resolve(f.root, 'state/production/current.json'))).mode &
      0o777,
  ).toBe(0o600)
  expect(
    f.run.mock.calls.some(
      ([, args]) =>
        args.includes('pull') &&
        args.includes(
          'ghcr.io/treyturner/nurevolution.net@' + f.record.release.imageDigest,
        ),
    ),
  ).toBe(true)
  expect(
    f.run.mock.calls
      .filter(([, args]) => args.includes('stop'))
      .every(([, args]) => args.at(-1) === 'app'),
  ).toBe(true)
  expect(f.run.mock.calls.some(([, args]) => args.includes('down'))).toBe(false)
  expect(
    await fs.readFile(resolve(f.paths.edgeDirectory, 'caddy.json'), 'utf8'),
  ).toContain('nurevolution-production:3000')
  await deployOnHost(f.bundle, f.paths, f.run, f.request)
  expect(
    await fs.readFile(
      resolve(f.root, 'state/production/previous.json'),
      'utf8',
    ),
  ).toContain(f.record.release.imageDigest)
})

it('restores the disabled profile if virtual playback acceptance fails, then enables a verified retry', async () => {
  const f = await fixture()
  await deployOnHost(f.bundle, f.paths, f.run, f.request)
  const probe = vi
    .spyOn(playbackAudit, 'checkVirtualPlayback')
    .mockRejectedValueOnce(Error('Virtual playback range mismatch'))
  await fs.writeFile(
    resolve(f.root, 'profile.json'),
    serialize({ ...profile, virtualPlayback: true }),
  )
  await expect(
    deployOnHost(f.bundle, f.paths, f.run, f.request),
  ).rejects.toThrow('Deployment failed; restored')
  const current = JSON.parse(
    await fs.readFile(resolve(f.root, 'state/production/current.json'), 'utf8'),
  )
  expect(current.profile.virtualPlayback).toBeUndefined()
  probe.mockResolvedValue(undefined)
  await deployOnHost(f.bundle, f.paths, f.run, f.request)
  expect(probe).toHaveBeenCalledTimes(2)
  const activations = f.run.mock.calls.filter(
    ([, args]) => args[0] === 'compose' && args.includes('up'),
  )
  expect(
    activations.map(([, , environment]) => environment!.VIRTUAL_PLAYBACK),
  ).toEqual(['false', 'true', 'false', 'true'])
  expect(activations.at(-1)![2]!.MEDIA_AUDIO_ROOT).toBe(
    resolve(f.root, 'media/audio'),
  )
})

it('accepts registry-pulled containerd images whose display IDs are manifest digests', async () => {
  const f = await fixture(),
    original = f.run.getMockImplementation()!
  const archive = imageArchiveCommands((ref) =>
    imageConfiguration(
      ref === f.record.release.caddyImageDigest ? 'caddy' : 'app',
    ),
  )
  f.run.mockImplementation(async (command, args, env, timeout, trim) => {
    const output = archive(command, args)
    if (output !== undefined) return output
    if (args.includes('{{.Image}}')) return f.record.release.caddyImageDigest
    const result = await original(command, args, env, timeout, trim)
    if (args[0] === 'image' && args[1] === 'inspect') {
      const [image] = JSON.parse(result)
      return JSON.stringify([{ ...image, Id: f.record.release.imageDigest }])
    }
    return result
  })
  await deployOnHost(f.bundle, f.paths, f.run, f.request)
  expect(f.run.mock.calls.some(([, args]) => args.includes('sha256sum'))).toBe(
    false,
  )
  expect(
    await fs.readFile(resolve(f.root, 'state/production/current.json'), 'utf8'),
  ).toContain(f.record.release.imageId)
})

it.each(['configuration', 'registry', 'revision'])(
  'rejects mismatched %s identity before stopping the app',
  async (kind) => {
    const f = await fixture(),
      original = f.run.getMockImplementation()!
    const archive = imageArchiveCommands((ref) =>
      imageConfiguration(ref.startsWith('ghcr.io/') ? 'wrong' : 'caddy'),
    )
    f.run.mockImplementation(async (command, args, env, timeout, trim) => {
      if (kind === 'configuration') {
        const output = archive(command, args)
        if (output !== undefined) return output
      }
      const result = await original(command, args, env, timeout, trim)
      if (args[0] === 'image' && args[1] === 'inspect') {
        const [image] = JSON.parse(result)
        if (kind === 'registry')
          image.RepoDigests = [
            'ghcr.io/other/app@' + f.record.release.imageDigest,
          ]
        if (kind === 'revision')
          image.Config.Labels['org.opencontainers.image.revision'] = 'b'.repeat(
            40,
          )
        return JSON.stringify([image])
      }
      return result
    })
    await expect(
      deployOnHost(f.bundle, f.paths, f.run, f.request),
    ).rejects.toThrow('Image identity mismatch')
    expect(f.run.mock.calls.some(([, args]) => args.includes('stop'))).toBe(
      false,
    )
  },
)

it('refuses missing/invalid host configuration, stale journals, and mismatched images before stop', async () => {
  const f = await fixture()
  await expect(
    deployOnHost(
      f.bundle,
      { ...f.paths, edgeContainer: 'bad;command' },
      f.run,
      f.request,
    ),
  ).rejects.toThrow('Invalid edge')
  await fs.writeFile(resolve(f.root, 'tooling/renderer.sha256'), 'wrong')
  await expect(
    deployOnHost(f.bundle, f.paths, f.run, f.request),
  ).rejects.toThrow('tooling')
  await fs.writeFile(
    resolve(f.root, 'tooling/renderer.sha256'),
    f.record.configuration.rendererSha256,
  )
  await fs.writeFile(resolve(f.root, 'state/pending.json'), '{}')
  await expect(
    deployOnHost(f.bundle, f.paths, f.run, f.request),
  ).rejects.toThrow('Unrecovered')
  await fs.unlink(resolve(f.root, 'state/pending.json'))
  const original = f.run.getMockImplementation()!
  f.run.mockImplementation(async (cmd, args, env) =>
    args[0] === 'inspect' ? 'wrong' : original(cmd, args, env),
  )
  await expect(
    deployOnHost(f.bundle, f.paths, f.run, f.request),
  ).rejects.toThrow('Shared edge')
  f.run.mockImplementation(async (cmd, args, env) =>
    args[0] === 'image' && args[1] === 'inspect'
      ? '[{"Id":"wrong"}]'
      : original(cmd, args, env),
  )
  await expect(
    deployOnHost(f.bundle, f.paths, f.run, f.request),
  ).rejects.toThrow('Image identity')
  expect(f.run.mock.calls.some(([, args]) => args.includes('stop'))).toBe(false)
})

it('restores the prior edge/app when HTTPS acceptance or startup fails', async () => {
  const f = await fixture()
  await deployOnHost(f.bundle, f.paths, f.run, f.request)
  f.request.mockResolvedValueOnce(new Response('failed', { status: 503 }))
  await expect(
    deployOnHost(f.bundle, f.paths, f.run, f.request),
  ).rejects.toThrow('restored')
  f.request.mockResolvedValueOnce(new Response('{"release":"wrong"}'))
  await expect(
    deployOnHost(f.bundle, f.paths, f.run, f.request),
  ).rejects.toThrow('restored')
  const original = f.run.getMockImplementation()!
  let lookups = 0
  f.run.mockImplementation(async (cmd, args, env) => {
    if (args.includes('--status') && ++lookups === 2) {
      return ''
    }
    return original(cmd, args, env)
  })
  await expect(
    deployOnHost(f.bundle, f.paths, f.run, f.request),
  ).rejects.toThrow('restored')
})

it.each([false, true])(
  'keeps active Compose intact when host validation rejects a candidate (existing deployment: %s)',
  async (existing) => {
    const f = await fixture()
    if (existing) await deployOnHost(f.bundle, f.paths, f.run, f.request)
    const state = resolve(f.root, 'state/production')
    const composePath = resolve(state, 'compose.yaml')
    const acceptedCompose = existing
      ? await fs.readFile(composePath, 'utf8')
      : undefined
    const acceptedRecord = existing
      ? await fs.readFile(resolve(state, 'current.json'), 'utf8')
      : undefined
    const edgePath = resolve(f.paths.edgeDirectory, 'caddy.json')
    const acceptedEdge = await fs.readFile(edgePath, 'utf8')
    const validCompose = f.record.configuration.compose
    const setCompose = async (value: string) => {
      f.record.configuration.compose = value
      f.record.release.configurationSha256 = sha256(
        serialize(f.record.configuration),
      )
      for (const key of ['release', 'configuration'] as const)
        await fs.writeFile(
          resolve(f.bundle, key + '.json'),
          serialize(f.record[key]),
        )
    }
    const original = f.run.getMockImplementation()!
    f.run.mockClear()
    f.run.mockImplementation(async (command, args, env, timeout) => {
      if (args[0] === 'compose') {
        const file = args[args.indexOf('-f') + 1]!
        if ((await fs.readFile(file, 'utf8')) === 'host-incompatible compose')
          throw new Error('Host rejected candidate Compose')
        if (args.includes('stop') || args.includes('up'))
          await fs.access(resolve(state, 'pending.json'))
      }
      return original(command, args, env, timeout)
    })
    await setCompose('host-incompatible compose')
    await expect(
      deployOnHost(f.bundle, f.paths, f.run, f.request),
    ).rejects.toThrow('Host rejected candidate Compose')
    if (existing) {
      expect(await fs.readFile(composePath, 'utf8')).toBe(acceptedCompose)
      expect(await fs.readFile(resolve(state, 'current.json'), 'utf8')).toBe(
        acceptedRecord,
      )
    } else {
      await expect(fs.access(composePath)).rejects.toThrow()
      await expect(fs.access(resolve(state, 'current.json'))).rejects.toThrow()
    }
    expect(await fs.readFile(edgePath, 'utf8')).toBe(acceptedEdge)
    expect(f.run.mock.calls.some(([, args]) => args.includes('stop'))).toBe(
      false,
    )
    await expect(fs.access(resolve(state, 'pending.json'))).rejects.toThrow()
    await setCompose(validCompose)
    await deployOnHost(f.bundle, f.paths, f.run, f.request)
    expect(await fs.readFile(composePath, 'utf8')).toBe(validCompose)
  },
)

it.each(['webOrigin', 'mediaOrigin'] as const)(
  'accepts restored routes at their saved addresses after a %s change fails',
  async (origin) => {
    const f = await fixture()
    await deployOnHost(f.bundle, f.paths, f.run, f.request)
    const state = resolve(f.root, 'state/production')
    const accepted = await fs.readFile(resolve(state, 'current.json'), 'utf8')
    const edgePath = resolve(f.paths.edgeDirectory, 'caddy.json')
    const acceptedEdge = await fs.readFile(edgePath, 'utf8')
    const changedProfile = {
      ...profile,
      [origin]: 'https://changed-nurevolution.net',
      appMemoryMiB: 256,
    }
    // Different whitespace is allowed; the saved hash covers canonical profile data.
    await fs.writeFile(
      resolve(f.root, 'profile.json'),
      JSON.stringify(changedProfile),
    )
    f.request.mockClear()
    f.request.mockImplementation(async (input, init) => {
      const restored = (await fs.readFile(edgePath, 'utf8')) === acceptedEdge
      if (!restored && new URL(String(input)).pathname === '/feed/podcast')
        return new Response(null, { status: 503 })
      // Responses follow the active routes, independently of the edited profile file.
      return f.respond(input, init, restored ? profile : changedProfile)
    })
    await expect(
      deployOnHost(f.bundle, f.paths, f.run, f.request),
    ).rejects.toThrow('restored')
    expect(await fs.readFile(edgePath, 'utf8')).toBe(acceptedEdge)
    expect(await fs.readFile(resolve(state, 'current.json'), 'utf8')).toBe(
      accepted,
    )
    expect(
      JSON.parse(
        await fs.readFile(resolve(state, 'last-attempt.json'), 'utf8'),
      ),
    ).toMatchObject({ outcome: 'restored' })
    await expect(fs.access(resolve(state, 'pending.json'))).rejects.toThrow()
    expect(
      f.request.mock.calls.some(([input]) =>
        String(input).startsWith(profile.mediaOrigin),
      ),
    ).toBe(true)
    expect(
      f.run.mock.calls.filter(([, args]) => args.includes('up')).at(-1)?.[2],
    ).toMatchObject({
      WEB_ORIGIN: profile.webOrigin,
      MEDIA_ORIGIN: profile.mediaOrigin,
    })
    // A subsequent healthy attempt can still adopt the new origins and resource settings.
    f.request.mockImplementation((input, init) =>
      f.respond(input, init, changedProfile),
    )
    const deployed = await deployOnHost(f.bundle, f.paths, f.run, f.request)
    expect(deployed.profile).toEqual(changedProfile)
    expect(deployed.profileSha256).toBe(sha256(serialize(changedProfile)))
    expect(
      f.run.mock.calls.filter(([, args]) => args.includes('up')).at(-1)?.[2],
    ).toMatchObject({
      APP_MEMORY_MIB: '256',
      WEB_ORIGIN: changedProfile.webOrigin,
      MEDIA_ORIGIN: changedProfile.mediaOrigin,
    })
  },
)

it('restarts the prior release with its accepted memory limit after a reduced limit fails', async () => {
  const f = await fixture()
  await deployOnHost(f.bundle, f.paths, f.run, f.request)
  const current = resolve(f.root, 'state/production/current.json')
  const accepted = await fs.readFile(current, 'utf8')
  await fs.writeFile(
    resolve(f.root, 'profile.json'),
    serialize({ ...profile, appMemoryMiB: 128 }),
  )
  const original = f.run.getMockImplementation()!
  f.run.mockClear()
  let restarting = false
  f.run.mockImplementation(async (command, args, env, timeout) => {
    if (args.includes('up')) restarting = env?.APP_MEMORY_MIB === '128'
    if (args.includes('--status') && restarting) return ''
    return original(command, args, env, timeout)
  })
  await expect(
    deployOnHost(f.bundle, f.paths, f.run, f.request),
  ).rejects.toThrow('restored')
  expect(
    f.run.mock.calls
      .filter(([, args]) => args.includes('up'))
      .map(([, , env]) => env?.APP_MEMORY_MIB),
  ).toEqual(['128', String(profile.appMemoryMiB)])
  expect(await fs.readFile(current, 'utf8')).toBe(accepted)
  await expect(
    fs.access(resolve(f.root, 'state/production/pending.json')),
  ).rejects.toThrow()
})

it.each(['missing', 'checksum', 'environment'])(
  'refuses %s saved profile data before changing the running deployment',
  async (failure) => {
    const f = await fixture()
    await deployOnHost(f.bundle, f.paths, f.run, f.request)
    const current = resolve(f.root, 'state/production/current.json')
    const saved = JSON.parse(await fs.readFile(current, 'utf8'))
    if (failure === 'missing') delete saved.profile
    else if (failure === 'checksum')
      saved.profile.webOrigin = 'https://wrong.nurevolution.net'
    else {
      saved.profile.environment = 'staging'
      saved.profileSha256 = sha256(serialize(saved.profile))
    }
    const bytes = serialize(saved)
    await fs.writeFile(current, bytes)
    const edgePath = resolve(f.paths.edgeDirectory, 'caddy.json')
    const acceptedEdge = await fs.readFile(edgePath, 'utf8')
    f.run.mockClear()
    f.request.mockClear()
    await expect(
      deployOnHost(f.bundle, f.paths, f.run, f.request),
    ).rejects.toThrow('Previous deployment profile missing or inconsistent')
    expect(f.run).not.toHaveBeenCalled()
    expect(f.request).not.toHaveBeenCalled()
    expect(await fs.readFile(current, 'utf8')).toBe(bytes)
    expect(await fs.readFile(edgePath, 'utf8')).toBe(acceptedEdge)
  },
)

it('keeps an independently rebuilt edge when its tested binary and pinned build policy match', async () => {
  const f = await fixture(),
    original = f.run.getMockImplementation()!
  let hash = f.record.release.caddyBinarySha256
  f.run.mockImplementation(async (cmd, args, env) => {
    if (args.includes('{{.Image}}')) return 'independently-built-image'
    if (args.some((arg) => arg.includes('net.nurevolution.caddy-policy')))
      return f.record.configuration.caddyDockerfileSha256
    if (args.includes('sha256sum')) return hash + '  /usr/bin/caddy'
    return original(cmd, args, env)
  })
  await deployOnHost(f.bundle, f.paths, f.run, f.request)
  hash = 'wrong'
  await expect(
    deployOnHost(f.bundle, f.paths, f.run, f.request),
  ).rejects.toThrow('binary/build policy')
})

it.each(['staging', 'development'])(
  'rejects an unsupported %s profile before touching accepted production',
  async (environment) => {
    const f = await fixture()
    await deployOnHost(f.bundle, f.paths, f.run, f.request)
    const currentPath = resolve(f.root, 'state/production/current.json')
    const current = await fs.readFile(currentPath, 'utf8')
    const edgePath = resolve(f.paths.edgeDirectory, 'caddy.json')
    const edge = await fs.readFile(edgePath, 'utf8')
    await fs.writeFile(
      resolve(f.root, 'profile.json'),
      serialize({ ...profile, environment }),
    )
    f.run.mockClear()
    f.request.mockClear()
    await expect(
      deployOnHost(f.bundle, f.paths, f.run, f.request),
    ).rejects.toThrow()
    expect(f.run).not.toHaveBeenCalled()
    expect(f.request).not.toHaveBeenCalled()
    expect(await fs.readFile(currentPath, 'utf8')).toBe(current)
    expect(await fs.readFile(edgePath, 'utf8')).toBe(edge)
    await expect(
      fs.access(resolve(f.root, 'state/production/pending.json')),
    ).rejects.toThrow()
  },
)

it('blocks promotion while an orphan journal or unscoped state remains', async () => {
  const f = await fixture()
  await fs.mkdir(resolve(f.root, 'state/retired'), { recursive: true })
  await fs.writeFile(resolve(f.root, 'state/retired/pending.json'), '{}')
  await expect(
    deployOnHost(f.bundle, f.paths, f.run, f.request),
  ).rejects.toThrow('Unrecovered')
  await fs.unlink(resolve(f.root, 'state/retired/pending.json'))
  await fs.writeFile(resolve(f.root, 'state/current.json'), '{}')
  await expect(
    deployOnHost(f.bundle, f.paths, f.run, f.request),
  ).rejects.toThrow('Unscoped')
  expect(f.run).not.toHaveBeenCalled()
})

it('rejects stale executable bytes even when the renderer fingerprint matches', async () => {
  const f = await fixture()
  await fs.writeFile(
    resolve(f.root, 'tooling/deploy.mjs'),
    'changed executable',
  )
  await expect(
    deployOnHost(f.bundle, f.paths, f.run, f.request),
  ).rejects.toThrow('tooling checksum')
  // Matching the installed file is insufficient if a different bundle is running.
  f.record.configuration.toolingSha256 = sha256('changed executable')
  f.record.release.configurationSha256 = sha256(
    serialize(f.record.configuration),
  )
  await fs.writeFile(
    resolve(f.bundle, 'configuration.json'),
    serialize(f.record.configuration),
  )
  await fs.writeFile(
    resolve(f.bundle, 'release.json'),
    serialize(f.record.release),
  )
  await expect(
    deployOnHost(f.bundle, f.paths, f.run, f.request),
  ).rejects.toThrow('tooling checksum')
  expect(f.run).not.toHaveBeenCalled()
})

it.each(['head', 'range', 'attachment', 'tls'])(
  'rejects broken media %s before accepting a first deployment and rolls back an update',
  async (failure) => {
    const f = await fixture()
    const original = f.request.getMockImplementation()!
    let fail = true
    f.request.mockImplementation(async (input, init) => {
      const url = new URL(String(input))
      const matches =
        url.origin === profile.mediaOrigin &&
        (failure === 'tls' ||
          (failure === 'head' &&
            init?.method === 'HEAD' &&
            !url.pathname.startsWith('/downloads/')) ||
          (failure === 'range' && new Headers(init?.headers).has('Range')) ||
          (failure === 'attachment' && url.pathname.startsWith('/downloads/')))
      if (fail && matches) {
        fail = false
        if (failure === 'tls') throw new Error('Media TLS failure')
        return new Response(null, { status: 404 })
      }
      return original(input, init)
    })
    await expect(
      deployOnHost(f.bundle, f.paths, f.run, f.request),
    ).rejects.toThrow('undeployed')
    await expect(
      fs.access(resolve(f.root, 'state/production/current.json')),
    ).rejects.toThrow()
    await deployOnHost(f.bundle, f.paths, f.run, f.request)
    const accepted = await fs.readFile(
      resolve(f.root, 'state/production/current.json'),
      'utf8',
    )
    fail = true
    await expect(
      deployOnHost(f.bundle, f.paths, f.run, f.request),
    ).rejects.toThrow('restored')
    expect(
      await fs.readFile(
        resolve(f.root, 'state/production/current.json'),
        'utf8',
      ),
    ).toBe(accepted)
  },
  // Three real, fsync-backed transactions need headroom for CI disk latency.
  30_000,
)

it('retains both locks when the daemon may still create a timed-out probe', async () => {
  const f = await fixture(true)
  await deployOnHost(f.bundle, f.paths, f.run, f.request)
  await f.changePublication()
  const original = f.run.getMockImplementation()!
  let stalled = false
  f.run.mockClear().mockImplementation(async (command, args, ...rest) => {
    if (args[0] === 'create' && args.includes('--label')) {
      stalled = true
      throw Object.assign(new Error('Docker create timed out'), {
        killed: true,
      })
    }
    return original(command, args, ...rest)
  })
  await expect(
    deployOnHost(f.bundle, f.paths, f.run, f.request),
  ).rejects.toThrow('Docker operation may still be in flight')
  expect(stalled).toBe(true)
  expect(f.run.mock.calls.some(([, args]) => args.includes('up'))).toBe(false)
  const journal = resolve(f.root, 'state/production/pending.json')
  expect(JSON.parse(await fs.readFile(journal, 'utf8')).phase).toBe('prepared')
  await fs.access(resolve(f.root, 'state/deploy.lock'))
  await fs.access(resolve(f.paths.edgeDirectory, 'deploy.lock'))
  f.run.mockClear()
  await expect(
    deployOnHost(f.bundle, f.paths, f.run, f.request),
  ).rejects.toThrow('lock unavailable')
  expect(f.run).not.toHaveBeenCalled()
})

it.each([447, Number.NaN])(
  'restores a smaller app when candidate start memory is %s',
  async (available) => {
    const f = await fixture()
    await fs.writeFile(
      resolve(f.root, 'profile.json'),
      serialize({ ...profile, appMemoryMiB: 128, reserveMemoryMiB: 192 }),
    )
    await deployOnHost(f.bundle, f.paths, f.run, f.request)
    await fs.writeFile(
      resolve(f.root, 'profile.json'),
      serialize({ ...profile, appMemoryMiB: 256, reserveMemoryMiB: 192 }),
    )
    const memory = vi
      .fn(async () => 400)
      .mockResolvedValueOnce(430)
      .mockResolvedValueOnce(available)
    f.run.mockClear()
    await expect(
      deployOnHost(f.bundle, f.paths, f.run, f.request, undefined, {
        availableMemoryMiB: memory,
      }),
    ).rejects.toThrow('restored')
    expect(
      f.run.mock.calls
        .filter(([, args]) => args.includes('up'))
        .map(([, , env]) => env?.APP_MEMORY_MIB),
    ).toEqual(['128'])
    expect(memory).toHaveBeenCalledTimes(3)
  },
)

it.each([false, true])(
  'retains the journal when a transport timeout can start an app later (%s existing)',
  async (existing) => {
    const f = await fixture()
    if (existing) await deployOnHost(f.bundle, f.paths, f.run, f.request)
    const original = f.run.getMockImplementation()!
    let lateStart: (() => Promise<string>) | undefined
    f.run.mockClear().mockImplementation(async (command, args, ...rest) => {
      if (args.includes('up')) {
        lateStart = () => original(command, args, ...rest)
        throw Object.assign(new Error('Docker transport timeout'), {
          code: 1,
          stderr:
            'context deadline exceeded (Client.Timeout exceeded while awaiting headers)',
        })
      }
      return original(command, args, ...rest)
    })
    await expect(
      deployOnHost(f.bundle, f.paths, f.run, f.request),
    ).rejects.toThrow('Docker operation may still be in flight')
    expect(f.run.mock.calls.at(-1)?.[1]).toContain('up')
    expect(lateStart).toBeDefined()
    await lateStart!()
    const state = resolve(f.root, 'state/production')
    expect(
      JSON.parse(await fs.readFile(resolve(state, 'pending.json'), 'utf8'))
        .phase,
    ).toBe('prepared')
    if (!existing)
      await expect(
        fs.access(resolve(state, 'last-attempt.json')),
      ).rejects.toThrow()
    await fs.access(resolve(f.root, 'state/deploy.lock'))
    await fs.access(resolve(f.paths.edgeDirectory, 'deploy.lock'))
    f.run.mockClear()
    await expect(
      deployOnHost(f.bundle, f.paths, f.run, f.request),
    ).rejects.toThrow('lock unavailable')
    expect(f.run).not.toHaveBeenCalled()
  },
)

it.each([false, true])(
  'reconciles a restarting first app before declaring it undeployed (remove leaves instance: %s)',
  async (stillPresent) => {
    const f = await fixture()
    const original = f.run.getMockImplementation()!
    let restarting = false
    f.run.mockImplementation(async (command, args, ...rest) => {
      if (args.includes('up')) {
        restarting = true
        return ''
      }
      if (args.includes('ps'))
        return restarting && args.includes('-aq') ? 'restarting-app' : ''
      if (args.includes('rm') && args[0] === 'compose' && !stillPresent)
        restarting = false
      return original(command, args, ...rest)
    })
    const state = resolve(f.root, 'state/production')
    await expect(
      deployOnHost(f.bundle, f.paths, f.run, f.request),
    ).rejects.toThrow(
      stillPresent ? 'Deployment and recovery failed' : 'undeployed',
    )
    const commands = f.run.mock.calls.map(([, args]) => args)
    const remove = commands.findIndex(
      (args) => args.includes('rm') && args[0] === 'compose',
    )
    expect(remove).toBeGreaterThan(
      commands.findIndex((args) => args.includes('stop')),
    )
    expect(commands[remove + 1]).toContain('-aq')
    if (stillPresent) {
      await fs.access(resolve(state, 'pending.json'))
      await fs.access(resolve(f.root, 'state/deploy.lock'))
    } else {
      expect(restarting).toBe(false)
      await expect(fs.access(resolve(state, 'pending.json'))).rejects.toThrow()
      expect(
        JSON.parse(
          await fs.readFile(resolve(state, 'last-attempt.json'), 'utf8'),
        ).outcome,
      ).toBe('undeployed')
    }
  },
)

it('verifies the current rollback tool and restores the retained profile without pulling', async () => {
  const f = await fixture(true)
  await deployOnHost(f.bundle, f.paths, f.run, f.request)
  await deployOnHost(f.bundle, f.paths, f.run, f.request)
  const bundle = resolve(
    f.root,
    'tooling/releases',
    f.record.release.sourceCommit,
  )
  await fs.cp(f.bundle, bundle, { recursive: true })
  await fs.copyFile(
    resolve(f.root, 'tooling/renderer.sha256'),
    resolve(bundle, 'renderer.sha256'),
  )
  await fs.writeFile(
    resolve(f.root, 'profile.json'),
    serialize({ ...profile, appMemoryMiB: 128 }),
  )
  f.run.mockClear()
  await expect(
    rollbackOffline(f.paths, f.bundle, f.run, f.request),
  ).rejects.toThrow('currently deployed verified bundle')
  expect(f.run).not.toHaveBeenCalled()
  const restored = await rollbackOffline(f.paths, bundle, f.run, f.request)
  expect(restored.profile.appMemoryMiB).toBe(profile.appMemoryMiB)
  expect(restored.publication?.release).toEqual(f.record.release)
  const calls = f.run.mock.calls.map(([, args]) => args)
  expect(calls.some((args) => args[0] === 'pull')).toBe(false)
  expect(calls.findIndex((args) => args.includes('wget'))).toBeLessThan(
    calls.findIndex((args) => args.includes('up')),
  )
})

it('checks changed enclosure bytes before app startup and during public acceptance', async () => {
  const f = await fixture(true)
  await deployOnHost(f.bundle, f.paths, f.run, f.request)
  await f.changePublication(true)
  const target = f.record.manifest.assets
    .filter((entry) => entry.public && entry.asset.kind === 'audio')
    .at(-1)!.asset.url
  let starting = false
  const docker = f.run.getMockImplementation()!
  const request = f.request.getMockImplementation()!
  const startupStates: boolean[] = []
  f.run.mockImplementation(async (command, args, ...rest) => {
    if (args.includes('up')) starting = true
    return docker(command, args, ...rest)
  })
  f.request.mockImplementation(async (input, init) => {
    if (String(input) === target && init?.method === 'HEAD')
      startupStates.push(starting)
    return request(input, init)
  })
  await deployOnHost(f.bundle, f.paths, f.run, f.request)
  expect(startupStates).toEqual([false, true])
})

it.each([
  {
    description: 'acknowledged Caddy rejection',
    stderr:
      'Error: sending configuration to instance: caddy responded with error: HTTP 400: {"error":"loading config: unknown handler"}',
    killed: false,
    handled: true,
  },
  {
    description: 'Caddy response timeout',
    stderr:
      'Error: sending configuration to instance: context deadline exceeded',
    killed: false,
    handled: false,
  },
  {
    description: 'killed client with a partial rejection transcript',
    stderr:
      'Error: sending configuration to instance: caddy responded with error: HTTP 400: {"error":"loading config: unknown handler"}',
    killed: true,
    handled: false,
  },
])(
  'applies the correct recovery boundary for $description',
  async ({ stderr, killed, handled }) => {
    const f = await fixture(true)
    await deployOnHost(f.bundle, f.paths, f.run, f.request)
    const state = resolve(f.root, 'state/production')
    const prior = JSON.parse(
      await fs.readFile(resolve(state, 'current.json'), 'utf8'),
    ) as DeploymentRecord
    await f.changePublication()
    const original = f.run.getMockImplementation()!
    let injected = false
    f.run.mockClear().mockImplementation(async (command, args, ...rest) => {
      if (!injected && args[0] === 'exec' && args.includes('reload')) {
        injected = true
        throw Object.assign(new Error('Caddy reload exited 1'), {
          code: 1,
          signal: null,
          killed,
          stderr,
        })
      }
      return original(command, args, ...rest)
    })
    const result = deployOnHost(f.bundle, f.paths, f.run, f.request)
    await expect(result).rejects.toThrow(
      handled ? 'restored' : 'Docker operation may still be in flight',
    )
    expect(injected).toBe(true)
    const commands = f.run.mock.calls.map(([, args]) => args)
    const start = commands.findIndex((args) => args.includes('up'))
    const journal = resolve(state, 'pending.json')
    if (handled) {
      const restored = JSON.parse(
        await fs.readFile(resolve(state, 'current.json'), 'utf8'),
      ) as DeploymentRecord
      expect(restored.release).toEqual(prior.release)
      expect(restored.publication?.release).toEqual(f.record.release)
      expect(start).toBeGreaterThan(
        commands.findIndex((args) => args.includes('wget')),
      )
      await expect(fs.access(journal)).rejects.toThrow()
      await expect(
        fs.access(resolve(f.root, 'state/deploy.lock')),
      ).rejects.toThrow()
      await expect(
        fs.access(resolve(f.paths.edgeDirectory, 'deploy.lock')),
      ).rejects.toThrow()
    } else {
      expect(start).toBe(-1)
      expect(JSON.parse(await fs.readFile(journal, 'utf8')).phase).toBe(
        'publication-authorized',
      )
      await fs.access(resolve(f.root, 'state/deploy.lock'))
      await fs.access(resolve(f.paths.edgeDirectory, 'deploy.lock'))
    }
  },
)
