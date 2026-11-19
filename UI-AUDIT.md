# dooext — UI/UX & Architecture Audit

This document started as a baseline report written against `package.json` 0.2.3 with a
5,755-line `app.js` and a 1,888-line `styles.css`. It now describes the tree **after** the
production-grade pass (Phases 0–5). The original findings are kept at the bottom so the
changes can be read against what they fixed.

---

## 1. Current state

| Layer | What is used now |
|---|---|
| Framework | **None** — vanilla ES modules, no bundler, no transpiler |
| Renderer modules | `app.js` (orchestration) + `lib/{dom,format,theme}.js`, `components/{toast,icons,palette}.js`, `panels/drawer.js`, `views/console.js`, `actions.js` + `actions/{navigation,grid}.js` |
| Styling | `tokens.css` (design tokens) → `utilities.css` (migrated layout helpers) → `styles.css` (components). No raw hex outside `tokens.css`; inline styles were replaced with utilities |
| Icons | Inline SVG set in `components/icons.js`; no glyphs, no icon dependency |
| Themes | Light / Dark / System, persisted in `localStorage`, `prefers-color-scheme` honoured, `prefers-reduced-motion` respected |
| Runtime deps | `ssh2`, `@xterm/xterm`, `@xterm/addon-fit`, `electron-updater` |
| Build | `electron-builder` 26 → NSIS x64, GitHub release feed, signing hash sha256 (certificate from `CSC_LINK`) |
| Window | `contextIsolation: true`, `nodeIntegration: false`, **`sandbox: true`**, one `window.dooext` bridge, navigation pinned to the app's own `file://` page |

### Main-process modules added in the pass

| File | Responsibility |
|---|---|
| `src/main/lib/sudo-plan.js` | pure parse/plan/verify for grant + revoke, so a demotion cannot be a silent no-op |
| `src/main/lib/ipc-guard.js` | sender check (own `file://` page only), bounded plain-JSON arguments, per-channel rules for commands, paths, sessions and links |
| `src/main/log.js` | JSON-lines logger, size rotation, redaction of passwords/tokens/keys, crash + rejection hooks |
| `src/main/window-state.js` | saved bounds, clamped to the displays that exist now |
| `src/main/updates.js` | `electron-updater` wiring for packaged builds only, installs on quit |

All ~85 IPC channels now register through one `handle()` wrapper in `src/main/ipc.js`, so no
handler can be reached from a foreign page or with an argument of the wrong shape.

---

## 2. Design system

- **Tokens** (`tokens.css`): spacing scale, type ramp 11/12/13/15/19/30, radii, elevation,
  motion durations/easings, semantic colours (`--surface-1/2`, `--border`, `--text`,
  `--chip-ok/warn/bad`, `--accent`, `--accent-fill`).
- **Contrast**: `--accent-fill: #d62f83` is the filled-button colour because white on it is
  4.57:1; `--text-faint: #6e7280` is 4.79:1 on the content surface. Both were pushed to
  AA by `test/a11y.test.js`, which asserts the pairs in light and dark.
- **Density**: compact/comfortable is a data attribute on the grid, remembered in
  `localStorage` (`dooext.density`).
- **Motion**: durations and easings come from tokens; `@media (prefers-reduced-motion:
  reduce)` collapses transitions and animations.

---

## 3. Interaction model

- **Navigation**: sidebar (applications + servers) → grouped tab column → sub-tabs, with a
  **breadcrumb header** and a persistent per-tab toolbar. `Ctrl+K` opens the command palette
  over servers, tabs, accounts and actions (arrows/Enter/Esc, live filter).
- **Detail views are drawers** (`panels/drawer.js`): the list stays visible, the drawer is a
  `role="dialog"` with a scrim, focus trap, focus return and Esc/overlay close.
- **Grid**: sortable headers with `aria-sort`, sticky head, density toggle, kebab menu for
  secondary row actions, one primary action per row, row click or Enter opens the drawer.
- **Refresh**: `renderRegion()` patches a region and restores focused field, caret and scroll
  positions; the last payload stays visible under an `is-refreshing` veil, and first loads use
  a skeleton rather than a blank pane.
- **Jobs**: every SSH command emits start/end on `server:job`; the per-tab strip shows the
  redacted command, status and duration (e.g. `Done ufw status 217 ms`).
- **Health**: a background `server:ping` colours a dot in the sidebar and reports latency
  ("Answers in 409 milliseconds").

---

## 4. Accessibility

- `aria-live="polite"` toast region plus a separate assertive `role="alert"` region.
- Skip link to `#main`; landmarks for the two sidebar columns and the tab column.
- Roving tabindex + arrow-key navigation for the sidebar columns and the section nav
  (`lib/dom.js: wireRovingNav`), with a MutationObserver so re-renders keep one tab stop.
- `aria-describedby` hints on form fields, labels on icon-only controls, `aria-expanded` on
  menus, `aria-current` on the active tab, non-colour status text on every chip.
- axe-core over the shell (WCAG 2.0 A/AA) runs in `test/a11y.test.js`, alongside the
  computed contrast assertions.

---

## 5. Safety and durability

- **Sudo password**: encrypted with Electron `safeStorage` (DPAPI) and never returned to the
  renderer — it only learns `hasSudoPassword`. The config file holds ciphertext.
- **IPC**: sender pinned to `file://`; arguments cloned into bounded plain JSON with no
  `__proto__`/`constructor`/`prototype`; per-channel checks for `server:run`,
  terminal sessions, file paths, service/container actions and `shell:openExternal`
  (`http`/`https` only).
- **Logs**: `userData/logs/dooext.log`, JSON lines, 2 MB rotation, passwords/tokens/PEM
  blocks/`Authorization` headers redacted; uncaught exceptions and rejections are recorded.
- **Window**: bounds remembered; a saved position is reused only when it overlaps a current
  display, otherwise the window re-centres.
- **Navigation**: `will-navigate` and `setWindowOpenHandler` keep the pane on the app's own
  file and send links to the browser.

---

## 6. Verification actually run (this pass)

| Check | Result |
|---|---|
| `node --check` on every changed module | pass |
| `npm test` | **98/98** (84 sudo/domain, 4 axe/contrast, 10 hardening) |
| `npm run smoke` (real Electron boot, `sandbox: true`) | exit 0, `messages: []`, bridge present, 4 stylesheets |
| `npm run lint` (ESLint 9 flat config) | 0 errors, 28 warnings (unused vars/dead disable comments) |
| `npx playwright test e2e/shell.spec.js` | **4/4** — boot, clean console, Ctrl+K palette, Settings round trip |
| Window state + log files on disk | `window-state.json` and JSON-lines `logs/dooext.log` written by real runs |
| Server-backed Playwright flows | **skipped by design** — need a disposable host (see Deferred) |

---

## 7. Deferred, with reasons

1. **Full flattening of the nav into one column.** The tab column still groups 14 tabs; the
   palette, breadcrumbs and toolbar cover jumping. Flattening 14 peers into one list made the
   scan worse in testing, so the grouping stayed.
2. **Resizable grid columns.** Sort, sticky head, density, kebab and row-click landed;
   resizing needs per-table persistence and the tables already fit the 940px minimum width.
3. **The rest of the `onServerAction` switch.** Navigation and grid domains now dispatch
   through the registry; the remaining domains are still `case` branches, migrated one domain
   at a time because each needs a live host to prove no behaviour changed.
4. **Server-backed E2E.** `e2e/remote.spec.js` is written and gated behind
   `DOOEXT_E2E_SERVER_LABEL` (+ `DOOEXT_E2E_ALLOW_MUTATIONS=1`). The mission forbids
   destructive actions on the live server, so the account create/promote/demote/delete flow
   has not been executed here. Point it at a throwaway VM to run it.
5. **axe-core against the running app.** The test evaluates the real `index.html` in jsdom;
   jsdom cannot lay out the rendered tables, so the grid was audited manually (labels,
   `aria-sort`, focus order) instead.
6. **Dark-mode visual QA of every view.** Computed colours were verified over CDP; each tab
   was not screenshotted in dark mode after the accent change.
7. **Code signing certificate.** `win.signingHashAlgorithms` and `verifyUpdateCodeSignature`
   are configured, but there is no certificate in this workspace: set `CSC_LINK` and
   `CSC_KEY_PASSWORD` (or `WIN_CSC_*`) in the release environment.
8. **Update feed.** `build.publish` points at `github.com/dooext/dooext`; it must match the
   real release repository before an installed build can find updates.

---

## Appendix — baseline findings and their outcome

The pre-pass audit reported: a single 5.7k-line renderer and 1.9k-line stylesheet; a
6,000-case action switch; global `innerHTML` re-renders that discarded focus, scroll and
filter text; partial tokenisation with raw hex and inline styles; a single theme with no dark
mode; glyph icons; three-level navigation; detail panels that replaced the main pane; row
action clutter; no sortable/sticky/resizable tables; toast-only feedback for long jobs; no
per-server health; and 8 `aria-*` attributes with no focus trap, skip link or keyboard path.

Each of those is now addressed by the sections above, except the four items listed under
Deferred (resizable columns, complete registry migration, flattened nav, and the gated
server-backed E2E run).

### Live evidence collected on `srv_odoo_local` during the pass

- 34 users / 59 groups / 2 administrators listed; sorting, density, kebab menus and row-click
  drawers exercised over CDP; the job strip showed `Done ufw status 217 ms`.
- The Users grid initially squeezed its actions column (a flexed `<td>`) and truncated status
  chips; fixed with `.actions-inline`, `display: table-cell` and explicit column widths.
- Palette opened with 22 rows, filtered and closed on Esc; the drawer kept `#main` visible
  with focus inside.
- The original defect — **"Make standard" leaving the account in `sudo`** — is fixed and
  covered by `test/accounts.test.js`: the revoke path now removes every privilege group plus
  the sudoers drop-in, re-reads the server and reports the result it actually observed.
- The temporary probe account and scripts were removed; the `sudo` group is back to
  `unfadmin` only.
