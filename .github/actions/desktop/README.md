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

All three optimizations are enabled by default. Set a variable to `false` in
GitHub Actions to disable it for the next run.

| Variable | Effect of disabling |
| --- | --- |
| `BAT_SHARED_BUILD` | Build and package each mode in a separate job. |
| `BAT_MAC_X64_CROSS` | Use a native Intel runner for macOS x64 builds and cache warming. |
| `BAT_WARM_RELEASE` | Skip the independent cache warming workflow. |

After a successful preview on main, **Warm stable desktop builds** checks the
macOS x64 and Linux x64 Rust caches. A miss triggers a release library build on
main without signing or publishing. The workflow also supports manual dispatch
on main. A cache hit skips the package installs and Cargo build.

## Measuring a release

Compare the time from dispatch to the last desktop installer upload for the
same channel and similar cache conditions. Check the Rust cache keys and the
duration of each packaging step separately. A paired macOS job runs both
notarizations sequentially, so runner minutes and wall time can change by
different amounts. Include the separate warming runs when comparing total
runner minutes.
