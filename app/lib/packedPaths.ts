import type { ActivityCoords, ActivityPaths } from "~shared/activities"

/**
 * A batch of activity geometries flattened into transferable typed arrays.
 *
 * Structured-cloning `[lng, lat][][]` into a worker serialises and then
 * re-allocates one small array per point. For a large library (millions of 1 Hz
 * points) that costs hundreds of megabytes on both sides of the boundary, which
 * is enough to get the page killed on iOS. These buffers are transferred
 * instead: zero-copy, three allocations in total.
 *
 * Activity `a` owns paths `activityPathOffsets[a]` (inclusive) to
 * `activityPathOffsets[a + 1]` (exclusive). Path `p` owns points
 * `pathPointOffsets[p]` to `pathPointOffsets[p + 1]`. Point `i` is
 * `coords[2i]` (longitude), `coords[2i + 1]` (latitude). Path boundaries are
 * preserved exactly, including empty paths, so disconnected paths are never
 * joined.
 */
export interface PackedPaths {
  activityPathOffsets: Uint32Array
  pathPointOffsets: Uint32Array
  coords: Float64Array
}

export function packPaths(activities: readonly ActivityPaths[]): PackedPaths {
  let pathCount = 0
  let pointCount = 0
  for (const paths of activities) {
    pathCount += paths.length
    for (const path of paths) pointCount += path.length
  }

  const activityPathOffsets = new Uint32Array(activities.length + 1)
  const pathPointOffsets = new Uint32Array(pathCount + 1)
  const coords = new Float64Array(pointCount * 2)
  let path = 0
  let point = 0
  for (let a = 0; a < activities.length; a++) {
    activityPathOffsets[a] = path
    for (const line of activities[a]!) {
      pathPointOffsets[path++] = point
      for (const value of line) {
        // A typed array would coerce `null` to 0, turning a malformed point
        // into a valid one at null island. NaN stays invalid downstream, where
        // the engine drops it, so one bad point never aborts the whole batch.
        const [lng, lat] = Array.isArray(value) ? value : []
        coords[point * 2] = typeof lng === "number" ? lng : NaN
        coords[point * 2 + 1] = typeof lat === "number" ? lat : NaN
        point++
      }
    }
  }
  activityPathOffsets[activities.length] = path
  pathPointOffsets[pathCount] = point
  return { activityPathOffsets, pathPointOffsets, coords }
}

/** Number of activities in a packed batch. */
export function packedActivityCount(packed: PackedPaths): number {
  return packed.activityPathOffsets.length - 1
}

/** Rebuild one activity's paths. Only that activity's arrays are allocated. */
export function unpackActivityPaths(
  packed: PackedPaths,
  activityIndex: number
): ActivityPaths {
  const { activityPathOffsets, pathPointOffsets, coords } = packed
  const firstPath = activityPathOffsets[activityIndex]!
  const endPath = activityPathOffsets[activityIndex + 1]!
  const paths: ActivityPaths = new Array(endPath - firstPath)
  for (let p = firstPath; p < endPath; p++) {
    const start = pathPointOffsets[p]!
    const end = pathPointOffsets[p + 1]!
    const line: ActivityCoords = new Array(end - start)
    for (let i = start; i < end; i++) {
      line[i - start] = [coords[i * 2]!, coords[i * 2 + 1]!]
    }
    paths[p - firstPath] = line
  }
  return paths
}

/** The buffers to pass as `postMessage` transferables. */
export function packedPathsTransferables(packed: PackedPaths): Transferable[] {
  return [
    packed.activityPathOffsets.buffer,
    packed.pathPointOffsets.buffer,
    packed.coords.buffer,
  ] as Transferable[]
}

function isMonotonicFrom0(offsets: Uint32Array, last: number): boolean {
  if (offsets.length === 0 || offsets[0] !== 0) return false
  for (let i = 1; i < offsets.length; i++) {
    if (offsets[i]! < offsets[i - 1]!) return false
  }
  return offsets[offsets.length - 1] === last
}

/**
 * Structural check for data received from another thread, so a malformed
 * message cannot make `unpackActivityPaths` read out of range.
 */
export function isPackedPaths(
  value: unknown,
  activityCount: number
): value is PackedPaths {
  if (!value || typeof value !== "object") return false
  const packed = value as Partial<PackedPaths>
  if (
    !(packed.activityPathOffsets instanceof Uint32Array) ||
    !(packed.pathPointOffsets instanceof Uint32Array) ||
    !(packed.coords instanceof Float64Array)
  ) {
    return false
  }
  return (
    packed.activityPathOffsets.length === activityCount + 1 &&
    packed.coords.length % 2 === 0 &&
    isMonotonicFrom0(
      packed.activityPathOffsets,
      packed.pathPointOffsets.length - 1
    ) &&
    isMonotonicFrom0(packed.pathPointOffsets, packed.coords.length / 2)
  )
}
