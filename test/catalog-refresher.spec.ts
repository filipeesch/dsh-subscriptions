import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CATALOG_REFRESH_PERIOD_MS } from '../src/providers/common.js'
import {
  CatalogRefresher,
  CATALOG_REFRESH_MIN_BACKOFF_MS,
} from '../src/providers/catalog-refresher.js'
import type { CatalogRefreshTarget } from '../src/providers/catalog-refresher.js'

const flush = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve))

function seeded(values: readonly number[]): () => number {
  let index = 0
  return () => values[index++ % values.length] ?? 0
}

function target(
  provider: string,
  account: string | undefined,
  options: {
    known?: () => boolean | Promise<boolean>
    refresh: () => Promise<unknown>
    onChanged?: () => void
    signature?: () => string
  },
): CatalogRefreshTarget {
  return {
    provider,
    ...(account === undefined ? {} : { account }),
    hasCatalog: () => options.known?.() ?? true,
    refresh: options.refresh,
    ...(options.signature === undefined
      ? {}
      : {
          pickerSignature: options.signature,
          onCatalogChanged: () => options.onChanged?.(),
        }),
  }
}

test('catalog refresher reads immediately when cold and one period after success', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  const calls: number[] = []
  let known = false
  const refresher = new CatalogRefresher({ periodMs: 1_000, random: () => 0 })
  refresher.addSource('claude', {
    targets: () => [
      target('claude', 'acct', {
        known: () => known,
        refresh: async () => {
          calls.push(Date.now())
          known = true
        },
      }),
    ],
  })
  await refresher.start()
  assert.deepEqual(calls, [], 'scheduling happens on the timer, not inline')
  t.mock.timers.tick(0)
  await flush()
  assert.deepEqual(calls, [0], 'a cold catalog reads immediately')
  t.mock.timers.tick(999)
  await flush()
  assert.equal(calls.length, 1)
  t.mock.timers.tick(1)
  await flush()
  assert.deepEqual(calls, [0, 1_000], 'success schedules one period later')
  refresher.dispose()
})

test('catalog refresher spreads known catalogs across the period', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  const calls: string[] = []
  const refresher = new CatalogRefresher({
    periodMs: 1_000,
    random: seeded([0.2, 0.5, 0.8]),
  })
  refresher.addSource('claude', {
    targets: () => [
      target('claude', 'a', {
        refresh: async () => {
          calls.push('a')
        },
      }),
      target('claude', 'b', {
        refresh: async () => {
          calls.push('b')
        },
      }),
      target('claude', 'c', {
        refresh: async () => {
          calls.push('c')
        },
      }),
    ],
  })
  await refresher.start()
  t.mock.timers.tick(199)
  await flush()
  assert.deepEqual(calls, [])
  t.mock.timers.tick(1)
  await flush()
  assert.deepEqual(calls, ['a'])
  t.mock.timers.tick(299)
  await flush()
  assert.deepEqual(calls, ['a'])
  t.mock.timers.tick(1)
  await flush()
  assert.deepEqual(calls, ['a', 'b'])
  t.mock.timers.tick(299)
  await flush()
  assert.deepEqual(calls, ['a', 'b'])
  t.mock.timers.tick(1)
  await flush()
  assert.deepEqual(calls, ['a', 'b', 'c'])
  refresher.dispose()
})

test('catalog refresher backs off on failure, resets on success, and keeps the snapshot', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  let calls = 0
  let fail = true
  let snapshot = ['stored']
  const refresher = new CatalogRefresher({
    periodMs: 10_000,
    minBackoffMs: 100,
    random: () => 0,
  })
  refresher.addSource('claude', {
    targets: () => [
      target('claude', 'acct', {
        known: () => snapshot.length > 0,
        refresh: async () => {
          calls += 1
          if (fail) throw new Error('offline')
          snapshot = ['fresh']
        },
      }),
    ],
  })
  await refresher.start()
  t.mock.timers.tick(0)
  await flush()
  assert.equal(calls, 1)
  assert.deepEqual(snapshot, ['stored'], 'a failed refresh keeps the snapshot')
  t.mock.timers.tick(99)
  await flush()
  assert.equal(calls, 1)
  t.mock.timers.tick(1)
  await flush()
  assert.equal(calls, 2, 'first failure waits the minimum backoff')
  t.mock.timers.tick(199)
  await flush()
  assert.equal(calls, 2)
  t.mock.timers.tick(1)
  await flush()
  assert.equal(calls, 3, 'the second failure doubles the delay')
  t.mock.timers.tick(399)
  await flush()
  assert.equal(calls, 3)
  t.mock.timers.tick(1)
  await flush()
  assert.equal(calls, 4, 'the third failure doubles again')
  fail = false
  t.mock.timers.tick(799)
  await flush()
  assert.equal(calls, 4)
  t.mock.timers.tick(1)
  await flush()
  assert.equal(calls, 5)
  assert.deepEqual(snapshot, ['fresh'])
  t.mock.timers.tick(9_999)
  await flush()
  assert.equal(calls, 5)
  t.mock.timers.tick(1)
  await flush()
  assert.equal(calls, 6, 'success resets the wait to the period')
  refresher.dispose()
})

test('catalog refresher announces only when the picker signature changes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  let models = ['a']
  let nextModels = ['a']
  let announced = 0
  const refresher = new CatalogRefresher({ periodMs: 1_000, random: () => 0 })
  refresher.addSource('claude', {
    targets: () => [
      target('claude', 'a', {
        refresh: async () => {
          models = [...nextModels]
        },
        signature: () => models.join(','),
        onChanged: () => {
          announced += 1
        },
      }),
    ],
  })
  await refresher.start()
  t.mock.timers.tick(0)
  await flush()
  assert.equal(announced, 0, 'the same catalog announces nothing')
  nextModels = ['a', 'b']
  t.mock.timers.tick(1_000)
  await flush()
  assert.equal(announced, 1, 'an added model announces once')
  nextModels = ['a', 'b', 'c']
  t.mock.timers.tick(1_000)
  await flush()
  assert.equal(announced, 2)
  refresher.dispose()
})

test('catalog refresher reads accounts fresh at each run and drops removed ones', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  const calls: string[] = []
  let accounts = ['a']
  const refresher = new CatalogRefresher({ periodMs: 1_000, random: () => 0 })
  refresher.addSource('claude', {
    targets: () =>
      accounts.map((account) =>
        target('claude', account, {
          refresh: async () => {
            calls.push(account)
          },
        }),
      ),
  })
  await refresher.start()
  t.mock.timers.tick(0)
  await flush()
  assert.deepEqual(calls, ['a'])
  accounts = ['a', 'b']
  t.mock.timers.tick(1_000)
  await flush()
  t.mock.timers.tick(0)
  await flush()
  assert.deepEqual(calls, ['a', 'a', 'b'])
  refresher.drop('claude', 'a')
  accounts = ['b']
  t.mock.timers.tick(1_000)
  await flush()
  assert.deepEqual(calls, ['a', 'a', 'b', 'b'])
  refresher.dispose()
})

test('catalog refresher keeps one read in flight per target and clears timers on dispose', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  let release: () => void = () => undefined
  let active = 0
  let maxActive = 0
  let calls = 0
  const refresher = new CatalogRefresher({ periodMs: 1_000, random: () => 0 })
  refresher.addSource('claude', {
    targets: () => [
      target('claude', 'a', {
        refresh: async () => {
          calls += 1
          active += 1
          maxActive = Math.max(maxActive, active)
          if (calls === 1)
            await new Promise<void>((resolve) => {
              release = resolve
            })
          active -= 1
        },
      }),
    ],
  })
  await refresher.start()
  t.mock.timers.tick(0)
  await flush()
  assert.equal(calls, 1)
  const pending = refresher.refresh('claude', 'a')
  await pending
  t.mock.timers.tick(0)
  await flush()
  assert.equal(calls, 1, 'the second request waits for the in-flight read')
  release()
  await flush()
  t.mock.timers.tick(0)
  await flush()
  assert.equal(calls, 2, 'the pending read then runs once')
  assert.equal(maxActive, 1, 'no overlapping read for one target')
  assert.ok(refresher.pendingTimers() > 0)
  refresher.dispose()
  assert.equal(refresher.pendingTimers(), 0, 'dispose clears every timer')
  t.mock.timers.tick(100_000)
  await flush()
  assert.equal(calls, 2, 'no run happens after dispose')
})

test('catalog refresh constants keep the shared two-hour period and a bounded backoff', () => {
  assert.equal(CATALOG_REFRESH_PERIOD_MS, 2 * 60 * 60_000)
  assert.ok(CATALOG_REFRESH_MIN_BACKOFF_MS > 0)
  assert.ok(CATALOG_REFRESH_MIN_BACKOFF_MS < CATALOG_REFRESH_PERIOD_MS)
})

test('catalog refresher reads two cold targets once each when hasCatalog is async', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  const calls = { a: 0, b: 0 }
  const known = { a: false, b: false }
  const refresher = new CatalogRefresher({
    periodMs: 5_000,
    minBackoffMs: 400,
    random: () => 0,
  })
  refresher.addSource('claude', {
    targets: () => [
      target('claude', 'a', {
        known: async () => {
          await new Promise((resolve) => setTimeout(resolve, 2))
          return known.a
        },
        refresh: async () => {
          calls.a += 1
          known.a = true
        },
      }),
      target('claude', 'b', {
        known: async () => {
          await new Promise((resolve) => setTimeout(resolve, 9))
          return known.b
        },
        refresh: async () => {
          calls.b += 1
          known.b = true
        },
      }),
    ],
  })
  const starting = refresher.start()
  await flush()
  t.mock.timers.tick(2)
  await flush()
  // A's immediate read fires while B's hasCatalog is still pending.
  t.mock.timers.tick(0)
  await flush()
  assert.deepEqual(calls, { a: 1, b: 0 })
  t.mock.timers.tick(7)
  await flush()
  t.mock.timers.tick(0)
  await flush()
  await starting
  assert.deepEqual(calls, { a: 1, b: 1 }, 'each cold target read exactly once')
  // A succeeded at t=2 and B at t=9: each next read is one full period later.
  t.mock.timers.tick(4_993)
  await flush()
  assert.deepEqual(calls, { a: 2, b: 1 })
  t.mock.timers.tick(7)
  await flush()
  assert.deepEqual(calls, { a: 2, b: 2 })
  refresher.dispose()
})

test('catalog refresher keeps each cold failure in its own back-off', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  const calls = { a: 0, b: 0 }
  const refresher = new CatalogRefresher({
    periodMs: 5_000,
    minBackoffMs: 400,
    random: () => 0,
  })
  refresher.addSource('claude', {
    targets: () => [
      target('claude', 'a', {
        known: async () => {
          await new Promise((resolve) => setTimeout(resolve, 2))
          return false
        },
        refresh: async () => {
          calls.a += 1
          throw new Error('offline')
        },
      }),
      target('claude', 'b', {
        known: async () => {
          await new Promise((resolve) => setTimeout(resolve, 9))
          return false
        },
        refresh: async () => {
          calls.b += 1
          throw new Error('offline')
        },
      }),
    ],
  })
  const starting = refresher.start()
  await flush()
  t.mock.timers.tick(2)
  await flush()
  t.mock.timers.tick(0)
  await flush()
  assert.deepEqual(calls, { a: 1, b: 0 })
  t.mock.timers.tick(7)
  await flush()
  t.mock.timers.tick(0)
  await flush()
  await starting
  assert.deepEqual(calls, { a: 1, b: 1 })
  // A failed at t=2 and B at t=9; neither retries inside its back-off.
  t.mock.timers.tick(100)
  await flush()
  assert.deepEqual(calls, { a: 1, b: 1 })
  t.mock.timers.tick(292)
  await flush()
  assert.deepEqual(calls, { a: 1, b: 1 }, 'before the first back-off ends')
  t.mock.timers.tick(1)
  await flush()
  assert.deepEqual(
    calls,
    { a: 2, b: 1 },
    'A retries only after its back-off and does not make B retry early',
  )
  refresher.dispose()
})

test('catalog refresher schedules a known and a cold target independently', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  const calls = { known: 0, cold: 0 }
  const refresher = new CatalogRefresher({
    periodMs: 1_000,
    minBackoffMs: 100,
    random: () => 0.5,
  })
  refresher.addSource('claude', {
    targets: () => [
      target('claude', 'known', {
        known: async () => {
          await new Promise((resolve) => setTimeout(resolve, 5))
          return true
        },
        refresh: async () => {
          calls.known += 1
        },
      }),
      target('claude', 'cold', {
        known: async () => {
          await new Promise((resolve) => setTimeout(resolve, 9))
          return false
        },
        refresh: async () => {
          calls.cold += 1
        },
      }),
    ],
  })
  const starting = refresher.start()
  await flush()
  t.mock.timers.tick(5)
  await flush()
  t.mock.timers.tick(4)
  await flush()
  t.mock.timers.tick(0)
  await flush()
  assert.deepEqual(calls, { known: 0, cold: 1 })
  t.mock.timers.tick(495)
  await flush()
  assert.deepEqual(
    calls,
    { known: 0, cold: 1 },
    'the known offset is not early',
  )
  t.mock.timers.tick(1)
  await flush()
  await starting
  assert.deepEqual(
    calls,
    { known: 1, cold: 1 },
    'each ran once at its own due time',
  )
  refresher.dispose()
})

test('catalog refresher single cold target control reads once then one period later', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  let calls = 0
  let known = false
  const refresher = new CatalogRefresher({
    periodMs: 5_000,
    minBackoffMs: 400,
    random: () => 0,
  })
  refresher.addSource('claude', {
    targets: () => [
      target('claude', 'a', {
        known: async () => {
          await new Promise((resolve) => setTimeout(resolve, 2))
          return known
        },
        refresh: async () => {
          calls += 1
          known = true
        },
      }),
    ],
  })
  const starting = refresher.start()
  await flush()
  t.mock.timers.tick(2)
  await flush()
  t.mock.timers.tick(0)
  await flush()
  await starting
  assert.equal(calls, 1)
  t.mock.timers.tick(4_999)
  await flush()
  assert.equal(calls, 1)
  t.mock.timers.tick(1)
  await flush()
  assert.equal(calls, 2)
  refresher.dispose()
})
