import * as fs from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { assertRollbackCompatible, serialize } from './manifest.ts'
import {
  effectiveManifest,
  publicationRelease,
  type DeploymentRecord,
} from './release.ts'

export async function syncDirectory(path: string) {
  const directory = await fs.open(path, 'r')
  try {
    await directory.sync()
  } finally {
    await directory.close()
  }
}

async function removeFile(path: string) {
  await fs.rm(path, { force: true })
  await syncDirectory(dirname(path))
}

export async function atomicWrite(
  path: string,
  bytes: string,
  mode: 0o600 | 0o644 = 0o600,
) {
  const temp = path + '.pending'
  const file = await fs.open(temp, 'wx', 0o600)
  let renamed = false
  try {
    try {
      await file.writeFile(bytes)
      // Set final permissions explicitly, including under an operator's 0077 umask.
      await file.chmod(mode)
      await file.sync()
    } finally {
      await file.close()
    }
    await fs.rename(temp, path)
    renamed = true
    await syncDirectory(dirname(path))
  } finally {
    if (!renamed) await removeFile(temp)
  }
}

export class RecoveryRequired extends Error {}

export async function withLock<T>(path: string, operation: () => Promise<T>) {
  try {
    await fs.mkdir(path)
  } catch {
    throw new Error(
      `Deployment lock unavailable: ${path}; inspect interrupted operations before removing it`,
    )
  }
  let retain = false
  try {
    await syncDirectory(dirname(path))
    return await operation()
  } catch (error) {
    retain = error instanceof RecoveryRequired
    throw error
  } finally {
    if (!retain) {
      await fs.rmdir(path)
      await syncDirectory(dirname(path))
    }
  }
}

export interface DeploymentDriver {
  preflight(): Promise<void>
  prepare(): Promise<void>
  prepareRecovery?(
    original: DeploymentRecord,
    fallback: DeploymentRecord,
  ): Promise<void>
  prepareFallback?(record: DeploymentRecord): Promise<void>
  checkMemory?(records: DeploymentRecord[]): Promise<void>
  startWindow?(kind: 'candidate' | 'recovery'): void
  stop(): Promise<void>
  start(record: DeploymentRecord): Promise<void>
  ready(record: DeploymentRecord): Promise<void>
  activate(beforeStart?: boolean): Promise<void>
  accept(record: DeploymentRecord): Promise<void>
  restoreEdge(record?: DeploymentRecord): Promise<void>
}

export function equivalentPublication(
  left: DeploymentRecord,
  right: DeploymentRecord,
) {
  const inventory = (record: DeploymentRecord) => {
    const publication = publicationRelease(record).configuration.publication
    if (!publication || publication.version !== 1) return undefined
    return [...publication.files].sort((a, b) => a.path.localeCompare(b.path))
  }
  const a = inventory(left),
    b = inventory(right)
  const content = (record: DeploymentRecord) => {
    const { schemaVersion, episodes, assets } = effectiveManifest(record)
    return { schemaVersion, episodes, assets }
  }
  return (
    !!a &&
    !!b &&
    serialize(a) === serialize(b) &&
    serialize(content(left)) === serialize(content(right))
  )
}

export function reconcileFallback(
  candidate: DeploymentRecord,
  previous?: DeploymentRecord,
) {
  if (!previous) return undefined
  assertRollbackCompatible(
    effectiveManifest(previous),
    effectiveManifest(candidate),
  )
  const fallback =
    candidate.configuration.publication &&
    previous.configuration.publication &&
    !equivalentPublication(candidate, previous)
      ? { ...previous, publication: publicationRelease(candidate) }
      : previous
  assertRollbackCompatible(
    effectiveManifest(candidate),
    effectiveManifest(fallback),
  )
  return fallback
}

export async function deployRelease(
  directory: string,
  candidate: DeploymentRecord,
  previous: DeploymentRecord | undefined,
  driver: DeploymentDriver,
  context: {
    signal?: AbortSignal
    recovery?: unknown
    routesBeforeStart?: boolean
  } = {},
) {
  const fallback = reconcileFallback(candidate, previous)
  const changedPublication = !!fallback && fallback !== previous
  await driver.preflight()
  if (changedPublication && !driver.prepareFallback)
    throw new Error('Publication fallback must be verified before activation')
  await driver.prepare()
  if (previous && fallback) await driver.prepareRecovery?.(previous, fallback)
  context.signal?.throwIfAborted()

  const path = resolve(directory, 'pending.json')
  const oldHistory = await fs
    .readFile(resolve(directory, 'previous.json'), 'utf8')
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
  const intent = {
    candidate,
    original: previous ?? null,
    previous: fallback ?? null,
    history: oldHistory === null ? null : JSON.parse(oldHistory),
    recovery: context.recovery,
  }
  const persist = async (
    phase: 'prepared' | 'publication-authorized' | 'accepted',
  ) => {
    try {
      await atomicWrite(path, serialize({ ...intent, phase }))
    } catch (cause) {
      throw new RecoveryRequired(
        `Cannot confirm deployment journal phase ${phase}`,
        { cause },
      )
    }
  }
  await persist('prepared')
  let restore = previous
  let failure: unknown
  let outcome: 'deployed' | 'restored' | 'undeployed' = 'deployed'
  try {
    context.signal?.throwIfAborted()
    await driver.stop()
    context.signal?.throwIfAborted()
    const promotionProfiles = fallback ? [candidate, fallback] : [candidate]
    if (changedPublication) {
      await driver.checkMemory?.(promotionProfiles)
      await driver.prepareFallback!(fallback)
      context.signal?.throwIfAborted()
      await persist('publication-authorized')
      restore = fallback
    }
    driver.startWindow?.('candidate')
    const activateFirst = changedPublication || context.routesBeforeStart
    if (activateFirst) await driver.activate(true)
    await driver.checkMemory?.(promotionProfiles)
    context.signal?.throwIfAborted()
    await driver.start(candidate)
    context.signal?.throwIfAborted()
    await driver.ready(candidate)
    context.signal?.throwIfAborted()
    if (!activateFirst) await driver.activate()
    await driver.accept(candidate)
    context.signal?.throwIfAborted()
    await persist('accepted')
  } catch (error) {
    if (error instanceof RecoveryRequired) throw error
    failure = error
    driver.startWindow?.('recovery')
    try {
      await driver.stop()
      await driver.restoreEdge(restore)
      if (restore) {
        await driver.checkMemory?.([restore])
        await driver.start(restore)
        await driver.ready(restore)
        await driver.accept(restore)
      }
      outcome = restore ? 'restored' : 'undeployed'
    } catch (recovery) {
      throw new RecoveryRequired(
        'Deployment and recovery failed; use pending.json',
        {
          cause: new AggregateError(
            [error, recovery],
            recovery instanceof Error ? recovery.message : String(recovery),
          ),
        },
      )
    }
  }

  try {
    const current = outcome === 'deployed' ? candidate : restore
    if (current)
      await atomicWrite(resolve(directory, 'current.json'), serialize(current))
    else await removeFile(resolve(directory, 'current.json'))
    if (outcome === 'deployed' && fallback)
      await atomicWrite(
        resolve(directory, 'previous.json'),
        serialize(fallback),
      )
    await atomicWrite(
      resolve(directory, 'last-attempt.json'),
      serialize({
        outcome,
        candidate: candidate.release.imageDigest,
        previous:
          (outcome === 'deployed' ? fallback : restore)?.release.imageDigest ??
          null,
        at: new Date().toISOString(),
      }),
    )
    await removeFile(path)
  } catch (cause) {
    throw new RecoveryRequired(
      'Cannot confirm deployment outcome records or journal removal',
      { cause },
    )
  }
  if (outcome !== 'deployed')
    throw new Error(`Deployment failed; ${outcome}`, { cause: failure })
  return candidate
}
