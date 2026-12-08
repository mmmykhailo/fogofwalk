import type { ParsedActivity } from "~/types/activities"
import type { LibrarySnapshot } from "~/lib/activities/libraryEvents"
import {
  currentUniqueDistances,
  loadUniqueDistanceState,
  saveUniqueDistances,
  type SaveUniqueDistancesOptions,
  type UniqueDistanceSaveResult,
} from "~/lib/storage"
import { computeUniqueDistancesInWorker } from "~/lib/uniqueDistanceWorkerClient"
import { measurePerformanceDuration, performanceNow } from "~/lib/performance"

export type UniqueDistanceProjectionState = "idle" | "running" | "failed"

export interface UniqueDistanceProjectionStatus {
  state: UniqueDistanceProjectionState
  activeCoverageRevision: number | null
  queuedCoverageRevision: number | null
  completedCoverageRevision: number | null
  error: unknown | null
}

export interface UniqueDistanceProjectionError {
  coverageRevision: number
  error: unknown
}

export interface UniqueDistanceProjectionEvents {
  onError?: (failure: UniqueDistanceProjectionError) => void
  onComplete?: (result: {
    coverageRevision: number
    activities: ParsedActivity[]
  }) => void
}

export interface UniqueDistanceProjectionDependencies {
  compute?: (activities: ParsedActivity[]) => Promise<Map<string, number>>
  save?: (
    activities: ParsedActivity[],
    options: SaveUniqueDistancesOptions
  ) => Promise<UniqueDistanceSaveResult>
  /**
   * The stored values, by activity id, when they already cover this exact
   * library coverage; otherwise null. With them the projection is skipped:
   * recomputing and rewriting every stored activity on each app start is a
   * large, pointless allocation burst. They are returned, not just confirmed,
   * because the snapshot may predate them (another tab stored them).
   */
  loadCurrent?: (
    activities: ParsedActivity[],
    coverageRevision: number
  ) => Promise<Map<string, number> | null>
}

type StatusListener = (status: UniqueDistanceProjectionStatus) => void

/**
 * Snapshot the activity records the projection reads and replaces.
 *
 * Geometry and timestamp arrays are shared, not copied: they are immutable
 * once an activity is committed, and deep-copying a library of millions of
 * points (three times per projection) is enough to get the page killed on iOS.
 * The record and its `stats` are copied so a later in-place metadata or stats
 * edit cannot leak into a queued or completed projection.
 */
function cloneActivities(
  activities: readonly ParsedActivity[]
): ParsedActivity[] {
  return activities.map((activity) => ({
    ...activity,
    stats: { ...activity.stats },
  }))
}

function cloneSnapshot(snapshot: LibrarySnapshot): LibrarySnapshot {
  return {
    revision: snapshot.revision,
    coverageRevision: snapshot.coverageRevision,
    activities: cloneActivities(snapshot.activities),
  }
}

function cloneStatus(
  status: UniqueDistanceProjectionStatus
): UniqueDistanceProjectionStatus {
  return { ...status }
}

function errorFromSaveResult(result: UniqueDistanceSaveResult): unknown {
  if (result.status === "unavailable" || result.status === "failed") {
    return result.error
  }
  return new Error(`Unique-distance projection was not saved: ${result.status}`)
}

/**
 * Computes unique-distance values for committed coverage revisions in order.
 *
 * A newer snapshot replaces the queued work. Results are persisted only with
 * the coverage revision they were computed from; storage performs the final atomic
 * library-meta check so a projection can never backdate a newer commit.
 */
export interface UniqueDistanceProjection {
  getStatus(): UniqueDistanceProjectionStatus
  subscribe(listener: StatusListener): () => void
  schedule(snapshot: LibrarySnapshot): void
  /**
   * Hold scheduled work until the returned function is called. A writer that
   * commits many revisions in a row (a sync storing batches) would otherwise
   * start one whole-library computation per commit and discard most of them.
   * The newest scheduled snapshot runs once on release.
   */
  pause(): () => void
  waitForIdle(): Promise<void>
}

export function createUniqueDistanceProjection(
  dependencies: UniqueDistanceProjectionDependencies = {},
  events: UniqueDistanceProjectionEvents = {}
): UniqueDistanceProjection {
  const compute =
    dependencies.compute ??
    ((activities: ParsedActivity[]) =>
      computeUniqueDistancesInWorker(activities))
  const save =
    dependencies.save ??
    ((activities: ParsedActivity[], options: SaveUniqueDistancesOptions) =>
      saveUniqueDistances(activities, options))
  const loadCurrent =
    dependencies.loadCurrent ??
    (dependencies.compute || dependencies.save
      ? async () => null
      : async (activities: ParsedActivity[], coverageRevision: number) =>
          currentUniqueDistances(
            activities,
            await loadUniqueDistanceState(),
            coverageRevision
          ))
  const listeners = new Set<StatusListener>()
  // The value last stored for a record, keyed by its `stats` object. The
  // library snapshot is not rewritten when this projection saves, so a record
  // that no commit has replaced still shows the value it was loaded with. A
  // commit that stores a record gives it a new `stats` object, and then the
  // record's own value is what storage holds.
  const stored = new WeakMap<object, number>()
  let pending: LibrarySnapshot | null = null
  let pendingSource: readonly ParsedActivity[] = []
  let pauses = 0
  let running: Promise<void> | null = null
  let status: UniqueDistanceProjectionStatus = {
    state: "idle",
    activeCoverageRevision: null,
    queuedCoverageRevision: null,
    completedCoverageRevision: null,
    error: null,
  }

  function getStatus(): UniqueDistanceProjectionStatus {
    return cloneStatus(status)
  }

  function emitStatus(): void {
    const next = getStatus()
    for (const listener of listeners) {
      try {
        listener(next)
      } catch {
        // One status consumer cannot strand projection work for the others.
      }
    }
  }

  function subscribe(listener: StatusListener): () => void {
    listeners.add(listener)
    listener(getStatus())
    return () => listeners.delete(listener)
  }

  function fail(coverageRevision: number, error: unknown): void {
    status = { ...status, state: "failed", error }
    const failure = { coverageRevision, error }
    try {
      events.onError?.(failure)
    } catch {
      // Observability must not stop the projection queue.
    }
    emitStatus()
  }

  async function drain(): Promise<void> {
    while (pending && pauses === 0) {
      const snapshot = pending
      const source = pendingSource
      pending = null
      pendingSource = []
      status = {
        ...status,
        state: "running",
        activeCoverageRevision: snapshot.coverageRevision,
        queuedCoverageRevision: null,
      }
      emitStatus()

      try {
        const current = await loadCurrent(
          snapshot.activities as ParsedActivity[],
          snapshot.coverageRevision
        ).catch(() => null)
        if (current) {
          // Publish what storage holds, not what this snapshot was loaded
          // with: the two differ when another tab stored the values.
          const activities = snapshot.activities.map((activity, index) => {
            const value = current.get(activity.id)
            if (value === undefined) return activity
            const stats = source[index]?.stats
            if (stats) stored.set(stats, value)
            return value === activity.stats.uniqueDistanceKm
              ? activity
              : {
                  ...activity,
                  stats: { ...activity.stats, uniqueDistanceKm: value },
                }
          })
          status = {
            ...status,
            completedCoverageRevision: snapshot.coverageRevision,
            error: null,
          }
          try {
            events.onComplete?.({
              coverageRevision: snapshot.coverageRevision,
              activities,
            })
          } catch {
            // A render projection consumer cannot invalidate durable values.
          }
          continue
        }

        const startedAt = performanceNow()
        const distances = await compute(cloneActivities(snapshot.activities))
        const finishedAt = performanceNow()
        if (startedAt !== null && finishedAt !== null) {
          measurePerformanceDuration(
            "activities:unique-distance",
            Math.max(0, finishedAt - startedAt)
          )
        }

        // A newer commit arrived while the worker was running. Do not spend
        // an IDB write on a result that is already obsolete.
        const queued = pending as LibrarySnapshot | null
        if (queued && queued.coverageRevision > snapshot.coverageRevision)
          continue

        const projected = snapshot.activities.map((activity) => ({
          ...activity,
          stats: {
            ...activity.stats,
            uniqueDistanceKm:
              distances.get(activity.id) ?? activity.stats.distanceKm,
          },
        }))
        // Persist only records whose value moved. The marker still covers
        // every activity, so an unchanged library writes no geometry at all.
        const storedValue = (index: number): number | undefined => {
          const stats = source[index]?.stats
          return stats && stored.has(stats)
            ? stored.get(stats)
            : snapshot.activities[index]!.stats.uniqueDistanceKm
        }
        const changedActivityIds = projected
          .filter(
            (activity, index) =>
              activity.stats.uniqueDistanceKm !== storedValue(index)
          )
          .map((activity) => activity.id)
        const result = await save(projected, {
          coverageRevision: snapshot.coverageRevision,
          changedActivityIds,
        })
        if (result.status === "stale") continue
        if (result.status !== "saved") {
          fail(snapshot.coverageRevision, errorFromSaveResult(result))
          continue
        }
        for (const [index, activity] of projected.entries()) {
          const stats = source[index]?.stats
          if (stats) stored.set(stats, activity.stats.uniqueDistanceKm)
        }
        status = {
          ...status,
          completedCoverageRevision: result.coverageRevision,
          error: null,
        }
        try {
          events.onComplete?.({
            coverageRevision: snapshot.coverageRevision,
            activities: cloneActivities(projected),
          })
        } catch {
          // A render projection consumer cannot invalidate a durable save.
        }
      } catch (error) {
        fail(snapshot.coverageRevision, error)
      } finally {
        status = { ...status, activeCoverageRevision: null }
        emitStatus()
      }
    }
  }

  function startDrain(): void {
    if (running || !pending || pauses > 0) return
    running = drain().finally(() => {
      running = null
      if (pending && pauses === 0) {
        status = {
          ...status,
          queuedCoverageRevision: pending.coverageRevision,
        }
        emitStatus()
        startDrain()
      } else {
        status = {
          ...status,
          state: status.state === "failed" ? "failed" : "idle",
          activeCoverageRevision: null,
          queuedCoverageRevision: pending?.coverageRevision ?? null,
        }
        emitStatus()
      }
    })
    void running.catch(() => {})
  }

  function schedule(snapshot: LibrarySnapshot): void {
    if (
      (status.activeCoverageRevision !== null &&
        snapshot.coverageRevision <= status.activeCoverageRevision) ||
      (pending !== null &&
        snapshot.coverageRevision <= pending.coverageRevision) ||
      (status.state !== "failed" &&
        status.completedCoverageRevision !== null &&
        snapshot.coverageRevision <= status.completedCoverageRevision)
    )
      return
    pending = cloneSnapshot(snapshot)
    pendingSource = snapshot.activities
    status = {
      ...status,
      queuedCoverageRevision: snapshot.coverageRevision,
      error: null,
    }
    emitStatus()
    startDrain()
  }

  function pause(): () => void {
    pauses++
    let released = false
    return () => {
      if (released) return
      released = true
      pauses--
      startDrain()
    }
  }

  async function waitForIdle(): Promise<void> {
    while (running) await running
  }

  return { getStatus, subscribe, schedule, pause, waitForIdle }
}
