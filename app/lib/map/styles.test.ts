import { describe, expect, test } from "bun:test"
import { MAP_STYLE_URL } from "~/constants/fog"
import { PLAIN_BACKGROUND_COLOR } from "~/lib/map/plainPattern"
import {
  PLAIN_BACKGROUND_LAYER_ID,
  PLAIN_STYLE,
  SATELLITE_STYLE,
  styleForMapMode,
} from "~/lib/map/styles"

describe("map styles", () => {
  test("maps every map mode to its style", () => {
    expect(styleForMapMode("flat")).toBe(MAP_STYLE_URL)
    expect(styleForMapMode("relief")).toBe(SATELLITE_STYLE)
    expect(styleForMapMode("plain")).toBe(PLAIN_STYLE)
  })

  test("keeps the plain style free of sources, glyphs, and sprites", () => {
    expect(PLAIN_STYLE.sources).toEqual({})
    expect(PLAIN_STYLE.glyphs).toBeUndefined()
    expect(PLAIN_STYLE.sprite).toBeUndefined()
    expect(PLAIN_STYLE.layers).toEqual([
      {
        id: PLAIN_BACKGROUND_LAYER_ID,
        type: "background",
        paint: { "background-color": PLAIN_BACKGROUND_COLOR },
      },
    ])
  })
})
