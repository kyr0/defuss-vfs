# CLI gist

<!-- Commands future agents need that the Makefile verbs do not cover (setup, env, data, deploy):
- VERIFIED[purpose] `cmd`: only after an observed success
- UNKNOWN[purpose] BC gap
Budget 2 KiB (`vae.py doctor --repo .`); entries are injected at session start. -->
- VERIFIED[full suite on Linux x64, uid 1000] copy package.json package-lock.json tsconfig.json src test examples bench to DIR, then `docker run --rm --platform linux/amd64 -v DIR:/app -w /app node:24.22.3-bookworm-slim sh -c "npm ci && chown -R node:node /app && su node -c 'node --conditions=vfs-source --test test/*.test.ts'"`
- VERIFIED[make e2e browsers] first run: `npx playwright install chromium firefox webkit` (Playwright 1.65.0 → chromium-1254, firefox-1572, webkit-2388 in ~/Library/Caches/ms-playwright); e2e needs network + loopback ports, so run it outside the sandbox
- VERIFIED[release run, both runtimes in one container] `docker cp` /usr/local/bin/bun out of a `docker create --platform linux/amd64 oven/bun:1.4.5-slim` into a mounted dir, then run the node image with OTHER_RUNTIME=/opt/bun/bun (and `bun test` with OTHER_RUNTIME=node); logs go to docs/test-*.txt
- VERIFIED[src/mime-table.ts] regenerate with `npm run mime-table` after bumping mime-db|mime-types; test/mime.test.ts fails until then
