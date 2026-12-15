// Domain-split health queries over the per-day archive.
//
// Every query answers from the archive first and fetches only the days that
// are missing or stale, so switching dates reuses everything already synced
// and an app restart renders instantly from the encrypted disk cache.
// Requests are priority-ordered: the selected day's numbers arrive before
// history backfills.

import { cachedSleepDay, groupSleepDays } from '../shared/sleep'
import type {
  ActivityIntradayMetric,
  ActivityIntradayResult,
  BodyMeasurementsResult,
  DailySeries,
  DayMetrics,
  DayValues,
  HealthDay,
  HeartDetailMetric,
  HeartDetailResult,
  HeartDetailScope,
  HeartRatePoint,
  IntradaySnapshot,
  IntradayScope,
  MetricKey,
  NutritionLogEntry,
  NutritionLogsResult,
  PairedDevice,
  SeriesResult,
  SleepNight,
  SleepDay,
  SleepRangeResult,
  Workout,
  WorkoutTrackResult,
  WorkoutsResult
} from '../shared/types'
import { ACTIVITY_INTRADAY_WINDOW_MINUTES, METRIC_KEYS } from '../shared/types'
import { getGoogleAccessToken } from './google-auth'
import {
  dailyRollUp,
  dateFromCivil,
  exportExerciseTcx,
  getFirstDataPoint,
  HealthApiError,
  listData,
  listRawData,
  listPairedDevices,
  minuteFromCivil,
  physicalRollUp,
  shiftIsoDate,
  type CivilDateTime,
  type Priority,
  type RawDataPoint,
  type RollupPoint
} from './health-api'
import {
  clearFetched,
  deviceLastSync,
  fetchedAt,
  markAllStale,
  markDaysStale,
  markFetched,
  mergeValues,
  peekDay,
  setActivityIntraday,
  setHeartDetail,
  setIntradayHeart,
  setIntradaySteps,
  setDeviceLastSync,
  setSleep,
  setWorkouts,
  wipeArchive
} from './metric-store'
import {
  contiguousDateSpans,
  type DateSpan,
  isPartialFetchCoolingDown,
  partialFetchGroupId,
  valuesToMerge
} from './group-cache'
import { activityRollupBreakdown, activityRollupPoints, calorieEnergyBreakdown } from './activity-intraday'
import {
  bmiFrom,
  NUTRITION_DAY_METRICS,
  nutritionFallbackDates,
  nutritionLogDate,
  parseBodyMeasurements,
  parseLatestHeight,
  parseNutritionLogs,
  parseNutritionLogTotals
} from './body-nutrition-detail'
import { parseHeartZones } from './heart-detail'
import {
  HEART_RATE_ROLLUP_WINDOW_SECONDS,
  WORKOUT_HEART_RATE_WINDOW_SECONDS,
  heartRatePointsFromRollups
} from './heart-rate-rollup'
import {
  STEPS_ROLLUP_WINDOW_SECONDS,
  hourlyStepsFromRollups
} from './steps-rollup'
import { mapSleep, SLEEP_SUMMARY_FIELDS } from './sleep-detail'
import { nutrientGrams, nutrientMineralGrams } from './nutrition'
import { parseExerciseTcx } from './tcx'
import {
  abortSharedOperations,
  createSharedOperation,
  waitForSharedOperation,
  type SharedOperation
} from './shared-operation'

let healthAccountGeneration = 0
const INTRADAY_STEPS_GROUP = 'intraday-steps-v4'
const INTRADAY_HEART_GROUP = 'intraday-heart-v5'

class HealthAccountChangedError extends Error {
  constructor() {
    super('The connected Google account changed while this health request was running.')
    this.name = 'HealthAccountChangedError'
  }
}

function rethrowIfAborted(error: unknown): void {
  if (error instanceof DOMException && error.name === 'AbortError') throw error
}

function assertCurrentAccount(generation: number): void {
  if (generation !== healthAccountGeneration) throw new HealthAccountChangedError()
}

async function requireGoogleAccessToken(): Promise<string> {
  const token = await getGoogleAccessToken()
  if (!token) throw new Error('Google Health is not connected. Connect an account in Settings to view health data.')
  return token
}

// ---------------------------------------------------------------------------
// Dates & freshness

function isoDate(d: Date): string {
  const tz = d.getTimezoneOffset() * 60_000
  return new Date(d.getTime() - tz).toISOString().slice(0, 10)
}

function todayIso(): string {
  return isoDate(new Date())
}

function listDates(start: string, end: string): string[] {
  const out: string[] = []
  for (let d = start; d <= end; d = shiftIsoDate(d, 1)) out.push(d)
  return out
}

/** Clamp to [something sane, today] and make sure start <= end. */
function normalizeRange(start: string, end: string): [string, string] {
  const today = todayIso()
  const valid = (d: string): string => (/^\d{4}-\d{2}-\d{2}$/.test(d) ? d : today)
  let s = valid(start)
  let e = valid(end)
  if (e > today) e = today
  if (s > e) s = e
  return [s, e]
}

// Older days change less often but still can — late tracker syncs, backdated
// weight or food logs, reprocessed sleep — so every age gets rechecked, just
// less often the older it is.
const TTL_TODAY_MS = 2 * 60_000
const TTL_RECENT_MS = 30 * 60_000 // late device syncs still land on recent days
const TTL_WEEKS_MS = 24 * 60 * 60_000
const TTL_HISTORY_MS = 7 * 24 * 60 * 60_000
const TTL_ARCHIVE_MS = 30 * 24 * 60 * 60_000

/** The rolling window the background sync keeps current. */
export const RECENT_HISTORY_DAYS = 180

export function isHealthCacheTimestampFresh(date: string, at: number, now = Date.now()): boolean {
  const today = isoDate(new Date(now))
  const age = now - at
  if (date >= today) return age < TTL_TODAY_MS
  if (date >= shiftIsoDate(today, -3)) return age < TTL_RECENT_MS
  if (date >= shiftIsoDate(today, -14)) return age < TTL_WEEKS_MS
  if (date >= shiftIsoDate(today, -(RECENT_HISTORY_DAYS - 1))) return age < TTL_HISTORY_MS
  return age < TTL_ARCHIVE_MS
}

function isFresh(group: string, date: string, now = Date.now()): boolean {
  const at = fetchedAt(group, date)
  if (at != null) return isHealthCacheTimestampFresh(date, at, now)
  return isPartialFetchCoolingDown(fetchedAt(partialFetchGroupId(group), date), now)
}

let lastRequestTime = 0

/** Strictly increasing, so reads started in the same millisecond still have an order. */
function nextRequestTime(): number {
  lastRequestTime = Math.max(Date.now(), lastRequestTime + 1)
  return lastRequestTime
}

function hasNewerFetch(group: string, date: string, requestedAt: number): boolean {
  return (fetchedAt(group, date) ?? 0) > requestedAt
    || (fetchedAt(partialFetchGroupId(group), date) ?? 0) > requestedAt
}

/** Small spans are what the user is looking at; long spans are backfill. */
function spanPriority(days: number): Priority {
  if (days <= 2) return 0
  if (days <= 31) return 1
  return 2
}

export interface SyncOptions {
  /**
   * 'background' (the default) answers from the archive and rechecks stale
   * days afterwards, notifying views if anything changed. 'await' fetches every
   * stale day first. Days never fetched are always awaited.
   */
  mode?: 'await' | 'background'
  /** Overrides the span-size priority, e.g. for an answer the user is waiting on. */
  priority?: Priority
}

type SpanFetcher = (span: DateSpan, priority: Priority, signal?: AbortSignal) => Promise<boolean>

let healthDataChangedListener: (() => void) | null = null
let healthDataChangedTimer: NodeJS.Timeout | null = null

/** Called (debounced) when a fetch changes data views may show. */
export function onHealthDataChanged(listener: (() => void) | null): void {
  healthDataChangedListener = listener
}

function notifyHealthDataChanged(): void {
  if (healthDataChangedTimer) return
  healthDataChangedTimer = setTimeout(() => {
    healthDataChangedTimer = null
    healthDataChangedListener?.()
  }, 300)
}

const revalidatingDays = new Set<string>()
const revalidationControllers = new Set<AbortController>()

async function fetchSpans(
  dates: string[],
  generation: number,
  options: SyncOptions,
  fetchSpan: SpanFetcher,
  signal?: AbortSignal
): Promise<void> {
  const results = await Promise.allSettled(
    contiguousDateSpans(dates).map((span) =>
      fetchSpan(span, options.priority ?? spanPriority(span.dates.length), signal)
    )
  )
  const changed = results.some((result) => result.status === 'fulfilled' && result.value)
  if (changed && generation === healthAccountGeneration) notifyHealthDataChanged()
  const failure = results.find((result) => result.status === 'rejected')
  if (failure?.status === 'rejected') throw failure.reason
}

/** Rechecks days views already show without making them wait. */
function revalidateInBackground(
  groupId: string,
  dates: string[],
  generation: number,
  options: SyncOptions,
  fetchSpan: SpanFetcher
): void {
  const pending = dates.filter((date) => !revalidatingDays.has(`${groupId}:${date}`))
  if (!pending.length) return
  const keys = pending.map((date) => `${groupId}:${date}`)
  for (const key of keys) revalidatingDays.add(key)
  const controller = new AbortController()
  revalidationControllers.add(controller)
  fetchSpans(pending, generation, options, fetchSpan, controller.signal)
    .catch((error) => {
      if (controller.signal.aborted || error instanceof HealthAccountChangedError) return
      console.error(`[health] background recheck of ${groupId} failed:`, error)
    })
    .finally(() => {
      revalidationControllers.delete(controller)
      for (const key of keys) revalidatingDays.delete(key)
    })
}

/**
 * Makes a fetch group current for [start, end]: never-fetched days are fetched
 * before returning; stale days are fetched first or rechecked in the
 * background, depending on the mode.
 */
async function syncDays(
  groupId: string,
  start: string,
  end: string,
  force: boolean,
  generation: number,
  options: SyncOptions,
  fetchSpan: SpanFetcher,
  signal?: AbortSignal
): Promise<void> {
  const stale = listDates(start, end).filter((d) => force || !isFresh(groupId, d))
  if (stale.length === 0) return
  const background = !force && (options.mode ?? 'background') === 'background'
  const known = (date: string): boolean =>
    fetchedAt(groupId, date) != null || fetchedAt(partialFetchGroupId(groupId), date) != null
  const now = background ? stale.filter((date) => !known(date)) : stale
  if (background) {
    const later = stale.filter(known)
    if (later.length) revalidateInBackground(groupId, later, generation, options, fetchSpan)
  }
  if (now.length === 0) return
  await fetchSpans(now, generation, options, fetchSpan, signal)
}

function num(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function durationSeconds(value: unknown): number {
  if (typeof value !== 'string') return 0
  const n = Number(value.replace(/s$/, ''))
  return Number.isFinite(n) ? n : 0
}

// ---------------------------------------------------------------------------
// Fetch groups
//
// A group is the unit of fetching and freshness: one API call that yields one
// or more daily metrics over a date range.

interface FetchGroup {
  id: string
  metrics: MetricKey[]
  fetch: (
    token: string,
    start: string,
    endExclusive: string,
    priority: Priority,
    signal?: AbortSignal
  ) => Promise<Map<string, DayValues> | PartialFetchResult>
}

interface PartialFetchResult {
  values: Map<string, DayValues>
  complete: false
}

function rollupGroup(
  id: string,
  dataType: string,
  metrics: MetricKey[],
  extract: (p: RollupPoint) => DayValues
): FetchGroup {
  return {
    id,
    metrics,
    fetch: async (token, start, endExclusive, priority, signal) => {
      const points = await dailyRollUp(token, dataType, start, endExclusive, priority, signal)
      const map = new Map<string, DayValues>()
      for (const p of points) {
        const date = dateFromCivil(p.civilStartTime)
        if (date) map.set(date, extract(p))
      }
      return map
    }
  }
}

async function fetchNutritionRawData(
  token: string,
  start: string,
  endExclusive: string,
  priority: Priority,
  signal?: AbortSignal
): Promise<RawDataPoint[]> {
  try {
    return await listRawData(token, 'nutrition-log', 'session', start, endExclusive, priority, signal)
  } catch (error) {
    if (!(error instanceof HealthApiError) || error.status !== 400) throw error
    return listRawData(token, 'nutrition-log', 'sample', start, endExclusive, priority, signal)
  }
}

interface RawDayCacheEntry {
  points: RawDataPoint[]
  fetchedAt: number
}

const nutritionRawCache = new Map<string, RawDayCacheEntry>()
const nutritionRawInFlight = new Map<string, SharedOperation<void>>()
const weightRawCache = new Map<string, RawDayCacheEntry>()
const weightRawInFlight = new Map<string, SharedOperation<void>>()
const heartThresholdRawCache = new Map<string, RawDayCacheEntry>()
const heartThresholdRawInFlight = new Map<string, SharedOperation<void>>()

function rawDayFresh(entry: RawDayCacheEntry | undefined, date: string, now = Date.now()): boolean {
  return entry ? isHealthCacheTimestampFresh(date, entry.fetchedAt, now) : false
}

function rawSampleDate(point: RawDataPoint, key: 'weight'): string | null {
  const value = point[key] as
    | { sampleTime?: { civilTime?: CivilDateTime; physicalTime?: string } }
    | undefined
  return dateFromCivil(value?.sampleTime?.civilTime)
    ?? (value?.sampleTime?.physicalTime?.slice(0, 10) || null)
}

function dailyHeartZoneDate(point: RawDataPoint): string | null {
  const value = point.dailyHeartRateZones as { date?: CivilDateTime } | undefined
  return dateFromCivil(value?.date)
}

async function cachedRawRange(
  cache: Map<string, RawDayCacheEntry>,
  inFlightByDate: Map<string, SharedOperation<void>>,
  start: string,
  endExclusive: string,
  fetchRange: (start: string, endExclusive: string, signal: AbortSignal) => Promise<RawDataPoint[]>,
  dateOf: (point: RawDataPoint) => string | null,
  generation: number,
  signal?: AbortSignal
): Promise<RawDataPoint[]> {
  const end = shiftIsoDate(endExclusive, -1)
  const dates = listDates(start, end)
  const waits = new Set<SharedOperation<void>>()
  const uncovered = dates.filter((date) => {
    if (rawDayFresh(cache.get(date), date)) return false
    const pending = inFlightByDate.get(date)
    if (pending && !pending.controller.signal.aborted) {
      waits.add(pending)
      return false
    }
    if (pending) inFlightByDate.delete(date)
    return true
  })

  for (const span of contiguousDateSpans(uncovered)) {
    const spanEndExclusive = shiftIsoDate(span.end, 1)
    const operation = createSharedOperation(async (sharedSignal) => {
      const points = await fetchRange(span.start, spanEndExclusive, sharedSignal)
      assertCurrentAccount(generation)
      const byDate = new Map<string, RawDataPoint[]>()
      for (const point of points) {
        const date = dateOf(point)
        if (!date) continue
        const values = byDate.get(date) ?? []
        values.push(point)
        byDate.set(date, values)
      }
      const fetchedAt = Date.now()
      for (const date of span.dates) cache.set(date, { points: byDate.get(date) ?? [], fetchedAt })
    })
    const cleanup = (): void => {
      for (const date of span.dates) {
        if (inFlightByDate.get(date) === operation) inFlightByDate.delete(date)
      }
    }
    operation.promise.then(cleanup, cleanup)
    for (const date of span.dates) inFlightByDate.set(date, operation)
    waits.add(operation)
  }

  await Promise.all([...waits].map((operation) => waitForSharedOperation(operation, signal)))
  return dates.flatMap((date) => cache.get(date)?.points ?? [])
}

function nutritionRawRange(
  token: string,
  start: string,
  endExclusive: string,
  priority: Priority,
  signal?: AbortSignal
): Promise<RawDataPoint[]> {
  const generation = healthAccountGeneration
  return cachedRawRange(
    nutritionRawCache,
    nutritionRawInFlight,
    start,
    endExclusive,
    (rangeStart, rangeEnd, sharedSignal) =>
      fetchNutritionRawData(token, rangeStart, rangeEnd, priority, sharedSignal),
    nutritionLogDate,
    generation,
    signal
  )
}

function weightRawRange(
  token: string,
  start: string,
  endExclusive: string,
  priority: Priority,
  signal?: AbortSignal
): Promise<RawDataPoint[]> {
  const generation = healthAccountGeneration
  return cachedRawRange(
    weightRawCache,
    weightRawInFlight,
    start,
    endExclusive,
    (rangeStart, rangeEnd, sharedSignal) =>
      listRawData(token, 'weight', 'sample', rangeStart, rangeEnd, priority, sharedSignal),
    (point) => rawSampleDate(point, 'weight'),
    generation,
    signal
  )
}

function heartThresholdRawRange(
  token: string,
  start: string,
  endExclusive: string,
  priority: Priority,
  signal?: AbortSignal
): Promise<RawDataPoint[]> {
  const generation = healthAccountGeneration
  return cachedRawRange(
    heartThresholdRawCache,
    heartThresholdRawInFlight,
    start,
    endExclusive,
    (rangeStart, rangeEnd, sharedSignal) =>
      listData(token, 'daily-heart-rate-zones', 'daily', rangeStart, rangeEnd, 'all-sources', priority, sharedSignal),
    dailyHeartZoneDate,
    generation,
    signal
  )
}

let heightCache: { generation: number; value: number | null } | null = null
let heightInFlight: SharedOperation<number | null> | null = null

async function getLatestHeight(token: string, priority: Priority, signal?: AbortSignal): Promise<number | null> {
  if (heightCache?.generation === healthAccountGeneration) return heightCache.value
  if (heightInFlight && !heightInFlight.controller.signal.aborted) {
    return waitForSharedOperation(heightInFlight, signal)
  }
  heightInFlight = null
  const generation = healthAccountGeneration
  const operation = createSharedOperation(async (sharedSignal) => {
    const points = await listRawData(
      token,
      'height',
      'sample',
      '2000-01-01',
      shiftIsoDate(todayIso(), 1),
      priority,
      sharedSignal
    )
      assertCurrentAccount(generation)
      const value = parseLatestHeight(points)
      heightCache = { generation, value }
      return value
  })
  const cleanup = (): void => {
    if (heightInFlight === operation) heightInFlight = null
  }
  operation.promise.then(cleanup, cleanup)
  heightInFlight = operation
  return waitForSharedOperation(operation, signal)
}

function dailyRecordGroup(
  id: string,
  dataType: string,
  recordKey: string,
  metrics: MetricKey[],
  extract: (record: Record<string, unknown>) => DayValues
): FetchGroup {
  return {
    id,
    metrics,
    fetch: async (token, start, endExclusive, priority, signal) => {
      const points = await listData(token, dataType, 'daily', start, endExclusive, 'all-sources', priority, signal)
      const map = new Map<string, DayValues>()
      for (const p of points) {
        const record = p[recordKey] as Record<string, unknown> | undefined
        const date = dateFromCivil(record?.date as CivilDateTime | undefined)
        if (record && date) map.set(date, extract(record))
      }
      return map
    }
  }
}

const GROUPS: FetchGroup[] = [
  rollupGroup('steps', 'steps', ['steps'], (p) => ({
    steps: num((p.steps as { countSum?: string })?.countSum)
  })),
  rollupGroup('calories-out', 'total-calories', ['caloriesOut'], (p) => ({
    caloriesOut: num((p.totalCalories as { kcalSum?: number })?.kcalSum)
  })),
  rollupGroup('distance', 'distance', ['distanceKm'], (p) => {
    const mm = num((p.distance as { millimetersSum?: number })?.millimetersSum)
    return { distanceKm: mm == null ? null : +(mm / 1_000_000).toFixed(2) }
  }),
  rollupGroup('floors', 'floors', ['floors'], (p) => ({
    floors: num((p.floors as { countSum?: string })?.countSum)
  })),
  rollupGroup('active-minutes', 'active-minutes', ['activeMinutes'], (p) => {
    const levels = (
      p.activeMinutes as
        | { activeMinutesRollupByActivityLevel?: Array<{ activityLevel?: string; activeMinutesSum?: string }> }
        | undefined
    )?.activeMinutesRollupByActivityLevel
    if (!levels) return { activeMinutes: null }
    let total: number | null = null
    for (const level of levels) {
      if (level.activityLevel === 'MODERATE' || level.activityLevel === 'VIGOROUS') {
        total = (total ?? 0) + (num(level.activeMinutesSum) ?? 0)
      }
    }
    return { activeMinutes: total }
  }),
  rollupGroup('zone-minutes', 'active-zone-minutes', ['activeZoneMinutes'], (p) => {
    const zones = p.activeZoneMinutes as Record<string, unknown> | undefined
    if (!zones) return { activeZoneMinutes: null }
    return { activeZoneMinutes: Object.values(zones).reduce<number>((sum, v) => sum + (num(v) ?? 0), 0) }
  }),
  rollupGroup('sedentary', 'sedentary-period', ['sedentaryMinutes'], (p) => {
    const dur = (p.sedentaryPeriod as { durationSum?: string })?.durationSum
    return { sedentaryMinutes: dur === undefined ? null : Math.round(durationSeconds(dur) / 60) }
  }),
  {
    id: 'weight-bmi-v1',
    metrics: ['weightKg', 'bmi'],
    fetch: async (token, start, endExclusive, priority, signal) => {
      const [weightPoints, heightPoints] = await Promise.all([
        dailyRollUp(token, 'weight', start, endExclusive, priority, signal),
        getLatestHeight(token, priority, signal).catch((error) => {
          rethrowIfAborted(error)
          return null
        })
      ])
      const heightCm = heightPoints
      const map = new Map<string, DayValues>()
      for (const point of weightPoints) {
        const date = dateFromCivil(point.civilStartTime)
        if (!date) continue
        const grams = num((point.weight as { weightGramsAvg?: number })?.weightGramsAvg)
        const weightKg = grams == null ? null : +(grams / 1000).toFixed(1)
        map.set(date, { weightKg, bmi: bmiFrom(weightKg, heightCm) })
      }
      return map
    }
  },
  rollupGroup('body-fat', 'body-fat', ['bodyFatPct'], (p) => ({
    bodyFatPct: num((p.bodyFat as { bodyFatPercentageAvg?: number })?.bodyFatPercentageAvg)
  })),
  rollupGroup('water', 'hydration-log', ['waterMl'], (p) => ({
    waterMl: num(
      (p.hydrationLog as { amountConsumed?: { millilitersSum?: number } })?.amountConsumed?.millilitersSum
    )
  })),
  {
    // Versioned so archived days adopt selective raw-log fallbacks once.
    id: 'nutrition-v7',
    metrics: [...NUTRITION_DAY_METRICS],
    fetch: async (token, start, endExclusive, priority, signal) => {
      const points = await dailyRollUp(token, 'nutrition-log', start, endExclusive, priority, signal)
      const map = new Map<string, DayValues>()
      for (const p of points) {
        const date = dateFromCivil(p.civilStartTime)
        if (!date) continue
        const log = p.nutritionLog as Record<string, unknown> | undefined
        if (!log) {
          map.set(date, {})
          continue
        }
        map.set(date, {
          caloriesIn: num((log.energy as { kcalSum?: number } | undefined)?.kcalSum),
          proteinG: nutrientGrams(log, ['protein', 'proteins', 'proteinG', 'proteinGrams', 'totalProtein', 'dietaryProtein']),
          carbsG: nutrientGrams(log, ['carbohydrate', 'carbohydrates', 'totalCarbohydrate', 'carbs', 'carbsG']),
          fatG: nutrientGrams(log, ['fat', 'fats', 'totalFat', 'fatG']),
          fiberG: nutrientGrams(log, ['fiber', 'fibre', 'dietaryFiber', 'dietaryFibre', 'fiberG']),
          saturatedFatG: nutrientGrams(log, ['saturatedFat', 'saturatedFats', 'saturatedFatG']),
          sodiumG: nutrientMineralGrams(log, ['sodium']),
          sugarG: nutrientGrams(log, ['sugar', 'sugars', 'sugarG'])
        })
      }

      let rawComplete = true
      const rawPoints = (
        await Promise.all(contiguousDateSpans(nutritionFallbackDates(map)).map(async (span) => {
          try {
            return await nutritionRawRange(
              token,
              span.start,
              shiftIsoDate(span.end, 1),
              priority,
              signal
            )
          } catch (error) {
            rethrowIfAborted(error)
            rawComplete = false
            console.error(`[health] raw nutrition fallback failed for ${span.start}..${span.end}:`, error)
            return []
          }
        }))
      ).flat()

      for (const [date, rawValues] of parseNutritionLogTotals(rawPoints)) {
        const values = map.get(date) ?? {}
        for (const metric of NUTRITION_DAY_METRICS) {
          if (values[metric] == null && rawValues[metric] != null) values[metric] = rawValues[metric]
        }
        map.set(date, values)
      }

      return rawComplete ? map : { values: map, complete: false }
    }
  },
  dailyRecordGroup('rhr', 'daily-resting-heart-rate', 'dailyRestingHeartRate', ['restingHeartRate'], (r) => ({
    restingHeartRate: num(r.beatsPerMinute)
  })),
  dailyRecordGroup('hrv', 'daily-heart-rate-variability', 'dailyHeartRateVariability', ['hrvMs'], (r) => ({
    hrvMs: num(r.averageHeartRateVariabilityMilliseconds ?? r.deepSleepRootMeanSquareOfSuccessiveDifferencesMilliseconds)
  })),
  dailyRecordGroup('spo2', 'daily-oxygen-saturation', 'dailyOxygenSaturation', ['spo2Pct'], (r) => ({
    spo2Pct: num(r.averagePercentage)
  })),
  dailyRecordGroup('breathing', 'daily-respiratory-rate', 'dailyRespiratoryRate', ['breathingRate'], (r) => ({
    breathingRate: num(r.breathsPerMinute)
  })),
  dailyRecordGroup(
    'skin-temp',
    'daily-sleep-temperature-derivations',
    'dailySleepTemperatureDerivations',
    ['skinTempDeltaC'],
    (r) => {
      const nightly = num(r.nightlyTemperatureCelsius)
      const baseline = num(r.baselineTemperatureCelsius)
      return { skinTempDeltaC: nightly == null || baseline == null ? null : +(nightly - baseline).toFixed(2) }
    }
  )
]

const GROUP_BY_METRIC = new Map<MetricKey, FetchGroup>()
for (const group of GROUPS) {
  for (const metric of group.metrics) GROUP_BY_METRIC.set(metric, group)
}

// Sleep summary metrics come from the sleep-session group, handled separately.
const SLEEP_METRICS: MetricKey[] = ['sleepMinutes', 'sleepEfficiency']

// ---------------------------------------------------------------------------
// Group syncing

/**
 * Makes `group` fresh for every day in [start, end]. Days that come back empty
 * are stored as explicit nulls so they count as known.
 */
function ensureGroup(
  token: string,
  group: FetchGroup,
  start: string,
  end: string,
  force: boolean,
  generation: number,
  options: SyncOptions,
  signal?: AbortSignal
): Promise<void> {
  return syncDays(group.id, start, end, force, generation, options, async (span, priority, spanSignal) => {
    const requestedAt = nextRequestTime()
    const result = await group.fetch(token, span.start, shiftIsoDate(span.end, 1), priority, spanSignal)
    assertCurrentAccount(generation)
    const complete = result instanceof Map
    const map = complete ? result : result.values
    const dates = span.dates.filter((date) => !hasNewerFetch(group.id, date, requestedAt))
    let changed = false
    for (const date of dates) {
      if (mergeValues(date, valuesToMerge(group.metrics, map.get(date), complete))) changed = true
    }
    const partialGroup = partialFetchGroupId(group.id)
    if (complete) {
      clearFetched(partialGroup, dates)
      markFetched(group.id, dates, requestedAt)
    } else {
      clearFetched(group.id, dates)
      markFetched(partialGroup, dates, requestedAt)
    }
    return changed
  }, signal)
}

const inFlight = new Map<string, SharedOperation<void>>()

function sharedHealthOperation(
  key: string,
  signal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<void>
): Promise<void> {
  let operation = inFlight.get(key)
  if (operation?.controller.signal.aborted) {
    inFlight.delete(key)
    operation = undefined
  }
  if (!operation) {
    operation = createSharedOperation(run)
    inFlight.set(key, operation)
    const cleanup = (): void => {
      if (inFlight.get(key) === operation) inFlight.delete(key)
    }
    operation.promise.then(cleanup, cleanup)
  }
  return waitForSharedOperation(operation, signal)
}

/** Dedupes concurrent syncs of the same group+span (several views share windows). */
function ensureGroupOnce(
  token: string,
  group: FetchGroup,
  start: string,
  end: string,
  force: boolean,
  generation: number,
  options: SyncOptions,
  signal?: AbortSignal
): Promise<void> {
  const key = `${generation}:${group.id}:${start}:${end}:${force}:${syncOptionsKey(options)}`
  return sharedHealthOperation(
    key,
    signal,
    (sharedSignal) => ensureGroup(token, group, start, end, force, generation, options, sharedSignal)
  )
}

function syncOptionsKey(options: SyncOptions): string {
  return `${options.mode ?? 'background'}:${options.priority ?? ''}`
}

// ---------------------------------------------------------------------------
// Sleep summaries and sessions

const SLEEP_SUMMARY_GROUP = 'sleep-summary-v2'
const SLEEP_DETAIL_GROUP = 'sleep-detail-v6'

function sleepByDate(points: RawDataPoint[]): Map<string, SleepDay> {
  const sessions = points.map(mapSleep).filter((night): night is SleepNight => night !== null)
  return new Map(groupSleepDays(sessions).map((day) => [day.date, day]))
}

function matchesStoredSleepSummary(date: string, day: SleepDay | null): boolean {
  const values = peekDay(date)?.values
  return (day?.minutesAsleep ?? null) === (values?.sleepMinutes ?? null)
    && (day?.efficiency ?? null) === (values?.sleepEfficiency ?? null)
}

function ensureSleepSummaryRange(
  token: string,
  start: string,
  end: string,
  force: boolean,
  generation: number,
  options: SyncOptions,
  signal?: AbortSignal
): Promise<void> {
  return syncDays(SLEEP_SUMMARY_GROUP, start, end, force, generation, options, async (span, priority, spanSignal) => {
    const requestedAt = nextRequestTime()
    const points = await listData(
      token,
      'sleep',
      'sleep',
      span.start,
      shiftIsoDate(span.end, 1),
      'google-wearables',
      priority,
      spanSignal,
      SLEEP_SUMMARY_FIELDS
    )
    assertCurrentAccount(generation)
    const byDate = sleepByDate(points)
    const dates = span.dates.filter((date) => !hasNewerFetch(SLEEP_SUMMARY_GROUP, date, requestedAt))
    let changed = false
    for (const date of dates) {
      const night = byDate.get(date)
      if (mergeValues(date, {
        sleepMinutes: night?.minutesAsleep ?? null,
        sleepEfficiency: night?.efficiency ?? null
      })) changed = true
      if ((fetchedAt(SLEEP_DETAIL_GROUP, date) ?? 0) > 0
        && !matchesStoredSleepSummary(date, cachedSleepDay(peekDay(date)))) {
        // Keep the cached stages visible, but recheck the superseded detail.
        markFetched(SLEEP_DETAIL_GROUP, [date], 0)
        changed = true
      }
    }
    markFetched(SLEEP_SUMMARY_GROUP, dates, requestedAt)
    return changed
  }, signal)
}

function ensureSleepRange(
  token: string,
  start: string,
  end: string,
  force: boolean,
  generation: number,
  options: SyncOptions,
  signal?: AbortSignal
): Promise<void> {
  return syncDays(SLEEP_DETAIL_GROUP, start, end, force, generation, options, async (span, priority, spanSignal) => {
    const requestedAt = nextRequestTime()
    const points = await listData(
      token,
      'sleep',
      'sleep',
      span.start,
      shiftIsoDate(span.end, 1),
      'google-wearables',
      priority,
      spanSignal
    )
    assertCurrentAccount(generation)
    const byDate = sleepByDate(points)
    // A newer summary-only read must not stop the stages being stored, so
    // the detail and the summary values are each guarded by their own group.
    const detailDates = span.dates.filter((date) => !hasNewerFetch(SLEEP_DETAIL_GROUP, date, requestedAt))
    const summaryDates = new Set(
      detailDates.filter((date) => !hasNewerFetch(SLEEP_SUMMARY_GROUP, date, requestedAt))
    )
    const staleDetailDates: string[] = []
    let changed = false
    for (const date of detailDates) {
      const night = byDate.get(date) ?? null
      if (setSleep(date, night)) changed = true
      if (summaryDates.has(date) && mergeValues(date, {
        sleepMinutes: night?.minutesAsleep ?? null,
        sleepEfficiency: night?.efficiency ?? null
      })) changed = true
      if (!matchesStoredSleepSummary(date, night)) staleDetailDates.push(date)
    }
    markFetched(SLEEP_DETAIL_GROUP, detailDates, requestedAt)
    if (staleDetailDates.length) {
      markFetched(SLEEP_DETAIL_GROUP, staleDetailDates, 0)
      changed = true
    }
    markFetched(SLEEP_SUMMARY_GROUP, [...summaryDates], requestedAt)
    return changed
  }, signal)
}

function ensureSleepOnce(
  token: string,
  start: string,
  end: string,
  force: boolean,
  generation: number,
  options: SyncOptions,
  signal?: AbortSignal
): Promise<void> {
  const key = `${generation}:${SLEEP_DETAIL_GROUP}:${start}:${end}:${force}:${syncOptionsKey(options)}`
  return sharedHealthOperation(
    key,
    signal,
    (sharedSignal) => ensureSleepRange(token, start, end, force, generation, options, sharedSignal)
  )
}

function ensureSleepSummaryOnce(
  token: string,
  start: string,
  end: string,
  force: boolean,
  generation: number,
  options: SyncOptions,
  signal?: AbortSignal
): Promise<void> {
  const key = `${generation}:${SLEEP_SUMMARY_GROUP}:${start}:${end}:${force}:${syncOptionsKey(options)}`
  return sharedHealthOperation(
    key,
    signal,
    (sharedSignal) => ensureSleepSummaryRange(token, start, end, force, generation, options, sharedSignal)
  )
}

// ---------------------------------------------------------------------------
// Workouts

interface RawWorkoutMetrics {
  heartRateZoneDurations?: {
    lightTime?: string
    moderateTime?: string
    vigorousTime?: string
    peakTime?: string
  }
  mobilityMetrics?: {
    avgGroundContactTimeDuration?: string
    avgCadenceStepsPerMinute?: number
    avgStrideLengthMillimeters?: string | number
    avgVerticalOscillationMillimeters?: string | number
    avgVerticalRatio?: number
  }
  caloriesKcal?: number
  distanceMillimeters?: number
  steps?: string | number
  averageSpeedMillimetersPerSecond?: number
  averagePaceSecondsPerMeter?: number
  averageHeartRateBeatsPerMinute?: string | number
  elevationGainMillimeters?: number
  activeZoneMinutes?: string | number
  totalSwimLengths?: number
}

interface RawWorkoutSplit {
  startTime?: string
  endTime?: string
  activeDuration?: string
  metricsSummary?: RawWorkoutMetrics
  splitType?: string
}

interface RawExercise {
  exerciseType?: string
  displayName?: string
  interval?: {
    startTime?: string
    startUtcOffset?: string
    endTime?: string
    civilStartTime?: CivilDateTime
  }
  activeDuration?: string
  metricsSummary?: RawWorkoutMetrics
  splits?: RawWorkoutSplit[]
  splitSummaries?: RawWorkoutSplit[]
  exerciseEvents?: Array<{ eventTime?: string; eventUtcOffset?: string; exerciseEventType?: string }>
  exerciseMetadata?: { hasGps?: boolean; poolLengthMillimeters?: string | number }
  notes?: string
}

function durationMinutes(value: unknown): number | null {
  const seconds = durationSeconds(value)
  return seconds > 0 ? seconds / 60 : null
}

function metricDistanceKm(summary: RawWorkoutMetrics): number | null {
  const millimeters = num(summary.distanceMillimeters)
  return millimeters != null ? +(millimeters / 1_000_000).toFixed(3) : null
}

function metricSpeedKph(summary: RawWorkoutMetrics): number | null {
  const millimetersPerSecond = num(summary.averageSpeedMillimetersPerSecond)
  return millimetersPerSecond != null ? +(millimetersPerSecond * 0.0036).toFixed(2) : null
}

function metricPaceSecPerKm(summary: RawWorkoutMetrics): number | null {
  const secondsPerMeter = num(summary.averagePaceSecondsPerMeter)
  return secondsPerMeter != null ? +(secondsPerMeter * 1000).toFixed(1) : null
}

function metricElevationM(summary: RawWorkoutMetrics): number | null {
  const millimeters = num(summary.elevationGainMillimeters)
  return millimeters != null ? +(millimeters / 1000).toFixed(1) : null
}

function mapWorkoutSplit(split: RawWorkoutSplit): NonNullable<Workout['splits']>[number] | null {
  if (!split.startTime || !split.endTime) return null
  const summary = split.metricsSummary ?? {}
  const elapsedMinutes = (new Date(split.endTime).getTime() - new Date(split.startTime).getTime()) / 60_000
  return {
    startTime: split.startTime,
    endTime: split.endTime,
    durationMin: durationMinutes(split.activeDuration) ?? Math.max(0, elapsedMinutes),
    splitType: split.splitType ?? null,
    calories: num(summary.caloriesKcal),
    distanceKm: metricDistanceKm(summary),
    steps: num(summary.steps),
    avgHeartRate: num(summary.averageHeartRateBeatsPerMinute),
    averageSpeedKph: metricSpeedKph(summary),
    averagePaceSecPerKm: metricPaceSecPerKm(summary),
    elevationGainM: metricElevationM(summary)
  }
}

function mapWorkout(point: RawDataPoint): Workout | null {
  const exercise = point.exercise as RawExercise | undefined
  if (!exercise?.interval?.startTime) return null
  const summary = exercise.metricsSummary ?? {}
  const dataSource = point.dataSource as
    | { platform?: string; device?: { displayName?: string; model?: string } }
    | undefined
  const intervalSec = exercise.interval.endTime
    ? (new Date(exercise.interval.endTime).getTime() - new Date(exercise.interval.startTime).getTime()) / 1000
    : 0
  const durationSec = durationSeconds(exercise.activeDuration) || Math.max(0, intervalSec)
  const zones = summary.heartRateZoneDurations
  const mobility = summary.mobilityMetrics
  const rawSplits = exercise.splitSummaries?.length ? exercise.splitSummaries : exercise.splits
  return {
    id: String(point.dataPointName ?? point.name ?? exercise.interval.startTime),
    name: exercise.displayName || String(exercise.exerciseType ?? 'Activity').replaceAll('_', ' '),
    startTime: exercise.interval.startTime,
    startMinute: minuteFromCivil(exercise.interval.civilStartTime),
    startUtcOffset: exercise.interval.startUtcOffset ?? null,
    durationMin: Math.round(durationSec / 60),
    elapsedDurationMin: intervalSec > 0 ? +(intervalSec / 60).toFixed(1) : null,
    exerciseType: exercise.exerciseType ?? null,
    calories: num(summary.caloriesKcal),
    distanceKm: metricDistanceKm(summary),
    avgHeartRate: num(summary.averageHeartRateBeatsPerMinute),
    steps: num(summary.steps),
    activeZoneMinutes: num(summary.activeZoneMinutes),
    averageSpeedKph: metricSpeedKph(summary),
    averagePaceSecPerKm: metricPaceSecPerKm(summary),
    elevationGainM: metricElevationM(summary),
    totalSwimLengths: num(summary.totalSwimLengths),
    heartRateZones: zones
      ? {
          lightMin: durationMinutes(zones.lightTime),
          moderateMin: durationMinutes(zones.moderateTime),
          vigorousMin: durationMinutes(zones.vigorousTime),
          peakMin: durationMinutes(zones.peakTime)
        }
      : null,
    mobility: mobility
      ? {
          groundContactMs:
            durationSeconds(mobility.avgGroundContactTimeDuration) > 0
              ? durationSeconds(mobility.avgGroundContactTimeDuration) * 1000
              : null,
          cadenceStepsPerMin: num(mobility.avgCadenceStepsPerMinute),
          strideLengthM:
            num(mobility.avgStrideLengthMillimeters) != null
              ? +(Number(mobility.avgStrideLengthMillimeters) / 1000).toFixed(3)
              : null,
          verticalOscillationCm:
            num(mobility.avgVerticalOscillationMillimeters) != null
              ? +(Number(mobility.avgVerticalOscillationMillimeters) / 10).toFixed(2)
              : null,
          verticalRatio: num(mobility.avgVerticalRatio)
        }
      : null,
    splits: (rawSplits ?? []).flatMap((split) => {
      const mapped = mapWorkoutSplit(split)
      return mapped ? [mapped] : []
    }),
    events: (exercise.exerciseEvents ?? []).flatMap((event) => {
      if (!event.eventTime || !event.exerciseEventType) return []
      const eventLocal = event.eventUtcOffset
        ? new Date(new Date(event.eventTime).getTime() + durationSeconds(event.eventUtcOffset) * 1000)
        : null
      return [
        {
          time: event.eventTime,
          type: event.exerciseEventType,
          minute: eventLocal ? eventLocal.getUTCHours() * 60 + eventLocal.getUTCMinutes() : null
        }
      ]
    }),
    hasGps: exercise.exerciseMetadata?.hasGps ?? null,
    poolLengthM:
      num(exercise.exerciseMetadata?.poolLengthMillimeters) != null
        ? +(Number(exercise.exerciseMetadata?.poolLengthMillimeters) / 1000).toFixed(2)
        : null,
    notes: exercise.notes?.trim() || null,
    recordingSource: dataSource?.platform ?? null,
    deviceName: dataSource?.device?.displayName ?? dataSource?.device?.model ?? null
  }
}

const WORKOUTS_GROUP = 'workouts-v2'

function ensureWorkoutsRange(
  token: string,
  start: string,
  end: string,
  force: boolean,
  generation: number,
  options: SyncOptions,
  signal?: AbortSignal
): Promise<void> {
  return syncDays(WORKOUTS_GROUP, start, end, force, generation, options, async (span, priority, spanSignal) => {
    const requestedAt = nextRequestTime()
    const points = await listData(
      token,
      'exercise',
      'session',
      span.start,
      shiftIsoDate(span.end, 1),
      'all-sources',
      priority,
      spanSignal
    )
    assertCurrentAccount(generation)
    const byDate = new Map<string, Workout[]>()
    for (const point of points) {
      const workout = mapWorkout(point)
      if (!workout) continue
      const exercise = point.exercise as RawExercise | undefined
      const date = dateFromCivil(exercise?.interval?.civilStartTime) ?? workout.startTime.slice(0, 10)
      const list = byDate.get(date) ?? []
      list.push(workout)
      byDate.set(date, list)
    }
    const dates = span.dates.filter((date) => !hasNewerFetch(WORKOUTS_GROUP, date, requestedAt))
    let changed = false
    for (const date of dates) {
      const list = (byDate.get(date) ?? []).sort((a, b) => a.startTime.localeCompare(b.startTime))
      if (setWorkouts(date, list)) changed = true
    }
    markFetched(WORKOUTS_GROUP, dates, requestedAt)
    return changed
  }, signal)
}

const workoutTrackCache = new Map<string, WorkoutTrackResult>()
const workoutHeartRateCache = new Map<string, { points: HeartRatePoint[]; fetchedAt: number }>()

export async function getWorkoutTrack(workoutId: string, signal?: AbortSignal): Promise<WorkoutTrackResult> {
  const generation = healthAccountGeneration
  const cached = workoutTrackCache.get(workoutId)
  if (cached) return cached
  const token = await requireGoogleAccessToken()
  assertCurrentAccount(generation)
  try {
    const track = parseExerciseTcx(await exportExerciseTcx(token, workoutId, signal))
    assertCurrentAccount(generation)
    workoutTrackCache.set(workoutId, track)
    return track
  } catch (error) {
    if (error instanceof HealthApiError && [400, 403, 404].includes(error.status)) return { points: [] }
    throw error
  }
}

export async function getWorkoutHeartRate(
  date: string,
  workoutId: string,
  signal?: AbortSignal
): Promise<HeartRatePoint[]> {
  const generation = healthAccountGeneration
  const [d] = normalizeRange(date, date)
  const token = await requireGoogleAccessToken()
  assertCurrentAccount(generation)

  let workout = peekDay(d)?.workouts?.find((candidate) => candidate.id === workoutId)
  if (!workout) {
    await ensureWorkoutsRange(token, d, d, false, generation, { mode: 'await' }, signal)
    assertCurrentAccount(generation)
    workout = peekDay(d)?.workouts?.find((candidate) => candidate.id === workoutId)
  }
  if (!workout) throw new Error('The selected workout is no longer available.')
  return workoutHeartRateSeries(token, workout, generation, 0, signal)
}

/** The civil date a workout was recorded on, on its own clock. */
function workoutCivilDate(workout: Workout): string {
  const start = Date.parse(workout.startTime)
  const offset = utcOffsetSeconds(workout.startUtcOffset)
  const shifted = offset == null
    ? start - new Date(start).getTimezoneOffset() * 60_000
    : start + offset * 1_000
  return new Date(shifted).toISOString().slice(0, 10)
}

/** Workout heart rate for a workout already in hand, e.g. from getWorkoutsRange. */
export async function getWorkoutHeartRateFor(
  workout: Workout,
  signal?: AbortSignal,
  priority: Priority = 0
): Promise<HeartRatePoint[]> {
  const generation = healthAccountGeneration
  const token = await requireGoogleAccessToken()
  assertCurrentAccount(generation)
  if (!Number.isFinite(Date.parse(workout.startTime))) return []
  return workoutHeartRateSeries(token, workout, generation, priority, signal)
}

/**
 * Heart rate across one workout at WORKOUT_HEART_RATE_WINDOW_SECONDS. The
 * day's one-minute series is never reused: it is too coarse to show intervals.
 */
async function workoutHeartRateSeries(
  token: string,
  workout: Workout,
  generation: number,
  priority: Priority,
  signal?: AbortSignal
): Promise<HeartRatePoint[]> {
  const start = new Date(workout.startTime)
  const durationMinutes = workout.elapsedDurationMin ?? workout.durationMin
  const end = new Date(Math.min(
    start.getTime() + durationMinutes * 60_000,
    Date.now()
  ))
  if (
    !Number.isFinite(start.getTime()) ||
    !Number.isFinite(durationMinutes) ||
    durationMinutes <= 0 ||
    end.getTime() <= start.getTime()
  ) {
    return []
  }

  const startMinute = workout.startMinute ?? start.getHours() * 60 + start.getMinutes()
  const endMinute = startMinute + durationMinutes
  const inWorkoutWindow = (point: HeartRatePoint): boolean =>
    point.minute >= startMinute && point.minute <= endMinute

  // Keyed and aged by the workout's own date, so every caller shares one entry.
  const date = workoutCivilDate(workout)
  const cacheKey = workout.id
  const cached = workoutHeartRateCache.get(cacheKey)
  if (cached && isHealthCacheTimestampFresh(date, cached.fetchedAt)) return cached.points

  let rollups: RollupPoint[]
  try {
    rollups = await physicalRollUp(
      token,
      'heart-rate',
      start.toISOString(),
      end.toISOString(),
      WORKOUT_HEART_RATE_WINDOW_SECONDS,
      'google-wearables',
      priority,
      signal
    )
  } catch (error) {
    rethrowIfAborted(error)
    // Offline or rate-limited: the day's cached one-minute series is coarser
    // but still shows the workout. It is on the Mac's clock, so it only
    // lines up when the workout was recorded on that clock.
    const dayHeartRate = peekDay(date)?.heartRate
    const offset = utcOffsetSeconds(workout.startUtcOffset)
    if (dayHeartRate?.length && endMinute <= 1440 && offset === -start.getTimezoneOffset() * 60) {
      console.warn(`[health] workout heart rate failed; using the cached day series:`, error)
      return dayHeartRate.filter(inWorkoutWindow)
    }
    throw error
  }
  assertCurrentAccount(generation)
  const points = heartRatePointsFromRollups(rollups, {
    physicalTime: start.toISOString(),
    minute: startMinute
  }).filter(inWorkoutWindow)
  workoutHeartRateCache.set(cacheKey, { points, fetchedAt: Date.now() })
  return points
}

// ---------------------------------------------------------------------------
// Intraday (selected day only — always priority 0)

const ACTIVITY_INTRADAY_DATA_TYPES: Record<ActivityIntradayMetric, string> = {
  distanceKm: 'distance',
  caloriesOut: 'total-calories',
  floors: 'floors',
  activeMinutes: 'active-minutes',
  activeZoneMinutes: 'active-zone-minutes',
  sedentaryMinutes: 'sedentary-period'
}

function physicalDayRange(date: string): { startTime: string; endTime: string; dayEndTime: string } {
  const [year, month, day] = date.split('-').map(Number)
  const start = new Date(year, month - 1, day)
  const nextMidnight = new Date(year, month - 1, day + 1)
  // Physical rollups reject a range that extends into the future. Civil daily
  // rollups allow a full current day, which is why the headline value could
  // succeed while its intraday request failed.
  const end = new Date(Math.min(nextMidnight.getTime(), Date.now()))
  return {
    startTime: start.toISOString(),
    endTime: end.toISOString(),
    dayEndTime: nextMidnight.toISOString()
  }
}

type IntradayRollupDataType = 'steps' | 'heart-rate'

interface PhysicalTimeAnchor {
  physicalTime: string
  utcOffsetSeconds: number
}

interface IntradayRollupSource {
  rollups: RollupPoint[]
  rawPoints: RawDataPoint[] | null
}

function utcOffsetSeconds(value: unknown): number | null {
  if (typeof value !== 'string' || !value.endsWith('s')) return null
  const seconds = Number(value.slice(0, -1))
  return Number.isFinite(seconds) ? seconds : null
}

function physicalTimeAnchor(
  point: RawDataPoint,
  dataType: IntradayRollupDataType
): PhysicalTimeAnchor | null {
  if (dataType === 'steps') {
    const interval = (point.steps as {
      interval?: { startTime?: string; startUtcOffset?: string }
    } | undefined)?.interval
    const offset = utcOffsetSeconds(interval?.startUtcOffset)
    return interval?.startTime && offset != null
      ? { physicalTime: interval.startTime, utcOffsetSeconds: offset }
      : null
  }

  const sampleTime = (point.heartRate as {
    sampleTime?: { physicalTime?: string; utcOffset?: string }
  } | undefined)?.sampleTime
  const offset = utcOffsetSeconds(sampleTime?.utcOffset)
  return sampleTime?.physicalTime && offset != null
    ? { physicalTime: sampleTime.physicalTime, utcOffsetSeconds: offset }
    : null
}

function anchorMatchesMachineTime(anchor: PhysicalTimeAnchor): boolean {
  const physicalTime = new Date(anchor.physicalTime)
  return Number.isFinite(physicalTime.getTime()) &&
    anchor.utcOffsetSeconds === -physicalTime.getTimezoneOffset() * 60
}

async function intradayRollupSource(
  token: string,
  dataType: IntradayRollupDataType,
  date: string,
  windowSeconds: number,
  generation: number,
  signal?: AbortSignal,
  priority: Priority = 0
): Promise<IntradayRollupSource> {
  const { startTime, endTime } = physicalDayRange(date)
  const kind = dataType === 'steps' ? 'interval' : 'sample'
  const [anchorPoint, rollups] = await Promise.all([
    getFirstDataPoint(
      token,
      dataType,
      kind,
      date,
      shiftIsoDate(date, 1),
      'google-wearables',
      priority,
      signal
    ).catch((error) => {
      rethrowIfAborted(error)
      console.warn(`[health] ${dataType} timezone probe failed for ${date}; using rollup timestamps:`, error)
      return null
    }),
    physicalRollUp(
      token,
      dataType,
      startTime,
      endTime,
      windowSeconds,
      'google-wearables',
      priority,
      signal
    )
  ])
  assertCurrentAccount(generation)

  // The probe is only a timezone-correctness enhancement. Missing, failed, or
  // malformed probe data must not replace a valid rollup with the full raw
  // sample stream. Only a real, differing tracker offset justifies that cost.
  const anchor = anchorPoint ? physicalTimeAnchor(anchorPoint, dataType) : null
  if (!anchor || anchorMatchesMachineTime(anchor)) {
    return { rollups, rawPoints: null }
  }

  // Physical rollups do not return civil timestamps. When the tracker and Mac
  // offsets differ (for example after travel), retain the original civil query
  // so the selected day and hour labels remain exact.
  const rawPoints = await listData(
    token,
    dataType,
    kind,
    date,
    shiftIsoDate(date, 1),
    'google-wearables',
    priority,
    signal
  )
  assertCurrentAccount(generation)
  return { rollups: [], rawPoints }
}

function hourlyStepsFromRawPoints(points: RawDataPoint[]): ReturnType<typeof hourlyStepsFromRollups> {
  const hourly = new Array(24).fill(0) as number[]
  let saw = false
  for (const point of points) {
    const record = point.steps as
      | { interval?: { civilStartTime?: CivilDateTime; startTime?: string }; count?: string }
      | undefined
    const minute = minuteFromCivil(record?.interval?.civilStartTime)
    const physicalTime = record?.interval?.startTime
      ? new Date(record.interval.startTime)
      : null
    const fallback = physicalTime && Number.isFinite(physicalTime.getTime())
      ? physicalTime.getHours() * 60 + physicalTime.getMinutes()
      : null
    const value = minute ?? fallback
    if (value == null) continue
    saw = true
    hourly[Math.min(23, Math.floor(value / 60))] += num(record?.count) ?? 0
  }
  return saw
    ? hourly.map((steps, hour) => ({ hour, steps: Math.round(steps) }))
    : []
}

function heartRateFromRawPoints(points: RawDataPoint[]): HeartRatePoint[] {
  return points
    .flatMap((point) => {
      const record = point.heartRate as
        | { sampleTime?: { civilTime?: CivilDateTime; physicalTime?: string }; beatsPerMinute?: string }
        | undefined
      const civilTime = record?.sampleTime?.civilTime?.time
      const physicalTime = record?.sampleTime?.physicalTime
        ? new Date(record.sampleTime.physicalTime)
        : null
      const minute =
        typeof civilTime?.hours === 'number'
          ? civilTime.hours * 60 +
            (civilTime.minutes ?? 0) +
            (typeof civilTime.seconds === 'number'
              ? civilTime.seconds / 60
              : ((physicalTime?.getSeconds() ?? 0) + (physicalTime?.getMilliseconds() ?? 0) / 1000) / 60)
          : physicalTime && Number.isFinite(physicalTime.getTime())
            ? physicalTime.getHours() * 60 +
              physicalTime.getMinutes() +
              physicalTime.getSeconds() / 60 +
              physicalTime.getMilliseconds() / 60_000
            : null
      const bpm = num(record?.beatsPerMinute)
      return minute != null && bpm ? [{ minute, bpm }] : []
    })
    .sort((a, b) => a.minute - b.minute)
}

async function ensureIntradaySteps(
  token: string,
  date: string,
  force: boolean,
  generation: number,
  signal?: AbortSignal,
  priority: Priority = 0
): Promise<void> {
  const group = INTRADAY_STEPS_GROUP
  if (!force && isFresh(group, date)) return
  const source = await intradayRollupSource(
    token,
    'steps',
    date,
    STEPS_ROLLUP_WINDOW_SECONDS,
    generation,
    signal,
    priority
  )
  assertCurrentAccount(generation)
  setIntradaySteps(
    date,
    source.rawPoints
      ? hourlyStepsFromRawPoints(source.rawPoints)
      : hourlyStepsFromRollups(source.rollups)
  )
  markFetched(group, [date])
}

async function ensureIntradayHeart(
  token: string,
  date: string,
  force: boolean,
  generation: number,
  signal?: AbortSignal,
  priority: Priority = 0
): Promise<void> {
  const group = INTRADAY_HEART_GROUP
  if (!force && isFresh(group, date)) return
  const source = await intradayRollupSource(
    token,
    'heart-rate',
    date,
    HEART_RATE_ROLLUP_WINDOW_SECONDS,
    generation,
    signal,
    priority
  )
  assertCurrentAccount(generation)
  const series = source.rawPoints
    ? heartRateFromRawPoints(source.rawPoints)
    : heartRatePointsFromRollups(source.rollups)
  setIntradayHeart(date, series)
  markFetched(group, [date])
}

/** Google caps a heart-rate rollup at 14 days; 13 leaves room for a 25-hour day. */
const INTRADAY_BATCH_DAYS = 13
const INTRADAY_BATCH_CONCURRENCY = 4

function localMidnight(date: string): Date {
  const [year, month, day] = date.split('-').map(Number)
  return new Date(year, month - 1, day)
}

/**
 * Consecutive days that one physical rollup can cover. Windows are counted from
 * the start of the range, so a batch ends at a clock change: every day keeps
 * the windows it would get if it were read alone.
 */
export function intradayBatches(dates: string[]): string[][] {
  const batches: string[][] = []
  for (const { dates: span } of contiguousDateSpans(dates)) {
    let batch: string[] = []
    for (const date of span) {
      const offsetChanged = batch.length > 0 &&
        localMidnight(date).getTimezoneOffset() !== localMidnight(batch[0]).getTimezoneOffset()
      if (batch.length === INTRADAY_BATCH_DAYS || offsetChanged) {
        batches.push(batch)
        batch = []
      }
      batch.push(date)
    }
    batches.push(batch)
  }
  return batches
}

/**
 * Whether a day's sleep was recorded on the Mac's clock: false once any session
 * wasn't, null when there is no sleep (or no civil time) to tell by.
 */
function sleepOnMachineClock(date: string): boolean | null {
  const sessions = peekDay(date)?.sleepDay?.sessions ?? []
  const matches = sessions.flatMap((night) =>
    [[night.startTime, night.startCivilMinute], [night.endTime, night.endCivilMinute]].map(([time, civilMinute]) => {
      const physical = new Date(time as string)
      if (typeof civilMinute !== 'number' || !Number.isFinite(physical.getTime())) return null
      const difference = Math.abs(physical.getHours() * 60 + physical.getMinutes() - civilMinute)
      // Offsets differ by at least 15 minutes; less than that is rounding.
      return Math.min(difference, 24 * 60 - difference) < 5
    })
  )
  if (matches.includes(false)) return false
  return matches.length > 0 && !matches.includes(null) ? true : null
}

/** The nights either side of a day, as evidence for the day between them. */
function nightsOnMachineClock(date: string): boolean | null {
  const nights = [sleepOnMachineClock(date), sleepOnMachineClock(shiftIsoDate(date, 1))]
  if (nights.includes(false)) return false
  return nights.includes(null) ? null : true
}

function rollupsByLocalDate(points: RollupPoint[]): Map<string, RollupPoint[]> {
  const days = new Map<string, RollupPoint[]>()
  for (const point of points) {
    const start = point.startTime ? new Date(point.startTime) : null
    if (!start || !Number.isFinite(start.getTime())) continue
    const date = isoDate(start)
    const day = days.get(date)
    if (day) day.push(point)
    else days.set(date, [point])
  }
  return days
}

async function fetchIntradayBatch(
  token: string,
  dates: string[],
  scope: IntradayScope,
  generation: number,
  signal: AbortSignal | undefined,
  priority: Priority
): Promise<string[]> {
  const requestedAt = Date.now()
  const startTime = physicalDayRange(dates[0]).startTime
  const endTime = physicalDayRange(dates[dates.length - 1]).endTime
  const read = async (
    wanted: boolean,
    group: string,
    dataType: IntradayRollupDataType,
    windowSeconds: number
  ): Promise<Map<string, RollupPoint[]> | null> =>
    wanted && dates.some((date) => !isFresh(group, date))
      ? rollupsByLocalDate(await physicalRollUp(
          token, dataType, startTime, endTime, windowSeconds, 'google-wearables', priority, signal
        ))
      : null
  const [steps, heart] = await Promise.all([
    read(scope !== 'heart', INTRADAY_STEPS_GROUP, 'steps', STEPS_ROLLUP_WINDOW_SECONDS),
    read(scope !== 'steps', INTRADAY_HEART_GROUP, 'heart-rate', HEART_RATE_ROLLUP_WINDOW_SECONDS)
  ])
  assertCurrentAccount(generation)

  // Rollups carry no civil time, so each day needs evidence that the tracker
  // was on the Mac's clock. The nights either side of a day give it for free.
  // A day with nothing recorded on it or next to it has no hours to mislabel.
  const recorded = (date: string): boolean => Boolean(steps?.has(date) || heart?.has(date))
  const onMachineClock = async (date: string, index: number): Promise<boolean> => {
    if (index > 0 && index < dates.length - 1 && !dates.slice(index - 1, index + 2).some(recorded)) return true
    if (nightsOnMachineClock(date)) return true
    // A day can have steps but no heart rate, so steps get their own check then.
    const dataTypes: IntradayRollupDataType[] = [...(heart ? ['heart-rate' as const] : []), ...(steps ? ['steps' as const] : [])]
    for (const dataType of dataTypes) {
      const point = await getFirstDataPoint(
        token,
        dataType,
        dataType === 'steps' ? 'interval' : 'sample',
        date,
        shiftIsoDate(date, 1),
        'google-wearables',
        priority,
        signal
      )
      const anchor = point ? physicalTimeAnchor(point, dataType) : null
      if (anchor) return anchorMatchesMachineTime(anchor)
    }
    return true
  }
  const matches = await Promise.all(dates.map((date, index) =>
    onMachineClock(date, index).catch((error) => {
      rethrowIfAborted(error)
      return false
    })
  ))
  assertCurrentAccount(generation)

  const stored = dates.filter((_date, index) => matches[index])
  for (const date of stored) {
    if (steps && !hasNewerFetch(INTRADAY_STEPS_GROUP, date, requestedAt)) {
      setIntradaySteps(date, hourlyStepsFromRollups(steps.get(date) ?? []))
      markFetched(INTRADAY_STEPS_GROUP, [date], requestedAt)
    }
    if (heart && !hasNewerFetch(INTRADAY_HEART_GROUP, date, requestedAt)) {
      setIntradayHeart(date, heartRatePointsFromRollups(heart.get(date) ?? []))
      markFetched(INTRADAY_HEART_GROUP, [date], requestedAt)
    }
  }
  return stored
}

/**
 * Fills the archive with many past days of intraday data in few requests, ahead
 * of reading them one by one with getIntraday. Days it can't settle (a failed
 * batch, or a tracker on another clock) are left for getIntraday to read.
 */
export async function prefetchIntraday(
  start: string,
  end: string,
  scope: IntradayScope,
  signal?: AbortSignal,
  priority: Priority = 2,
  onStored?: (dates: string[]) => void
): Promise<void> {
  const generation = healthAccountGeneration
  const today = todayIso()
  const stale = listDates(...normalizeRange(start, end)).filter((date) =>
    date < today && (
      (scope !== 'heart' && !isFresh(INTRADAY_STEPS_GROUP, date)) ||
      (scope !== 'steps' && !isFresh(INTRADAY_HEART_GROUP, date))
    )
  )
  if (stale.length < 2) return
  // Only used as clock evidence, so failing to read it just means more probes.
  await getSleepRange(stale[0], shiftIsoDate(stale[stale.length - 1], 1), false, signal, { mode: 'await', priority })
  // Days slept on another clock need their own civil reads, so batching them
  // would only add requests.
  const batches = intradayBatches(stale.filter((date) => nightsOnMachineClock(date) !== false))
    .filter((batch) => batch.length > 1)
  if (!batches.length) return
  const token = await requireGoogleAccessToken()
  assertCurrentAccount(generation)
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < batches.length) {
      signal?.throwIfAborted()
      const batch = batches[next++]
      try {
        onStored?.(await fetchIntradayBatch(token, batch, scope, generation, signal, priority))
      } catch (error) {
        signal?.throwIfAborted()
        assertCurrentAccount(generation)
        console.warn(`[health] intraday batch failed for ${batch[0]}..${batch.at(-1)}; reading its days singly:`, error)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(INTRADAY_BATCH_CONCURRENCY, batches.length) }, worker))
}

// ---------------------------------------------------------------------------
// Public queries

/** Guard request-local cached snapshots against a disconnect or account switch. */
export function healthAccountSnapshotGuard(): () => void {
  const generation = healthAccountGeneration
  return () => assertCurrentAccount(generation)
}

/** Sleep detail already held locally; never obtains a token or schedules a fetch. */
export function getArchivedSleepHistory(start: string, end: string): SleepRangeResult {
  const dates = listDates(...normalizeRange(start, end))
  return {
    source: 'live',
    provisionalDates: dates.filter((date) => {
      const at = fetchedAt(SLEEP_DETAIL_GROUP, date)
      return at == null || !isHealthCacheTimestampFresh(date, at)
    }),
    days: dates
      .map((date) => cachedSleepDay(peekDay(date)))
      .filter((day): day is SleepDay => day != null)
  }
}

/** Populated cached values that need revalidation before being treated as current. */
export function getHealthHistoryFreshness(metrics: MetricKey[], start: string, end: string): Record<string, MetricKey[]> {
  const stale: Record<string, MetricKey[]> = {}
  for (const date of listDates(...normalizeRange(start, end))) {
    const values = peekDay(date)?.values
    const missingFreshness = metrics.filter((metric) => {
      if (values?.[metric] == null) return false
      const group = SLEEP_METRICS.includes(metric) ? SLEEP_SUMMARY_GROUP : GROUP_BY_METRIC.get(metric)?.id
      // Partial-fetch cooldown is not evidence that the stored value is complete.
      const at = group ? fetchedAt(group, date) : null
      return at == null || !isHealthCacheTimestampFresh(date, at)
    })
    if (missingFreshness.length) stale[date] = missingFreshness
  }
  return stale
}

/** A request-local snapshot; never fetches missing days or schedules a backfill. */
export function getArchivedHealthHistory(
  metrics: MetricKey[], start: string, end: string
): { series: SeriesResult; workouts: WorkoutsResult; staleMetrics: Record<string, MetricKey[]> } {
  const [s, e] = normalizeRange(start, end)
  const days: DailySeries = {}
  const workouts: Workout[] = []
  for (const date of listDates(s, e)) {
    const record = peekDay(date)
    days[date] = Object.fromEntries(metrics.map((metric) => [metric, record?.values[metric] ?? null]))
    workouts.push(...(record?.workouts ?? []))
  }
  return {
    series: { source: 'live', start: s, end: e, days },
    workouts: { source: 'live', workouts },
    staleMetrics: getHealthHistoryFreshness(metrics, s, e)
  }
}

export async function getSeries(
  metrics: MetricKey[],
  start: string,
  end: string,
  force = false,
  signal?: AbortSignal,
  options: SyncOptions = {}
): Promise<SeriesResult> {
  const generation = healthAccountGeneration
  const [s, e] = normalizeRange(start, end)
  const token = await requireGoogleAccessToken()
  assertCurrentAccount(generation)

  const groups = [...new Set(metrics.map((m) => GROUP_BY_METRIC.get(m)).filter((g): g is FetchGroup => g != null))]
  const failedMetrics = new Set<MetricKey>()
  const jobs: Array<Promise<unknown>> = groups.map((group) =>
    ensureGroupOnce(token, group, s, e, force, generation, options, signal).catch((err) => {
      rethrowIfAborted(err)
      console.error(`[health] ${group.id} failed for ${s}..${e}:`, err)
      for (const metric of metrics) if (GROUP_BY_METRIC.get(metric) === group) failedMetrics.add(metric)
      return 'failed'
    })
  )
  if (metrics.some((m) => SLEEP_METRICS.includes(m))) {
    jobs.push(
      ensureSleepSummaryOnce(token, s, e, force, generation, options, signal).catch((err) => {
        rethrowIfAborted(err)
        console.error(`[health] sleep failed for ${s}..${e}:`, err)
        for (const metric of metrics) if (SLEEP_METRICS.includes(metric)) failedMetrics.add(metric)
        return 'failed'
      })
    )
  }
  const results = await Promise.all(jobs)
  assertCurrentAccount(generation)
  if (jobs.length > 0 && results.every((r) => r === 'failed')) {
    // Serve whatever the archive has; only give up when it's empty too.
    const anyCached = listDates(s, e).some((d) => peekDay(d) != null)
    if (!anyCached) throw new Error('Every Google Health read failed — token likely expired or scopes missing.')
  }

  const days: DailySeries = {}
  for (const date of listDates(s, e)) {
    const record = peekDay(date)
    const out: DayValues = {}
    for (const metric of metrics) out[metric] = record?.values[metric] ?? null
    days[date] = out
  }
  return {
    source: 'live',
    start: s,
    end: e,
    days,
    ...(failedMetrics.size ? { failedMetrics: metrics.filter((metric) => failedMetrics.has(metric)) } : {})
  }
}

export async function getSleepRange(
  start: string,
  end: string,
  force = false,
  signal?: AbortSignal,
  options: SyncOptions = {}
): Promise<SleepRangeResult> {
  const generation = healthAccountGeneration
  const [s, e] = normalizeRange(start, end)
  const token = await requireGoogleAccessToken()
  assertCurrentAccount(generation)
  let failed = false
  try {
    await ensureSleepOnce(token, s, e, force, generation, options, signal)
  } catch (err) {
    rethrowIfAborted(err)
    console.error(`[health] sleep range failed for ${s}..${e}:`, err)
    failed = true
  }
  assertCurrentAccount(generation)
  const history = getArchivedSleepHistory(s, e)
  return failed ? { ...history, failed } : history
}

export async function getWorkoutsRange(
  start: string,
  end: string,
  force = false,
  signal?: AbortSignal,
  options: SyncOptions = {}
): Promise<WorkoutsResult> {
  const generation = healthAccountGeneration
  const [s, e] = normalizeRange(start, end)
  const token = await requireGoogleAccessToken()
  assertCurrentAccount(generation)
  let failed = false
  try {
    await ensureWorkoutsRange(token, s, e, force, generation, options, signal)
  } catch (err) {
    rethrowIfAborted(err)
    console.error(`[health] workouts failed for ${s}..${e}:`, err)
    failed = true
  }
  assertCurrentAccount(generation)
  const workouts = listDates(s, e).flatMap((d) => peekDay(d)?.workouts ?? [])
  return failed ? { source: 'live', workouts, failed } : { source: 'live', workouts }
}

export async function getIntraday(
  date: string,
  force = false,
  signal?: AbortSignal,
  scope: IntradayScope = 'both',
  priority: Priority = 0
): Promise<IntradaySnapshot> {
  const generation = healthAccountGeneration
  const [d] = normalizeRange(date, date)
  const token = await requireGoogleAccessToken()
  assertCurrentAccount(generation)
  const jobs: Array<Promise<void>> = []
  const failed: Array<'steps' | 'heart'> = []
  if (scope === 'steps' || scope === 'both') {
    jobs.push(ensureIntradaySteps(token, d, force, generation, signal, priority).catch((err) => {
      rethrowIfAborted(err)
      console.error(`[health] intraday steps failed for ${d}:`, err)
      failed.push('steps')
    }))
  }
  if (scope === 'heart' || scope === 'both') {
    jobs.push(ensureIntradayHeart(token, d, force, generation, signal, priority).catch((err) => {
      rethrowIfAborted(err)
      console.error(`[health] intraday heart failed for ${d}:`, err)
      failed.push('heart')
    }))
  }
  await Promise.all(jobs)
  assertCurrentAccount(generation)
  const record = peekDay(d)
  const heartRate = scope === 'steps' ? [] : (record?.heartRate ?? [])
  return {
    date: d,
    source: 'live',
    stepsHourly: scope === 'heart' ? [] : (record?.stepsHourly ?? []),
    heartRate,
    currentHeartRate: d === todayIso() ? (heartRate.at(-1)?.bpm ?? null) : null,
    ...(failed.length ? { failed } : {})
  }
}

export async function getActivityIntraday(
  date: string,
  metric: ActivityIntradayMetric,
  force = false,
  signal?: AbortSignal
): Promise<ActivityIntradayResult> {
  const generation = healthAccountGeneration
  const [d] = normalizeRange(date, date)
  const token = await requireGoogleAccessToken()
  assertCurrentAccount(generation)

  // v2 normalizes omitted elapsed windows to zero, so older sparse cached
  // series are refetched once instead of retaining compressed chart spacing.
  const group = `intraday-activity-v2-${metric}`
  const cached = peekDay(d)?.activityIntraday?.[metric]
  if (!force && cached && isFresh(group, d)) return cached

  const { startTime, endTime, dayEndTime } = physicalDayRange(d)
  const [rollups, activeEnergyRollups] = await Promise.all([
    physicalRollUp(
      token,
      ACTIVITY_INTRADAY_DATA_TYPES[metric],
      startTime,
      endTime,
      ACTIVITY_INTRADAY_WINDOW_MINUTES * 60,
      'all-sources',
      0,
      signal
    ),
    metric === 'caloriesOut'
      ? physicalRollUp(
          token,
          'active-energy-burned',
          startTime,
          endTime,
          ACTIVITY_INTRADAY_WINDOW_MINUTES * 60,
          'all-sources',
          0,
          signal
        ).catch((error) => {
          rethrowIfAborted(error)
          console.error(`[health] active energy breakdown failed for ${d}:`, error)
          return []
        })
      : Promise.resolve([])
  ])
  assertCurrentAccount(generation)
  const result: ActivityIntradayResult = {
    date: d,
    source: 'live',
    metric,
    windowMinutes: ACTIVITY_INTRADAY_WINDOW_MINUTES,
    points: activityRollupPoints(
      metric,
      rollups,
      startTime,
      endTime,
      dayEndTime,
      ACTIVITY_INTRADAY_WINDOW_MINUTES
    ),
    breakdown:
      metric === 'caloriesOut'
        ? calorieEnergyBreakdown(rollups, activeEnergyRollups)
        : activityRollupBreakdown(metric, rollups)
  }
  setActivityIntraday(d, result)
  markFetched(group, [d])
  return result
}

export async function getHeartDetail(
  date: string,
  metric: HeartDetailMetric,
  force = false,
  signal?: AbortSignal,
  scope: HeartDetailScope = 'full'
): Promise<HeartDetailResult> {
  const generation = healthAccountGeneration
  const [d] = normalizeRange(date, date)
  const token = await requireGoogleAccessToken()
  assertCurrentAccount(generation)

  const group = `heart-detail-v1-${metric}`
  const cached = peekDay(d)?.heartDetails?.[metric]
  if (!force && cached && isFresh(group, d)) {
    return scope === 'full'
      ? cached
      : { ...cached, zones: cached.zones.map((zone) => ({ ...zone, durationMin: null, calories: null })) }
  }

  const dailyZones = await heartThresholdRawRange(token, d, shiftIsoDate(d, 1), 0, signal)
  if (scope === 'thresholds') return parseHeartZones(d, dailyZones, [], [])

  let result: HeartDetailResult

  switch (metric) {
    case 'restingHeartRate': {
      const [timeRollups, calorieRollups] = await Promise.all([
        dailyRollUp(token, 'time-in-heart-rate-zone', d, shiftIsoDate(d, 1), 0, signal).catch((error) => {
          rethrowIfAborted(error)
          console.error(`[health] time in heart-rate zones failed for ${d}:`, error)
          return []
        }),
        dailyRollUp(token, 'calories-in-heart-rate-zone', d, shiftIsoDate(d, 1), 0, signal).catch((error) => {
          rethrowIfAborted(error)
          console.error(`[health] calories in heart-rate zones failed for ${d}:`, error)
          return []
        })
      ])
      result = parseHeartZones(d, dailyZones, timeRollups, calorieRollups)
      break
    }
  }

  assertCurrentAccount(generation)
  setHeartDetail(d, result)
  markFetched(group, [d])
  return result
}

export async function getNutritionLogs(date: string, signal?: AbortSignal): Promise<NutritionLogsResult> {
  const generation = healthAccountGeneration
  const [d] = normalizeRange(date, date)
  signal?.throwIfAborted()
  const cached = nutritionRawCache.get(d)
  if (rawDayFresh(cached, d)) {
    return { date: d, source: 'live', entries: parseNutritionLogs(cached!.points) }
  }
  const token = await requireGoogleAccessToken()
  assertCurrentAccount(generation)
  const points = await nutritionRawRange(token, d, shiftIsoDate(d, 1), 0, signal)
  assertCurrentAccount(generation)
  return { date: d, source: 'live', entries: parseNutritionLogs(points) }
}

/** Every nutrition log entry in a range, keyed by the civil date it was logged on. */
export async function getNutritionLogRange(
  start: string,
  end: string,
  signal?: AbortSignal,
  priority: Priority = 2
): Promise<Array<{ date: string; entries: NutritionLogEntry[] }>> {
  const generation = healthAccountGeneration
  const [s, e] = normalizeRange(start, end)
  const token = await requireGoogleAccessToken()
  assertCurrentAccount(generation)
  const points = await nutritionRawRange(token, s, shiftIsoDate(e, 1), priority, signal)
  assertCurrentAccount(generation)
  const byDate = new Map<string, RawDataPoint[]>()
  for (const point of points) {
    const date = nutritionLogDate(point)
    if (!date || date < s || date > e) continue
    byDate.set(date, [...(byDate.get(date) ?? []), point])
  }
  return [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, datePoints]) => ({ date, entries: parseNutritionLogs(datePoints) }))
}

export async function getBodyMeasurements(
  start: string,
  end: string,
  signal?: AbortSignal
): Promise<BodyMeasurementsResult> {
  const generation = healthAccountGeneration
  const [s, e] = normalizeRange(start, end)
  const token = await requireGoogleAccessToken()
  assertCurrentAccount(generation)
  const [weightResult, heightResult] = await Promise.allSettled([
    weightRawRange(token, s, shiftIsoDate(e, 1), spanPriority(listDates(s, e).length), signal),
    // Height is a profile-like input and may have been recorded years before
    // the visible weight range. Fetch its tiny history independently.
    getLatestHeight(token, 1, signal)
  ])
  assertCurrentAccount(generation)
  for (const result of [weightResult, heightResult]) if (result.status === 'rejected') rethrowIfAborted(result.reason)
  if (weightResult.status === 'rejected' && heightResult.status === 'rejected') throw weightResult.reason
  const weightPoints = weightResult.status === 'fulfilled' ? weightResult.value : []
  return {
    source: 'live',
    measurements: parseBodyMeasurements(weightPoints, []),
    heightCm: heightResult.status === 'fulfilled' ? heightResult.value : null,
    ...(weightResult.status === 'rejected' || heightResult.status === 'rejected' ? { failed: true } : {})
  }
}

// ---------------------------------------------------------------------------
// Devices

interface DevicesCache {
  generation: number
  devices: PairedDevice[]
  fetchedAt: number
}

let devicesCache: DevicesCache | null = null
const DEVICES_TTL_MS = 5 * 60_000

export async function getDevices(force = false, signal?: AbortSignal): Promise<PairedDevice[]> {
  const generation = healthAccountGeneration
  if (
    !force &&
    devicesCache?.generation === generation &&
    Date.now() - devicesCache.fetchedAt < DEVICES_TTL_MS
  ) {
    return devicesCache.devices
  }
  const token = await requireGoogleAccessToken()
  assertCurrentAccount(generation)
  try {
    const devices = (await listPairedDevices(token, signal)).map((d) => ({
      name: d.displayName ?? d.model ?? d.deviceVersion ?? 'Tracker',
      model: d.deviceVersion ?? d.model ?? 'Unknown model',
      type: d.deviceType ?? null,
      batteryPct: num(d.batteryLevel ?? d.batteryLevelPercentage),
      batteryState: d.batteryStatus ?? null,
      lastSync: d.lastSyncTime ?? null,
      features: Array.isArray(d.features) ? d.features.map(String) : undefined
    }))
    assertCurrentAccount(generation)
    devicesCache = { generation, devices, fetchedAt: Date.now() }
    noteDeviceSync(devices)
    return devices
  } catch (err) {
    assertCurrentAccount(generation)
    rethrowIfAborted(err)
    console.error('[health] devices failed:', err)
    return devicesCache?.generation === generation ? devicesCache.devices : []
  }
}

// Recheck days between observed tracker syncs when the latest sync timestamp
// advances by at least six hours since the app last looked. This also happens
// when the app was simply closed overnight, even if the tracker stayed online.
const DEVICE_SYNC_GAP_MS = 6 * 60 * 60_000

function noteDeviceSync(devices: PairedDevice[]): void {
  const syncs = devices.map((device) => Date.parse(device.lastSync ?? '')).filter(Number.isFinite)
  if (!syncs.length) return
  const latest = Math.max(...syncs)
  const previous = deviceLastSync()
  if (previous != null && latest <= previous) return
  setDeviceLastSync(latest)
  if (previous == null || latest - previous < DEVICE_SYNC_GAP_MS) return
  const dates = listDates(isoDate(new Date(previous)), isoDate(new Date(latest)))
  markDaysStale(dates)
  for (const cache of [nutritionRawCache, weightRawCache, heartThresholdRawCache]) {
    for (const date of dates) cache.delete(date)
  }
  notifyHealthDataChanged()
}

/**
 * Keeps the last RECENT_HISTORY_DAYS of daily metrics, sleep and workouts
 * current, at the lowest request priority, so charts and the assistant
 * read from disk instead of waiting on Google.
 */
export async function syncRecentHistory(signal?: AbortSignal): Promise<void> {
  const generation = healthAccountGeneration
  const token = await getGoogleAccessToken()
  if (!token) return
  assertCurrentAccount(generation)
  await getDevices(false, signal)
  const end = todayIso()
  const start = shiftIsoDate(end, -(RECENT_HISTORY_DAYS - 1))
  const options: SyncOptions = { mode: 'await', priority: 2 }
  const results = await Promise.allSettled([
    ...GROUPS.map((group) => ensureGroupOnce(token, group, start, end, false, generation, options, signal)),
    ensureSleepSummaryOnce(token, start, end, false, generation, options, signal),
    ensureWorkoutsRange(token, start, end, false, generation, options, signal)
  ])
  for (const result of results) {
    if (result.status === 'rejected') rethrowIfAborted(result.reason)
  }
  assertCurrentAccount(generation)
  const failures = results.filter((result) => result.status === 'rejected')
  if (failures.length) console.warn(`[health] background sync: ${failures.length} of ${results.length} reads failed`)
}

// ---------------------------------------------------------------------------
// Refresh

/** Keeps values on screen but makes every next query hit the API again. */
export function clearHealthCache(): void {
  markAllStale()
  devicesCache = null
  workoutTrackCache.clear()
  workoutHeartRateCache.clear()
  nutritionRawCache.clear()
  weightRawCache.clear()
  heartThresholdRawCache.clear()
  heightCache = null
}

/** Account change: invalidate pending work and remove every prior-account value. */
export function resetHealthAccount(): void {
  healthAccountGeneration += 1
  abortSharedOperations(inFlight.values())
  for (const controller of revalidationControllers) controller.abort()
  revalidationControllers.clear()
  revalidatingDays.clear()
  abortSharedOperations(nutritionRawInFlight.values())
  abortSharedOperations(weightRawInFlight.values())
  abortSharedOperations(heartThresholdRawInFlight.values())
  if (heightInFlight) heightInFlight.controller.abort()
  inFlight.clear()
  devicesCache = null
  workoutTrackCache.clear()
  workoutHeartRateCache.clear()
  nutritionRawCache.clear()
  nutritionRawInFlight.clear()
  weightRawCache.clear()
  weightRawInFlight.clear()
  heartThresholdRawCache.clear()
  heartThresholdRawInFlight.clear()
  heightCache = null
  heightInFlight = null
  wipeArchive()
}

// ---------------------------------------------------------------------------
// AI snapshot (assistant tools want one self-describing day blob)

function emptyMetrics(date: string): DayMetrics {
  return { date, ...(Object.fromEntries(METRIC_KEYS.map((k) => [k, null])) as Record<MetricKey, null>) }
}

export async function getHealthDay(date: string): Promise<HealthDay> {
  const [, end] = normalizeRange(date, date)
  const start = shiftIsoDate(end, -13)
  const [series, sleep, workouts, intraday] = await Promise.all([
    getSeries([...METRIC_KEYS], start, end),
    getSleepRange(end, end),
    getWorkoutsRange(end, end),
    getIntraday(end)
  ])
  const trend = listDates(start, end).map((d) => ({ ...emptyMetrics(d), ...series.days[d] }))
  return {
    date: end,
    source: series.source,
    syncedAt: new Date().toISOString(),
    metrics: trend[trend.length - 1],
    stepsHourly: intraday.stepsHourly,
    heartRate: intraday.heartRate,
    currentHeartRate: intraday.currentHeartRate,
    sleep: sleep.days.find((n) => n.date === end) ?? null,
    workouts: workouts.workouts,
    trend
  }
}

export async function getSleepHistory(nights: number, endDate = todayIso()): Promise<SleepNight[]> {
  const [, end] = normalizeRange(endDate, endDate)
  const result = await getSleepRange(shiftIsoDate(end, -(Math.max(1, nights) - 1)), end)
  return result.days.flatMap((day) => day.sessions)
}
