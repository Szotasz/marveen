import { defineConfig, configDefaults } from 'vitest/config'

// The Playwright suites are driven by their own configs, not by `vitest run`:
// tests/smoke/** by `npm run smoke` (playwright.config.ts, a running dashboard)
// and tests/browser/** by `npm run browser-verify`
// (playwright.browser.config.ts, the static front end). Playwright's test() API
// throws when collected under vitest, which fails the unit gate. Keep all
// vitest defaults; only carve out the e2e directories.
export default defineConfig({
  test: {
    // vendor/**: vendored third-party trees carry their OWN test files with
    // their own dependencies (the gmail fork's tests import nodemailer etc.,
    // which the root npm ci never installs) -- collecting them makes CI red
    // with zero failing tests, just three unloadable files (Marveen, #1224).
    // Running a vendor's suite is a separate workflow with the vendor's own
    // install, never this one.
    // dist/**: `npm run build` compiled every src/__tests__/*.test.ts into
    // dist/__tests__/*.test.js until it moved to tsconfig.build.json, an existing
    // install keeps those copies, and vitest collects them too -- measured
    // 2026-09-16: 888 files / 10723 tests instead of 444 / 5633, with 67 files
    // RED and not one real failure in them. The upgrade procedure is exactly
    // build-then-test, so this lands precisely where a red suite is least
    // affordable: either someone stops on a regression that does not exist, or
    // -- worse -- learns that "this many reds is normal", and a real failure
    // stops standing out among them.
    //
    // It is not covered by "keep all vitest defaults" above: as of vitest 4,
    // configDefaults.exclude is ONLY ['**/node_modules/**', '**/.git/**']
    // (measured, not assumed). Whatever the defaults used to carry, they do not
    // carry this, and the comment's premise quietly stopped holding.
    // plugins/*/tests/**: a Claude Code mod's own tests import
    // 'claude-code/testing', which exists only under `claude plugin test`
    // (the engine supplies it); under vitest they cannot even load. They are
    // run with `claude plugin test plugins/<mod>` (MODSTERMEK1005).
    exclude: [...configDefaults.exclude, 'dist/**', 'tests/smoke/**', 'tests/browser/**', 'vendor/**', 'plugins/*/tests/**'],
    // vitest 4 enforces the 5s default testTimeout on tests that vitest 2 let
    // run long. Measured 2026-09-04 on the v2->v4 bump: three subprocess-spawning
    // tests (send-honesty-final, send-honesty-round2) took 15-30s, because they
    // shell out to the watchdog's Python replay script and waited for it; without
    // this line they red out as timeouts. That script and those three tests are
    // gone (REPLAYNOENVELOPE1114), but the budget stays: tests added since may
    // rely on it, and only a full suite run alone can show it is safe to lower.
    // This is a timeout budget, not a behavioural change.
    testTimeout: 60000,
    // Hard gates, run in every worker before any test module is imported:
    //  - assert-not-live-install: refuse to run inside a live install (see that
    //    setup file's header for the 2026-07-27 incident it prevents).
    //  - assert-supported-node: refuse to run on a Node whose ABI the installed
    //    native modules were not built for, which otherwise reds out 40 files
    //    with errors that look like bugs in those files (2026-08-17).
    //  - default-ssh-dir-seam: point MARVEEN_SSH_DIR at a scratch directory so no
    //    test can write the operator's REAL ~/.ssh/authorized_keys. Not covered by
    //    the live-install gate above: that one inspects the CHECKOUT, and ~/.ssh is
    //    HOME-scoped -- a clean worktree run leaked 62 real keys (ENROLL813,
    //    2026-09-15). A seam, not a gate: it sets state, so it lives in its own file.
    //  - embed-endpoint-seam: any fetch to an /api/embeddings or /api/embed path
    //    fails like a dead port, so no test run drives the operator's real
    //    embedding server (EMBEDSEAM1123). A test that stubs fetch itself
    //    (vi.stubGlobal) still gets its stub; MARVEEN_TEST_REAL_EMBED=1 turns
    //    the seam off.
    //  - user-systemd-seam: point XDG_RUNTIME_DIR at a per-slot scratch dir and
    //    the session bus at a dead socket, so no test can daemon-reload or
    //    otherwise drive the developer's live systemd user manager
    //    (USERSYSTEMDSEAM1208). MARVEEN_TEST_REAL_USER_SYSTEMD=1 turns it off.
    //  - tmpdir-seam: every worker gets its own TMPDIR, emptied before each test
    //    file, so a test that mkdtemp()s without a teardown stops piling up
    //    entries in the real /tmp (110k measured after weeks of runs, 2026-12-15).
    //    The worker dirs sit in a directory of the run's own (globalSetup below),
    //    so two runs at the same time do not empty each other's.
    //    MARVEEN_TEST_REAL_TMPDIR=1 turns it off.
    //  - live-session-seam: no test, and nothing a test starts, reaches the
    //    operator's live tmux sessions or launchd jobs, also when a mock of
    //    child_process no longer applies. MARVEEN_TEST_REAL_TMUX=1 turns it off.
    globalSetup: ['./src/__tests__/setup/tmpdir-run-dir.ts', './src/__tests__/setup/live-session-run-dir.ts'],
    setupFiles: [
      './src/__tests__/setup/assert-not-live-install.ts',
      './src/__tests__/setup/assert-supported-node.ts',
      './src/__tests__/setup/default-ssh-dir-seam.ts',
      './src/__tests__/setup/embed-endpoint-seam.ts',
      './src/__tests__/setup/user-systemd-seam.ts',
      './src/__tests__/setup/tmpdir-seam.ts',
      './src/__tests__/setup/live-session-seam.ts',
    ],
  },
})
