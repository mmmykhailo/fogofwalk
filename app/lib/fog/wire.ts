import { pathsForActivity } from "~shared/activityContract"
import type { FogWorkerActivity } from "~/types/activities"
import {
  isPackedPaths,
  packPaths,
  packedPathsTransferables,
  unpackActivityPaths,
  type PackedPaths,
} from "~/lib/packedPaths"
import { isFogRequest, type FogRequest } from "./protocol"

/**
 * The structured-clone form of a `FogRequest`.
 *
 * Activity geometry travels as one transferred `PackedPaths` batch instead of
 * nested `[lng, lat]` arrays. A full-library rebuild otherwise serialises and
 * re-allocates every point of every activity, which on a large 1 Hz library is
 * enough to get the page killed on iOS. Activity `i` of `activities` is packed
 * activity `i`.
 */
export interface FogWireRequest extends Omit<FogRequest, "activities"> {
  activities: Pick<FogWorkerActivity, "id" | "name">[]
  packed: PackedPaths
}

/** Encode a request for `postMessage`, with the buffers to transfer. */
export function encodeFogRequest(request: FogRequest): {
  message: FogWireRequest
  transfer: Transferable[]
} {
  // `pathsForActivity` is exactly the geometry the engine reads: `paths` when
  // present and non-empty, otherwise the single `coordinates` path.
  const packed = packPaths(request.activities.map(pathsForActivity))
  const { activities, ...envelope } = request
  return {
    message: {
      ...envelope,
      activities: activities.map(({ id, name }) => ({ id, name })),
      packed,
    },
    transfer: packedPathsTransferables(packed),
  }
}

function hasActivityIdentity(
  value: unknown
): value is Pick<FogWorkerActivity, "id" | "name"> {
  if (!value || typeof value !== "object") return false
  const candidate = value as Partial<FogWorkerActivity>
  return (
    typeof candidate.id === "string" &&
    candidate.id.length > 0 &&
    typeof candidate.name === "string"
  )
}

/**
 * Validate and decode a wire request inside the worker, or return null.
 *
 * Each activity's `paths` is unpacked lazily, when the engine reads it, so only
 * one activity's nested arrays exist at a time instead of the whole library.
 */
export function decodeFogRequest(value: unknown): FogRequest | null {
  if (!value || typeof value !== "object") return null
  const wire = value as Partial<FogWireRequest>
  const { activities, packed, ...envelope } = wire
  if (
    !Array.isArray(activities) ||
    !activities.every(hasActivityIdentity) ||
    !isPackedPaths(packed, activities.length) ||
    !isFogRequest({ ...envelope, activities: [] })
  ) {
    return null
  }

  return {
    ...(envelope as Omit<FogRequest, "activities">),
    activities: activities.map(({ id, name }, index) => {
      const activity = { id, name, coordinates: [] } as FogWorkerActivity
      Object.defineProperty(activity, "paths", {
        enumerable: true,
        get: () => unpackActivityPaths(packed, index),
      })
      return activity
    }),
  }
}
