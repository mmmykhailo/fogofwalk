import { describe, expect, test } from "bun:test"
import type {
  ActivityMeta,
  ActivityUploadPayload,
  ManifestPage,
} from "~shared/api"
import { createActivityLibrary } from "~/lib/activities/library"
import { createMemoryActivityLibraryRepository } from "~/lib/activities/repository"
import type { SyncState } from "~/lib/storage"
import type { ParsedActivity } from "~/types/activities"
import { createMemorySyncRepository } from "./repository"
import {
  createActivitySyncExecutor,
  isSyncExecutorProtocolError,
} from "./executor"
import { createSyncTransportError, type SyncTransport } from "./transport"
import { isSyncCancellationError } from "./cancellation"
import { summarizeSyncOutbox } from "./status"
import {
  createActivityDeleteOutboxItem,
  createActivityMetadataOutboxItems,
  createActivityUploadOutboxItem,
} from "./activityEffects"

const HASH_A = "a".repeat(64)
const HASH_B = "b".repeat(64)

function activity(id: string, contentHash: string): ParsedActivity {
  return {
    id,
    name: `${id}.gpx`,
    startedAtMs: 0,
    coordinates: [
      [14, 50],
      [14.01, 50.01],
    ],
    format: "gpx",
    contentHash,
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

function meta(contentHash: string, updatedAt = 1): ActivityMeta {
  return {
    contentHash,
    name: `${contentHash.slice(0, 1)}.gpx`,
    isPublic: false,
    format: "gpx",
    startedAtMs: 0,
    distanceKm: 1,
    pointCount: 2,
    sizeBytes: 100,
    updatedAt,
    durationMs: null,
    movingTimeMs: null,
    elevationGainM: 0,
    avgMovingSpeedKmh: null,
  }
}

function payload(): ActivityUploadPayload {
  return {
    name: "remote.gpx",
    startedAtMs: 0,
    coordinates: [
      [14, 50],
      [14.01, 50.01],
    ],
    format: "gpx",
    stats: {
      distanceKm: 1,
      uniqueDistanceKm: 0,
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

function transportFor(
  pages: Map<number, ManifestPage>,
  options: {
    download?: (contentHash: string) => Promise<ActivityUploadPayload>
    upload?: (activity: ParsedActivity) => Promise<void>
    metadata?: (updates: unknown) => Promise<ActivityMeta[]>
  } = {}
): SyncTransport {
  return {
    async fetchActivityManifest(since) {
      const page = pages.get(since)
      if (!page) throw new Error(`unexpected manifest cursor ${since}`)
      return page
    },
    async downloadActivity(contentHash) {
      const body = options.download
        ? await options.download(contentHash)
        : payload()
      return { payload: body }
    },
    async uploadActivity(value) {
      await options.upload?.(value)
    },
    async updateActivityMetadata(updates) {
      return (await options.metadata?.(updates)) ?? []
    },
    async deleteActivity() {
      return 1
    },
  }
}

async function createExecutor(
  initial: ParsedActivity[],
  transport: SyncTransport,
  options: {
    now?: () => number
    random?: () => number
    state?: SyncState
    signal?: AbortSignal
    excludedLocalHashes?: readonly string[]
  } = {}
) {
  const library = createActivityLibrary(
    createMemoryActivityLibraryRepository(initial)
  )
  const repository = createMemorySyncRepository({ now: options.now })
  if (options.state) await repository.saveState(options.state)
  const executor = createActivitySyncExecutor({
    repository,
    library,
    transport,
    excludedLocalHashes: options.excludedLocalHashes,
    owner: "test-executor",
    random: options.random ?? (() => 0),
    now: options.now,
    signal: options.signal,
  })
  return { executor, library, repository }
}

describe("ActivitySyncExecutor", () => {
  test("downloads one page, publishes one library change, and completes its outbox item", async () => {
    const events: number[] = []
    const { executor, library, repository } = await createExecutor(
      [],
      transportFor(
        new Map([
          [
            0,
            {
              activities: [meta(HASH_A)],
              deletions: [],
              cursor: 7,
              hasMore: false,
            },
          ],
        ])
      )
    )
    library.subscribe((snapshot) => events.push(snapshot.revision))

    const result = await executor.run()

    expect(result.state.cursor).toBe(7)
    expect(result.downloadedCount).toBe(1)
    expect(result.failures).toEqual([])
    expect(events).toEqual([1])
    expect(library.getSnapshot().activities).toHaveLength(1)
    expect(result.state.serverHashes).toEqual([HASH_A])
    expect(await repository.loadOutbox()).toMatchObject([
      { operation: "download", status: "complete" },
    ])
  })

  test("drains a durable local upload even when the manifest has no activity row", async () => {
    const local = activity("local-a", HASH_A)
    let uploads = 0
    const { executor, library, repository } = await createExecutor(
      [local],
      transportFor(
        new Map([
          [0, { activities: [], deletions: [], cursor: 1, hasMore: false }],
        ]),
        {
          upload: async () => {
            uploads++
          },
        }
      )
    )
    await repository.enqueueOutbox(
      createActivityUploadOutboxItem(local, "import-1", 1)!
    )

    const result = await executor.run()

    expect(uploads).toBe(1)
    expect(result.state.cursor).toBe(1)
    expect(result.state.serverHashes).toEqual([HASH_A])
    expect(result.failures).toEqual([])
    expect(await repository.loadOutbox()).toMatchObject([
      { operation: "upload", status: "complete" },
    ])
    expect(library.getSnapshot().activities).toHaveLength(1)
  })

  test("does not generate a local upload for another account's activity", async () => {
    const local = activity("local-a", HASH_A)
    let uploads = 0
    const { executor } = await createExecutor(
      [local],
      transportFor(
        new Map([
          [0, { activities: [], deletions: [], cursor: 1, hasMore: false }],
        ]),
        { upload: async () => void uploads++ }
      ),
      { excludedLocalHashes: [HASH_A] }
    )

    const result = await executor.run()

    expect(uploads).toBe(0)
    expect(result.state.cursor).toBe(1)
    expect(result.failures).toEqual([])
  })

  test("drains a durable local deletion and remembers the returned tombstone", async () => {
    const local = activity("local-a", HASH_A)
    let deletions = 0
    const { executor, repository } = await createExecutor(
      [],
      transportFor(
        new Map([
          [0, { activities: [], deletions: [], cursor: 1, hasMore: false }],
        ])
      ),
      { now: () => 10 }
    )
    const item = createActivityDeleteOutboxItem(local, "delete-1", 1)!
    await repository.enqueueOutbox(item)
    const originalTransport = transportFor(
      new Map([
        [0, { activities: [], deletions: [], cursor: 1, hasMore: false }],
      ])
    )
    const deleteTransport: SyncTransport = {
      ...originalTransport,
      async deleteActivity() {
        deletions++
        return 9
      },
    }
    const second = createActivitySyncExecutor({
      repository,
      library: (await createExecutor([], deleteTransport)).library,
      transport: deleteTransport,
      owner: "test-delete",
      now: () => 10,
      random: () => 0,
    })

    const result = await second.run()

    expect(deletions).toBe(1)
    expect(result.state.serverHashes).toEqual([])
    expect(result.state.appliedTombstones).toEqual({ [HASH_A]: 9 })
    expect(await repository.loadOutbox()).toMatchObject([
      { operation: "delete", status: "complete" },
    ])
  })

  test("drains local metadata without reading or uploading geometry", async () => {
    const local = activity("local-a", HASH_A)
    const updates: unknown[] = []
    const { executor, library, repository } = await createExecutor(
      [local],
      transportFor(
        new Map([
          [1, { activities: [], deletions: [], cursor: 1, hasMore: false }],
        ]),
        {
          metadata: async (value) => {
            updates.push(value)
            return []
          },
        }
      ),
      {
        state: { cursor: 1, lastSyncAt: 0, serverHashes: [HASH_A] },
      }
    )
    const [item] = createActivityMetadataOutboxItems(
      [local],
      [{ id: local.id, isPublic: true }],
      "visibility-1",
      1
    )
    await repository.enqueueOutbox(item!)
    const events: number[] = []
    library.subscribe((snapshot) => events.push(snapshot.revision))

    const result = await executor.run()

    expect(updates).toEqual([[{ contentHash: HASH_A, isPublic: true }]])
    expect(events).toEqual([])
    expect(result.failures).toEqual([])
    expect(await repository.loadOutbox()).toMatchObject([
      { operation: "metadata", status: "complete" },
    ])
  })

  test("holds the cursor after a failed remote body and resumes after retry time", async () => {
    let now = 1_000
    let shouldFail = true
    const { executor, library, repository } = await createExecutor(
      [],
      transportFor(
        new Map([
          [
            0,
            {
              activities: [meta(HASH_A)],
              deletions: [],
              cursor: 7,
              hasMore: false,
            },
          ],
        ]),
        {
          download: async () => {
            if (shouldFail) throw new Error("temporary network failure")
            return payload()
          },
        }
      ),
      { now: () => now }
    )

    const first = await executor.run()
    expect(first.state.cursor).toBe(0)
    expect(first.cursorHeld).toBe(true)
    expect(first.failures[0]).toMatchObject({ retryable: true })
    expect(library.getSummarySnapshot().summaries).toHaveLength(0)
    expect((await repository.loadOutbox())[0]).toMatchObject({
      status: "retryable",
    })

    now = 5_000
    shouldFail = false
    const second = await executor.run()
    expect(second.state.cursor).toBe(7)
    expect(second.downloadedCount).toBe(1)
    expect(second.failures).toEqual([])
    expect((await repository.loadOutbox())[0]).toMatchObject({
      status: "complete",
      attempts: 2,
    })
  })

  test("commits safe siblings while holding the cursor for a failed sibling", async () => {
    const { executor, library, repository } = await createExecutor(
      [],
      transportFor(
        new Map([
          [
            0,
            {
              activities: [meta(HASH_A), meta(HASH_B)],
              deletions: [],
              cursor: 2,
              hasMore: false,
            },
          ],
        ]),
        {
          download: async (contentHash) => {
            if (contentHash === HASH_B) throw new Error("body unavailable")
            return payload()
          },
        }
      )
    )

    const result = await executor.run()

    expect(result.state.cursor).toBe(0)
    expect(result.cursorHeld).toBe(true)
    expect(library.getSnapshot().activities).toHaveLength(1)
    const outbox = await repository.loadOutbox()
    expect(outbox).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ operation: "download", status: "complete" }),
        expect.objectContaining({ operation: "download", status: "retryable" }),
      ])
    )
  })

  test("treats an over-size local upload as permanent without claiming server success", async () => {
    const local = activity("local-a", HASH_A)
    const { executor, repository } = await createExecutor(
      [local],
      transportFor(
        new Map([
          [0, { activities: [], deletions: [], cursor: 1, hasMore: false }],
        ]),
        {
          upload: async () => {
            throw createSyncTransportError(
              "payload-too-large",
              "That activity is too large to upload."
            )
          },
        }
      )
    )

    const result = await executor.run()

    expect(result.state.cursor).toBe(1)
    expect(result.state.serverHashes).not.toContain(HASH_A)
    expect(result.failures).toMatchObject([
      { operation: "upload", retryable: false },
    ])
    expect(await repository.loadOutbox()).toMatchObject([
      {
        operation: "upload",
        status: "permanent",
        lastFailure: { code: "payload-too-large" },
      },
    ])
  })

  test("applies a remote tombstone through the library and advances its cursor", async () => {
    const local = activity("local-a", HASH_A)
    const { executor, library, repository } = await createExecutor(
      [local],
      transportFor(
        new Map([
          [
            4,
            {
              activities: [],
              deletions: [{ contentHash: HASH_A, deletedAt: 5 }],
              cursor: 6,
              hasMore: false,
            },
          ],
        ])
      ),
      {
        state: {
          cursor: 4,
          lastSyncAt: 4,
          serverHashes: [HASH_A],
        },
      }
    )

    const result = await executor.run()

    expect(result.state.cursor).toBe(6)
    expect(result.deletedIds).toEqual(["local-a"])
    expect(library.getSnapshot().activities).toEqual([])
    expect(await repository.loadOutbox()).toMatchObject([
      { operation: "delete", status: "complete" },
    ])
  })

  test("publishes a remote metadata update in one library command", async () => {
    const local = activity("local-a", HASH_A)
    const events: number[] = []
    const { executor, library, repository } = await createExecutor(
      [local],
      transportFor(
        new Map([
          [
            4,
            {
              activities: [meta(HASH_A, 5)],
              deletions: [],
              cursor: 6,
              hasMore: false,
            },
          ],
        ])
      ),
      {
        state: {
          cursor: 4,
          lastSyncAt: 4,
          serverHashes: [HASH_A],
        },
      }
    )
    library.subscribeMetadata((snapshot) => events.push(snapshot.revision))

    const result = await executor.run()

    expect(result.state.cursor).toBe(6)
    expect(result.updatedCount).toBe(1)
    expect(events).toEqual([1])
    expect(library.getSummarySnapshot().summaries[0]?.name).toBe("a.gpx")
    expect(await repository.loadOutbox()).toMatchObject([
      { operation: "metadata", status: "complete" },
    ])
  })

  test("rejects a non-advancing page before creating effects", async () => {
    const { executor, repository } = await createExecutor(
      [],
      transportFor(
        new Map([
          [0, { activities: [], deletions: [], cursor: 0, hasMore: true }],
        ])
      )
    )

    const failure = await executor.run().catch((error: unknown) => error)
    expect(isSyncExecutorProtocolError(failure)).toBe(true)
    expect(await repository.loadState()).toBeNull()
    expect(await repository.loadOutbox()).toEqual([])
  })

  test("does not start work when the run is already cancelled", async () => {
    const controller = new AbortController()
    controller.abort()
    let manifestRequests = 0
    const transport: SyncTransport = {
      ...transportFor(
        new Map([
          [0, { activities: [], deletions: [], cursor: 1, hasMore: false }],
        ])
      ),
      async fetchActivityManifest() {
        manifestRequests++
        return { activities: [], deletions: [], cursor: 1, hasMore: false }
      },
    }
    const { executor, repository } = await createExecutor([], transport, {
      signal: controller.signal,
    })

    const error = await executor.run().catch((value: unknown) => value)

    expect(isSyncCancellationError(error)).toBe(true)
    expect(manifestRequests).toBe(0)
    expect(await repository.loadOutbox()).toEqual([])
  })

  test("leaves a claimed effect leased when cancellation interrupts its request", async () => {
    const controller = new AbortController()
    let resolveStarted!: () => void
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve
    })
    const transport = transportFor(
      new Map([
        [0, { activities: [], deletions: [], cursor: 1, hasMore: false }],
      ]),
      {
        upload: async () => {
          resolveStarted()
          await new Promise<never>((_resolve, reject) => {
            controller.signal.addEventListener(
              "abort",
              () => reject(controller.signal.reason),
              { once: true }
            )
          })
        },
      }
    )
    const local = activity("local-a", HASH_A)
    const { executor, repository } = await createExecutor([local], transport, {
      signal: controller.signal,
    })
    await repository.enqueueOutbox(
      createActivityUploadOutboxItem(local, "import-1", 1)!
    )

    const run = executor.run()
    await started
    controller.abort()
    const error = await run.catch((value: unknown) => value)

    expect(isSyncCancellationError(error)).toBe(true)
    expect(await repository.loadOutbox()).toMatchObject([
      {
        operation: "upload",
        status: "in-flight",
        attempts: 1,
      },
    ])
    expect((await repository.loadOutbox())[0]?.lastFailure).toBeUndefined()
  })
})

describe("ActivitySyncExecutor batched downloads", () => {
  const HASHES = ["1", "2", "3", "4", "5"].map((digit) => digit.repeat(64))
  const onePage = () =>
    new Map<number, ManifestPage>([
      [
        0,
        {
          activities: HASHES.map((hash) => meta(hash)),
          deletions: [],
          cursor: 9,
          hasMore: false,
        },
      ],
    ])

  test("commits a large page to the library in bounded batches", async () => {
    const library = createActivityLibrary(
      createMemoryActivityLibraryRepository([])
    )
    const repository = createMemorySyncRepository({})
    const batchSizes: number[] = []
    library.subscribe((_, change) => batchSizes.push(change.added.length))

    const result = await createActivitySyncExecutor({
      repository,
      library,
      transport: transportFor(onePage()),
      owner: "test-executor",
      random: () => 0,
      downloadCommitActivities: 2,
    }).run()

    // Never the whole page in one commit, and nothing lost at the tail.
    expect(batchSizes).toEqual([2, 2, 1])
    expect(result.downloadedCount).toBe(5)
    expect(result.state.cursor).toBe(9)
    expect(library.getSnapshot().activities).toHaveLength(5)
    expect(
      (await repository.loadOutbox()).every(
        (item) => item.status === "complete"
      )
    ).toBe(true)
  })

  test("also commits once the waiting activities exceed the point budget", async () => {
    const library = createActivityLibrary(
      createMemoryActivityLibraryRepository([])
    )
    const batchSizes: number[] = []
    library.subscribe((_, change) => batchSizes.push(change.added.length))

    await createActivitySyncExecutor({
      repository: createMemorySyncRepository({}),
      library,
      transport: transportFor(onePage()),
      owner: "test-executor",
      random: () => 0,
      // payload() has two points, so every activity fills the budget alone.
      downloadCommitPoints: 2,
    }).run()

    expect(batchSizes).toEqual([1, 1, 1, 1, 1])
  })

  test("keeps finished batches when the page is interrupted, then resumes without re-downloading them", async () => {
    const library = createActivityLibrary(
      createMemoryActivityLibraryRepository([])
    )
    const repository = createMemorySyncRepository({})
    const controller = new AbortController()
    const downloaded: string[] = []

    const interrupted = await createActivitySyncExecutor({
      repository,
      library,
      transport: transportFor(onePage(), {
        download: async (contentHash) => {
          // The page dies while the fourth body is in flight.
          if (contentHash === HASHES[3]) {
            controller.abort()
            throw controller.signal.reason
          }
          downloaded.push(contentHash)
          return payload()
        },
      }),
      owner: "first-run",
      random: () => 0,
      signal: controller.signal,
      downloadCommitActivities: 2,
    })
      .run()
      .catch((value: unknown) => value)

    expect(isSyncCancellationError(interrupted)).toBe(true)
    // The first full batch is durable even though the page never finished;
    // the cursor has not moved, so nothing can be skipped.
    expect(
      library
        .getSnapshot()
        .activities.map(({ contentHash }) => contentHash)
        .sort()
    ).toEqual([HASHES[0], HASHES[1]])
    expect((await repository.loadState())?.cursor ?? 0).toBe(0)
    // The stored batch's rows are already finished; they are not left for a
    // page end that never comes.
    const afterInterrupt = await repository.loadOutbox()
    expect(afterInterrupt).toHaveLength(5)
    expect(
      afterInterrupt.filter((item) => item.status === "complete")
    ).toHaveLength(2)

    const resumedDownloads: string[] = []
    const resumed = await createActivitySyncExecutor({
      repository,
      library,
      transport: transportFor(onePage(), {
        download: async (contentHash) => {
          resumedDownloads.push(contentHash)
          return payload()
        },
      }),
      owner: "second-run",
      random: () => 0,
      // Leases taken by the interrupted run have expired by now.
      now: () => Date.now() + 10 * 60_000,
      downloadCommitActivities: 2,
    }).run()

    expect(resumedDownloads.sort()).toEqual([HASHES[2], HASHES[3], HASHES[4]])
    expect(resumed.state.cursor).toBe(9)
    expect(library.getSnapshot().activities).toHaveLength(5)
    // The stored batch moved the library revision, so the replay enqueued the
    // remaining downloads under new keys. The interrupted run's rows for them
    // must be retired, or the outbox reports pending work forever.
    const outbox = await repository.loadOutbox()
    expect(outbox.filter((item) => item.status !== "complete")).toEqual([])
    expect(summarizeSyncOutbox(outbox)).toMatchObject({
      pendingCount: 0,
      inFlightCount: 0,
      retryableCount: 0,
      permanentCount: 0,
    })
  })

  test("does not upload back an activity deleted elsewhere after an interrupted page stored it", async () => {
    const library = createActivityLibrary(
      createMemoryActivityLibraryRepository([])
    )
    const repository = createMemorySyncRepository({})
    const controller = new AbortController()

    await createActivitySyncExecutor({
      repository,
      library,
      transport: transportFor(onePage(), {
        download: async (contentHash) => {
          if (contentHash === HASHES[3]) {
            controller.abort()
            throw controller.signal.reason
          }
          return payload()
        },
      }),
      owner: "first-run",
      random: () => 0,
      signal: controller.signal,
      downloadCommitActivities: 2,
    })
      .run()
      .catch(() => undefined)

    // The stored batch, and only it, is on record as the server's, with the
    // cursor still 0.
    expect(await repository.loadState()).toMatchObject({
      cursor: 0,
      receivedHashes: [HASHES[0], HASHES[1]],
    })

    // Another device deletes the first activity before this one retries.
    const uploads: string[] = []
    const resumed = await createActivitySyncExecutor({
      repository,
      library,
      transport: transportFor(
        new Map<number, ManifestPage>([
          [
            0,
            {
              activities: HASHES.slice(1).map((hash) => meta(hash)),
              deletions: [{ contentHash: HASHES[0]!, deletedAt: 8 }],
              cursor: 9,
              hasMore: false,
            },
          ],
        ]),
        {
          upload: async (value) => {
            uploads.push(value.contentHash ?? "")
          },
        }
      ),
      owner: "second-run",
      random: () => 0,
      now: () => Date.now() + 10 * 60_000,
      downloadCommitActivities: 2,
    }).run()

    expect(uploads).toEqual([])
    expect(resumed.failures).toEqual([])
    expect(
      library
        .getSnapshot()
        .activities.map(({ contentHash }) => contentHash)
        .sort()
    ).toEqual(HASHES.slice(1))
    expect(resumed.state.cursor).toBe(9)
    // The record only covers an unfinished page.
    expect(resumed.state.receivedHashes).toBeUndefined()
    expect(resumed.state.serverHashes).toEqual(HASHES.slice(1))
  })

  test("records a batch's deletion as applied even if the page never finishes", async () => {
    const [kept, deleted] = [HASHES[0]!, HASHES[1]!]
    const library = createActivityLibrary(
      createMemoryActivityLibraryRepository([activity("local", deleted)])
    )
    const repository = createMemorySyncRepository({})
    // The device already shares history with the server and knows this copy.
    await repository.saveState({
      cursor: 5,
      lastSyncAt: 0,
      serverHashes: [deleted],
      receivedHashes: [deleted],
    })
    const pages = new Map<number, ManifestPage>([
      [
        5,
        {
          activities: [meta(kept)],
          deletions: [{ contentHash: deleted, deletedAt: 8 }],
          cursor: 9,
          hasMore: false,
        },
      ],
    ])
    const controller = new AbortController()

    await createActivitySyncExecutor({
      repository,
      library,
      transport: transportFor(pages, {
        // The page dies after the deletion's batch, before its final commit.
        download: async () => {
          controller.abort()
          throw controller.signal.reason
        },
      }),
      owner: "first-run",
      random: () => 0,
      signal: controller.signal,
      downloadCommitActivities: 1,
    })
      .run()
      .catch(() => undefined)

    expect(library.getSnapshot().activities).toHaveLength(0)
    const interrupted = await repository.loadState()
    expect(interrupted).toMatchObject({
      cursor: 5,
      appliedTombstones: { [deleted]: 8 },
      serverHashes: [],
    })
    expect(interrupted?.receivedHashes).toBeUndefined()

    // The user imports the same file again; the replay must upload it.
    await library.dispatch({
      type: "import",
      operationId: "reimport",
      activities: [activity("reimported", deleted)],
    })
    const uploads: string[] = []
    await createActivitySyncExecutor({
      repository,
      library,
      transport: transportFor(pages, {
        upload: async (value) => {
          uploads.push(value.contentHash ?? "")
        },
      }),
      owner: "second-run",
      random: () => 0,
      now: () => Date.now() + 10 * 60_000,
    }).run()

    expect(uploads).toEqual([deleted])
    expect(
      library
        .getSnapshot()
        .activities.map(({ contentHash }) => contentHash)
        .sort()
    ).toEqual([kept, deleted].sort())
  })

  test("does not mark a received copy's tombstone applied before its deletion finishes", async () => {
    const [first, second] = [HASHES[0]!, HASHES[1]!]
    const base = createMemoryActivityLibraryRepository([])
    const library = createActivityLibrary(base)
    const repository = createMemorySyncRepository({})
    const pages = (deletions: ManifestPage["deletions"]) =>
      new Map<number, ManifestPage>([
        [
          0,
          {
            activities: deletions.length
              ? [meta(second)]
              : [meta(first), meta(second)],
            deletions,
            cursor: 9,
            hasMore: false,
          },
        ],
      ])
    const uploads: string[] = []
    let runs = 0
    let stuck = true
    const run = (manifest: Map<number, ManifestPage>) =>
      createActivitySyncExecutor({
        repository,
        library,
        transport: transportFor(manifest, {
          download: async (contentHash) => {
            if (contentHash === second) throw new Error("body unavailable")
            return payload()
          },
          upload: async (value) => {
            uploads.push(value.contentHash ?? "")
          },
        }),
        owner: `run-${runs}`,
        random: () => 0,
        now: () => Date.now() + runs++ * 60 * 60_000,
        downloadCommitActivities: 1,
      }).run()

    // A cursor-zero page stores the first activity and is held by the second.
    await run(pages([]))
    expect(library.getSnapshot().activities).toHaveLength(1)

    // Deleted elsewhere. On the replay the deletion's effect does not finish:
    // another tab still holds its outbox row.
    const tombstoned = pages([{ contentHash: first, deletedAt: 8 }])
    const claim = repository.claimOutbox.bind(repository)
    repository.claimOutbox = async (options) => {
      const claimed = await claim(options)
      if (!stuck) return claimed
      // Its lease is taken and never completed, as if another tab held it.
      return claimed.filter((item) => item.operation !== "delete")
    }
    const held = await run(tombstoned)
    expect(held.state.cursor).toBe(0)
    expect(held.state.appliedTombstones?.[first]).toBeUndefined()

    // Once the effect can run, the copy is deleted, never uploaded back.
    stuck = false
    await run(tombstoned)
    expect(uploads).toEqual([])
    expect(library.getSnapshot().activities).toHaveLength(0)
  })

  test("holds derived work only while batches are stored, and uploads last", async () => {
    // Local activities sort between the remote ones by hash.
    const locals = ["0", "2a", "6"].map((prefix, index) =>
      activity(`local-${index}`, prefix.padEnd(64, "0"))
    )
    const library = createActivityLibrary(
      createMemoryActivityLibraryRepository(locals)
    )
    const repository = createMemorySyncRepository({})
    const events: string[] = []
    library.subscribe((_, change) => {
      if (change.added.length > 0) events.push(`store ${change.added.length}`)
    })

    const result = await createActivitySyncExecutor({
      repository,
      library,
      transport: transportFor(onePage(), {
        upload: async () => {
          events.push("upload")
        },
      }),
      owner: "test-executor",
      random: () => 0,
      downloadCommitActivities: 2,
      holdDerivedWork: () => {
        events.push("hold")
        return () => events.push("release")
      },
    }).run()

    // Everything downloaded is stored, and the hold is over, before the
    // first upload; the rate-limited uploads never run under it.
    expect(events).toEqual([
      "hold",
      "store 2",
      "store 2",
      "store 1",
      "release",
      "upload",
      "upload",
      "upload",
    ])
    expect(result.state.cursor).toBe(9)
    expect(result.failures).toEqual([])
  })

  test("releases the hold when a run is interrupted", async () => {
    const library = createActivityLibrary(
      createMemoryActivityLibraryRepository([])
    )
    const controller = new AbortController()
    let held = 0

    await createActivitySyncExecutor({
      repository: createMemorySyncRepository({}),
      library,
      transport: transportFor(onePage(), {
        download: async (contentHash) => {
          if (contentHash === HASHES[3]) {
            controller.abort()
            throw controller.signal.reason
          }
          return payload()
        },
      }),
      owner: "test-executor",
      random: () => 0,
      signal: controller.signal,
      downloadCommitActivities: 2,
      holdDerivedWork: () => {
        held++
        return () => held--
      },
    })
      .run()
      .catch(() => undefined)

    expect(held).toBe(0)
    expect(library.getSnapshot().activities).toHaveLength(2)
  })

  test.each([
    ["before", true],
    ["after", false],
  ])(
    "uploads the user's own import of a file whose download was only planned (imported %s the tombstone)",
    async (_, importFirst) => {
      const [x, y] = [HASHES[0]!, HASHES[1]!]
      const library = createActivityLibrary(
        createMemoryActivityLibraryRepository([])
      )
      const repository = createMemorySyncRepository({})
      const controller = new AbortController()
      const firstPage = new Map<number, ManifestPage>([
        [
          0,
          {
            activities: [meta(x), meta(y)],
            deletions: [],
            cursor: 9,
            hasMore: false,
          },
        ],
      ])

      // The first sync plans both downloads and dies before storing either.
      await createActivitySyncExecutor({
        repository,
        library,
        transport: transportFor(firstPage, {
          download: async () => {
            controller.abort()
            throw controller.signal.reason
          },
        }),
        owner: "first-run",
        random: () => 0,
        signal: controller.signal,
      })
        .run()
        .catch(() => undefined)
      // Nothing was stored, so nothing is on record as the server's.
      expect((await repository.loadState())?.receivedHashes).toBeUndefined()

      // X is deleted elsewhere; Y keeps failing, so the cursor stays at zero.
      const later = new Map<number, ManifestPage>([
        [
          0,
          {
            activities: [meta(y)],
            deletions: [{ contentHash: x, deletedAt: 8 }],
            cursor: 9,
            hasMore: false,
          },
        ],
      ])
      const uploads: string[] = []
      let runs = 1
      const run = () =>
        createActivitySyncExecutor({
          repository,
          library,
          transport: transportFor(later, {
            download: async () => {
              throw new Error("body unavailable")
            },
            upload: async (value) => {
              uploads.push(value.contentHash ?? "")
            },
          }),
          owner: `run-${runs}`,
          random: () => 0,
          now: () => Date.now() + runs++ * 60 * 60_000,
        }).run()

      // The user imports the file X themselves, whether before or after the
      // tombstone first reaches this device; it is theirs and must be kept.
      if (importFirst) {
        await library.dispatch({
          type: "import",
          operationId: "import",
          activities: [activity("imported", x)],
        })
      }
      const held = await run()
      expect(held.state.cursor).toBe(0)
      expect(held.state.receivedHashes).toBeUndefined()
      if (!importFirst) {
        await library.dispatch({
          type: "import",
          operationId: "import",
          activities: [activity("imported", x)],
        })
      }
      await run()
      await run()

      expect(uploads).toContain(x)
      expect(
        library.getSnapshot().activities.map(({ contentHash }) => contentHash)
      ).toEqual([x])
    }
  )

  test("retires a rejected planned row left under an old library revision", async () => {
    const local = activity("local-a", "9".repeat(64))
    const library = createActivityLibrary(
      createMemoryActivityLibraryRepository([local])
    )
    const repository = createMemorySyncRepository({})
    const stale = await repository.enqueueOutbox({
      dedupeKey: `activity:download:${HASHES[0]}:0:1`,
      operation: "download",
      payload: {
        kind: "download",
        intentId: "stale",
        contentHash: HASHES[0],
        remote: meta(HASHES[0]!),
        libraryRevision: 0,
      },
    })
    const [claimed] = await repository.claimOutbox({
      now: Date.now(),
      leaseMs: 1_000,
      owner: "old-run",
      ids: [stale.id],
      limit: 1,
    })
    await repository.failOutbox(claimed!.id, claimed!.leaseId!, {
      code: "rejected",
      message: "rejected",
      retryable: false,
      failedAt: Date.now(),
    })
    expect(summarizeSyncOutbox(await repository.loadOutbox())).toMatchObject({
      permanentCount: 1,
    })

    await createActivitySyncExecutor({
      repository,
      library,
      transport: transportFor(
        new Map([
          [
            0,
            {
              activities: [meta(local.contentHash!)],
              deletions: [],
              cursor: 3,
              hasMore: false,
            },
          ],
        ])
      ),
      owner: "test-executor",
      random: () => 0,
    }).run()

    // Nothing can retry or clear that row any more; it must not hold the
    // status on an error forever.
    expect(summarizeSyncOutbox(await repository.loadOutbox())).toMatchObject({
      permanentCount: 0,
    })
  })

  test("retires only stale planned rows, never device-originated ones", async () => {
    const local = activity("local-a", "9".repeat(64))
    const library = createActivityLibrary(
      createMemoryActivityLibraryRepository([local])
    )
    const repository = createMemorySyncRepository({})
    // A stale planned download from an older library revision ...
    const stalePlanned = await repository.enqueueOutbox({
      dedupeKey: `activity:download:${HASHES[0]}:0:1`,
      operation: "download",
      payload: {
        kind: "download",
        intentId: "stale",
        contentHash: HASHES[0],
        remote: meta(HASHES[0]!),
        libraryRevision: 0,
      },
    })
    // ... and a local deletion that is waiting for its retry time.
    const localDelete = await repository.enqueueOutbox({
      ...createActivityDeleteOutboxItem(local, "op-delete", 0)!,
      availableAt: Date.now() + 60 * 60_000,
    })

    await createActivitySyncExecutor({
      repository,
      library,
      transport: transportFor(
        new Map([
          [
            0,
            {
              activities: [meta(local.contentHash!)],
              deletions: [],
              cursor: 3,
              hasMore: false,
            },
          ],
        ])
      ),
      owner: "test-executor",
      random: () => 0,
    }).run()

    const byId = new Map(
      (await repository.loadOutbox()).map((item) => [item.id, item])
    )
    // Removed, not completed: the effect never ran.
    expect(byId.has(stalePlanned.id)).toBe(false)
    expect(byId.get(localDelete.id)?.status).toBe("pending")
  })

  test("runs an effect again when its retired key is planned a second time", async () => {
    const local = activity("local-a", "9".repeat(64))
    const library = createActivityLibrary(
      createMemoryActivityLibraryRepository([local])
    )
    const repository = createMemorySyncRepository({})
    const page = () =>
      new Map<number, ManifestPage>([
        [0, { activities: [], deletions: [], cursor: 0, hasMore: false }],
      ])
    const uploads: string[] = []
    let failUpload = true
    const run = (excludedLocalHashes: readonly string[]) =>
      createActivitySyncExecutor({
        repository,
        library,
        transport: transportFor(page(), {
          upload: async (value) => {
            if (failUpload) throw new Error("temporary network failure")
            uploads.push(value.contentHash ?? "")
          },
        }),
        excludedLocalHashes,
        owner: "test-executor",
        random: () => 0,
        now: () => Date.now() + runs++ * 60 * 60_000,
      })
        .run()
        .catch(() => undefined)
    let runs = 0

    // The upload fails and waits for a retry ...
    await run([])
    // ... the activity is excluded for one run, which retires the waiting row ...
    await run([local.contentHash!])
    // ... and is planned again under the very same key.
    failUpload = false
    const last = await run([])

    expect(uploads).toEqual([local.contentHash!])
    expect(last?.state.serverHashes).toEqual([local.contentHash!])
  })

  test("reports stored batches while the page is still running", async () => {
    const library = createActivityLibrary(
      createMemoryActivityLibraryRepository([])
    )
    const repository = createMemorySyncRepository({})
    const controller = new AbortController()
    const reported: number[] = []

    await createActivitySyncExecutor({
      repository,
      library,
      transport: transportFor(onePage(), {
        download: async (contentHash) => {
          if (contentHash === HASHES[3]) {
            controller.abort()
            throw controller.signal.reason
          }
          return payload()
        },
      }),
      owner: "test-executor",
      random: () => 0,
      signal: controller.signal,
      downloadCommitActivities: 2,
      onLibraryChange: (change) => reported.push(change.downloadedCount),
    })
      .run()
      .catch(() => undefined)

    // The run never returned a result, but the caller knows what is stored.
    expect(reported).toEqual([2])
    expect(library.getSnapshot().activities).toHaveLength(2)
  })

  test("records a batch as the server's in the same write that stores it", async () => {
    const base = createMemoryActivityLibraryRepository([])
    const library = createActivityLibrary(base)
    const repository = createMemorySyncRepository({})
    const seen: {
      before: readonly string[] | undefined
      after: readonly string[] | undefined
    }[] = []
    const commit = base.commit.bind(base)
    base.commit = async (...args) => {
      const before = (await repository.loadState())?.receivedHashes
      const result = await commit(...args)
      seen.push({
        before,
        after: (await repository.loadState())?.receivedHashes,
      })
      return result
    }

    await createActivitySyncExecutor({
      repository,
      library,
      transport: transportFor(onePage()),
      owner: "test-executor",
      random: () => 0,
      downloadCommitActivities: 2,
    }).run()

    // Never ahead of storage (a planned download is not the server's copy),
    // never behind it (a stored copy is never unmarked): the record moves
    // inside the library commit itself.
    expect(seen).toEqual([
      { before: undefined, after: HASHES.slice(0, 2) },
      { before: HASHES.slice(0, 2), after: HASHES.slice(0, 4) },
      { before: HASHES.slice(0, 4), after: HASHES },
    ])
  })

  test("leaves a copy the user imported during its download as their own", async () => {
    const [x, failing] = [HASHES[0]!, HASHES[1]!]
    const library = createActivityLibrary(
      createMemoryActivityLibraryRepository([])
    )
    const repository = createMemorySyncRepository({})
    const uploads: string[] = []
    let runs = 0
    const run = (page: ManifestPage) =>
      createActivitySyncExecutor({
        repository,
        library,
        transport: transportFor(new Map([[0, page]]), {
          download: async (contentHash) => {
            if (contentHash === failing) throw new Error("body unavailable")
            // The user imports the very same file while its body is in flight.
            await library.dispatch({
              type: "import",
              operationId: "import",
              activities: [activity("imported", x)],
            })
            return payload()
          },
          upload: async (value) => {
            uploads.push(value.contentHash ?? "")
          },
        }),
        owner: `run-${runs}`,
        random: () => 0,
        now: () => Date.now() + runs++ * 60 * 60_000,
        downloadCommitActivities: 1,
      }).run()

    const held = await run({
      activities: [meta(x), meta(failing)],
      deletions: [],
      cursor: 9,
      hasMore: false,
    })
    expect(held.state.cursor).toBe(0)
    // The download merged into the user's record; nothing was newly stored.
    expect(held.state.receivedHashes).toBeUndefined()

    // X is deleted on another device while the page is still held.
    const later: ManifestPage = {
      activities: [meta(failing)],
      deletions: [{ contentHash: x, deletedAt: 8 }],
      cursor: 9,
      hasMore: false,
    }
    await run(later)
    await run(later)

    expect(
      library.getSnapshot().activities.map(({ contentHash }) => contentHash)
    ).toEqual([x])
    expect(uploads).toContain(x)
  })

  test("keeps a downloaded copy marked when an older tombstone for it is on the page", async () => {
    const [revived, failing] = [HASHES[0]!, HASHES[1]!]
    const library = createActivityLibrary(
      createMemoryActivityLibraryRepository([])
    )
    const repository = createMemorySyncRepository({})

    const held = await createActivitySyncExecutor({
      repository,
      library,
      transport: transportFor(
        new Map<number, ManifestPage>([
          [
            0,
            {
              // Deleted once, then uploaded again: the activity record wins.
              activities: [meta(revived, 5), meta(failing)],
              deletions: [{ contentHash: revived, deletedAt: 2 }],
              cursor: 9,
              hasMore: false,
            },
          ],
        ]),
        {
          download: async (contentHash) => {
            if (contentHash === failing) throw new Error("body unavailable")
            return payload()
          },
        }
      ),
      owner: "test-executor",
      random: () => 0,
      downloadCommitActivities: 1,
    }).run()

    expect(held.state.cursor).toBe(0)
    expect(library.getSnapshot().activities).toHaveLength(1)
    expect(held.state.receivedHashes).toEqual([revived])
  })

  test("keeps a re-import made after the tombstone was applied while the cursor is held", async () => {
    const library = createActivityLibrary(
      createMemoryActivityLibraryRepository([])
    )
    const repository = createMemorySyncRepository({})
    const [first, second] = [HASHES[0]!, HASHES[1]!]
    const manifest = (deletions: ManifestPage["deletions"]) =>
      new Map<number, ManifestPage>([
        [
          0,
          {
            activities: deletions.length
              ? [meta(second)]
              : [meta(first), meta(second)],
            deletions,
            cursor: 9,
            hasMore: false,
          },
        ],
      ])
    const uploads: string[] = []
    let runs = 0
    const run = (pages: Map<number, ManifestPage>) =>
      createActivitySyncExecutor({
        repository,
        library,
        transport: transportFor(pages, {
          // The second body never arrives, so the cursor stays at zero.
          download: async (contentHash) => {
            if (contentHash === second) throw new Error("body unavailable")
            return payload()
          },
          upload: async (value) => {
            uploads.push(value.contentHash ?? "")
          },
        }),
        owner: "test-executor",
        random: () => 0,
        now: () => Date.now() + runs++ * 60 * 60_000,
        downloadCommitActivities: 1,
      }).run()

    await run(manifest([]))
    expect((await repository.loadState())?.receivedHashes).toEqual([first])

    // Deleted on another device: the tombstone is applied here.
    const tombstoned = manifest([{ contentHash: first, deletedAt: 8 }])
    const afterDelete = await run(tombstoned)
    expect(afterDelete.state.cursor).toBe(0)
    expect(library.getSnapshot().activities).toHaveLength(0)
    expect(afterDelete.state.receivedHashes).toBeUndefined()

    // The user imports the same file again; later syncs must leave it alone.
    await library.dispatch({
      type: "import",
      operationId: "reimport",
      activities: [activity("reimported", first)],
    })
    await run(tombstoned)
    await run(tombstoned)

    expect(
      library.getSnapshot().activities.map(({ contentHash }) => contentHash)
    ).toEqual([first])
    expect(uploads).toContain(first)
  })

  test("does not advance the cursor when a batch cannot be stored", async () => {
    const base = createMemoryActivityLibraryRepository([])
    const library = createActivityLibrary(base)
    const repository = createMemorySyncRepository({})
    let downloads = 0

    const error = await createActivitySyncExecutor({
      repository,
      library,
      transport: transportFor(onePage(), {
        download: async () => {
          // Storage breaks just before the first batch is committed.
          if (++downloads === 2) base.failNext(new Error("disk full"))
          return payload()
        },
      }),
      owner: "test-executor",
      random: () => 0,
      downloadCommitActivities: 2,
    })
      .run()
      .catch((value: unknown) => value)

    expect(error).toBeInstanceOf(Error)
    expect((await repository.loadState())?.cursor ?? 0).toBe(0)
  })
})
