import { describe, expect, test } from "bun:test"
import { haversineKm } from "./stats"
import { packPaths } from "./packedPaths"
import {
  computePackedUniqueDistances,
  computePerActivityUniqueDistances,
  type UniqueDistanceActivity,
} from "./uniqueDistance"

const GRID_SCALE = 1000

function referenceImplementation(
  activities: UniqueDistanceActivity[]
): Map<string, number> {
  const explored = new Set<string>()
  const result = new Map<string, number>()

  for (const activity of activities) {
    let uniqueKm = 0
    const paths =
      activity.paths ?? (activity.coordinates ? [activity.coordinates] : [])
    for (const coordinates of paths) {
      for (let i = 1; i < coordinates.length; i++) {
        const [lng1, lat1] = coordinates[i - 1]!
        const [lng2, lat2] = coordinates[i]!
        const cx = Math.round(((lng1 + lng2) / 2) * GRID_SCALE)
        const cy = Math.round(((lat1 + lat2) / 2) * GRID_SCALE)
        if (!explored.has(`${cx},${cy}`)) {
          uniqueKm += haversineKm(lng1, lat1, lng2, lat2)
        }
      }
    }

    for (const coordinates of paths) {
      for (let i = 1; i < coordinates.length; i++) {
        const [lng1, lat1] = coordinates[i - 1]!
        const [lng2, lat2] = coordinates[i]!
        const cx = Math.round(((lng1 + lng2) / 2) * GRID_SCALE)
        const cy = Math.round(((lat1 + lat2) / 2) * GRID_SCALE)
        for (let dx = -1; dx <= 1; dx++) {
          for (let dy = -1; dy <= 1; dy++) {
            explored.add(`${cx + dx},${cy + dy}`)
          }
        }
      }
    }
    result.set(activity.id, uniqueKm)
  }

  return result
}

describe("computePerActivityUniqueDistances", () => {
  test("matches the expanded string-grid algorithm", () => {
    const activities: UniqueDistanceActivity[] = [
      {
        id: "first",
        coordinates: [
          [14.4, 50.08],
          [14.401, 50.081],
          [14.402, 50.082],
          [14.404, 50.083],
        ],
      },
      {
        id: "overlapping",
        coordinates: [
          [14.4005, 50.0805],
          [14.4015, 50.0815],
          [14.406, 50.084],
        ],
      },
      {
        id: "new-ground",
        coordinates: [
          [-122.42, 37.77],
          [-122.421, 37.771],
        ],
      },
    ]

    expect([...computePerActivityUniqueDistances(activities)]).toEqual([
      ...referenceImplementation(activities),
    ])
  })

  test("does not let segments overlap other segments in the same activity", () => {
    const activity: UniqueDistanceActivity = {
      id: "dense",
      coordinates: [
        [14.4, 50.08],
        [14.40001, 50.08001],
        [14.40002, 50.08002],
      ],
    }

    const result = computePerActivityUniqueDistances([activity])
    const expected =
      haversineKm(14.4, 50.08, 14.40001, 50.08001) +
      haversineKm(14.40001, 50.08001, 14.40002, 50.08002)
    expect(result.get("dense")).toBeCloseTo(expected, 12)
  })

  test("[I-037] does not invent a segment between disconnected paths", () => {
    const paths: [number, number][][] = [
      [
        [0, 0],
        [0.001, 0],
      ],
      [
        [1, 1],
        [1.001, 1],
      ],
    ]
    const result = computePerActivityUniqueDistances([
      { id: "disconnected", paths },
    ])
    const expected = haversineKm(0, 0, 0.001, 0) + haversineKm(1, 1, 1.001, 1)
    expect(result.get("disconnected")).toBeCloseTo(expected, 12)
  })
})

describe("computePackedUniqueDistances", () => {
  test("reads each activity and path from its own offset range", () => {
    // Different lengths, an empty activity, a one-point path and a split
    // activity: an off-by-one would join the end of one range to the start of
    // the next and add a bogus segment.
    const activities: UniqueDistanceActivity[] = [
      {
        id: "split",
        paths: [
          [
            [14.4, 50.08],
            [14.41, 50.09],
          ],
          [[20, 20]],
          [
            [14.43, 50.1],
            [14.44, 50.11],
          ],
        ],
      },
      { id: "empty", paths: [] },
      {
        id: "far-away",
        coordinates: [
          [-122.42, 37.77],
          [-122.421, 37.771],
          [-122.43, 37.78],
        ],
      },
      {
        id: "revisit",
        paths: [
          [
            [14.4, 50.08],
            [14.41, 50.09],
          ],
        ],
      },
    ]

    const result = computePackedUniqueDistances(
      activities.map((activity) => activity.id),
      packPaths(
        activities.map((activity) =>
          activity.paths && activity.paths.length > 0
            ? activity.paths
            : activity.coordinates
              ? [activity.coordinates]
              : []
        )
      )
    )

    expect([...result]).toEqual([...referenceImplementation(activities)])
    expect(result.get("empty")).toBe(0)
    expect(result.get("revisit")).toBe(0)
  })
})
