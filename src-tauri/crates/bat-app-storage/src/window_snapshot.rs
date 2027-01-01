//! Workspace/window snapshots and their persistent formats, without window APIs.
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};
pub const DEFAULT_PROFILE_ID: &str = "default";
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowSnapshot {
    #[serde(default)]
    pub workspaces: Value,
    #[serde(default)]
    pub active_workspace_id: Option<String>,
    #[serde(default)]
    pub active_group: Option<String>,
    #[serde(default)]
    pub terminals: Value,
    #[serde(default)]
    pub active_terminal_id: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_lenient_bounds"
    )]
    pub bounds: Option<WindowBounds>,
}

/// Outer window frame in physical pixels. When `maximized` is set, the
/// geometry is the size the window returns to when it is un-maximized.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    #[serde(default)]
    pub maximized: bool,
}

impl WindowBounds {
    pub fn is_usable(&self) -> bool {
        [self.x, self.y, self.width, self.height]
            .iter()
            .all(|value| value.is_finite())
            && self.width >= 100.0
            && self.height >= 100.0
    }
}

// A malformed bounds value must not make the whole windows.json unreadable.
fn deserialize_lenient_bounds<'de, D>(deserializer: D) -> Result<Option<WindowBounds>, D::Error>
where
    D: Deserializer<'de>,
{
    let value = Option::<Value>::deserialize(deserializer)?;
    Ok(value.and_then(|value| serde_json::from_value(value).ok()))
}

/// Replace a window's workspace content while keeping its own position.
pub fn snapshot_with_bounds(value: Value, bounds: Option<WindowBounds>) -> WindowSnapshot {
    WindowSnapshot {
        bounds,
        ..snapshot_from_workspace_value(value)
    }
}

/// A saved window (windows.json entry or profile window) keeps its bounds; a
/// malformed value is dropped rather than failing the whole window.
fn snapshot_from_saved_window(value: Value) -> WindowSnapshot {
    let bounds = value
        .get("bounds")
        .cloned()
        .and_then(|bounds| serde_json::from_value::<WindowBounds>(bounds).ok());
    snapshot_with_bounds(value, bounds)
}

/// A detached window starts from its parent's content but not its position,
/// otherwise it would open exactly on top of the parent.
pub fn detached_snapshot(parent: &WindowSnapshot) -> WindowSnapshot {
    WindowSnapshot {
        bounds: None,
        ..parent.clone()
    }
}

/// Bounds to persist after the window reported `observed`, or `None` when
/// nothing changed. While maximized only the flag changes, keeping the
/// restored geometry.
pub fn next_window_bounds(
    current: Option<&WindowBounds>,
    observed: WindowBounds,
) -> Option<WindowBounds> {
    if !observed.is_usable() {
        return None;
    }
    let next = match (observed.maximized, current) {
        // The maximized frame is the monitor, not the user's choice of size;
        // remember only that it is maximized.
        (true, Some(current)) => WindowBounds {
            maximized: true,
            ..*current
        },
        _ => observed,
    };
    if current == Some(&next) {
        None
    } else {
        Some(next)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PhysicalRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MonitorWorkArea {
    /// `Monitor::work_area()` in physical pixels (excludes the taskbar/dock).
    pub rect: PhysicalRect,
    pub scale_factor: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WindowPlacement {
    /// Outer frame in physical pixels.
    pub rect: PhysicalRect,
    pub maximized: bool,
    /// Scale factor of the monitor the frame is on.
    pub scale_factor: f64,
}

pub const DEFAULT_WINDOW_SIZE: (f64, f64) = (1280.0, 800.0);
pub const MIN_WINDOW_SIZE: (f64, f64) = (800.0, 600.0);

/// Where to put a window, without touching any window API.
///
/// A saved frame whose title bar is still on some work area is kept there,
/// shrunk and moved as needed to fit that work area. Otherwise (no record, or
/// its monitor is gone) the window is centred on the primary work area. Sizes
/// are in logical pixels and scaled by the chosen monitor; a work area
/// smaller than `min_logical` wins over the minimum. `None` when no monitor
/// is known.
pub fn compute_window_placement(
    saved: Option<&WindowBounds>,
    monitors: &[MonitorWorkArea],
    primary_index: Option<usize>,
    min_logical: (f64, f64),
    default_logical: (f64, f64),
) -> Option<WindowPlacement> {
    let primary = primary_index
        .and_then(|index| monitors.get(index))
        .or_else(|| monitors.first())?;
    let saved = saved.filter(|saved| saved.is_usable());
    let home = saved.and_then(|saved| monitor_holding_title_bar(saved, monitors));
    let monitor = home.unwrap_or(primary);
    let area = monitor.rect;
    let scale = if monitor.scale_factor.is_finite() && monitor.scale_factor > 0.0 {
        monitor.scale_factor
    } else {
        1.0
    };
    let to_physical = |logical: f64| (logical * scale).round().max(1.0) as u32;
    let (wanted_width, wanted_height) = match saved {
        Some(saved) => (saved.width.round() as u32, saved.height.round() as u32),
        None => (
            to_physical(default_logical.0),
            to_physical(default_logical.1),
        ),
    };
    // The minimum applies first, then the work area caps it: a work area
    // smaller than the minimum wins.
    let width = wanted_width
        .max(to_physical(min_logical.0))
        .min(area.width)
        .max(1);
    let height = wanted_height
        .max(to_physical(min_logical.1))
        .min(area.height)
        .max(1);
    let (x, y) = match (saved, home) {
        (Some(saved), Some(_)) => (
            clamp_into(saved.x.round() as i64, area.x, area.width, width),
            clamp_into(saved.y.round() as i64, area.y, area.height, height),
        ),
        _ => (
            area.x + (area.width.saturating_sub(width) / 2) as i32,
            area.y + (area.height.saturating_sub(height) / 2) as i32,
        ),
    };
    Some(WindowPlacement {
        rect: PhysicalRect {
            x,
            y,
            width,
            height,
        },
        maximized: saved.is_some_and(|saved| saved.maximized),
        scale_factor: scale,
    })
}

/// A placement in points (logical pixels): `(x, y, inner_width, inner_height)`.
///
/// macOS takes window positions and sizes in points. tao converts a physical
/// value with the scale of the screen the window is on *now* and applies the
/// move asynchronously, so physical values would land wrong when the target
/// monitor has another scale. Physical coordinates there are points times the
/// scale of the monitor they belong to, so dividing by the target monitor's
/// scale gives the points to request. `frame_physical` is the outer minus
/// inner size measured at `current_scale` (the title bar on macOS).
pub fn placement_in_points(
    placement: &WindowPlacement,
    frame_physical: (u32, u32),
    current_scale: f64,
) -> (f64, f64, f64, f64) {
    let positive = |scale: f64| {
        if scale.is_finite() && scale > 0.0 {
            scale
        } else {
            1.0
        }
    };
    let target = positive(placement.scale_factor);
    let current = positive(current_scale);
    let rect = placement.rect;
    let frame_width = frame_physical.0 as f64 / current;
    let frame_height = frame_physical.1 as f64 / current;
    (
        rect.x as f64 / target,
        rect.y as f64 / target,
        (rect.width as f64 / target - frame_width).max(1.0),
        (rect.height as f64 / target - frame_height).max(1.0),
    )
}

// How far below the top edge the title bar is probed, and how much of it has
// to be on screen for the window to still be draggable there.
const TITLE_BAR_PROBE_PX: f64 = 16.0;
const TITLE_BAR_MIN_VISIBLE_PX: f64 = 64.0;

/// The work area showing most of the saved frame's title bar, if any shows
/// enough of it to grab. Without one the window could not be dragged back.
fn monitor_holding_title_bar<'a>(
    saved: &WindowBounds,
    monitors: &'a [MonitorWorkArea],
) -> Option<&'a MonitorWorkArea> {
    let probe_y = saved.y + TITLE_BAR_PROBE_PX.min(saved.height / 2.0);
    let needed = TITLE_BAR_MIN_VISIBLE_PX.min(saved.width);
    monitors
        .iter()
        .filter_map(|monitor| {
            let area = monitor.rect;
            let top = area.y as f64;
            let bottom = top + area.height as f64;
            if probe_y < top || probe_y >= bottom {
                return None;
            }
            let left = (area.x as f64).max(saved.x);
            let right = (area.x as f64 + area.width as f64).min(saved.x + saved.width);
            let visible = right - left;
            (visible >= needed).then_some((monitor, visible))
        })
        .max_by(|a, b| a.1.total_cmp(&b.1))
        .map(|(monitor, _)| monitor)
}

/// Clamp a start coordinate so a span of `size` stays inside
/// `[area_start, area_start + area_size)`. `size` never exceeds `area_size`.
fn clamp_into(start: i64, area_start: i32, area_size: u32, size: u32) -> i32 {
    let low = area_start as i64;
    let high = low + area_size as i64 - size as i64;
    start.clamp(low, high.max(low)) as i32
}

impl WindowPlacement {
    /// The frame this placement is expected to produce, for telling our own
    /// placement apart from a later user move.
    pub fn frame(&self) -> WindowBounds {
        WindowBounds {
            x: self.rect.x as f64,
            y: self.rect.y as f64,
            width: self.rect.width as f64,
            height: self.rect.height as f64,
            maximized: self.maximized,
        }
    }
}

/// How far each edge may drift from the requested frame and still count as
/// our own placement (rounding of scaled frames, async moves on macOS).
pub const PLACEMENT_TOLERANCE_PX: f64 = 2.0;

/// Whether `observed` is the frame a placement asked for: every edge within
/// [`PLACEMENT_TOLERANCE_PX`], or both maximized.
pub fn matches_placement(expected: &WindowBounds, observed: &WindowBounds) -> bool {
    // A maximized frame is the monitor's, so only the state is comparable.
    if expected.maximized || observed.maximized {
        return expected.maximized && observed.maximized;
    }
    let near = |a: f64, b: f64| (a - b).abs() <= PLACEMENT_TOLERANCE_PX;
    near(expected.x, observed.x)
        && near(expected.y, observed.y)
        && near(expected.x + expected.width, observed.x + observed.width)
        && near(expected.y + expected.height, observed.y + observed.height)
}

/// What a settle waiter should do after its delay.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SettleCheck {
    /// No move/resize arrived since: read the frame now and save it.
    Save,
    /// More events arrived; wait again for this generation.
    WaitAgain(u64),
    /// The window is gone; drop the pending save.
    Abandon,
}

#[derive(Debug, Default, Clone, Copy)]
struct SettleState {
    generation: u64,
    waiting: bool,
}

/// Per-window debounce for move/resize events. A burst of events (a drag, or
/// the Moved/Resized pair Windows sends before a maximize has updated its
/// state) is saved once, from the frame read after the burst has settled.
#[derive(Debug, Default)]
pub struct BoundsSettleTracker {
    windows: HashMap<String, SettleState>,
}

impl BoundsSettleTracker {
    /// Record a move/resize. Returns the generation a new waiter should
    /// watch, or `None` when a waiter for this window is already pending.
    pub fn note_event(&mut self, window_id: &str) -> Option<u64> {
        let state = self.windows.entry(window_id.to_string()).or_default();
        state.generation = state.generation.wrapping_add(1);
        if state.waiting {
            return None;
        }
        state.waiting = true;
        Some(state.generation)
    }

    /// Called by the waiter after the settle delay with the generation it
    /// was watching.
    pub fn check(&mut self, window_id: &str, seen: u64) -> SettleCheck {
        let Some(state) = self.windows.get_mut(window_id) else {
            return SettleCheck::Abandon;
        };
        if state.generation == seen {
            state.waiting = false;
            SettleCheck::Save
        } else {
            SettleCheck::WaitAgain(state.generation)
        }
    }

    /// The window closed; any pending waiter abandons its save.
    pub fn forget(&mut self, window_id: &str) {
        self.windows.remove(window_id);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowEntry {
    pub id: String,
    pub profile_id: String,
    #[serde(flatten)]
    pub snapshot: WindowSnapshot,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detached_workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detached_parent_window_id: Option<String>,
    pub last_active_at: i64,
}

/// Persist only host-owned identity and Codex settings, leaving layout and
/// other agent parameters untouched. Partial status events must not erase them.
pub fn terminal_runtime_meta(meta: &Value) -> Value {
    let mut result = serde_json::Map::new();
    if let Some(id) = meta.get("sdkSessionId") {
        if id.is_null() || id.as_str().is_some_and(|id| !id.is_empty()) {
            result.insert("sdkSessionId".into(), id.clone());
        }
    }
    for (key, allowed) in [
        (
            "codexSandboxMode",
            &["read-only", "workspace-write", "danger-full-access"][..],
        ),
        (
            "codexApprovalPolicy",
            &["untrusted", "on-request", "never"][..],
        ),
        (
            "effort",
            &["minimal", "low", "medium", "high", "xhigh", "max", "ultra"][..],
        ),
    ] {
        if let Some(value) = meta.get(key).and_then(Value::as_str) {
            if allowed.contains(&value) {
                result.insert(key.into(), json!(value));
            }
        }
    }
    Value::Object(result)
}

pub fn apply_terminal_runtime_meta(terminals: &mut Value, session_id: &str, meta: &Value) -> bool {
    let Some(terminals) = terminals.as_array_mut() else {
        return false;
    };
    let meta = terminal_runtime_meta(meta);
    let mut changed = false;
    for terminal in terminals {
        if terminal.get("id").and_then(Value::as_str) != Some(session_id) {
            continue;
        }
        let Some(terminal) = terminal.as_object_mut() else {
            continue;
        };
        if let Some(id) = meta.get("sdkSessionId") {
            if id.is_null() {
                changed |= terminal.remove("sdkSessionId").is_some();
            } else if terminal.get("sdkSessionId") != Some(id) {
                terminal.insert("sdkSessionId".into(), id.clone());
                changed = true;
            }
        }
        for (source, target) in [
            ("codexSandboxMode", "sandboxMode"),
            ("codexApprovalPolicy", "approvalPolicy"),
            ("effort", "effortLevel"),
        ] {
            if source == "effort" && !matches!(
                terminal.get("agentPreset").and_then(Value::as_str),
                Some("codex-agent" | "codex-agent-worktree")
            ) {
                continue;
            }
            if let Some(value) = meta.get(source) {
                let params = terminal.entry("agentParams").or_insert_with(|| json!({}));
                if !params.is_object() {
                    *params = json!({});
                }
                let params = params.as_object_mut().expect("agent params object");
                if params.get(target) != Some(value) {
                    params.insert(target.into(), value.clone());
                    changed = true;
                }
            }
        }
    }
    changed
}

pub fn value_array_len(value: &Value) -> usize {
    value.as_array().map_or(0, Vec::len)
}

pub fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

pub fn empty_snapshot() -> WindowSnapshot {
    WindowSnapshot {
        workspaces: json!([]),
        active_workspace_id: None,
        active_group: None,
        terminals: json!([]),
        active_terminal_id: None,
        bounds: None,
    }
}

pub fn workspace_value_from_snapshot(snapshot: &WindowSnapshot) -> Value {
    json!({
        "workspaces": snapshot.workspaces,
        "activeWorkspaceId": snapshot.active_workspace_id,
        "activeGroup": snapshot.active_group,
        "terminals": snapshot.terminals,
        "activeTerminalId": snapshot.active_terminal_id,
    })
}

pub fn value_array(value: &Value) -> Vec<Value> {
    value.as_array().cloned().unwrap_or_default()
}

pub fn value_id(value: &Value) -> Option<&str> {
    value.get("id").and_then(Value::as_str)
}

pub fn value_workspace_id(value: &Value) -> Option<&str> {
    value.get("workspaceId").and_then(Value::as_str)
}

pub fn snapshot_from_workspace_value(value: Value) -> WindowSnapshot {
    WindowSnapshot {
        workspaces: value
            .get("workspaces")
            .cloned()
            .unwrap_or_else(|| json!([])),
        active_workspace_id: value
            .get("activeWorkspaceId")
            .and_then(Value::as_str)
            .map(str::to_string),
        active_group: value
            .get("activeGroup")
            .and_then(Value::as_str)
            .map(str::to_string),
        terminals: value.get("terminals").cloned().unwrap_or_else(|| json!([])),
        active_terminal_id: value
            .get("activeTerminalId")
            .and_then(Value::as_str)
            .map(str::to_string),
        bounds: None,
    }
}

pub fn move_workspace_between_entries(
    source: &mut WindowEntry,
    target: &mut WindowEntry,
    workspace_id: &str,
    insert_index: usize,
) -> bool {
    let mut source_workspaces = value_array(&source.snapshot.workspaces);
    let Some(workspace_index) = source_workspaces
        .iter()
        .position(|workspace| value_id(workspace) == Some(workspace_id))
    else {
        return false;
    };
    let workspace = source_workspaces.remove(workspace_index);

    let mut moved_terminals = Vec::new();
    let mut remaining_terminals = Vec::new();
    for terminal in value_array(&source.snapshot.terminals) {
        if value_workspace_id(&terminal) == Some(workspace_id) {
            moved_terminals.push(terminal);
        } else {
            remaining_terminals.push(terminal);
        }
    }

    let moved_terminal_ids = moved_terminals
        .iter()
        .filter_map(value_id)
        .map(str::to_string)
        .collect::<HashSet<_>>();

    let mut target_workspaces = value_array(&target.snapshot.workspaces);
    let clamped_index = insert_index.min(target_workspaces.len());
    target_workspaces.insert(clamped_index, workspace.clone());

    let mut target_terminals = value_array(&target.snapshot.terminals);
    target_terminals.extend(moved_terminals.iter().cloned());

    if source.snapshot.active_workspace_id.as_deref() == Some(workspace_id) {
        source.snapshot.active_workspace_id = source_workspaces
            .first()
            .and_then(value_id)
            .map(str::to_string);
    }
    target.snapshot.active_workspace_id = Some(workspace_id.to_string());

    if source
        .snapshot
        .active_terminal_id
        .as_ref()
        .is_some_and(|terminal_id| moved_terminal_ids.contains(terminal_id))
    {
        source.snapshot.active_terminal_id = source
            .snapshot
            .active_workspace_id
            .as_deref()
            .and_then(|active_workspace_id| {
                remaining_terminals
                    .iter()
                    .find(|terminal| value_workspace_id(terminal) == Some(active_workspace_id))
                    .and_then(value_id)
                    .map(str::to_string)
            });
    }
    target.snapshot.active_terminal_id = workspace
        .get("focusedTerminalId")
        .and_then(Value::as_str)
        .filter(|terminal_id| moved_terminal_ids.contains(*terminal_id))
        .map(str::to_string)
        .or_else(|| {
            moved_terminals
                .first()
                .and_then(value_id)
                .map(str::to_string)
        });

    source.snapshot.workspaces = json!(source_workspaces);
    source.snapshot.terminals = json!(remaining_terminals);
    target.snapshot.workspaces = json!(target_workspaces);
    target.snapshot.terminals = json!(target_terminals);
    true
}

pub fn safe_profile_id(profile_id: &str) -> String {
    profile_id
        .chars()
        .map(|ch| if ch.is_ascii_alphanumeric() { ch } else { '-' })
        .collect()
}

pub fn profile_safe_id_map(
    profile_ids: impl IntoIterator<Item = String>,
) -> HashMap<String, Option<String>> {
    let mut map = HashMap::new();
    for profile_id in profile_ids {
        let safe = safe_profile_id(&profile_id);
        map.entry(safe)
            .and_modify(|existing: &mut Option<String>| {
                if existing.as_deref() != Some(profile_id.as_str()) {
                    *existing = None;
                }
            })
            .or_insert(Some(profile_id));
    }
    map
}

pub fn infer_profile_id_from_window_id(
    window_id: &str,
    profile_safe_ids: &HashMap<String, Option<String>>,
) -> Option<String> {
    let suffix = window_id.strip_prefix("profile-")?;
    profile_safe_ids
        .iter()
        .filter_map(|(safe, profile_id)| {
            let profile_id = profile_id.as_ref()?;
            if safe.is_empty() {
                return None;
            }
            if suffix == safe || suffix.starts_with(&format!("{safe}-")) {
                Some((safe.len(), profile_id.clone()))
            } else {
                None
            }
        })
        .max_by_key(|(len, _)| *len)
        .map(|(_, profile_id)| profile_id)
}

pub fn normalize_window_entry_profile_ids(
    entries: &mut [WindowEntry],
    profile_safe_ids: &HashMap<String, Option<String>>,
) -> HashSet<String> {
    let mut affected_profile_ids = HashSet::new();
    for entry in entries {
        if entry.detached_workspace_id.is_some() {
            continue;
        }
        let Some(profile_id) = infer_profile_id_from_window_id(&entry.id, profile_safe_ids) else {
            continue;
        };
        if entry.profile_id != profile_id {
            affected_profile_ids.insert(entry.profile_id.clone());
            affected_profile_ids.insert(profile_id.clone());
            entry.profile_id = profile_id;
        }
    }
    affected_profile_ids
}

pub fn prune_overlapping_profile_window_entries(
    entries: &mut Vec<WindowEntry>,
) -> (HashSet<String>, usize) {
    let mut keep = vec![true; entries.len()];
    let mut sorted_indices = (0..entries.len()).collect::<Vec<_>>();
    sorted_indices.sort_by(|a, b| entries[*b].last_active_at.cmp(&entries[*a].last_active_at));

    let mut seen_terminal_ids_by_profile: HashMap<String, HashSet<String>> = HashMap::new();
    let mut affected_profile_ids = HashSet::new();
    let mut removed_count = 0;

    for index in sorted_indices {
        let entry = &entries[index];
        if entry.detached_workspace_id.is_some() || !snapshot_has_content(&entry.snapshot) {
            continue;
        }
        let terminal_ids = snapshot_terminal_ids(&entry.snapshot);
        if terminal_ids.is_empty() {
            continue;
        }
        let seen = seen_terminal_ids_by_profile
            .entry(entry.profile_id.clone())
            .or_default();
        if terminal_ids.iter().any(|id| seen.contains(id)) {
            keep[index] = false;
            removed_count += 1;
            affected_profile_ids.insert(entry.profile_id.clone());
            continue;
        }
        seen.extend(terminal_ids);
    }

    if removed_count > 0 {
        let mut index = 0;
        entries.retain(|_| {
            let should_keep = keep[index];
            index += 1;
            should_keep
        });
    }

    (affected_profile_ids, removed_count)
}

pub fn profile_windows(entries: &[WindowEntry], profile_id: &str) -> Vec<WindowSnapshot> {
    let mut matching = entries
        .iter()
        .filter(|entry| {
            entry.profile_id == profile_id
                && entry.detached_workspace_id.is_none()
                && snapshot_has_content(&entry.snapshot)
        })
        .collect::<Vec<_>>();
    // Stale duplicate window entries can survive crashes or old profile bugs.
    // When snapshots overlap by terminal ids, keep the most recently active
    // entry so a fresh save cannot be overwritten by an older duplicate.
    matching.sort_by(|a, b| b.last_active_at.cmp(&a.last_active_at));
    let snapshots = matching
        .into_iter()
        .map(|entry| entry.snapshot.clone())
        .collect();
    dedupe_snapshots_by_terminal_ids(snapshots)
}

pub fn latest_profile_workspace_value(entries: &[WindowEntry], profile_id: &str) -> Option<Value> {
    entries
        .iter()
        .filter(|entry| {
            entry.profile_id == profile_id
                && entry.detached_workspace_id.is_none()
                && snapshot_has_content(&entry.snapshot)
        })
        .max_by_key(|entry| entry.last_active_at)
        .map(|entry| workspace_value_from_snapshot(&entry.snapshot))
}

pub fn snapshot_has_content(snapshot: &WindowSnapshot) -> bool {
    !value_array(&snapshot.workspaces).is_empty()
        || !value_array(&snapshot.terminals).is_empty()
        || snapshot.active_workspace_id.is_some()
        || snapshot.active_terminal_id.is_some()
        || snapshot.active_group.is_some()
}

pub fn snapshot_terminal_ids(snapshot: &WindowSnapshot) -> HashSet<String> {
    value_array(&snapshot.terminals)
        .into_iter()
        .filter_map(|terminal| value_id(&terminal).map(str::to_string))
        .collect()
}

pub fn dedupe_snapshots_by_terminal_ids(snapshots: Vec<WindowSnapshot>) -> Vec<WindowSnapshot> {
    let mut seen = HashSet::new();
    let mut deduped = Vec::new();
    for snapshot in snapshots {
        let terminal_ids = snapshot_terminal_ids(&snapshot);
        if !terminal_ids.is_empty() && terminal_ids.iter().any(|id| seen.contains(id)) {
            continue;
        }
        seen.extend(terminal_ids);
        deduped.push(snapshot);
    }
    deduped
}

pub fn best_existing_profile_entry(entries: &[WindowEntry]) -> Option<WindowEntry> {
    entries
        .iter()
        .filter(|entry| {
            entry.detached_workspace_id.is_none() && snapshot_has_content(&entry.snapshot)
        })
        .max_by_key(|entry| entry.last_active_at)
        .cloned()
}

/// Profile and content a brand-new main entry borrows from the most recent
/// window. Only the content: the other window's position stays its own.
pub fn main_seed_from_entries(entries: &[WindowEntry]) -> Option<(String, WindowSnapshot)> {
    best_existing_profile_entry(entries)
        .map(|seed| (seed.profile_id, detached_snapshot(&seed.snapshot)))
}

/// A reseeded main entry takes the new content but keeps its own position.
pub fn reseed_entry_keeping_bounds(current: &WindowEntry, mut seeded: WindowEntry) -> WindowEntry {
    seeded.snapshot.bounds = current.snapshot.bounds;
    seeded
}

/// Store a workspace save from the renderer, keeping the window's position.
pub fn apply_saved_workspace(entry: &mut WindowEntry, value: Value) {
    entry.snapshot = snapshot_with_bounds(value, entry.snapshot.bounds);
    entry.last_active_at = now_millis();
}

/// Load a profile's workspace into `window_id` (creating its entry when
/// missing) and return the updated entry. The window keeps its position.
pub fn load_profile_workspace_into_entries(
    entries: &mut Vec<WindowEntry>,
    window_id: &str,
    profile_id: &str,
    workspace: Value,
) -> WindowEntry {
    let mut entry = entries
        .iter()
        .find(|entry| entry.id == window_id)
        .cloned()
        .unwrap_or_else(|| WindowEntry {
            id: window_id.to_string(),
            profile_id: profile_id.to_string(),
            snapshot: empty_snapshot(),
            detached_workspace_id: None,
            detached_parent_window_id: None,
            last_active_at: now_millis(),
        });
    entry.profile_id = profile_id.to_string();
    entry.snapshot = snapshot_with_bounds(workspace, entry.snapshot.bounds);
    entry.detached_workspace_id = None;
    entry.detached_parent_window_id = None;
    entry.last_active_at = now_millis();
    if let Some(slot) = entries
        .iter_mut()
        .find(|candidate| candidate.id == window_id)
    {
        *slot = entry.clone();
    } else {
        entries.push(entry.clone());
    }
    entry
}

/// Entry for a workspace detached out of `parent`: the parent's content and
/// profile, but not its position.
pub fn detached_entry_from_parent(
    parent: WindowEntry,
    workspace_id: &str,
    parent_window_id: &str,
) -> WindowEntry {
    WindowEntry {
        id: make_detached_window_id(workspace_id),
        snapshot: detached_snapshot(&parent.snapshot),
        profile_id: parent.profile_id,
        detached_workspace_id: Some(workspace_id.to_string()),
        detached_parent_window_id: Some(parent_window_id.to_string()),
        last_active_at: now_millis(),
    }
}

pub fn remove_profile_window_entries(entries: &mut Vec<WindowEntry>, profile_id: &str) {
    let safe_ids = profile_safe_id_map([profile_id.to_string()]);
    entries.retain(|entry| {
        if entry.detached_workspace_id.is_some() {
            return true;
        }
        if entry.profile_id == profile_id {
            return false;
        }
        infer_profile_id_from_window_id(&entry.id, &safe_ids).as_deref() != Some(profile_id)
    });
}

pub fn remove_profile_window_entry_from_entries(
    entries: &mut Vec<WindowEntry>,
    window_id: &str,
) -> Option<String> {
    let index = entries
        .iter()
        .position(|entry| entry.id == window_id && entry.detached_workspace_id.is_none())?;
    Some(entries.remove(index).profile_id)
}

pub fn make_window_id(profile_id: &str, index: usize) -> String {
    let safe = safe_profile_id(profile_id);
    format!("profile-{safe}-{}-{index}", now_millis())
}

pub fn make_detached_window_id(workspace_id: &str) -> String {
    let safe = workspace_id
        .chars()
        .map(|ch| if ch.is_ascii_alphanumeric() { ch } else { '-' })
        .collect::<String>();
    format!("detached-{safe}-{}", now_millis())
}

pub fn latest_live_window_id_for_entries(
    entries: &[WindowEntry],
    live_window_ids: &HashSet<String>,
) -> Option<String> {
    entries
        .iter()
        .filter(|entry| live_window_ids.contains(&entry.id))
        .max_by_key(|entry| entry.last_active_at)
        .map(|entry| entry.id.clone())
}

pub fn window_index_for_entries(
    entries: &[WindowEntry],
    live_window_ids: &HashSet<String>,
    entry: &WindowEntry,
) -> u32 {
    entries
        .iter()
        .filter(|candidate| {
            candidate.profile_id == entry.profile_id
                && candidate.detached_workspace_id.is_none()
                && live_window_ids.contains(&candidate.id)
        })
        .position(|candidate| candidate.id == entry.id)
        .map(|idx| idx as u32 + 1)
        .unwrap_or_else(|| {
            entries
                .iter()
                .filter(|candidate| {
                    candidate.profile_id == entry.profile_id
                        && candidate.detached_workspace_id.is_none()
                })
                .position(|candidate| candidate.id == entry.id)
                .map(|idx| idx as u32 + 1)
                .unwrap_or(1)
        })
}
pub fn load_entries_at(path: &Path) -> Vec<WindowEntry> {
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

pub fn known_profile_safe_ids_at(path: Option<&Path>) -> HashMap<String, Option<String>> {
    let profile_ids = path
        .and_then(|path| fs::read_to_string(path).ok())
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|value| {
            value.get("profiles")?.as_array().map(|profiles| {
                profiles
                    .iter()
                    .filter_map(|profile| profile.get("id").and_then(Value::as_str))
                    .map(str::to_string)
                    .collect::<Vec<_>>()
            })
        })
        .filter(|profile_ids| !profile_ids.is_empty())
        .unwrap_or_else(|| vec![DEFAULT_PROFILE_ID.into()]);
    profile_safe_id_map(profile_ids)
}

pub fn persist_entries_at(path: &Path, entries: &[WindowEntry]) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let persistent = entries
        .iter()
        .filter(|entry| entry.detached_workspace_id.is_none())
        .collect::<Vec<_>>();
    let _ = fs::write(
        path,
        serde_json::to_string_pretty(&persistent).unwrap_or_else(|_| "[]".into()),
    );
}

pub fn read_global_workspace_snapshot_at(path: &Path) -> WindowSnapshot {
    Some(path)
        .and_then(|path| fs::read_to_string(path).ok())
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .map(snapshot_from_workspace_value)
        .unwrap_or_else(empty_snapshot)
}

pub fn write_global_workspace_at(path: &Path, snapshot: &WindowSnapshot) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let _ = fs::write(
        path,
        serde_json::to_string_pretty(&workspace_value_from_snapshot(snapshot))
            .unwrap_or_else(|_| "{}".into()),
    );
}

pub fn read_profile_snapshot_at(path: &Path) -> Vec<WindowSnapshot> {
    let Ok(raw) = fs::read_to_string(path) else {
        return Vec::new();
    };
    let Ok(value) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    if value.get("version").and_then(Value::as_i64) == Some(1) {
        let snapshot = snapshot_from_workspace_value(value);
        return if snapshot_has_content(&snapshot) {
            vec![snapshot]
        } else {
            Vec::new()
        };
    }
    let snapshots = value
        .get("windows")
        .and_then(Value::as_array)
        .map(|windows| {
            windows
                .iter()
                .cloned()
                .map(snapshot_from_saved_window)
                .filter(snapshot_has_content)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    dedupe_snapshots_by_terminal_ids(snapshots)
}

pub fn write_profile_snapshot_at(
    path: &Path,
    profile_id: &str,
    name: &str,
    windows: &[WindowSnapshot],
) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let windows = dedupe_snapshots_by_terminal_ids(windows.to_vec());
    let payload = json!({
        "id": profile_id,
        "name": name,
        "version": 2,
        "windows": windows,
    });
    let _ = fs::write(
        path,
        serde_json::to_string_pretty(&payload).unwrap_or_else(|_| "{}".into()),
    );
}

pub fn read_profile_name_at(path: &Path, profile_id: &str) -> Option<String> {
    let raw = fs::read_to_string(path).ok()?;
    let value = serde_json::from_str::<Value>(&raw).ok()?;
    value
        .get("profiles")?
        .as_array()?
        .iter()
        .find(|profile| profile.get("id").and_then(Value::as_str) == Some(profile_id))
        .and_then(|profile| profile.get("name").and_then(Value::as_str))
        .map(str::to_string)
}
/// Legacy workspace payloads remain opaque text to the host IPC.
pub fn read_workspace_text_at(path: &Path) -> io::Result<Option<String>> {
    if !path.exists() {
        return Ok(None);
    }
    fs::read_to_string(path).map(Some)
}
pub fn write_workspace_text_at(path: &Path, data: &str) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, data)
}
#[cfg(test)]
mod tests {
    use super::*;

    struct TempStore(std::path::PathBuf);

    impl TempStore {
        fn new() -> Self {
            Self(std::env::temp_dir().join(format!(
                "bat-window-store-{}-{}",
                std::process::id(),
                rand::random::<u64>()
            )))
        }
    }

    impl Drop for TempStore {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn registry_persistence_excludes_detached_windows() {
        let store = TempStore::new();
        let path = store.0.join("windows.json");
        let regular = WindowEntry {
            id: "main".into(),
            profile_id: "default".into(),
            snapshot: snapshot_from_workspace_value(
                json!({"workspaces": [{"id": "w1"}], "terminals": [{"id": "t1", "workspaceId": "w1"}]}),
            ),
            detached_workspace_id: None,
            detached_parent_window_id: None,
            last_active_at: 123,
        };
        let detached = WindowEntry {
            id: "detached-w1".into(),
            detached_workspace_id: Some("w1".into()),
            detached_parent_window_id: Some("main".into()),
            ..regular.clone()
        };
        persist_entries_at(&path, &[regular, detached]);
        let entries = load_entries_at(&path);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].id, "main");
        let raw: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(raw[0]["profileId"], "default");
        assert_eq!(raw[0]["lastActiveAt"], 123);
        assert_eq!(raw[0]["terminals"][0]["id"], "t1");
        assert!(
            raw[0].get("snapshot").is_none(),
            "snapshot fields remain flattened"
        );
    }

    #[test]
    fn phone_session_identity_and_permissions_survive_snapshot_restore() {
        let store = TempStore::new();
        let profile_path = store.0.join("profiles/default.json");
        let mut snapshot = snapshot_from_workspace_value(json!({
            "workspaces": [{ "id": "ws", "name": "Project" }],
            "activeWorkspaceId": "ws",
            "terminals": [
                { "id": "phone-panel", "workspaceId": "ws", "sdkSessionId": "old-thread", "agentPreset": "codex-agent",
                  "agentParams": { "sandboxMode": "workspace-write", "approvalPolicy": "on-request", "effortLevel": "high" } },
                { "id": "other-panel", "sdkSessionId": "other-thread" }
            ]
        }));
        let unrelated = snapshot.terminals[1].clone();
        let host_meta = json!({ "sdkSessionId": "phone-thread", "codexSandboxMode": "danger-full-access", "codexApprovalPolicy": "never", "effort": "xhigh", "inputTokens": 42 });
        assert!(apply_terminal_runtime_meta(
            &mut snapshot.terminals,
            "phone-panel",
            &host_meta
        ));
        assert!(!apply_terminal_runtime_meta(
            &mut snapshot.terminals,
            "phone-panel",
            &host_meta
        ));
        write_profile_snapshot_at(&profile_path, "default", "Default", &[snapshot]);
        let restored = read_profile_snapshot_at(&profile_path);
        let terminal = &restored[0].terminals[0];
        assert_eq!(terminal["id"], "phone-panel");
        assert_eq!(terminal["sdkSessionId"], "phone-thread");
        assert_eq!(terminal["agentParams"]["sandboxMode"], "danger-full-access");
        assert_eq!(terminal["agentParams"]["approvalPolicy"], "never");
        assert_eq!(terminal["agentParams"]["effortLevel"], "xhigh");
        assert!(terminal.get("inputTokens").is_none());
        assert_eq!(restored[0].terminals[1], unrelated);
        assert_eq!(restored[0].active_workspace_id.as_deref(), Some("ws"));
    }

    #[test]
    fn partial_runtime_meta_preserves_identity_and_explicit_reset_clears_it() {
        let mut terminals = json!([{ "id": "panel", "sdkSessionId": "thread", "agentParams": { "sandboxMode": "read-only", "approvalPolicy": "untrusted" } }]);
        let original = terminals.clone();
        assert!(!apply_terminal_runtime_meta(
            &mut terminals,
            "panel",
            &json!({ "isStreaming": true, "codexSandboxMode": "invalid", "codexApprovalPolicy": null })
        ));
        assert_eq!(terminals, original);
        assert!(apply_terminal_runtime_meta(
            &mut terminals,
            "panel",
            &json!({ "sdkSessionId": null })
        ));
        assert!(terminals[0].get("sdkSessionId").is_none());
        assert_eq!(terminals[0]["agentParams"], original[0]["agentParams"]);
    }

    #[test]
    fn host_effort_updates_only_codex_presets_and_ignores_invalid_values() {
        let mut terminals = json!([
            { "id": "codex", "agentPreset": "codex-agent-worktree", "agentParams": { "effortLevel": "medium" } },
            { "id": "claude", "agentPreset": "claude-code", "agentParams": { "other": "keep" } }
        ]);
        assert!(apply_terminal_runtime_meta(&mut terminals, "codex", &json!({ "effort": "ultra" })));
        assert_eq!(terminals[0]["agentParams"]["effortLevel"], "ultra");
        let confirmed = terminals.clone();
        for effort in [json!("invalid"), Value::Null, json!({ "value": "high" })] {
            assert!(!apply_terminal_runtime_meta(&mut terminals, "codex", &json!({ "effort": effort })));
        }
        assert!(!apply_terminal_runtime_meta(&mut terminals, "claude", &json!({ "effort": "high" })));
        assert_eq!(terminals, confirmed);
    }

    #[test]
    fn profile_snapshot_storage_preserves_migration_and_deduplication() {
        let store = TempStore::new();
        let path = store.0.join("profiles/default.json");
        assert!(read_profile_snapshot_at(&path).is_empty());
        write_workspace_text_at(&path, r#"{"version":1,"workspaces":[{"id":"w1"}],"terminals":[{"id":"t1"}],"activeWorkspaceId":"w1"}"#).unwrap();
        let migrated = read_profile_snapshot_at(&path);
        assert_eq!(migrated.len(), 1);
        assert_eq!(migrated[0].active_workspace_id.as_deref(), Some("w1"));
        write_profile_snapshot_at(
            &path,
            "default",
            "My profile",
            &[migrated[0].clone(), migrated[0].clone()],
        );
        let raw: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(raw["version"], 2);
        assert_eq!(raw["id"], "default");
        assert_eq!(raw["name"], "My profile");
        assert_eq!(raw["windows"].as_array().unwrap().len(), 1);
        assert_eq!(read_profile_snapshot_at(&path).len(), 1);
        fs::write(&path, "invalid JSON").unwrap();
        assert!(read_profile_snapshot_at(&path).is_empty());
    }

    #[test]
    fn legacy_workspace_text_roundtrips_and_reports_io_failure() {
        let store = TempStore::new();
        let path = store.0.join("workspaces.json");
        assert_eq!(read_workspace_text_at(&path).unwrap(), None);
        let raw = "  {\"custom\":[1,2]}\n";
        write_workspace_text_at(&path, raw).unwrap();
        assert_eq!(read_workspace_text_at(&path).unwrap().as_deref(), Some(raw));
        let blocked = store.0.join("blocked");
        fs::write(&blocked, "file").unwrap();
        assert!(write_workspace_text_at(&blocked.join("workspaces.json"), raw).is_err());
    }

    #[test]
    fn workspace_snapshot_round_trips_shape() {
        let snapshot = snapshot_from_workspace_value(json!({
            "workspaces": [{"id": "w1"}],
            "activeWorkspaceId": "w1",
            "activeGroup": "g1",
            "terminals": [{"id": "t1"}],
            "activeTerminalId": "t1",
        }));
        let value = workspace_value_from_snapshot(&snapshot);
        assert_eq!(value["workspaces"][0]["id"], "w1");
        assert_eq!(value["activeWorkspaceId"], "w1");
        assert_eq!(value["terminals"][0]["id"], "t1");
    }

    #[test]
    fn window_ids_are_profile_scoped() {
        let id = make_window_id("my profile", 1);
        assert!(id.starts_with("profile-my-profile-"));
        assert!(id.ends_with("-1"));
    }

    #[test]
    fn infers_profile_id_from_profile_window_id() {
        let safe_ids = profile_safe_id_map(vec![
            "default".into(),
            "bat".into(),
            "hyper".into(),
            "tonyq.org".into(),
        ]);

        assert_eq!(
            infer_profile_id_from_window_id("profile-bat-1779344644785-23", &safe_ids).as_deref(),
            Some("bat")
        );
        assert_eq!(
            infer_profile_id_from_window_id("profile-hyper-1778574296888-2", &safe_ids).as_deref(),
            Some("hyper")
        );
        assert_eq!(
            infer_profile_id_from_window_id("profile-tonyq-org-1778574296888-1", &safe_ids)
                .as_deref(),
            Some("tonyq.org")
        );
        assert_eq!(
            infer_profile_id_from_window_id("main", &safe_ids).as_deref(),
            None
        );
    }

    #[test]
    fn ambiguous_safe_profile_ids_are_not_inferred() {
        let safe_ids = profile_safe_id_map(vec!["a/b".into(), "a:b".into()]);

        assert_eq!(
            infer_profile_id_from_window_id("profile-a-b-1779344644785-1", &safe_ids).as_deref(),
            None
        );
    }

    #[test]
    fn normalize_window_entry_profile_ids_repairs_migrated_profile_mismatch() {
        let safe_ids = profile_safe_id_map(vec!["default".into(), "bat".into()]);
        let mut entries = vec![
            WindowEntry {
                id: "main".into(),
                profile_id: "default".into(),
                snapshot: empty_snapshot(),
                detached_workspace_id: None,
                detached_parent_window_id: None,
                last_active_at: 0,
            },
            WindowEntry {
                id: "profile-bat-1779344644785-23".into(),
                profile_id: "default".into(),
                snapshot: empty_snapshot(),
                detached_workspace_id: None,
                detached_parent_window_id: None,
                last_active_at: 0,
            },
            WindowEntry {
                id: "profile-bat-detached".into(),
                profile_id: "default".into(),
                snapshot: empty_snapshot(),
                detached_workspace_id: Some("w1".into()),
                detached_parent_window_id: Some("profile-bat-1779344644785-23".into()),
                last_active_at: 0,
            },
        ];

        let affected = normalize_window_entry_profile_ids(&mut entries, &safe_ids);
        assert!(affected.contains("default"));
        assert!(affected.contains("bat"));
        assert_eq!(entries[0].profile_id, "default");
        assert_eq!(entries[1].profile_id, "bat");
        assert_eq!(entries[2].profile_id, "default");
    }

    #[test]
    fn prune_overlapping_profile_window_entries_removes_stale_duplicates() {
        let old = snapshot_from_workspace_value(json!({
            "workspaces": [{"id": "old"}],
            "terminals": [{"id": "t1"}, {"id": "t2"}],
        }));
        let recent = snapshot_from_workspace_value(json!({
            "workspaces": [{"id": "recent"}],
            "terminals": [{"id": "t1"}, {"id": "t2"}],
        }));
        let other_profile = snapshot_from_workspace_value(json!({
            "workspaces": [{"id": "other-profile"}],
            "terminals": [{"id": "t1"}, {"id": "t2"}],
        }));
        let unrelated = snapshot_from_workspace_value(json!({
            "workspaces": [{"id": "unrelated"}],
            "terminals": [{"id": "t3"}],
        }));
        let mut entries = vec![
            WindowEntry {
                id: "old".into(),
                profile_id: "default".into(),
                snapshot: old,
                detached_workspace_id: None,
                detached_parent_window_id: None,
                last_active_at: 10,
            },
            WindowEntry {
                id: "recent".into(),
                profile_id: "default".into(),
                snapshot: recent,
                detached_workspace_id: None,
                detached_parent_window_id: None,
                last_active_at: 20,
            },
            WindowEntry {
                id: "other-profile".into(),
                profile_id: "other".into(),
                snapshot: other_profile,
                detached_workspace_id: None,
                detached_parent_window_id: None,
                last_active_at: 5,
            },
            WindowEntry {
                id: "unrelated".into(),
                profile_id: "default".into(),
                snapshot: unrelated,
                detached_workspace_id: None,
                detached_parent_window_id: None,
                last_active_at: 1,
            },
        ];

        let (affected, removed_count) = prune_overlapping_profile_window_entries(&mut entries);
        let ids = entries
            .iter()
            .map(|entry| entry.id.as_str())
            .collect::<Vec<_>>();

        assert_eq!(removed_count, 1);
        assert!(affected.contains("default"));
        assert_eq!(ids, vec!["recent", "other-profile", "unrelated"]);
    }

    #[test]
    fn window_bounds_reject_missing_or_tiny_values() {
        let parse = |value: Value| {
            serde_json::from_value::<WindowBounds>(value)
                .ok()
                .filter(WindowBounds::is_usable)
        };
        assert_eq!(
            parse(json!({"x": 10, "y": 20, "width": 1200, "height": 800})),
            Some(WindowBounds {
                x: 10.0,
                y: 20.0,
                width: 1200.0,
                height: 800.0,
                maximized: false,
            })
        );
        assert_eq!(
            parse(json!({"x": 10, "y": 20, "width": 80, "height": 800})),
            None
        );
        assert_eq!(parse(json!({"x": 10, "width": 1200})), None);
    }

    #[test]
    fn remove_profile_window_entries_keeps_other_profiles_and_detached_entries() {
        let mut entries = vec![
            WindowEntry {
                id: "profile-a-1".into(),
                profile_id: "a".into(),
                snapshot: empty_snapshot(),
                detached_workspace_id: None,
                detached_parent_window_id: None,
                last_active_at: 0,
            },
            WindowEntry {
                id: "detached-a".into(),
                profile_id: "a".into(),
                snapshot: empty_snapshot(),
                detached_workspace_id: Some("w1".into()),
                detached_parent_window_id: Some("profile-a-1".into()),
                last_active_at: 0,
            },
            WindowEntry {
                id: "profile-b-1".into(),
                profile_id: "b".into(),
                snapshot: empty_snapshot(),
                detached_workspace_id: None,
                detached_parent_window_id: None,
                last_active_at: 0,
            },
        ];

        remove_profile_window_entries(&mut entries, "a");

        let ids = entries
            .into_iter()
            .map(|entry| entry.id)
            .collect::<Vec<_>>();
        assert_eq!(ids, vec!["detached-a", "profile-b-1"]);
    }

    #[test]
    fn remove_profile_window_entry_removes_one_regular_window() {
        let mut entries = vec![
            WindowEntry {
                id: "w1".into(),
                profile_id: "a".into(),
                snapshot: snapshot_from_workspace_value(json!({
                    "workspaces": [{"id": "ws1"}],
                    "terminals": [{"id": "t1", "workspaceId": "ws1"}],
                })),
                detached_workspace_id: None,
                detached_parent_window_id: None,
                last_active_at: 1,
            },
            WindowEntry {
                id: "w2".into(),
                profile_id: "a".into(),
                snapshot: snapshot_from_workspace_value(json!({
                    "workspaces": [{"id": "ws2"}],
                    "terminals": [{"id": "t2", "workspaceId": "ws2"}],
                })),
                detached_workspace_id: None,
                detached_parent_window_id: None,
                last_active_at: 2,
            },
            WindowEntry {
                id: "d1".into(),
                profile_id: "a".into(),
                snapshot: empty_snapshot(),
                detached_workspace_id: Some("ws-detached".into()),
                detached_parent_window_id: Some("w1".into()),
                last_active_at: 3,
            },
        ];

        assert_eq!(
            remove_profile_window_entry_from_entries(&mut entries, "w1").as_deref(),
            Some("a")
        );
        assert_eq!(
            entries
                .iter()
                .map(|entry| entry.id.as_str())
                .collect::<Vec<_>>(),
            vec!["w2", "d1"]
        );
        assert_eq!(profile_windows(&entries, "a").len(), 1);
    }

    #[test]
    fn profile_windows_ignores_empty_snapshots() {
        let mut filled = empty_snapshot();
        filled.workspaces = json!([{"id": "w1"}]);
        let entries = vec![
            WindowEntry {
                id: "main".into(),
                profile_id: "default".into(),
                snapshot: filled,
                detached_workspace_id: None,
                detached_parent_window_id: None,
                last_active_at: 0,
            },
            WindowEntry {
                id: "profile-default-stale".into(),
                profile_id: "default".into(),
                snapshot: empty_snapshot(),
                detached_workspace_id: None,
                detached_parent_window_id: None,
                last_active_at: 0,
            },
        ];

        assert_eq!(profile_windows(&entries, "default").len(), 1);
    }

    #[test]
    fn profile_windows_dedupes_overlapping_terminal_snapshots() {
        let first = snapshot_from_workspace_value(json!({
            "workspaces": [{"id": "w1"}],
            "terminals": [{"id": "t1"}, {"id": "t2"}],
        }));
        let duplicate = snapshot_from_workspace_value(json!({
            "workspaces": [{"id": "w1-copy"}],
            "terminals": [{"id": "t1"}, {"id": "t2"}],
        }));
        let second = snapshot_from_workspace_value(json!({
            "workspaces": [{"id": "w2"}],
            "terminals": [{"id": "t3"}],
        }));
        let entries = vec![
            WindowEntry {
                id: "first".into(),
                profile_id: "default".into(),
                snapshot: first,
                detached_workspace_id: None,
                detached_parent_window_id: None,
                last_active_at: 0,
            },
            WindowEntry {
                id: "duplicate".into(),
                profile_id: "default".into(),
                snapshot: duplicate,
                detached_workspace_id: None,
                detached_parent_window_id: None,
                last_active_at: 0,
            },
            WindowEntry {
                id: "second".into(),
                profile_id: "default".into(),
                snapshot: second,
                detached_workspace_id: None,
                detached_parent_window_id: None,
                last_active_at: 0,
            },
        ];

        let windows = profile_windows(&entries, "default");
        assert_eq!(windows.len(), 2);
        assert_eq!(
            value_id(&value_array(&windows[0].workspaces)[0]),
            Some("w1")
        );
        assert_eq!(
            value_id(&value_array(&windows[1].workspaces)[0]),
            Some("w2")
        );
    }

    #[test]
    fn profile_windows_dedupes_overlapping_terminal_snapshots_by_recency() {
        let old = snapshot_from_workspace_value(json!({
            "workspaces": [{"id": "old"}],
            "terminals": [{"id": "t1"}, {"id": "t2"}],
        }));
        let recent = snapshot_from_workspace_value(json!({
            "workspaces": [{"id": "recent"}],
            "terminals": [{"id": "t1"}, {"id": "t2"}],
        }));
        let entries = vec![
            WindowEntry {
                id: "old".into(),
                profile_id: "default".into(),
                snapshot: old,
                detached_workspace_id: None,
                detached_parent_window_id: None,
                last_active_at: 10,
            },
            WindowEntry {
                id: "recent".into(),
                profile_id: "default".into(),
                snapshot: recent,
                detached_workspace_id: None,
                detached_parent_window_id: None,
                last_active_at: 20,
            },
        ];

        let windows = profile_windows(&entries, "default");
        assert_eq!(windows.len(), 1);
        assert_eq!(
            value_id(&value_array(&windows[0].workspaces)[0]),
            Some("recent")
        );
    }

    #[test]
    fn latest_profile_workspace_value_uses_matching_recent_non_empty_window() {
        let older = snapshot_from_workspace_value(json!({
            "workspaces": [{"id": "older"}],
            "activeWorkspaceId": "older",
            "terminals": [{"id": "old-term", "workspaceId": "older"}],
            "activeTerminalId": "old-term",
        }));
        let latest = snapshot_from_workspace_value(json!({
            "workspaces": [{"id": "latest"}],
            "activeWorkspaceId": "latest",
            "terminals": [{"id": "new-term", "workspaceId": "latest"}],
            "activeTerminalId": "new-term",
        }));
        let other_profile = snapshot_from_workspace_value(json!({
            "workspaces": [{"id": "other"}],
            "terminals": [{"id": "other-term", "workspaceId": "other"}],
        }));
        let entries = vec![
            WindowEntry {
                id: "older".into(),
                profile_id: "n".into(),
                snapshot: older,
                detached_workspace_id: None,
                detached_parent_window_id: None,
                last_active_at: 100,
            },
            WindowEntry {
                id: "latest-detached".into(),
                profile_id: "n".into(),
                snapshot: snapshot_from_workspace_value(
                    json!({"workspaces": [{"id": "detached"}]}),
                ),
                detached_workspace_id: Some("detached".into()),
                detached_parent_window_id: Some("older".into()),
                last_active_at: 300,
            },
            WindowEntry {
                id: "other".into(),
                profile_id: "default".into(),
                snapshot: other_profile,
                detached_workspace_id: None,
                detached_parent_window_id: None,
                last_active_at: 400,
            },
            WindowEntry {
                id: "latest".into(),
                profile_id: "n".into(),
                snapshot: latest,
                detached_workspace_id: None,
                detached_parent_window_id: None,
                last_active_at: 200,
            },
        ];

        let workspace = latest_profile_workspace_value(&entries, "n").unwrap();
        assert_eq!(
            workspace.get("activeWorkspaceId").and_then(Value::as_str),
            Some("latest")
        );
        assert_eq!(
            workspace.get("activeTerminalId").and_then(Value::as_str),
            Some("new-term")
        );
    }

    #[test]
    fn best_existing_profile_entry_uses_latest_non_empty_regular_window() {
        let mut older = empty_snapshot();
        older.workspaces = json!([{"id": "older"}]);
        let mut latest_detached = empty_snapshot();
        latest_detached.workspaces = json!([{"id": "detached"}]);
        let mut latest = empty_snapshot();
        latest.workspaces = json!([{"id": "latest"}]);
        let entries = vec![
            WindowEntry {
                id: "empty".into(),
                profile_id: "default".into(),
                snapshot: empty_snapshot(),
                detached_workspace_id: None,
                detached_parent_window_id: None,
                last_active_at: 100,
            },
            WindowEntry {
                id: "older".into(),
                profile_id: "default".into(),
                snapshot: older,
                detached_workspace_id: None,
                detached_parent_window_id: None,
                last_active_at: 200,
            },
            WindowEntry {
                id: "detached".into(),
                profile_id: "default".into(),
                snapshot: latest_detached,
                detached_workspace_id: Some("w-detached".into()),
                detached_parent_window_id: Some("older".into()),
                last_active_at: 400,
            },
            WindowEntry {
                id: "latest".into(),
                profile_id: "lineage".into(),
                snapshot: latest,
                detached_workspace_id: None,
                detached_parent_window_id: None,
                last_active_at: 300,
            },
        ];

        let entry = best_existing_profile_entry(&entries).unwrap();
        assert_eq!(entry.id, "latest");
        assert_eq!(entry.profile_id, "lineage");
    }

    #[test]
    fn window_index_counts_only_live_profile_windows() {
        let entries = vec![
            WindowEntry {
                id: "main".into(),
                profile_id: "default".into(),
                snapshot: empty_snapshot(),
                detached_workspace_id: None,
                detached_parent_window_id: None,
                last_active_at: 0,
            },
            WindowEntry {
                id: "profile-default-stale".into(),
                profile_id: "default".into(),
                snapshot: empty_snapshot(),
                detached_workspace_id: None,
                detached_parent_window_id: None,
                last_active_at: 0,
            },
            WindowEntry {
                id: "profile-default-live".into(),
                profile_id: "default".into(),
                snapshot: empty_snapshot(),
                detached_workspace_id: None,
                detached_parent_window_id: None,
                last_active_at: 0,
            },
        ];
        let live_window_ids = ["main".to_string(), "profile-default-live".to_string()]
            .into_iter()
            .collect::<HashSet<_>>();

        assert_eq!(
            window_index_for_entries(&entries, &live_window_ids, &entries[2]),
            2
        );
    }

    #[test]
    fn latest_live_window_id_uses_most_recent_live_entry() {
        let entries = vec![
            WindowEntry {
                id: "main".into(),
                profile_id: "default".into(),
                snapshot: empty_snapshot(),
                detached_workspace_id: None,
                detached_parent_window_id: None,
                last_active_at: 100,
            },
            WindowEntry {
                id: "profile-default-live".into(),
                profile_id: "default".into(),
                snapshot: empty_snapshot(),
                detached_workspace_id: None,
                detached_parent_window_id: None,
                last_active_at: 300,
            },
            WindowEntry {
                id: "profile-default-stale".into(),
                profile_id: "default".into(),
                snapshot: empty_snapshot(),
                detached_workspace_id: None,
                detached_parent_window_id: None,
                last_active_at: 900,
            },
        ];
        let live_window_ids = ["main".to_string(), "profile-default-live".to_string()]
            .into_iter()
            .collect::<HashSet<_>>();

        assert_eq!(
            latest_live_window_id_for_entries(&entries, &live_window_ids).as_deref(),
            Some("profile-default-live")
        );
    }

    #[test]
    fn move_workspace_between_entries_moves_workspace_and_terminals() {
        let mut source = WindowEntry {
            id: "source".into(),
            profile_id: "default".into(),
            snapshot: snapshot_from_workspace_value(json!({
                "workspaces": [
                    {"id": "w1", "focusedTerminalId": "t1"},
                    {"id": "w2", "focusedTerminalId": "t3"}
                ],
                "activeWorkspaceId": "w1",
                "terminals": [
                    {"id": "t1", "workspaceId": "w1"},
                    {"id": "t2", "workspaceId": "w1"},
                    {"id": "t3", "workspaceId": "w2"}
                ],
                "activeTerminalId": "t1"
            })),
            detached_workspace_id: None,
            detached_parent_window_id: None,
            last_active_at: 0,
        };
        let mut target = WindowEntry {
            id: "target".into(),
            profile_id: "default".into(),
            snapshot: snapshot_from_workspace_value(json!({
                "workspaces": [{"id": "w3"}],
                "activeWorkspaceId": "w3",
                "terminals": [{"id": "t4", "workspaceId": "w3"}],
                "activeTerminalId": "t4"
            })),
            detached_workspace_id: None,
            detached_parent_window_id: None,
            last_active_at: 0,
        };

        assert!(move_workspace_between_entries(
            &mut source,
            &mut target,
            "w1",
            0
        ));

        assert_eq!(source.snapshot.workspaces[0]["id"], "w2");
        assert_eq!(source.snapshot.active_workspace_id.as_deref(), Some("w2"));
        assert_eq!(source.snapshot.active_terminal_id.as_deref(), Some("t3"));
        assert_eq!(source.snapshot.terminals.as_array().unwrap().len(), 1);
        assert_eq!(target.snapshot.workspaces[0]["id"], "w1");
        assert_eq!(target.snapshot.workspaces[1]["id"], "w3");
        assert_eq!(target.snapshot.active_workspace_id.as_deref(), Some("w1"));
        assert_eq!(target.snapshot.active_terminal_id.as_deref(), Some("t1"));
        assert_eq!(target.snapshot.terminals.as_array().unwrap().len(), 3);
    }

    fn bounds(x: f64, y: f64, width: f64, height: f64) -> WindowBounds {
        WindowBounds {
            x,
            y,
            width,
            height,
            maximized: false,
        }
    }

    fn monitor(x: i32, y: i32, width: u32, height: u32, scale_factor: f64) -> MonitorWorkArea {
        MonitorWorkArea {
            rect: PhysicalRect {
                x,
                y,
                width,
                height,
            },
            scale_factor,
        }
    }

    fn rect(x: i32, y: i32, width: u32, height: u32) -> PhysicalRect {
        PhysicalRect {
            x,
            y,
            width,
            height,
        }
    }

    fn place(saved: Option<&WindowBounds>, monitors: &[MonitorWorkArea]) -> WindowPlacement {
        compute_window_placement(
            saved,
            monitors,
            Some(0),
            MIN_WINDOW_SIZE,
            DEFAULT_WINDOW_SIZE,
        )
        .expect("placement")
    }

    #[test]
    fn workspace_save_keeps_the_window_position() {
        let saved = bounds(10.0, 20.0, 1200.0, 800.0);
        let snapshot = snapshot_with_bounds(json!({"workspaces": [{"id": "w1"}]}), Some(saved));
        assert_eq!(snapshot.bounds, Some(saved));
        assert_eq!(snapshot.workspaces[0]["id"], "w1");
    }

    #[test]
    fn detached_window_does_not_inherit_parent_position() {
        let mut parent = snapshot_from_workspace_value(json!({"workspaces": [{"id": "w1"}]}));
        parent.bounds = Some(bounds(10.0, 20.0, 1200.0, 800.0));
        let detached = detached_snapshot(&parent);
        assert_eq!(detached.bounds, None);
        assert_eq!(detached.workspaces, parent.workspaces);
    }

    #[test]
    fn profile_snapshot_round_trips_window_positions() {
        let store = TempStore::new();
        let path = store.0.join("profiles/p.json");
        let mut first = snapshot_from_workspace_value(json!({"workspaces": [{"id": "w1"}]}));
        first.bounds = Some(WindowBounds {
            maximized: true,
            ..bounds(10.0, 20.0, 1200.0, 800.0)
        });
        let second = snapshot_from_workspace_value(json!({"workspaces": [{"id": "w2"}]}));
        write_profile_snapshot_at(&path, "p", "P", &[first.clone(), second]);
        let restored = read_profile_snapshot_at(&path);
        assert_eq!(restored[0].bounds, first.bounds);
        assert_eq!(restored[1].bounds, None);
    }

    #[test]
    fn legacy_and_malformed_bounds_still_load_the_registry() {
        let store = TempStore::new();
        let path = store.0.join("windows.json");
        write_workspace_text_at(
            &path,
            r#"[
              {"id":"main","profileId":"default","lastActiveAt":1,"workspaces":[],"terminals":[],
               "bounds":{"x":-7.0,"y":0.0,"width":1294.0,"height":807.0}},
              {"id":"other","profileId":"default","lastActiveAt":2,"workspaces":[],"terminals":[],
               "bounds":{"x":"bad"}}
            ]"#,
        )
        .unwrap();
        let entries = load_entries_at(&path);
        assert_eq!(entries.len(), 2);
        assert_eq!(
            entries[0].snapshot.bounds,
            Some(bounds(-7.0, 0.0, 1294.0, 807.0))
        );
        assert_eq!(entries[1].snapshot.bounds, None);
    }

    #[test]
    fn bounds_updates_skip_unchanged_values_and_keep_restored_size_when_maximized() {
        let normal = bounds(100.0, 50.0, 1200.0, 800.0);
        assert_eq!(next_window_bounds(None, normal), Some(normal));
        assert_eq!(next_window_bounds(Some(&normal), normal), None);
        let moved = bounds(300.0, 50.0, 1200.0, 800.0);
        assert_eq!(next_window_bounds(Some(&normal), moved), Some(moved));

        let maximized_frame = WindowBounds {
            maximized: true,
            ..bounds(-8.0, -8.0, 1936.0, 1048.0)
        };
        let maximized = next_window_bounds(Some(&normal), maximized_frame).unwrap();
        assert_eq!(
            maximized,
            WindowBounds {
                maximized: true,
                ..normal
            }
        );
        assert_eq!(next_window_bounds(Some(&maximized), maximized_frame), None);
        // Un-maximizing reports the restored frame and clears the flag.
        assert_eq!(next_window_bounds(Some(&maximized), normal), Some(normal));
        // Maximized with no prior record: keep the frame so there is something to restore.
        assert_eq!(
            next_window_bounds(None, maximized_frame),
            Some(maximized_frame)
        );
        assert_eq!(
            next_window_bounds(Some(&normal), bounds(0.0, 0.0, 80.0, 800.0)),
            None
        );
    }

    #[test]
    fn placement_keeps_a_saved_frame_that_fits() {
        let saved = bounds(200.0, 100.0, 1200.0, 800.0);
        let placement = place(Some(&saved), &[monitor(0, 0, 1920, 1040, 1.0)]);
        assert_eq!(placement.rect, rect(200, 100, 1200, 800));
        assert!(!placement.maximized);
    }

    #[test]
    fn placement_shrinks_and_moves_a_saved_frame_into_its_work_area() {
        // Title bar is on the second monitor; frame hangs off its bottom-right.
        let monitors = [
            monitor(0, 0, 1920, 1040, 1.0),
            monitor(1920, 0, 1600, 860, 1.0),
        ];
        let saved = bounds(3000.0, 300.0, 1800.0, 1000.0);
        let placement = place(Some(&saved), &monitors);
        assert_eq!(placement.rect, rect(1920, 0, 1600, 860));

        let saved = bounds(2900.0, 400.0, 1000.0, 700.0);
        let placement = place(Some(&saved), &monitors);
        assert_eq!(placement.rect, rect(2520, 160, 1000, 700));
    }

    #[test]
    fn placement_keeps_maximized_flag() {
        let saved = WindowBounds {
            maximized: true,
            ..bounds(200.0, 100.0, 1200.0, 800.0)
        };
        let placement = place(Some(&saved), &[monitor(0, 0, 1920, 1040, 1.0)]);
        assert!(placement.maximized);
        assert_eq!(placement.rect, rect(200, 100, 1200, 800));
    }

    #[test]
    fn placement_centres_on_primary_without_a_record() {
        let monitors = [
            monitor(-1920, 0, 1920, 1040, 1.0),
            monitor(0, 0, 2560, 1400, 1.0),
        ];
        let placement = compute_window_placement(
            None,
            &monitors,
            Some(1),
            MIN_WINDOW_SIZE,
            DEFAULT_WINDOW_SIZE,
        )
        .unwrap();
        assert_eq!(placement.rect, rect(640, 300, 1280, 800));
        assert!(!placement.maximized);
    }

    #[test]
    fn placement_shrinks_default_size_on_scaled_1080p() {
        // 1920x1080 at 150%: work area 1920x1032 physical; 1280x800 logical is
        // 1920x1200 physical and must shrink to the work area.
        let placement = place(None, &[monitor(0, 0, 1920, 1032, 1.5)]);
        assert_eq!(placement.rect, rect(0, 0, 1920, 1032));
        // 125%: 1600x1000 physical fits in 1920x1032 and is centred.
        let placement = place(None, &[monitor(0, 0, 1920, 1032, 1.25)]);
        assert_eq!(placement.rect, rect(160, 16, 1600, 1000));
    }

    #[test]
    fn placement_recentres_when_the_saved_monitor_is_gone() {
        let saved = bounds(4000.0, 200.0, 1000.0, 700.0);
        let placement = place(Some(&saved), &[monitor(0, 0, 1920, 1040, 1.0)]);
        assert_eq!(placement.rect, rect(460, 170, 1000, 700));
        // Only the bottom edge visible: the title bar is off-screen, so recentre.
        let saved = bounds(200.0, -650.0, 1000.0, 700.0);
        let placement = place(Some(&saved), &[monitor(0, 0, 1920, 1040, 1.0)]);
        assert_eq!(placement.rect, rect(460, 170, 1000, 700));
        // Unknown primary index falls back to the first monitor.
        let placement = compute_window_placement(
            None,
            &[monitor(0, 0, 1920, 1040, 1.0)],
            Some(5),
            MIN_WINDOW_SIZE,
            DEFAULT_WINDOW_SIZE,
        )
        .unwrap();
        assert_eq!(placement.rect, rect(320, 120, 1280, 800));
    }

    #[test]
    fn placement_applies_minimum_size_unless_the_work_area_is_smaller() {
        let saved = bounds(100.0, 100.0, 300.0, 200.0);
        let placement = place(Some(&saved), &[monitor(0, 0, 1920, 1040, 1.0)]);
        assert_eq!(placement.rect, rect(100, 100, 800, 600));
        // Minimum scales with the monitor: 800x600 at 200% is 1600x1200.
        let placement = place(Some(&saved), &[monitor(0, 0, 3840, 2080, 2.0)]);
        assert_eq!(placement.rect, rect(100, 100, 1600, 1200));
        // Work area smaller than the minimum wins.
        let placement = place(Some(&saved), &[monitor(0, 0, 700, 500, 1.0)]);
        assert_eq!(placement.rect, rect(0, 0, 700, 500));
        let placement = place(None, &[monitor(0, 0, 700, 500, 1.0)]);
        assert_eq!(placement.rect, rect(0, 0, 700, 500));
    }

    #[test]
    fn placement_needs_a_monitor() {
        assert_eq!(
            compute_window_placement(None, &[], Some(0), MIN_WINDOW_SIZE, DEFAULT_WINDOW_SIZE),
            None
        );
    }

    fn entry_with(id: &str, profile_id: &str, workspace_id: &str, at: i64) -> WindowEntry {
        WindowEntry {
            id: id.into(),
            profile_id: profile_id.into(),
            snapshot: snapshot_from_workspace_value(json!({"workspaces": [{"id": workspace_id}]})),
            detached_workspace_id: None,
            detached_parent_window_id: None,
            last_active_at: at,
        }
    }

    #[test]
    fn placement_frame_is_the_requested_outer_frame() {
        let placement = WindowPlacement {
            rect: rect(-1700, 40, 1600, 900),
            maximized: false,
            scale_factor: 1.0,
        };
        assert_eq!(placement.frame(), bounds(-1700.0, 40.0, 1600.0, 900.0));
        let placement = WindowPlacement {
            maximized: true,
            ..placement
        };
        assert!(placement.frame().maximized);
    }

    #[test]
    fn placement_match_allows_two_pixels_per_edge() {
        let expected = bounds(100.0, 50.0, 1200.0, 800.0);
        assert!(matches_placement(&expected, &expected));
        assert!(matches_placement(
            &expected,
            &bounds(102.0, 48.0, 1199.0, 803.0)
        ));
        // Left edge 3 px off.
        assert!(!matches_placement(
            &expected,
            &bounds(97.0, 50.0, 1203.0, 800.0)
        ));
        // Right edge 3 px off.
        assert!(!matches_placement(
            &expected,
            &bounds(100.0, 50.0, 1203.0, 800.0)
        ));
        // Bottom edge 3 px off.
        assert!(!matches_placement(
            &expected,
            &bounds(100.0, 50.0, 1200.0, 803.0)
        ));
        // A frame somewhere else entirely is not ours.
        assert!(!matches_placement(
            &expected,
            &bounds(0.0, 0.0, 1280.0, 800.0)
        ));
    }

    #[test]
    fn placement_in_points_uses_the_target_monitor_scale() {
        // Saved on a 1.0 external display, window currently on a 2.0 Retina
        // screen with a 28 pt title bar (56 physical px there).
        let external = WindowPlacement {
            rect: rect(1600, 100, 1200, 800),
            maximized: false,
            scale_factor: 1.0,
        };
        assert_eq!(
            placement_in_points(&external, (0, 56), 2.0),
            (1600.0, 100.0, 1200.0, 772.0)
        );
        // Back onto the Retina screen while the window sits on the 1.0 one.
        let retina = WindowPlacement {
            rect: rect(200, 100, 2400, 1600),
            maximized: false,
            scale_factor: 2.0,
        };
        assert_eq!(
            placement_in_points(&retina, (0, 28), 1.0),
            (100.0, 50.0, 1200.0, 772.0)
        );
        // A bogus scale falls back to 1.0 instead of dividing by zero.
        let bogus = WindowPlacement {
            scale_factor: 0.0,
            ..external
        };
        assert_eq!(
            placement_in_points(&bogus, (0, 0), f64::NAN),
            (1600.0, 100.0, 1200.0, 800.0)
        );
    }

    #[test]
    fn placement_carries_the_chosen_monitor_scale() {
        let monitors = [
            MonitorWorkArea {
                rect: rect(0, 0, 2880, 1750),
                scale_factor: 2.0,
            },
            MonitorWorkArea {
                rect: rect(2880, 0, 1920, 1040),
                scale_factor: 1.0,
            },
        ];
        let saved = bounds(3000.0, 100.0, 1200.0, 800.0);
        let placement = compute_window_placement(
            Some(&saved),
            &monitors,
            Some(0),
            MIN_WINDOW_SIZE,
            DEFAULT_WINDOW_SIZE,
        )
        .unwrap();
        assert_eq!(placement.scale_factor, 1.0);
        let centred = compute_window_placement(
            None,
            &monitors,
            Some(0),
            MIN_WINDOW_SIZE,
            DEFAULT_WINDOW_SIZE,
        )
        .unwrap();
        assert_eq!(centred.scale_factor, 2.0);
    }

    #[test]
    fn placement_match_compares_maximized_state_not_geometry() {
        let expected = WindowBounds {
            maximized: true,
            ..bounds(100.0, 50.0, 1200.0, 800.0)
        };
        let maximized_frame = WindowBounds {
            maximized: true,
            ..bounds(-8.0, -8.0, 1936.0, 1048.0)
        };
        assert!(matches_placement(&expected, &maximized_frame));
        // Not maximized (yet): not the placement we asked for.
        assert!(!matches_placement(
            &expected,
            &bounds(100.0, 50.0, 1200.0, 800.0)
        ));
        // Expected a normal frame but the window is maximized.
        assert!(!matches_placement(
            &bounds(100.0, 50.0, 1200.0, 800.0),
            &WindowBounds {
                maximized: true,
                ..bounds(100.0, 50.0, 1200.0, 800.0)
            }
        ));
    }

    #[test]
    fn settle_tracker_saves_once_after_the_last_event() {
        let mut tracker = BoundsSettleTracker::default();
        // First event starts a waiter; the burst after it does not.
        let seen = tracker.note_event("main").expect("start a waiter");
        assert_eq!(tracker.note_event("main"), None);
        assert_eq!(tracker.note_event("main"), None);
        // The waiter wakes while events kept coming: wait for the latest.
        let SettleCheck::WaitAgain(latest) = tracker.check("main", seen) else {
            panic!("expected to wait again");
        };
        assert_ne!(latest, seen);
        // Quiet since: save exactly once.
        assert_eq!(tracker.check("main", latest), SettleCheck::Save);
        // The next event after a save starts a new waiter.
        assert!(tracker.note_event("main").is_some());
    }

    #[test]
    fn settle_tracker_keeps_windows_apart_and_abandons_closed_ones() {
        let mut tracker = BoundsSettleTracker::default();
        let main = tracker.note_event("main").unwrap();
        let other = tracker.note_event("other").unwrap();
        assert_eq!(tracker.note_event("other"), None);
        assert_eq!(tracker.check("main", main), SettleCheck::Save);
        assert!(matches!(
            tracker.check("other", other),
            SettleCheck::WaitAgain(_)
        ));
        let seen = tracker.note_event("main").unwrap();
        tracker.forget("main");
        assert_eq!(tracker.check("main", seen), SettleCheck::Abandon);
    }

    #[test]
    fn new_main_entry_takes_content_but_not_bounds_from_another_window() {
        let mut other = entry_with("profile-work-1-1", "work", "w1", 5);
        other.snapshot.bounds = Some(bounds(400.0, 300.0, 1000.0, 700.0));
        let (profile_id, snapshot) = main_seed_from_entries(&[other.clone()]).unwrap();
        assert_eq!(profile_id, "work");
        assert_eq!(snapshot.workspaces, other.snapshot.workspaces);
        assert_eq!(snapshot.bounds, None);
        assert!(main_seed_from_entries(&[]).is_none());
    }

    #[test]
    fn reseeded_main_entry_keeps_its_own_bounds() {
        let mut current = entry_with("main", "default", "old", 1);
        current.snapshot.bounds = Some(bounds(10.0, 20.0, 1200.0, 800.0));
        let mut seeded = entry_with("main", "work", "new", 2);
        seeded.snapshot.bounds = Some(bounds(400.0, 300.0, 1000.0, 700.0));
        let reseeded = reseed_entry_keeping_bounds(&current, seeded);
        assert_eq!(reseeded.snapshot.bounds, current.snapshot.bounds);
        assert_eq!(reseeded.snapshot.workspaces[0]["id"], "new");
        assert_eq!(reseeded.profile_id, "work");
    }

    #[test]
    fn saving_a_workspace_keeps_the_entry_bounds() {
        let mut entry = entry_with("main", "default", "old", 1);
        entry.snapshot.bounds = Some(bounds(10.0, 20.0, 1200.0, 800.0));
        apply_saved_workspace(&mut entry, json!({"workspaces": [{"id": "new"}]}));
        assert_eq!(
            entry.snapshot.bounds,
            Some(bounds(10.0, 20.0, 1200.0, 800.0))
        );
        assert_eq!(entry.snapshot.workspaces[0]["id"], "new");
        assert!(entry.last_active_at > 1);
    }

    #[test]
    fn loading_a_profile_keeps_the_window_bounds() {
        let mut main = entry_with("main", "default", "old", 1);
        main.snapshot.bounds = Some(bounds(10.0, 20.0, 1200.0, 800.0));
        main.detached_workspace_id = Some("stale".into());
        let mut entries = vec![main];
        let loaded = load_profile_workspace_into_entries(
            &mut entries,
            "main",
            "work",
            json!({"workspaces": [{"id": "new"}]}),
        );
        assert_eq!(
            loaded.snapshot.bounds,
            Some(bounds(10.0, 20.0, 1200.0, 800.0))
        );
        assert_eq!(loaded.profile_id, "work");
        assert_eq!(loaded.detached_workspace_id, None);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].snapshot.bounds, loaded.snapshot.bounds);
        assert_eq!(entries[0].snapshot.workspaces[0]["id"], "new");
        // A window without an entry gets one, with no bounds to keep.
        let created = load_profile_workspace_into_entries(
            &mut entries,
            "profile-work-1-2",
            "work",
            json!({"workspaces": [{"id": "w2"}]}),
        );
        assert_eq!(entries.len(), 2);
        assert_eq!(created.snapshot.bounds, None);
    }

    #[test]
    fn detached_entry_does_not_inherit_parent_bounds() {
        let mut parent = entry_with("main", "work", "w1", 1);
        parent.snapshot.bounds = Some(bounds(10.0, 20.0, 1200.0, 800.0));
        let detached = detached_entry_from_parent(parent.clone(), "w1", "main");
        assert_eq!(detached.snapshot.bounds, None);
        assert_eq!(detached.snapshot.workspaces, parent.snapshot.workspaces);
        assert_eq!(detached.profile_id, "work");
        assert_eq!(detached.detached_workspace_id.as_deref(), Some("w1"));
        assert_eq!(detached.detached_parent_window_id.as_deref(), Some("main"));
        assert!(detached.id.starts_with("detached-w1-"));
    }
}
