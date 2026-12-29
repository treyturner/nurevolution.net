import * as fs from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import {
  deployRelease,
  withLock,
  type DeploymentDriver,
} from '../../../tools/deploy/deploy.ts'
import { releaseFixture } from './fixtures.ts'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, open: vi.fn(actual.open) }
})
const open = vi.mocked(fs.open).getMockImplementation()!
const directories: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  vi.mocked(fs.open).mockImplementation(open)
  for (const directory of directories.splice(0))
    await fs.rm(directory, { recursive: true, force: true })
})

async function fixture() {
  const directory = await fs.mkdtemp(
    resolve(tmpdir(), 'nurevolution-durability-'),
  )
  directories.push(directory)
  const driver: DeploymentDriver = {
    preflight: vi.fn(),
    prepare: vi.fn(),
    stop: vi.fn(),
    start: vi.fn(),
    ready: vi.fn(),
    activate: vi.fn(),
    accept: vi.fn(),
    restoreEdge: vi.fn(),
  }
  return { directory, driver }
}

function holdRemovalFlush(directory: string, removed: string, fail = false) {
  let entered!: () => void, release!: () => void
  const reached = new Promise<void>((resolve) => {
    entered = resolve
  })
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  vi.mocked(fs.open).mockImplementation(async (path, flags, mode) => {
    const handle = await open(path, flags, mode)
    if (path === directory && flags === 'r') {
      const sync = handle.sync.bind(handle)
      vi.spyOn(handle, 'sync').mockImplementation(async () => {
        const absent = await fs.stat(removed).then(
          () => false,
          () => true,
        )
        if (absent) {
          entered()
          await held
          if (fail) throw new Error('Simulated directory flush failure')
        }
        await sync()
      })
    }
    return handle
  })
  return { reached, release }
}

it.each(['deployed', 'restored', 'undeployed'])(
  'waits for durable journal removal before completing the %s outcome',
  async (outcome) => {
    const f = await fixture(),
      record = releaseFixture()
    if (outcome === 'restored')
      await deployRelease(f.directory, record, undefined, f.driver)
    if (outcome !== 'deployed')
      vi.mocked(f.driver.accept).mockRejectedValueOnce(
        new Error('Candidate failed'),
      )
    const gate = holdRemovalFlush(
      f.directory,
      resolve(f.directory, 'pending.json'),
    )
    let settled = false
    const operation = deployRelease(
      f.directory,
      record,
      outcome === 'restored' ? record : undefined,
      f.driver,
    )
      .catch((error: unknown) => error)
      .then((value) => {
        settled = true
        return value
      })
    try {
      expect(
        await Promise.race([
          gate.reached.then(() => 'flush'),
          operation.then(() => 'completed'),
        ]),
      ).toBe('flush')
      expect(settled).toBe(false)
      expect(
        JSON.parse(
          await fs.readFile(resolve(f.directory, 'last-attempt.json'), 'utf8'),
        ).outcome,
      ).toBe(outcome)
    } finally {
      gate.release()
    }
    const result = await operation
    if (outcome === 'deployed') expect(result).toEqual(record)
    else expect(String(result)).toContain(outcome)
  },
)

it.each([false, true])(
  'flushes lock removal before completion and propagates flush failure (%s)',
  async (fail) => {
    const f = await fixture(),
      lock = resolve(f.directory, 'deploy.lock')
    const gate = holdRemovalFlush(f.directory, lock, fail)
    let settled = false
    const operation = withLock(lock, async () => 'operation completed')
      .catch((error: unknown) => error)
      .then((value) => {
        settled = true
        return value
      })
    try {
      expect(
        await Promise.race([
          gate.reached.then(() => 'flush'),
          operation.then(() => 'completed'),
        ]),
      ).toBe('flush')
      expect(settled).toBe(false)
    } finally {
      gate.release()
    }
    const result = await operation
    if (fail) expect(String(result)).toContain('directory flush failure')
    else expect(result).toBe('operation completed')
  },
)

it('reports a journal-removal flush failure instead of returning deployment success', async () => {
  const f = await fixture(),
    record = releaseFixture()
  const gate = holdRemovalFlush(
    f.directory,
    resolve(f.directory, 'pending.json'),
    true,
  )
  const operation = deployRelease(
    f.directory,
    record,
    undefined,
    f.driver,
  ).catch((error: unknown) => error)
  try {
    expect(
      await Promise.race([
        gate.reached.then(() => 'flush'),
        operation.then(() => 'completed'),
      ]),
    ).toBe('flush')
  } finally {
    gate.release()
  }
  expect(String(await operation)).toContain(
    'Cannot confirm deployment outcome records or journal removal',
  )
})

it.each(['prepared', 'accepted'])(
  'retains the lock when the %s journal was renamed without a directory flush',
  async (phase) => {
    const { directory, driver } = await fixture()
    const lock = resolve(directory, 'site.lock')
    const journal = resolve(directory, 'pending.json')
    vi.mocked(fs.open).mockImplementation(async (path, flags, mode) => {
      const handle = await open(path, flags, mode)
      if (path === directory && flags === 'r') {
        const sync = handle.sync.bind(handle)
        vi.spyOn(handle, 'sync').mockImplementation(async () => {
          const bytes = await fs.readFile(journal, 'utf8').catch(() => '{}')
          if (JSON.parse(bytes).phase === phase)
            throw new Error('directory flush failure after rename')
          await sync()
        })
      }
      return handle
    })
    const prior = releaseFixture()
    const candidate = structuredClone(prior)
    candidate.release.imageDigest = 'sha256:' + '9'.repeat(64)
    await expect(
      withLock(lock, () => deployRelease(directory, candidate, prior, driver)),
    ).rejects.toThrow(phase)
    await fs.access(lock)
    expect(JSON.parse(await fs.readFile(journal, 'utf8')).phase).toBe(phase)
    expect(driver.start).toHaveBeenCalledTimes(phase === 'prepared' ? 0 : 1)
    expect(driver.restoreEdge).not.toHaveBeenCalled()
    await expect(
      fs.access(resolve(directory, 'current.json')),
    ).rejects.toThrow()
  },
)

it('leaves original-release intent and the durable lock after an actual worker SIGKILL', async () => {
  const { directory } = await fixture()
  const lock = resolve(directory, 'site.lock')
  const prior = releaseFixture()
  const candidate = structuredClone(prior)
  candidate.release.imageDigest = 'sha256:' + '9'.repeat(64)
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
      const [module, dir, lock, candidate, prior] = process.argv.slice(1);
      const {withLock, deployRelease} = await import(module);
      await withLock(lock, () => deployRelease(dir, JSON.parse(candidate), JSON.parse(prior), {
        preflight: async () => {},
        prepare: async () => {},
        stop: async () => {
          console.log('stop boundary');
          await new Promise(resolve => setTimeout(resolve, 60_000));
        },
      }));
    `,
      new URL('../../../tools/deploy/deploy.ts', import.meta.url).href,
      directory,
      lock,
      JSON.stringify(candidate),
      JSON.stringify(prior),
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  const closed = once(child, 'close')
  try {
    const first = await Promise.race([
      once(child.stdout!, 'data').then(([data]) => String(data)),
      closed.then(() => 'worker exited before the stop boundary'),
    ])
    expect(first).toContain('stop boundary')
    expect(child.kill('SIGKILL')).toBe(true)
    expect(await closed).toEqual([null, 'SIGKILL'])
    const pending = JSON.parse(
      await fs.readFile(resolve(directory, 'pending.json'), 'utf8'),
    )
    expect(pending).toMatchObject({
      phase: 'prepared',
      original: prior,
      candidate,
    })
    await expect(withLock(lock, async () => true)).rejects.toThrow(
      'lock unavailable',
    )
  } finally {
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL')
    await closed
  }
})
