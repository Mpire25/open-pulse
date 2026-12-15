import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import type { Priority } from '../src/main/health-api'

type HealthApi = typeof import('../src/main/health-api')

const originalFetch = globalThis.fetch
let sentAt: number[] = []
let api: HealthApi
let copies = 0

function read(priority: Priority = 0, signal?: AbortSignal): Promise<unknown> {
  return api.listData('token', 'steps', 'interval', '2026-07-01', '2026-07-02', 'all-sources', priority, signal)
}

function reads(count: number, priority: Priority = 0): Array<Promise<unknown>> {
  return Array.from({ length: count }, () => read(priority))
}

/** Lets promise callbacks run without moving the clock. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

async function advance(ms: number, step = 50): Promise<void> {
  for (let elapsed = 0; elapsed < ms; elapsed += step) {
    jest.advanceTimersByTime(step)
    await settle()
  }
}

function respondWith(status: () => number, headers?: Record<string, string>): void {
  globalThis.fetch = (async () => {
    sentAt.push(performance.now())
    return new Response('{}', { status: status(), headers })
  }) as unknown as typeof fetch
}

beforeEach(async () => {
  jest.useFakeTimers()
  // The scheduler is module state shared by every test file, so each test gets
  // its own copy with a full allowance on the fake clock.
  const path = `../src/main/health-api?scheduler-test=${copies++}`
  api = await import(path) as HealthApi
  sentAt = []
  respondWith(() => 200)
})

afterEach(() => {
  jest.useRealTimers()
  globalThis.fetch = originalFetch
})

describe('health request scheduler', () => {
  test('sends a whole page of requests at once', async () => {
    const page = reads(14)
    await settle()
    expect(sentAt).toHaveLength(14)
    await Promise.all(page)
  })

  test('never exceeds 300 requests in any minute under sustained load', async () => {
    const all = Promise.all(reads(700))
    await advance(3 * 60_000)
    await all
    expect(sentAt).toHaveLength(700)
    const busiest = Math.max(...sentAt.map((start) =>
      sentAt.filter((at) => at >= start && at < start + 60_000).length
    ))
    expect(busiest).toBeLessThan(300)
    expect(busiest).toBeGreaterThan(250)
  })

  test('a page opened during a history backfill does not wait for it', async () => {
    const history = reads(60, 2)
    await settle()
    const historySent = sentAt.length
    expect(historySent).toBeLessThan(60)

    const page = reads(14, 0)
    await settle()
    expect(sentAt).toHaveLength(historySent + 14)
    await Promise.all(page)

    await advance(20_000)
    await Promise.all(history)
    expect(sentAt).toHaveLength(74)
  })

  test('a rate-limit response holds every request, then resumes at the steady pace', async () => {
    let limited = true
    respondWith(() => limited ? 429 : 200, { 'retry-after': '5' })
    const first = read()
    await settle()
    expect(sentAt).toHaveLength(1)
    const resumeAt = performance.now() + 5_000
    limited = false

    const queued = reads(10)
    await advance(4_900)
    expect(sentAt).toHaveLength(1)

    await advance(5_000)
    await Promise.all([first, ...queued])
    const resumed = sentAt.slice(1)
    expect(resumed).toHaveLength(11)
    expect(resumed[0]).toBeGreaterThanOrEqual(resumeAt)
    for (let i = 1; i < resumed.length; i++) {
      expect(resumed[i] - resumed[i - 1]).toBeGreaterThanOrEqual(200)
    }
  })

  test('a request cancelled as its turn comes up is never sent', async () => {
    const controller = new AbortController()
    const cancelled = read(0, controller.signal)
    controller.abort()
    await expect(cancelled).rejects.toHaveProperty('name', 'AbortError')
    expect(sentAt).toHaveLength(0)
  })
})
