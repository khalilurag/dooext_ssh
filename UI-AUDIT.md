# dooext — UI/UX & Architecture Audit

Baseline report for the interface redesign. Written against `package.json` 0.2.3,
`src/main/main.js`, `src/renderer/index.html`, `src/renderer/app.js` (5,755 lines),
`src/renderer/styles.css` (1,888 lines) and `src/preload/preload.js` (141 lines).

---

## 1. Tech stack & dependencies

| Layer | What is actually used |
|---|---|
| Framework | **None** — no React/Vue/Svelte, no bundler, no transpiler |
| UI kit / CSS framework | **None** — one hand-written `src/renderer/styles.css` |
| Icons | **None** — zero inline `<svg>`; glyphs only (`⟳`, `‹`, `›`, `+`, `…`) plus a pure-CSS brand mark (`.sidebar .brand-mark`, gradient + `::after`) |
| Runtime deps | `ssh2 ^1.17`, `@xterm/xterm ^6`, `@xterm/addon-fit ^0.11` — xterm is imported as raw ES modules straight from `node_modules` (`app.js:1-9`), kept inside asar by `build.files` |
| Build | `electron ^45`, `electron-builder ^26` → NSIS x64, `com.dooext.app` |

The renderer is a single ES module (`src/renderer/app.js`), enforced by a strict CSP in
`index.html:6` (`default-src 'self'`, no inline scripts, inline styles allowed).

### Electron window (`src/main/main.js:26-43`)

```js
width: 1280, height: 820, minWidth: 940, minHeight: 620,
backgroundColor: '#1d0d38', autoHideMenuBar: true,
webPreferences: { preload: …/preload.js, contextIsolation: true,
                  nodeIntegration: false, sandbox: false }
```

- Standard OS frame (no `frame:false`, so no custom titlebar).
- Single-instance lock; a second launch focuses the existing window.
- `setWindowOpenHandler` sends `http(s)` links to `shell.openExternal`, denies the rest.
- `before-quit` closes tunnels, terminals, Docker proxies and ssh sessions.
- Preload exposes exactly one global — `window.dooext` — through `contextBridge`, with
  ~60 `ipcRenderer.invoke` wrappers and no Node surface.

---

## 2. UI & component structure

Layout is a **two-column app shell with a sticky grouped nav and a full-pane panel pattern**:

```
.app  grid-template-columns: 288px 1fr        (collapses to a 78px rail)
├─ aside.sidebar   brand · Applications · Servers · footer FAB + Settings
└─ main.main       white card, radius 14, padding 26/32
   ├─ .header      h2 30px · chips · Auto · ⟳ Refresh · Close
   └─ .server-layout  grid 176px minmax(0,1fr)
      ├─ nav.server-side   5 groups / 14 tabs, sticky, max-height calc(100vh - 150px)
      └─ #server-body       .subtabs strip + the tab's body
.panel-root        a "panel" replaces #main (page, not dialog)
.toasts            fixed bottom-right
```

**Views implemented** (`app.js:1040`, `1455`, `1689`, `1744`):

- Project view (local Odoo stacks).
- **Server view with 14 tabs**: Overview, System, Services, Processes, Users, Docker,
  Network, Storage, Packages, Backups, Logs, Files, Terminal, Console — grouped as
  *This server / Running here / Network and data / Maintenance / Hands on*
  (`app.js:1421-1427`).
- **Settings** screen: application facts, servers table, per-server facts.
- Third-level sub-views via `subTabs()` (`app.js:2786`) inside Docker, Network,
  Backups, Storage and Users.

Composition is string-returning render functions (`serverDockerBody`,
`serverNetworkBody`, `openUserPanel`, …) injected with `innerHTML`. There is no
component tree, virtual DOM or router. Interaction is declarative: `data-sact`,
`data-set`, `data-stab`, `data-sub` attributes routed through a few very large
`switch` statements (`onServerAction` spans hundreds of cases).

**Panels** (`modal()`, `app.js:139`) deliberately replace the main pane instead of
floating over it: `.panel` max-width 720px, `.panel.wide` 1000px, fixed
`header / .body / footer` slots, `Esc` closes (`app.js:5720`). One generic
`formModal()` (`app.js:2318`) generates every simple form so their markup cannot drift.

---

## 3. Styling & design system

### Tokens (`styles.css:1-18`) — partial tokenisation

```css
--purple-900 #150627  --purple-800 #1d0d38  --purple-700 #2a1252
--purple-600 #3a1d69  --purple-500 #4a2a86
--pink #ff4fa3        --pink-dark #e13b8c
--ink #1f2233  --ink-soft #6b7080  --line #e7e7ef  --bg #fff
--danger #e5484d  --ok #26b46b  --warn #c47f17
--radius 10px     --font "Segoe UI", system-ui, -apple-system, sans-serif
```

- **Palette** — deep purple chrome (sidebar and body background) against a light,
  near-neutral content surface; a single hot-pink accent for primary actions, active
  nav and spinners; semantic green/amber/red only inside chips and notices.
- **Typography** — one family, no type tokens. Sizes are ad-hoc: `h2 30px`, panel
  `h3 19px`, body/buttons `13px`, `.busy 12px`, `.side-group 9.5px` uppercase with
  `0.13em` tracking, chips ~11–12px. No fluid scale, no `clamp()`.
- **Spacing** — no scale: literals (26/32 pane padding, gaps 2/6/8/10/12/14/18/26)
  plus inline `style="margin-top:28px"` inside templates. Control sizing was recently
  normalised (29px buttons/inputs, 19px chips) but those numbers live in rules, not
  variables.
- **Theme** — light content / dark shell, **single theme**. No dark mode, no
  `prefers-color-scheme`, no theme switch; `--purple-*` values are hardcoded rather
  than derived.
- **Organisation** — one flat stylesheet sectioned by comment banners, mostly
  single-class selectors. Several raw hex values bypass the tokens (`#fdeef6`,
  `#f6f3fb`, `#cfcbe0`, `#e2dcf3`, `#120827`). Styling is applied exclusively through
  class names emitted by JS templates.
- **Responsiveness** — only two media queries, both `max-width: 1100px`
  (`styles.css:697`, `1841`), which restack the server nav above the pane.

---

## 4. UX & interaction patterns

- **Navigation** — three levels: sidebar (app/server) → grouped side tabs → sub-tab
  strip. Each level does a full `innerHTML` re-render of `#main`; the active sub-view is
  remembered per strip in `state.subnav`, so leaving and returning lands where you left.
- **Reads are explicit, never ambient** — opening a tab triggers `loadServerTab()`;
  `state.serverBusy` drives a disabled `⟳ Reading` button; `Auto` re-reads every 15 s
  for auto-eligible tabs; a `tab-read-at` caption says when data was last read.
- **Loading** — `.spinner` (13px ring, `spin 700ms`) inside buttons, plus
  `<p class="busy"><span class="spinner"></span> Asking host…</p>` before the first payload.
- **Errors** — three tiers: `.notice.bad` with *Try again* / *Edit the server*,
  `.notice.warn` for missing root or missing Docker, and per-row `.chip.bad` /
  `.chip.warn` / `.row-note` explanations (e.g. "this user is not in the docker group").
  `renderServerBody` short-circuits on `${tab}:error`, so a failure never blanks the app.
- **Confirmation** — destructive actions open a panel with an explicit danger button and
  a sentence describing the exact remote command; no `confirm()`.
- **Feedback** — `toast(message, kind)`: 5 s for info/ok, 9 s for bad, bottom-right,
  `toast-in` slide, colour-coded left border.
- **Accessibility (measured)** — 8 `aria-*` attributes in total; `aria-label` on the
  navs, `aria-current` on the active sub-tab, `role="region"` on panels,
  `:focus-visible` rings on buttons/inputs/selects. **Missing**: no `aria-live` on
  toasts or spinners, no focus trap or focus return for panels, no skip link, no
  keyboard path through the two nav columns, colour-only status chips, 9.5px group labels.

---

## 5. Areas for improvement

### Structural / maintainability

1. A 5.7k-line renderer module plus a 1.9k-line stylesheet is the single biggest ceiling
   on a redesign. Split per tab (`views/overview.js`, `views/docker.js`, …) and per panel,
   with one `actions.js` router instead of a 6,000-case switch.
2. Replace global `innerHTML` re-render with a tiny reactive layer (Preact/Lit, no build
   step needed) or per-region patching — today every filter keystroke or refresh discards
   scroll position and focus in the pane.
3. Tokenise the rest of the design: spacing scale, type ramp, surface/border tints,
   radii, and *semantic* colour (`--surface-2`, `--chip-ok-bg`) instead of raw hex
   sprinkled through rules and inline styles.

### Visual / design system

4. **The three-level nav is the most dated surface.** 14 side tabs + sub-tabs + header
   toggles. Flatten it to one nav column plus a **command palette (Ctrl+K)** that jumps to
   a tab, server or account, and a persistent per-tab toolbar. A breadcrumb in the header
   would close the "where am I" gap the panel pattern creates.
5. **Detail views should be drawers, not page replacements.** The per-account screen reads
   well, but replacing `#main` loses the list you were scanning. A right-side sheet
   (400–480px, list stays visible, `Esc`/overlay close, focus trap) fits the
   "settings pane" metaphor and keeps context.
6. **Row action clutter** — users/groups/services rows carry 2–5 inline buttons. Move
   secondary actions into a kebab menu, keep one primary action, and let the row itself
   open the detail sheet.
7. **Table craft** — no sortable headers, no sticky header on long tables, magic
   `nth-child` percentage widths per table, no column resize or density control. One
   `dataGrid` helper (sort, sticky head, kebab actions, compact/comfortable density)
   would remove a whole class of overflow bugs.
8. **Dark mode is half-built** — the shell is already `#1d0d38`. Adding
   `prefers-color-scheme` plus a Light/Dark/System switch is mostly promoting the existing
   variables and auditing the hardcoded whites (`#fff`, `#faf9ff`, `#fdeef6`).
9. **Motion & polish tokens** — only two keyframes exist (`spin`, `toast-in`); add shared
   durations/easings and respect `prefers-reduced-motion`.
10. **Typography** — adopt a real ramp (11/12/13/15/19/30) and raise the smallest labels
    from 9.5px; the app is dense but currently trades legibility for compactness.

### Interaction / UX

11. Skeletons instead of a one-line "Asking host…" paragraph for table-shaped loads, and
    keep the last payload visible under a subtle "refreshing" veil rather than a blank pane.
12. Toast-only feedback for long root operations (userdel, gpasswd, netplan apply) is thin:
    an inline job strip per tab showing the exact command and its duration would match the
    app's otherwise excellent "say what will happen" copy.
13. Server health deserves a first-class home — a status dot plus latency on the sidebar
    server rows, instead of only a chip after a manual read.
14. Fill the remaining a11y gaps: an `aria-live="polite"` region for toasts, focus
    trap/return on panels, keyboard navigation for the tab columns, `aria-describedby`
    for form-field hints.

---

## Appendix — state of the tree at the time of this audit

The Users tab was just split into three sub-views (**Users / Groups / Administrators**)
with an account-type column and a per-account detail panel (`openUserPanel`).

Verified live on `srv_odoo_local`:

- 34 users / 59 groups / 2 administrators listed; all three sub-views render with
  0 horizontal overflow and 0 clipped controls.
- A throwaway account was created, renamed, promoted to administrator, then deleted
  cleanly through the panel.
- `node --check src/renderer/app.js` passes, `npm test` is **76/76**.
- The temporary `dooextprobe` account was removed; the `sudo` group is back to
  `unfadmin` only; all probe scripts were deleted.

**Open item:** in that live test, the new **"Make standard"** toggle closed the panel and
showed no error but left the account in the `sudo` group, while "Make administrator"
worked immediately. The pre-existing *Revoke* button path in the Administrators view
(`app.js:4871`) is the place to compare.
