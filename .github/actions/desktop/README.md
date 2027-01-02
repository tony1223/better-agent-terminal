# Desktop release builds

The Release workflow uses `plan.mjs` from its own revision to select jobs. The
application, resource scripts, version and lockfiles come from the release tag.
This lets a macOS recovery use the current workflow for an older release.

| Channel | Desktop jobs | Installers | Targets |
| --- | ---: | ---: | --- |
| Preview | 3 | 6 | Windows x64, macOS arm64, Linux arm64 |
| Stable | 5 | 9 | Preview targets plus macOS x64 and Linux x64 |

Linux x64 ships only the all-in-one installer. Each paired job builds the
frontend, sidecar and Rust binaries once. It publishes lightweight first, then
prepares native resources and publishes all-in-one. Tauri modifies the binary
during bundling, so each attempt starts from a private copy of the compiled
files. Installer uploads and updater metadata stay separate for each mode.

## Repository variables

Shared builds and cross-compilation default to enabled. Speculative warming
defaults to off. Changes affect the next run.

| Variable | Behavior |
| --- | --- |
| `BAT_SHARED_BUILD=false` | Build and package each mode in a separate job. |
| `BAT_MAC_X64_CROSS=false` | Use a native Intel runner for macOS x64 builds and cache warming. |
| `BAT_WARM_RELEASE=true` | Also warm stable-only caches after a successful preview on main. |
| `BAT_CHOCO_PUBLISH=false` | Skip the stable Windows installer copy and Chocolatey job. |
| `BAT_CHOCO_DRY_RUN=true` | Build and check the package without pushing it. |

Dispatch **Warm stable desktop builds** manually on main to check the
macOS x64 and Linux x64 Rust caches. A miss triggers a release library build on
main without signing or publishing. A cache hit skips the package installs and
Cargo build. Manual dispatch works independently of `BAT_WARM_RELEASE`.

## Publication and retry

Verification resolves the tag to a commit and records it in `bat-release-source`.
The build checks out that commit. To retry macOS, use the same tag on main
with `macos_only=true` and the original full run's `reuse_updater_run_id`.
Verification checks the run and its source before the Mac matrix starts.
Legacy runs without a record require a matching workflow and tag commit.

All installers go to the public release. Only the stable Windows all-in-one
installer also travels through Actions to Chocolatey. The installer copy and
server relay expire after three days. Keep the much smaller metadata and
signed updater payloads for the normal recovery window.

The final job serializes stable and preview manifest publication. It checks
the live channel versions, merges targets only for the same version, and
uploads immutable updater bundles before changing the JSON pointers.
Unreferenced versioned bundles older than 72 hours are retired on later
publishes. Both incoming and outgoing pointers are protected on each switch.

## Measuring a release

Compare the time from dispatch to the last desktop installer upload for the
same channel and similar cache conditions. Check the Rust cache keys and the
duration of each packaging step separately. A paired macOS job runs both
notarizations sequentially, so runner minutes and wall time can change by
different amounts. Include the separate warming runs when comparing total
runner minutes.
