# Fog processing and client data

This is the detailed companion to [AGENTS.md](../AGENTS.md). It documents invariants that are easy to break while changing the map, parsers, persistence, photos, laps, or offline support.

The current pipeline is split across `app/lib/activities/`, `app/lib/fog/`,
`app/lib/map/`, and their colocated unit tests. Browser-level regressions live
in `e2e/specs/activity-progress.spec.ts`, `fog-worker.spec.ts`,
`fog-visual.spec.ts`, `paths.spec.ts`, and the map interaction specs below it.

## Processing pipeline

The bounded parser pool in `app/lib/activities/import/service.ts` parses files
on the main thread, normalizes and hashes each activity, and commits the
accepted batch once through `ActivityLibrary`. The committed revision is then
projected to `app/workers/fogWorker.ts`. Its engine simplifies each activity at
`ACTIVITY_SIMPLIFY_TOLERANCE`, buffers it, reports request-local progress, and
emits an updated positive explored-mask collection at most every 300 ms.
`useFogWorkerBridge` validates current revisioned snapshots and writes them to
the fog custom layer, which supplies the surrounding world stencil.

### GPS reliability cleaning

GPX and FIT imports run through the version-5 GPS reliability cleaner in
`app/lib/activities/gpsAnomalies.ts` before statistics, sun phase, FIT laps,
normalization, hashing, persistence, or worker projection. It processes each
original GPX segment independently and keeps point trust, edge drawability, and
fragment confidence as separate decisions. The forward scanner has candidate,
trusted, and excursion states: temporal boundaries retain disconnected
endpoints, returning excursions are removed, and a post-jump candidate becomes
a new disconnected path only after four internally reliable edges and five
points. A short run bounded by unsafe edges is resolved as an isolated fix or
untrusted island rather than allowing a bad point to survive between gaps.

Edge evidence keeps every applicable code, including recording gaps, spatial
jumps, impossible speed, and optional recorded-speed mismatch. Point evidence
uses the hard accuracy limit and a bounded local horizontal-accuracy baseline;
missing or malformed GPX/FIT sensor fields remain unknown and fall back to
coordinate and timestamp evidence. Long stationary runs are summarized in
bounded chunks, merged only across reliable boundaries, and evaluated with
duration, geometry, coordinate speed, and sufficiently covered device-speed
evidence. Removal ranges are sorted and merged before counts and diagnostics
are emitted, so a source point is retained or removed once and examples remain
coordinate-free and bounded.

A long positive timestamp interval creates a path boundary and retains both
endpoints; the cleaner never interpolates a tunnel or pause. Invalid
coordinates, inaccurate fixes, local jumps, impossible-speed excursions, and
stationary GPS drift are removed when they can be identified. No routing
service, road snapping, interpolation, or synthesized coordinate is used.

The stored `paths` and aligned `pathTimestamps` are the single cleaned source
of spatial truth. Laps, map GeoJSON, fog input, unique distance, sharing, and
photo matching must preserve those boundaries and must not flatten them into a
drawable bridge. Activity statistics are geometry-derived except that a FIT
session's device-recorded `total_distance` replaces the aggregate distance and
its pace/speed derivatives when it is within 10% of the cleaned coordinate
distance. This keeps strict anomaly removal from discarding reliable distance
accumulated by the recording device; unique distance and elevation-profile
positions remain geometry-derived. Cleaner diagnostics contain scalar evidence
and exact bounded counts only; they do not log coordinates or source records.

Cleaning is import-time behavior. Activities already stored locally or
downloaded from sync are not rewritten or rehashed automatically. To apply the
new policy to an existing activity, remove it and import the original GPX/FIT
file again; remove the old copy first to avoid duplicate visible tracks and
server identities.

There are two distinct simplification tolerances. `ACTIVITY_SIMPLIFY_TOLERANCE` (0.0005, about 55 m) applies before buffering; `SIMPLIFY_TOLERANCE` (0.0001, about 11 m) applies to emitted fog. Swapping them visibly degrades the fog boundary or wastes a large vertex budget.

Corridor mode clears only the buffered route. Fill mode indexes intersecting
activity buffers and performs Turf unions in normalized Web Mercator, then
strips inner rings. A merged component is unprojected only as a temporary copy
for pre-commit render validation; the projected merged component remains the
accumulator source of truth. Final emission independently unprojects the
accumulator components, simplifies them with `SIMPLIFY_TOLERANCE`, and
validates them again. This lets closed loops clear their interiors without
constructing a world-minus-route polygon.

The previous world-minus-mask representation had a confirmed MapLibre failure
mode: `geojson-vt` could clip a long route-shaped interior ring against source
tile bounds and Earcut could emit overlapping triangles. The current custom
positive-mask layer avoids that inverse topology. Do not reintroduce the
world-minus-route polygon or treat `maxzoom` freezing and source-option tuning
as production fixes.

This final emission stage is deliberately separate from input simplification
and never mutates the worker accumulator. Each feature is checked for finite
bounded coordinates,
closed non-zero-area rings, topology, and independent feature, vertex, and
serialized-byte limits. The validator reports `valid`, `invalid`,
`budget_exceeded`, or `cancelled`; a work-budget result is not treated as proof
that the geometry is invalid.

Validation and aggregation are feature-local. If one explored component cannot
be validated or exceeds a technical budget, it is omitted while unrelated
validated components remain visible. The resulting snapshot is `partial`, is
not a cache or append base, and is not written as a complete cache. Only a
complete snapshot with a current library/mode/algorithm identity can seed an
append or be cached.

Input normalization retains exact coded event counts and only a bounded set of
redacted examples. Duplicate coalescing and antimeridian splitting are
coverage-neutral informational events; dropped points/paths, input budgets,
validation failures, and geometry fallbacks are coverage-reduced outcomes.
The UI reads these coded counters rather than the bounded example-array length,
so a normal complete run with thousands of duplicate GPS points stays quiet.

Every worker envelope carries a protocol version, request id, and generation
(`runId`); progress and snapshot messages also carry the library revision,
coverage revision, and fog mode. Use the projection helpers in
`app/lib/mapStore.ts`; low-level calls to
`startFogRun()` are only for abandoning existing work and must be followed
immediately by `postToFogWorker({ type: "RESET" })`. Additions normally append
to a compatible complete base. The coordinator coalesces newer committed
snapshots, forces a rebuild when the base is missing or partial, rejects stale
replies, and permits one worker-recovery rebuild. The worker yields a macrotask
between activities and serializes jobs.

Import progress is a batch snapshot over the bounded parser pool: parsing and save progress share one compact stage panel with downstream fog-worker progress. Parsing and save bars remain file-based: each selected file has its own lifecycle stage, each determinate bar uses the immutable number of selected files, and a rejected, failed, or cancelled file settles every displayed stage it can no longer reach. `completedFiles` counts files whose local reading, parsing, normalization, validation, and hashing preparation has ended; an accepted file then waits at `Waiting to save` until the one ordered durable library commit starts. Fog progress is request-activity-based and reads the generation-aware worker status, so an append can count only newly added activities while a rebuild counts the complete replay request. Reached rows stay together in one display session while shown progress is incomplete or either source is active. Once every shown row is complete and both sources are terminal, the whole panel hides after three quiet seconds; a terminal row that remains incomplete is not silently dismissed. A mode toggle starts only a fresh fog row at zero for the new full-library generation. `FogProjectionStatus.processed` and `.total` are request-local, while `FogSnapshot.diagnostics.processed` and `.total` may be cumulative when an append extends an existing worker accumulator.

## Storage and restore

IndexedDB stores full activities, activity summaries, library revision metadata,
photos, saved points, preferences, account-scoped sync state/outboxes, and
derived caches. Preferences include fog mode/cache and the session.
Clearing activities commits `clearLocal` through ActivityLibrary, then removes
the fog cache, unique-distance cache, and activity sync cursors for all
accounts. It preserves photos, saved points, preferences, the session, and
saved-point sync state. Clearing photos only removes the photo store; it does
not rebuild activities or fog, move the map, or touch either sync namespace.
`loadActivities()` performs read-time defaults for missing
`startedAtMs`, `isPublic`, and `uniqueDistanceKm`; do not re-save old records
merely to apply those defaults. Metadata-only edits update the summary overlay
without reading or rewriting geometry.

Map position deliberately uses synchronous localStorage
(`fogofwalk:mapPosition`) on each `moveend`; IndexedDB writes can be lost during
navigation. When the loader rejects a stale or absent fog cache it leaves
`mapStore.fogData` null, and `home.tsx` schedules a restore rebuild after the
map bridge is ready without fitting bounds, preserving the saved position.

A restored fog cache is render-only: it cannot reconstruct the worker's internal corridor or fill accumulators. The first later import or sync addition therefore resets the worker and replays the full library. Once that replay is queued, later additions can join the run incrementally again.

Use `mapStore.sourcesReady`, not `map.loaded()`, before operating on map
sources. A style change or WebGL-context replacement destroys custom state, so
`setupMapLayers` must re-add fog, activities, lap highlighting, saved points,
and marker images; photo DOM markers are rebuilt separately.

The experimental `plain` map mode (`PLAIN_STYLE` in `app/lib/map/styles.ts`)
is a source-less style: one solid background layer and no terrain, roads, or
labels, so it makes no basemap requests. `setupMapLayers` registers the
generated dot tile from `app/lib/map/plainPattern.ts` and adds
`plain-pattern-layer` directly above the background so panning and zooming stay
perceptible. Fog, activities, and saved points behave as in the flat mode.
Trail networks would reveal the terrain, so `home.tsx` passes
`showTrails: false` to the map while the plain mode is active and the drawer
switch is disabled; the stored switch value is kept and applies again in the
other modes.

Saved points render as one atomic shared symbol marker per point, with the
white centre, coloured body, and white outer stroke kept together. Marker
stacking uses sanitized `createdAt` values, and the shared transparent hit layer
uses the same ordering so selection agrees with what is visible. The fixed
palette marker images are re-registered inside `setupMapLayers()` after style or
WebGL context replacement, before the custom sources are marked ready.

Map background detection uses the centralized interactive-target registry, not
fog geometry or fog visibility. During a style reload, the interaction helpers
query only hit layers that are currently installed, so a temporary missing
layer remains an empty-map click rather than an invalid MapLibre query.

## Memory on large libraries

iOS WebKit kills the page (the PWA reports "a problem repeatedly occurred")
when a burst of allocations crosses its memory limit. A few hundred 1 Hz Apple
Health routes are millions of points, so every full-library copy matters. Keep
these properties when touching imports, workers, or map rendering:

- **No multipart import.** `handleAddFiles` and the sample loader stage the
  selected `File` objects in `app/lib/pendingFiles.ts` and submit only a
  one-shot `filesToken`; `clientAction` claims them with `takePendingFiles()`.
  Do not append files to the submitted `FormData`: WebKit's
  `Request.formData()` re-materializes every multipart file in memory. A token
  can be claimed once, and unknown or reused tokens yield no files. Unclaimed
  stagings (an aborted submission) are dropped after `PENDING_FILES_TTL_MS` on
  the next stage call. The service worker share target still reads its own
  multipart request.
- **Packed worker geometry.** Geometry crosses to the fog worker and the
  unique-distance worker as `PackedPaths` (`app/lib/packedPaths.ts`): path and
  point offsets as `Uint32Array` plus interleaved coordinates as `Float64Array`,
  transferred rather than structured-cloned. Path boundaries, including empty
  paths, are preserved so disconnected paths are never joined. Non-numeric
  coordinates and non-array points pack as `NaN`, not `0`, so they stay invalid
  instead of landing at null island, and one bad point never aborts packing.
- **Fog wire format.** `mapStore`'s coordinator transport encodes each
  `FogRequest` with `encodeFogRequest()` (`app/lib/fog/wire.ts`), which packs
  `pathsForActivity()` — exactly the geometry the engine reads. The worker
  accepts only `decodeFogRequest()` output; an unpacked plain request is
  rejected as an invalid envelope. Decoded activities expose `paths` as a lazy
  getter backed by a single-slot cache: repeated reads of one activity share an
  unpack, and reading the next activity releases it. Do not eagerly unpack or
  memoise every activity in the worker.
- **Shallow snapshots.** Committed activity geometry is immutable. The fog
  coordinator projects only the worker fields (`id`, `name`, `coordinates`,
  `paths`) and the unique-distance projection copies only `stats`; both share
  geometry arrays with the library instead of `structuredClone`-ing them.
  Mutating committed geometry in place is therefore a bug.
- **Display simplification.** `activitiesFeatureCollection()` renders each path
  through a Douglas–Peucker pass at `ACTIVITY_DISPLAY_SIMPLIFY_TOLERANCE`
  (about 0.5 m). Library commits deep-clone every activity, so results are
  cached by activity id and `contentHash` (with a per-array `WeakMap` for
  unhashed activities), and `mapStore` prunes the cache with
  `retainDisplayLines()` when membership or geometry changes; an import then
  simplifies only the new activities. Malformed points never throw. It is
  render-only and
  separate from `ACTIVITY_SIMPLIFY_TOLERANCE` and the emitted-fog tolerance.
  Map layers built from this source (lines and their hit layer) see the
  simplified lines; stats, photo matching, persistence, and the fog engine
  still use full geometry.
- **One shared library copy.** `ActivityLibrary` snapshots, their listeners,
  returned commits, and `mapStore.activities` all reference the same frozen
  activity records; `shareSnapshot()` and `immutableSnapshot()` freeze without
  copying, and `applyLibraryCommand()` reuses untouched records across
  commits. Only command input is detached. Do not reintroduce
  `structuredClone` of a snapshot, a change, or the map projection: on a few
  hundred routes each copy costs seconds of main-thread time and hundreds of
  megabytes, and sync used to make one per uploaded activity. Change a record
  by replacing it with a spread copy, never in place. The record and its
  `stats` are frozen; geometry arrays are not (freezing millions of points is
  its own cost), so that part is a convention.
- **A commit costs its delta, not the library.** `ActivityLibrary.dispatch`
  passes its snapshot to `repository.commit()` as `base`. The IndexedDB
  repository checks `library-meta` inside the write transaction and, when the
  stored revision is the base's, applies the command to the base instead of
  `getAll()` on the activities store. Every library write from any tab moves
  that revision, so a matching base is what the stores hold; on a mismatch
  the commit conflicts and the library reloads as before. Keep it that way:
  never write the `activities` store outside a revisioned commit. The one
  exception is `saveUniqueDistances`, which changes only
  `stats.uniqueDistanceKm` and does not move the revision, so the snapshot in
  memory can lag storage for that field. The projection therefore compares
  against the value it last stored for a record (keyed by the record's
  `stats` object, which a storing commit always replaces), not against the
  snapshot. For the same reason `applyLibrarySnapshot` carries the values
  already shown into each new projection (`carryUniqueDistances`), except for
  records the commit itself stored; otherwise every commit would put the
  numbers back to their start-of-session values until the next projection
  finished.
- **Unique distance is not redone on every start.** The projection asks
  `currentUniqueDistances()` first and skips compute and save when the
  stored marker matches the coverage revision and activity ids. The marker
  carries the values themselves (`distancesKm`), and the skip publishes those,
  not the snapshot's: a tab whose snapshot was loaded before another tab
  stored them would otherwise show stale numbers as final, and reading them
  back from the activities store would load every route. When the projection
  does run, it passes `changedActivityIds` so `saveUniqueDistances` rewrites
  only records whose value moved, not every activity with its geometry.
- **Stationary fixes keep the fog cacheable.** A lone fix, or a run coalesced
  to one point, has no segment to buffer and is still left out of the fog,
  but it is reported as the informational `dropped_single_point` instead of
  the coverage-reduced `dropped_path`. Counting it as reduced coverage made
  every snapshot of an ordinary library `partial`, never cached, and rebuilt
  from scratch on each launch. `dropped_path` now means only a malformed
  (non-array) path.
- **Sync downloads are committed in batches.** A manifest page holds up to
  `SYNC_PAGE_SIZE` activities. The executor hands downloaded geometry to the
  library every `DEFAULT_DOWNLOAD_COMMIT_ACTIVITIES` activities or
  `DEFAULT_DOWNLOAD_COMMIT_POINTS` points instead of keeping the whole page in
  memory for one final commit. Each batch's outbox rows are completed in the
  same step; the cursor still moves only at the end of the page, so an
  interrupted page is replayed and finds the stored activities already
  local. Because a stored batch moves the library revision, which is part of
  every planned effect key, the replay enqueues the remaining effects under
  new keys; `enqueueEffects` therefore retires the older run's unfinished
  planned rows (`retireOutbox` deletes them), never device-originated ones, so the outbox
  does not report pending work forever. A batch that cannot be stored aborts
  the run; it must never be recorded as one failed effect, or the cursor
  could advance past activities that were not saved.
- **A stored batch is recorded as the server's in the same transaction.**
  Batches become durable while the cursor still points at the start of the
  page, so a replay finds those activities locally, and a cursor-zero walk
  reads local copies as the device's own (`serverHashes` is ignored there).
  The library commit that stores a batch therefore carries a companion write
  (`LibraryCommitCompanion`, from `receivedHashesCompanion`) that adds the
  hashes the commit actually added to `SyncState.receivedHashes` and
  `serverHashes` in the same IndexedDB transaction; if that write fails the
  commit is aborted and stores nothing. A download that merged into a copy
  the device already had is not recorded: that copy is the user's own. `receivedHashes` means exactly "stored here from
  the server while the cursor has not passed it": never a hash that was only
  planned (a file the user then imports would be treated as the server's and
  deleted), never a stored copy left unmarked. For such a hash the planner,
  even at cursor zero, applies a tombstone this device has not applied yet
  instead of uploading the copy back, and takes the server's metadata instead
  of uploading the copy's stale one. A hash leaves the list when its
  tombstone is applied, when the page carries a winning tombstone with no
  deletion left to make, or when the cursor advances.
- **Whole-library work waits while a page's batches land.** The executor
  takes `holdDerivedWork` at the first stored batch and releases it before the
  page starts uploading, when the page ends, and when the run exits.
  `runActivitySync` uses it to pause the unique-distance projection
  (`pause()`) and hold cross-tab notices
  (`ActivityLibrary.deferBroadcasts()`); otherwise each batch would start a
  whole-library projection that the next batch discards, and make every other
  tab reload the library. A page's effects are one per content hash, so the
  executor runs everything that changes the library first and uploads last:
  the hold never spans the rate-limited upload phase, and the last downloads
  are stored before it begins.
- **Held notices are throttled, not silenced.** While notices are held, one
  is still sent every `HELD_BROADCAST_INTERVAL_MS`, and the rest on release
  and on `pagehide`. iOS can kill the syncing page with no event at all, and
  other tabs must not be left on the old library until they reload.
- **A conflict reload is published as a change.** When a commit finds that
  another tab moved the revision, the library reloads and first tells its
  listeners what that tab changed (`changeBetween`), then reports its own
  delta. Consumers that follow changes, the fog above all, would otherwise
  miss the other tab's activities while the map shows them, and the fog would
  be cached as complete. This matters most while notices are held.
  `changeBetween` treats two records with the same `contentHash` as the same
  geometry and compares only the small fields (metadata, `format`, `laps`, `stats`), with the defaults storage fills in
  (`isPublic: false`) and without `uniqueDistanceKm`; a spurious "updated"
  record makes the fog rebuild from scratch, and comparing by hash avoids
  serializing every route twice.
- **A batch's deletions are recorded with the batch.** The write that
  finishes a batch also adds its tombstones to `appliedTombstones` and drops
  their hashes from `receivedHashes` and `serverHashes`. This one goes after
  the library commit: recorded first, a page killed in between would keep a
  local copy whose tombstone reads as applied and upload it back.
- **Stale rejected rows are retired too.** A `permanent` planned row keyed to
  an old library revision can never be retried or cleared and would hold the
  sync status on an error forever. If the effect is still wanted, the current
  plan has enqueued it again.
- **`commitStateAndOutbox` writes only the rows it changes.** A page of
  downloads commits once per batch.
- **Retired outbox rows are deleted.** They never ran. A completed row would
  satisfy a later plan that produces the same key and the effect would be
  skipped while its hash is recorded as server-known.
- **Stored batches are reported as they land.** The executor calls
  `onLibraryChange` after each library commit and `runActivitySync` forwards
  the total to the route's change handler even when the run then fails or is
  cancelled; the next run sees those activities as local and reports none.
- `saveUniqueDistances` intentionally stays one atomic transaction: chunking it
  would break its coverage-revision check.

Unit coverage lives in `packedPaths.test.ts`, `fog/wire.test.ts`,
`pendingFiles.test.ts`, `map/geojson.test.ts`, the coordinator and projection
tests, and the real-worker tests in `app/workers/*.test.ts`.

## Files, photos, and laps

GPX parsing uses `@tmcw/togeojson`. FIT coordinates from `fit-file-parser` are already degrees; filter pre-lock near-zero points rather than converting semicircles. Add a file format with a parser module and one registry entry in `lib/parsers/index.ts`.

Photos use EXIF time and match the nearest timestamped activity point within five minutes; they need no GPS data. Store the `File`, not an object URL. Recreate object URLs when restoring and revoke every URL when clearing photos.

FIT laps store coordinate index ranges only. Build lap statistics during parsing because point elevation is not persisted. Adjacent laps share their boundary point, while device elapsed duration overrides a naive slice duration. A shared lap is a synthetic render-only activity and must never reach persistence, `mapStore.activities`, unique-distance aggregation, or the fog worker.

## PWA

Workbox builds `app/sw.ts` into `sw.js`, precaches the app shell, caches standard
map resources, and implements the GPX/FIT web share target. Its contract spans
`public/site.webmanifest`, `app/sw.ts`, and `app/routes/home.tsx`; change those
three together. Shared files remain in `share-target-queue` until the import
action returns a terminal result so a failed import stays retryable.

## Trail overlay data flow

The optional trail overlay is a display-only map resource. Its data flow is:

```text
drawer state
  -> setupMapLayers / setTrailsEnabled
  -> MapLibre source reads Maptoolkit TileJSON
  -> MapLibre fetches visible vector tiles directly
  -> local Fog of Walk line styles filter road.walking_network and
     road.cycling_network
```

The source is `trails-source` and reads
`https://tiles.maptoolkit.org/mtk.json`. The three local line layers are
`trails-hiking-casing-layer`, `trails-hiking-layer`, and
`trails-cycling-layer`; each reads the hosted `road` source layer. Hiking
filters `walking_network` to `iwn`, `nwn`, `rwn`, or `lwn`. Cycling filters
`cycling_network` to `icn`, `ncn`, `rcn`, or `lcn`. All three layers have a
rendering threshold of zoom 7, while the hosted vector source has a maximum
zoom of 15. The existing OpenFreeMap or Esri basemap remains unchanged.

The hiking foreground is blue (#3b82f6) with dash array [3, 2] over the
existing solid light casing. The cycling foreground is light green (#4cb056)
with dash array [2, 2] and no casing.

Maptoolkit's TileJSON supplies the copyright attribution. The map keeps
MapLibre's attribution control expanded at every viewport size, and one
Maptoolkit logo control is shown whenever the hosted source is enabled. Trails
are inserted below the fog layer and imported activity line, are not
interactive targets, and are omitted from share maps and cards. The source,
layers, and logo are recreated from the current session-only switch value on
initial load, flat/relief style changes, and WebGL context restoration.

The browser contacts Maptoolkit directly for TileJSON and visible vector tiles;
the optional Fog of Walk sync server has no trail role. Fog of Walk does not
download OSM data, query a route API, extract or publish trails, proxy the
provider, or put Maptoolkit responses into application-managed Cache Storage or
IndexedDB. The service worker excludes Maptoolkit from its generic map and
style caches. Ordinary transient browser or provider HTTP caching can still
occur and is outside the application's control.

Provider, network, HTTP, CORS, vector-tile decode, and unknown map errors are
reported as bounded coordinate-free diagnostics, at most once per error class
per session. A provider failure affects only the optional overlay; imports,
fog, activities, photos, saved points, basemaps, and optional sync continue to
work. Disabling the drawer switch removes the three trail layers, the source,
and the logo, preventing new trail requests.
