# @mp/screenshots

Pictures of pages for the galleries (docs/spec.md "Page thumbnails"): artifacts after each version, apps after each
release. The server wires it (`src/thumbnails`): what is captured, how its pages are fetched, and the API.

## Where things are

- **`createScreenshotter({ runtime, image, limits?, logger? })`**: `capture({ url, fetch, width?, height?, scale? })`
  starts a short-lived container from `image` (`docker/screenshot`: Chromium and `mp-shot.mjs`) through the
  `ContainerRuntime`, with no network (no `egress`, `allowInternet` or `direct`), no env, no mounts, a read-only root
  filesystem, `/tmp` in memory, uid 1000, CPU, memory and process limits and a time limit (20 s), and removes it
  afterwards. The page's requests come out of the script over stdout and `fetch` answers them (or returns null to
  refuse); answers go back over stdin. The image is checked by its bytes (WebP or PNG) and its size (150 KB).
  `sweep({ createdBefore? })` removes containers a crash left (label `mp.screenshot`).
- **`createCaptureQueue({ run, concurrency?, debounceMs?, maxPending?, merge? })`**: debounced per key, a key never
  runs twice at once, at most `concurrency` at a time, at most `maxPending` waiting.
- **`createThumbnails({ records, storage, clock?, claimStaleMs? })`**: one `thumbnail` record per subject (key
  `artifact:<id>` or `app:<id>`): the newest version asked for and its status, and the newest image that worked. Bytes
  on a `FileStorage` under the owner `thumbnails`, `/<kind>/<id>/<version>.webp`. `claim` is idempotent per version
  across instances (compare-and-swap; a stale claim is taken over), `save` keeps the newest image, `fail`, `read`,
  `many`, `drop`.
- **`playScreenshots(fakeRuntime, opts)`**: plays `mp-shot.mjs` on the fake runtime for tests (requests through the
  relay, then an image, an error, an oversized image, garbage, a silent exit or a hang).

## The protocol

One JSON object per line. The harness sends `{ type: 'capture', url, width, height, scale, maxBytes, settleMs,
timeoutMs }`, then answers each `{ type: 'request', id, url, method, headers, resourceType, body? }` with
`{ type: 'response', id, status, headers: [[name, value]…], body (base64) }` or `{ type: 'fail', id, reason }`. The
script ends with `{ type: 'shot', mime, data (base64), width, height }` or `{ type: 'error', message }`; on the way it
may send `{ type: 'log', text }` (the page's errors, logged at debug).

It shoots once the page is ready, under `prefers-reduced-motion: reduce`: the load event, the network quiet (no relayed
request for 500 ms), `document.fonts.ready`, the page's own signal when it says it gives one (`data-mp-ready` on
`<html>`, or `mp:ready`: the design kit's `<body data-kit>` pages, and pages with `data-mp-wait`; see `kit.ready()`),
then two frames and `settleMs` (300 ms), all within the time limit.

`THUMBNAIL_CAPTURE_VERSION` is kept on each record: bump it when capturing gets better, and the server's hourly sweep
takes every picture again, once.

## Tests

`test/capture.test.ts` (the container spec, the relay, refusals, caps, every way it fails, the timeout, sweeping),
`test/queue.test.ts`, `test/thumbnails.test.ts`. The server's `test/thumbnails.test.ts` runs artifacts and apps end to
end on the fake runtime; `test/thumbnails-docker.test.ts` (`MP_DOCKER_TEST=1`) builds the image and captures a real
page.
