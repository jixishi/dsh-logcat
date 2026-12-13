# AGENTS.md — dsh-logcat

Instructions for any agent working in this repository. Keep this file in sync with the
release tooling; it must never contain secret values.

## Release & credentials

- Credentials come from the environment (the portable DSH launcher injects them). **Never ask the
  user for tokens and never commit them.**
- The secrets file (`<portable>\data\portable-secrets.env`) is part of the portable tree and
  travels with it. Copy the **whole folder**, not just `data\dsh-home`; never hard-code a drive
  letter — the launcher resolves by its own location.
- Publish with plain npm commands (there are no in-repo publish scripts):
  - `npm publish --registry=https://registry.npmjs.org` → npmjs.org (`latest`, primary channel;
    needs `$env:NPM_TOKEN`, a bypass-2FA automation token)
  - `npm publish --registry=https://npm.pkg.github.com --tag latest` → GitHub Packages (mirror;
    needs `$env:NODE_AUTH_TOKEN` with `write:packages`)
- GitHub is unreachable directly from this machine: use the local proxy
  (`git -c http.proxy=http://127.0.0.1:3067 push ...`, `curl -x http://127.0.0.1:3067 ...`).
  The port in this file used to say `7890`, which is not listening on this host.
- One GitHub Release + tag per stable version, always with the **full 40-char SHA** (short SHAs
  are rejected with 422). npm may report "being processed" for a few minutes after publish.
- Bump versions by editing `package.json` as text — PowerShell JSON writes add a BOM that breaks
  the client bundle loader.

## Verification gates (run before every publish)

```sh
node --check lib/index.js && node --check lib/client.js
node selfcheck.mjs   # 30 host tools registered, no device access
node --test "tests/*.mjs"
```

The offline checks import `tests/offline-loader.mjs` before the host. It stubs the
host-provided `@deepseek-ai/dsh-tools` and must not ship in the bundle.

## Host dependencies (linked installs)

- Any `@deepseek-ai/*` package the host half imports **must** be declared in `package.json`
  `peerDependencies`, with a range matching the host's major line (currently `0.3.0-rc.1`).
  For `link:` installs DSH only applies peer interception when the importer's own manifest
  lists the name; otherwise the import dies with `ERR_MODULE_NOT_FOUND` and the whole plugin
  (both halves) fails to activate. This is why `@deepseek-ai/dsh-tools` is a peer here.
- `ws` / `react` / `react-dom` stay real installs under this directory's `node_modules`.
- After changing the manifest, re-enable the plugin row (`plugin_manager` `set_plugin`) or
  restart the host — an already-failed import is not retried by itself.

## UI

- The **right-hand drawer is the default surface**: a row injected into the sidebar's panel list
  (after the last panel row — 网关管理 — and before its More launcher) toggles a fixed overlay
  panel. Register no `sidebar.panellist` rows by default: the user wants the drawer, not a panel
  in the centre column, and wants the sidebar's own navigation untouched apart from this row.
- That row is built **from a host row** (`div.panelEntry` wrapper, `button.panelRow`, glyph and
  title spans all copy the host's CSS-module classes) so it inherits the list's height, indent,
  hover and wide/rail switch. Never invent its own look — an alien row above the list is what the
  user rejected. The standalone `[data-dsh-logcat-entry]` row is only a fallback for shells with
  no panel list (the old `newSessionRow`/`logoRow` anchor).
- Host rows are React-managed: keep the injected row in sync on mutations (rebuild when the
  copied classes change, re-attach when React drops it). Never copy `panelEntryActive` — it is
  read from a non-`aria-current` row on purpose.
- The native `main` + `sidebar.panellist` seats are **opt-in** via
  `window.__DSH_LOGCAT_NATIVE_PANEL__ = true` (a persistent panel in the centre column; the
  drawer-only chrome is hidden there by the `[data-embedded]` rules).
- Design language: host tokens first (`--dsw-*`), one accent colour, bundled SVG icons
  (no emoji), monospace + tabular-nums log rows, dense but calm chrome.
- Default to overlay. Only reserve space when the user explicitly chooses push mode;
  leave the host's per-session grid tracks intact and release space on close or unload.
