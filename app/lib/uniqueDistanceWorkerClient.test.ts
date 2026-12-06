import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import type { ParsedActivity } from "~/types/activities"
import type {
  UniqueDistanceRequest,
  UniqueDistanceResponse,
} from "~/workers/uniqueDistanceWorker"
import { computeUniqueDistancesInWorker } from "./uniqueDistanceWorkerClient"

/** Records what the client posts and replies the way the real worker would. */
class FakeWorker {
  static posted: { message: UniqueDistanceRequest; transfer: unknown[] }[] = []
  static failNextPost = false
  onmessage: ((event: MessageEvent<UniqueDistanceResponse>) => void) | null =
    null
  onerror: ((event: ErrorEvent) => void) | null = null

  postMessage(message: UniqueDistanceRequest, transfer: unknown[] = []) {
    if (FakeWorker.failNextPost) {
      FakeWorker.failNextPost = false
      throw new Error("DataCloneError")
    }
    FakeWorker.posted.push({ message, transfer })
    const distances = message.ids.map(
      (id, index) => [id, index + 0.5] as [string, number]
    )
    queueMicrotask(() =>
      this.onmessage?.({
        data: { requestId: message.requestId, distances },
      } as MessageEvent<UniqueDistanceResponse>)
    )
  }

  terminate() {}
}

const originalWorker = globalThis.Worker
beforeAll(() => {
  globalThis.Worker = FakeWorker as unknown as typeof Worker
})
afterAll(() => {
  globalThis.Worker = originalWorker
})

function activity(
  id: string,
  geometry: Pick<ParsedActivity, "coordinates" | "paths">
): ParsedActivity {
  return { id, ...geometry } as ParsedActivity
}

describe("computeUniqueDistancesInWorker", () => {
  test("posts ids with transferred packed paths and maps the reply", async () => {
    const single = activity("single", {
      coordinates: [
        [14, 50],
        [14.1, 50.1],
      ],
    })
    const split = activity("split", {
      coordinates: [
        [15, 51],
        [15.1, 51.1],
        [16, 52],
      ],
      paths: [
        [
          [15, 51],
          [15.1, 51.1],
        ],
        [[16, 52]],
      ],
    })

    const result = await computeUniqueDistancesInWorker([single, split])

    expect([...result]).toEqual([
      ["single", 0.5],
      ["split", 1.5],
    ])
    const { message, transfer } = FakeWorker.posted.at(-1)!
    // Only ids and the packed buffers cross: no nested point arrays.
    expect(Object.keys(message).sort()).toEqual(["ids", "packed", "requestId"])
    expect(message.ids).toEqual(["single", "split"])
    expect([...message.packed.activityPathOffsets]).toEqual([0, 1, 3])
    expect([...message.packed.pathPointOffsets]).toEqual([0, 2, 4, 5])
    expect(transfer).toHaveLength(3)
    expect(transfer[0]).toBe(message.packed.activityPathOffsets.buffer)
    expect(transfer[1]).toBe(message.packed.pathPointOffsets.buffer)
    expect(transfer[2]).toBe(message.packed.coords.buffer)
    // Packing copies: the activities keep their own geometry.
    expect(split.paths).toHaveLength(2)
  })

  test("rejects when posting fails and keeps serving later requests", async () => {
    const line = activity("line", {
      coordinates: [
        [14, 50],
        [14.1, 50.1],
      ],
    })
    FakeWorker.failNextPost = true
    await expect(computeUniqueDistancesInWorker([line])).rejects.toThrow(
      "DataCloneError"
    )
    expect([...(await computeUniqueDistancesInWorker([line]))]).toEqual([
      ["line", 0.5],
    ])
  })

  test("skips the worker for an empty library", async () => {
    const before = FakeWorker.posted.length
    expect(await computeUniqueDistancesInWorker([])).toEqual(new Map())
    expect(FakeWorker.posted).toHaveLength(before)
  })
})
