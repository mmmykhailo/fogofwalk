import { describe, expect, test } from "bun:test"
import {
  ensurePlainPatternImage,
  generatePlainPatternImage,
  PLAIN_PATTERN_IMAGE_ID,
  PLAIN_PATTERN_PIXEL_RATIO,
  PLAIN_PATTERN_TILE_SIZE,
} from "~/lib/map/plainPattern"

function alphaAt(
  image: ReturnType<typeof generatePlainPatternImage>,
  x: number,
  y: number
): number {
  return image.data[(y * image.width + x) * 4 + 3]!
}

describe("plain basemap pattern", () => {
  test("keeps the logical tile size and pixel ratio", () => {
    const image = generatePlainPatternImage()

    expect(image.width).toBe(
      PLAIN_PATTERN_TILE_SIZE * PLAIN_PATTERN_PIXEL_RATIO
    )
    expect(image.height).toBe(image.width)
    expect(image.pixelRatio).toBe(PLAIN_PATTERN_PIXEL_RATIO)
    expect(image.data).toHaveLength(image.width * image.height * 4)
  })

  test("draws one opaque dot in the centre of a transparent tile", () => {
    const image = generatePlainPatternImage()
    const centre = image.width / 2

    expect(alphaAt(image, centre, centre)).toBe(255)
    expect(alphaAt(image, centre - 1, centre - 1)).toBe(255)
    expect(alphaAt(image, 0, 0)).toBe(0)
    expect(alphaAt(image, image.width - 1, image.height - 1)).toBe(0)
    expect(alphaAt(image, centre, 0)).toBe(0)
    expect(alphaAt(image, 0, centre)).toBe(0)
  })

  test("keeps the dot small, symmetric, and clear of the tile edges", () => {
    const image = generatePlainPatternImage()
    let covered = 0
    for (let y = 0; y < image.height; y += 1) {
      for (let x = 0; x < image.width; x += 1) {
        const alpha = alphaAt(image, x, y)
        if (alpha > 0) covered += 1
        expect(alpha).toBe(alphaAt(image, image.width - 1 - x, y))
        expect(alpha).toBe(alphaAt(image, x, image.height - 1 - y))
        const isEdge =
          x === 0 || y === 0 || x === image.width - 1 || y === image.height - 1
        if (isEdge) expect(alpha).toBe(0)
      }
    }

    expect(covered).toBeGreaterThan(0)
    // The tile must stay mostly empty or the background reads as a texture.
    expect(covered / (image.width * image.height)).toBeLessThan(0.05)
  })

  test("registers the image once", () => {
    const images = new Set<string>()
    const additions: { id: string; pixelRatio: number }[] = []
    const map = {
      hasImage: (id: string) => images.has(id),
      addImage: (
        id: string,
        _image: unknown,
        options: { pixelRatio: number }
      ) => {
        images.add(id)
        additions.push({ id, pixelRatio: options.pixelRatio })
      },
    }

    ensurePlainPatternImage(map)
    ensurePlainPatternImage(map)

    expect(additions).toEqual([
      { id: PLAIN_PATTERN_IMAGE_ID, pixelRatio: PLAIN_PATTERN_PIXEL_RATIO },
    ])
  })
})
