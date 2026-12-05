import { afterAll, describe, expect, test } from "bun:test"
import {
  FOG_PROTOCOL_VERSION,
  type FogReply,
  type FogRequest,
} from "~/lib/fog/protocol"
import { encodeFogRequest } from "~/lib/fog/wire"

/**
 * Runs the real fog worker. The main-thread tests only show that requests are
 * packed; this shows the worker reads each activity back from its own slice.
 */
const worker = new Worker(new URL("./fogWorker.ts", import.meta.url), {
  type: "module",
})
afterAll(() => worker.terminate())

function run(request: FogRequest): Promise<FogReply[]> {
  const received: FogReply[] = []
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no DONE")), 20_000)
    worker.onmessage = ({ data }: MessageEvent<FogReply>) => {
      received.push(data)
      if (data.type === "DONE" && data.requestId === request.requestId) {
        clearTimeout(timer)
        resolve(received)
      }
    }
    const { message, transfer } = encodeFogRequest(request)
    worker.postMessage(message, transfer)
  })
}

function ringContains(ring: GeoJSON.Position[], [x, y]: [number, number]) {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]!
    const [xj, yj] = ring[j]!
    if (
      yi! > y !== yj! > y &&
      x < ((xj! - xi!) * (y - yi!)) / (yj! - yi!) + xi!
    ) {
      inside = !inside
    }
  }
  return inside
}

/** Outer rings of the positive explored mask. */
function exploredRings(snapshot: FogReply & { type: "DONE" }) {
  return snapshot.snapshot!.geometry.features.flatMap((feature) =>
    feature.geometry.type === "Polygon"
      ? [feature.geometry.coordinates[0]!]
      : feature.geometry.coordinates.map((polygon) => polygon[0]!)
  )
}

describe("fog worker", () => {
  test("clears each packed activity, and each path, at its own location", async () => {
    // Far apart and of different shapes: reading the wrong slice would clear
    // the wrong place, and joining paths would clear the gap between them.
    const prague: [number, number][] = [
      [14.4, 50.08],
      [14.405, 50.081],
      [14.41, 50.082],
    ]
    const sfNorth: [number, number][] = [
      [-122.42, 37.8],
      [-122.415, 37.802],
    ]
    const sfSouth: [number, number][] = [
      [-122.42, 37.7],
      [-122.415, 37.702],
    ]

    const replies = await run({
      protocolVersion: FOG_PROTOCOL_VERSION,
      requestId: "rebuild-1",
      generation: 1,
      libraryRevision: 1,
      coverageRevision: 1,
      mode: "corridor",
      kind: "rebuild",
      activities: [
        { id: "prague", name: "prague.gpx", coordinates: prague },
        {
          id: "sf",
          name: "sf.gpx",
          coordinates: [...sfNorth, ...sfSouth],
          paths: [sfNorth, sfSouth],
        },
      ],
    })

    expect(replies.filter((reply) => reply.type === "ERROR")).toEqual([])
    const done = replies.at(-1) as FogReply & { type: "DONE" }
    expect(done.snapshot).toMatchObject({
      completeness: "complete",
      diagnostics: { processed: 2, total: 2 },
    })

    const rings = exploredRings(done)
    for (const point of [prague[1]!, sfNorth[0]!, sfSouth[0]!]) {
      expect(rings.some((ring) => ringContains(ring, point))).toBe(true)
    }
    // ~10 km between the two San Francisco paths: never cleared.
    expect(rings.some((ring) => ringContains(ring, [-122.42, 37.75]))).toBe(
      false
    )
  })

  test("rejects an unpacked request instead of reading it", async () => {
    const request = {
      protocolVersion: FOG_PROTOCOL_VERSION,
      requestId: "plain-1",
      generation: 2,
      libraryRevision: 2,
      coverageRevision: 2,
      mode: "corridor",
      kind: "rebuild",
      activities: [
        {
          id: "a",
          name: "a.gpx",
          coordinates: [
            [1, 1],
            [2, 2],
          ],
        },
      ],
    }
    const received: FogReply[] = []
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no DONE")), 10_000)
      worker.onmessage = ({ data }: MessageEvent<FogReply>) => {
        received.push(data)
        if (data.type === "DONE") {
          clearTimeout(timer)
          resolve()
        }
      }
      worker.postMessage(request)
    })
    expect(received).toEqual([
      expect.objectContaining({ type: "ERROR", fatal: true }),
      expect.objectContaining({ type: "DONE", snapshot: null }),
    ])
  })
})
