# syntax=docker/dockerfile:1
# Page thumbnails (docs/spec.md "Page thumbnails"): headless Chromium and a small script (mp-shot.mjs) that loads
# one page and prints a WebP screenshot of it. The harness starts a short-lived container from it per capture, with
# no network at all: every request the page makes is relayed to the harness over stdin and stdout, and the harness
# fetches only the page's own origin (an artifact version through a one-time read-only path, an app through its
# internal address). Read-only root filesystem, /tmp in memory, a non-root user, memory, CPU and time limits, no
# secrets and no mounts.
#
# Build: docker build -t mp-screenshot docker/screenshot

FROM alpine:3.22

# hadolint ignore=DL3018
RUN apk add --no-cache chromium nodejs font-dejavu font-liberation font-noto-emoji \
  && addgroup -g 1000 shot \
  && adduser -u 1000 -G shot -h /tmp -H -D -s /sbin/nologin shot

COPY --chmod=0755 mp-shot.mjs /usr/local/lib/mp-shot/mp-shot.mjs

ENV HOME=/tmp \
    CHROME_BIN=/usr/bin/chromium

USER 1000:1000
WORKDIR /tmp
CMD ["sleep", "60"]
