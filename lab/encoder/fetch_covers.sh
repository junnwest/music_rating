#!/bin/bash
# Fetch cover thumbnails listed as "<id> <url>" lines with curl, N in parallel.
# For hosts without a usable Python (the Hoffman2 DTN). Skips files already present.
#   bash fetch_covers.sh cover-todo.txt covers/ [parallel=64]
set -u
LIST=$1; OUT=$2; P=${3:-64}
mkdir -p "$OUT"
export OUT
grep -v '^$' "$LIST" | xargs -P "$P" -n 2 sh -c '
  f="$OUT/$0.bin"; [ -s "$f" ] && exit 0
  curl -sfL --retry 2 --retry-delay 2 --max-time 30 -A "sillajuku-lab/0.1 (offline research)" -o "$f.part" "$1" && mv "$f.part" "$f" || rm -f "$f.part"'
echo "have $(ls "$OUT" | grep -c '\.bin$') of $(grep -c . "$LIST")"
