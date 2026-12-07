import type maplibregl from "maplibre-gl"
import {
  ACTIVITY_COLOR,
  ACTIVITY_HIT_WIDTH,
  ACTIVITY_OPACITY_DEFAULT,
  ACTIVITY_WIDTH_DEFAULT,
  LAP_HIGHLIGHT_WIDTH,
} from "~/constants/fog"
import { mapStore, worldFogGeoJSON } from "~/lib/mapStore"
import { activitiesFeatureCollection } from "~/lib/map/geojson"
import { createFogMaskLayer } from "~/lib/map/fogMaskLayer"
import { ensureSavedPointMarkerImages } from "~/lib/map/savedPointMarkerImages"
import { ensureTrailLayers, removeTrailLayers } from "~/lib/map/trails/layers"
import {
  ensurePlainPatternImage,
  PLAIN_PATTERN_IMAGE_ID,
} from "~/lib/map/plainPattern"
import { ORDERED_TRAIL_LAYER_IDS } from "~/constants/trails"
import type { MapMode } from "~/types/activities"

export const MAP_SOURCE_IDS = {
  fog: "fog-source",
  activities: "activities-source",
  savedPoints: "saved-points-source",
  lap: "lap-source",
} as const

export const MAP_LAYER_IDS = {
  fog: "fog-layer",
  activities: "activities-layer",
  activityHit: "activities-hit-layer",
  savedPointMarker: "saved-points-marker-layer",
  savedPointHit: "saved-points-hit-layer",
  lap: "lap-layer",
  plainPattern: "plain-pattern-layer",
} as const

export const SAVED_POINT_LAYER_IDS = [
  MAP_LAYER_IDS.savedPointMarker,
  MAP_LAYER_IDS.savedPointHit,
] as const

export interface MapLayerSetupOptions {
  showTrails: boolean
}

export function setupMapLayers(
  map: maplibregl.Map,
  mode: MapMode,
  options: MapLayerSetupOptions
): void {
  if (mode === "relief" && map.getLayer(MAP_LAYER_IDS.fog)) {
    map.removeLayer(MAP_LAYER_IDS.fog)
  }

  if (mode === "relief") {
    if (!map.getSource("terrain-source")) {
      map.addSource("terrain-source", {
        type: "raster-dem",
        tiles: [
          "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png",
        ],
        encoding: "terrarium",
        tileSize: 256,
        maxzoom: 14,
      })
    }
    map.setTerrain({ source: "terrain-source", exaggeration: 2.5 })
  }

  // A diffed `setStyle` keeps the custom fog layer but appends the new basemap
  // layers above it. Lift it back over the basemap before anything is inserted
  // relative to it.
  if (mode !== "relief" && map.getLayer(MAP_LAYER_IDS.fog)) {
    map.moveLayer(
      MAP_LAYER_IDS.fog,
      map.getLayer(MAP_LAYER_IDS.activities)
        ? MAP_LAYER_IDS.activities
        : undefined
    )
  }

  if (mode === "plain") {
    ensurePlainPatternImage(map)
    if (!map.getLayer(MAP_LAYER_IDS.plainPattern)) {
      // Keep the pattern directly above the solid background, below any
      // custom layer that survived a WebGL context restoration.
      const beforeId = [
        ...ORDERED_TRAIL_LAYER_IDS,
        MAP_LAYER_IDS.fog,
        MAP_LAYER_IDS.activities,
      ].find((id) => map.getLayer(id))
      map.addLayer(
        {
          id: MAP_LAYER_IDS.plainPattern,
          type: "background",
          paint: { "background-pattern": PLAIN_PATTERN_IMAGE_ID },
        },
        beforeId
      )
    }
  }

  if (options.showTrails) {
    ensureTrailLayers(map)
  } else {
    removeTrailLayers(map)
  }

  if (mode !== "relief") {
    if (!map.getLayer(MAP_LAYER_IDS.fog)) {
      const beforeId = map.getLayer(MAP_LAYER_IDS.activities)
        ? MAP_LAYER_IDS.activities
        : undefined
      map.addLayer(
        createFogMaskLayer(mapStore.fogData ?? worldFogGeoJSON()),
        beforeId
      )
    }
  }

  if (!map.getSource(MAP_SOURCE_IDS.activities)) {
    map.addSource(MAP_SOURCE_IDS.activities, {
      type: "geojson",
      data: activitiesFeatureCollection(mapStore.activities),
    })
  }
  if (!map.getLayer(MAP_LAYER_IDS.activities)) {
    map.addLayer({
      id: MAP_LAYER_IDS.activities,
      type: "line",
      source: MAP_SOURCE_IDS.activities,
      layout: {
        "line-join": "round",
        "line-cap": "round",
        visibility: "visible",
      },
      paint: {
        "line-color": ACTIVITY_COLOR,
        "line-width": ACTIVITY_WIDTH_DEFAULT,
        "line-opacity": ACTIVITY_OPACITY_DEFAULT,
      },
    })
  }

  if (!map.getSource(MAP_SOURCE_IDS.savedPoints)) {
    map.addSource(MAP_SOURCE_IDS.savedPoints, {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
    })
  }
  ensureSavedPointMarkerImages(map)
  if (!map.getLayer(MAP_LAYER_IDS.savedPointMarker)) {
    map.addLayer({
      id: MAP_LAYER_IDS.savedPointMarker,
      type: "symbol",
      source: MAP_SOURCE_IDS.savedPoints,
      layout: {
        "icon-image": ["get", "markerImage"],
        "icon-allow-overlap": true,
        "icon-ignore-placement": true,
        "icon-pitch-alignment": "viewport",
        "icon-rotation-alignment": "viewport",
        "symbol-sort-key": ["get", "stackOrder"],
        "symbol-z-order": "source",
      },
    })
  }
  // Kept as a source layer (rather than a DOM marker) so taps have a forgiving
  // target without making the visible point itself oversized.
  if (!map.getLayer(MAP_LAYER_IDS.savedPointHit)) {
    map.addLayer({
      id: MAP_LAYER_IDS.savedPointHit,
      type: "circle",
      source: MAP_SOURCE_IDS.savedPoints,
      layout: { "circle-sort-key": ["get", "stackOrder"] },
      paint: {
        "circle-radius": 22,
        "circle-color": "#000",
        "circle-opacity": 0,
      },
    })
  }
  // Invisible wide line for hit-testing only — the visible line stays thin.
  if (!map.getLayer(MAP_LAYER_IDS.activityHit)) {
    map.addLayer({
      id: MAP_LAYER_IDS.activityHit,
      type: "line",
      source: MAP_SOURCE_IDS.activities,
      layout: {
        "line-join": "round",
        "line-cap": "round",
        visibility: "visible",
      },
      paint: {
        "line-color": ACTIVITY_COLOR,
        "line-width": ACTIVITY_HIT_WIDTH,
        "line-opacity": 0,
      },
    })
  }

  if (!map.getSource(MAP_SOURCE_IDS.lap)) {
    map.addSource(MAP_SOURCE_IDS.lap, {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
    })
  }
  if (!map.getLayer(MAP_LAYER_IDS.lap)) {
    map.addLayer({
      id: MAP_LAYER_IDS.lap,
      type: "line",
      source: MAP_SOURCE_IDS.lap,
      layout: {
        "line-join": "round",
        "line-cap": "round",
        visibility: "visible",
      },
      paint: {
        "line-color": ACTIVITY_COLOR,
        "line-width": LAP_HIGHLIGHT_WIDTH,
        "line-opacity": 1,
      },
    })
  }
}
