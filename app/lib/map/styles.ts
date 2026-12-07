import type { StyleSpecification } from "maplibre-gl"
import { MAP_STYLE_URL } from "~/constants/fog"
import { PLAIN_BACKGROUND_COLOR } from "~/lib/map/plainPattern"
import type { MapMode } from "~/types/activities"

export const SATELLITE_STYLE: StyleSpecification = {
  version: 8,
  sources: {
    "esri-satellite": {
      type: "raster",
      tiles: [
        "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
      ],
      tileSize: 256,
      maxzoom: 19,
      attribution:
        "Tiles &copy; Esri &mdash; Source: Esri, i-cubed, USDA, USGS, AEX, GeoEye, Getmapping, Aerogrid, IGN, IGP, UPR-EGP, and the GIS User Community",
    },
  },
  layers: [
    { id: "esri-satellite-layer", type: "raster", source: "esri-satellite" },
  ],
}

export const PLAIN_BACKGROUND_LAYER_ID = "plain-background-layer"

/**
 * Featureless basemap: no terrain, roads, or labels, and no network requests.
 * `setupMapLayers` adds the repeating dot pattern on top of this solid colour.
 */
export const PLAIN_STYLE: StyleSpecification = {
  version: 8,
  sources: {},
  layers: [
    {
      id: PLAIN_BACKGROUND_LAYER_ID,
      type: "background",
      paint: { "background-color": PLAIN_BACKGROUND_COLOR },
    },
  ],
}

export function styleForMapMode(mode: MapMode): string | StyleSpecification {
  if (mode === "relief") return SATELLITE_STYLE
  if (mode === "plain") return PLAIN_STYLE
  return MAP_STYLE_URL
}
