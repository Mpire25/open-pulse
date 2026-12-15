import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const userData = mkdtempSync(join(tmpdir(), 'open-pulse-export-intraday-'))
const originalFetch = globalThis.fetch
const originalTimeZone = process.env.TZ

mock.module('electron', () => ({
  app: { getPath: () => userData },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value, 'utf8'),
    decryptString: (value: Buffer) => value.toString('utf8')
  },
  shell: { openExternal: async () => undefined }
}))

const { exportHealthData } = await import('../src/main/health-export')
const { intradayBatches, resetHealthAccount } = await import('../src/main/health-service')
const { shiftIsoDate } = await import('../src/main/health-api')
const { setSecret } = await import('../src/main/store')

const HOUR = 3_600_000
// New York's clocks go forward on 8 March 2026, inside this range.
const START = '2026-03-01'
const END = '2026-03-14'
const DAYS = 14

type Reading = { at: number; value: number }
interface Call { kind: 'steps' | 'heart-rate' | 'sleep'; method: 'rollUp' | 'probe' | 'raw'; start: string }

let calls: Call[] = []
let offsetAt: (at: number) => number
let wornAt: (at: number) => boolean
let hasSleep: boolean
let hasHeart: boolean
let end: string
let reject: (call: Call) => boolean
let onCall: (call: Call) => void

const machineOffset = (at: number): number => -new Date(at).getTimezoneOffset() * 60_000

function civil(at: number): Record<string, unknown> {
  const local = new Date(at + offsetAt(at))
  return {
    date: { year: local.getUTCFullYear(), month: local.getUTCMonth() + 1, day: local.getUTCDate() },
    time: { hours: local.getUTCHours(), minutes: local.getUTCMinutes() }
  }
}

const civilDate = (at: number): string => new Date(at + offsetAt(at)).toISOString().slice(0, 10)

/** Readings every 20 minutes, each with its own value so a shifted hour shows. */
function recorded(from: number, to: number): Reading[] {
  const out: Reading[] = []
  for (let at = Math.ceil(from / (HOUR / 3)) * (HOUR / 3); at < to; at += HOUR / 3) {
    if (wornAt(at)) out.push({ at, value: 50 + ((at / (HOUR / 3)) % 97) })
  }
  return out
}

function sleepPoints(): unknown[] {
  const points: unknown[] = []
  for (let date = START; date <= shiftIsoDate(END, 1); date = shiftIsoDate(date, 1)) {
    // 23:00 to 07:00 on the tracker's clock.
    const utcMidnight = Date.parse(`${date}T00:00:00Z`)
    const start = utcMidnight - HOUR - offsetAt(utcMidnight)
    const end = utcMidnight + 7 * HOUR - offsetAt(utcMidnight + 12 * HOUR)
    points.push({
      dataPointName: `night-${date}`,
      sleep: {
        interval: {
          startTime: new Date(start).toISOString(),
          endTime: new Date(end).toISOString(),
          civilStartTime: civil(start),
          civilEndTime: civil(end)
        },
        summary: { minutesAsleep: '440', minutesInSleepPeriod: '480' },
        metadata: { main: true, processed: true }
      }
    })
  }
  return points
}

/** Answers like Google: rollup windows run from the range start, with its range and page limits. */
async function fakeGoogle(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input))
  const kind = url.pathname.match(/dataTypes\/([^/]+)\//)?.[1]
  const readings = (from: number, to: number): Reading[] => kind === 'heart-rate' && !hasHeart ? [] : recorded(from, to)
  if (kind !== 'steps' && kind !== 'heart-rate') {
    if (kind === 'sleep') calls.push({ kind, method: 'raw', start: '' })
    return Response.json({ dataPoints: kind === 'sleep' && hasSleep ? sleepPoints() : [] })
  }
  const value = (reading: Reading): Record<string, unknown> => ({ countSum: String(reading.value) })
  if (url.pathname.endsWith(':rollUp')) {
    const body = JSON.parse(String(init?.body))
    const from = Date.parse(body.range.startTime)
    const to = Date.parse(body.range.endTime)
    const call: Call = { kind, method: 'rollUp', start: body.range.startTime }
    calls.push(call)
    onCall(call)
    const limit = (kind === 'steps' ? 90 : 14) * 24 * HOUR
    if (reject(call) || to - from > limit || body.pageSize > 10_000) {
      return Response.json({ error: { code: 400, message: 'Invalid range', status: 'INVALID_ARGUMENT' } }, { status: 400 })
    }
    const size = parseInt(body.windowSize) * 1000
    const windows = new Map<number, Reading[]>()
    for (const reading of readings(from, to)) {
      const start = from + Math.floor((reading.at - from) / size) * size
      windows.set(start, [...(windows.get(start) ?? []), reading])
    }
    // Small pages, so a batch that drops the later ones is caught.
    const offset = Number(body.pageToken ?? 0)
    const all = [...windows]
    const page = all.slice(offset, offset + 400)
    return Response.json({
      rollupDataPoints: page.map(([start, group]) => ({
        startTime: new Date(start).toISOString(),
        ...(kind === 'steps'
          ? { steps: value({ at: start, value: group.reduce((sum, reading) => sum + reading.value, 0) }) }
          : { heartRate: { beatsPerMinuteAvg: group[0].value } })
      })),
      ...(offset + 400 < all.length ? { nextPageToken: String(offset + 400) } : {})
    })
  }
  const [first, last] = [...url.searchParams.get('filter')!.matchAll(/\d{4}-\d{2}-\d{2}/g)].map(([date]) => date)
  const probe = url.searchParams.get('pageSize') === '1'
  calls.push({ kind, method: probe ? 'probe' : 'raw', start: first })
  const from = Date.parse(`${first}T00:00:00Z`)
  const points = readings(from - 24 * HOUR, from + 48 * HOUR)
    .filter(({ at }) => civilDate(at) >= first && civilDate(at) < last)
    .map(({ at, value: amount }) => {
      const time = new Date(at).toISOString()
      const offset = `${offsetAt(at) / 1000}s`
      return kind === 'steps'
        ? { steps: { interval: { startTime: time, startUtcOffset: offset, civilStartTime: civil(at) }, count: String(amount) } }
        : { heartRate: { sampleTime: { physicalTime: time, utcOffset: offset, civilTime: civil(at) }, beatsPerMinute: String(amount) } }
    })
  return Response.json({ dataPoints: probe ? points.slice(0, 1) : points })
}

function connect(): void {
  resetHealthAccount()
  setSecret('google-tokens', { accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + HOUR })
  calls = []
}

interface Exported { intraday: Record<'hourly' | 'heartRate', { rows: unknown[][] }>; warnings?: string[] }

async function runExport(signal = new AbortController().signal, progress: number[] = []): Promise<Exported> {
  const path = join(userData, 'export.json')
  await exportHealthData(
    { start: START, end, metrics: [], sections: ['hourly'], fullHeartRate: true },
    path,
    signal,
    (update) => { if (update.phase === 'intraday') progress.push(update.done ?? 0) }
  )
  return JSON.parse(readFileSync(path, 'utf8'))
}

/** Every reading must land on the day and hour the tracker's own clock showed. */
function expectTrackerHours(exported: Exported): void {
  const from = Date.parse(`${START}T00:00:00Z`)
  const steps = new Map<string, number[]>()
  const heart: unknown[][] = []
  for (const { at, value } of recorded(from - 24 * HOUR, from + (DAYS + 1) * 24 * HOUR)) {
    const date = civilDate(at)
    if (date < START || date > end) continue
    const [hours, minutes] = new Date(at + offsetAt(at)).toISOString().slice(11, 16).split(':')
    if (hasHeart) heart.push([date, `${hours}:${minutes}:00`, value])
    if (!steps.has(date)) steps.set(date, new Array(24).fill(0))
    steps.get(date)![Number(hours)] += value
  }
  const sorted = (rows: unknown[][]): string[] => rows.map((row) => row.join(' ')).sort()
  expect(steps.size).toBeGreaterThan(0)
  expect(sorted(exported.intraday.heartRate.rows)).toEqual(sorted(heart))
  expect(exported.intraday.hourly.rows.filter((row) => row[2] != null).map((row) => row.slice(0, 3)))
    .toEqual([...steps].flatMap(([date, hourly]) => hourly.map((value, hour) => [date, hour, value])))
}

const count = (kind: Call['kind'], method: Call['method']): number =>
  calls.filter((call) => call.kind === kind && call.method === method).length

beforeEach(() => {
  process.env.TZ = 'America/New_York'
  offsetAt = machineOffset
  wornAt = () => true
  hasSleep = true
  hasHeart = true
  end = END
  reject = () => false
  onCall = () => {}
  globalThis.fetch = fakeGoogle as typeof fetch
  connect()
})

afterEach(() => {
  globalThis.fetch = originalFetch
  if (originalTimeZone === undefined) delete process.env.TZ
  else process.env.TZ = originalTimeZone
})

afterAll(() => rmSync(userData, { recursive: true, force: true }))

describe('intraday export batches', () => {
  test('a batch stops at 13 days, a gap and a clock change', () => {
    const dates = Array.from({ length: 28 }, (_, index) => shiftIsoDate('2026-02-20', index))
    const batches = intradayBatches(dates.filter((date) => date !== '2026-03-15'))
    expect(batches.map((batch) => [batch[0], batch.at(-1)])).toEqual([
      ['2026-02-20', '2026-03-04'],
      ['2026-03-05', '2026-03-08'],
      ['2026-03-09', '2026-03-14'],
      ['2026-03-16', '2026-03-19']
    ])
  })

  test('reads two weeks in a few requests, on the right hours', async () => {
    const progress: number[] = []
    const exported = await runExport(undefined, progress)

    expect(calls.filter((call) => call.method === 'probe')).toEqual([])
    const ranges = (kind: Call['kind']): number => new Set(calls.filter((call) => call.kind === kind && call.method === 'rollUp').map((call) => call.start)).size
    expect(ranges('steps')).toBe(2)
    expect(ranges('heart-rate')).toBe(2)
    expect(count('sleep', 'raw')).toBe(1)
    expect(exported.warnings).toBeUndefined()
    expect(progress).toEqual([...progress].sort((a, b) => a - b))
    expect(progress.at(-1)).toBe(DAYS)
    expectTrackerHours(exported)
  }, 60_000)

  test('reads nothing again while the days are still fresh', async () => {
    await runExport()
    calls = []
    await runExport()
    expect(calls).toEqual([])
  }, 60_000)

  test('checks the clock once per day when there is no sleep to go by', async () => {
    hasSleep = false
    const exported = await runExport()
    expect(count('heart-rate', 'probe')).toBe(DAYS)
    expect(count('steps', 'probe')).toBe(0)
    expectTrackerHours(exported)
  }, 60_000)

  test('keeps the tracker\'s own hours for days spent in another timezone', async () => {
    const left = Date.parse('2026-03-03T05:00:00Z')
    const returned = Date.parse('2026-03-06T05:00:00Z')
    offsetAt = (at) => at >= left && at < returned ? HOUR : machineOffset(at)
    const exported = await runExport()
    expect(calls.filter((call) => call.kind === 'heart-rate' && call.method === 'raw').map((call) => call.start).sort())
      .toEqual(['2026-03-03', '2026-03-04', '2026-03-05', '2026-03-06'])
    expectTrackerHours(exported)
  }, 60_000)

  test('keeps the tracker\'s own hours when a day abroad has steps but no heart rate', async () => {
    end = '2026-03-03'
    hasSleep = false
    hasHeart = false
    offsetAt = () => 9 * HOUR
    expectTrackerHours(await runExport())
  }, 60_000)

  test('does not batch days the sleep records already place on another clock', async () => {
    end = '2026-03-03'
    offsetAt = () => 9 * HOUR
    const exported = await runExport()
    // One rollup, one check and one civil read per day and type, as before batching.
    for (const kind of ['steps', 'heart-rate'] as const) {
      expect([count(kind, 'rollUp'), count(kind, 'probe'), count(kind, 'raw')]).toEqual([3, 3, 3])
    }
    expectTrackerHours(exported)
  }, 60_000)

  test('does not check the clock for days before the tracker was worn', async () => {
    hasSleep = false
    const firstWorn = Date.parse('2026-03-13T04:00:00Z')
    wornAt = (at) => at >= firstWorn
    const exported = await runExport()
    // Only the ends of each batch, whose neighbours it can't see, and the worn days.
    expect(count('heart-rate', 'probe')).toBe(6)
    expectTrackerHours(exported)
  }, 60_000)

  test('reads a rejected batch day by day', async () => {
    let rejected = 0
    reject = (call) => call.kind === 'heart-rate' && call.start.startsWith('2026-03-01') && rejected++ === 0
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const exported = await runExport()
      expect(rejected).toBe(2)
      expect(exported.warnings).toBeUndefined()
      expectTrackerHours(exported)
    } finally { warn.mockRestore() }
  }, 60_000)

  test('stops asking Google once cancelled', async () => {
    const controller = new AbortController()
    onCall = () => controller.abort(new DOMException('Cancelled', 'AbortError'))
    await expect(runExport(controller.signal)).rejects.toThrow()
    const sent = calls.length
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(calls).toHaveLength(sent)
    expect(sent).toBeLessThanOrEqual(3)
  }, 60_000)
})
