# Agent memory

<!-- One tagged line per durable fact NOT derivable from code, git or docs:
- VERIFIED[scope] fact BC evidence
- HYPOTHESIS[scope] claim BC observation; falsifier=`cmd`
- UNKNOWN[scope] gap BC missing evidence
[scope] = the narrowest path|module|command|condition the evidence covers, not a topic: the entry decides nothing
outside it, and recurrence inside one subsystem never widens it.
Every line carries its BC and stays within 240 chars. Replace stale lines instead of appending.
Mechanizable lessons belong in tests or .vae/VERIFY.py.
Budget 4 KiB (`vae.py doctor --repo .`); entries are injected at session start. -->
- VERIFIED[test/core.test.ts,test/differential.test.ts linuxOracle] 4 native-differential tests need Linux fs semantics; macOS skips them BC macOS unlink(dir)=EPERM, ELOOP for a 32-symlink chain, EILSEQ names; Linux x64 containers ran Node 45/45, Bun 46/46 (2026-11-22)
- VERIFIED[vae.py gate @ no .git] change detection is git-based, so gate reports ∅ changes; run `vae.py verify --repo . --changed <path>...` instead BC observed 2026-11-22
- VERIFIED[npm @ this host] ~/.npm holds root-owned files (npm ci EACCES); Makefile exports npm_config_cache=tmp/npm-cache BC observed 2026-11-22
- VERIFIED[src/*.ts] Node strips types only outside node_modules, so the package ships pkgroll output in dist/ BC ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING on Node 24.22.3 and 26.13.1
- VERIFIED[src/*.ts runs] source runs need `--conditions=vfs-source` (node|bun, child processes included) BC #host otherwise resolves to dist/host.node.mjs; a consumer must NOT set it BC src/ is unpublished
- VERIFIED[e2e/browser.ts] WebKit rejects OPFS in Playwright's ephemeral contexts (UnknownError → IO_ERROR), so the driver uses launchPersistentContext BC observed 2026-11-22 WebKit 27.2
- VERIFIED[src/host.browser.ts] buffer@6.0.3 lacks base64url; core encodes|decodes text only via #host encode|decode BC Buffer.from(s,'base64url') throws Unknown encoding
