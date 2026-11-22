#!/bin/sh
# VERIFIED: Pack the publishable tarball, install it into a clean consumer, type-check the consumer against the published
# declarations, then run it on Node and Bun and, bundled for browsers, in Chromium, Firefox and WebKit.
# Reads input/e2e-sample.bin, writes output/e2e-node.json, output/e2e-bun.json and output/e2e-browser.json.
set -eu
repo=$(cd "$(dirname "$0")/.." && pwd)
cd "$repo"
work="$repo/tmp/e2e"
rm -rf "$work"
mkdir -p "$work/consumer" "$repo/output"
npm pack --pack-destination "$work" --silent >/dev/null
tgz=$(ls "$work"/defuss-vfs-*.tgz)
cp e2e/consumer.ts e2e/browser.ts e2e/browser-main.ts e2e/browser-worker.ts e2e/tsconfig.json "$work/consumer/"
cd "$work/consumer"
printf '{ "name": "vfs-e2e-consumer", "private": true, "type": "module" }\n' >package.json
npm install --no-audit --no-fund --prefer-offline --save-exact \
  "$tgz" defuss-rpc@3.0.0 typescript@5.9.3 @types/node@24.10.1 esbuild@0.28.2 playwright@1.65.0 >/dev/null
npx tsc -p tsconfig.json
node consumer.ts "$repo/input/e2e-sample.bin" "$repo/output/e2e-node.json"
bun consumer.ts "$repo/input/e2e-sample.bin" "$repo/output/e2e-bun.json"
node browser.ts "$repo/input/e2e-sample.bin" "$repo/output/e2e-browser.json"
