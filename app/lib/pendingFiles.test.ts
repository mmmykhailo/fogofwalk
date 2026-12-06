import { describe, expect, test } from "bun:test"
import {
  PENDING_FILES_TTL_MS,
  stagePendingFiles,
  takePendingFiles,
} from "./pendingFiles"

describe("pending files", () => {
  test("hands the original File objects over exactly once", () => {
    const files = [new File(["a"], "a.gpx"), new File(["b"], "b.fit")]
    const token = stagePendingFiles(files)

    const taken = takePendingFiles(token)
    expect(taken).toHaveLength(2)
    expect(taken[0]).toBe(files[0])
    expect(taken[1]).toBe(files[1])
    expect(takePendingFiles(token)).toEqual([])
  })

  test("keeps concurrent stagings separate", () => {
    const first = stagePendingFiles([new File(["a"], "a.gpx")])
    const second = stagePendingFiles([new File(["b"], "b.gpx")])
    expect(first).not.toBe(second)
    expect(takePendingFiles(second).map((f) => f.name)).toEqual(["b.gpx"])
    expect(takePendingFiles(first).map((f) => f.name)).toEqual(["a.gpx"])
  })

  test("accepts a FileList-like iterable", () => {
    const token = stagePendingFiles(new Set([new File(["a"], "a.gpx")]))
    expect(takePendingFiles(token)).toHaveLength(1)
  })

  test("drops stagings that were never claimed once they expire", () => {
    const start = 1_000_000
    const fresh = stagePendingFiles([new File(["a"], "a.gpx")], start)
    const stale = stagePendingFiles([new File(["b"], "b.gpx")], start)
    // The fresh token is claimed in time; the stale one is abandoned.
    expect(takePendingFiles(fresh)).toHaveLength(1)
    const later = stagePendingFiles(
      [new File(["c"], "c.gpx")],
      start + PENDING_FILES_TTL_MS + 1
    )
    expect(takePendingFiles(stale)).toEqual([])
    expect(takePendingFiles(later)).toHaveLength(1)
  })

  test("keeps a staging that is still within its lifetime", () => {
    const start = 2_000_000
    const pending = stagePendingFiles([new File(["a"], "a.gpx")], start)
    const other = stagePendingFiles(
      [new File(["b"], "b.gpx")],
      start + PENDING_FILES_TTL_MS
    )
    expect(takePendingFiles(pending)).toHaveLength(1)
    expect(takePendingFiles(other)).toHaveLength(1)
  })

  test("yields nothing for missing or unknown tokens", () => {
    expect(takePendingFiles(null)).toEqual([])
    expect(takePendingFiles("not-a-token")).toEqual([])
    expect(takePendingFiles(new File([""], "x"))).toEqual([])
  })
})
