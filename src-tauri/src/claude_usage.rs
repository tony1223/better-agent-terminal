// Host-wide Claude subscription usage poller (5h / 7d windows).
//
// Lives in Rust ON PURPOSE rather than the node sidecar:
//   - it survives sidecar deaths/restarts (the poller's host process IS the
//     most stable layer we have), and
//   - it works before the node runtime exists at all (lightweight first boot,
//     where the sidecar cannot even spawn until runtime auto-install runs).
//
// ONE thread per host, keyed to the ACTIVE account: every cycle re-reads
// <CLAUDE_CONFIG_DIR|~/.claude>/.credentials.json, so an account switch is
// picked up on the next tick. Renderer windows never poll — they consume the
// `agent:usage` runtime event, which the event hub also relays to remote
// clients (host-owned data per the remote state ownership policy).
//
// Runs on the headless bat-server too, not just the desktop shell: a remote
// client (BAT Mobile) may well be paired with a headless host, and usage is
// host-owned state it expects to receive there like anywhere else. Everything
// here goes through HostContext for that reason — there is no AppHandle on a
// headless host. `BAT_DISABLE_USAGE_POLL=1` opts a host out entirely.
//
// Data source is the same endpoint the CLI's /usage command uses
// (api.anthropic.com/api/oauth/usage). It is UNDOCUMENTED: parsing is
// defensive, every failure degrades to "no update this tick", and HTTP errors
// back off exponentially (up to 15 min). Machines with no Claude login (e.g.
// remote-client-only boxes) stay quiet on a slow retry.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use crate::event_hub::publish_runtime_event;
use crate::host_context::HostContext;
use crate::log_file::append_line;

// Persisted diagnostics follow the project convention: append to
// <app-data>/logs/debug.log (same file the renderer logger uses).
fn warn(ctx: &HostContext, message: &str) {
    eprintln!("[claude-usage] {message}");
    if let Some(dir) = ctx.data_dir_opt() {
        let millis = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or_default();
        let _ = append_line(
            &dir.join("logs").join("debug.log"),
            &format!("{millis} [claude-usage] {message}\n"),
        );
    }
}

const USAGE_URL: &str = "https://api.anthropic.com/api/oauth/usage";
const POLL_INTERVAL: Duration = Duration::from_secs(150); // requested 2-3 min cadence
const CREDS_MISSING_RETRY: Duration = Duration::from_secs(600);
const BACKOFF_MAX: Duration = Duration::from_secs(900);
const FETCH_TIMEOUT: Duration = Duration::from_secs(15);
const FIRST_POLL_DELAY: Duration = Duration::from_secs(3);

fn claude_config_dir(ctx: &HostContext) -> Option<PathBuf> {
    if let Ok(dir) = std::env::var("CLAUDE_CONFIG_DIR") {
        if !dir.trim().is_empty() {
            return Some(PathBuf::from(dir));
        }
    }
    ctx.home_dir().map(|home| home.join(".claude"))
}

enum TokenError {
    Missing,
    Invalid,
}

fn token_from_credentials_json(raw: &str) -> Result<String, TokenError> {
    let parsed: Value = serde_json::from_str(raw).map_err(|_| TokenError::Invalid)?;
    match parsed
        .get("claudeAiOauth")
        .and_then(|o| o.get("accessToken"))
        .and_then(Value::as_str)
    {
        Some(token) if !token.is_empty() => Ok(token.to_string()),
        _ => Err(TokenError::Invalid),
    }
}

fn read_access_token(ctx: &HostContext) -> Result<String, TokenError> {
    // account_store::read_cli_credentials handles the platform differences
    // (file on Windows/Linux, Keychain on macOS). Fall back to the config-dir
    // file for CLAUDE_CONFIG_DIR overrides in dev/tests.
    if let Some(raw) = crate::account_store::read_cli_credentials() {
        if let Ok(token) = token_from_credentials_json(&raw) {
            return Ok(token);
        }
    }
    let path = claude_config_dir(ctx)
        .ok_or(TokenError::Missing)?
        .join(".credentials.json");
    let raw = std::fs::read_to_string(path).map_err(|_| TokenError::Missing)?;
    token_from_credentials_json(&raw)
}

fn normalize_window(bucket: Option<&Value>) -> Option<Value> {
    let obj = bucket?.as_object()?;
    // Endpoint reports utilization as 0-100; the SDK's rate_limit_event uses
    // 0-1. Normalize to 0-1 so both sources feed the same renderer state.
    let utilization = obj
        .get("utilization")
        .and_then(Value::as_f64)
        .map(|u| u / 100.0);
    // resets_at stays an ISO string — the renderer parses it (Date.parse),
    // which spares us a Rust datetime dependency.
    let resets_at = obj.get("resets_at").and_then(Value::as_str);
    if utilization.is_none() && resets_at.is_none() {
        return None;
    }
    Some(json!({
        "utilization": utilization,
        "resetsAt": resets_at,
    }))
}

/// Pure; unit-tested. Returns None when the (undocumented) response carries
/// no usable windows so schema drift degrades to "no update" silently.
pub fn normalize_usage_response(data: &Value) -> Option<Value> {
    let five_hour = normalize_window(data.get("five_hour"));
    let seven_day = normalize_window(data.get("seven_day"));
    if five_hour.is_none() && seven_day.is_none() {
        return None;
    }
    let extra = data
        .get("extra_usage")
        .and_then(Value::as_object)
        .map(|extra| {
            json!({
                "isEnabled": extra.get("is_enabled").and_then(Value::as_bool).unwrap_or(false),
                "monthlyLimit": extra.get("monthly_limit").and_then(Value::as_f64),
                "usedCredits": extra.get("used_credits").and_then(Value::as_f64),
                "currency": extra.get("currency").and_then(Value::as_str),
            })
        });
    Some(json!({
        "fiveHour": five_hour,
        "sevenDay": seven_day,
        "extraUsage": extra,
    }))
}

// Best-effort label: which account do these percentages belong to. Reads the
// sidecar-maintained account index from the app data dir; any failure simply
// drops the label.
fn active_account_email(ctx: &HostContext) -> Option<String> {
    let data_dir = ctx.sidecar_spawn_config().ok()?.data_dir?;
    let raw = std::fs::read_to_string(data_dir.join("claude-accounts.json")).ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    let active_id = parsed.get("activeAccountId")?.as_str()?;
    parsed
        .get("accounts")?
        .as_array()?
        .iter()
        .find(|a| a.get("id").and_then(Value::as_str) == Some(active_id))
        .and_then(|a| a.get("email"))
        .and_then(Value::as_str)
        .map(|s| s.to_string())
}

// Provider ids the two usage kinds publish under (shared/providers.json). The
// fallbacks keep the historical ids if the manifest ever lacks the kind.
fn anthropic_usage_provider() -> &'static str {
    crate::providers::provider_with_usage("anthropic-oauth").unwrap_or("claude")
}

fn codex_usage_provider() -> &'static str {
    crate::providers::provider_with_usage("codex-rate-limits").unwrap_or("codex")
}

fn poll_once(ctx: &HostContext, client: &reqwest::blocking::Client) -> Duration {
    let provider = anthropic_usage_provider();
    let token = match read_access_token(ctx) {
        Ok(token) => token,
        Err(_) => return CREDS_MISSING_RETRY, // not logged in here: stay quiet
    };

    let response = client
        .get(USAGE_URL)
        .bearer_auth(token)
        .header("anthropic-beta", "oauth-2025-04-20")
        .timeout(FETCH_TIMEOUT)
        .send();

    let data: Value = match response
        .and_then(|r| r.error_for_status())
        .and_then(|r| r.json())
    {
        Ok(data) => data,
        Err(err) => {
            // 401 self-heals: the CLI refreshes credentials and the next tick
            // re-reads the file. 429/5xx/network: back off.
            warn(ctx, &format!("poll failed: {err}"));
            let retry = BACKOFF_MAX.min(POLL_INTERVAL * 4);
            let reason = match err.status().map(|s| s.as_u16()) {
                Some(429) => "rate_limited",
                Some(401) | Some(403) => "unauthorized",
                _ => "network",
            };
            publish_stale(ctx, provider, reason, retry);
            return retry;
        }
    };

    let Some(mut snapshot) = normalize_usage_response(&data) else {
        warn(ctx, "response had no usable windows (schema drift?)");
        let retry = BACKOFF_MAX.min(POLL_INTERVAL * 4);
        publish_stale(ctx, provider, "network", retry);
        return retry;
    };

    if let Some(obj) = snapshot.as_object_mut() {
        obj.insert("provider".into(), json!(provider));
        obj.insert(
            "accountEmail".into(),
            active_account_email(ctx)
                .map(Value::String)
                .unwrap_or(Value::Null),
        );
        obj.insert("fetchedAt".into(), json!(now_ms()));
    }

    store_and_publish(ctx, provider, snapshot);
    POLL_INTERVAL
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

// Last published snapshot per provider. The broadcast alone is lossy: the
// first poll fires ~3s after Rust setup, BEFORE the webview has subscribed,
// so without a pull path a freshly started app shows nothing until the next
// tick (150s). The renderer cache pulls this once on startup.
fn snapshot_store() -> &'static Mutex<HashMap<String, Value>> {
    static STORE: OnceLock<Mutex<HashMap<String, Value>>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn store_and_publish(ctx: &HostContext, provider: &str, snapshot: Value) {
    let first = {
        let Ok(mut store) = snapshot_store().lock() else {
            return;
        };
        store
            .insert(provider.to_string(), snapshot.clone())
            .is_none()
    };
    publish_stored_snapshot(ctx, provider, snapshot, first);
}

// A failed poll should not leave the UI guessing: re-publish the last good
// snapshot for this provider with a `stale` marker (why, and when the next
// attempt is due). A successful poll publishes a fresh snapshot without the
// marker, which clears it. No prior snapshot: nothing to annotate, stay quiet.
fn publish_stale(ctx: &HostContext, provider: &str, reason: &str, retry: Duration) {
    let snapshot = {
        let Ok(mut store) = snapshot_store().lock() else {
            return;
        };
        let Some(mut snapshot) = store.get(provider).cloned() else {
            return;
        };
        if let Some(obj) = snapshot.as_object_mut() {
            obj.insert(
                "stale".into(),
                json!({
                    "reason": reason,
                    "retryAt": now_ms() + retry.as_millis() as u64,
                }),
            );
        }
        store.insert(provider.to_string(), snapshot.clone());
        snapshot
    };
    publish_stored_snapshot(ctx, provider, snapshot, false);
}

fn publish_stored_snapshot(ctx: &HostContext, provider: &str, snapshot: Value, first: bool) {
    if first {
        // One success line per provider per app run, so logs can distinguish
        // "polled fine but nobody was listening" from "never ran".
        warn(ctx, &format!("first {provider} usage snapshot published"));
    }
    publish_runtime_event(
        ctx,
        "agent:usage",
        json!({ "payload": snapshot }),
        "rust-usage-poller",
    );
}

fn merge_and_publish_codex_update(ctx: &HostContext, update: Value) {
    let (snapshot, first) = {
        let Ok(mut store) = snapshot_store().lock() else {
            return;
        };
        let snapshot = merge_codex_usage_snapshot(store.get(codex_usage_provider()), &update);
        let first = store
            .insert(codex_usage_provider().to_string(), snapshot.clone())
            .is_none();
        (snapshot, first)
    };
    publish_stored_snapshot(ctx, codex_usage_provider(), snapshot, first);
}

/// Pull path for the renderer cache and for remote clients: last snapshot per
/// provider, or empty. `tauri::command` only exists in the desktop build; the
/// headless server reaches this through the remote invoke dispatch instead.
#[cfg_attr(feature = "desktop", tauri::command)]
pub fn agent_usage_snapshot() -> Value {
    match snapshot_store().lock() {
        Ok(store) => json!(store.clone()),
        Err(_) => json!({}),
    }
}

// Lazy per-account usage peek for the account dropdown: NON-active Claude
// accounts are only queried when the menu opens (never on a recurring poll),
// with a short cache so rapid menu reopens don't hammer the endpoint. Tokens
// for inactive accounts are NEVER refreshed — if one has expired we simply
// return null and the row shows no usage.
//
// Desktop-only, unlike the poller above: this backs a local menu affordance and
// is reached solely as a Tauri command, with no remote channel. Ungated it would
// be dead code on the headless server.
#[cfg(feature = "desktop")]
const PEEK_CACHE_TTL: Duration = Duration::from_secs(60);

#[cfg(feature = "desktop")]
fn peek_cache() -> &'static Mutex<HashMap<String, (std::time::Instant, Value)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (std::time::Instant, Value)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn agent_usage_peek(account_id: String) -> Value {
    if let Ok(cache) = peek_cache().lock() {
        if let Some((at, value)) = cache.get(&account_id) {
            if at.elapsed() < PEEK_CACHE_TTL {
                return value.clone();
            }
        }
    }
    let id_for_task = account_id.clone();
    let result = crate::async_rt::spawn_blocking(move || -> Value {
        let Some(raw) = crate::account_store::peek_account_credential(&id_for_task) else {
            return Value::Null;
        };
        let Ok(token) = token_from_credentials_json(&raw) else {
            return Value::Null;
        };
        let Ok(client) = reqwest::blocking::Client::builder().build() else {
            return Value::Null;
        };
        let response = client
            .get(USAGE_URL)
            .bearer_auth(token)
            .header("anthropic-beta", "oauth-2025-04-20")
            .timeout(Duration::from_secs(10))
            .send();
        let data: Value = match response
            .and_then(|r| r.error_for_status())
            .and_then(|r| r.json())
        {
            Ok(data) => data,
            Err(_) => return Value::Null, // expired token / network — best effort
        };
        let Some(mut snapshot) = normalize_usage_response(&data) else {
            return Value::Null;
        };
        if let Some(obj) = snapshot.as_object_mut() {
            obj.insert("provider".into(), json!(anthropic_usage_provider()));
            obj.insert("fetchedAt".into(), json!(now_ms()));
        }
        snapshot
    })
    .await
    .unwrap_or(Value::Null);

    if let Ok(mut cache) = peek_cache().lock() {
        cache.insert(account_id, (std::time::Instant::now(), result.clone()));
    }
    result
}

// ---- Codex (one account, one poll — same principle) ------------------------
//
// Codex exposes an OFFICIAL v2 app-server RPC, `account/rateLimits/read`,
// returning { rateLimits: { primary, secondary, planType, ... } }. `primary`
// and `secondary` are slots, not stable duration labels: either slot may be
// absent, and current servers can put the weekly window in `primary` when no
// 5h window applies. Classify by windowDurationMins; position is only a
// compatibility fallback for older servers that omitted the duration.

const CODEX_FIVE_HOUR_MINUTES: u64 = 5 * 60;
const CODEX_SEVEN_DAY_MINUTES: u64 = 7 * 24 * 60;

#[derive(Clone, Copy)]
enum CodexWindowKind {
    FiveHour,
    SevenDay,
}

// resetsAt units are not spelled out in the schema; epoch SECONDS is the
// codex-rs convention. Anything that already looks like milliseconds (>=1e12)
// passes through untouched.
fn epoch_to_ms(value: f64) -> u64 {
    if value >= 1e12 {
        value as u64
    } else {
        (value * 1000.0) as u64
    }
}

fn codex_number(obj: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<f64> {
    keys.iter()
        .find_map(|key| obj.get(*key).and_then(Value::as_f64))
}

fn codex_window_duration(obj: &serde_json::Map<String, Value>) -> Option<u64> {
    codex_number(obj, &["windowDurationMins", "window_minutes"])
        .filter(|value| value.is_finite() && *value >= 0.0)
        .map(|value| value as u64)
}

// Outer None means malformed/unusable. Inner None means a valid window with
// an explicit duration BAT does not label as 5h or 7d.
fn normalize_codex_window(
    window: &Value,
    positional_fallback: CodexWindowKind,
) -> Option<(Option<CodexWindowKind>, Value)> {
    let obj = window.as_object()?;
    let used_percent = codex_number(obj, &["usedPercent", "used_percent"]);
    let resets_at = codex_number(obj, &["resetsAt", "resets_at"]).map(epoch_to_ms);
    if used_percent.is_none() && resets_at.is_none() {
        return None;
    }
    let duration = codex_window_duration(obj);
    let kind = match duration {
        Some(CODEX_FIVE_HOUR_MINUTES) => Some(CodexWindowKind::FiveHour),
        Some(CODEX_SEVEN_DAY_MINUTES) => Some(CodexWindowKind::SevenDay),
        Some(_) => None,
        None => Some(positional_fallback),
    };
    Some((
        kind,
        json!({
            "utilization": used_percent.map(|value| value / 100.0),
            "resetsAt": resets_at,
            "windowDurationMins": duration,
        }),
    ))
}

/// Pure; unit-tested. Accepts either the read response or the updated
/// notification params — both wrap the snapshot under `rateLimits`.
pub fn normalize_codex_rate_limits(raw: &Value) -> Option<Value> {
    // Reads can contain several independent quota buckets. The status line
    // represents the general Codex quota, never a model-specific reserve.
    // Notifications also carry limitId: without filtering it, a 0% reserve
    // update overwrites a non-zero Codex weekly quota in the shared cache.
    let snapshot = raw
        .get("rateLimitsByLimitId")
        .and_then(|limits| limits.get("codex"))
        .or_else(|| raw.get("rateLimits"))
        .unwrap_or(raw);
    let obj = snapshot.as_object()?;
    if let Some(limit_id) = obj.get("limitId").or_else(|| obj.get("limit_id")) {
        // Missing/null IDs are supported for older app-servers. Explicit
        // IDs must match; zero itself is valid after a real quota reset.
        if !limit_id.is_null() && limit_id.as_str() != Some("codex") {
            return None;
        }
    }
    if !obj.contains_key("primary") && !obj.contains_key("secondary") {
        return None;
    }
    let mut five_hour = None;
    let mut seven_day = None;
    let mut saw_valid_slot = false;
    for (key, fallback) in [
        ("primary", CodexWindowKind::FiveHour),
        ("secondary", CodexWindowKind::SevenDay),
    ] {
        let Some(window) = obj.get(key) else {
            continue;
        };
        if window.is_null() {
            saw_valid_slot = true;
            continue;
        }
        let Some((kind, normalized)) = normalize_codex_window(window, fallback) else {
            continue;
        };
        saw_valid_slot = true;
        match kind {
            Some(CodexWindowKind::FiveHour) => five_hour = Some(normalized),
            Some(CodexWindowKind::SevenDay) => seven_day = Some(normalized),
            None => {}
        }
    }
    if !saw_valid_slot {
        return None;
    }
    Some(json!({
        "provider": codex_usage_provider(),
        "fiveHour": five_hour,
        "sevenDay": seven_day,
        "planType": obj
            .get("planType")
            .or_else(|| obj.get("plan_type"))
            .and_then(Value::as_str),
    }))
}

// `account/rateLimits/updated` is a sparse rolling update. Non-null windows
// replace the matching duration from the last authoritative read; absent or
// null windows keep their prior value. A later full read still replaces the
// whole provider snapshot and clears windows that no longer apply.
fn merge_codex_usage_snapshot(previous: Option<&Value>, update: &Value) -> Value {
    let Some(previous) = previous.and_then(Value::as_object) else {
        return update.clone();
    };
    let Some(update) = update.as_object() else {
        return Value::Object(previous.clone());
    };
    let mut merged = previous.clone();
    for key in ["fiveHour", "sevenDay"] {
        if let Some(value) = update.get(key).filter(|value| !value.is_null()) {
            merged.insert(key.to_string(), value.clone());
        }
    }
    for key in ["provider", "fetchedAt"] {
        if let Some(value) = update.get(key) {
            merged.insert(key.to_string(), value.clone());
        }
    }
    if let Some(plan_type) = update.get("planType").filter(|value| !value.is_null()) {
        merged.insert("planType".to_string(), plan_type.clone());
    }
    Value::Object(merged)
}

fn timestamped_codex_snapshot(raw: &Value) -> Option<Value> {
    let mut snapshot = normalize_codex_rate_limits(raw)?;
    if let Some(obj) = snapshot.as_object_mut() {
        obj.insert("fetchedAt".into(), json!(now_ms()));
    }
    Some(snapshot)
}

/// Publish a codex rate-limit snapshot (from poll or push notification) as an
/// agent:usage event. Quietly drops unusable payloads.
pub fn publish_codex_usage(ctx: &HostContext, raw: &Value) {
    let Some(snapshot) = timestamped_codex_snapshot(raw) else {
        return;
    };
    store_and_publish(ctx, codex_usage_provider(), snapshot);
}

/// Merge a sparse `account/rateLimits/updated` notification without reviving
/// positional assumptions or clearing windows omitted by the notification.
pub fn publish_codex_usage_update(ctx: &HostContext, raw: &Value) {
    let Some(update) = timestamped_codex_snapshot(raw) else {
        return;
    };
    merge_and_publish_codex_update(ctx, update);
}

// Poll codex through the EXISTING shared app-server connection (one process,
// one account). No connection (codex not in use) → cheap no-op; we never spawn
// an app-server just to read usage.
fn poll_codex_once(ctx: &HostContext) -> Duration {
    // try_state, not state: state() panics on an unregistered type, and this runs
    // on the thread shared with the Claude poll — a panic here would take that
    // down with it. A host with no codex app-server just has nothing to read.
    if let Some(state) = ctx.try_state::<crate::codex_app_server::CodexAppServerState>() {
        if let Some(raw) = state.fetch_account_rate_limits(ctx) {
            publish_codex_usage(ctx, &raw);
        }
    }
    POLL_INTERVAL
}

/// Spawn the host-wide poll thread. Call once from host setup — desktop `setup`
/// or the headless server's startup, both of which have a HostContext by then.
pub fn start(ctx: HostContext) {
    if std::env::var("BAT_DISABLE_USAGE_POLL").as_deref() == Ok("1") {
        return;
    }
    std::thread::Builder::new()
        .name("claude-usage-poll".into())
        .spawn(move || {
            let client = match reqwest::blocking::Client::builder().build() {
                Ok(client) => client,
                Err(err) => {
                    warn(&ctx, &format!("http client init failed: {err}"));
                    return;
                }
            };
            std::thread::sleep(FIRST_POLL_DELAY);
            // Per-provider due times on a coarse scheduler tick, so one
            // provider's backoff (e.g. Claude not logged in → 10 min retry)
            // never starves another's cadence. Providers come from
            // shared/providers.json and are polled by their `usage` kind;
            // providers disabled in Settings → Providers are not polled at all.
            let tick = Duration::from_secs(30);
            let mut due: HashMap<&'static str, std::time::Instant> = HashMap::new();
            loop {
                let now = std::time::Instant::now();
                let enabled = crate::providers::enabled_provider_ids(
                    &crate::providers::provider_toggles(&ctx),
                    crate::commands::agent::bat_debug_enabled(),
                );
                for provider in crate::providers::providers() {
                    let id = provider.id.as_str();
                    if !enabled.contains(&id) {
                        // Re-enabling polls it on the next tick.
                        due.remove(id);
                        continue;
                    }
                    if due.get(id).is_some_and(|next| now < *next) {
                        continue;
                    }
                    let delay = match provider.usage.as_str() {
                        "anthropic-oauth" => poll_once(&ctx, &client),
                        "codex-rate-limits" => poll_codex_once(&ctx),
                        // No usage to poll ("none"): never scheduled, so this
                        // is re-checked each tick at no cost.
                        _ => continue,
                    };
                    due.insert(id, now + delay);
                }
                std::thread::sleep(tick);
            }
        })
        .ok();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_live_endpoint_shape() {
        let out = normalize_usage_response(&json!({
            "five_hour": { "utilization": 46.0, "resets_at": "2026-06-12T22:29:59.744481+08:00" },
            "seven_day": { "utilization": 17.0, "resets_at": "2026-06-15T10:59:59.744501+08:00" },
            "seven_day_sonnet": { "utilization": 0.0 },
            "extra_usage": { "is_enabled": true, "monthly_limit": 1000, "used_credits": 12.5, "currency": "USD" },
            "tangelo": null,
        }))
        .expect("usable windows");
        assert_eq!(out["fiveHour"]["utilization"].as_f64(), Some(0.46));
        assert_eq!(
            out["fiveHour"]["resetsAt"].as_str(),
            Some("2026-06-12T22:29:59.744481+08:00")
        );
        assert_eq!(out["sevenDay"]["utilization"].as_f64(), Some(0.17));
        assert_eq!(out["extraUsage"]["monthlyLimit"].as_f64(), Some(1000.0));
        assert_eq!(out["extraUsage"]["isEnabled"].as_bool(), Some(true));
    }

    #[test]
    fn tolerates_partial_windows() {
        let out = normalize_usage_response(&json!({ "five_hour": { "utilization": 80.0 } }))
            .expect("five_hour present");
        assert_eq!(out["fiveHour"]["utilization"].as_f64(), Some(0.8));
        assert!(out["fiveHour"]["resetsAt"].is_null());
        assert!(out["sevenDay"].is_null());
        assert!(out["extraUsage"].is_null());
    }

    #[test]
    fn schema_drift_degrades_to_none() {
        assert!(normalize_usage_response(&json!(null)).is_none());
        assert!(normalize_usage_response(&json!({})).is_none());
        assert!(
            normalize_usage_response(&json!({ "five_hour": "weird", "seven_day": 42 })).is_none()
        );
    }

    #[test]
    fn normalizes_codex_read_response() {
        let out = normalize_codex_rate_limits(&json!({
            "rateLimits": {
                "limitId": "codex",
                "primary": { "usedPercent": 32.5, "windowDurationMins": 300, "resetsAt": 1781300000 },
                "secondary": { "usedPercent": 8.0, "windowDurationMins": 10080, "resetsAt": 1781700000 },
                "planType": "plus"
            },
            "rateLimitsByLimitId": null
        }))
        .expect("usable snapshot");
        assert_eq!(out["provider"].as_str(), Some("codex"));
        assert_eq!(out["fiveHour"]["utilization"].as_f64(), Some(0.325));
        // epoch seconds -> ms
        assert_eq!(
            out["fiveHour"]["resetsAt"].as_u64(),
            Some(1_781_300_000_000)
        );
        assert_eq!(out["sevenDay"]["utilization"].as_f64(), Some(0.08));
        assert_eq!(out["planType"].as_str(), Some("plus"));
    }

    #[test]
    fn reserve_updates_do_not_overwrite_codex_weekly_quota() {
        let mut cached = normalize_codex_rate_limits(&json!({
            "rateLimits": {
                "limitId": "codex",
                "primary": { "usedPercent": 29.0, "windowDurationMins": 10080 },
                "secondary": null
            }
        }))
        .unwrap();
        for id_key in ["limitId", "limit_id"] {
            for id in ["base_model_inference", "codex_other_model"] {
                let mut limits = json!({
                    "primary": { "usedPercent": 0.0, "windowDurationMins": 10080 },
                    "secondary": null
                });
                limits[id_key] = json!(id);
                let update = normalize_codex_rate_limits(&json!({ "rateLimits": limits }));
                assert!(update.is_none(), "must ignore quota bucket {id}");
                if let Some(update) = update {
                    cached = merge_codex_usage_snapshot(Some(&cached), &update);
                }
                assert_eq!(cached["sevenDay"]["utilization"].as_f64(), Some(0.29));
            }
        }
        // Do not 'fix' this by rejecting all zeroes: genuine resets must work.
        let reset = normalize_codex_rate_limits(&json!({
            "rateLimits": {
                "limitId": "codex",
                "primary": { "usedPercent": 0.0, "windowDurationMins": 10080 }
            }
        }))
        .unwrap();
        cached = merge_codex_usage_snapshot(Some(&cached), &reset);
        assert_eq!(cached["sevenDay"]["utilization"].as_f64(), Some(0.0));
    }

    #[test]
    fn codex_read_prefers_general_bucket_from_limit_map() {
        let out = normalize_codex_rate_limits(&json!({
            "rateLimits": {
                "limitId": "base_model_inference",
                "primary": { "usedPercent": 0.0, "windowDurationMins": 10080 }
            },
            "rateLimitsByLimitId": {
                "base_model_inference": {
                    "limitId": "base_model_inference",
                    "primary": { "usedPercent": 0.0, "windowDurationMins": 10080 }
                },
                "codex": {
                    "limitId": "codex",
                    "primary": { "usedPercent": 29.0, "windowDurationMins": 10080 }
                }
            }
        }))
        .unwrap();
        assert_eq!(out["sevenDay"]["utilization"].as_f64(), Some(0.29));
    }

    #[test]
    fn classifies_codex_weekly_only_primary_by_duration() {
        // Current Pro responses can move the weekly bucket into `primary`
        // when no 5h bucket applies. This is the shape that exposed the BAT
        // positional-mapping bug in production.
        let out = normalize_codex_rate_limits(&json!({
            "rateLimits": {
                "limitId": "codex",
                "primary": {
                    "usedPercent": 10.0,
                    "windowDurationMins": 10_080,
                    "resetsAt": 1_784_784_810
                },
                "secondary": null,
                "planType": "pro"
            }
        }))
        .expect("weekly-only snapshot");
        assert!(out["fiveHour"].is_null());
        assert_eq!(out["sevenDay"]["utilization"].as_f64(), Some(0.1));
        assert_eq!(out["sevenDay"]["windowDurationMins"].as_u64(), Some(10_080));
    }

    #[test]
    fn classifies_codex_windows_independently_of_slot_and_case() {
        let out = normalize_codex_rate_limits(&json!({
            "primary": {
                "used_percent": 17.0,
                "window_minutes": 10_080,
                "resets_at": 1_784_784_810
            },
            "secondary": {
                "used_percent": 8.0,
                "window_minutes": 300,
                "resets_at": 1_784_400_000
            },
            "plan_type": "pro"
        }))
        .expect("reordered snapshot");
        assert_eq!(out["fiveHour"]["utilization"].as_f64(), Some(0.08));
        assert_eq!(out["sevenDay"]["utilization"].as_f64(), Some(0.17));
        assert_eq!(out["planType"].as_str(), Some("pro"));
    }

    #[test]
    fn explicit_unknown_codex_window_clears_named_windows() {
        let out = normalize_codex_rate_limits(&json!({
            "rateLimits": {
                "primary": {
                    "usedPercent": 25.0,
                    "windowDurationMins": 15,
                    "resetsAt": 1_784_400_000
                },
                "secondary": null
            }
        }))
        .expect("valid unsupported duration");
        assert!(out["fiveHour"].is_null());
        assert!(out["sevenDay"].is_null());
    }

    #[test]
    fn sparse_codex_updates_preserve_unmentioned_windows() {
        let previous = json!({
            "provider": "codex",
            "fiveHour": { "utilization": 0.2, "resetsAt": 1000 },
            "sevenDay": { "utilization": 0.3, "resetsAt": 2000 },
            "planType": "plus",
            "fetchedAt": 1
        });
        let update = json!({
            "provider": "codex",
            "fiveHour": null,
            "sevenDay": { "utilization": 0.4, "resetsAt": 3000 },
            "planType": null,
            "fetchedAt": 2
        });
        let merged = merge_codex_usage_snapshot(Some(&previous), &update);
        assert_eq!(merged["fiveHour"]["utilization"].as_f64(), Some(0.2));
        assert_eq!(merged["sevenDay"]["utilization"].as_f64(), Some(0.4));
        assert_eq!(merged["planType"].as_str(), Some("plus"));
        assert_eq!(merged["fetchedAt"].as_u64(), Some(2));
    }

    #[test]
    fn normalizes_codex_updated_notification_and_bare_snapshot() {
        // Notification params wrap the snapshot under rateLimits too.
        let wrapped = normalize_codex_rate_limits(&json!({
            "rateLimits": { "primary": { "usedPercent": 50.0, "resetsAt": 1781300000000_u64 } }
        }))
        .expect("wrapped snapshot");
        // already-ms resetsAt passes through untouched
        assert_eq!(
            wrapped["fiveHour"]["resetsAt"].as_u64(),
            Some(1_781_300_000_000)
        );

        let bare = normalize_codex_rate_limits(&json!({
            "primary": { "usedPercent": 10.0 }
        }))
        .expect("bare snapshot");
        assert_eq!(bare["fiveHour"]["utilization"].as_f64(), Some(0.1));
        assert!(bare["sevenDay"].is_null());
    }

    #[test]
    fn codex_schema_drift_degrades_to_none() {
        assert!(normalize_codex_rate_limits(&json!({})).is_none());
        assert!(normalize_codex_rate_limits(&json!({ "rateLimits": {} })).is_none());
        assert!(
            normalize_codex_rate_limits(&json!({ "rateLimits": { "primary": "weird" } })).is_none()
        );
    }
}
