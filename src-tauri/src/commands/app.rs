// app:* — Tauri window/profile shell.
//
// Rust owns the window registry, multi-window lifecycle, and local profile
// restore. These commands preserve the renderer-facing app API and manage
// Tauri webview windows directly.

use super::profile as profile_cmd;
use crate::app_data;
use crate::host_context::HostContext;
use crate::log_file::append_line;
use crate::remote_client::RustRemoteClientState;
#[cfg(feature = "desktop")]
use crate::window_registry;
use serde::Serialize;
use serde_json::Value;
#[cfg(feature = "desktop")]
use std::collections::HashMap;
use std::collections::HashSet;
use std::sync::atomic::AtomicI64;
#[cfg(feature = "desktop")]
use std::sync::atomic::Ordering;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
#[cfg(feature = "desktop")]
use tauri::{
    AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
pub struct OpenNewInstanceResult {
    #[serde(rename = "alreadyOpen")]
    pub already_open: bool,
    #[serde(rename = "windowIds", skip_serializing_if = "Vec::is_empty")]
    pub window_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProfileWindowCloseRequest {
    pub window_id: String,
    pub profile_id: String,
    pub window_index: u32,
    pub window_count: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProfileWindowCloseAction {
    Temporary,
    RemoveFromProfile,
    Cancel,
}

static ACTIVE_PROFILE_RESTORE_DONE: OnceLock<Mutex<bool>> = OnceLock::new();
static PROFILE_CLOSE_PROMPTS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
static PROFILE_CLOSE_ALLOWED: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
const REMOTE_APP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

#[cfg(feature = "desktop")]
#[derive(Default)]
pub(crate) struct WindowOpenState {
    // Serialize the check/reserve/queue sequence for profile-open requests.
    requests: Mutex<()>,
    // A queued webview is already owned even before Tauri exposes it as live.
    pending: Mutex<HashMap<String, String>>,
}

#[cfg(feature = "desktop")]
impl WindowOpenState {
    fn queue(&self, window_id: &str, profile_id: &str) -> bool {
        let mut pending = self.pending.lock().unwrap();
        if pending.contains_key(window_id) {
            return false;
        }
        pending.insert(window_id.into(), profile_id.into());
        true
    }

    fn finish(&self, window_id: &str) {
        self.pending.lock().unwrap().remove(window_id);
    }

    fn reusable_window_ids(
        &self,
        profile_id: &str,
        live_ids: impl FnOnce() -> Vec<String>,
    ) -> Vec<String> {
        // Snapshot reservations BEFORE querying live webviews. Otherwise a build
        // finishing between those two reads could be missed by both checks.
        let mut ids = self
            .pending
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, owner)| owner.as_str() == profile_id)
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        for id in live_ids() {
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
        ids
    }
}

fn active_profile_restore_done() -> &'static Mutex<bool> {
    ACTIVE_PROFILE_RESTORE_DONE.get_or_init(|| Mutex::new(false))
}

fn profile_close_prompts() -> &'static Mutex<HashSet<String>> {
    PROFILE_CLOSE_PROMPTS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn profile_close_allowed() -> &'static Mutex<HashSet<String>> {
    PROFILE_CLOSE_ALLOWED.get_or_init(|| Mutex::new(HashSet::new()))
}

fn mark_profile_close_prompt_pending(window_id: &str) -> bool {
    profile_close_prompts()
        .lock()
        .unwrap()
        .insert(window_id.to_string())
}

fn clear_profile_close_prompt_pending(window_id: &str) {
    profile_close_prompts().lock().unwrap().remove(window_id);
}

fn allow_profile_window_close(window_id: &str) {
    profile_close_allowed()
        .lock()
        .unwrap()
        .insert(window_id.to_string());
}

fn take_profile_window_close_allowed(window_id: &str) -> bool {
    profile_close_allowed().lock().unwrap().remove(window_id)
}

fn clear_profile_window_close_state(window_id: &str) {
    clear_profile_close_prompt_pending(window_id);
    profile_close_allowed().lock().unwrap().remove(window_id);
}

fn parse_profile_window_close_action(value: &str) -> Option<ProfileWindowCloseAction> {
    match value {
        "temporary" => Some(ProfileWindowCloseAction::Temporary),
        "removeFromProfile" => Some(ProfileWindowCloseAction::RemoveFromProfile),
        "cancel" => Some(ProfileWindowCloseAction::Cancel),
        _ => None,
    }
}

fn active_profiles_to_restore(
    active_profile_ids: &[String],
    current_profile_id: Option<&str>,
    profiles: &[profile_cmd::ProfileEntry],
) -> Vec<String> {
    let mut seen = Vec::<String>::new();
    for profile_id in active_profile_ids {
        if profile_id.trim().is_empty() {
            continue;
        }
        if current_profile_id == Some(profile_id.as_str()) {
            continue;
        }
        let Some(profile) = profiles.iter().find(|profile| profile.id == *profile_id) else {
            continue;
        };
        if !profile_can_auto_restore(profile) {
            continue;
        }
        if !seen.iter().any(|seen_id| seen_id == profile_id) {
            seen.push(profile_id.clone());
        }
    }
    seen
}

fn has_non_empty(value: &Option<String>) -> bool {
    value
        .as_deref()
        .is_some_and(|value| !value.trim().is_empty())
}

fn profile_can_auto_restore(profile: &profile_cmd::ProfileEntry) -> bool {
    if profile.kind != "remote" {
        return true;
    }
    has_non_empty(&profile.remote_host)
        && has_non_empty(&profile.remote_token)
        && has_non_empty(&profile.remote_fingerprint)
}

#[cfg(feature = "desktop")]
pub(crate) fn renderer_url(path: &str) -> WebviewUrl {
    WebviewUrl::App(path.into())
}

pub(crate) fn log_tauri(app: &HostContext, message: &str) {
    let message = crate::connection_diagnostics::redact(message);
    eprintln!("[tauri] {message}");
    let Some(path) = app
        .data_dir_opt()
        .map(|dir| dir.join("logs").join("debug.log"))
    else {
        return;
    };
    let line = tauri_log_line(&message);
    // Synchronous single-line append (like the pty debug loggers): a fire-and-
    // forget tokio spawn_blocking would panic on the headless server's plain
    // OS threads, which run outside any tokio runtime.
    let _ = append_line(&path, &line);
}

fn tauri_log_line(message: &str) -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or_default();
    format!("{millis} [tauri] {message}\n")
}

#[cfg(feature = "desktop")]
fn webview_url_debug(url: &WebviewUrl) -> String {
    match url {
        WebviewUrl::App(path) => format!("app:{}", path.to_string_lossy()),
        WebviewUrl::External(url) => format!("external:{url}"),
        other => format!("{other:?}"),
    }
}

// macOS keeps `set_focus` from unhiding or unminimizing a window, so a
// re-open request that lands on an existing window can leave the user
// staring at the same screen while a banner claims the profile is
// already open. show()+unminimize()+set_focus() mirrors the order used
// for notification-driven focus and reliably brings the window forward.
#[cfg(feature = "desktop")]
fn raise_window(win: &WebviewWindow) {
    let _ = win.show();
    let _ = win.unminimize();
    let _ = win.set_focus();
}

#[cfg(feature = "desktop")]
fn build_window(app: &AppHandle, window_id: &str, profile_id: &str) -> Result<(), String> {
    if let Some(win) = app.get_webview_window(window_id) {
        window_registry::mark_window_active(app, window_id);
        raise_window(&win);
        return Ok(());
    }
    if !app.state::<WindowOpenState>().queue(window_id, profile_id) {
        return Ok(());
    }
    let build_app = app.clone();
    let build_window_id = window_id.to_string();
    log_tauri(
        &HostContext::from_app(app.clone()),
        &format!("[window] queue-build label={build_window_id}"),
    );
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(50));
        let schedule_app = build_app.clone();
        let schedule_window_id = build_window_id.clone();
        if let Err(error) = build_app.run_on_main_thread(move || {
            let result = build_window_now(&schedule_app, &schedule_window_id);
            schedule_app
                .state::<WindowOpenState>()
                .finish(&schedule_window_id);
            if let Err(error) = result {
                log_tauri(
                    &HostContext::from_app(schedule_app.clone()),
                    &format!(
                        "[window] queued-build-failed label={schedule_window_id} error={error}"
                    ),
                );
            }
        }) {
            build_app
                .state::<WindowOpenState>()
                .finish(&build_window_id);
            log_tauri(
                &HostContext::from_app(build_app.clone()),
                &format!("[window] queue-schedule-failed label={build_window_id} error={error}"),
            );
        }
    });
    Ok(())
}

#[cfg(feature = "desktop")]
fn build_window_now(app: &AppHandle, window_id: &str) -> Result<(), String> {
    if let Some(win) = app.get_webview_window(window_id) {
        window_registry::mark_window_active(app, window_id);
        raise_window(&win);
        return Ok(());
    }
    let url = renderer_url("index.html");
    log_tauri(
        &HostContext::from_app(app.clone()),
        &format!(
            "[window] create label={window_id} url={}",
            webview_url_debug(&url)
        ),
    );
    let nav_app = app.clone();
    let nav_label = window_id.to_string();
    let load_label = window_id.to_string();
    // Built hidden at the default size; place_and_show_window positions it
    // before the first paint so it never flashes at the wrong spot.
    let builder = WebviewWindowBuilder::new(app, window_id, url)
        .title("Better Agent Terminal")
        .visible(false)
        .inner_size(1280.0, 800.0)
        .min_inner_size(800.0, 600.0)
        .on_navigation(move |url| {
            log_tauri(
                &HostContext::from_app(nav_app.clone()),
                &format!("[window] navigation label={nav_label} url={url}"),
            );
            true
        })
        .on_page_load(move |window, payload| {
            log_tauri(
                &HostContext::from_app(window.app_handle().clone()),
                &format!(
                    "[window] page-load label={load_label} event={:?} url={}",
                    payload.event(),
                    payload.url()
                ),
            );
        });
    let window = builder.build().map_err(|err| {
        let error = err.to_string();
        log_tauri(
            &HostContext::from_app(app.clone()),
            &format!("[window] build-failed label={window_id} error={error}"),
        );
        error
    })?;
    log_tauri(
        &HostContext::from_app(app.clone()),
        &format!("[window] created label={window_id}"),
    );
    // Place before listening so the startup move is not saved as a user move.
    place_and_show_window(&window);
    attach_window_lifecycle(&window);
    Ok(())
}

// Frame place_and_show_window asked each window for (the computed target,
// not a measurement: on macOS set_position/set_size apply asynchronously).
// A settled frame still matching it is our own placement, not the user's.
#[cfg(feature = "desktop")]
static PROGRAMMATIC_BOUNDS: OnceLock<Mutex<HashMap<String, window_registry::WindowBounds>>> =
    OnceLock::new();

#[cfg(feature = "desktop")]
fn programmatic_bounds() -> &'static Mutex<HashMap<String, window_registry::WindowBounds>> {
    PROGRAMMATIC_BOUNDS.get_or_init(|| Mutex::new(HashMap::new()))
}

#[cfg(feature = "desktop")]
fn is_programmatic_placement(window_id: &str, observed: &window_registry::WindowBounds) -> bool {
    let mut placed = programmatic_bounds().lock().unwrap();
    if placed
        .get(window_id)
        .is_some_and(|expected| window_registry::matches_placement(expected, observed))
    {
        return true;
    }
    placed.remove(window_id);
    false
}

// Move/resize events are saved only once they have settled. On Windows the
// Moved event of a maximize arrives before the maximized state is updated,
// so saving it immediately would store the maximized frame as the size to
// restore.
#[cfg(feature = "desktop")]
const BOUNDS_SETTLE_DELAY: std::time::Duration = std::time::Duration::from_millis(300);

#[cfg(feature = "desktop")]
static BOUNDS_SETTLE: OnceLock<Mutex<window_registry::BoundsSettleTracker>> = OnceLock::new();

#[cfg(feature = "desktop")]
fn bounds_settle() -> &'static Mutex<window_registry::BoundsSettleTracker> {
    BOUNDS_SETTLE.get_or_init(|| Mutex::new(window_registry::BoundsSettleTracker::default()))
}

/// Save the window's frame once no move/resize has arrived for
/// BOUNDS_SETTLE_DELAY. One waiter thread per window at most; it gives up when
/// the window is destroyed meanwhile. Window getters are safe off the main
/// thread: tauri-runtime-wry forwards them to the event loop and waits.
#[cfg(feature = "desktop")]
fn schedule_bounds_save(app: &AppHandle, window_id: &str) {
    let Some(mut seen) = bounds_settle().lock().unwrap().note_event(window_id) else {
        return;
    };
    let app = app.clone();
    let window_id = window_id.to_string();
    std::thread::spawn(move || loop {
        std::thread::sleep(BOUNDS_SETTLE_DELAY);
        let check = bounds_settle().lock().unwrap().check(&window_id, seen);
        match check {
            window_registry::SettleCheck::WaitAgain(latest) => seen = latest,
            window_registry::SettleCheck::Abandon => return,
            window_registry::SettleCheck::Save => {
                let Some(window) = app.get_webview_window(&window_id) else {
                    return;
                };
                if let Some(observed) = observed_window_bounds(&window) {
                    if !is_programmatic_placement(&window_id, &observed) {
                        window_registry::update_window_bounds(&app, &window_id, observed);
                    }
                }
                return;
            }
        }
    });
}

/// Outer frame in physical pixels; `None` while minimized (Windows parks
/// minimized windows at -32000, which must never be saved).
#[cfg(feature = "desktop")]
fn observed_window_bounds(window: &WebviewWindow) -> Option<window_registry::WindowBounds> {
    if window.is_minimized().unwrap_or(false) {
        return None;
    }
    let position = window.outer_position().ok()?;
    let size = window.outer_size().ok()?;
    Some(window_registry::WindowBounds {
        x: position.x as f64,
        y: position.y as f64,
        width: size.width as f64,
        height: size.height as f64,
        maximized: window.is_maximized().unwrap_or(false),
    })
}

#[cfg(feature = "desktop")]
fn place_window(
    window: &WebviewWindow,
    saved: Option<&window_registry::WindowBounds>,
) -> Result<window_registry::WindowPlacement, String> {
    let monitors = window.available_monitors().map_err(|err| err.to_string())?;
    let primary = window.primary_monitor().map_err(|err| err.to_string())?;
    let work_areas = monitors
        .iter()
        .map(|monitor| {
            let area = monitor.work_area();
            window_registry::MonitorWorkArea {
                rect: window_registry::PhysicalRect {
                    x: area.position.x,
                    y: area.position.y,
                    width: area.size.width,
                    height: area.size.height,
                },
                scale_factor: monitor.scale_factor(),
            }
        })
        .collect::<Vec<_>>();
    let primary_index = primary.as_ref().and_then(|primary| {
        monitors.iter().position(|monitor| {
            monitor.name() == primary.name() && monitor.position() == primary.position()
        })
    });
    let placement = window_registry::compute_window_placement(
        saved,
        &work_areas,
        primary_index,
        window_registry::MIN_WINDOW_SIZE,
        window_registry::DEFAULT_WINDOW_SIZE,
    )
    .ok_or_else(|| "no monitors available".to_string())?;
    let rect = placement.rect;
    if cfg!(target_os = "macos") {
        // macOS moves asynchronously and converts physical values with the
        // scale of the screen the window is on now, so request points
        // computed from the target monitor's scale instead.
        let outer = window.outer_size().map_err(|err| err.to_string())?;
        let inner = window.inner_size().map_err(|err| err.to_string())?;
        let current_scale = window.scale_factor().map_err(|err| err.to_string())?;
        let (x, y, width, height) = window_registry::placement_in_points(
            &placement,
            (
                outer.width.saturating_sub(inner.width),
                outer.height.saturating_sub(inner.height),
            ),
            current_scale,
        );
        window
            .set_position(tauri::LogicalPosition::new(x, y))
            .map_err(|err| err.to_string())?;
        window
            .set_size(tauri::LogicalSize::new(width, height))
            .map_err(|err| err.to_string())?;
    } else {
        // Move first so the window adopts the target monitor's scale, then
        // size it. set_size sets the client area, so subtract the frame
        // measured on that monitor to make the outer frame match.
        window
            .set_position(tauri::PhysicalPosition::new(rect.x, rect.y))
            .map_err(|err| err.to_string())?;
        let outer = window.outer_size().map_err(|err| err.to_string())?;
        let inner = window.inner_size().map_err(|err| err.to_string())?;
        let frame_width = outer.width.saturating_sub(inner.width);
        let frame_height = outer.height.saturating_sub(inner.height);
        window
            .set_size(tauri::PhysicalSize::new(
                rect.width.saturating_sub(frame_width).max(1),
                rect.height.saturating_sub(frame_height).max(1),
            ))
            .map_err(|err| err.to_string())?;
    }
    if placement.maximized {
        window.maximize().map_err(|err| err.to_string())?;
    }
    Ok(placement)
}

/// Position a hidden window from its saved bounds, or centre it on the
/// primary work area, then show it. The window is shown even when placement
/// fails so it can never stay invisible.
#[cfg(feature = "desktop")]
pub(crate) fn place_and_show_window(window: &WebviewWindow) {
    let app = window.app_handle().clone();
    let label = window.label().to_string();
    let saved = window_registry::window_bounds(&app, &label);
    let expected = match place_window(window, saved.as_ref()) {
        Ok(placement) => Some(placement.frame()),
        Err(error) => {
            log_tauri(
                &HostContext::from_app(app.clone()),
                &format!("[window] place-failed label={label} error={error}"),
            );
            // Nothing was requested, so the current frame is what will settle.
            observed_window_bounds(window)
        }
    };
    if let Err(error) = window.show() {
        log_tauri(
            &HostContext::from_app(app.clone()),
            &format!("[window] show-failed label={label} error={error}"),
        );
    }
    if let Some(expected) = expected {
        programmatic_bounds()
            .lock()
            .unwrap()
            .insert(label, expected);
    }
}

#[cfg(feature = "desktop")]
fn active_webview_window(app: &AppHandle) -> Option<WebviewWindow> {
    let windows = app.webview_windows();
    windows
        .values()
        .find(|window| window.is_focused().unwrap_or(false))
        .cloned()
        .or_else(|| {
            window_registry::latest_live_window_id(app)
                .and_then(|window_id| app.get_webview_window(&window_id))
        })
        .or_else(|| app.get_webview_window("main"))
        .or_else(|| windows.values().next().cloned())
}

#[cfg(feature = "desktop")]
pub(crate) fn handle_second_instance(app: &AppHandle, args: Vec<String>, _cwd: String) {
    let profile_id = parse_launch_profile_args(args);
    let handle = app.clone();
    // Dispatch outside the native plugin callback; Windows delivers it through
    // WM_COPYDATA and must be able to return promptly to the second process.
    std::thread::spawn(move || {
        log_tauri(
            &HostContext::from_app(handle.clone()),
            &format!(
                "[app] second-instance profile={}",
                profile_id.as_deref().unwrap_or("none")
            ),
        );
        if let Some(profile_id) = profile_id {
            if profile_cmd::profile_get(handle.clone(), profile_id.clone()).is_some() {
                app_open_new_instance(handle, profile_id);
                return;
            }
        }
        let focus_app = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            if let Some(window) = active_webview_window(&focus_app) {
                raise_window(&window);
            }
        });
    });
}

/// Ask the focused window to open the response-time statistics page.
///
/// The only menu item that hands work to the renderer — the other three are
/// answered entirely in Rust. Targeted at one window rather than broadcast so
/// choosing Statistics does not open the page in every window at once.
#[cfg(feature = "desktop")]
pub(crate) fn request_stats_page(app: &AppHandle) {
    let Some(window) = active_webview_window(app) else {
        return;
    };
    let _ = app.emit_to(window.label(), "app:stats-requested", Value::Null);
}

#[cfg(feature = "desktop")]
pub(crate) fn app_new_window_for_active(app: &AppHandle) -> Option<String> {
    let window = active_webview_window(app)?;
    Some(app_new_window(app.clone(), window))
}

#[cfg(feature = "desktop")]
pub(crate) fn app_focus_next_window_from_active(app: &AppHandle) -> bool {
    let Some(window) = active_webview_window(app) else {
        return false;
    };
    app_focus_next_window(app.clone(), window)
}

#[cfg(feature = "desktop")]
fn profile_window_close_request(
    app: &AppHandle,
    window_id: &str,
) -> Option<ProfileWindowCloseRequest> {
    let profile_id = window_registry::profile_id_for_window(app, window_id)?;
    let window_count = window_registry::live_profile_window_count(app, &profile_id);
    if window_count <= 1 {
        return None;
    }
    let window_index = window_registry::window_index(app, window_id);
    if window_index <= 1 {
        return None;
    }
    Some(ProfileWindowCloseRequest {
        window_id: window_id.to_string(),
        profile_id,
        window_index,
        window_count,
    })
}

#[cfg(feature = "desktop")]
fn request_profile_window_close_decision(app: &AppHandle, window_id: &str) {
    let Some(request) = profile_window_close_request(app, window_id) else {
        return;
    };
    if !mark_profile_close_prompt_pending(window_id) {
        return;
    }
    let _ = app.emit_to(window_id, "app:profile-window-close-requested", request);
}

#[cfg(feature = "desktop")]
pub fn attach_window_lifecycle(window: &WebviewWindow) {
    #[cfg(windows)]
    crate::windows_drop::install(window);
    let app = window.app_handle().clone();
    let window_id = window.label().to_string();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            if take_profile_window_close_allowed(&window_id) {
                return;
            }
            if profile_window_close_request(&app, &window_id).is_some() {
                api.prevent_close();
                request_profile_window_close_decision(&app, &window_id);
            }
        } else if matches!(event, WindowEvent::Focused(true)) {
            window_registry::mark_window_active(&app, &window_id);
        } else if matches!(event, WindowEvent::Moved(_) | WindowEvent::Resized(_)) {
            schedule_bounds_save(&app, &window_id);
        } else if matches!(event, WindowEvent::Destroyed) {
            log_tauri(
                &HostContext::from_app(app.clone()),
                &format!("[window] destroyed label={window_id}"),
            );
            bounds_settle().lock().unwrap().forget(&window_id);
            programmatic_bounds().lock().unwrap().remove(&window_id);
            // Release this window's remote connection binding. The shared socket
            // is torn down only if this window was its last referrer, so sibling
            // windows on the same host keep their connection.
            app.state::<RustRemoteClientState>()
                .inner()
                .disconnect(&window_id);
            clear_profile_window_close_state(&window_id);
            if let Some(profile_id) = window_registry::profile_id_for_window(&app, &window_id) {
                if !window_registry::has_other_live_profile_windows(&app, &profile_id, &window_id) {
                    let _ = profile_cmd::deactivate_profile_id(
                        &HostContext::from_app(app.clone()),
                        &profile_id,
                    );
                }
            }
        }
    });
}

fn parse_launch_profile_args<I, S>(args: I) -> Option<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut iter = args.into_iter();
    while let Some(arg) = iter.next() {
        let arg = arg.as_ref();
        if let Some(profile_id) = arg.strip_prefix("--profile=") {
            let profile_id = profile_id.trim();
            if !profile_id.is_empty() {
                return Some(profile_id.to_string());
            }
        }
        if arg == "--profile" {
            if let Some(profile_id) = iter.next() {
                let profile_id = profile_id.as_ref().trim();
                if !profile_id.is_empty() {
                    return Some(profile_id.to_string());
                }
            }
        }
    }
    None
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub fn app_get_window_id(window: WebviewWindow) -> String {
    window.label().to_string()
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub fn app_get_window_index(app: AppHandle, window: WebviewWindow) -> u32 {
    window_registry::window_index(&app, window.label())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub fn app_get_launch_profile() -> Option<String> {
    parse_launch_profile_args(std::env::args())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub fn app_get_window_profile(app: AppHandle, window: WebviewWindow) -> Option<String> {
    Some(window_registry::get_entry(&app, window.label()).profile_id)
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub fn app_set_title(window: WebviewWindow, title: String) -> Result<(), String> {
    window.set_title(&title).map_err(|err| err.to_string())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub fn app_resolve_profile_window_close(
    app: AppHandle,
    window: WebviewWindow,
    action: String,
) -> bool {
    let Some(action) = parse_profile_window_close_action(&action) else {
        return false;
    };
    let window_id = window.label().to_string();
    clear_profile_close_prompt_pending(&window_id);
    if action == ProfileWindowCloseAction::Cancel {
        return false;
    }
    if action == ProfileWindowCloseAction::RemoveFromProfile {
        let _ = window_registry::remove_profile_window_entry(&app, &window_id);
    }
    allow_profile_window_close(&window_id);
    window.close().is_ok()
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub fn app_new_window(app: AppHandle, window: WebviewWindow) -> String {
    let current = window_registry::get_entry(&app, window.label());
    if let Some(id) = remote_app_new_window(&app, window.label(), &current.profile_id) {
        let _ =
            window_registry::create_empty_entry_with_id_for_profile(&app, &id, &current.profile_id);
        let _ = build_window(&app, &id, &current.profile_id);
        return id;
    }
    app_new_window_for_profile(&app, &current.profile_id)
}

#[cfg(feature = "desktop")]
pub(crate) fn app_new_window_for_profile(app: &AppHandle, profile_id: &str) -> String {
    let entry = window_registry::create_empty_entry_for_profile(app, profile_id);
    let id = entry.id;
    let _ = build_window(app, &id, profile_id);
    id
}

#[cfg(feature = "desktop")]
fn remote_app_new_window(app: &AppHandle, window_label: &str, profile_id: &str) -> Option<String> {
    let profile = profile_cmd::profile_get(app.clone(), profile_id.to_string())?;
    if profile.kind != "remote" {
        return None;
    }
    let target_profile_id = profile
        .remote_profile_id
        .unwrap_or_else(|| "default".to_string());
    let remote_client = app.state::<RustRemoteClientState>().inner().clone();
    let result = remote_client.invoke(
        window_label,
        "app:new-window",
        vec![Value::String(target_profile_id)],
        REMOTE_APP_TIMEOUT,
    );
    match result {
        Ok(Value::String(id)) if !id.trim().is_empty() => Some(id),
        Ok(Value::Object(obj)) => obj
            .get("windowId")
            .and_then(Value::as_str)
            .filter(|id| !id.trim().is_empty())
            .map(str::to_string),
        Ok(other) => {
            log_tauri(
                &HostContext::from_app(app.clone()),
                &format!("[remote-client] app:new-window returned unexpected payload={other}"),
            );
            None
        }
        Err(err) => {
            log_tauri(
                &HostContext::from_app(app.clone()),
                &format!("[remote-client] app:new-window failed: {err}"),
            );
            None
        }
    }
}

// Returns true exactly once for a window that was just created via
// app_new_window (Cmd+N). The renderer reads this on init to skip
// profile.load(), which would otherwise overwrite the empty snapshot
// with the bound profile's saved workspaces.
#[cfg(feature = "desktop")]
#[tauri::command]
pub fn app_take_fresh_window_flag(app: AppHandle, window: WebviewWindow) -> bool {
    window_registry::take_fresh_window_flag(&app, window.label())
}

fn next_window_label(mut labels: Vec<String>, current: &str) -> Option<String> {
    if labels.is_empty() {
        return None;
    }
    labels.sort();
    labels
        .iter()
        .position(|label| label == current)
        .map(|idx| labels[(idx + 1) % labels.len()].clone())
        .or_else(|| labels.first().cloned())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub fn app_focus_next_window(app: AppHandle, window: WebviewWindow) -> bool {
    let windows = app.webview_windows();
    if windows.len() <= 1 {
        return false;
    }
    let current = window.label().to_string();
    let next = next_window_label(windows.keys().cloned().collect(), &current);
    if let Some(label) = next {
        if let Some(win) = app.get_webview_window(&label) {
            raise_window(&win);
            return true;
        }
    }
    false
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub fn app_open_new_instance(app: AppHandle, profile_id: String) -> OpenNewInstanceResult {
    let state = app.state::<WindowOpenState>();
    let _request = state.requests.lock().unwrap();
    let _ = profile_cmd::activate_profile_id(&HostContext::from_app(app.clone()), &profile_id);
    let entries = window_registry::entries_for_profile(&app, &profile_id);
    let reusable_ids = state.reusable_window_ids(&profile_id, || {
        entries
            .iter()
            .filter(|entry| app.get_webview_window(&entry.id).is_some())
            .map(|entry| entry.id.clone())
            .collect()
    });
    if !reusable_ids.is_empty() {
        if let Some(entry) = entries
            .iter()
            .filter(|entry| app.get_webview_window(&entry.id).is_some())
            .max_by_key(|entry| entry.last_active_at)
        {
            if let Some(win) = app.get_webview_window(&entry.id) {
                raise_window(&win);
            }
        }
        return OpenNewInstanceResult {
            already_open: true,
            window_ids: reusable_ids,
            error: None,
        };
    }

    let created = window_registry::create_entries_for_profile(&app, &profile_id);
    let mut ids = Vec::new();
    for entry in &created {
        if let Err(error) = build_window(&app, &entry.id, &profile_id) {
            return OpenNewInstanceResult {
                already_open: false,
                window_ids: ids,
                error: Some(error),
            };
        }
        ids.push(entry.id.clone());
    }
    OpenNewInstanceResult {
        already_open: false,
        window_ids: ids,
        error: None,
    }
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub fn app_restore_active_profiles(
    app: AppHandle,
    current_profile_id: Option<String>,
) -> Vec<String> {
    {
        let mut done = active_profile_restore_done().lock().unwrap();
        if *done {
            return Vec::new();
        }
        *done = true;
    }

    let response = profile_cmd::profile_list(app.clone());
    let targets = active_profiles_to_restore(
        &response.active_profile_ids,
        current_profile_id.as_deref(),
        &response.profiles,
    );
    let mut restored = Vec::new();
    for profile_id in targets {
        let result = app_open_new_instance(app.clone(), profile_id);
        restored.extend(result.window_ids);
    }
    restored
}

fn badge_count_value(count: i64) -> Option<i64> {
    if count > 0 {
        Some(count)
    } else {
        None
    }
}

// The Dock badge has two sources: pending actions (permission requests,
// questions) that the renderer reports through `app_set_dock_badge`, and
// unread agent completions that the host tracks in its notification list.
// The host combines them so a completion reaches the badge even while the
// window is in the background and its webview is throttled.
#[cfg_attr(not(feature = "desktop"), allow(dead_code))]
static DOCK_BADGE_PENDING: AtomicI64 = AtomicI64::new(0);
#[cfg_attr(not(feature = "desktop"), allow(dead_code))]
static DOCK_BADGE_COMPLETIONS: AtomicI64 = AtomicI64::new(0);

#[cfg_attr(not(feature = "desktop"), allow(dead_code))]
fn dock_badge_total(pending: i64, completions: i64, settings: &Value) -> i64 {
    if settings.get("showDockBadge").and_then(Value::as_bool) == Some(false) {
        return 0;
    }
    pending.max(0).saturating_add(completions.max(0))
}

#[cfg(feature = "desktop")]
pub(crate) fn apply_dock_badge(app: &AppHandle) {
    let settings = HostContext::from_app(app.clone())
        .data_dir_opt()
        .and_then(|dir| crate::commands::settings::settings_load_impl(&dir).ok().flatten())
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .unwrap_or(Value::Null);
    let total = dock_badge_total(
        DOCK_BADGE_PENDING.load(Ordering::SeqCst),
        DOCK_BADGE_COMPLETIONS.load(Ordering::SeqCst),
        &settings,
    );
    let badge = badge_count_value(total);
    for window in app.webview_windows().values() {
        let _ = window.set_badge_count(badge);
    }
}

/// Called by the notification list whenever it changes.
#[cfg(feature = "desktop")]
pub(crate) fn set_dock_badge_completions(app: &AppHandle, count: i64) {
    if DOCK_BADGE_COMPLETIONS.swap(count, Ordering::SeqCst) != count {
        apply_dock_badge(app);
    }
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub fn app_set_dock_badge(app: AppHandle, count: i64) {
    DOCK_BADGE_PENDING.store(count, Ordering::SeqCst);
    apply_dock_badge(&app);
}

/// OS toast for an agent completion. The renderer decides *whether* to notify
/// (notifyOnComplete / notifyOnlyBackground / notifySound live in its settings
/// store and need `document.hasFocus()`); this only performs the delivery.
/// Failures are logged, not surfaced: a missing notification backend must not
/// break the completion flow that triggered it.
///
/// Windows goes through WinRT directly so a click on the toast can bring the
/// window that fired it back to the front and switch it to `workspace_id`.
/// The plugin path (other platforms) has no activation callback; macOS
/// activates the app on its own when a notification is clicked.
#[cfg(feature = "desktop")]
#[tauri::command]
pub fn app_notify(
    app: AppHandle,
    window: WebviewWindow,
    title: String,
    body: Option<String>,
    workspace_id: Option<String>,
) {
    let body = body.filter(|b| !b.trim().is_empty());
    #[cfg(windows)]
    {
        notify_windows_toast(
            app,
            window.label().to_string(),
            title,
            body,
            workspace_id,
            true,
        );
    }
    #[cfg(not(windows))]
    {
        let _ = (window, workspace_id);
        use tauri_plugin_notification::NotificationExt;
        let mut builder = app.notification().builder().title(title);
        if let Some(body) = body {
            builder = builder.body(body);
        }
        if let Err(err) = builder.show() {
            log_tauri(
                &HostContext::from_app(app.clone()),
                &format!("[notify] OS notification failed: {err}"),
            );
        }
    }
}

// Sound names understood by the notification backends: macOS maps this one to
// the system's default notification sound; Linux uses the freedesktop sound
// theme name for an incoming message.
#[cfg(all(feature = "desktop", target_os = "macos"))]
const COMPLETION_TOAST_SOUND: &str = "NSUserNotificationDefaultSoundName";
#[cfg(all(feature = "desktop", not(windows), not(target_os = "macos")))]
const COMPLETION_TOAST_SOUND: &str = "message-new-instant";

/// Host-side completion toast (see notification::add_entry). Windows uses the
/// WinRT path so a click can refocus the window and workspace; elsewhere the
/// notification plugin delivers it.
#[cfg(feature = "desktop")]
pub(crate) fn notify_completion_toast(
    app: AppHandle,
    window_label: String,
    title: String,
    body: Option<String>,
    workspace_id: Option<String>,
    sound: bool,
) {
    #[cfg(windows)]
    notify_windows_toast(app, window_label, title, body, workspace_id, sound);
    #[cfg(not(windows))]
    {
        let _ = (window_label, workspace_id);
        use tauri_plugin_notification::NotificationExt;
        let mut builder = app.notification().builder().title(title);
        if let Some(body) = body.filter(|b| !b.trim().is_empty()) {
            builder = builder.body(body);
        }
        if sound {
            builder = builder.sound(COMPLETION_TOAST_SOUND);
        }
        if let Err(err) = builder.show() {
            log_tauri(&HostContext::from_app(app.clone()), &format!("[notify] OS notification failed: {err}"));
        }
    }
}

#[cfg(all(feature = "desktop", windows))]
pub(crate) fn notify_windows_toast(
    app: AppHandle,
    window_label: String,
    title: String,
    body: Option<String>,
    workspace_id: Option<String>,
    sound: bool,
) {
    use tauri_winrt_notification::{Duration as ToastDuration, Sound, Toast};
    // Same AppUserModelID rule as tauri-plugin-notification: the installed
    // app's identifier (its Start Menu shortcut carries that AUMID, which is
    // what lets the toast show at all); a dev build borrows PowerShell's.
    let installed = tauri::utils::platform::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|dir| dir.display().to_string()))
        .map(|dir| !(dir.ends_with(r"\target\debug") || dir.ends_with(r"\target\release")))
        .unwrap_or(true);
    let app_id = if installed {
        app.config().identifier.clone()
    } else {
        Toast::POWERSHELL_APP_ID.to_string()
    };
    let icon = app
        .path()
        .resource_dir()
        .ok()
        .map(|dir| dir.join("icons").join("icon.png"))
        .filter(|path| path.is_file());
    // Toast holds WinRT handles and is not Send: build and show it on the
    // thread that owns it. Only Send inputs cross into the thread.
    std::thread::spawn(move || {
        let click_app = app.clone();
        let click_label = window_label.clone();
        let mut toast = Toast::new(&app_id)
            .title(&title)
            .text1(body.as_deref().unwrap_or(""))
            .duration(ToastDuration::Short)
            .sound(if sound { Some(Sound::Default) } else { None })
            .on_activated(move |_action| {
                crate::commands::notification::focus_window_and_workspace(
                    &click_app,
                    &click_label,
                    workspace_id.as_deref(),
                );
                Ok(())
            });
        if let Some(icon) = icon.as_deref() {
            toast = toast.icon(icon, tauri_winrt_notification::IconCrop::Square, "");
        }
        if let Err(err) = toast.show() {
            log_tauri(
                &HostContext::from_app(app),
                &format!("[notify] OS notification failed: {err}"),
            );
        }
    });
}

/// Real OS version string (Windows: `"MAJOR.MINOR.BUILD"`, e.g.
/// `"10.0.26220"`). The renderer uses the build number to decide whether
/// xterm's Windows ConPTY line-wrapping heuristics should apply — they only
/// matter below build 21376, and a caller that cannot resolve a build number
/// must treat that as "unknown", not "old ConPTY".
#[cfg(feature = "desktop")]
#[tauri::command]
pub fn app_get_system_version() -> String {
    os_version_string()
}

/// `GetVersionExW` is deliberately avoided: it is subject to application
/// manifest compatibility shims and can silently report a stale Windows
/// version. `RtlGetVersion` is unaffected by that shim.
#[cfg(all(feature = "desktop", target_os = "windows"))]
fn os_version_string() -> String {
    use windows_sys::Wdk::System::SystemServices::RtlGetVersion;
    use windows_sys::Win32::System::SystemInformation::OSVERSIONINFOW;

    let mut info: OSVERSIONINFOW = unsafe { std::mem::zeroed() };
    info.dwOSVersionInfoSize = std::mem::size_of::<OSVERSIONINFOW>() as u32;
    let status = unsafe { RtlGetVersion(&mut info) };
    if status != 0 {
        return String::new();
    }
    format!(
        "{}.{}.{}",
        info.dwMajorVersion, info.dwMinorVersion, info.dwBuildNumber
    )
}

#[cfg(all(feature = "desktop", not(target_os = "windows")))]
fn os_version_string() -> String {
    String::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn open_new_instance_serializes_camel_case() {
        let r = OpenNewInstanceResult {
            already_open: false,
            window_ids: vec!["w1".into()],
            error: None,
        };
        let json = serde_json::to_string(&r).unwrap();
        assert!(json.contains("\"alreadyOpen\":false"), "got: {json}");
        assert!(json.contains("\"windowIds\":[\"w1\"]"), "got: {json}");
        assert!(!json.contains("already_open"), "snake_case leaked: {json}");
    }

    #[test]
    fn profile_window_close_request_serializes_camel_case() {
        let request = ProfileWindowCloseRequest {
            window_id: "profile-default-1".into(),
            profile_id: "default".into(),
            window_index: 2,
            window_count: 3,
        };
        let json = serde_json::to_string(&request).unwrap();
        assert!(
            json.contains("\"windowId\":\"profile-default-1\""),
            "got: {json}"
        );
        assert!(json.contains("\"profileId\":\"default\""), "got: {json}");
        assert!(json.contains("\"windowIndex\":2"), "got: {json}");
        assert!(json.contains("\"windowCount\":3"), "got: {json}");
    }

    #[test]
    fn parse_profile_window_close_action_accepts_expected_values() {
        assert_eq!(
            parse_profile_window_close_action("temporary"),
            Some(ProfileWindowCloseAction::Temporary)
        );
        assert_eq!(
            parse_profile_window_close_action("removeFromProfile"),
            Some(ProfileWindowCloseAction::RemoveFromProfile)
        );
        assert_eq!(
            parse_profile_window_close_action("cancel"),
            Some(ProfileWindowCloseAction::Cancel)
        );
        assert_eq!(parse_profile_window_close_action("remove"), None);
    }

    #[test]
    fn badge_count_value_clears_non_positive_counts() {
        assert_eq!(badge_count_value(0), None);
        assert_eq!(badge_count_value(-1), None);
        assert_eq!(badge_count_value(42), Some(42));
    }

    #[test]
    fn dock_badge_adds_unread_completions_to_pending_actions() {
        let defaults = serde_json::json!({});
        assert_eq!(dock_badge_total(0, 0, &defaults), 0);
        assert_eq!(dock_badge_total(0, 2, &defaults), 2, "completions alone must light the badge");
        assert_eq!(dock_badge_total(1, 2, &defaults), 3);
        assert_eq!(dock_badge_total(-1, 1, &defaults), 1);
        assert_eq!(dock_badge_total(i64::MAX, 1, &defaults), i64::MAX);
        assert_eq!(dock_badge_total(0, 2, &serde_json::json!({ "showDockBadge": true })), 2);
        assert_eq!(dock_badge_total(1, 2, &serde_json::json!({ "showDockBadge": false })), 0);
    }

    #[test]
    fn parse_launch_profile_supports_equals_and_split_args() {
        assert_eq!(
            parse_launch_profile_args(["bat", "--profile=remote-1"]),
            Some("remote-1".into())
        );
        assert_eq!(
            parse_launch_profile_args(["bat", "--profile", "local-2"]),
            Some("local-2".into())
        );
        assert_eq!(parse_launch_profile_args(["bat", "--profile="]), None);
    }

    #[cfg(feature = "desktop")]
    #[test]
    fn profile_open_reuses_a_queued_window_before_webview_creation() {
        let state = WindowOpenState::default();
        assert!(state.queue("bat-first", "bat"));
        // The startup anchor has returned, but there is no live webview yet.
        // Active-profile restoration must reuse the reservation for that profile.
        assert_eq!(
            state.reusable_window_ids("bat", Vec::new),
            vec!["bat-first"]
        );
        assert!(state.reusable_window_ids("game", Vec::new).is_empty());
        // During the transition to live, the same window is returned only once.
        assert_eq!(
            state.reusable_window_ids("bat", || {
                state.finish("bat-first");
                vec!["bat-first".into()]
            }),
            vec!["bat-first"]
        );
        state.finish("bat-first");
        assert_eq!(
            state.reusable_window_ids("bat", || vec!["bat-first".into()]),
            vec!["bat-first"]
        );
        assert!(state.reusable_window_ids("bat", Vec::new).is_empty());
    }

    #[cfg(feature = "desktop")]
    #[test]
    fn queued_window_can_be_retried_after_build_or_schedule_failure() {
        let state = WindowOpenState::default();
        assert!(state.queue("bat-first", "bat"));
        assert!(!state.queue("bat-first", "bat"));
        state.finish("bat-first");
        assert!(state.reusable_window_ids("bat", Vec::new).is_empty());
        assert!(state.queue("bat-first", "bat"));
    }

    #[cfg(feature = "desktop")]
    #[test]
    fn concurrent_window_build_requests_reserve_the_label_once() {
        let state = WindowOpenState::default();
        let reservations = std::thread::scope(|scope| {
            let workers = (0..8)
                .map(|_| scope.spawn(|| state.queue("bat-first", "bat")))
                .collect::<Vec<_>>();
            workers
                .into_iter()
                .map(|worker| worker.join().unwrap())
                .filter(|queued| *queued)
                .count()
        });
        assert_eq!(reservations, 1);
    }

    #[test]
    fn next_window_label_wraps_and_defaults_to_first_label() {
        let labels = vec![
            "profile-default-300-3".to_string(),
            "main".to_string(),
            "profile-default-100-1".to_string(),
        ];

        assert_eq!(
            next_window_label(labels.clone(), "profile-default-300-3").as_deref(),
            Some("main")
        );
        assert_eq!(
            next_window_label(labels.clone(), "missing").as_deref(),
            Some("main")
        );
        assert_eq!(next_window_label(Vec::new(), "main"), None);
    }

    #[test]
    fn active_profiles_restore_skips_current_and_duplicates() {
        let ids = vec![
            "default".to_string(),
            "work".to_string(),
            "work".to_string(),
            "".to_string(),
            "remote".to_string(),
        ];
        let profiles = vec![
            profile_entry("default", "local"),
            profile_entry("work", "local"),
            profile_entry("remote", "local"),
        ];
        assert_eq!(
            active_profiles_to_restore(&ids, Some("default"), &profiles),
            vec!["work".to_string(), "remote".to_string()]
        );
        assert_eq!(
            active_profiles_to_restore(&ids, Some("work"), &profiles),
            vec!["default".to_string(), "remote".to_string()]
        );
    }

    #[test]
    fn active_profiles_restore_skips_remote_profiles_without_connection_info() {
        let ids = vec![
            "bat".to_string(),
            "remote-missing-token".to_string(),
            "remote-ready".to_string(),
        ];
        let mut missing_token = profile_entry("remote-missing-token", "remote");
        missing_token.remote_host = Some("192.168.1.2".into());
        missing_token.remote_fingerprint = Some("AA:BB".into());
        let mut ready = profile_entry("remote-ready", "remote");
        ready.remote_host = Some("192.168.1.3".into());
        ready.remote_token = Some("token".into());
        ready.remote_fingerprint = Some("CC:DD".into());
        let profiles = vec![profile_entry("bat", "local"), missing_token, ready];

        assert_eq!(
            active_profiles_to_restore(&ids, Some("bat"), &profiles),
            vec!["remote-ready".to_string()]
        );
    }

    fn profile_entry(id: &str, kind: &str) -> profile_cmd::ProfileEntry {
        profile_cmd::ProfileEntry {
            id: id.into(),
            name: id.into(),
            kind: kind.into(),
            remote_host: None,
            remote_port: None,
            remote_token: None,
            remote_fingerprint: None,
            remote_profile_id: None,
            remote_profile_name: None,
            ssh_target: None,
            created_at: 0,
            updated_at: 0,
        }
    }

    #[cfg(feature = "desktop")]
    #[test]
    fn renderer_url_uses_app_url_for_dynamic_windows() {
        let url = renderer_url("index.html?detached=w1");
        match url {
            WebviewUrl::App(path) => {
                assert_eq!(path.to_string_lossy(), "index.html?detached=w1")
            }
            other => panic!("expected Tauri app URL, got {other:?}"),
        }
    }

    #[test]
    fn tauri_log_line_has_tauri_prefix() {
        let line = tauri_log_line("hello");
        assert!(line.contains(" [tauri] hello\n"));
    }

    #[cfg(not(feature = "desktop"))]
    #[test]
    fn diagnostic_file_redacts_connection_credentials() {
        use crate::host_context::HeadlessHost;
        use std::sync::Arc;
        let dir =
            std::env::temp_dir().join(format!("bat-log-redaction-{:032x}", rand::random::<u128>()));
        let ctx = HostContext::from_headless(Arc::new(HeadlessHost::new(
            Some(dir.clone()),
            Arc::new(|_, _| {}),
        )));
        log_tauri(
            &ctx,
            "upgrade failed wss://example.invalid?token=fixture-secret&fp=AA",
        );
        log_tauri(
            &ctx,
            r#"auth {"token":"fixture-secret","remoteToken":"second-secret"}"#,
        );
        // The shared log writer batches asynchronously; wait for both queued
        // lines before checking the durable file or removing its directory.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        let text = loop {
            let text = std::fs::read_to_string(dir.join("logs/debug.log")).unwrap_or_default();
            if text.lines().count() >= 2 || std::time::Instant::now() >= deadline {
                break text;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        };
        std::fs::remove_dir_all(dir).unwrap();
        assert!(!text.contains("fixture-secret") && !text.contains("second-secret"));
        assert!(text.contains("?token=[REDACTED]&fp=AA"));
        assert!(text.contains(r#""remoteToken":"[REDACTED]""#));
    }

    #[cfg(feature = "desktop")]
    #[test]
    fn system_version_string_is_well_formed_on_windows() {
        let version = os_version_string();
        #[cfg(target_os = "windows")]
        {
            let parts: Vec<&str> = version.split('.').collect();
            assert_eq!(
                parts.len(),
                3,
                "expected MAJOR.MINOR.BUILD, got: {version:?}"
            );
            for part in &parts {
                assert!(
                    !part.is_empty() && part.chars().all(|c| c.is_ascii_digit()),
                    "non-numeric segment in {version:?}"
                );
            }
            // A manifest-shimmed API (GetVersionExW style) reports builds like
            // 9200/9600; any real Windows 10+ machine is >= 10240 (Win10 RTM).
            let build: u32 = parts[2].parse().expect("numeric build segment");
            assert!(
                build >= 10240,
                "expected Windows build >= 10240, got {build}"
            );
        }
        #[cfg(not(target_os = "windows"))]
        {
            // Non-Windows: an empty placeholder is an acceptable "unknown".
            let _ = version;
        }
    }
}
