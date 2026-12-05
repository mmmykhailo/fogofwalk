import { createUuid } from "~/lib/uuid"

/**
 * Hands selected files to a route action without putting them in its FormData.
 *
 * A fetcher submission becomes a `Request` whose body the action reads back with
 * `request.formData()`. WebKit implements that by encoding every file into one
 * multipart body and decoding it into fresh in-memory blobs, so importing a few
 * hundred tracks briefly holds the whole selection (hundreds of MB) in the page
 * on top of the parse — enough to get it killed on iOS. Files staged here stay
 * the original, disk-backed `File` objects; only a token crosses the request.
 */
const pendingFiles = new Map<string, File[]>()

/** Stage files for the next action and return the token to submit instead. */
export function stagePendingFiles(files: Iterable<File>): string {
  const token = createUuid()
  pendingFiles.set(token, Array.from(files))
  return token
}

/** Claim staged files exactly once. Unknown or reused tokens yield none. */
export function takePendingFiles(token: unknown): File[] {
  if (typeof token !== "string") return []
  const files = pendingFiles.get(token) ?? []
  pendingFiles.delete(token)
  return files
}
