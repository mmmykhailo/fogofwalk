import { describe, expect, test } from "bun:test"
import {
  activitiesFeatureCollection,
  lapFeatureCollection,
  retainDisplayLines,
  savedPointsFeatureCollection,
  simplifyDisplayLine,
} from "~/lib/map/geojson"
import { savedPointMarkerImageId } from "~/lib/map/savedPointMarkerImages"

describe("map GeoJSON builders", () => {
  test("builds activity features with stable selection properties", () => {
    const result = activitiesFeatureCollection([
      {
        id: "activity-1",
        name: "Morning ride",
        coordinates: [
          [14, 50],
          [15, 51],
        ],
      },
    ])

    expect(result.features).toHaveLength(1)
    expect(result.features[0].properties).toEqual({
      id: "activity-1",
      name: "Morning ride",
    })
    expect(result.features[0].geometry.coordinates).toEqual([
      [14, 50],
      [15, 51],
    ])
  })

  test("[I-037] emits disconnected activity paths as one MultiLineString", () => {
    const result = activitiesFeatureCollection([
      {
        id: "activity-1",
        name: "Two segments",
        coordinates: [
          [14, 50],
          [14.01, 50.01],
          [15, 51],
          [15.01, 51.01],
        ],
        paths: [
          [
            [14, 50],
            [14.01, 50.01],
          ],
          [
            [15, 51],
            [15.01, 51.01],
          ],
        ],
      },
    ])

    expect(result.features[0]?.geometry.type).toBe("MultiLineString")
    expect(result.features[0]?.geometry.coordinates).toEqual([
      [
        [14, 50],
        [14.01, 50.01],
      ],
      [
        [15, 51],
        [15.01, 51.01],
      ],
    ])
  })

  test("renders simplified, cached lines without touching the activity", () => {
    // A 1 Hz-style straight track: 100 collinear points plus a real corner.
    const coordinates: [number, number][] = [
      ...Array.from(
        { length: 100 },
        (_, i) => [14 + i * 0.00001, 50] as [number, number]
      ),
      [14.00099, 50.001],
    ]
    const original = structuredClone(coordinates)
    const activity = { id: "dense", name: "dense.gpx", coordinates }

    const first = activitiesFeatureCollection([activity])
    const rendered = (first.features[0]!.geometry as GeoJSON.LineString)
      .coordinates
    expect(rendered).toEqual([
      [14, 50],
      [14.00099, 50],
      [14.00099, 50.001],
    ])
    // Render-only: fog, stats, hashing, laps and storage keep every point.
    expect(coordinates).toEqual(original)

    // Rebuilding the collection (every fog update) reuses the same line.
    const second = activitiesFeatureCollection([activity])
    expect(
      (second.features[0]!.geometry as GeoJSON.LineString).coordinates
    ).toBe(rendered)
  })

  test("simplifies each disconnected path on its own", () => {
    const dense = (y: number) =>
      Array.from({ length: 50 }, (_, i) => [i * 0.00001, y] as [number, number])
    const north = dense(0)
    const south = dense(1)
    const result = activitiesFeatureCollection([
      {
        id: "split",
        name: "split.gpx",
        coordinates: [...north, ...south],
        paths: [north, south],
      },
    ])
    // Two separate lines, each reduced to its own endpoints: never one line
    // bridging the gap between the paths.
    expect(result.features[0]!.geometry).toEqual({
      type: "MultiLineString",
      coordinates: [
        [north[0]!, north.at(-1)!],
        [south[0]!, south.at(-1)!],
      ],
    })
  })

  test("reuses display lines across library clones until content changes", () => {
    const dense = Array.from(
      { length: 50 },
      (_, i) => [14 + i * 0.00001, 50] as [number, number]
    )
    const activity = {
      id: "cached",
      name: "cached.gpx",
      contentHash: "hash-1",
      coordinates: dense,
    }
    const lineOf = (
      collection: ReturnType<typeof activitiesFeatureCollection>
    ) => (collection.features[0]!.geometry as GeoJSON.LineString).coordinates

    const first = lineOf(activitiesFeatureCollection([activity]))
    // A library commit deep-clones every activity: same id and hash, new arrays.
    expect(
      lineOf(activitiesFeatureCollection([structuredClone(activity)]))
    ).toBe(first)

    // Changed content is simplified again.
    const moved = {
      ...activity,
      contentHash: "hash-2",
      coordinates: dense.map(
        ([lng, lat]) => [lng, lat + 1] as [number, number]
      ),
    }
    const movedLine = lineOf(activitiesFeatureCollection([moved]))
    expect(movedLine).not.toBe(first)
    expect(movedLine[0]).toEqual([14, 51])

    // Pruned once the activity leaves the library.
    retainDisplayLines([])
    expect(
      lineOf(activitiesFeatureCollection([structuredClone(moved)]))
    ).not.toBe(movedLine)
  })

  test("tolerates malformed points instead of throwing", () => {
    const line = [[0, 0], null, [0.000005, 0], [0.001, 0]] as unknown as [
      number,
      number,
    ][]
    // A malformed interior point is dropped like any redundant point.
    expect(simplifyDisplayLine(line)).toEqual([
      [0, 0],
      [0.001, 0],
    ])
    // A malformed endpoint leaves no baseline, so the span is kept as is.
    const badEnd = [[0, 0], [0.000001, 0], null] as unknown as [
      number,
      number,
    ][]
    expect(simplifyDisplayLine(badEnd)).toEqual(badEnd)
  })

  test("keeps deviations larger than the display tolerance", () => {
    const corner: [number, number][] = [
      [0, 0],
      [0.001, 0.0001],
      [0.002, 0],
    ]
    expect(simplifyDisplayLine(corner)).toEqual(corner)
    expect(simplifyDisplayLine([[0, 0]])).toEqual([[0, 0]])
    expect(simplifyDisplayLine([])).toEqual([])
  })

  test("omits an invalid lap and emits a usable lap", () => {
    expect(lapFeatureCollection([[[14, 50]]]).features).toEqual([])
    expect(
      lapFeatureCollection([
        [
          [14, 50],
          [15, 51],
        ],
      ]).features
    ).toHaveLength(1)
  })

  test("emits a disconnected lap as one MultiLineString", () => {
    const result = lapFeatureCollection([
      [
        [14, 50],
        [14.01, 50.01],
      ],
      [
        [15, 51],
        [15.01, 51.01],
      ],
    ])

    expect(result.features[0]?.geometry.type).toBe("MultiLineString")
  })

  test("emits one marker feature with stable image and creation properties", () => {
    const result = savedPointsFeatureCollection([
      {
        id: "point-1",
        name: "Viewpoint",
        description: null,
        color: "blue",
        lng: 14,
        lat: 50,
        isPublic: false,
        createdAt: 1,
        updatedAt: 1,
      },
    ])

    expect(result.features).toHaveLength(1)
    expect(result.features[0]?.properties).toEqual({
      id: "point-1",
      name: "Viewpoint",
      markerImage: savedPointMarkerImageId("blue"),
      stackOrder: 1,
    })
  })

  test("preserves source order while encoding creation priority", () => {
    const points = [
      {
        id: "newer",
        name: "Newer",
        description: null,
        color: "green" as const,
        lng: 14,
        lat: 50,
        isPublic: false,
        createdAt: 200,
        updatedAt: 200,
      },
      {
        id: "older",
        name: "Older",
        description: null,
        color: "red" as const,
        lng: 14.001,
        lat: 50.001,
        isPublic: false,
        createdAt: 100,
        updatedAt: 300,
      },
    ]
    const original = structuredClone(points)

    const result = savedPointsFeatureCollection(points)

    expect(result.features.map((feature) => feature.properties?.id)).toEqual([
      "newer",
      "older",
    ])
    expect(
      result.features.map((feature) => feature.properties?.stackOrder)
    ).toEqual([200, 100])
    expect(points).toEqual(original)
  })

  test("falls back to zero for malformed creation timestamps", () => {
    const result = savedPointsFeatureCollection([
      {
        id: "invalid",
        name: "Invalid timestamp",
        description: null,
        color: "blue",
        lng: 14,
        lat: 50,
        isPublic: false,
        createdAt: Number.NaN,
        updatedAt: 1,
      } as never,
    ])

    expect(result.features[0]?.properties?.stackOrder).toBe(0)
  })

  test("keeps the maximum saved-point source at one feature per point", () => {
    const points = Array.from({ length: 5_000 }, (_, index) => ({
      id: `point-${index}`,
      name: `Point ${index}`,
      description: null,
      color: "blue" as const,
      lng: 14,
      lat: 50,
      isPublic: false,
      createdAt: index,
      updatedAt: index,
    }))

    expect(savedPointsFeatureCollection(points).features).toHaveLength(5_000)
  })
})
