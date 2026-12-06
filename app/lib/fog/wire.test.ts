import { describe, expect, test } from "bun:test"
import { FOG_PROTOCOL_VERSION, type FogRequest } from "./protocol"
import { decodeFogRequest, encodeFogRequest } from "./wire"

function request(overrides: Partial<FogRequest> = {}): FogRequest {
  return {
    protocolVersion: FOG_PROTOCOL_VERSION,
    requestId: "request-1",
    generation: 2,
    libraryRevision: 3,
    coverageRevision: 4,
    mode: "corridor",
    kind: "rebuild",
    activities: [
      {
        id: "single",
        name: "single.gpx",
        coordinates: [
          [14, 50],
          [14.01, 50.01],
        ],
      },
      {
        id: "split",
        name: "split.gpx",
        coordinates: [
          [1, 1],
          [2, 2],
          [3, 3],
        ],
        paths: [
          [
            [1, 1],
            [2, 2],
          ],
          [[3, 3]],
        ],
      },
      {
        id: "empty-paths",
        name: "empty-paths.gpx",
        coordinates: [
          [5, 5],
          [6, 6],
        ],
        paths: [],
      },
    ],
    ...overrides,
  }
}

describe("fog wire format", () => {
  test("sends identity and packed paths only, transferring the buffers", () => {
    const { message, transfer } = encodeFogRequest(request())

    expect(message.activities).toEqual([
      { id: "single", name: "single.gpx" },
      { id: "split", name: "split.gpx" },
      { id: "empty-paths", name: "empty-paths.gpx" },
    ])
    expect(transfer).toHaveLength(3)
    expect(transfer[0]).toBe(message.packed.activityPathOffsets.buffer)
    expect(transfer[1]).toBe(message.packed.pathPointOffsets.buffer)
    expect(transfer[2]).toBe(message.packed.coords.buffer)
    expect(message).toMatchObject({
      protocolVersion: FOG_PROTOCOL_VERSION,
      requestId: "request-1",
      generation: 2,
      libraryRevision: 3,
      coverageRevision: 4,
      mode: "corridor",
      kind: "rebuild",
    })
  })

  test("decodes to the geometry the engine read from a plain request", () => {
    const original = request()
    const decoded = decodeFogRequest(encodeFogRequest(original).message)!

    expect(decoded).not.toBeNull()
    const { activities: _a, ...originalEnvelope } = original
    const { activities, ...envelope } = decoded
    expect(envelope).toEqual(originalEnvelope)
    // `paths` wins when present and non-empty; otherwise `coordinates` is the
    // single path (pathsForActivity), exactly as readGeometry saw it.
    expect(activities.map((activity) => activity.paths)).toEqual([
      [original.activities[0]!.coordinates],
      original.activities[1]!.paths,
      [original.activities[2]!.coordinates],
    ])
  })

  test("unpacks once per activity but keeps only the latest one", () => {
    const decoded = decodeFogRequest(encodeFogRequest(request()).message)!
    const [first, second] = decoded.activities
    // Repeated reads of the same activity share one unpack.
    const firstPaths = first!.paths
    expect(first!.paths).toBe(firstPaths)
    // Reading another activity releases it, so the whole library is never
    // held unpacked; a later read of the first rebuilds equal geometry.
    expect(second!.paths).toBe(second!.paths)
    expect(first!.paths).not.toBe(firstPaths)
    expect(first!.paths).toEqual(firstPaths)
  })

  test("round-trips an append and an empty cancel", () => {
    const append = request({
      kind: "append",
      baseLibraryRevision: 1,
      baseCoverageRevision: 1,
    })
    expect(decodeFogRequest(encodeFogRequest(append).message)).toMatchObject({
      kind: "append",
      baseLibraryRevision: 1,
      baseCoverageRevision: 1,
    })

    const cancel = request({ kind: "cancel", activities: [] })
    expect(decodeFogRequest(encodeFogRequest(cancel).message)).toMatchObject({
      kind: "cancel",
      activities: [],
    })
  })

  test("rejects malformed wire messages", () => {
    const { message } = encodeFogRequest(request())

    expect(decodeFogRequest(null)).toBeNull()
    // An unpacked plain request is no longer accepted on the wire.
    expect(decodeFogRequest(request())).toBeNull()
    expect(
      decodeFogRequest({ ...message, activities: message.activities.slice(1) })
    ).toBeNull()
    expect(
      decodeFogRequest({
        ...message,
        activities: [{ id: "", name: "x" }, ...message.activities.slice(1)],
      })
    ).toBeNull()
    expect(decodeFogRequest({ ...message, protocolVersion: 0 })).toBeNull()
    expect(decodeFogRequest({ ...message, mode: "nope" })).toBeNull()
    expect(
      decodeFogRequest({ ...message, kind: "append" /* no base revisions */ })
    ).toBeNull()
  })
})
