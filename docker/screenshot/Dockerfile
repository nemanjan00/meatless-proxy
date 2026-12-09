# syntax=docker/dockerfile:1
# Headless Chromium for the harness, in short-lived containers started per job (docs/spec.md):
#
# - Page thumbnails ("Page thumbnails"): mp-shot.mjs loads one page and prints a WebP screenshot of it. The container
#   has no network at all: every request the page makes is relayed to the harness over stdin and stdout, and the
#   harness fetches only the page's own origin (an artifact version through a one-time read-only path, an app through
#   its internal address).
# - Captures of a UI change ("Capturing a UI change", env.capture): mp-capture.mjs follows a few steps (click, type,
#   scroll…) on an environment's app, takes PNG screenshots and records a WebM video (ffmpeg). The container joins
#   that environment's private network and nothing else; only `main` resolves, and requests to other hosts are refused.
#
# Both: a read-only root filesystem, /tmp in memory, a non-root user, memory, CPU and time limits, no secrets and no
# mounts.
#
# Build: docker build -t mp-screenshot docker/screenshot

FROM alpine:3.22

# hadolint ignore=DL3018
RUN apk add --no-cache chromium nodejs ffmpeg font-dejavu font-liberation font-noto-emoji \
  && addgroup -g 1000 shot \
  && adduser -u 1000 -G shot -h /tmp -H -D -s /sbin/nologin shot

COPY --chmod=0755 mp-shot.mjs mp-capture.mjs /usr/local/lib/mp-shot/

ENV HOME=/tmp \
    CHROME_BIN=/usr/bin/chromium

USER 1000:1000
WORKDIR /tmp
CMD ["sleep", "60"]
