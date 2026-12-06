import {
  featureCollection,
  lineString,
  multiLineString,
  point,
} from "@turf/helpers"
import { pathsForActivity } from "~shared/activityContract"
import type {
  ActivityCoords,
  ActivityPaths,
  ParsedActivity,
} from "~/types/activities"
import type { SavedPoint } from "~shared/saved-points"
import { savedPointMarkerImageId } from "~/lib/map/savedPointMarkerImages"
import { ACTIVITY_DISPLAY_SIMPLIFY_TOLERANCE } from "~/constants/fog"

const displayLineCache = new WeakMap<ActivityCoords, ActivityCoords>()

/**
 * Display lines by activity id, valid while the content hash and point counts
 * match. Library commits deep-clone every activity, so the per-array WeakMap
 * alone would re-simplify the whole library on each import. `contentHash` is
 * derived from the canonical geometry, so an unchanged hash means unchanged
 * paths. Pruned by `retainDisplayLines`.
 */
const displayPathsById = new Map<
  string,
  { contentHash: string; pointCounts: string; paths: ActivityPaths }
>()

function coordinateAt(
  line: ActivityCoords,
  index: number,
  axis: 0 | 1
): number {
  const point = line[index] as unknown
  const value = Array.isArray(point) ? point[axis] : undefined
  return typeof value === "number" ? value : NaN
}

/**
 * Douglas–Peucker over the line's indices with sub-metre tolerance.
 *
 * Recorded tracks are often sampled every second (Apple Health exports are),
 * so a few hundred activities reach millions of points. MapLibre keeps the
 * whole GeoJSON plus its tile index in a worker, and at full density that alone
 * can push iOS past its per-tab memory limit. At this tolerance the line is
 * indistinguishable from the original even at the source's maximum zoom.
 */
export function simplifyDisplayLine(
  coordinates: ActivityCoords,
  tolerance = ACTIVITY_DISPLAY_SIMPLIFY_TOLERANCE
): ActivityCoords {
  const n = coordinates.length
  if (n <= 2) return coordinates
  const keep = new Uint8Array(n)
  keep[0] = 1
  keep[n - 1] = 1
  const sqTolerance = tolerance * tolerance
  const stack: number[] = [0, n - 1]
  while (stack.length > 0) {
    const last = stack.pop()!
    const first = stack.pop()!
    const ax = coordinateAt(coordinates, first, 0)
    const ay = coordinateAt(coordinates, first, 1)
    const dx = coordinateAt(coordinates, last, 0) - ax
    const dy = coordinateAt(coordinates, last, 1) - ay
    const lengthSq = dx * dx + dy * dy
    if (!Number.isFinite(lengthSq)) {
      // A malformed endpoint gives no baseline: keep the span as recorded
      // rather than collapse it.
      keep.fill(1, first, last + 1)
      continue
    }
    let maxSq = sqTolerance
    let index = -1
    for (let i = first + 1; i < last; i++) {
      // A malformed interior point measures NaN and is dropped.
      let ex = coordinateAt(coordinates, i, 0) - ax
      let ey = coordinateAt(coordinates, i, 1) - ay
      if (lengthSq > 0) {
        const t = Math.max(0, Math.min(1, (ex * dx + ey * dy) / lengthSq))
        ex -= t * dx
        ey -= t * dy
      }
      const sq = ex * ex + ey * ey
      if (sq > maxSq) {
        maxSq = sq
        index = i
      }
    }
    if (index !== -1) {
      keep[index] = 1
      if (index - first > 1) stack.push(first, index)
      if (last - index > 1) stack.push(index, last)
    }
  }
  const simplified: ActivityCoords = []
  for (let i = 0; i < n; i++) if (keep[i]) simplified.push(coordinates[i])
  return simplified
}

/** Cached per path array: the collection is rebuilt on every fog update. */
function displayLine(coordinates: ActivityCoords): ActivityCoords {
  let line = displayLineCache.get(coordinates)
  if (!line) {
    line = simplifyDisplayLine(coordinates)
    displayLineCache.set(coordinates, line)
  }
  return line
}

type DisplayActivity = Pick<
  ParsedActivity,
  "id" | "name" | "coordinates" | "paths" | "contentHash"
>

function displayPaths(activity: DisplayActivity): ActivityPaths {
  const paths = pathsForActivity(activity)
  const { contentHash } = activity
  if (!contentHash) return paths.map(displayLine)
  const pointCounts = paths.map((path) => path.length).join(",")
  const cached = displayPathsById.get(activity.id)
  if (
    cached &&
    cached.contentHash === contentHash &&
    cached.pointCounts === pointCounts
  ) {
    return cached.paths
  }
  const display = paths.map(displayLine)
  displayPathsById.set(activity.id, {
    contentHash,
    pointCounts,
    paths: display,
  })
  return display
}

/**
 * Drop cached display lines for activities that are gone or changed. Call
 * with the complete library whenever its membership or geometry changes.
 */
export function retainDisplayLines(
  activities: readonly Pick<ParsedActivity, "id" | "contentHash">[]
): void {
  const live = new Map(
    activities.map((activity) => [activity.id, activity.contentHash])
  )
  for (const [id, cached] of displayPathsById) {
    if (live.get(id) !== cached.contentHash) displayPathsById.delete(id)
  }
}

export function activitiesFeatureCollection(
  activities: DisplayActivity[]
): GeoJSON.FeatureCollection<
  GeoJSON.LineString | GeoJSON.MultiLineString,
  { name: string; id: string }
> {
  const features: Array<
    GeoJSON.Feature<
      GeoJSON.LineString | GeoJSON.MultiLineString,
      { name: string; id: string }
    >
  > = []
  for (const activity of activities) {
    // Each path is simplified on its own, so disconnected paths stay apart.
    const paths = displayPaths(activity)
    const properties = { name: activity.name, id: activity.id }
    features.push(
      paths.length === 1
        ? lineString(paths[0]!, properties)
        : multiLineString(paths, properties)
    )
  }
  return featureCollection(features)
}

export function lapFeatureCollection(
  input: ActivityCoords | null
): GeoJSON.FeatureCollection<GeoJSON.LineString | GeoJSON.MultiLineString>
export function lapFeatureCollection(
  input: ActivityPaths | null
): GeoJSON.FeatureCollection<GeoJSON.LineString | GeoJSON.MultiLineString>
export function lapFeatureCollection(
  input: ActivityCoords | ActivityPaths | null
): GeoJSON.FeatureCollection<GeoJSON.LineString | GeoJSON.MultiLineString> {
  if (!input || input.length === 0) return featureCollection([])
  const paths = Array.isArray(input[0]?.[0])
    ? (input as ActivityPaths)
    : [input as ActivityCoords]
  const renderablePaths = paths.filter((path) => path.length >= 2)
  if (renderablePaths.length === 0) return featureCollection([])
  const geometry =
    renderablePaths.length === 1
      ? lineString(renderablePaths[0]!)
      : multiLineString(renderablePaths)
  return featureCollection([geometry] as Array<
    GeoJSON.Feature<GeoJSON.LineString | GeoJSON.MultiLineString>
  >)
}

export function savedPointsFeatureCollection(savedPoints: SavedPoint[]) {
  return featureCollection(
    savedPoints.map((savedPoint) =>
      point([savedPoint.lng, savedPoint.lat], {
        id: savedPoint.id,
        name: savedPoint.name,
        markerImage: savedPointMarkerImageId(savedPoint.color),
        stackOrder:
          Number.isFinite(savedPoint.createdAt) && savedPoint.createdAt >= 0
            ? savedPoint.createdAt
            : 0,
      })
    )
  )
}
