# Episodes

<!-- Newest last. The gate appends FAIL|DONE|FINDING; past 100 entries it trims only its own oldest DONE|FAIL|learned
FINDING (git keeps them). Leads (LESSON, FINDING learn=none) stay until wrap settles them; doctor fails above 30.
Agents append `<UTC ISO> s=<session> LESSON <VAE-DIALECT>` only for a falsified HYPOTHESIS, a dead end, or a root cause.
Session start injects the 3 newest open entries: LESSON, FINDING learn=none, FAIL without a later DONE.
Wrap: EVERY lead becomes a test | .vae/VERIFY.py rule | one MEMORY line with BC, then delete; OR delete BC evidence. -->

2026-11-22T13:35:27Z s=e516e6f4 DONE fp=b8f8478404f5 cov=87.3% paths=AGENTS.md,ARCH.md,Makefile,README.md(+47)
2026-11-22T13:35:27Z s=e516e6f4 FINDING src/bun.ts:bunFacade write() learn=test: e2e/browser-worker.ts bun.write check runs in three engines
2026-11-22T13:35:27Z s=e516e6f4 FINDING src/host.browser.ts:encode learn=test: test/host.test.ts encode/decode differential + e2e hex.invalid
2026-11-22T13:35:27Z s=e516e6f4 FINDING src/host.browser.ts:decode learn=test: test/host.test.ts decode samples + e2e utf8.invalid
2026-11-22T13:35:27Z s=e516e6f4 FINDING src/host.browser.ts:encode|decode learn=test: test/host.test.ts + e2e base64url check
2026-11-22T13:35:27Z s=e516e6f4 FINDING src/host.browser.ts:callbackify learn=test: test/host.test.ts compares error codes with util.callbackify
2026-11-22T13:35:27Z s=e516e6f4 FINDING src/host.node.ts:fileURLToPath learn=test: test/types.ts two-way assignability between host modules
2026-11-22T13:35:27Z s=e516e6f4 FINDING src/callbacks.ts:watchFile ref/unref; src/rpc.ts:rpcFacade timer.unref learn=test: e2e watchFile persistent:false check in three engines
2026-11-22T13:35:27Z s=e516e6f4 FINDING src/bun.ts:VirtualFile chunks learn=none: surface change, no recurrence mechanism
2026-11-22T13:35:27Z s=e516e6f4 FINDING src/host.node.ts|src/host.browser.ts:NativeDirent learn=none: dead code
2026-11-22T13:35:27Z s=e516e6f4 FINDING src/*.ts core modules learn=verifier: .vae/VERIFY.py host.no-node-builtins runs .vae/checks/host_imports.py; observed failing on an injected node:crypto import
2026-11-22T13:35:27Z s=e516e6f4 FINDING e2e/browser.ts:engine loop learn=memory: .vae/MEMORY.md WebKit line
2026-11-22T13:35:27Z s=e516e6f4 FINDING docs/V0.2.0.md:31 learn=memory: .vae/MEMORY.md vfs-source line
2026-11-22T13:35:27Z s=e516e6f4 FINDING e2e/run.sh:6 learn=none: one-off
2026-11-22T13:35:27Z s=e516e6f4 FINDING e2e/consumer.ts:serveJs learn=none: one-off
2026-11-22T13:35:27Z s=e516e6f4 FINDING docs/COMPATIBILITY.md:35 P precision learn=none: wording
2026-11-22T13:35:27Z s=e516e6f4 FINDING README.md:16 A structure learn=none: wording
2026-11-22T14:47:01Z s=e516e6f4 DONE fp=6749fb021f24 cov=89.9% paths=AGENTS.md,ARCH.md,CHANGELOG.md,Makefile(+51)
2026-11-22T14:47:01Z s=e516e6f4 FINDING package.json:license learn=verifier: .vae/VERIFY.py release.license; observed false with LICENSE moved away
2026-11-22T14:47:01Z s=e516e6f4 FINDING src/mime.ts:lookup learn=test: test/mime.test.ts compares lookup with mime-types.lookup for every mime-db extension, upper-case paths and prototype names
2026-11-22T14:47:01Z s=e516e6f4 FINDING test/host.test.ts:browser host fs constants learn=memory: .vae/CLI_GIST.md release-run recipe runs Bun on Linux, where this test is not skipped
2026-11-22T14:47:01Z s=e516e6f4 FINDING docs/COMPATIBILITY.md:Verified release run learn=none: counts change with every suite edit; no deterministic rule ties docs to a container run
2026-11-22T14:47:01Z s=e516e6f4 FINDING package.json:version learn=none: one-off release step
2026-11-22T14:47:01Z s=e516e6f4 FINDING package.json learn=none: one-off metadata
