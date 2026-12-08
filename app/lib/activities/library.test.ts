import { describe, expect, test } from "bun:test"
import type { ParsedActivity } from "~/types/activities"
import { createActivityLibrary, HELD_BROADCAST_INTERVAL_MS } from "./library"
import { createMemoryActivityLibraryRepository } from "./repository"

function activity(id: string): ParsedActivity {
  return {
    id,
    name: `${id}.gpx`,
    startedAtMs: null,
    coordinates: [
      [14, 50],
      [14.01, 50.01],
    ],
    format: "gpx",
    contentHash: `hash-${id}`,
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

class TestBroadcastChannel {
  static readonly instances = new Set<TestBroadcastChannel>()
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null

  constructor(readonly name: string) {
    TestBroadcastChannel.instances.add(this)
  }

  postMessage(data: unknown): void {
    for (const instance of TestBroadcastChannel.instances) {
      if (instance === this || instance.name !== this.name) continue
      queueMicrotask(() => instance.onmessage?.({ data } as MessageEvent))
    }
  }

  close(): void {
    TestBroadcastChannel.instances.delete(this)
    this.onmessage = null
  }
}

describe("activity library metadata broadcasts", () => {
  test("patches a hydrated peer without loading its geometry again", async () => {
    const originalWindow = (globalThis as { window?: unknown }).window
    const originalBroadcastChannel = (
      globalThis as { BroadcastChannel?: unknown }
    ).BroadcastChannel
    ;(globalThis as { window?: unknown }).window = {}
    ;(globalThis as { BroadcastChannel?: unknown }).BroadcastChannel =
      TestBroadcastChannel

    try {
      const base = createMemoryActivityLibraryRepository([activity("one")])
      let fullLoads = 0
      const repository = {
        load: async () => {
          fullLoads++
          return base.load()
        },
        loadSummarySnapshot: base.loadSummarySnapshot,
        commit: base.commit,
        commitMetadata: base.commitMetadata,
      }
      const firstTab = createActivityLibrary(repository)
      const secondTab = createActivityLibrary(repository)
      await firstTab.initialize()
      await secondTab.initialize()
      const events: number[] = []
      secondTab.subscribe((snapshot, change) => {
        events.push(snapshot.revision)
        expect(change.domains).toEqual({
          membership: false,
          geometry: false,
          metadata: true,
          statistics: false,
        })
      })

      await firstTab.dispatchMetadata({
        type: "updateMetadata",
        operationId: "broadcast-name",
        patches: [{ id: "one", name: "renamed.gpx" }],
      })
      await new Promise<void>((resolve) => queueMicrotask(resolve))

      expect(secondTab.getSnapshot().activities[0]?.name).toBe("renamed.gpx")
      expect(secondTab.getSnapshot().coverageRevision).toBe(0)
      expect(events).toEqual([1])
      expect(fullLoads).toBe(2)
      firstTab.close()
      secondTab.close()
    } finally {
      if (originalWindow === undefined) {
        delete (globalThis as { window?: unknown }).window
      } else {
        ;(globalThis as { window?: unknown }).window = originalWindow
      }
      if (originalBroadcastChannel === undefined) {
        delete (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel
      } else {
        ;(globalThis as { BroadcastChannel?: unknown }).BroadcastChannel =
          originalBroadcastChannel
      }
      TestBroadcastChannel.instances.clear()
    }
  })

  test("shares untouched activity records across full metadata commits", async () => {
    const library = createActivityLibrary(
      createMemoryActivityLibraryRepository([activity("one"), activity("two")])
    )
    await library.initialize()

    const snapshots: Array<Awaited<ReturnType<typeof library.initialize>>> = []
    library.subscribe((snapshot) => snapshots.push(snapshot))

    await library.dispatchMetadata({
      type: "updateMetadata",
      operationId: "metadata-one",
      patches: [{ id: "one", name: "renamed.gpx" }],
    })
    await library.dispatchMetadata({
      type: "updateMetadata",
      operationId: "metadata-two",
      patches: [{ id: "two", isPublic: true }],
    })

    expect(snapshots).toHaveLength(2)
    const first = snapshots[0]!
    const second = snapshots[1]!
    expect(second.activities[0]).toBe(first.activities[0])
    expect(second.activities[0]?.coordinates).toBe(
      first.activities[0]?.coordinates
    )
    expect(second.activities[0]?.stats).toBe(first.activities[0]?.stats)
    expect(second.activities[1]).not.toBe(first.activities[1])
    expect(second.activities[1]?.coordinates).toBe(
      first.activities[1]?.coordinates
    )
    expect(second.activities[1]?.stats).toBe(first.activities[1]?.stats)
    library.close()
  })
})

describe("activity library held broadcasts", () => {
  test("lets a notice through at intervals so a killed writer cannot strand other tabs", async () => {
    const globals = globalThis as {
      window?: unknown
      BroadcastChannel?: unknown
    }
    const originalWindow = globals.window
    const originalBroadcastChannel = globals.BroadcastChannel
    const originalNow = Date.now
    const pageListeners = new Map<string, () => void>()
    globals.window = {
      addEventListener: (type: string, listener: () => void) =>
        pageListeners.set(type, listener),
      removeEventListener: (type: string) => pageListeners.delete(type),
    }
    globals.BroadcastChannel = TestBroadcastChannel
    let now = 1_000_000
    Date.now = () => now

    try {
      const library = createActivityLibrary(
        createMemoryActivityLibraryRepository([])
      )
      await library.initialize()
      const heard: number[] = []
      const otherTab = new TestBroadcastChannel("fogofwalk:activity-library")
      otherTab.onmessage = (event) =>
        heard.push((event.data as { revision: number }).revision)
      const settle = () => new Promise<void>((resolve) => setTimeout(resolve))
      const store = (id: string) =>
        library.dispatch({
          type: "import",
          operationId: id,
          activities: [activity(id)],
        })

      // A sync stores a page in batches; nothing is sent for each of them.
      const release = library.deferBroadcasts()
      await store("a")
      await store("b")
      await settle()
      expect(heard).toEqual([])

      // But not for longer than the interval: if the page is killed now,
      // the other tab already knows about everything up to this batch.
      now += HELD_BROADCAST_INTERVAL_MS
      await store("c")
      await settle()
      expect(heard).toEqual([3])

      await store("d")
      await settle()
      expect(heard).toEqual([3])

      // A normal end of the hold, or the page going away, sends the rest.
      pageListeners.get("pagehide")?.()
      await settle()
      expect(heard).toEqual([3, 4])
      await store("e")
      release()
      await settle()
      expect(heard).toEqual([3, 4, 5])

      library.close()
      expect(pageListeners.has("pagehide")).toBe(false)
      otherTab.close()
    } finally {
      Date.now = originalNow
      if (originalWindow === undefined) delete globals.window
      else globals.window = originalWindow
      if (originalBroadcastChannel === undefined) {
        delete globals.BroadcastChannel
      } else {
        globals.BroadcastChannel = originalBroadcastChannel
      }
      TestBroadcastChannel.instances.clear()
    }
  })
})

describe("activity library conflicts", () => {
  test("tells listeners what another tab committed before reporting its own change", async () => {
    // Two tabs over one store; tab A's notices are being held, so tab B
    // learns about A's commits only when its own commit conflicts.
    const repository = createMemoryActivityLibraryRepository([
      activity("first"),
    ])
    const tabA = createActivityLibrary(repository)
    const tabB = createActivityLibrary(repository)
    await tabA.initialize()
    await tabB.initialize()
    const seen: { added: string[]; total: number }[] = []
    tabB.subscribe((snapshot, change) =>
      seen.push({
        added: change.added.map(({ id }) => id),
        total: snapshot.activities.length,
      })
    )

    await tabA.dispatch({
      type: "import",
      operationId: "sync-batch",
      activities: [activity("synced-1"), activity("synced-2")],
    })
    await tabB.dispatch({
      type: "import",
      operationId: "user-import",
      activities: [activity("imported")],
    })

    // Every activity that entered the snapshot was announced as added, so a
    // consumer that follows changes (the fog) covers all of them.
    expect(seen).toEqual([
      { added: ["synced-1", "synced-2"], total: 3 },
      { added: ["imported"], total: 4 },
    ])
  })

  test("does not report its own imports as updated when storage hands them back with defaults", async () => {
    // Storage fills in defaults a freshly imported record does not carry
    // (`isPublic: false`), and holds a newer derived unique distance.
    const base = createMemoryActivityLibraryRepository([])
    const repository = {
      ...base,
      load: async () => {
        const stored = await base.load()
        return {
          ...stored,
          activities: stored.activities.map((record) => ({
            ...record,
            isPublic: record.isPublic ?? false,
            stats: { ...record.stats, uniqueDistanceKm: 0.4 },
          })),
        }
      },
    }
    const tabA = createActivityLibrary(repository)
    const tabB = createActivityLibrary(base)
    await tabA.initialize()
    const { isPublic: _isPublic, ...imported } = {
      ...activity("mine"),
      isPublic: undefined,
    }
    await tabA.dispatch({
      type: "import",
      operationId: "mine",
      activities: [imported],
    })
    const updates: string[][] = []
    tabA.subscribe((_, change) =>
      updates.push(change.updated.map(({ id }) => id))
    )

    await tabB.initialize()
    await tabB.dispatch({
      type: "import",
      operationId: "theirs",
      activities: [activity("theirs")],
    })
    await tabA.dispatch({
      type: "import",
      operationId: "another",
      activities: [activity("another")],
    })

    // An update would make the fog rebuild from scratch instead of appending.
    expect(updates).toEqual([[], []])
  })

  test("reports a record whose stats another tab replaced as updated", async () => {
    // Another tab merged a downloaded copy into an existing record: same
    // geometry and hash, different stats.
    const base = createMemoryActivityLibraryRepository([activity("one")])
    const tabA = createActivityLibrary(base)
    const tabB = createActivityLibrary(base)
    await tabA.initialize()
    await tabB.initialize()
    const updates: string[][] = []
    tabA.subscribe((_, change) =>
      updates.push(change.updated.map(({ id }) => id))
    )
    const merged = activity("one")
    merged.stats = { ...merged.stats, elevationGainM: 120 }

    await tabB.dispatch({
      type: "applyRemote",
      operationId: "merge",
      changes: [{ type: "upsert", activity: merged }],
    })
    await tabA.refresh()

    expect(updates).toEqual([["one"]])
    expect(tabA.getSnapshot().activities[0]?.stats.elevationGainM).toBe(120)
  })

  test("freezes stats so a shared record cannot be edited in place", async () => {
    const library = createActivityLibrary(
      createMemoryActivityLibraryRepository([activity("first")])
    )
    const [record] = (await library.initialize()).activities

    expect(Object.isFrozen(record!.stats)).toBe(true)
  })
})

describe("activity library snapshot sharing", () => {
  test("hands out one frozen copy of the geometry instead of cloning it", async () => {
    const library = createActivityLibrary(
      createMemoryActivityLibraryRepository([activity("one")])
    )
    const initial = await library.initialize()
    const again = library.getSnapshot()

    // Each of these used to be a deep clone of the whole library.
    expect(again.activities[0]).toBe(initial.activities[0]!)
    expect(Object.isFrozen(initial.activities)).toBe(true)
    expect(Object.isFrozen(initial.activities[0])).toBe(true)

    const heard: ParsedActivity[] = []
    library.subscribe((snapshot) => heard.push(...snapshot.activities))
    const commit = await library.dispatch({
      type: "import",
      operationId: "share-import",
      activities: [activity("two")],
    })

    const stored = library.getSnapshot().activities
    expect(stored).toHaveLength(2)
    // The untouched record survives the commit by identity, and the listener,
    // the returned commit, and the stored snapshot all see the same records.
    expect(stored[0]).toBe(initial.activities[0]!)
    expect(heard).toEqual([...stored])
    expect(heard[1]).toBe(stored[1]!)
    expect(commit.snapshot.activities[1]).toBe(stored[1]!)
    expect(commit.change.added[0]).toBe(stored[1]!)
  })

  test("does not let a caller mutate committed input after the fact", async () => {
    const seed = activity("one")
    const incoming = activity("two")
    const library = createActivityLibrary(
      createMemoryActivityLibraryRepository([seed])
    )
    await library.initialize()
    await library.dispatch({
      type: "import",
      operationId: "detach-import",
      activities: [incoming],
    })

    seed.name = "mutated seed"
    incoming.name = "mutated import"
    incoming.coordinates.push([0, 0])

    const names = library.getSnapshot().activities.map(({ name }) => name)
    expect(names).toEqual(["one.gpx", "two.gpx"])
    expect(library.getSnapshot().activities[1]?.coordinates).toHaveLength(2)
  })
})
