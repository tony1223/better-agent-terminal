# Agent providers

Use **Settings → Providers** to choose which session types appear on this computer. The
Claude section includes account switching. Codex sign-in and account selection remain
in the workspace account menu. Fugu is available in debug mode and uses the
Codex runtime.

Turning off a provider keeps the account data and existing sessions. A mounted
conversation keeps its draft and pending approvals. When BAT restores an inactive
local session from a disabled provider, the panel offers to re-enable it. The last
available provider stays enabled. A plain terminal is always available.

The host decides which sessions remote workspaces can offer. A local preference
must never remove a provider that the remote host offers. To change the available
providers for a remote workspace, change the settings on the host.

## Registry

- `shared/providers.json` defines providers, presets, runtime families, account and
  usage adapters, menu order, and persisted aliases. Keep preset IDs stable.
- `shared/providers.mjs` validates and reads the manifest for the renderer and
  the Node sidecar. Keep `shared/providers.d.mts` in sync with the public helpers.
- `src-tauri/src/providers.rs` embeds the JSON in both desktop and server builds.
  Its host-facing preset list preserves the original IPC fields. The file
  `tests/fixtures/legacy-agent-presets.json` records the compatibility baseline.
- `renderer/src/providers/` routes the workspace account chip and account events.
  The panel and runtime stay separate so providers can share a runtime.
- The optional `providers` setting maps provider IDs to objects with an `enabled`
  boolean. Missing entries use the manifest defaults. If every available provider
  is disabled in an imported file, the defaults apply.

To add a preset backed by existing adapters, extend the manifest, give it a menu
position if needed, and verify that old workspaces still resolve to the same
runtime. A new authentication flow, usage source, runtime or panel also needs an
implementation and validation in each consuming layer. Keep credentials out of the
manifest and settings.

The usage scheduler skips disabled sources. Automatic runtime installation
considers Node and the union of enabled providers' runtime families. Disabling a
provider leaves installed runtimes in place.

## Checks

Run `pnpm run test:provider-registry`, `pnpm run test:sidecar`,
`pnpm run check:tauri-rust`, and `pnpm run test:tauri-rust`. Check a local
workspace, a restored session, and a remote host with different capabilities
before shipping a change to provider availability.
