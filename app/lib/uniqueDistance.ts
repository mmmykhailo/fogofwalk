import { haversineKm } from "~/lib/stats"
import type { ActivityCoords, ActivityPaths } from "~shared/activities"
import { packPaths, type PackedPaths } from "~/lib/packedPaths"

// 0.001° ≈ 111 m per cell, matching FOG_CLEAR_RADIUS_METERS = 100 m.
const GRID_SCALE = 1000
// Includes the one-cell neighbourhood just outside the valid coordinate range.
const MIN_GRID_X = -180_001
const MIN_GRID_Y = -90_001
const GRID_HEIGHT = 180_003

export interface UniqueDistanceActivity {
  id: string
  /** Legacy one-path projection. */
  coordinates?: ActivityCoords
  /** Canonical geometry; paths must never be joined to one another. */
  paths?: ActivityPaths
}

export function pathsForUniqueDistance(
  activity: UniqueDistanceActivity
): ActivityPaths {
  return activity.paths && activity.paths.length > 0
    ? activity.paths
    : activity.coordinates
      ? [activity.coordinates]
      : []
}

/** Packs a grid coordinate into a collision-free integer below Number.MAX_SAFE_INTEGER. */
function cellKey(x: number, y: number): number {
  return (x - MIN_GRID_X) * GRID_HEIGHT + (y - MIN_GRID_Y)
}

/**
 * Computes unique distance for chronologically sorted activities.
 *
 * Only activity centre cells are retained. Looking for any previously explored
 * centre in the current cell's 3×3 neighbourhood is equivalent to expanding
 * every old centre into nine string keys, while using one numeric key per cell.
 */
export function computePerActivityUniqueDistances(
  activities: UniqueDistanceActivity[]
): Map<string, number> {
  return computePackedUniqueDistances(
    activities.map((activity) => activity.id),
    packPaths(activities.map(pathsForUniqueDistance))
  )
}

/** Same as `computePerActivityUniqueDistances`, over a packed batch. */
export function computePackedUniqueDistances(
  ids: readonly string[],
  { activityPathOffsets, pathPointOffsets, coords }: PackedPaths
): Map<string, number> {
  const exploredCentres = new Set<number>()
  const result = new Map<string, number>()

  for (let a = 0; a < ids.length; a++) {
    let activityUniqueKm = 0
    const activityCentres = new Set<number>()
    const endPath = activityPathOffsets[a + 1]!
    // Segments never span two paths: each path is walked on its own.
    for (let p = activityPathOffsets[a]!; p < endPath; p++) {
      const endPoint = pathPointOffsets[p + 1]!
      for (let i = pathPointOffsets[p]! + 1; i < endPoint; i++) {
        const lng1 = coords[(i - 1) * 2]!
        const lat1 = coords[(i - 1) * 2 + 1]!
        const lng2 = coords[i * 2]!
        const lat2 = coords[i * 2 + 1]!
        const cx = Math.round(((lng1 + lng2) / 2) * GRID_SCALE)
        const cy = Math.round(((lat1 + lat2) / 2) * GRID_SCALE)
        activityCentres.add(cellKey(cx, cy))

        let wasExplored = false
        for (let dx = -1; dx <= 1 && !wasExplored; dx++) {
          for (let dy = -1; dy <= 1; dy++) {
            if (exploredCentres.has(cellKey(cx + dx, cy + dy))) {
              wasExplored = true
              break
            }
          }
        }

        if (!wasExplored) {
          activityUniqueKm += haversineKm(lng1, lat1, lng2, lat2)
        }
      }
    }

    for (const key of activityCentres) exploredCentres.add(key)
    result.set(ids[a]!, activityUniqueKm)
  }

  return result
}
