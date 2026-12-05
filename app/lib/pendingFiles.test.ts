import { describe, expect, test } from "bun:test"
import { stagePendingFiles, takePendingFiles } from "./pendingFiles"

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

  test("yields nothing for missing or unknown tokens", () => {
    expect(takePendingFiles(null)).toEqual([])
    expect(takePendingFiles("not-a-token")).toEqual([])
    expect(takePendingFiles(new File([""], "x"))).toEqual([])
  })
})
