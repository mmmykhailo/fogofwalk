export const PLAIN_BACKGROUND_COLOR = "#e9e6dc"
export const PLAIN_PATTERN_IMAGE_ID = "plain-pattern"
export const PLAIN_PATTERN_PIXEL_RATIO = 2
/** Logical size (px) of one repeating tile: one dot per tile. */
export const PLAIN_PATTERN_TILE_SIZE = 24

const PLAIN_PATTERN_DOT_RADIUS = 1.35
const PLAIN_PATTERN_DOT_RGB = [118, 112, 96] as const
const SUPERSAMPLE_SIZE = 4

export interface PlainPatternImage {
  width: number
  height: number
  data: Uint8ClampedArray
  pixelRatio: number
}

interface PlainPatternImageMap {
  hasImage: (id: string) => boolean
  addImage: (
    id: string,
    image: { width: number; height: number; data: Uint8ClampedArray },
    options: { pixelRatio: number }
  ) => unknown
}

/**
 * Generates a transparent tile with one antialiased dot in its centre, without
 * relying on browser canvas APIs. The plain basemap repeats it so panning and
 * zooming stay perceptible on an otherwise featureless background.
 */
export function generatePlainPatternImage(): PlainPatternImage {
  const width = PLAIN_PATTERN_TILE_SIZE * PLAIN_PATTERN_PIXEL_RATIO
  const height = width
  const data = new Uint8ClampedArray(width * height * 4)
  const sampleStep = 1 / SUPERSAMPLE_SIZE
  const sampleCount = SUPERSAMPLE_SIZE * SUPERSAMPLE_SIZE

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let covered = 0
      for (let sampleY = 0; sampleY < SUPERSAMPLE_SIZE; sampleY += 1) {
        for (let sampleX = 0; sampleX < SUPERSAMPLE_SIZE; sampleX += 1) {
          const logicalX =
            (x + (sampleX + 0.5) * sampleStep) / PLAIN_PATTERN_PIXEL_RATIO -
            PLAIN_PATTERN_TILE_SIZE / 2
          const logicalY =
            (y + (sampleY + 0.5) * sampleStep) / PLAIN_PATTERN_PIXEL_RATIO -
            PLAIN_PATTERN_TILE_SIZE / 2
          if (Math.hypot(logicalX, logicalY) <= PLAIN_PATTERN_DOT_RADIUS) {
            covered += 1
          }
        }
      }
      if (covered === 0) continue

      const offset = (y * width + x) * 4
      data[offset] = PLAIN_PATTERN_DOT_RGB[0]
      data[offset + 1] = PLAIN_PATTERN_DOT_RGB[1]
      data[offset + 2] = PLAIN_PATTERN_DOT_RGB[2]
      data[offset + 3] = Math.round((covered / sampleCount) * 255)
    }
  }

  return { width, height, data, pixelRatio: PLAIN_PATTERN_PIXEL_RATIO }
}

export function ensurePlainPatternImage(map: PlainPatternImageMap): void {
  if (map.hasImage(PLAIN_PATTERN_IMAGE_ID)) return

  const image = generatePlainPatternImage()
  map.addImage(
    PLAIN_PATTERN_IMAGE_ID,
    { width: image.width, height: image.height, data: image.data },
    { pixelRatio: image.pixelRatio }
  )
}
