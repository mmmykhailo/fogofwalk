/// <reference lib="webworker" />

import { computePackedUniqueDistances } from "~/lib/uniqueDistance"
import type { PackedPaths } from "~/lib/packedPaths"

export interface UniqueDistanceRequest {
  requestId: number
  /** Activity ids in chronological order; `packed` holds their geometry. */
  ids: string[]
  /** Transferred, not cloned — see `PackedPaths`. */
  packed: PackedPaths
}

export interface UniqueDistanceResponse {
  requestId: number
  distances: [string, number][]
}

self.onmessage = ({ data }: MessageEvent<UniqueDistanceRequest>) => {
  const distances = computePackedUniqueDistances(data.ids, data.packed)
  self.postMessage({
    requestId: data.requestId,
    distances: [...distances],
  } satisfies UniqueDistanceResponse)
}
