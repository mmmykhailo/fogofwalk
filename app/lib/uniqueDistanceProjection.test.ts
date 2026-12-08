import { describe, expect, test } from "bun:test"
import type { ParsedActivity } from "~/types/activities"
import type { LibrarySnapshot } from "~/lib/activities/libraryEvents"
import {
  areUniqueDistancesCurrent,
  currentUniqueDistances,
} from "~/lib/storage"
import {
  createUniqueDistanceProjection,
  type UniqueDistanceProjectionStatus,
} from "./uniqueDistanceProjection"

function activity(id: string): ParsedActivity {
  return {
    id,
    name: id,
    startedAtMs: null,
    coordinates: [
      [14, 50],
      [14.01, 50.01],
    ],
    format: "gpx",
    stats: {
      distanceKm: 1,
      uniqueDistanceKm: 1,
      elevationGainM: 0,
      elevationLossM: 0,
      hasElevation: false,
      durationMs: null,
      movingTimeMs: null,
      avgPaceMinPerKm: null,
      avgMovingPaceMinPerKm: null,
      avgSpeedKmh: null,
      avgMovingSpeedKmh: null,
      elevationProfile: [],
    },
  }
}

function snapshot(
  revision: number,
  activities: ParsedActivity[]
): LibrarySnapshot {
  return { revision, coverageRevision: revision, activities }
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 1000
): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error("Timed out waiting for projection state")
    }
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

describe("UniqueDistanceProjection", () => {
  test("keys the projection marker by revision and activity identity", () => {
    const activities = [activity("one"), activity("two")]
    const state = {
      version: 4,
      coverageRevision: 12,
      activityIds: ["two", "one"],
      distancesKm: { one: 0.4, two: 1 },
    }

    expect(areUniqueDistancesCurrent(activities, state, 12)).toBe(true)
    expect(areUniqueDistancesCurrent(activities, state, 11)).toBe(false)
    expect(
      areUniqueDistancesCurrent(
        [activities[0]!],
        { ...state, activityIds: ["missing"] },
        12
      )
    ).toBe(false)
    // A marker that cannot say what the values are does not let anyone skip.
    expect(
      areUniqueDistancesCurrent(
        activities,
        { ...state, distancesKm: { one: 0.4 } },
        12
      )
    ).toBe(false)
    expect(currentUniqueDistances(activities, state, 12)).toEqual(
      new Map([
        ["one", 0.4],
        ["two", 1],
      ])
    )
    expect(currentUniqueDistances(activities, state, 11)).toBeNull()
  })

  test("coalesces newer revisions and saves only the newest result", async () => {
    const firstStarted = Promise.withResolvers<void>()
    const releaseFirst = Promise.withResolvers<void>()
    const computedIds: string[][] = []
    const saved: Array<{ revision: number; activities: ParsedActivity[] }> = []
    let computeCount = 0
    const projection = createUniqueDistanceProjection({
      compute: async (activities) => {
        computedIds.push(activities.map(({ id }) => id))
        computeCount++
        if (computeCount === 1) {
          firstStarted.resolve()
          await releaseFirst.promise
        }
        return new Map(activities.map(({ id }) => [id, id === "new" ? 9 : 3]))
      },
      save: async (activities, options) => {
        saved.push({
          revision: options.coverageRevision!,
          activities,
        })
        return {
          status: "saved",
          coverageRevision: options.coverageRevision!,
        }
      },
    })

    projection.schedule(snapshot(1, [activity("old")]))
    await firstStarted.promise
    projection.schedule(snapshot(2, [activity("old"), activity("middle")]))
    projection.schedule(
      snapshot(3, [activity("old"), activity("middle"), activity("new")])
    )
    releaseFirst.resolve()
    await projection.waitForIdle()

    expect(computedIds).toEqual([["old"], ["old", "middle", "new"]])
    expect(saved).toHaveLength(1)
    expect(saved[0]?.revision).toBe(3)
    expect(
      saved[0]?.activities.find(({ id }) => id === "new")?.stats
        .uniqueDistanceKm
    ).toBe(9)
    expect(projection.getStatus()).toMatchObject({
      state: "idle",
      activeCoverageRevision: null,
      queuedCoverageRevision: null,
      completedCoverageRevision: 3,
      error: null,
    } satisfies Partial<UniqueDistanceProjectionStatus>)
  })

  test("does not treat a stale atomic save as a projection failure", async () => {
    const errors: unknown[] = []
    const projection = createUniqueDistanceProjection(
      {
        compute: async () => new Map([["one", 2]]),
        save: async (_, options) => ({
          status: "stale",
          expectedCoverageRevision: options.coverageRevision!,
          actualCoverageRevision: options.coverageRevision! + 1,
        }),
      },
      { onError: ({ error }) => errors.push(error) }
    )

    projection.schedule(snapshot(4, [activity("one")]))
    await projection.waitForIdle()

    expect(errors).toEqual([])
    expect(projection.getStatus()).toMatchObject({
      state: "idle",
      completedCoverageRevision: null,
      error: null,
    })
  })

  test("keeps a recoverable failure status and reports the revision", async () => {
    const failures: Array<{ coverageRevision: number; error: unknown }> = []
    const projection = createUniqueDistanceProjection(
      {
        compute: async () => {
          throw new Error("worker unavailable")
        },
      },
      { onError: (failure) => failures.push(failure) }
    )

    projection.schedule(snapshot(8, [activity("one")]))
    await projection.waitForIdle()

    expect(failures).toHaveLength(1)
    expect(failures[0]?.coverageRevision).toBe(8)
    expect(projection.getStatus()).toMatchObject({
      state: "failed",
      activeCoverageRevision: null,
      queuedCoverageRevision: null,
      error: expect.any(Error),
    })

    projection.schedule(snapshot(9, [activity("one")]))
    await waitFor(() => projection.getStatus().state === "failed")
    await projection.waitForIdle()
  })

  test("shares geometry with the library but isolates records and stats", async () => {
    const original = activity("one")
    let computed: ParsedActivity[] = []
    const saved: ParsedActivity[][] = []
    const projection = createUniqueDistanceProjection({
      compute: async (activities) => {
        computed = activities
        return new Map([["one", 0.25]])
      },
      save: async (activities, { coverageRevision }) => {
        saved.push(activities)
        return { status: "saved", coverageRevision: coverageRevision! }
      },
    })

    projection.schedule(snapshot(1, [original]))
    // An in-place edit after scheduling must not reach the queued snapshot.
    original.stats.distanceKm = 99
    original.name = "renamed"
    await projection.waitForIdle()

    expect(computed[0]).not.toBe(original)
    expect(computed[0]!.name).toBe("one")
    expect(computed[0]!.stats.distanceKm).toBe(1)
    // Geometry is immutable once committed, so it is shared, not copied.
    expect(computed[0]!.coordinates).toBe(original.coordinates)
    expect(saved[0]![0]!.stats.uniqueDistanceKm).toBe(0.25)
    expect(original.stats.uniqueDistanceKm).toBe(1)
  })
})

describe("UniqueDistanceProjection durable-state reuse", () => {
  test("skips compute and save when durable values are already current", async () => {
    let computed = 0
    let saved = 0
    const completed: number[] = []
    const published: number[][] = []
    const projection = createUniqueDistanceProjection(
      {
        compute: async () => {
          computed++
          return new Map()
        },
        save: async (_, options) => {
          saved++
          return {
            status: "saved",
            coverageRevision: options.coverageRevision!,
          }
        },
        // Another tab stored these after this tab loaded "one" as 1.
        loadCurrent: async (_, coverageRevision) =>
          coverageRevision === 7
            ? new Map([
                ["one", 0.4],
                ["two", 1],
              ])
            : null,
      },
      {
        onComplete: ({ coverageRevision, activities }) => {
          completed.push(coverageRevision)
          published.push(activities.map(({ stats }) => stats.uniqueDistanceKm))
        },
      }
    )

    projection.schedule(snapshot(7, [activity("one"), activity("two")]))
    await projection.waitForIdle()

    expect(computed).toBe(0)
    expect(saved).toBe(0)
    expect(completed).toEqual([7])
    // The stored values are shown, not the ones the snapshot was loaded with.
    expect(published).toEqual([[0.4, 1]])
    expect(projection.getStatus()).toMatchObject({
      state: "idle",
      completedCoverageRevision: 7,
    })

    // A different coverage revision is not covered by the stored marker.
    projection.schedule(snapshot(8, [activity("one"), activity("two")]))
    await projection.waitForIdle()
    expect(computed).toBe(1)
    expect(saved).toBe(1)
  })

  test("asks storage to rewrite only activities whose value changed", async () => {
    const changed: (readonly string[] | undefined)[] = []
    const projection = createUniqueDistanceProjection({
      // activity() starts every record at uniqueDistanceKm 1.
      compute: async () =>
        new Map([
          ["same", 1],
          ["moved", 0.25],
        ]),
      save: async (_, options) => {
        changed.push(options.changedActivityIds)
        return { status: "saved", coverageRevision: options.coverageRevision! }
      },
    })

    projection.schedule(snapshot(1, [activity("same"), activity("moved")]))
    await projection.waitForIdle()

    expect(changed).toEqual([["moved"]])
  })

  test("compares against the value it last stored, not a snapshot that predates it", async () => {
    const changed: (readonly string[] | undefined)[] = []
    let value = 0.25
    const projection = createUniqueDistanceProjection({
      compute: async () => new Map([["one", value]]),
      save: async (_, options) => {
        changed.push(options.changedActivityIds)
        return { status: "saved", coverageRevision: options.coverageRevision! }
      },
    })
    // The library keeps handing out this same record: saving a projected
    // value does not rewrite its snapshot, which still says 1.
    const record = activity("one")

    projection.schedule(snapshot(1, [record]))
    await projection.waitForIdle()
    // Storage now holds 0.25. Going back to 1 is a change even though it
    // matches the record in memory.
    value = 1
    projection.schedule(snapshot(2, [record]))
    await projection.waitForIdle()
    // And 1 again is not.
    projection.schedule(snapshot(3, [record]))
    await projection.waitForIdle()
    // A commit that stores the record replaces it, so its own value counts.
    projection.schedule(snapshot(4, [activity("one")]))
    await projection.waitForIdle()

    expect(changed).toEqual([["one"], ["one"], [], []])
  })

  test("holds scheduled work while paused and runs the newest once", async () => {
    const computed: number[] = []
    const projection = createUniqueDistanceProjection({
      compute: async (activities) => {
        computed.push(activities.length)
        return new Map()
      },
      save: async (_, options) => ({
        status: "saved",
        coverageRevision: options.coverageRevision!,
      }),
    })

    // A sync stores a page in many commits; each one schedules the projection.
    const resume = projection.pause()
    projection.schedule(snapshot(1, [activity("one")]))
    projection.schedule(snapshot(2, [activity("one"), activity("two")]))
    projection.schedule(
      snapshot(3, [activity("one"), activity("two"), activity("three")])
    )
    await projection.waitForIdle()
    expect(computed).toEqual([])
    expect(projection.getStatus()).toMatchObject({
      queuedCoverageRevision: 3,
    })

    resume()
    await projection.waitForIdle()
    expect(computed).toEqual([3])
    expect(projection.getStatus()).toMatchObject({
      state: "idle",
      completedCoverageRevision: 3,
    })
  })

  test("shares geometry with the snapshot instead of copying it", async () => {
    const source = activity("one")
    let seen: ParsedActivity[] = []
    const projection = createUniqueDistanceProjection({
      compute: async () => new Map([["one", 0.5]]),
      save: async (activities, options) => {
        seen = activities
        return { status: "saved", coverageRevision: options.coverageRevision! }
      },
    })

    projection.schedule(snapshot(1, [source]))
    await projection.waitForIdle()

    expect(seen[0]?.coordinates).toBe(source.coordinates)
  })
})
