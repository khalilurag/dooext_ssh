# Changelog

All notable changes to dooext. The format follows Keep a Changelog and the project uses
semantic versioning once releases are cut.

## [Unreleased] — production-grade pass

### Fixed — Phase 0

- **"Make standard" now actually demotes an account.** The old path returned `{ok:true}` when
  the name was not in the `sudo` group, never looked at the legacy `admin` group, never
  removed the sudoers drop-in and never verified the result. `accounts.revokeSudo` now plans
  the change in `lib/sudo-plan.js`, applies it as root, re-reads the account and reports what
  it observed; the account panel judges the reloaded list instead of trusting a reply. Covered
  by 8 regression tests in `test/accounts.test.js`.

### Changed — Phase 1 (architecture)

- Renderer split into `lib/`, `components/`, `panels/`, `views/` and `actions/`.
- Every server action dispatches through the action registry (`actions.js`).
- Repaints go through `renderRegion()`, which restores the focused field, its caret and the
  scroll offsets, so filtering and refreshing no longer throw the user's place away.

### Added — Phase 2 (design system)

- `tokens.css`: spacing, type ramp 11/12/13/15/19/30, radii, elevation, motion, semantic
  colours; `utilities.css` replaced 67 inline styles; no raw hex remains outside the tokens.
- Light / Dark / System themes with a persisted switch, `prefers-color-scheme` support and
  `prefers-reduced-motion`.
- Inline SVG icon set replaces every glyph icon.

### Added — Phase 3 (UX)

- Command palette (`Ctrl+K`) over servers, tabs, accounts and actions; breadcrumb header;
  per-tab toolbar.
- Detail panels became right-side drawers (list stays visible, focus trap and return, Esc and
  overlay close).
- Reusable data grid: sortable columns with `aria-sort`, sticky head, density toggle, kebab
  secondary actions, one primary action per row, row click/Enter opens the drawer.
- Skeleton loaders and stale-under-refresh rendering.
- Per-tab job strip with the exact (redacted) command, status and duration.
- Sidebar status dot and latency per server, refreshed every 60 seconds.

### Added — Phase 4 (accessibility)

- `aria-live` toasts (polite) plus an assertive alert region; skip link; landmarks.
- Roving-tabindex arrow navigation for both sidebar columns and the section nav.
- `aria-describedby` hints, labels on icon-only controls, non-colour status text.
- AA contrast fixes for the accent fill and faint text; axe-core + contrast tests in
  `test/a11y.test.js`.

### Added — Phase 5 (production hardening)

- **`sandbox: true`** with the preload unchanged in surface (bridge only).
- **IPC gate** (`src/main/lib/ipc-guard.js`): the sender must be the app's own `file://` page,
  arguments must be bounded plain JSON without prototype keys, and sensitive channels
  (`server:run`, terminal sessions, service/container actions, links, file paths) have
  explicit rules. Applied to all ~85 channels through one wrapper.
- **Structured logging** (`src/main/log.js`): JSON lines in `userData/logs/dooext.log`, 2 MB
  rotation, redaction of passwords, tokens, private keys and `Authorization` headers, plus
  uncaught-exception and unhandled-rejection hooks. Renderer crash and preload failures are
  logged with their reason.
- **Window state persistence** (`src/main/window-state.js`), clamped to the displays that
  exist now.
- **`electron-updater`** wired for packaged builds: background check, download and install on
  quit, `Help → Check for updates…`, status forwarded to the renderer.
- **Signing and release config**: sha256 signing, update signature verification, GitHub
  publish block (certificate supplied through `CSC_LINK`).
- **ESLint 9 flat config + Prettier** with `npm run lint`, `npm run format` and
  `npm run format:check`.
- **GitHub Actions CI**: lint, unit tests, boot smoke test, unpacked build (Windows), and a
  separate Playwright job.
- **Playwright E2E**: `e2e/shell.spec.js` (boot, console cleanliness, palette, settings) and
  `e2e/remote.spec.js` (server read, terminal, account lifecycle) gated behind
  `DOOEXT_E2E_SERVER_LABEL`.
- Sudo passwords remain encrypted with Electron `safeStorage` (DPAPI); the renderer only ever
  sees whether one is saved.

### Changed — one navigation column (Phase 6)

- The 14 server sections left the pane and now sit **in the single collapsible nav column**,
  indented under the open server's own row and grouped under the five small-caps headings.
  There is one nav surface: `renderServerMain()` draws the header and the body only, and
  `.server-layout` / `.server-side` / `.side-tab` are gone from both markup and CSS.
- Collapsing the column is remembered (`dooext.sidebar`, `lib/sidebar.js`), `aria-expanded`
  follows the button, and the section rows fold away while the rail marks, latency dot and
  status chip stay. Server rows and section rows are one roving-tabindex scope, so arrows walk
  the whole column and there is still exactly one tab stop; `selectServerTab()` switches a
  section without re-reading the column.

### Added — resizable grid columns

- `lib/grid.js` gives the data grid a `<colgroup>` (with `table-layout: fixed`), so the sticky
  head and the body always share one set of columns: drag a heading edge to resize, focus the
  edge and press an arrow (16 px a step), or double-click to reset. Widths are clamped to
  64–900 px and stored per grid (`dooext.grid.<key>`), so a re-render or a reload keeps them.
- The handle sits inside its own header cell: reaching into the next cell put it under that
  cell's header, where a real pointer click never reached it (found by the E2E drag).

### Changed — the action switch is gone

- `onServerAction`'s 67-case `switch` became a `SERVER_ACTIONS` table registered with the
  action registry; `onServerAction` now just runs the registered handler. Fall-through cases
  delegate the way they used to (`files-refresh-pane`/`files-up` → `files-enter`,
  `files-copy` → `files-move`, `net-test` → `net-save-address`), and `hasAction` plus the
  dispatcher branches were removed.

### Verification

`node --check` on changed modules, `npm test` **105/105** (7 new grid/registry tests),
`npm run lint` 0 errors, `npm run smoke` exit 0 with no renderer console messages,
`npx playwright test e2e/shell.spec.js` **6/6**, and `e2e/grid.spec.js` **2/2** with
`DOOEXT_E2E_SERVER_LABEL=odoo.local` (real drag, width kept across a reload).

### Deferred

- Running `e2e/remote.spec.js`: the account create/promote/demote/delete flow is destructive
  and there was no disposable host, so it is gated rather than executed.
- axe-core over the running app (jsdom cannot lay out the rendered tables).
- Dark-mode screenshot review of every tab (computed colours were checked, not each view).
- A real code-signing certificate and the final update-feed URL.
