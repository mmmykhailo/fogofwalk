import { describe, expect, test } from "bun:test"
import type { ActivityPaths } from "~shared/activities"
import {
  isPackedPaths,
  packPaths,
  packedActivityCount,
  packedPathsTransferables,
  unpackActivityPaths,
} from "./packedPaths"

const activities: ActivityPaths[] = [
  [
    [
      [14, 50],
      [14.5, 50.5],
    ],
  ],
  // Two disconnected paths, one of them empty: boundaries must survive.
  [
    [
      [1, 2],
      [3, 4],
      [5, 6],
    ],
    [],
  ],
  [],
  [[[-1.25, 3.5]]],
]

describe("packed paths", () => {
  test("round-trips every activity with its path boundaries", () => {
    const packed = packPaths(activities)

    expect(packedActivityCount(packed)).toBe(4)
    expect([...packed.activityPathOffsets]).toEqual([0, 1, 3, 3, 4])
    expect([...packed.pathPointOffsets]).toEqual([0, 2, 5, 5, 6])
    expect(activities.map((_, i) => unpackActivityPaths(packed, i))).toEqual(
      activities
    )
  })

  test("turns non-numeric coordinates into NaN instead of 0", () => {
    const packed = packPaths([
      [
        [
          [null as unknown as number, 50],
          [14, undefined as unknown as number],
        ],
      ],
    ])
    const [[first, second]] = unpackActivityPaths(packed, 0)
    expect(first![0]).toBeNaN()
    expect(first![1]).toBe(50)
    expect(second![1]).toBeNaN()
  })

  test("packs a non-array point as NaN instead of throwing", () => {
    const packed = packPaths([
      [[[14, 50], null as unknown as [number, number], [15, 51]]],
    ])
    const [[first, missing, last]] = unpackActivityPaths(packed, 0)
    expect(first).toEqual([14, 50])
    expect(missing![0]).toBeNaN()
    expect(missing![1]).toBeNaN()
    expect(last).toEqual([15, 51])
  })

  test("lists exactly its own buffers as transferables", () => {
    const packed = packPaths(activities)
    expect(packedPathsTransferables(packed)).toEqual([
      packed.activityPathOffsets.buffer,
      packed.pathPointOffsets.buffer,
      packed.coords.buffer,
    ])
  })

  test("validates structure before anything is unpacked", () => {
    const packed = packPaths(activities)
    expect(isPackedPaths(packed, 4)).toBe(true)
    expect(isPackedPaths(packed, 3)).toBe(false)
    expect(isPackedPaths(null, 0)).toBe(false)
    expect(
      isPackedPaths(
        { ...packed, coords: Array.from(packed.coords) } as unknown,
        4
      )
    ).toBe(false)
    // An offset past the end would make unpacking read out of range.
    expect(
      isPackedPaths(
        { ...packed, pathPointOffsets: new Uint32Array([0, 2, 5, 5, 99]) },
        4
      )
    ).toBe(false)
    expect(
      isPackedPaths(
        { ...packed, activityPathOffsets: new Uint32Array([0, 3, 1, 3, 4]) },
        4
      )
    ).toBe(false)
  })
})
