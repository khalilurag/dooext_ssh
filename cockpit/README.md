# Dooext Cockpit modules

Two Cockpit packages, kept in this folder on their own so they stay separate
from the Electron app in `src/`:

| Folder | Cockpit page | What it does |
| --- | --- | --- |
| `dooext_docker/` | **Tools → Dooext Docker** | Containers (start / stop / restart / remove / log tail), images, volumes, networks and Docker's own disk usage |
| `dooext_odoo/` | **Tools → Dooext Odoo** | Every Odoo stack on the machine: state, published web URL, PostgreSQL container, databases with sizes, `odoo.conf`, logs, start / stop / restart |

They are two independent packages: install one, both, or replace one.

## No Node.js

A Cockpit package is a directory with a `manifest.json`, an HTML page and the
JavaScript that page loads. Cockpit itself serves those files and gives the
page an API (`cockpit.spawn`, `cockpit.file`, …) — see
<https://cockpit-project.org/guide/latest/packages.html> and
<https://cockpit-project.org/blog/creating-plugins-for-the-cockpit-user-interface.html>.

So these modules are written the way Cockpit expects:

- plain `.js` files, no `import`, no JSX, no bundler, no `npm install`;
- no build step — the files in this folder *are* the package;
- every system call goes through `cockpit.spawn(["docker", …])`, so the module
  runs as the logged-in Cockpit user with no helper daemon of its own;
- no inline `<script>` or `style="…"`, so Cockpit's default strict
  Content-Security-Policy applies unchanged.

`boot.js` loads Cockpit's client library from `../cockpit.js` and falls back to
`../base1/cockpit.js`, so the same package works on older and newer Cockpit
releases (Ubuntu 22.04 ships Cockpit 264).

## Install

```sh
sudo ./install.sh            # into /usr/share/cockpit, all users
./install.sh --user          # into ~/.local/share/cockpit, this user only
sudo ./install.sh --remove   # uninstall
```

Then log out of Cockpit and back in (system packages are cached per session).
`cockpit-bridge --packages | grep dooext` lists what Cockpit found.

The server must have Docker and the user must be able to use it — i.e. be in
the `docker` group, exactly like the app's own remote Docker tab.

## Develop

Cockpit does not cache packages under `~/.local/share/cockpit`, so a symlink
plus a browser refresh is the whole edit cycle:

```sh
mkdir -p ~/.local/share/cockpit
ln -s "$PWD/dooext_docker" ~/.local/share/cockpit/dooext_docker
ln -s "$PWD/dooext_odoo"   ~/.local/share/cockpit/dooext_odoo
```

## Rules the packages follow

- Package directory name is the package name: ASCII letters, digits and `_`.
- `manifest.json` registers the page under `tools`, which is the *Tools* menu.
- Files are referenced relatively (`style.css`, `../cockpit.js`).
- Nothing is written to the server by these modules except Docker's own state
  through the actions the user presses.
