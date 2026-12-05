import { afterAll, describe, expect, test } from "bun:test"
import { packPaths, packedPathsTransferables } from "~/lib/packedPaths"
import {
  computePerActivityUniqueDistances,
  type UniqueDistanceActivity,
} from "~/lib/uniqueDistance"
import type {
  UniqueDistanceRequest,
  UniqueDistanceResponse,
} from "./uniqueDistanceWorker"

const worker = new Worker(
  new URL("./uniqueDistanceWorker.ts", import.meta.url),
  { type: "module" }
)
afterAll(() => worker.terminate())

describe("unique-distance worker", () => {
  test("computes from a transferred packed batch", async () => {
    const activities: UniqueDistanceActivity[] = [
      {
        id: "first",
        paths: [
          [
            [14.4, 50.08],
            [14.41, 50.09],
          ],
          [
            [14.42, 50.1],
            [14.43, 50.11],
          ],
        ],
      },
      {
        id: "overlap",
        paths: [
          [
            [14.4, 50.08],
            [14.41, 50.09],
          ],
        ],
      },
      { id: "single", paths: [[[0, 0]]] },
    ]
    const expected = computePerActivityUniqueDistances(activities)
    const packed = packPaths(activities.map((activity) => activity.paths!))

    const response = await new Promise<UniqueDistanceResponse>(
      (resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("no reply")), 10_000)
        worker.onmessage = ({ data }: MessageEvent<UniqueDistanceResponse>) => {
          clearTimeout(timer)
          resolve(data)
        }
        worker.postMessage(
          {
            requestId: 7,
            ids: activities.map((activity) => activity.id),
            packed,
          } satisfies UniqueDistanceRequest,
          packedPathsTransferables(packed)
        )
      }
    )

    expect(response.requestId).toBe(7)
    expect(response.distances).toEqual([...expected])
    expect(expected.get("first")).toBeGreaterThan(0)
    expect(expected.get("overlap")).toBe(0)
  })
})
