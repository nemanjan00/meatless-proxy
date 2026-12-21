# @mp/screenshots

Pictures of pages for the galleries (docs/spec.md "Page thumbnails"): artifacts after each version, apps after each
release. The server wires it (`src/thumbnails`): what is captured, how its pages are fetched, and the API. And
recordings of an environment's app for `env.capture` (docs/spec.md "Capturing a UI change").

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
- **`createEnvCapturer({ runtime, image, limits?, logger? })`** (`src/env-capture.ts`): `capture({ envId, port, path?,
  steps?, screenshots?, video?, viewport? })` starts a container from the same image that **joins the environment's
  network** (`EnvSpec.joinEnv`, nothing else: no egress, no internet, no env, no mounts), read-only, `/tmp` in memory,
  uid 1000, limits, and runs `mp-capture.mjs` on `http://main:<port><path>`: the steps (at most 30, 60 s), PNG
  screenshots (2 MB each) and a WebM video (24 fps by default, `fps` 1–30; 20 MB). Returns the shots, the video, each step's result and the
  step that failed (with its screenshot). `parseCaptureSteps` and `parseViewport` check the input; `sweep` removes
  containers a crash left (label `mp.capture`). `playEnvCaptures(fakeRuntime, opts)` plays the script for tests.

## The protocol

One JSON object per line. The harness sends `{ type: 'capture', url, width, height, scale, maxBytes, settleMs,
timeoutMs }`, then answers each `{ type: 'request', id, url, method, headers, resourceType, body? }` with
`{ type: 'response', id, status, headers: [[name, value]…], body (base64) }` or `{ type: 'fail', id, reason }`. The
script ends with `{ type: 'shot', mime, data (base64), width, height }` or `{ type: 'error', message }`; on the way it
may send `{ type: 'log', text }` (the page's errors, logged at debug). Its stdout is blocking, so the last line is
written in full before the script exits (an asynchronous pipe dropped all but the first 64 KB of a bigger picture).

It shoots once the page is ready, under `prefers-reduced-motion: reduce`: the load event, the network quiet (no relayed
request for 500 ms), `document.fonts.ready`, the page's own signal when it says it gives one (`data-mp-ready` on
`<html>`, or `mp:ready`: the design kit's `<body data-kit>` pages, and pages with `data-mp-wait`; see `kit.ready()`),
then two frames and `settleMs` (300 ms), all within the time limit.

`mp-capture.mjs` speaks the same way: the harness sends `{ type: 'capture', url, host, steps, width, height,
screenshots, video, fps, budgetMs, maxShotBytes, maxVideoBytes }`; the script sends `{ type: 'step', index, kind, ok, ms,
error? }` per step (0 is opening the page), each file as `{ type: 'chunk', id, data }` lines then `{ type: 'file', id,
kind: 'shot'|'video', name, mime, bytes, label?, step?, width?, height?, durationMs? }`, and ends with `{ type: 'done',
ms, failed? }` or `{ type: 'error', message }`.

`THUMBNAIL_CAPTURE_VERSION` is kept on each record: bump it when capturing gets better, and the server's hourly sweep
takes every picture again, once.

## Tests

`test/capture.test.ts` (the container spec, the relay, refusals, caps, every way it fails, the timeout, sweeping),
`test/queue.test.ts`, `test/thumbnails.test.ts`, `test/env-capture.test.ts` (step validation, the container spec on the
environment's network only, caps, a failed step, every way it fails). The server's `test/thumbnails.test.ts` runs artifacts and apps end to
end on the fake runtime; `test/thumbnails-docker.test.ts` (`MP_DOCKER_TEST=1`) builds the image and captures a real
page; `test/env-capture-docker.test.ts` records a tiny app in a real environment (two screenshots and a video, set
`MP_SHOT_OUT` to look at them).
