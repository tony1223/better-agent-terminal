// Persistent Codex app-server controller.
//
// This is intentionally a compatibility adapter, not a renderer contract
// change. Codex app-server speaks JSON-RPC over JSONL; this module maps its
// thread/turn/item notifications back into the existing claude:* event shape
// consumed by the renderer.

mod persistent;

use crate::app_data;
use crate::codex_account_store;
use crate::codex_auth;
use crate::commands::app as app_cmd;
use crate::event_hub::publish_runtime_event;
use crate::sidecar::BridgeError;
use crate::subprocess::hide_console_window;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::hash::Hasher;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant, UNIX_EPOCH};
// Manager is only needed for the desktop resource-dir escape hatch (app.app()).
#[cfg(feature = "desktop")]
use tauri::Manager;

use crate::host_context::HostContext;

// Codex's catalog marks the GPT-5.6 tier "older generation" with an upgrade
// pointer to gpt-6-sol; new sessions without an explicit choice follow it.
const DEFAULT_CODEX_MODEL: &str = "gpt-6-sol";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const TURN_START_TIMEOUT: Duration = Duration::from_secs(60);
const PENDING_TURN_INTERRUPT_TIMEOUT: Duration = Duration::from_secs(30);
const PENDING_TURN_POLL_INTERVAL: Duration = Duration::from_millis(25);
const MSG_BUFFER_CAP: usize = 300;
const DEFAULT_CODEX_CONTEXT_WINDOW: u64 = 1_000_000;
const GPT_5_6_CONTEXT_WINDOW_FALLBACK: u64 = 353_400;
// Initial estimates from the Codex 0.177.3 catalog. Token usage updates
// supply the actual context window for the running thread.
const GPT_6_CONTEXT_WINDOW_FALLBACK: u64 = 272_000;
const DEFAULT_CODEX_REASONING_SUMMARY: &str = "auto";
const COMMAND_OUTPUT_EMIT_INTERVAL: Duration = Duration::from_millis(100);
/// Per-command output kept for the live tool row: the first bytes plus a
/// sliding window of the latest ones. Everything in between is dropped and
/// counted. Without a bound, a chatty command made every 100ms snapshot below
/// clone, serialise and post the entire output to the webview, which is how a
/// long-running Bash tool took the host past 90 GiB and froze every window.
const COMMAND_OUTPUT_HEAD_LIMIT: usize = 16 * 1024;
const COMMAND_OUTPUT_TAIL_LIMIT: usize = 48 * 1024;
const CODEX_CONNECTION_IDLE_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const CODEX_IDLE_REAPER_INTERVAL: Duration = Duration::from_secs(30);
const CODEX_ACCOUNT_STATE_FILE: &str = "codex-account-state.json";
const BAT_CONTEXT_TRANSFER_MARKER: &str = "# BAT Context Transfer";
const MAX_CONTEXT_TRANSFER_BYTES: usize = 256 * 1024;
static CODEX_TEMP_IMAGE_COUNTER: AtomicU64 = AtomicU64::new(0);
static CODEX_HOME_PROBE_COUNTER: AtomicU64 = AtomicU64::new(0);

type ReplySender = Sender<Result<Value, String>>;

/// Output of one command execution, bounded to head + tail (see the limits above).
#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct BoundedCommandOutput {
    head: String,
    tail: String,
    dropped_bytes: usize,
}

impl BoundedCommandOutput {
    fn from_text(text: &str) -> Self {
        let mut output = Self::default();
        output.push_str(text);
        output
    }

    fn push_str(&mut self, delta: &str) {
        let mut rest = delta;
        if self.head.len() < COMMAND_OUTPUT_HEAD_LIMIT {
            let cut = floor_char_boundary(rest, COMMAND_OUTPUT_HEAD_LIMIT - self.head.len());
            self.head.push_str(&rest[..cut]);
            rest = &rest[cut..];
        }
        if rest.is_empty() {
            return;
        }
        if rest.len() >= COMMAND_OUTPUT_TAIL_LIMIT {
            // The delta alone fills the window: nothing already buffered survives.
            let start = ceil_char_boundary(rest, rest.len() - COMMAND_OUTPUT_TAIL_LIMIT);
            self.dropped_bytes += self.tail.len() + start;
            self.tail.clear();
            self.tail.push_str(&rest[start..]);
            return;
        }
        self.tail.push_str(rest);
        if self.tail.len() > COMMAND_OUTPUT_TAIL_LIMIT {
            let cut = ceil_char_boundary(&self.tail, self.tail.len() - COMMAND_OUTPUT_TAIL_LIMIT);
            self.tail.drain(..cut);
            self.dropped_bytes += cut;
        }
    }

    fn snapshot(&self) -> String {
        if self.dropped_bytes == 0 {
            let mut text = String::with_capacity(self.head.len() + self.tail.len());
            text.push_str(&self.head);
            text.push_str(&self.tail);
            return text;
        }
        format!(
            "{}\n[... {} bytes of output omitted by BAT ...]\n{}",
            self.head, self.dropped_bytes, self.tail
        )
    }
}

/// Largest `i <= index` that is a char boundary of `text`.
fn floor_char_boundary(text: &str, index: usize) -> usize {
    let mut i = index.min(text.len());
    while !text.is_char_boundary(i) {
        i -= 1;
    }
    i
}

/// Smallest `i >= index` that is a char boundary of `text`.
fn ceil_char_boundary(text: &str, index: usize) -> usize {
    let mut i = index.min(text.len());
    while !text.is_char_boundary(i) {
        i += 1;
    }
    i
}

fn should_reap_codex_connection(
    idle_for: Duration,
    session_running: bool,
    login_in_progress: bool,
    pending_approval: bool,
) -> bool {
    idle_for >= CODEX_CONNECTION_IDLE_TIMEOUT
        && !session_running
        && !login_in_progress
        && !pending_approval
}

#[derive(Default)]
struct PendingTable {
    inner: Mutex<HashMap<u64, ReplySender>>,
}

impl PendingTable {
    fn insert(&self, id: u64, tx: ReplySender) {
        self.inner
            .lock()
            .expect("codex pending lock")
            .insert(id, tx);
    }

    fn take(&self, id: u64) -> Option<ReplySender> {
        self.inner.lock().expect("codex pending lock").remove(&id)
    }

    fn drain_all(&self) -> Vec<ReplySender> {
        self.inner
            .lock()
            .expect("codex pending lock")
            .drain()
            .map(|(_, tx)| tx)
            .collect()
    }
}

struct CodexConnection {
    stdin: Mutex<ChildStdin>,
    next_id: AtomicU64,
    pending: Arc<PendingTable>,
    child: Mutex<Child>,
    pid: u32,
    auth_account_id: Option<String>,
    /// CodexBinary::identity() of the binary this app-server was spawned
    /// with; ensure_connection recycles the connection when a different
    /// binary resolves (managed runtime installed after a fallback spawn).
    binary_identity: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CodexAccountState {
    active_codex_home: Option<String>,
}

impl CodexConnection {
    fn alloc_id(&self) -> u64 {
        self.next_id.fetch_add(1, Ordering::SeqCst) + 1
    }

    fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        let message = json!({ "method": method, "params": params });
        let mut stdin = self.stdin.lock().map_err(|_| "codex stdin lock poisoned")?;
        writeln!(stdin, "{message}").map_err(|err| err.to_string())?;
        stdin.flush().map_err(|err| err.to_string())
    }

    // Reply to a server->client JSON-RPC request (e.g. approval requests).
    // Codex blocks the active turn until the request id receives a response.
    fn send_response(&self, id: Value, result: Value) -> Result<(), String> {
        let message = json!({ "id": id, "result": result });
        let mut stdin = self.stdin.lock().map_err(|_| "codex stdin lock poisoned")?;
        writeln!(stdin, "{message}").map_err(|err| err.to_string())?;
        stdin.flush().map_err(|err| err.to_string())
    }

    fn send_error_response(&self, id: Value, code: i64, message_text: &str) -> Result<(), String> {
        let message = json!({
            "id": id,
            "error": { "code": code, "message": message_text }
        });
        let mut stdin = self.stdin.lock().map_err(|_| "codex stdin lock poisoned")?;
        writeln!(stdin, "{message}").map_err(|err| err.to_string())?;
        stdin.flush().map_err(|err| err.to_string())
    }

    fn request(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
        let id = self.alloc_id();
        let message = json!({ "method": method, "id": id, "params": params });
        let (tx, rx) = channel();
        self.pending.insert(id, tx);
        {
            let mut stdin = self.stdin.lock().map_err(|_| "codex stdin lock poisoned")?;
            if let Err(err) = writeln!(stdin, "{message}") {
                let _ = self.pending.take(id);
                return Err(err.to_string());
            }
            if let Err(err) = stdin.flush() {
                let _ = self.pending.take(id);
                return Err(err.to_string());
            }
        }
        match rx.recv_timeout(timeout) {
            Ok(result) => result,
            Err(_) => {
                let _ = self.pending.take(id);
                Err(format!("codex app-server request timed out: {method}"))
            }
        }
    }

    // The catalog belongs to the authenticated app-server, not to BAT's
    // built-in picker. Never infer access from a model name or another login.
    fn model_catalog(&self, app: &HostContext) -> Result<Value, String> {
        let mut rows = Vec::new();
        let mut cursor = Value::Null;
        let mut seen = HashSet::new();
        loop {
            let page = self.request_logged(app, "catalog", "model/list",
                json!({"limit":100,"includeHidden":false,"cursor":cursor}), Duration::from_secs(5))?;
            rows.extend(page["data"].as_array().ok_or("Invalid Codex model catalog")?.iter().cloned());
            let Some(next) = page["nextCursor"].as_str().filter(|s| !s.is_empty()) else { break; };
            if !seen.insert(next.to_owned()) { return Err("Repeated Codex catalog cursor".into()); }
            cursor = json!(next);
        }
        Ok(json!({"data": rows}))
    }

    fn blue_models(&self, app: &HostContext) -> Result<Vec<String>, String> {
        self.model_catalog(app).map(|page| blue_models_from_catalog(&page))
    }

    fn request_logged(
        &self,
        app: &HostContext,
        session_id: &str,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        let started = Instant::now();
        log_codex(
            app,
            session_id,
            format!("jsonrpc request start pid={} method={method}", self.pid),
        );
        let result = self.request(method, params, timeout);
        match &result {
            Ok(_) => log_codex(
                app,
                session_id,
                format!(
                    "jsonrpc request ok pid={} method={method} elapsedMs={}",
                    self.pid,
                    started.elapsed().as_millis()
                ),
            ),
            Err(err) => log_codex(
                app,
                session_id,
                format!(
                    "jsonrpc request failed pid={} method={method} elapsedMs={} error={err}",
                    self.pid,
                    started.elapsed().as_millis()
                ),
            ),
        }
        result
    }
}

impl Drop for CodexConnection {
    fn drop(&mut self) {
        self.terminate();
    }
}

impl CodexConnection {
    fn terminate(&self) {
        if let Ok(mut child) = self.child.lock() {
            let _ = child.kill();
            let _ = child.wait();
        }
        for tx in self.pending.drain_all() {
            let _ = tx.send(Err("codex agent process stopped".to_string()));
        }
    }
}

const MCP_ELICITATION: &str = "mcpServer/elicitation/request";

#[derive(Clone, Copy, PartialEq, Eq)]
enum ApprovalKind {
    Tool,
    McpConfirmation,
}

impl ApprovalKind {
    fn decision(self, result: &Value) -> &'static str {
        match result["behavior"].as_str() {
            Some("allow") if self == Self::Tool && result["dontAskAgain"] == true => {
                "acceptForSession"
            }
            Some("allow") => "accept",
            Some("cancel") if self == Self::McpConfirmation => "cancel",
            _ => "decline",
        }
    }

    fn response(self, decision: &str) -> Value {
        match self {
            Self::Tool => json!({ "decision": decision }),
            Self::McpConfirmation => json!({
                "action": decision,
                "content": (decision == "accept").then(|| json!({})),
                "_meta": null,
            }),
        }
    }
}

// The permission card can answer confirmations only. Never invent answers to
// form fields, follow auth URLs, or pass through private MCP metadata.
fn mcp_confirmation(params: &Value) -> Option<(&'static str, Value)> {
    let schema = &params["requestedSchema"];
    if params["mode"] != "form"
        || schema["type"] != "object"
        || !schema["properties"].as_object()?.is_empty()
        || schema.get("required").is_some_and(|fields| !fields.as_array().is_some_and(Vec::is_empty))
        || params["message"].as_str()?.trim().is_empty()
    {
        return None;
    }
    let server = params["serverName"].as_str()?.trim();
    if server.is_empty() {
        return None;
    }
    // toolName is rendered in the translated HTML title. Keep it static.
    let mut input = json!({ "mcpServer": server });
    let name = if server == "cua_repl" && params["_meta"]["connector_id"] == "computer-use" {
        if let Some(app) = params["_meta"]["tool_params"]["app"].as_str() {
            input["app"] = json!(app);
        }
        "Computer Use"
    } else {
        "MCP"
    };
    Some((name, input))
}

// The JSON-RPC request must be answered on the same connection or codex blocks the turn.
struct PendingApproval {
    kind: ApprovalKind,
    request_id: Value,
    session_id: String,
    connection: Weak<CodexConnection>,
    /// The `claude:permission-request` payload this approval was announced
    /// with. That event fires once and is never repeated, so a panel that was
    /// not subscribed at the time — not mounted yet on this launch, evicted by
    /// the terminal mount LRU, or a remote client whose tunnel was down — would
    /// otherwise have no way to learn the turn is waiting on it. Session state
    /// replays it from here.
    request_data: Value,
}

#[derive(Default)]
struct CodexRuntime {
    connection: Mutex<Option<Arc<CodexConnection>>>,
    last_connection_activity: Mutex<Option<Instant>>,
    idle_reaper_running: AtomicBool,
    spawn_lock: Mutex<()>,
    pending_unarchive: Mutex<Option<String>>,
}

#[derive(Default)]
struct CodexInner {
    connection: Mutex<Option<Arc<CodexConnection>>>,
    last_connection_activity: Mutex<Option<Instant>>,
    idle_reaper_running: AtomicBool,
    spawn_lock: Mutex<()>,
    // A reloaded session moves off the shared app-server so later reloads
    // can kill its process without interrupting another session.
    session_runtimes: Mutex<HashMap<String, Arc<CodexRuntime>>>,
    reloading_sessions: Mutex<HashSet<String>>,
    notification_lock: Mutex<()>,
    sessions: Mutex<HashMap<String, CodexSession>>,
    // Serialize send/replace/abort operations per session without blocking
    // independent agents. Notifications intentionally do not take this lock.
    turn_operation_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    thread_to_session: Mutex<HashMap<String, String>>,
    // Keyed by the synthetic toolUseId surfaced to the renderer
    // (claude:permission-request events).
    pending_approvals: Mutex<HashMap<String, PendingApproval>>,
    // Serializes unified-account auth catalog operations so concurrent windows
    // cannot interleave auth.json switches/captures.
    unified_swap_lock: Mutex<()>,
    // Set by account_login_cancel() to abort an in-flight `codex login` child;
    // the run_codex_login poll loop kills the process when it sees this.
    login_cancel: AtomicBool,
    local_login_active: AtomicBool,
    // One host-scoped app-server device-code login. The opaque login id is
    // required by new clients for poll/cancel; legacy clients may omit it while
    // exactly one login is pending.
    device_login: Mutex<Option<DeviceLoginSession>>,
    // Covers the gap between account/login/start request and storing the
    // returned app-server login id, so concurrent clients cannot both start.
    device_login_start_lock: Mutex<()>,
}

struct SessionReloadGuard {
    inner: Arc<CodexInner>,
    session_id: String,
}

impl Drop for SessionReloadGuard {
    fn drop(&mut self) {
        if let Ok(mut sessions) = self.inner.reloading_sessions.lock() {
            sessions.remove(&self.session_id);
        }
    }
}

enum DeviceLoginStatus {
    Pending,
    Cancelling,
    Completing,
    Success(Value),
    Error(String),
}

struct DeviceLoginSession {
    login_id: String,
    connection: Option<Arc<CodexConnection>>,
    status: DeviceLoginStatus,
    started: Instant,
}

/// Why ensure_connection() took a running app-server out of service.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RecycleReason {
    /// The unified-account auth id no longer matches the one the process was
    /// spawned with.
    AuthMismatch,
    /// A different codex binary resolves now (typically the managed runtime
    /// finished installing after a fallback spawn) and no turn is in flight.
    BinaryChanged,
}

impl RecycleReason {
    fn as_str(self) -> &'static str {
        match self {
            RecycleReason::AuthMismatch => "connection-auth-mismatch",
            RecycleReason::BinaryChanged => "binary-changed",
        }
    }
}

/// A connection ensure_connection() removed from the slot. The process is
/// being reaped on a background thread; only these facts remain for logging.
struct RecycledConnection {
    pid: u32,
    reason: RecycleReason,
    auth_account_id: Option<String>,
    binary_identity: String,
}

// Initialize the replacement process without starting a model turn. A persisted
// conversation must resume successfully; failure never creates a fresh thread.
fn reload_codex_runtime(
    session: &CodexSession,
    mut request: impl FnMut(&str, Value) -> Result<Value, BridgeError>,
) -> Result<String, BridgeError> {
    let response = if session.thread_has_started_turn {
        let thread_id = session.thread_id.as_ref()
            .ok_or_else(|| bridge_error("Codex thread not started"))?;
        let mut params = build_thread_resume_params(thread_id, &session.model, &session.cwd,
            &session.approval_policy, &session.sandbox_mode);
        params["serviceTier"] = json!(if session.effective_fast_mode() { "fast" } else { "default" });
        request("thread/resume", params)?
    } else {
        request("thread/start", build_thread_start_params(&session.model, &session.cwd,
            &session.approval_policy, &session.sandbox_mode))?
    };
    let thread_id = response.get("thread").and_then(|thread| thread.get("id"))
        .and_then(Value::as_str).or_else(|| response.get("threadId").and_then(Value::as_str))
        .ok_or_else(|| bridge_error("Codex agent restart returned no thread id"))?;
    if session.thread_has_started_turn && session.thread_id.as_deref() != Some(thread_id) {
        return Err(bridge_error("Codex agent restart returned a different conversation"));
    }
    Ok(thread_id.to_string())
}

/// Outcome of checking the running app-server against what resolves now.
enum ConnectionReuse {
    /// No app-server is running; the caller must spawn one.
    Missing,
    /// Keep using the running app-server. `stale_binary` is set when a
    /// different binary resolves but a turn is in flight, so recycling was
    /// deferred to a later idle call.
    Reuse {
        existing: Arc<CodexConnection>,
        stale_binary: bool,
    },
    /// The running app-server was taken out of the slot; spawn a fresh one.
    Recycled(RecycledConnection),
}

#[derive(Clone, Default)]
pub struct CodexAppServerState {
    inner: Arc<CodexInner>,
    runtime: Option<Arc<CodexRuntime>>,
}

#[derive(Clone)]
struct CodexSession {
    session_id: String,
    thread_id: Option<String>,
    // A newly created thread only lives in the current app-server process until
    // its first turn starts. If the idle reaper restarts that process first,
    // thread/resume cannot restore it because there is no rollout on disk yet.
    thread_has_started_turn: bool,
    cwd: String,
    model: String,
    sandbox_mode: String,
    approval_policy: String,
    effort: String,
    fast_mode: bool,
    fast_mode_epoch: u64,
    turn_fast_mode: bool,
    turn_blue_model: Option<String>,
    persistent: persistent::Persistent,
    fast_mode_data_dir: Option<PathBuf>,
    context_window: u64,
    start_time: Instant,
    active_turn_id: Option<String>,
    active_turn_key: Option<String>,
    // turn/start can return an id several seconds before turn/started arrives.
    // Keep that protocol gap explicit so replacement waits instead of treating
    // "no active turn" as proof that the returned turn is stale.
    active_turn_started: bool,
    assistant_text: String,
    thinking_text: String,
    input_tokens: u64,
    output_tokens: u64,
    cache_read_tokens: u64,
    // App-server tokenUsage.total is lifetime cumulative usage, while
    // tokenUsage.last is the latest request/context-window footprint.
    // Keep both: existing metadata consumers use the cumulative fields, but
    // context percentage must never divide lifetime usage by one window.
    last_input_tokens: u64,
    last_output_tokens: u64,
    last_cache_read_tokens: u64,
    num_turns: u64,
    last_turn_started_at: Option<Instant>,
    last_turn_first_token_ms: Option<u64>,
    last_turn_duration_ms: Option<u64>,
    messages: Vec<Value>,
    remote_history: crate::remote_history::History,
    temporary_image_paths: Vec<PathBuf>,
    command_outputs: HashMap<String, BoundedCommandOutput>,
    command_output_last_emit: HashMap<String, Instant>,
    runtime_status: Option<String>,
    runtime_message: Option<String>,
    runtime_status_started_at: Option<u128>,
    is_running: bool,
    is_resting: bool,
    abort_requested: bool,
    ignored_turn_ids: Vec<String>,
    warned_stale_turn_ids: Vec<String>,
    stale_turn_event_counts: HashMap<String, u64>,
}

#[derive(Debug, PartialEq, Eq)]
enum LocalTurnState {
    PendingStart,
    Started,
    Finished,
    Different(String),
}

#[derive(Debug)]
struct TurnInterruptResolution {
    ignored_turn_ids: Vec<String>,
    interrupted_turn_id: Option<String>,
}

impl CodexSession {
    fn check_reload_available(&self) -> Result<(), BridgeError> {
        if self.runtime_status.as_deref() == Some("reloading") {
            return Err(bridge_error("Session is already reloading"));
        }
        Ok(())
    }

    fn prepare_reload(&mut self) -> (Option<Value>, Vec<Value>, bool) {
        let had_work = self.is_running || self.active_turn_key.is_some();
        if let Some(turn_id) = self.active_turn_id.clone() { remember_ignored_turn(self, turn_id); }
        let partial = if had_work && (!self.assistant_text.is_empty() || !self.thinking_text.is_empty()) {
            let message = json!({
                "id": format!("assistant-reload-{}", now_millis()), "sessionId": self.session_id,
                "role": "assistant", "content": self.assistant_text,
                "thinking": self.thinking_text, "timestamp": now_millis(),
            });
            // Completed assistant items have already entered the transcript.
            let duplicate = self.messages.iter().rev().find(|item| item["role"] == "assistant").is_some_and(|last|
                last["role"] == "assistant" && last["content"] == message["content"]
                && (message["thinking"] == "" || last["thinking"] == message["thinking"]));
            if duplicate { None } else {
                push_session_item(self, message.clone());
                Some(message)
            }
        } else { None };
        self.assistant_text.clear();
        self.thinking_text.clear();
        self.is_running = false;
        self.active_turn_id = None;
        self.active_turn_key = None;
        self.active_turn_started = false;
        self.abort_requested = false;
        self.command_outputs.clear();
        self.command_output_last_emit.clear();
        set_runtime_status(self, "reloading", "Stopping the current agent and restarting with fresh MCP configuration.");
        let mut interrupted_tools = Vec::new();
        for item in &mut self.messages {
            if item.get("toolName").is_some() && item["status"] == "running" {
                item["status"] = json!("error");
                item["result"] = json!("Interrupted by session restart");
                interrupted_tools.push(json!({ "id": item["id"], "status": "error", "result": item["result"] }));
            }
        }
        (partial, interrupted_tools, had_work)
    }

    fn effective_fast_mode(&self) -> bool {
        if !self.fast_mode { return false; }
        let (allowed, epoch) = crate::commands::settings::fast_mode_policy(self.fast_mode_data_dir.as_deref());
        self.fast_mode && allowed && self.fast_mode_epoch == epoch && supports_codex_fast_mode(&self.model)
    }

    fn metadata(&self) -> Value {
        // Cached input is a subset of input tokens in the Codex app-server
        // protocol, so adding it again would double-count context usage.
        // `last`, not lifetime `total`, represents the active context window.
        let context_tokens = self.last_input_tokens + self.last_output_tokens;
        let (fast_mode_allowed, fast_mode_epoch) = crate::commands::settings::fast_mode_policy(self.fast_mode_data_dir.as_deref());
        let fast_mode = self.fast_mode && fast_mode_allowed && self.fast_mode_epoch == fast_mode_epoch && supports_codex_fast_mode(&self.model);
        let fast_mode_disabled_reason = if !crate::commands::settings::fast_mode_debug_enabled() {
            Some("Fast mode requires BAT_DEBUG=1 on the host.")
        } else if !fast_mode_allowed {
            Some("Enable Fast mode in host settings first.")
        } else {
            None
        };
        json!({
            "model": self.model,
            "contextWindowOverride": codex_context_window_override(&self.model),
            "sdkSessionId": self.thread_id,
            "cwd": self.cwd,
            "totalCost": 0,
            "inputTokens": self.input_tokens,
            "outputTokens": self.output_tokens,
            "durationMs": self.start_time.elapsed().as_millis() as u64,
            "numTurns": self.num_turns,
            "contextWindow": self.context_window,
            "maxOutputTokens": 0,
            "contextTokens": context_tokens,
            "cacheReadTokens": self.cache_read_tokens,
            "cacheCreationTokens": 0,
            "callCacheRead": 0,
            "callCacheWrite": 0,
            "lastQueryCalls": 1,
            "codexSandboxMode": self.sandbox_mode,
            "codexApprovalPolicy": self.approval_policy,
            "effort": self.turn_effort(),
            "persistent": self.persistent.metadata(self.is_running),
            "activeTurnId": self.active_turn_id.as_ref().filter(|_| self.is_running),
            "fastMode": fast_mode,
            "turnBlueModel": self.turn_blue_model.as_ref().filter(|_| self.is_running),
            "fastModePending": fast_mode != self.turn_fast_mode,
            "supportsFastMode": supports_codex_fast_mode(&self.model),
            "fastModeAllowed": fast_mode_allowed,
            "fastModeDisabledReason": fast_mode_disabled_reason,
            "fastModeState": if fast_mode { "pending" } else { "off" },
            "lastTurnFirstTokenMs": self.last_turn_first_token_ms,
            "lastTurnDurationMs": self.last_turn_duration_ms,
            "isStreaming": self.is_running,
            "runtimeStatus": self.runtime_status.as_deref(),
            "runtimeMessage": self.runtime_message.as_deref(),
            "runtimeStatusStartedAt": self.runtime_status_started_at,
        })
    }
}

fn set_runtime_status(session: &mut CodexSession, status: &str, message: &str) {
    session.runtime_status = Some(status.to_string());
    session.runtime_message = Some(message.to_string());
    session.runtime_status_started_at = Some(now_millis());
}

fn clear_runtime_status(session: &mut CodexSession) {
    session.runtime_status = None;
    session.runtime_message = None;
    session.runtime_status_started_at = None;
}

fn clear_runtime_status_if_set(session: &mut CodexSession) -> bool {
    let had_status = session.runtime_status.is_some()
        || session.runtime_message.is_some()
        || session.runtime_status_started_at.is_some();
    if had_status {
        clear_runtime_status(session);
    }
    had_status
}

fn apply_turn_start_response(
    session: &mut CodexSession,
    local_turn_key: &str,
    turn_id: &str,
) -> bool {
    let response_matches_pending = session.is_running
        && (session.active_turn_key.as_deref() == Some(local_turn_key)
            || session.active_turn_id.as_deref() == Some(turn_id));
    if response_matches_pending {
        session.active_turn_id = Some(turn_id.to_string());
        session.active_turn_key = Some(turn_id.to_string());
    }
    response_matches_pending
}

fn remember_ignored_turn(session: &mut CodexSession, turn_id: String) {
    if !session.ignored_turn_ids.iter().any(|id| id == &turn_id) {
        session.ignored_turn_ids.push(turn_id);
    }
    if session.ignored_turn_ids.len() > 16 {
        let drop_count = session.ignored_turn_ids.len() - 16;
        session.ignored_turn_ids.drain(0..drop_count);
    }
}

fn turn_is_stale_for_session(session: &CodexSession, method: &str, turn_id: &str) -> bool {
    session.ignored_turn_ids.iter().any(|id| id == turn_id)
        || ((method != "turn/started" || session.persistent_running())
            && session.active_turn_id.as_deref().is_some_and(|active| active != turn_id))
}

fn remember_warned_stale_turn(session: &mut CodexSession, turn_id: &str) -> bool {
    if session.warned_stale_turn_ids.iter().any(|id| id == turn_id) {
        return false;
    }
    session.warned_stale_turn_ids.push(turn_id.to_string());
    if session.warned_stale_turn_ids.len() > 16 {
        let drop_count = session.warned_stale_turn_ids.len() - 16;
        let dropped = session
            .warned_stale_turn_ids
            .drain(0..drop_count)
            .collect::<Vec<_>>();
        for dropped_turn_id in dropped {
            session.stale_turn_event_counts.remove(&dropped_turn_id);
        }
    }
    true
}

/// Codex model selections follow the Claude picker convention:
/// `<model>[:<N>k]`. The suffix is a Better Agent Terminal preset, not something
/// the app-server understands — it is translated into the per-thread
/// `model_context_window` config override (Codex clamps it to the catalog's
/// `max_context_window`, e.g. 872K for gpt-6-astra, and auto-compacts at 90%
/// of the resulting window) and stripped from the model id sent on
/// thread/start, thread/resume and turn/start. A bare selection leaves the
/// window at whatever the backend serves for the account.
fn split_codex_model_selection(selection: &str) -> (&str, Option<u64>) {
    if let Some((base, suffix)) = selection.rsplit_once(':') {
        if let Some(thousands) = suffix.strip_suffix('k') {
            if let Ok(n) = thousands.parse::<u64>() {
                if n > 0 && !base.is_empty() {
                    return (base, Some(n * 1000));
                }
            }
        }
    }
    (selection, None)
}

fn codex_base_model(selection: &str) -> &str {
    split_codex_model_selection(selection).0
}

fn codex_context_window_override(selection: &str) -> Option<u64> {
    split_codex_model_selection(selection).1
}

fn apply_codex_context_window_override(params: &mut Value, selection: &str) {
    if let Some(window) = codex_context_window_override(selection) {
        params["config"] = json!({ "model_context_window": window });
    }
}

fn codex_context_window_for_model(model: &str) -> u64 {
    if let Some(window) = codex_context_window_override(model) {
        return window;
    }
    match codex_base_model(model) {
        // The app-server reports the authoritative value in token usage updates.
        // Keep this fallback accurate before the first update arrives.
        "gpt-6.2-sol" | "gpt-6.1-terra" | "gpt-6.1-sol" => 500_000,
        "gpt-6.3-astra" | "gpt-6.2-astra" | "gpt-6-astra" | "gpt-6-sol" | "gpt-6-luna" => GPT_6_CONTEXT_WINDOW_FALLBACK,
        "gpt-5.6-sol" | "gpt-5.6-terra" | "gpt-5.6-luna" => GPT_5_6_CONTEXT_WINDOW_FALLBACK,
        _ => DEFAULT_CODEX_CONTEXT_WINDOW,
    }
}

fn bridge_error(message: impl Into<String>) -> BridgeError {
    BridgeError {
        message: message.into(),
    }
}

/// Presets whose sessions run on this Codex app-server: the Codex runtime
/// family in shared/providers.json (Codex Agent, its worktree variant, Fugu).
pub fn is_codex_agent_preset_id(preset: Option<&str>) -> bool {
    preset.is_some_and(|preset| {
        crate::providers::sdk_runtime_family(crate::providers::resolve_preset_alias(preset))
            == Some("codex")
    })
}

fn is_codex_agent_preset(options: &Value) -> bool {
    is_codex_agent_preset_id(options.get("agentPreset").and_then(Value::as_str))
}

pub fn should_handle_codex(options: &Option<Value>) -> bool {
    options.as_ref().map(is_codex_agent_preset).unwrap_or(false)
}

fn effective_cwd(options: &Value, context: &str) -> Result<String, BridgeError> {
    if options
        .get("useWorktree")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        if let Some(path) = options
            .get("worktreePath")
            .and_then(Value::as_str)
            .filter(|path| !path.trim().is_empty())
        {
            return Ok(path.to_string());
        }
    }
    let cwd = options
        .get("cwd")
        .and_then(Value::as_str)
        .filter(|path| !path.trim().is_empty())
        .ok_or_else(|| bridge_error(format!("codex app-server {context}: missing cwd")))?
        .to_string();
    Ok(cwd)
}

fn worktree_payload(options: &Value) -> Option<Value> {
    if !options
        .get("useWorktree")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return None;
    }
    let worktree_path = options
        .get("worktreePath")
        .and_then(Value::as_str)
        .filter(|path| !path.trim().is_empty())?;
    let branch_name = options
        .get("worktreeBranch")
        .and_then(Value::as_str)
        .filter(|branch| !branch.trim().is_empty())
        .unwrap_or("worktree");
    let git_root = Path::new(worktree_path)
        .parent()
        .and_then(Path::parent)
        .map(|path| path.to_string_lossy().to_string())
        .unwrap_or_default();
    Some(json!({
        "branchName": branch_name,
        "worktreePath": worktree_path,
        "sourceBranch": "",
        "gitRoot": git_root,
    }))
}

fn normalize_effort(value: Option<&str>) -> String {
    match value {
        Some(effort @ ("minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra")) => {
            effort.to_string()
        }
        _ => "high".to_string(),
    }
}

fn normalize_sandbox(value: Option<&str>) -> String {
    match value {
        Some("read-only") => "read-only".to_string(),
        Some("danger-full-access") => "danger-full-access".to_string(),
        _ => "workspace-write".to_string(),
    }
}

fn app_server_sandbox(value: &str) -> &'static str {
    match value {
        "read-only" => "read-only",
        "danger-full-access" => "danger-full-access",
        _ => "workspace-write",
    }
}

fn normalize_approval(value: Option<&str>) -> String {
    match value {
        Some("untrusted" | "on-request" | "never") => value.unwrap().to_string(),
        _ => "on-request".to_string(),
    }
}

enum CodexBinary {
    Native(PathBuf),
    Wrapper(String),
}

impl CodexBinary {
    /// Stable identity of a resolution result, recorded on the connection at
    /// spawn time so ensure_connection can tell when a *different* binary
    /// would resolve today (e.g. the managed runtime finished installing
    /// after this app-server was spawned from a PATH/npm fallback).
    fn identity(&self) -> String {
        match self {
            CodexBinary::Native(path) => format!("native:{}", path.display()),
            CodexBinary::Wrapper(command_name) => format!("wrapper:{command_name}"),
        }
    }
}

fn codex_exe_name() -> &'static str {
    if cfg!(windows) {
        "codex.exe"
    } else {
        "codex"
    }
}

fn codex_target_triple() -> Option<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "x86_64") => Some("x86_64-unknown-linux-musl"),
        ("linux", "aarch64") => Some("aarch64-unknown-linux-musl"),
        ("macos", "x86_64") => Some("x86_64-apple-darwin"),
        ("macos", "aarch64") => Some("aarch64-apple-darwin"),
        ("windows", "x86_64") => Some("x86_64-pc-windows-msvc"),
        ("windows", "aarch64") => Some("aarch64-pc-windows-msvc"),
        _ => None,
    }
}

fn codex_platform_package() -> Option<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "x86_64") => Some("codex-linux-x64"),
        ("linux", "aarch64") => Some("codex-linux-arm64"),
        ("macos", "x86_64") => Some("codex-darwin-x64"),
        ("macos", "aarch64") => Some("codex-darwin-arm64"),
        ("windows", "x86_64") => Some("codex-win32-x64"),
        ("windows", "aarch64") => Some("codex-win32-arm64"),
        _ => None,
    }
}

fn codex_runtime_key() -> Option<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "x86_64") => Some("linux-x64"),
        ("linux", "aarch64") => Some("linux-arm64"),
        ("macos", "x86_64") => Some("darwin-x64"),
        ("macos", "aarch64") => Some("darwin-arm64"),
        ("windows", "x86_64") => Some("win32-x64"),
        ("windows", "aarch64") => Some("win32-arm64"),
        _ => None,
    }
}

fn managed_codex_candidate(app: &HostContext) -> Option<PathBuf> {
    // Managed installs mirror the npm package layout (bin/ + codex-package.json
    // + codex-resources/ + codex-path/). Legacy flat installs (codex at the key
    // root) are deliberately not resolved: they lack the code-mode-host and
    // sandbox helper binaries, and skipping them lets the auto-installer
    // replace them with a complete layout.
    let path = app
        .data_dir_opt()?
        .join("runtimes")
        .join("codex")
        .join(crate::runtime_catalog::codex_version())
        .join(codex_runtime_key()?)
        .join("bin")
        .join(codex_exe_name());
    path.is_file().then_some(path)
}

fn bundled_codex_candidate(base: &Path) -> Option<PathBuf> {
    let triple = codex_target_triple()?;
    let platform_pkg = codex_platform_package()?;
    let exe = codex_exe_name();
    // The @openai/codex native package lays the binary out under
    // vendor/<triple>/bin/<exe>; older layouts used vendor/<triple>/codex/<exe>.
    // Probe both for every node_modules location.
    let vendor_roots = [
        base.join("node-sidecar")
            .join("node_modules")
            .join("@openai")
            .join(platform_pkg)
            .join("vendor")
            .join(triple),
        base.join("node-sidecar")
            .join("node_modules")
            .join("@openai")
            .join("codex")
            .join("vendor")
            .join(triple),
        base.join("node_modules")
            .join("@openai")
            .join(platform_pkg)
            .join("vendor")
            .join(triple),
        base.join("node_modules")
            .join("@openai")
            .join("codex")
            .join("vendor")
            .join(triple),
    ];
    // codex-runtime/bin/<exe> is the package layout current bundles ship;
    // codex-runtime/<exe> is the legacy flat layout of older bundles (kept so
    // an already-deployed bat-server bundle keeps resolving after an update).
    [
        base.join("codex-runtime").join("bin").join(exe),
        base.join("codex-runtime").join(exe),
    ]
    .into_iter()
    .chain(
        vendor_roots
            .iter()
            .flat_map(|root| [root.join("bin").join(exe), root.join("codex").join(exe)]),
    )
    .find(|path| path.is_file())
}

fn find_codex_on_path() -> Option<PathBuf> {
    let mut dirs = std::env::var_os("PATH")
        .map(|path| std::env::split_paths(&path).collect::<Vec<_>>())
        .unwrap_or_default();
    if cfg!(target_os = "macos") {
        dirs.extend([
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
            PathBuf::from("/usr/bin"),
        ]);
    } else if cfg!(target_os = "linux") {
        dirs.extend([
            PathBuf::from("/usr/local/bin"),
            PathBuf::from("/usr/bin"),
            PathBuf::from("/bin"),
        ]);
    }
    for dir in dirs {
        let candidate = dir.join(codex_exe_name());
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn resolve_codex_binary(app: &HostContext) -> CodexBinary {
    if let Ok(override_path) = std::env::var("BAT_CODEX_BIN") {
        let path = PathBuf::from(&override_path);
        if path.is_file() {
            let ext = path
                .extension()
                .and_then(|v| v.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if ext != "cmd" && ext != "bat" {
                return CodexBinary::Native(path);
            }
            return CodexBinary::Wrapper(override_path);
        }
    }

    if let Some(path) = managed_codex_candidate(app) {
        return CodexBinary::Native(path);
    }

    if let Some(path) = find_codex_on_path() {
        return CodexBinary::Native(path);
    }

    // Bundled-resource lookup is a desktop packaging concept; the headless
    // server resolves codex from PATH / cwd only.
    #[cfg(feature = "desktop")]
    if let Ok(resource_dir) = app.app().path().resource_dir() {
        if let Some(path) = bundled_codex_candidate(&resource_dir) {
            return CodexBinary::Native(path);
        }
    }

    if let Ok(mut cwd) = std::env::current_dir() {
        loop {
            if let Some(path) = bundled_codex_candidate(&cwd) {
                return CodexBinary::Native(path);
            }
            if !cwd.pop() {
                break;
            }
        }
    }

    CodexBinary::Wrapper("codex".to_string())
}

fn home_dir(app: &HostContext) -> Option<PathBuf> {
    app.home_dir()
}

fn default_codex_home(app: &HostContext) -> Option<PathBuf> {
    std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .or_else(|| home_dir(app).map(|home| home.join(".codex")))
}

fn codex_account_state_path(app: &HostContext) -> Option<PathBuf> {
    app.data_dir_opt()
        .map(|dir| dir.join(CODEX_ACCOUNT_STATE_FILE))
}

fn read_codex_account_state(app: &HostContext) -> CodexAccountState {
    let Some(path) = codex_account_state_path(app) else {
        return CodexAccountState::default();
    };
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<CodexAccountState>(&raw).ok())
        .unwrap_or_default()
}

fn write_codex_account_state(app: &HostContext, state: &CodexAccountState) -> Result<(), String> {
    let path = codex_account_state_path(app)
        .ok_or_else(|| "could not resolve app data dir for Codex account state".to_string())?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|err| format!("could not create Codex account state dir: {err}"))?;
    }
    fs::write(
        &path,
        serde_json::to_string_pretty(state)
            .map_err(|err| format!("could not encode Codex account state: {err}"))?,
    )
    .map_err(|err| format!("could not write Codex account state: {err}"))
}

// --- Tier 2 unified-account gate ------------------------------------------
//
// The unified model is opt-in via settings.json. When OFF, every code path
// below falls through to the verbatim legacy (per-CODEX_HOME) behavior.

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CodexSettingsProbe {
    // `None` (absent) means "use the default" — unified mode is ON by default;
    // it is only disabled when the user explicitly sets it to `false`.
    #[serde(default)]
    codex_unified_accounts: Option<bool>,
    #[serde(default)]
    codex_shared_home: Option<String>,
    #[serde(default)]
    codex_blue_mode: bool,
}

fn read_codex_settings(app: &HostContext) -> CodexSettingsProbe {
    let Some(dir) = app.data_dir_opt() else {
        return CodexSettingsProbe::default();
    };
    let Ok(raw) = fs::read_to_string(dir.join("settings.json")) else {
        return CodexSettingsProbe::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

pub(crate) fn codex_unified_enabled(app: &HostContext) -> bool {
    read_codex_settings(app)
        .codex_unified_accounts
        .unwrap_or(true)
}

/// The single runtime CODEX_HOME used in unified mode. Defaults to `~/.codex`
/// (mirrors Claude using the real `~/.claude`); overridable via `codexSharedHome`.
fn shared_home(app: &HostContext) -> Option<PathBuf> {
    let probe = read_codex_settings(app);
    if let Some(custom) = probe.codex_shared_home.filter(|s| !s.trim().is_empty()) {
        let path = PathBuf::from(custom.trim());
        if path.is_absolute() {
            return Some(path);
        }
    }
    default_codex_home(app)
}

pub(crate) fn active_codex_home(app: &HostContext) -> Option<PathBuf> {
    if codex_unified_enabled(app) {
        return shared_home(app);
    }
    read_codex_account_state(app)
        .active_codex_home
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| default_codex_home(app))
}

fn codex_home_not_writable(path: &Path, reason: impl std::fmt::Display) -> String {
    format!(
        "Codex home is not writable at {} ({reason}). Fix ownership/permissions for the BAT service user, or configure CODEX_HOME/codexSharedHome to a writable directory.",
        path.display()
    )
}

fn ensure_codex_home_writable_path(path: &Path) -> Result<(), String> {
    if path.exists() {
        if !path.is_dir() {
            return Err(codex_home_not_writable(path, "path is not a directory"));
        }
    } else {
        fs::create_dir_all(path).map_err(|err| codex_home_not_writable(path, err))?;
    }

    let probe_id = CODEX_HOME_PROBE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let probe = path.join(format!(
        ".bat-write-probe-{}-{probe_id}",
        std::process::id()
    ));
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
        .map_err(|err| codex_home_not_writable(path, err))?;
    drop(file);
    fs::remove_file(&probe).map_err(|err| codex_home_not_writable(path, err))
}

fn ensure_codex_home_writable(app: &HostContext) -> Result<(), String> {
    let home =
        active_codex_home(app).ok_or_else(|| "could not resolve active Codex home".to_string())?;
    ensure_codex_home_writable_path(&home)
}

/// Persist the live identity in the shared home back to the active account's
/// store on app exit (captures token refresh / new memory). No-op when the
/// unified model is OFF. Best-effort — never blocks shutdown.
pub fn snapshot_active_identity_on_exit(app: &HostContext) {
    if !codex_unified_enabled(app) {
        return;
    }
    let (Some(app_data), Some(shared)) = (app.data_dir_opt(), shared_home(app)) else {
        return;
    };
    app_cmd::log_tauri(
        app,
        &format!(
            "[codex-account] snapshot on exit before shared=[{}]",
            CodexAppServerState::auth_debug_summary(&shared)
        ),
    );
    codex_account_store::snapshot_active_for_exit(&app_data, &shared);
    app_cmd::log_tauri(
        app,
        &format!(
            "[codex-account] snapshot on exit after shared=[{}]",
            CodexAppServerState::auth_debug_summary(&shared)
        ),
    );
}

fn codex_home_label(path: &Path) -> String {
    path.file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .unwrap_or("Codex")
        .to_string()
}

fn codex_auth_summary(codex_home: &Path) -> (Option<String>, Option<String>, bool) {
    // Authenticated = an auth.json exists/readable. Email/account_id parsing
    // (including the id_token JWT fallback) is shared with the account store.
    let authenticated = fs::read_to_string(codex_home.join("auth.json")).is_ok();
    let (account_id, email) = codex_account_store::read_auth_identity(codex_home);
    (email, account_id, authenticated)
}

/// True when an account JSON value carries a non-empty `email`. Used to drop
/// email-less Codex homes (e.g. a bare `~/.codex`) from the account lists.
fn value_has_email(value: &Value) -> bool {
    value
        .get("email")
        .and_then(|email| email.as_str())
        .map(|email| !email.trim().is_empty())
        .unwrap_or(false)
}

fn codex_account_info_value(app: &HostContext, codex_home: PathBuf, active: bool) -> Value {
    let (email, account_id, authenticated) = codex_auth_summary(&codex_home);
    let label = email
        .clone()
        .unwrap_or_else(|| codex_home_label(&codex_home));
    json!({
        "id": codex_home.to_string_lossy(),
        "label": label,
        "email": email,
        "accountId": account_id,
        "codexHome": codex_home.to_string_lossy(),
        "authenticated": authenticated,
        "active": active,
        "isDefault": default_codex_home(app).as_deref() == Some(codex_home.as_path()),
    })
}

fn unified_account_info_value(
    account: &codex_account_store::CodexUnifiedAccount,
    shared: &Path,
    active: bool,
) -> Value {
    json!({
        "id": account.id,
        "label": account.label,
        "email": account.email,
        "accountId": account.account_id,
        // All unified accounts share one runtime home; keep the key so the
        // renderer's existing `activeCodexHome` fallback still resolves.
        "codexHome": shared.to_string_lossy(),
        "authenticated": true,
        "active": active,
        "isDefault": false,
        "unified": true,
        "needsLogin": account.needs_login,
        "lastValidatedAt": account.last_validated_at,
        "lastInvalidatedAt": account.last_invalidated_at,
        "lastAuthError": account.last_auth_error,
    })
}

fn discover_codex_homes(app: &HostContext) -> Vec<PathBuf> {
    let mut homes = Vec::new();
    let mut push_home = |path: Option<PathBuf>| {
        if let Some(path) = path {
            if !homes.iter().any(|existing| existing == &path) {
                homes.push(path);
            }
        }
    };

    push_home(active_codex_home(app));
    push_home(default_codex_home(app));

    if let Some(home) = home_dir(app) {
        if let Ok(entries) = fs::read_dir(home) {
            for entry in entries.flatten() {
                let path = entry.path();
                let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                    continue;
                };
                if name == ".codex" || name.starts_with(".codex-") {
                    push_home(Some(path));
                }
            }
        }
    }

    homes
}

// Read the Sakana/Fugu API key for the codex app-server runtime: an explicit
// env var wins, otherwise parse SAKANA_API_KEY from the codex home's `.env`
// (where the Fugu installer writes it, dotenvy KEY=VALUE). Returns None when
// Fugu isn't configured, so the default codex path is unaffected.
fn sakana_api_key_for_runtime(app: &HostContext) -> Option<String> {
    if let Ok(key) = std::env::var("SAKANA_API_KEY") {
        if !key.trim().is_empty() {
            return Some(key);
        }
    }
    let mut homes: Vec<PathBuf> = Vec::new();
    if let Some(h) = active_codex_home(app) {
        homes.push(h);
    }
    if let Some(h) = default_codex_home(app) {
        if !homes.contains(&h) {
            homes.push(h);
        }
    }
    homes
        .iter()
        .find_map(|home| read_env_file_key(&home.join(".env"), "SAKANA_API_KEY"))
}

fn read_env_file_key(path: &Path, key: &str) -> Option<String> {
    let content = std::fs::read_to_string(path).ok()?;
    for raw in content.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let line = line.strip_prefix("export ").unwrap_or(line);
        if let Some(rest) = line.strip_prefix(key) {
            if let Some(val) = rest.trim_start().strip_prefix('=') {
                let val = val.trim().trim_matches('"').trim_matches('\'');
                if !val.is_empty() {
                    return Some(val.to_string());
                }
            }
        }
    }
    None
}

fn build_codex_command(app: &HostContext) -> Command {
    build_codex_command_with_args(app, &["app-server"], true)
}

fn build_codex_command_with_args(
    app: &HostContext,
    subcommand: &[&str],
    with_api_key_env: bool,
) -> Command {
    let mut codex_path_dir: Option<PathBuf> = None;
    let mut command = match resolve_codex_binary(app) {
        CodexBinary::Native(path) => {
            codex_path_dir = codex_path_dir_for_binary(&path);
            let mut command = Command::new(path);
            command.args(subcommand);
            command
        }
        CodexBinary::Wrapper(command_name) => {
            #[cfg(windows)]
            {
                let mut command = Command::new("cmd");
                command.arg("/C").arg(command_name).args(subcommand);
                command
            }
            #[cfg(not(windows))]
            {
                let mut command = Command::new(command_name);
                command.args(subcommand);
                command
            }
        }
    };
    // The ChatGPT (browser) login flow must not see OPENAI_API_KEY, or codex
    // treats the account as API-key authenticated; only the app-server needs it.
    if with_api_key_env {
        if let Some(api_key) = codex_auth::configured_openai_key_for_runtime(app) {
            command.env("OPENAI_API_KEY", api_key);
        }
        // Additive: the Sakana/Fugu provider authenticates with SAKANA_API_KEY
        // (the Fugu installer stores it in $CODEX_HOME/.env). Setting it never
        // affects the default OpenAI codex path; fugu just won't auth if absent.
        if let Some(sakana_key) = sakana_api_key_for_runtime(app) {
            command.env("SAKANA_API_KEY", sakana_key);
        }
    }
    if let Some(codex_home) = active_codex_home(app) {
        command.env("CODEX_HOME", codex_home);
    }
    // The `codex` CLI is a Node script (`#!/usr/bin/env node`) and codex
    // itself shells out to `codex exec` subprocesses. When the .app is
    // launched from Finder/Spotlight, the inherited PATH does not include
    // common Node install locations like `/opt/homebrew/bin`, so `env` fails
    // with exit 127. Augment PATH with the resolved node directory plus
    // well-known fallbacks. Also prepend Codex's bundled `path/` directory so
    // descendant shell commands can find vendored tools such as `rg`.
    let extra_path_dirs = codex_path_dir.into_iter().collect::<Vec<_>>();
    if let Some(path) = augmented_path_with_runtime_dirs(&extra_path_dirs) {
        command.env("PATH", path);
    }
    // Avoid launching codex app-server with cwd `/` (the default when a macOS
    // .app is started from Finder). Per-turn requests still pass an explicit
    // cwd; this only guards against fallbacks that read the process cwd.
    if let Some(home) = app.home_dir() {
        if home.is_dir() {
            command.current_dir(home);
        }
    }
    hide_console_window(&mut command);
    command
}

const CODEX_LOGIN_TIMEOUT: Duration = Duration::from_secs(300);

fn is_device_code(token: &str) -> bool {
    let mut parts = token.split('-');
    let (Some(first), Some(second), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    let valid = |segment: &str| {
        segment.len() >= 3
            && segment.len() <= 8
            && segment
                .chars()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
    };
    valid(first) && valid(second)
}

/// Login failures can cross the remote transport and enter renderer logs.
/// Remove URLs and device-code-shaped tokens before returning them.
fn sanitize_login_error(input: &str) -> String {
    input
        .split_whitespace()
        .map(|token| {
            let trimmed = token.trim_matches(|c: char| {
                matches!(c, ',' | '.' | ';' | ':' | '(' | ')' | '[' | ']' | '{' | '}')
            });
            if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
                "<redacted-url>"
            } else if is_device_code(trimmed) {
                "<redacted-code>"
            } else {
                token
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(600)
        .collect()
}

fn parse_device_login_start(result: &Value) -> Result<(String, String, String), String> {
    let login_id = result
        .get("loginId")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| "Codex app-server did not return a login id".to_string())?;
    let url = result
        .get("verificationUrl")
        .and_then(Value::as_str)
        .filter(|value| value.starts_with("https://auth.openai.com/"))
        .ok_or_else(|| "Codex app-server did not return a verification URL".to_string())?;
    let code = result
        .get("userCode")
        .and_then(Value::as_str)
        .filter(|value| is_device_code(value))
        .ok_or_else(|| "Codex app-server did not return a valid device code".to_string())?;
    Ok((login_id.to_string(), url.to_string(), code.to_string()))
}

/// Run `codex login` (ChatGPT browser OAuth by default; `--api-key <key>` when
/// provided). codex opens the browser itself and writes auth.json on success.
fn run_codex_login(
    app: &HostContext,
    api_key: Option<&str>,
    cancel: &AtomicBool,
) -> Result<(), String> {
    let mut args: Vec<&str> = vec!["login"];
    if let Some(key) = api_key {
        args.push("--api-key");
        args.push(key);
    }
    let mut child = build_codex_command_with_args(app, &args, false)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|err| format!("failed to start codex login: {err}"))?;
    let started = Instant::now();
    loop {
        // User-requested cancel (e.g. closed the browser tab) — kill the pending
        // OAuth child so no auth.json is written and the UI can reset.
        if cancel.load(Ordering::SeqCst) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("codex login cancelled".to_string());
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                if status.success() {
                    return Ok(());
                }
                return Err(format!("codex login exited with {status}"));
            }
            Ok(None) if started.elapsed() >= CODEX_LOGIN_TIMEOUT => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("codex login timed out".to_string());
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(50)),
            Err(err) => return Err(err.to_string()),
        }
    }
}

fn codex_path_dir_for_binary(binary: &Path) -> Option<PathBuf> {
    // Package layout keeps the exe in bin/ with codex-path/ as a sibling of
    // bin/ (i.e. under the grandparent). "path" is the legacy flat-layout
    // name; npm vendor trees also use codex-path/ next to the exe dir.
    let parent = binary.parent()?;
    let mut candidates = vec![parent.join("codex-path"), parent.join("path")];
    if let Some(grandparent) = parent.parent() {
        candidates.push(grandparent.join("codex-path"));
        candidates.push(grandparent.join("path"));
    }
    for candidate in candidates {
        if candidate.is_dir() {
            return Some(candidate);
        }
    }
    None
}

fn augmented_path_with_runtime_dirs(extra_dirs: &[PathBuf]) -> Option<std::ffi::OsString> {
    let existing = std::env::var_os("PATH").unwrap_or_default();
    let mut dirs: Vec<PathBuf> = Vec::new();

    for dir in extra_dirs {
        if dir.is_dir() && !dirs.iter().any(|d| d == dir) {
            dirs.push(dir.clone());
        }
    }

    if let Some(node) = find_node_on_path(&existing) {
        if let Some(parent) = node.parent() {
            let dir = parent.to_path_buf();
            if !dirs.iter().any(|d| d == &dir) {
                dirs.push(dir);
            }
        }
    }

    #[cfg(target_os = "macos")]
    let fallbacks: &[&str] = &["/opt/homebrew/bin", "/usr/local/bin"];
    #[cfg(target_os = "linux")]
    let fallbacks: &[&str] = &["/usr/local/bin", "/home/linuxbrew/.linuxbrew/bin"];
    #[cfg(windows)]
    let fallbacks: &[&str] = &[];

    for f in fallbacks {
        let p = PathBuf::from(f);
        if p.is_dir() && !dirs.iter().any(|d| d == &p) {
            dirs.push(p);
        }
    }

    if dirs.is_empty() {
        return None;
    }

    let mut combined: Vec<PathBuf> = dirs;
    for entry in std::env::split_paths(&existing) {
        if !combined.iter().any(|d| d == &entry) {
            combined.push(entry);
        }
    }
    std::env::join_paths(combined).ok()
}

fn find_node_on_path(path_env: &std::ffi::OsStr) -> Option<PathBuf> {
    let exe_names: &[&str] = if cfg!(windows) {
        &["node.exe", "node.cmd", "node"]
    } else {
        &["node"]
    };
    for dir in std::env::split_paths(path_env) {
        for name in exe_names {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    #[cfg(not(windows))]
    {
        for fallback in ["/opt/homebrew/bin/node", "/usr/local/bin/node"] {
            let p = PathBuf::from(fallback);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

fn text_from_value(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Array(items) => items
            .iter()
            .map(text_from_value)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n"),
        Value::Object(map) => {
            for key in ["text", "message", "delta", "content", "summary"] {
                if let Some(v) = map.get(key) {
                    let text = text_from_value(v);
                    if !text.is_empty() {
                        return text;
                    }
                }
            }
            String::new()
        }
        _ => String::new(),
    }
}

/// Separator to append when the app-server announces a new reasoning summary
/// part (`item/reasoning/summaryPartAdded`). The deltas that follow belong to a
/// new paragraph; without this the parts run together while streaming, while
/// the completed item (whose `summary` array joins with a blank line) does not.
fn reasoning_part_separator(streamed_so_far: &str) -> Option<&'static str> {
    if streamed_so_far.trim().is_empty() || streamed_so_far.ends_with("\n\n") {
        None
    } else {
        Some("\n\n")
    }
}

/// Notifications the app-server sends that BAT has nothing to do with. They
/// used to be logged as "unhandled" on every arrival — thousands of lines per
/// day for turn/diff/updated alone — which buried the log entries that matter.
fn is_quiet_codex_notification(method: &str) -> bool {
    matches!(
        method,
        "turn/diff/updated"
            | "turn/plan/updated"
            | "thread/status/changed"
            | "thread/settings/updated"
            | "thread/goal/cleared"
            | "mcpServer/startupStatus/updated"
            | "item/commandExecution/terminalInteraction"
            | "serverRequest/resolved"
    )
}

fn codex_context_transfer_item(context_markdown: &str) -> Result<Value, String> {
    let context = context_markdown.trim();
    if context.is_empty() {
        return Err("Codex context transfer is empty".to_string());
    }
    if !context.starts_with(BAT_CONTEXT_TRANSFER_MARKER) {
        return Err("Codex context transfer is missing the BAT marker".to_string());
    }
    if context.len() > MAX_CONTEXT_TRANSFER_BYTES {
        return Err(format!(
            "Codex context transfer exceeds the {} byte limit",
            MAX_CONTEXT_TRANSFER_BYTES
        ));
    }
    Ok(json!({
        "type": "message",
        "role": "assistant",
        "content": [{
            "type": "output_text",
            "text": context,
        }],
    }))
}

fn sanitize_terminal_output(value: &str) -> String {
    let mut stripped = String::with_capacity(value.len());
    let mut chars = value.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\u{1b}' {
            match chars.peek().copied() {
                Some('[') => {
                    let _ = chars.next();
                    for c in chars.by_ref() {
                        if ('@'..='~').contains(&c) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    let _ = chars.next();
                    let mut saw_esc = false;
                    for c in chars.by_ref() {
                        if c == '\u{7}' {
                            break;
                        }
                        if saw_esc && c == '\\' {
                            break;
                        }
                        saw_esc = c == '\u{1b}';
                    }
                }
                Some(_) => {
                    let _ = chars.next();
                }
                None => {}
            }
            continue;
        }
        if ch == '\u{8}' {
            let _ = stripped.pop();
            continue;
        }
        stripped.push(ch);
    }
    stripped.replace("\r\n", "\n").replace('\r', "\n")
}

fn event_payload(session_id: &str, key: &str, value: Value) -> Value {
    let mut payload = json!({ "sessionId": session_id });
    payload[key] = value;
    payload
}

fn emit(app: &HostContext, name: &str, session_id: &str, key: &str, value: Value) {
    publish_runtime_event(
        app,
        name,
        event_payload(session_id, key, value),
        "codex-app-server",
    );
}

fn short_session_id(session_id: &str) -> String {
    session_id.chars().take(8).collect()
}

fn codex_debug_enabled() -> bool {
    matches!(
        std::env::var("BAT_DEBUG").as_deref(),
        Ok("1") | Ok("true") | Ok("TRUE")
    )
}

fn log_codex_global(app: &HostContext, message: impl AsRef<str>) {
    if !codex_debug_enabled() {
        return;
    }
    app_cmd::log_tauri(app, &format!("[codex-app-server] {}", message.as_ref()));
}

fn log_codex(app: &HostContext, session_id: &str, message: impl AsRef<str>) {
    if !codex_debug_enabled() {
        return;
    }
    app_cmd::log_tauri(
        app,
        &format!(
            "[codex-app-server:{}] {}",
            short_session_id(session_id),
            message.as_ref()
        ),
    );
}

fn make_user_message(session_id: &str, prompt: &str, image_count: usize, audio_paths: &[String]) -> Value {
    let mut suffix = if image_count > 0 {
        format!(
            "\n[{image_count} image{} attached]",
            if image_count > 1 { "s" } else { "" }
        )
    } else {
        String::new()
    };
    if !audio_paths.is_empty() {
        let names = audio_paths.iter()
            .filter_map(|path| Path::new(path).file_name()?.to_str())
            .collect::<Vec<_>>()
            .join(", ");
        suffix.push_str(&format!("\n[Audio: {names}]"));
    }
    json!({
        "id": format!("user-{}", now_millis()),
        "sessionId": session_id,
        "role": "user",
        "content": format!("{prompt}{suffix}"),
        "timestamp": now_millis(),
    })
}

fn make_system_message(session_id: &str, content: String) -> Value {
    json!({
        "id": format!("sys-{}", now_millis()),
        "sessionId": session_id,
        "role": "system",
        "content": content,
        "timestamp": now_millis(),
    })
}

fn now_millis() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn days_from_civil(year: i32, month: u32, day: u32) -> i64 {
    let year = year - if month <= 2 { 1 } else { 0 };
    let era = (if year >= 0 { year } else { year - 399 }) / 400;
    let yoe = year - era * 400;
    let month = month as i32;
    let day = day as i32;
    let doy = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    (era * 146_097 + doe - 719_468) as i64
}

fn parse_fixed_digits(text: &str, start: usize, len: usize) -> Option<u32> {
    text.get(start..start + len)?.parse::<u32>().ok()
}

pub(crate) fn parse_rfc3339_timestamp_millis(text: &str) -> Option<u128> {
    if text.len() < 20 {
        return None;
    }
    if text.get(4..5) != Some("-")
        || text.get(7..8) != Some("-")
        || !matches!(text.get(10..11), Some("T" | "t" | " "))
        || text.get(13..14) != Some(":")
        || text.get(16..17) != Some(":")
    {
        return None;
    }
    let year = parse_fixed_digits(text, 0, 4)? as i32;
    let month = parse_fixed_digits(text, 5, 2)?;
    let day = parse_fixed_digits(text, 8, 2)?;
    let hour = parse_fixed_digits(text, 11, 2)?;
    let minute = parse_fixed_digits(text, 14, 2)?;
    let second = parse_fixed_digits(text, 17, 2)?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }

    let mut idx = 19;
    let bytes = text.as_bytes();
    let mut millis = 0u32;
    if bytes.get(idx) == Some(&b'.') {
        idx += 1;
        let start = idx;
        while let Some(byte) = bytes.get(idx) {
            if !byte.is_ascii_digit() {
                break;
            }
            idx += 1;
        }
        if idx == start {
            return None;
        }
        let fraction = &text[start..idx];
        let ms_digits = format!("{:0<3}", &fraction[..fraction.len().min(3)]);
        millis = ms_digits.parse::<u32>().ok()?;
    }

    let offset_seconds = match bytes.get(idx).copied() {
        Some(b'Z' | b'z') => {
            if idx + 1 != text.len() {
                return None;
            }
            0i64
        }
        Some(sign @ (b'+' | b'-')) => {
            if text.len() != idx + 6 || text.get(idx + 3..idx + 4) != Some(":") {
                return None;
            }
            let offset_hour = parse_fixed_digits(text, idx + 1, 2)?;
            let offset_minute = parse_fixed_digits(text, idx + 4, 2)?;
            if offset_hour > 23 || offset_minute > 59 {
                return None;
            }
            let seconds = (offset_hour as i64) * 3600 + (offset_minute as i64) * 60;
            if sign == b'+' {
                seconds
            } else {
                -seconds
            }
        }
        _ => return None,
    };

    let days = days_from_civil(year, month, day);
    let local_seconds =
        days * 86_400 + (hour as i64) * 3600 + (minute as i64) * 60 + (second as i64);
    let utc_seconds = local_seconds - offset_seconds;
    if utc_seconds < 0 {
        return None;
    }
    Some((utc_seconds as u128) * 1000 + millis as u128)
}

fn image_extension_for_mime(mime: &str) -> Option<&'static str> {
    match mime.to_ascii_lowercase().as_str() {
        "image/png" => Some("png"),
        "image/jpeg" | "image/jpg" => Some("jpg"),
        "image/webp" => Some("webp"),
        "image/gif" => Some("gif"),
        _ => None,
    }
}

fn data_url_to_temp_image(data_url: &str) -> Result<PathBuf, String> {
    let Some(rest) = data_url.strip_prefix("data:") else {
        return Err("invalid image data URL".to_string());
    };
    let Some((metadata, payload)) = rest.split_once(',') else {
        return Err("invalid image data URL".to_string());
    };
    let mut metadata_parts = metadata.split(';');
    let mime = metadata_parts.next().unwrap_or("");
    let is_base64 = metadata_parts.any(|part| part.eq_ignore_ascii_case("base64"));
    if !is_base64 {
        return Err("image data URL must be base64 encoded".to_string());
    }
    let ext = image_extension_for_mime(mime)
        .ok_or_else(|| format!("unsupported image MIME type: {mime}"))?;
    let cleaned_payload: String = payload
        .chars()
        .filter(|ch| *ch != '\r' && *ch != '\n')
        .collect();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(cleaned_payload.as_bytes())
        .map_err(|err| format!("invalid image data URL: {err}"))?;
    let dir = std::env::temp_dir().join("bat-codex-images");
    fs::create_dir_all(&dir).map_err(|err| format!("create temp image dir failed: {err}"))?;
    let n = CODEX_TEMP_IMAGE_COUNTER.fetch_add(1, Ordering::SeqCst) + 1;
    let path = dir.join(format!(
        "img-{}-{}-{n}.{ext}",
        std::process::id(),
        now_millis()
    ));
    fs::write(&path, bytes).map_err(|err| format!("write temp image failed: {err}"))?;
    Ok(path)
}

fn is_absolute_local_path(value: &str) -> bool {
    Path::new(value).is_absolute()
        || value.starts_with("\\\\")
        || value.as_bytes().get(1).is_some_and(|b| *b == b':')
}

fn codex_image_input_item(
    image: &str,
    temp_image_paths: &mut Vec<PathBuf>,
) -> Result<Value, String> {
    let trimmed = image.trim();
    if trimmed.is_empty() {
        return Err("empty image attachment".to_string());
    }
    if trimmed.starts_with("data:") {
        let path = data_url_to_temp_image(trimmed)?;
        let item = json!({ "type": "localImage", "path": path.to_string_lossy().to_string() });
        temp_image_paths.push(path);
        return Ok(item);
    }
    if is_absolute_local_path(trimmed) {
        return Ok(json!({ "type": "localImage", "path": trimmed }));
    }
    Ok(json!({ "type": "image", "url": trimmed }))
}

fn cleanup_temp_images(paths: Vec<PathBuf>) {
    for path in paths {
        let _ = fs::remove_file(path);
    }
}

fn cleanup_session_temp_images(session: &mut CodexSession) {
    cleanup_temp_images(std::mem::take(&mut session.temporary_image_paths));
}

fn turn_prompt<'a>(text: &'a str, images: &[String], audio_paths: &[String]) -> &'a str {
    match text.trim() {
        "" if !audio_paths.is_empty() => "Please analyze the attached media.",
        "" if !images.is_empty() => "Please analyze the attached image.",
        prompt => prompt,
    }
}

fn validate_audio_model(model: &str, paths: &[String]) -> Result<(), String> {
    if !paths.is_empty() && codex_base_model(model) != "gpt-6.3-astra" {
        return Err("Select GPT-6.3 Astra to send native audio.".into());
    }
    Ok(())
}

fn validate_audio_paths(paths: &[String]) -> Result<(), String> {
    // Match codex-rs/user-input's local media reader. Reject bad inputs here
    // instead of letting Codex silently substitute a text placeholder.
    for path in paths {
        let file = Path::new(path);
        let ext = file.extension().and_then(|s| s.to_str()).unwrap_or_default();
        if !matches!(ext.to_ascii_lowercase().as_str(), "wav" | "mp3" | "m4a" | "webm" | "ogg") {
            return Err(format!("Unsupported audio format: {path}"));
        }
        if !file.is_absolute() || !file.is_file() {
            return Err(format!("Audio file not found on the host: {path}"));
        }
        let size = fs::File::open(file).and_then(|f| f.metadata())
            .map_err(|err| format!("Cannot read audio file {path}: {err}"))?.len();
        if size == 0 || size > 50 * 1024 * 1024 {
            return Err(format!("Audio must be non-empty and at most 50 MiB per file: {path}"));
        }
    }
    Ok(())
}

fn build_turn_input(prompt: &str, images: Vec<String>, audio_paths: &[String]) -> Result<(Value, Vec<PathBuf>), String> {
    let mut temp_image_paths = Vec::new();
    let mut items = Vec::with_capacity(images.len() + audio_paths.len() + 1);
    for image in images {
        match codex_image_input_item(&image, &mut temp_image_paths) {
            Ok(item) => items.push(item),
            Err(err) => {
                cleanup_temp_images(temp_image_paths);
                return Err(err);
            }
        }
    }
    // These are user files on the host, never part of temp image cleanup.
    for path in audio_paths {
        items.push(json!({ "type": "localAudio", "path": path }));
    }
    items.push(json!({ "type": "text", "text": prompt, "text_elements": [] }));
    Ok((Value::Array(items), temp_image_paths))
}

fn blue_models_from_catalog(page: &Value) -> Vec<String> {
    page["data"].as_array().into_iter().flatten().filter_map(|entry| {
        let programs = &entry["availableAccessPrograms"];
        if entry["hidden"] == true
            || programs["daybreakAvailability"].as_str().is_some_and(|s| s != "available")
            || !programs["cyber"].as_array()?.iter().any(|p| p == "daybreakBlue")
        {
            return None;
        }
        entry["model"].as_str().map(str::to_owned)
    }).collect()
}

fn use_blue_for_turn(enabled: bool, model: &str, lookup: impl FnOnce() -> Result<Vec<String>, String>) -> bool {
    let base = codex_base_model(model);
    enabled && provider_for_model(base).is_none()
        && lookup().is_ok_and(|models| models.iter().any(|id| id == base))
}

// A resumed thread may remember a previous choice. Explicitly select standard
// on general-purpose models when Blue is off, leaving other providers alone.
fn apply_blue_mode(params: &mut Value, blue: bool) {
    let model = params["model"].as_str().unwrap_or_default();
    if blue {
        params["cyberAccessProgram"] = json!("daybreakBlue");
    } else if (model.starts_with("gpt-6") || model.starts_with("gpt-5.6")) && !model.contains("-cyber") {
        params["cyberAccessProgram"] = json!("standard");
    }
}

fn build_turn_start_params(
    thread_id: &str,
    input: Value,
    model: &str,
    effort: &str,
    approval_policy: &str,
    sandbox_mode: &str,
    fast_mode: bool,
) -> Value {
    // approvalPolicy / sandboxPolicy are per-turn overrides ("for this turn
    // and subsequent turns"). Always sending the session's current values
    // makes mid-session dropdown changes take effect on the next turn even
    // when the running thread ignores a thread/resume reconfigure.
    json!({
        "threadId": thread_id,
        "input": input,
        "model": codex_base_model(model),
        "effort": effort,
        "summary": DEFAULT_CODEX_REASONING_SUMMARY,
        "serviceTier": if fast_mode { "fast" } else { "default" },
        "approvalPolicy": approval_policy,
        "sandboxPolicy": app_server_sandbox_policy(sandbox_mode),
    })
}

// turn/start takes a tagged SandboxPolicy object, unlike thread/start's
// plain SandboxMode string.
fn app_server_sandbox_policy(value: &str) -> Value {
    match value {
        "read-only" => json!({ "type": "readOnly" }),
        "danger-full-access" => json!({ "type": "dangerFullAccess" }),
        _ => json!({ "type": "workspaceWrite" }),
    }
}

// Codex models served by a non-default provider (currently Sakana, for the
// experimental Fugu agent) must pass their provider per-thread. Returns None
// for the built-in OpenAI models so their thread params stay byte-identical —
// the codex path is unchanged unless one of these specific models is selected.
fn provider_for_model(model: &str) -> Option<&'static str> {
    match model {
        "fugu" | "fugu-ultra" => Some("sakana"),
        _ => None,
    }
}

fn supports_codex_fast_mode(model: &str) -> bool {
    matches!(codex_base_model(model), "gpt-6.3-astra" | "gpt-6.2-astra" | "gpt-6.2-sol" | "gpt-6.1-terra"
        | "gpt-6.1-sol" | "gpt-6-astra" | "gpt-6-sol" | "gpt-6-luna"
        | "gpt-5.6-sol" | "gpt-5.6-terra" | "gpt-5.6-luna" | "gpt-5.5")
}

fn build_thread_start_params(
    model: &str,
    cwd: &str,
    approval_policy: &str,
    sandbox_mode: &str,
) -> Value {
    let base_model = codex_base_model(model);
    let mut params = json!({
        "model": base_model,
        "cwd": cwd,
        "approvalPolicy": approval_policy,
        "sandbox": app_server_sandbox(sandbox_mode),
        "serviceName": "better_agent_terminal",
        "serviceTier": "default",
    });
    if let Some(provider) = provider_for_model(base_model) {
        params["modelProvider"] = Value::String(provider.to_string());
    }
    apply_codex_context_window_override(&mut params, model);
    params
}

fn build_thread_resume_params(
    thread_id: &str,
    model: &str,
    cwd: &str,
    approval_policy: &str,
    sandbox_mode: &str,
) -> Value {
    let base_model = codex_base_model(model);
    let mut params = json!({
        "threadId": thread_id,
        "model": base_model,
        "cwd": cwd,
        "approvalPolicy": approval_policy,
        "sandbox": app_server_sandbox(sandbox_mode),
        "serviceName": "better_agent_terminal",
        "serviceTier": "default",
    });
    if let Some(provider) = provider_for_model(base_model) {
        params["modelProvider"] = Value::String(provider.to_string());
    }
    apply_codex_context_window_override(&mut params, model);
    params
}

fn is_thread_not_found_error(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("thread not found") || (lower.contains("thread") && lower.contains("not found"))
}

fn is_missing_rollout_error(message: &str) -> bool {
    message.to_ascii_lowercase().contains("no rollout found")
}

fn should_replace_unpersisted_thread(thread_has_started_turn: bool, resume_error: &str) -> bool {
    !thread_has_started_turn && is_missing_rollout_error(resume_error)
}

fn found_active_turn_from_interrupt_error(message: &str) -> Option<String> {
    let found = message.split(" but found ").nth(1)?.trim();
    let turn_id = found
        .split(|ch: char| ch.is_whitespace() || ch == ',' || ch == ';')
        .next()
        .unwrap_or_default()
        .trim();
    if turn_id.is_empty() || turn_id.eq_ignore_ascii_case("none") {
        None
    } else {
        Some(turn_id.to_string())
    }
}

fn is_no_active_turn_interrupt_error(message: &str) -> bool {
    let normalized = message.to_ascii_lowercase();
    normalized.contains("no active turn to interrupt")
        || normalized.contains("expected active turn id") && normalized.contains("found none")
}

fn reasoning_text_from_item(item: &Value) -> String {
    if item_type(item) != Some("reasoning") {
        return String::new();
    }
    let summary = item.get("summary").map(text_from_value).unwrap_or_default();
    if !summary.trim().is_empty() {
        return summary;
    }
    item.get("content").map(text_from_value).unwrap_or_default()
}

fn completed_reasoning_message(
    session_id: &str,
    streaming_thinking: &mut String,
    item: &Value,
) -> Option<Value> {
    let streamed = std::mem::take(streaming_thinking);
    let completed = reasoning_text_from_item(item);
    let thinking = if completed.trim().is_empty() {
        streamed
    } else {
        completed
    };
    if thinking.trim().is_empty() {
        return None;
    }

    let id = item
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("reasoning-{}", now_millis()));
    Some(json!({
        "id": id,
        "sessionId": session_id,
        "role": "assistant",
        "content": "",
        "thinking": thinking,
        "timestamp": now_millis(),
    }))
}

fn turn_error_message_from_value(value: &Value) -> Option<String> {
    value
        .get("message")
        .and_then(Value::as_str)
        .filter(|message| !message.trim().is_empty())
        .map(str::to_string)
        .or_else(|| {
            value
                .get("additionalDetails")
                .and_then(Value::as_str)
                .filter(|message| !message.trim().is_empty())
                .map(str::to_string)
        })
}

fn codex_sessions_root(app: &HostContext) -> Option<PathBuf> {
    active_codex_home(app).map(|home| home.join("sessions"))
}

pub(crate) fn walk_codex_session_logs(root: &Path, files: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if kind.is_dir() || (kind.is_symlink() && path.is_dir()) {
            walk_codex_session_logs(&path, files);
        } else if path.extension().is_some_and(|ext| ext == "jsonl")
            && (kind.is_file() || (kind.is_symlink() && path.is_file()))
        {
            files.push(path);
        }
    }
}

fn read_session_meta_id(reader: impl BufRead) -> Option<String> {
    // Usually the first line. Some older rollouts have a preamble.
    for line in reader.lines().map_while(Result::ok) {
        let Ok(entry) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if entry["type"] == "session_meta" {
            if let Some(id) = entry["payload"]["id"].as_str().filter(|id| !id.is_empty()) {
                return Some(id.to_owned());
            }
        }
    }
    None
}

fn find_codex_session_log(root: &Path, thread_id: &str) -> Option<PathBuf> {
    if thread_id.is_empty() {
        return None;
    }
    let mut files = Vec::new();
    walk_codex_session_logs(root, &mut files);
    select_codex_session_log(files, thread_id, |path| {
        read_session_meta_id(BufReader::new(fs::File::open(path).ok()?))
    })
}

fn select_codex_session_log(
    files: Vec<PathBuf>,
    thread_id: &str,
    mut read_id: impl FnMut(&Path) -> Option<String>,
) -> Option<PathBuf> {
    // Standard rollout filenames contain the thread ID. Verify those first
    // so a normal resume never opens unrelated transcripts.
    let (named, others): (Vec<_>, Vec<_>) = files.into_iter().partition(|path| {
        path.file_stem()
            .is_some_and(|stem| stem.to_string_lossy().contains(thread_id))
    });
    let mut fallback = None;
    for path in named {
        match read_id(&path) {
            Some(id) if id == thread_id => return Some(path),
            None if fallback.is_none() => fallback = Some(path),
            _ => {}
        }
    }
    // Renamed logs with a verified ID outrank a legacy filename-only match.
    others
        .into_iter()
        .find(|path| read_id(path).as_deref() == Some(thread_id))
        .or(fallback)
}

fn timestamp_or_now(value: Option<&Value>) -> u128 {
    if let Some(value) = value {
        if let Some(ms) = value.as_u64() {
            return ms as u128;
        }
        if let Some(text) = value.as_str().and_then(parse_rfc3339_timestamp_millis) {
            return text;
        }
    }
    now_millis()
}

fn history_response_message_text(payload: &Value) -> String {
    let content = payload.get("content").unwrap_or(&Value::Null);
    if payload.get("role").and_then(Value::as_str) != Some("user") {
        return text_from_value(content);
    }
    let Some(blocks) = content.as_array() else {
        return text_from_value(content);
    };
    let kinds = payload
        .pointer("/internal_chat_message_metadata_passthrough/content_item_kinds")
        .and_then(Value::as_array);
    blocks
        .iter()
        .enumerate()
        .filter_map(|(index, block)| {
            let text = text_from_value(block);
            let trimmed = text.trim();
            // Media attachments are bracketed by text labels in rollouts.
            // Legacy user_message events contain only the actual prompt.
            let media_type = |i: usize| blocks.get(i)?.get("type")?.as_str();
            let next = media_type(index + 1);
            let prev = index.checked_sub(1).and_then(media_type);
            if (next == Some("input_image") && trimmed.starts_with("<image "))
                || (prev == Some("input_image") && trimmed == "</image>")
                || (next == Some("input_audio") && trimmed.starts_with("<audio "))
                || (prev == Some("input_audio") && trimmed == "</audio>")
            {
                return None;
            }
            let kind = kinds
                .and_then(|kinds| kinds.get(index))
                .and_then(Value::as_str);
            match kind {
                Some(kind) if kind.starts_with("user.") => {}
                Some(kind) if kind != "unknown" => return None,
                _ => {
                    // Older rollouts lack content_item_kinds. Their injected
                    // workspace context also uses role=user, but isn't a chat
                    // message. Explicit user.text blocks remain verbatim.
                    let trimmed = text.trim_start();
                    if [
                        "<environment_context>",
                        "<recommended_plugins>",
                        "# AGENTS.md instructions for ",
                    ]
                    .iter()
                    .any(|prefix| trimmed.starts_with(prefix))
                    {
                        return None;
                    }
                }
            }
            (!text.trim().is_empty()).then_some(text)
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn push_history_message(
    items: &mut Vec<Value>,
    unmatched: &mut Vec<(usize, bool)>,
    message: Value,
    from_response_item: bool,
) {
    // Older Codex versions record each message as both an event_msg and a
    // response_item, in either order. Pair the two representations one for
    // one within a turn; never deduplicate repeated messages of one format.
    if let Some(index) = unmatched.iter().position(|(index, from_response)| {
        *from_response != from_response_item
            && items[*index]["role"] == message["role"]
            && items[*index]["content"] == message["content"]
    }) {
        unmatched.remove(index);
        return;
    }
    unmatched.push((items.len(), from_response_item));
    items.push(message);
}

#[cfg(test)]
fn codex_history_items_from_content(session_id: &str, content: &str) -> Vec<Value> {
    codex_history_items_from_reader(session_id, content.as_bytes()).unwrap()
}

fn codex_history_items_from_reader(
    session_id: &str,
    mut reader: impl BufRead,
) -> std::io::Result<Vec<Value>> {
    let mut items = Vec::new();
    let mut unmatched_messages = Vec::new();
    let mut turn_id = String::new();
    // Code mode runs the model's tool calls from `exec` scripts. Codex 0.153+
    // also records every call a script makes as its own item_completed entry,
    // holding the command and output the live panel showed as a Bash, Edit or
    // web search row. Once those rows are in, the script row adds nothing and
    // is dropped. Older rollouts record only the script, so it stays.
    let mut open_code_scripts: Vec<String> = Vec::new();
    let mut expanded_code_scripts: HashSet<String> = HashSet::new();
    // A command still running when its script returns reports the session it
    // keeps running in, and completes later, often while another script polls
    // it. Remember which script started each session.
    let mut running_code_sessions: HashMap<String, String> = HashMap::new();
    let mut line = Vec::new();
    loop {
        line.clear();
        if reader.read_until(b'\n', &mut line)? == 0 {
            break;
        }
        let Ok(entry) = serde_json::from_slice::<Value>(&line) else {
            continue;
        };
        let Some(payload) = entry.get("payload") else {
            continue;
        };
        let timestamp = timestamp_or_now(entry.get("timestamp"));
        let entry_type = entry.get("type").and_then(Value::as_str);
        let payload_type = payload.get("type").and_then(Value::as_str);
        if entry_type == Some("turn_context")
            || (entry_type == Some("event_msg") && payload_type == Some("task_started"))
        {
            let next_turn = payload.get("turn_id").and_then(Value::as_str).unwrap_or("");
            if next_turn != turn_id || payload_type == Some("task_started") {
                unmatched_messages.clear();
                open_code_scripts.clear();
                turn_id = next_turn.to_string();
            }
        }

        match entry_type {
            Some("event_msg") => match payload.get("type").and_then(Value::as_str) {
                Some("task_complete" | "turn_aborted") => {
                    unmatched_messages.clear();
                    open_code_scripts.clear();
                }
                Some("item_completed") => {
                    let Some(item) = payload.get("item") else {
                        continue;
                    };
                    let Some(mut tool_call) =
                        history_tool_call_from_completed_item(session_id, item, timestamp)
                    else {
                        continue;
                    };
                    // Outside code mode the item shares its call's id, and fills
                    // in the row that call already holds.
                    let id = tool_call["id"].as_str().unwrap_or_default();
                    if let Some(index) = history_item_index(&items, id) {
                        merge_history_tool_call(&mut items[index], tool_call);
                        continue;
                    }
                    expanded_code_scripts.extend(open_code_scripts.iter().cloned());
                    // A command that outlived its script goes where it started,
                    // which is where the live panel showed it.
                    let started_by = history_process_id(item)
                        .and_then(|process| running_code_sessions.remove(&process))
                        .and_then(|script| {
                            history_item_index(&items, &script).map(|index| (script, index))
                        });
                    if let Some((script, index)) = started_by {
                        tool_call["timestamp"] = items[index]["timestamp"].clone();
                        items.insert(index + 1, tool_call);
                        expanded_code_scripts.insert(script);
                    } else {
                        items.push(tool_call);
                    }
                }
                Some("user_message" | "agent_message") => {
                    let role = if payload_type == Some("user_message") {
                        "user"
                    } else {
                        "assistant"
                    };
                    if let Some(message) = payload
                        .get("message")
                        .and_then(Value::as_str)
                        .filter(|message| !message.trim().is_empty())
                    {
                        let message = json!({
                            "id": format!("hist-{role}-{}", items.len()),
                            "sessionId": session_id,
                            "role": role,
                            "content": message,
                            "timestamp": timestamp,
                        });
                        push_history_message(&mut items, &mut unmatched_messages, message, false);
                    }
                }
                Some("exec_command_end") => {
                    let call_id = payload
                        .get("call_id")
                        .and_then(Value::as_str)
                        .unwrap_or("hist-exec");
                    let command = history_command_from_event(payload);
                    upsert_history_tool_call(
                        &mut items,
                        json!({
                            "id": call_id,
                            "sessionId": session_id,
                            "toolName": "Bash",
                            "input": { "command": command },
                            "status": history_status_from_event(payload),
                            "result": history_event_result(payload),
                            "timestamp": timestamp,
                        }),
                    );
                }
                Some("patch_apply_end") => {
                    let call_id = payload
                        .get("call_id")
                        .and_then(Value::as_str)
                        .unwrap_or("hist-patch");
                    let mut input =
                        file_change_input(payload.get("changes").unwrap_or(&Value::Null));
                    if input["changes"].as_array().is_some_and(Vec::is_empty) {
                        input = history_tool_input_for_call(&items, call_id)
                            .unwrap_or_else(|| json!({}));
                    }
                    upsert_history_tool_call(
                        &mut items,
                        json!({
                            "id": call_id,
                            "sessionId": session_id,
                            "toolName": "apply_patch",
                            "input": input,
                            "status": history_status_from_event(payload),
                            "result": history_event_result(payload),
                            "timestamp": timestamp,
                        }),
                    );
                }
                Some("web_search_end") => {
                    let call_id = payload
                        .get("call_id")
                        .and_then(Value::as_str)
                        .unwrap_or("hist-web-search");
                    let input = web_search_input(payload);
                    upsert_history_tool_call(
                        &mut items,
                        json!({
                            "id": call_id,
                            "sessionId": session_id,
                            "toolName": "WebSearch",
                            "input": input,
                            "status": "completed",
                            "result": history_event_result(payload),
                            "timestamp": timestamp,
                        }),
                    );
                }
                Some("image_generation_end") => {
                    // This event carries the saved path; the matching
                    // function_call_output holds only the raw image block,
                    // which has no text for history to show.
                    let call_id = payload
                        .get("call_id")
                        .and_then(Value::as_str)
                        .unwrap_or("hist-image-gen");
                    let input = history_tool_input_for_call(&items, call_id)
                        .filter(|input| {
                            input.as_object().is_some_and(|input| !input.is_empty())
                        })
                        .unwrap_or_else(|| {
                            json!({ "prompt": first_str(payload, &["revised_prompt"]).unwrap_or("") })
                        });
                    upsert_history_tool_call(
                        &mut items,
                        json!({
                            "id": call_id,
                            "sessionId": session_id,
                            "toolName": "image_gen",
                            "input": input,
                            "status": history_status_from_event(payload),
                            "result": image_generation_result(payload),
                            "timestamp": timestamp,
                        }),
                    );
                }
                _ => {}
            },
            Some("response_item") => match payload.get("type").and_then(Value::as_str) {
                Some("message") => {
                    let Some(role @ ("user" | "assistant")) =
                        payload.get("role").and_then(Value::as_str)
                    else {
                        continue;
                    };
                    let text = history_response_message_text(payload);
                    if !text.trim().is_empty() {
                        let is_context_transfer = text.starts_with(BAT_CONTEXT_TRANSFER_MARKER);
                        let id_prefix = if is_context_transfer {
                            "context-transfer"
                        } else {
                            role
                        };
                        let id = payload
                            .get("id")
                            .and_then(Value::as_str)
                            .filter(|id| !id.is_empty())
                            .map(str::to_string)
                            .unwrap_or_else(|| format!("hist-{id_prefix}-{}", items.len()));
                        let message = json!({
                            "id": id,
                            "sessionId": session_id,
                            "role": if is_context_transfer { "assistant" } else { role },
                            "content": text,
                            "timestamp": timestamp,
                        });
                        push_history_message(&mut items, &mut unmatched_messages, message, true);
                    }
                }
                Some("reasoning") => {
                    let thinking = reasoning_text_from_item(payload);
                    if !thinking.trim().is_empty() {
                        let id = payload
                            .get("id")
                            .and_then(Value::as_str)
                            .filter(|id| !id.is_empty())
                            .map(str::to_string)
                            .unwrap_or_else(|| format!("hist-reasoning-{}", items.len()));
                        items.push(json!({
                            "id": id,
                            "sessionId": session_id,
                            "role": "assistant",
                            "content": "",
                            "thinking": thinking,
                            "timestamp": timestamp,
                        }));
                    }
                }
                Some("function_call" | "custom_tool_call") => {
                    if let Some(call_id) = payload.get("call_id").and_then(Value::as_str) {
                        let name = payload
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or("Tool");
                        if name == "exec" && payload_type == Some("custom_tool_call") {
                            open_code_scripts.push(call_id.to_string());
                        }
                        if name == "apply_patch"
                            && items.iter().any(|item| {
                                item["id"] == call_id
                                    && item["toolName"] == "apply_patch"
                                    && item["status"] != "running"
                            })
                        {
                            continue;
                        }
                        upsert_history_tool_call(
                            &mut items,
                            json!({
                                "id": call_id,
                                "sessionId": session_id,
                                "toolName": history_tool_name(name),
                                "input": history_tool_input(name, payload),
                                "status": "running",
                                "timestamp": timestamp,
                            }),
                        );
                    }
                }
                Some("function_call_output" | "custom_tool_call_output") => {
                    if let Some(call_id) = payload.get("call_id").and_then(Value::as_str) {
                        let text = text_from_value(payload.get("output").unwrap_or(&Value::Null));
                        if let Some(open) = open_code_scripts.iter().position(|id| id == call_id) {
                            open_code_scripts.remove(open);
                            for session in history_running_session_ids(&text) {
                                running_code_sessions
                                    .entry(session)
                                    .or_insert_with(|| call_id.to_string());
                            }
                        }
                        // The output only says the call returned. An item that
                        // completed before it may already have seen it fail.
                        let failed = history_item_index(&items, call_id)
                            .is_some_and(|index| items[index]["status"] == "error");
                        let mut updates = if failed {
                            json!({})
                        } else {
                            json!({ "status": "completed" })
                        };
                        // An image output is a bare image block with no text in
                        // it, and image_generation_end has already recorded the
                        // real result — writing the empty string back over it
                        // would blank the card out.
                        if !text.is_empty() {
                            updates["result"] = json!(text);
                        }
                        update_history_tool_call(&mut items, call_id, updates);
                    }
                }
                _ => {}
            },
            _ => {}
        }
    }
    items.retain(|item| {
        item["toolName"] != "exec"
            || !item
                .get("id")
                .and_then(Value::as_str)
                .is_some_and(|id| expanded_code_scripts.contains(id))
    });
    Ok(items)
}

fn upsert_history_tool_call(items: &mut Vec<Value>, tool_call: Value) {
    let Some(tool_id) = tool_call.get("id").and_then(Value::as_str) else {
        items.push(tool_call);
        return;
    };
    if let Some(existing) = items
        .iter_mut()
        .find(|item| item.get("id").and_then(Value::as_str) == Some(tool_id))
    {
        *existing = tool_call;
    } else {
        items.push(tool_call);
    }
}

fn update_history_tool_call(items: &mut Vec<Value>, tool_id: &str, updates: Value) {
    if let Some(existing) = items
        .iter_mut()
        .find(|item| item.get("id").and_then(Value::as_str) == Some(tool_id))
    {
        if let (Some(existing_object), Some(update_object)) =
            (existing.as_object_mut(), updates.as_object())
        {
            for (key, value) in update_object {
                existing_object.insert(key.clone(), value.clone());
            }
        }
    } else {
        let mut tool_call = json!({
            "id": tool_id,
            "toolName": "Tool",
            "input": {},
            "status": "completed",
        });
        if let (Some(existing_object), Some(update_object)) =
            (tool_call.as_object_mut(), updates.as_object())
        {
            for (key, value) in update_object {
                existing_object.insert(key.clone(), value.clone());
            }
        }
        items.push(tool_call);
    }
}

fn history_item_index(items: &[Value], id: &str) -> Option<usize> {
    items
        .iter()
        .position(|item| item.get("id").and_then(Value::as_str) == Some(id))
}

// Fill in a row history already holds, keeping its place and start time.
fn merge_history_tool_call(existing: &mut Value, update: Value) {
    let (Some(existing), Value::Object(update)) = (existing.as_object_mut(), update) else {
        return;
    };
    for (key, value) in update {
        if key != "timestamp" && !value.is_null() {
            existing.insert(key, value);
        }
    }
}

// Codex 0.153+ records each tool call as an item_completed entry, in the same
// shape whether the model made the call itself or a code-mode script made it.
// Map the kinds the live panel renders onto the rows it renders them as.
fn history_tool_call_from_completed_item(
    session_id: &str,
    item: &Value,
    timestamp: u128,
) -> Option<Value> {
    let id = first_str(item, &["id"])?;
    let (tool_name, input, result) = match item_type(item)? {
        "CommandExecution" => (
            "Bash".to_string(),
            json!({ "command": history_command_from_event(item) }),
            history_event_result(item),
        ),
        "FileChange" => (
            "Edit".to_string(),
            file_change_input(item.get("changes").unwrap_or(&Value::Null)),
            history_event_result(item),
        ),
        "McpToolCall" => (
            match (first_str(item, &["server"]), first_str(item, &["tool"])) {
                (Some(server), Some(tool)) => format!("{server}/{tool}"),
                (_, Some(tool)) => tool.to_string(),
                _ => "MCP".to_string(),
            },
            item.get("arguments").cloned().unwrap_or_else(|| json!({})),
            item.get("result")
                .or_else(|| item.get("error"))
                .cloned()
                .unwrap_or(Value::Null),
        ),
        "WebSearch" => ("WebSearch".to_string(), web_search_input(item), Value::Null),
        "ImageView" => (
            "image_view".to_string(),
            json!({
                "path": first_str(item, &["path"])
                    .map(native_path_from_file_uri)
                    .unwrap_or_default(),
            }),
            Value::Null,
        ),
        "Extension" => match first_str(item, &["kind"])? {
            "web.search" => ("WebSearch".to_string(), web_search_input(item), Value::Null),
            "clock.sleep" => (
                "sleep".to_string(),
                json!({ "durationMs": item.get("durationMs") }),
                Value::Null,
            ),
            _ => return None,
        },
        _ => return None,
    };
    Some(json!({
        "id": id,
        "sessionId": session_id,
        "toolName": tool_name,
        "input": input,
        "status": history_status_from_event(item),
        "result": result,
        "timestamp": timestamp,
    }))
}

// Every command gets a unified exec process id. One still running when its call
// returns reports the same number as the session_id to poll it with.
fn history_process_id(item: &Value) -> Option<String> {
    match item.get("process_id")? {
        Value::String(id) if !id.is_empty() => Some(id.clone()),
        Value::Number(id) => Some(id.to_string()),
        _ => None,
    }
}

// Code mode prints what each call returned as JSON, which for a command still
// running when the call yielded includes the session it keeps running in.
fn history_running_session_ids(text: &str) -> Vec<String> {
    const KEY: &str = "\"session_id\":";
    let mut ids = Vec::new();
    let mut rest = text;
    while let Some(index) = rest.find(KEY) {
        rest = rest[index + KEY.len()..].trim_start();
        let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
        if digits > 0 {
            ids.push(rest[..digits].to_string());
        }
    }
    ids
}

// Rollouts store some paths as file URIs (file:///D:/dir/a%20b.png) where the
// live protocol hands over the plain path. Show the plain path either way.
fn native_path_from_file_uri(value: &str) -> String {
    let Some(path) = value.strip_prefix("file://") else {
        return value.to_string();
    };
    let path = percent_decode(path);
    let bytes = path.as_bytes();
    if bytes.len() >= 3 && bytes[0] == b'/' && bytes[1].is_ascii_alphabetic() && bytes[2] == b':' {
        return path[1..].replace('/', "\\");
    }
    path
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        let escaped = bytes
            .get(index + 1..index + 3)
            .filter(|hex| bytes[index] == b'%' && hex.iter().all(u8::is_ascii_hexdigit))
            .and_then(|hex| u8::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok());
        if let Some(byte) = escaped {
            decoded.push(byte);
            index += 3;
        } else {
            decoded.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8_lossy(&decoded).into_owned()
}

fn history_tool_name(name: &str) -> String {
    match name {
        "exec_command" => "Bash".to_string(),
        "web_search" | "web_search_call" => "WebSearch".to_string(),
        // The rollout records this call as "imagegen"; the panel keys its image
        // card on "image_gen".
        "imagegen" | "image_gen" | "image_generation" => "image_gen".to_string(),
        other => other.to_string(),
    }
}

fn history_parse_arguments(payload: &Value) -> Value {
    if let Some(value) = payload.get("arguments").or_else(|| payload.get("input")) {
        if let Some(text) = value.as_str() {
            serde_json::from_str(text).unwrap_or_else(|_| json!({ "input": text }))
        } else {
            value.clone()
        }
    } else {
        json!({})
    }
}

fn history_tool_input(name: &str, payload: &Value) -> Value {
    let args = history_parse_arguments(payload);
    if name == "exec_command" {
        return json!({
            "command": args
                .get("cmd")
                .or_else(|| args.get("command"))
                .and_then(Value::as_str)
                .unwrap_or(""),
            "cwd": args.get("workdir").or_else(|| args.get("cwd")).cloned(),
        });
    }
    args
}

fn history_tool_input_for_call(items: &[Value], call_id: &str) -> Option<Value> {
    items
        .iter()
        .find(|item| item.get("id").and_then(Value::as_str) == Some(call_id))
        .and_then(|item| item.get("input").cloned())
}

// Codex app-server items use an array, while legacy rollout events use a map
// from path to FileChange ({type, content/unified_diff, move_path}). Keep one
// renderer-facing shape for live items, approvals, and replay.
fn file_change_input(changes: &Value) -> Value {
    let normalized: Vec<Value> = if let Some(items) = changes.as_array() {
        items
            .iter()
            .filter_map(|change| {
                let path = change.get("path").and_then(Value::as_str)?;
                let kind_value = change.get("kind").unwrap_or(&Value::Null);
                let kind = kind_value
                    .as_str()
                    .or_else(|| kind_value.get("type").and_then(Value::as_str))
                    .unwrap_or("update");
                let raw_diff = change.get("diff").and_then(Value::as_str).unwrap_or("");
                let diff = file_change_diff(kind, raw_diff);
                Some(json!({
                    "path": path,
                    "kind": kind,
                    "diff": diff,
                    "move_path": kind_value.get("move_path"),
                }))
            })
            .collect()
    } else if let Some(files) = changes.as_object() {
        let mut files: Vec<_> = files.iter().collect();
        files.sort_by(|(left, _), (right, _)| left.cmp(right));
        files
            .into_iter()
            .map(|(path, change)| {
                let kind = change.get("type").and_then(Value::as_str).unwrap_or("update");
                let diff = change
                    .get("unified_diff")
                    .or_else(|| change.get("diff"))
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .or_else(|| {
                        change.get("content").and_then(Value::as_str)
                            .map(|content| file_change_diff(kind, content))
                    })
                    .unwrap_or_default();
                json!({ "path": path, "kind": kind, "diff": diff, "move_path": change.get("move_path") })
            })
            .collect()
    } else {
        Vec::new()
    };
    let path = normalized
        .first()
        .and_then(|change| change.get("path"))
        .and_then(Value::as_str)
        .unwrap_or("");
    json!({ "file_path": path, "changes": normalized })
}

fn file_change_diff(kind: &str, content: &str) -> String {
    let prefix = match kind {
        "add" => '+',
        "delete" => '-',
        _ => return content.to_string(),
    };
    content
        .lines()
        .map(|line| format!("{prefix}{line}"))
        .collect::<Vec<_>>()
        .join("\n")
}

fn file_change_approval_input(params: &Value, saved_input: Option<Value>) -> Value {
    let changes = params.get("changes").or_else(|| params.get("fileChanges"));
    let mut input = changes.map(file_change_input).unwrap_or_else(|| json!({}));
    if input["changes"].as_array().is_none_or(Vec::is_empty) {
        input = saved_input.unwrap_or(input);
    }
    if let Some(grant_root) = params.get("grantRoot").and_then(Value::as_str) {
        input["grantRoot"] = json!(grant_root);
    }
    input
}

fn history_command_from_event(payload: &Value) -> String {
    payload
        .get("command")
        .and_then(Value::as_array)
        .and_then(|items| {
            items
                .get(2)
                .or_else(|| items.last())
                .and_then(Value::as_str)
        })
        .or_else(|| payload.get("cmd").and_then(Value::as_str))
        .unwrap_or("")
        .to_string()
}

fn history_status_from_event(payload: &Value) -> &'static str {
    if payload.get("success").and_then(Value::as_bool) == Some(false) {
        return "error";
    }
    if payload
        .get("status")
        .and_then(Value::as_str)
        .is_some_and(|status| status == "failed")
    {
        return "error";
    }
    if payload
        .get("exit_code")
        .and_then(Value::as_i64)
        .is_some_and(|code| code != 0)
    {
        return "error";
    }
    "completed"
}

fn history_event_result(payload: &Value) -> Value {
    payload
        .get("aggregated_output")
        .or_else(|| payload.get("stdout"))
        .or_else(|| payload.get("stderr"))
        .or_else(|| payload.get("output"))
        .or_else(|| payload.get("formatted_output"))
        .cloned()
        .unwrap_or(Value::Null)
}

fn load_codex_history_items(app: &HostContext, session_id: &str, thread_id: &str) -> Vec<Value> {
    let Some(root) = codex_sessions_root(app) else {
        return Vec::new();
    };
    let started = Instant::now();
    let Some(path) = find_codex_session_log(&root, thread_id) else {
        return Vec::new();
    };
    let lookup_ms = started.elapsed().as_millis();
    let Ok(file) = fs::File::open(path) else {
        return Vec::new();
    };
    let started = Instant::now();
    let items = match codex_history_items_from_reader(session_id, BufReader::new(file)) {
        Ok(items) => items,
        Err(err) => {
            log_codex(app, session_id, format!("history read failed: {err}"));
            return Vec::new();
        }
    };
    log_codex(
        app,
        session_id,
        format!(
            "history loaded lookupMs={lookup_ms} parseMs={} items={}",
            started.elapsed().as_millis(),
            items.len()
        ),
    );
    items
}

fn item_type(item: &Value) -> Option<&str> {
    item.get("type").and_then(Value::as_str)
}

fn item_id(item: &Value) -> String {
    item.get("id")
        .and_then(Value::as_str)
        .or_else(|| item.get("call_id").and_then(Value::as_str))
        .unwrap_or("codex-item")
        .to_string()
}

fn non_empty_string(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn first_non_empty_string(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_array)
        .and_then(|items| items.iter().find_map(|item| non_empty_string(Some(item))))
}

fn web_search_input(item: &Value) -> Value {
    let action = item.get("action");
    if let Some(query) = non_empty_string(item.get("query"))
        .or_else(|| action.and_then(|value| non_empty_string(value.get("query"))))
        .or_else(|| first_non_empty_string(item.get("queries")))
        .or_else(|| action.and_then(|value| first_non_empty_string(value.get("queries"))))
    {
        return json!({ "query": query });
    }
    if let Some(url) = non_empty_string(item.get("url"))
        .or_else(|| action.and_then(|value| non_empty_string(value.get("url"))))
    {
        return json!({ "url": url });
    }
    json!({})
}

fn tool_status(item: &Value) -> &'static str {
    match item.get("status").and_then(Value::as_str) {
        Some("failed" | "declined") => "error",
        Some("completed") => "completed",
        _ => "running",
    }
}

fn completed_tool_status(item: &Value) -> &'static str {
    match item.get("status").and_then(Value::as_str) {
        Some("failed" | "declined") => "error",
        Some("running") if item_type(item) != Some("webSearch") => "running",
        _ => "completed",
    }
}

fn tool_result_value(item: &Value) -> Option<Value> {
    item.get("aggregatedOutput")
        .or_else(|| item.get("result"))
        .or_else(|| item.get("error"))
        .cloned()
}

/// Codex saves a generated image to disk itself and reports where, so the bytes
/// never have to travel as a megabyte of base64 through the event bus or get
/// persisted into session history. The renderer turns this path back into a
/// data URL with `host.image.readAsDataUrl` only when the card is on screen.
///
/// Live `imageGeneration` items spell these fields in camelCase; the rollout
/// files replayed by history use snake_case, so accept both and keep one shape
/// on the wire.
fn image_generation_result(item: &Value) -> Option<String> {
    let saved_path = first_str(item, &["savedPath", "saved_path"])?;
    let mut payload = json!({ "type": "image_generation", "path": saved_path });
    if let Some(prompt) = first_str(item, &["revisedPrompt", "revised_prompt"]) {
        payload["revisedPrompt"] = json!(prompt);
    }
    serde_json::to_string(&payload).ok()
}

// A viewed image reports `path`, not the `savedPath` of image generation.
// Reuse the existing image-card envelope so older renderers can display it.
fn image_view_result(item: &Value) -> Option<String> {
    let path = first_str(item, &["path"])?;
    serde_json::to_string(&json!({ "type": "image_generation", "path": path })).ok()
}

fn first_str<'a>(item: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|key| item.get(*key).and_then(Value::as_str))
        .filter(|value| !value.is_empty())
}

fn started_tool_call(session_id: &str, item: &Value, name: &str, input: Value) -> Value {
    json!({
        "id": item_id(item),
        "sessionId": session_id,
        "toolName": name,
        "input": input,
        "status": tool_status(item),
        "timestamp": now_millis(),
    })
}

fn push_tool_call(
    app: &HostContext,
    state: &CodexAppServerState,
    session_id: &str,
    tool_call: Value,
) {
    if let Some(session) = state
        .inner
        .sessions
        .lock()
        .expect("codex sessions lock")
        .get_mut(session_id)
    {
        upsert_session_tool_call(session, tool_call.clone());
    }
    emit(app, "claude:tool-use", session_id, "toolCall", tool_call);
}

/// A result only lands if the matching `item/started` already created the row —
/// `update_session_tool_call` returns silently when it finds nothing — so every
/// type handled here has to be handled there too.
fn push_tool_result(
    app: &HostContext,
    state: &CodexAppServerState,
    session_id: &str,
    tool_result: Value,
) {
    let id = tool_result
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if let Some(session) = state
        .inner
        .sessions
        .lock()
        .expect("codex sessions lock")
        .get_mut(session_id)
    {
        update_session_tool_call(session, &id, tool_result.clone());
    }
    emit(app, "claude:tool-result", session_id, "result", tool_result);
}

fn completed_tool_result(item: &Value) -> Value {
    let mut tool_result = json!({
        "id": item_id(item),
        "status": completed_tool_status(item),
        "result": tool_result_value(item),
    });

    if item_type(item) == Some("webSearch") {
        let input = web_search_input(item);
        if input.as_object().is_some_and(|obj| !obj.is_empty()) {
            tool_result["input"] = input;
        }
    }

    tool_result
}

fn push_session_item(session: &mut CodexSession, item: Value) {
    session.messages.push(item);
    if session.messages.len() > MSG_BUFFER_CAP {
        let excess = session.messages.len() - MSG_BUFFER_CAP;
        session.remote_history.append(&session.messages[..excess]);
        session.messages.drain(0..excess);
    }
}

fn upsert_session_tool_call(session: &mut CodexSession, tool_call: Value) {
    let Some(tool_id) = tool_call.get("id").and_then(Value::as_str) else {
        push_session_item(session, tool_call);
        return;
    };
    if let Some(existing) = session
        .messages
        .iter_mut()
        .find(|item| item.get("id").and_then(Value::as_str) == Some(tool_id))
    {
        *existing = tool_call;
    } else {
        push_session_item(session, tool_call);
    }
}

fn update_session_tool_call(session: &mut CodexSession, tool_id: &str, updates: Value) {
    let Some(update_object) = updates.as_object() else {
        return;
    };
    let Some(existing) = session
        .messages
        .iter_mut()
        .find(|item| item.get("id").and_then(Value::as_str) == Some(tool_id))
    else {
        return;
    };
    let Some(existing_object) = existing.as_object_mut() else {
        return;
    };
    for (key, value) in update_object {
        existing_object.insert(key.clone(), value.clone());
    }
}

fn thread_id_from_params(params: &Value) -> Option<String> {
    params
        .get("threadId")
        .and_then(Value::as_str)
        .or_else(|| params.get("thread_id").and_then(Value::as_str))
        .or_else(|| {
            params
                .get("turn")
                .and_then(|v| v.get("threadId").or_else(|| v.get("thread_id")))
                .and_then(Value::as_str)
        })
        .or_else(|| {
            params
                .get("item")
                .and_then(|v| v.get("threadId").or_else(|| v.get("thread_id")))
                .and_then(Value::as_str)
        })
        .map(str::to_string)
}

fn turn_id_from_params(params: &Value) -> Option<String> {
    params
        .get("turnId")
        .and_then(Value::as_str)
        .or_else(|| params.get("turn_id").and_then(Value::as_str))
        .or_else(|| {
            params
                .get("turn")
                .and_then(|v| {
                    v.get("id")
                        .or_else(|| v.get("turnId"))
                        .or_else(|| v.get("turn_id"))
                })
                .and_then(Value::as_str)
        })
        .or_else(|| {
            params
                .get("item")
                .and_then(|v| v.get("turnId").or_else(|| v.get("turn_id")))
                .and_then(Value::as_str)
        })
        .map(str::to_string)
}

impl CodexAppServerState {
    fn for_session(&self, session_id: &str) -> Self {
        let runtime = self.inner.session_runtimes.lock().expect("codex runtime map lock")
            .get(session_id).cloned();
        Self { inner: self.inner.clone(), runtime }
    }

    fn connection_slot(&self) -> &Mutex<Option<Arc<CodexConnection>>> {
        self.runtime.as_ref().map(|runtime| &runtime.connection).unwrap_or(&self.inner.connection)
    }

    fn activity_slot(&self) -> &Mutex<Option<Instant>> {
        self.runtime.as_ref().map(|runtime| &runtime.last_connection_activity)
            .unwrap_or(&self.inner.last_connection_activity)
    }

    fn reaper_flag(&self) -> &AtomicBool {
        self.runtime.as_ref().map(|runtime| &runtime.idle_reaper_running)
            .unwrap_or(&self.inner.idle_reaper_running)
    }

    fn spawn_lock(&self) -> &Mutex<()> {
        self.runtime.as_ref().map(|runtime| &runtime.spawn_lock).unwrap_or(&self.inner.spawn_lock)
    }

    fn owns_session_runtime(&self, session_id: &str) -> bool {
        let runtimes = self.inner.session_runtimes.lock().expect("codex runtime map lock");
        match (&self.runtime, runtimes.get(session_id)) {
            (Some(current), Some(owner)) => Arc::ptr_eq(current, owner),
            (None, None) => true,
            _ => false,
        }
    }

    fn ensure_session_connection(&self, app: &HostContext, session_id: &str) -> Result<Arc<CodexConnection>, String> {
        let state = self.for_session(session_id);
        let connection = state.ensure_connection(app)?;
        if let Some(runtime) = &state.runtime {
            let pending = runtime.pending_unarchive.lock().expect("codex unarchive lock").clone();
            if let Some(thread_id) = pending {
                connection.request_logged(app, session_id, "thread/unarchive", json!({ "threadId": thread_id }), REQUEST_TIMEOUT)?;
                *runtime.pending_unarchive.lock().expect("codex unarchive lock") = None;
            }
        }
        Ok(connection)
    }

    fn terminate_runtime(&self) {
        let old = self.connection_slot().lock().expect("codex connection lock").take();
        if let Some(connection) = old { connection.terminate(); }
    }

    fn live_connection(&self) -> Option<Arc<CodexConnection>> {
        let connection = self.connection_slot().lock().ok()?.as_ref().cloned()?;
        let alive = connection.child.lock().ok()?.try_wait().ok()?.is_none();
        alive.then_some(connection)
    }

    fn accepts_session_events(&self, session_id: &str) -> bool {
        if !self.owns_session_runtime(session_id) { return false; }
        if self.inner.reloading_sessions.lock().expect("codex reload lock").contains(session_id) { return false; }
        self.inner.sessions.lock().expect("codex sessions lock").get(session_id)
            .is_some_and(|session| session.runtime_status.as_deref() != Some("reloading"))
    }

    pub fn is_owned(&self, session_id: &str) -> bool {
        self.inner
            .sessions
            .lock()
            .expect("codex sessions lock")
            .contains_key(session_id)
    }

    pub fn supported_models(&self) -> Value {
        // Newer Codex models lead the picker; the GPT-6 family uses the same
        // 272K / 872K context presets.
        let mut models = vec![
            json!({ "value": "gpt-6.3-astra", "displayName": "GPT-6.3 Astra", "description": "Native audio - video understanding via Codex", "source": "builtin", "inputModalities": ["text", "image", "audio"] }),
            json!({ "value": "gpt-6.3-astra:272k", "displayName": "GPT-6.3 Astra (272K)", "description": "GPT-6.3 Astra - 272K context window", "source": "builtin" }),
            json!({ "value": "gpt-6.3-astra:872k", "displayName": "GPT-6.3 Astra (872K)", "description": "GPT-6.3 Astra - 872K context window", "source": "builtin" }),
            json!({ "value": "gpt-6.2-astra", "displayName": "GPT-6.2 Astra", "description": "Most capable - complex, demanding work", "source": "builtin" }),
            json!({ "value": "gpt-6.2-astra:272k", "displayName": "GPT-6.2 Astra (272K)", "description": "GPT-6.2 Astra - 272K context window", "source": "builtin" }),
            json!({ "value": "gpt-6.2-astra:872k", "displayName": "GPT-6.2 Astra (872K)", "description": "GPT-6.2 Astra - 872K context window", "source": "builtin" }),
            json!({ "value": "gpt-6.2-sol", "displayName": "GPT-6.2 Sol", "description": "Fast - coding and everyday work", "source": "builtin" }),
            json!({ "value": "gpt-6.2-sol:272k", "displayName": "GPT-6.2 Sol (272K)", "description": "GPT-6.2 Sol - 272K context window", "source": "builtin" }),
            json!({ "value": "gpt-6.2-sol:872k", "displayName": "GPT-6.2 Sol (872K)", "description": "GPT-6.2 Sol - 872K context window", "source": "builtin" }),
            json!({ "value": "gpt-6.1-terra", "displayName": "GPT-6.1 Terra", "description": "Efficient - visual understanding and computer use", "source": "builtin" }),
            json!({ "value": "gpt-6.1-terra:272k", "displayName": "GPT-6.1 Terra (272K)", "description": "GPT-6.1 Terra - 272K context window", "source": "builtin" }),
            json!({ "value": "gpt-6.1-terra:872k", "displayName": "GPT-6.1 Terra (872K)", "description": "GPT-6.1 Terra - 872K context window", "source": "builtin" }),
            json!({ "value": "gpt-6.1-sol", "displayName": "GPT-6.1 Sol", "description": "Workhorse - coding and everyday work", "source": "builtin" }),
            json!({ "value": "gpt-6.1-sol:272k", "displayName": "GPT-6.1 Sol (272K)", "description": "GPT-6.1 Sol - 272K context window", "source": "builtin" }),
            json!({ "value": "gpt-6.1-sol:872k", "displayName": "GPT-6.1 Sol (872K)", "description": "GPT-6.1 Sol - 872K context window", "source": "builtin" }),
            json!({ "value": "gpt-6-astra", "displayName": "GPT-6 Astra", "description": "Most capable - complex, demanding work", "source": "builtin" }),
            json!({ "value": "gpt-6-astra:272k", "displayName": "GPT-6 Astra (272K)", "description": "GPT-6 Astra - 272K context window", "source": "builtin" }),
            json!({ "value": "gpt-6-astra:872k", "displayName": "GPT-6 Astra (872K)", "description": "GPT-6 Astra - 872K context window", "source": "builtin" }),
            json!({ "value": "gpt-6-sol", "displayName": "GPT-6 Sol", "description": "Workhorse - near-Astra quality at lower cost", "source": "builtin" }),
            json!({ "value": "gpt-6-sol:272k", "displayName": "GPT-6 Sol (272K)", "description": "GPT-6 Sol - 272K context window", "source": "builtin" }),
            json!({ "value": "gpt-6-sol:872k", "displayName": "GPT-6 Sol (872K)", "description": "GPT-6 Sol - 872K context window", "source": "builtin" }),
            json!({ "value": "gpt-6-luna", "displayName": "GPT-6 Luna", "description": "Fast and affordable - focused, high-volume tasks", "source": "builtin" }),
            json!({ "value": "gpt-6-luna:272k", "displayName": "GPT-6 Luna (272K)", "description": "GPT-6 Luna - 272K context window", "source": "builtin" }),
            json!({ "value": "gpt-6-luna:872k", "displayName": "GPT-6 Luna (872K)", "description": "GPT-6 Luna - 872K context window", "source": "builtin" }),
            json!({ "value": "gpt-5.6-sol", "displayName": "GPT-5.6 Sol", "description": "Older generation - upgrade path is GPT-6 Sol", "source": "builtin" }),
            json!({ "value": "gpt-5.6-terra", "displayName": "GPT-5.6 Terra", "description": "Older generation - balanced workhorse", "source": "builtin" }),
            json!({ "value": "gpt-5.6-luna", "displayName": "GPT-5.6 Luna", "description": "Older generation - fast, repeatable work", "source": "builtin" }),
            json!({ "value": "gpt-5.5", "displayName": "GPT-5.5", "description": "Legacy - API-key authentication only", "source": "builtin" }),
            json!({ "value": "codex-mini-latest", "displayName": "Codex Mini", "description": "codex-mini - optimized for code", "source": "builtin" }),
        ];
        // Sakana/Fugu provider models — experimental, only listed when BAT_DEBUG
        // is on. Selecting one routes thread/start through provider "sakana"
        // (requires the Fugu install + SAKANA_API_KEY). The list above is
        // unchanged for normal codex users.
        if codex_debug_enabled() {
            models.push(json!({ "value": "fugu", "displayName": "Fugu (Sakana)", "description": "Sakana Fugu - experimental, needs Fugu install", "source": "sakana" }));
            models.push(json!({ "value": "fugu-ultra", "displayName": "Fugu Ultra (Sakana)", "description": "Sakana Fugu Ultra - experimental", "source": "sakana" }));
        }
        Value::Array(models)
    }

    pub fn supported_efforts(&self) -> Value {
        // `max`/`ultra` require Codex CLI >= 0.143.0 (GPT-5.6 tier). Older
        // models ignore the higher tiers; the runtime enforces per-model support.
        json!(["minimal", "low", "medium", "high", "xhigh", "max", "ultra"])
    }

    pub fn supported_sandbox_modes(&self) -> Value {
        json!(["read-only", "workspace-write", "danger-full-access"])
    }

    pub fn supported_approval_policies(&self) -> Value {
        json!(["untrusted", "on-request", "never"])
    }

    pub fn blue_models(&self, app: &HostContext) -> Result<Vec<String>, String> {
        if !read_codex_settings(app).codex_blue_mode {
            return Ok(Vec::new());
        }
        self.ensure_connection(app)?.blue_models(app)
    }

    pub fn account_info(&self, app: &HostContext) -> Value {
        if codex_unified_enabled(app) {
            return self.unified_account_info(app);
        }
        active_codex_home(app)
            .map(|home| codex_account_info_value(app, home, true))
            .unwrap_or_else(|| {
                json!({
                    "label": "Codex",
                    "authenticated": false,
                    "active": true,
                })
            })
    }

    pub fn account_list(&self, app: &HostContext) -> Value {
        if codex_unified_enabled(app) {
            return self.unified_account_list(app);
        }
        let active = active_codex_home(app);
        let accounts = discover_codex_homes(app)
            .into_iter()
            .map(|home| {
                let is_active = active.as_deref() == Some(home.as_path());
                codex_account_info_value(app, home, is_active)
            })
            // Only real, signed-in homes count: drop ones with no resolvable
            // email (e.g. a bare ~/.codex that would otherwise show as ".codex").
            .filter(value_has_email)
            .collect::<Vec<_>>();
        json!({
            "accounts": accounts,
            "activeCodexHome": active.map(|path| path.to_string_lossy().to_string()),
        })
    }

    // --- Tier 2 unified-account operations ---------------------------------

    fn shared_auth_account_id(shared: &Path) -> Option<String> {
        if shared.join("auth.json").exists() {
            Some(codex_account_store::derive_account_id(shared))
        } else {
            None
        }
    }

    fn auth_failure_message(message: &str) -> bool {
        let lower = message.to_ascii_lowercase();
        lower.contains("your session has ended")
            || lower.contains("please log in again")
            || lower.contains("token_invalidated")
            || lower.contains("app_session_terminated")
            || lower.contains("access token could not be refreshed")
            || lower.contains("failed to refresh token")
            || lower.contains("401 unauthorized")
    }

    fn mark_shared_auth_valid(&self, app: &HostContext, reason: &str) {
        if !codex_unified_enabled(app) {
            return;
        }
        let (Some(app_data), Some(shared)) = (app.data_dir_opt(), shared_home(app)) else {
            return;
        };
        match codex_account_store::mark_shared_auth_valid(&app_data, &shared) {
            Ok(Some(account)) => app_cmd::log_tauri(
                app,
                &format!(
                    "[codex-account] marked valid reason={reason} account={} email={} shared=[{}]",
                    account.id,
                    account.email.as_deref().unwrap_or("none"),
                    Self::auth_debug_summary(&shared)
                ),
            ),
            Ok(None) => {}
            Err(err) => app_cmd::log_tauri(
                app,
                &format!("[codex-account] mark valid failed reason={reason}: {err}"),
            ),
        }
    }

    fn mark_shared_auth_needs_login(&self, app: &HostContext, reason: &str) {
        if !codex_unified_enabled(app) {
            return;
        }
        let (Some(app_data), Some(shared)) = (app.data_dir_opt(), shared_home(app)) else {
            return;
        };
        match codex_account_store::mark_shared_auth_needs_login(&app_data, &shared, reason) {
            Ok(Some(account)) => app_cmd::log_tauri(
                app,
                &format!(
                    "[codex-account] marked needsLogin account={} email={} reason={} shared=[{}]",
                    account.id,
                    account.email.as_deref().unwrap_or("none"),
                    reason,
                    Self::auth_debug_summary(&shared)
                ),
            ),
            Ok(None) => {}
            Err(err) => app_cmd::log_tauri(
                app,
                &format!("[codex-account] mark needsLogin failed reason={reason}: {err}"),
            ),
        }
    }

    fn auth_debug_summary(home: &Path) -> String {
        let auth_path = home.join("auth.json");
        let (account_id, email) = codex_account_store::read_auth_identity(home);
        let metadata = fs::metadata(&auth_path).ok();
        let size = metadata.as_ref().map(|m| m.len());
        let modified_ms = metadata
            .and_then(|m| m.modified().ok())
            .and_then(|mtime| mtime.duration_since(UNIX_EPOCH).ok())
            .map(|duration| duration.as_millis());
        let fingerprint = fs::read(&auth_path).ok().map(|bytes| {
            let mut hasher = DefaultHasher::new();
            hasher.write(&bytes);
            format!("{:016x}", hasher.finish())
        });
        format!(
            "home={} exists={} accountId={} email={} size={} mtimeMs={} fp={}",
            home.to_string_lossy(),
            auth_path.exists(),
            account_id.as_deref().unwrap_or("none"),
            email.as_deref().unwrap_or("none"),
            size.map(|v| v.to_string())
                .unwrap_or_else(|| "none".to_string()),
            modified_ms
                .map(|v| v.to_string())
                .unwrap_or_else(|| "none".to_string()),
            fingerprint.as_deref().unwrap_or("none")
        )
    }

    fn sync_unified_active_from_shared(
        &self,
        app: &HostContext,
        reason: &str,
    ) -> Result<(bool, Option<String>), String> {
        if !codex_unified_enabled(app) {
            return Ok((false, None));
        }
        let _swap = self
            .inner
            .unified_swap_lock
            .lock()
            .map_err(|_| "codex swap lock poisoned".to_string())?;
        let app_data = app
            .data_dir_opt()
            .ok_or_else(|| "could not resolve app data dir".to_string())?;
        let shared =
            shared_home(app).ok_or_else(|| "could not resolve shared Codex home".to_string())?;
        let before = codex_account_store::read_index(&app_data).active_account_id;
        let shared_before = Self::auth_debug_summary(&shared);
        let account = codex_account_store::sync_active_from_shared_home(&app_data, &shared)
            .map_err(|err| err.to_string())?;
        let after = codex_account_store::read_index(&app_data).active_account_id;
        let changed = before != after;
        let shared_after = Self::auth_debug_summary(&shared);
        if changed {
            app_cmd::log_tauri(
                app,
                &format!(
                    "[codex-account] sync active from CODEX_HOME reason={reason} beforeActive={} afterActive={} sharedBefore=[{}] sharedAfter=[{}]",
                    before.as_deref().unwrap_or("none"),
                    after.as_deref().unwrap_or("none"),
                    shared_before,
                    shared_after
                ),
            );
        } else {
            log_codex_global(
                app,
                format!(
                    "account sync unchanged reason={reason} active={} shared=[{}]",
                    after.as_deref().unwrap_or("none"),
                    shared_after
                ),
            );
        }
        Ok((changed, account.map(|a| a.id).or(after)))
    }

    fn unified_account_info(&self, app: &HostContext) -> Value {
        let _ = self.sync_unified_active_from_shared(app, "account-info");
        let Some(app_data) = app.data_dir_opt() else {
            return json!({ "label": "Codex", "authenticated": false, "active": true, "unified": true });
        };
        let shared = shared_home(app).unwrap_or_else(|| app_data.clone());
        let index = codex_account_store::read_index(&app_data);
        let active = index
            .active_account_id
            .as_ref()
            .and_then(|id| index.accounts.iter().find(|a| &a.id == id));
        match active {
            Some(account) => unified_account_info_value(account, &shared, true),
            None => {
                json!({ "label": "Codex", "authenticated": false, "active": true, "unified": true })
            }
        }
    }

    fn unified_account_list(&self, app: &HostContext) -> Value {
        let _ = self.sync_unified_active_from_shared(app, "account-list");
        let Some(app_data) = app.data_dir_opt() else {
            return json!({ "accounts": [], "unified": true });
        };
        let shared = shared_home(app).unwrap_or_else(|| app_data.clone());
        let index = codex_account_store::read_index(&app_data);
        let accounts = index
            .accounts
            .iter()
            .map(|account| {
                let active = index.active_account_id.as_deref() == Some(account.id.as_str());
                unified_account_info_value(account, &shared, active)
            })
            // Only accounts with a resolvable email count; hide email-less
            // entries (e.g. an imported home labelled ".codex").
            .filter(value_has_email)
            .collect::<Vec<_>>();
        json!({
            "accounts": accounts,
            "activeCodexHome": shared.to_string_lossy(),
            "activeAccountId": index.active_account_id,
            "unified": true,
        })
    }

    fn any_session_running(&self) -> bool {
        if !self.inner.reloading_sessions.lock().expect("codex reload lock").is_empty() { return true; }
        self.inner.sessions.lock().map(|sessions| sessions.values().any(|session| session.is_running)).unwrap_or(false)
    }

    fn any_runtime_session_running(&self) -> bool {
        let running = self.inner
            .sessions
            .lock()
            .map(|sessions| sessions.values().filter(|session| session.is_running)
                .map(|session| session.session_id.clone()).collect::<Vec<_>>())
            .unwrap_or_default();
        running.iter().any(|id| self.owns_session_runtime(id))
    }

    fn touch_connection_activity(&self) {
        if let Ok(mut last_activity) = self.activity_slot().lock() {
            *last_activity = Some(Instant::now());
        }
    }

    fn ensure_idle_reaper(&self, app: &HostContext) {
        if self.reaper_flag()
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }
        let state = self.clone();
        let app = app.clone();
        std::thread::spawn(move || {
            loop {
                std::thread::sleep(CODEX_IDLE_REAPER_INTERVAL);
                let has_connection = state.connection_slot()
                    .lock()
                    .map(|connection| connection.is_some())
                    .unwrap_or(false);
                if !has_connection {
                    break;
                }
                let idle_for = state.activity_slot()
                    .lock()
                    .ok()
                    .and_then(|last| last.as_ref().map(Instant::elapsed))
                    .unwrap_or_default();
                let approval_sessions = state
                    .inner
                    .pending_approvals
                    .lock()
                    .map(|pending| pending.values().map(|approval| approval.session_id.clone()).collect::<Vec<_>>());
                let has_pending_approval = approval_sessions
                    .map(|sessions| sessions.iter().any(|id| state.owns_session_runtime(id))).unwrap_or(true);
                if should_reap_codex_connection(
                    idle_for,
                    state.any_runtime_session_running(),
                    state.runtime.is_none() && state.any_login_in_progress(),
                    has_pending_approval,
                ) {
                    state.drop_connection(&app, "idle-timeout");
                    break;
                }
            }
            state.reaper_flag()
                .store(false, Ordering::SeqCst);
            // Close the narrow spawn/exit race: a new connection may have been
            // installed while the old reaper still owned the flag.
            if state.connection_slot()
                .lock()
                .map(|connection| connection.is_some())
                .unwrap_or(false)
            {
                state.ensure_idle_reaper(&app);
            }
        });
    }

    /// Empty the connection slot and reap the old app-server off-thread.
    /// Returns the pid that was running, if any. Takes no HostContext so the
    /// recycle decision in reuse_or_recycle_connection() stays unit-testable.
    fn take_connection_for_reap(&self) -> Option<u32> {
        let old = match self.connection_slot().lock() {
            Ok(mut guard) => guard.take(),
            Err(_) => return None,
        };
        // Dropping a CodexConnection kills AND waits the child app-server, which
        // can block for up to ~1s. On account switch the identity files are
        // already swapped, so reap the old process off-thread; this keeps the
        // switch snappy and lets the new app-server spawn in parallel.
        let old = old?;
        let pid = old.pid;
        std::thread::spawn(move || old.terminate());
        Some(pid)
    }

    fn drop_connection(&self, app: &HostContext, reason: &str) {
        if matches!(reason, "unified-switch" | "unified-migrate" | "account-login" | "account-remove" | "legacy-switch" | "sync-active-changed") {
            let runtimes = self.inner.session_runtimes.lock().expect("codex runtime map lock")
                .values().cloned().collect::<Vec<_>>();
            for runtime in runtimes {
                *runtime.pending_unarchive.lock().expect("codex unarchive lock") = None;
                Self { inner: self.inner.clone(), runtime: Some(runtime) }.take_connection_for_reap();
            }
        }
        match self.take_connection_for_reap() {
            Some(pid) => log_codex_global(
                app,
                format!("drop_connection reason={reason} pid={pid} action=kill-and-wait"),
            ),
            None => log_codex_global(app, format!("drop_connection reason={reason} pid=none")),
        }
    }

    /// Decide whether the running app-server can serve the next request.
    ///
    /// The connection mutex is locked only for single statements here: once to
    /// clone the slot, and (inside take_connection_for_reap) once to empty it.
    /// The recycle branches used to live inside
    /// `if let Some(existing) = self.connection_slot().lock()?.clone() { .. }`;
    /// under Rust 2021 temporary-lifetime rules that guard stays held for the
    /// whole body, so the nested drop_connection() re-locked the same mutex and
    /// parked the invoke thread forever. Every later Codex call then queued on
    /// that lock while Claude (sidecar-backed) kept working. Keeping this logic
    /// free of HostContext lets the unit tests cover exactly that shape.
    fn reuse_or_recycle_connection(
        &self,
        unified: bool,
        current_auth_id: &Option<String>,
        resolved_identity: &str,
    ) -> Result<ConnectionReuse, String> {
        let existing = self.connection_slot()
            .lock()
            .map_err(|_| "codex connection lock poisoned")?
            .clone();
        let Some(existing) = existing else {
            return Ok(ConnectionReuse::Missing);
        };

        let reason = if unified && existing.auth_account_id != *current_auth_id {
            Some(RecycleReason::AuthMismatch)
        } else if existing.binary_identity != resolved_identity && !self.any_runtime_session_running() {
            // A different codex binary resolves now — typically the managed
            // runtime finished installing after this app-server was spawned
            // from a PATH/npm fallback (which can be releases old and reject
            // newer models). Recycle while no turn is in flight so the next
            // request spawns the catalog-pinned CLI instead of staying on
            // the stale binary until an app restart.
            Some(RecycleReason::BinaryChanged)
        } else {
            None
        };

        let Some(reason) = reason else {
            return Ok(ConnectionReuse::Reuse {
                stale_binary: existing.binary_identity != resolved_identity,
                existing,
            });
        };

        let recycled = RecycledConnection {
            pid: existing.pid,
            reason,
            auth_account_id: existing.auth_account_id.clone(),
            binary_identity: existing.binary_identity.clone(),
        };
        // Release our clone first so the reaper thread holds the last reference
        // and the kill-and-wait never runs on this invoke thread.
        drop(existing);
        self.take_connection_for_reap();
        Ok(ConnectionReuse::Recycled(recycled))
    }

    fn switch_unified(&self, app: &HostContext, selector: String) -> Result<Value, String> {
        let _swap = self
            .inner
            .unified_swap_lock
            .lock()
            .map_err(|_| "codex swap lock poisoned".to_string())?;
        let app_data = app
            .data_dir_opt()
            .ok_or_else(|| "could not resolve app data dir".to_string())?;
        let shared =
            shared_home(app).ok_or_else(|| "could not resolve shared Codex home".to_string())?;
        let _ = codex_account_store::sync_active_from_shared_home(&app_data, &shared);
        let index = codex_account_store::read_index(&app_data);
        let id = codex_account_store::resolve_selector(&index, selector.trim())
            .ok_or_else(|| format!("unknown Codex account: {selector}"))?;
        let target_account = index
            .accounts
            .iter()
            .find(|account| account.id == id)
            .ok_or_else(|| format!("unknown Codex account: {selector}"))?;
        if target_account.needs_login {
            return Err(format!(
                "Codex account {} needs login before it can be used again.",
                target_account
                    .email
                    .as_deref()
                    .unwrap_or(target_account.label.as_str())
            ));
        }
        let target_store = codex_account_store::account_store_home(&app_data, &id);
        let target_auth = Self::auth_debug_summary(&target_store);
        let shared_before = Self::auth_debug_summary(&shared);
        app_cmd::log_tauri(
            app,
            &format!(
                "[codex-account] switch requested target={id} selector={} targetAuth=[{}] sharedBefore=[{}]",
                selector.trim(),
                target_auth,
                shared_before
            ),
        );

        let shared_id = Self::shared_auth_account_id(&shared);
        if index.active_account_id.as_deref() == Some(id.as_str())
            && shared_id.as_deref() == Some(id.as_str())
        {
            let account = index.accounts.iter().find(|a| a.id == id);
            app_cmd::log_tauri(
                app,
                &format!(
                    "[codex-account] switch no-op target={id} shared=[{}]",
                    Self::auth_debug_summary(&shared)
                ),
            );
            return Ok(json!({
                "success": true,
                "verified": true,
                "account": account.map(|a| unified_account_info_value(a, &shared, true)),
            }));
        }

        if self.any_session_running() {
            return Err(
                "Cannot switch Codex account while a turn is running. Stop or wait for the active turn first."
                    .to_string(),
            );
        }

        let account = codex_account_store::switch_unified_account(&app_data, &shared, &id)
            .map_err(|err| err.to_string())?;
        let shared_after_copy = Self::auth_debug_summary(&shared);
        let verified = Self::shared_auth_account_id(&shared).as_deref() == Some(id.as_str());
        app_cmd::log_tauri(
            app,
            &format!(
                "[codex-account] switch copied target={id} verified={verified} targetAuth=[{}] sharedAfter=[{}]",
                target_auth,
                shared_after_copy
            ),
        );
        if !verified {
            return Err(format!(
                "Codex account switch did not take effect; target={id} sharedAfter=[{}]",
                shared_after_copy
            ));
        }
        // Drop the connection so the next request lazily respawns the app-server
        // with the switched auth.
        self.drop_connection(app, "unified-switch");
        self.reset_sessions_after_account_change(app)?;
        app_cmd::log_tauri(
            app,
            &format!(
                "[codex-account] unified auth switch -> {id} label={} verified=true shared=[{}]",
                account.label,
                Self::auth_debug_summary(&shared)
            ),
        );
        Ok(json!({
            "success": true,
            "verified": true,
            "account": unified_account_info_value(&account, &shared, true),
        }))
    }

    /// A Codex thread belongs to the identity that created it. Any successful
    /// login/switch must force the next turn to start a fresh thread.
    fn reset_sessions_after_account_change(&self, app: &HostContext) -> Result<(), String> {
        self.inner
            .thread_to_session
            .lock()
            .map_err(|_| "codex thread map lock poisoned".to_string())?
            .clear();
        let mut updates = Vec::new();
        {
            let mut sessions = self
                .inner
                .sessions
                .lock()
                .map_err(|_| "codex sessions lock poisoned".to_string())?;
            for (session_id, session) in sessions.iter_mut() {
                session.thread_id = None;
                session.persistent = Default::default();
                session.thread_has_started_turn = false;
                session.active_turn_id = None;
                session.active_turn_key = None;
                session.active_turn_started = false;
                session.is_running = false;
                session.is_resting = false;
                session.abort_requested = false;
                set_runtime_status(
                    session,
                    "starting",
                    "Codex account switched. The next message will start a new Codex thread.",
                );
                updates.push((session_id.clone(), session.metadata()));
            }
        }
        for (session_id, meta) in updates {
            emit(app, "claude:status", &session_id, "meta", meta);
        }
        Ok(())
    }

    /// Startup hook: recover from an interrupted swap, then auto-migrate legacy
    /// multi-HOME Codex accounts into the unified model on first run (unified is
    /// the default). Copy-only and idempotent. Intended to run off the UI thread.
    pub fn init_unified_on_startup(&self, app: &HostContext) {
        if !codex_unified_enabled(app) {
            return;
        }
        let (Some(app_data), Some(shared)) = (app.data_dir_opt(), shared_home(app)) else {
            return;
        };
        codex_account_store::recover_shared_home(&app_data, &shared);
        if codex_account_store::read_index(&app_data).migrated {
            return;
        }
        if let Err(err) = self.unified_migrate(app) {
            app_cmd::log_tauri(
                app,
                &format!("[codex-account] startup auto-migrate failed: {err}"),
            );
        }
    }

    pub fn unified_status(&self, app: &HostContext) -> Value {
        let enabled = codex_unified_enabled(app);
        let index = app
            .data_dir_opt()
            .map(|dir| codex_account_store::read_index(&dir))
            .unwrap_or_default();
        json!({
            "enabled": enabled,
            "migrated": index.migrated,
            "activeAccountId": index.active_account_id,
            "accountCount": index.accounts.len(),
        })
    }

    pub fn unified_migrate(&self, app: &HostContext) -> Result<Value, String> {
        let _swap = self
            .inner
            .unified_swap_lock
            .lock()
            .map_err(|_| "codex swap lock poisoned".to_string())?;
        let app_data = app
            .data_dir_opt()
            .ok_or_else(|| "could not resolve app data dir".to_string())?;
        let shared =
            shared_home(app).ok_or_else(|| "could not resolve shared Codex home".to_string())?;
        let homes = discover_codex_homes(app);
        // Prefer the account the user was just on (legacy OFF-mode active home).
        let prefer = read_codex_account_state(app)
            .active_codex_home
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .or_else(|| default_codex_home(app));
        let report =
            codex_account_store::migrate_from_homes(&app_data, &shared, &homes, prefer.as_deref())
                .map_err(|err| err.to_string())?;
        self.drop_connection(app, "unified-migrate");
        serde_json::to_value(&report).map_err(|err| err.to_string())
    }

    fn snapshot_account_before_login(&self, app: &HostContext) {
        if codex_unified_enabled(app) {
            if let (Some(app_data), Some(shared)) = (app.data_dir_opt(), shared_home(app)) {
                let _swap = self.inner.unified_swap_lock.lock();
                codex_account_store::snapshot_active_for_exit(&app_data, &shared);
            }
        }
    }

    /// Run an interactive `codex login` (ChatGPT browser OAuth, or API key) for
    /// the active Codex home (the shared `~/.codex` in unified mode). In unified
    /// mode the freshly-authenticated identity is registered as an account and
    /// made active. Blocking — call from `spawn_blocking`.
    pub fn account_login(
        &self,
        app: &HostContext,
        api_key: Option<String>,
    ) -> Result<Value, String> {
        let device_login_guard = self
            .inner
            .device_login_start_lock
            .lock()
            .map_err(|_| "codex device login start lock poisoned".to_string())?;
        if self
            .inner
            .local_login_active
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err("auth_in_progress".to_string());
        }
        if self.device_login_in_progress() {
            self.inner.local_login_active.store(false, Ordering::SeqCst);
            return Err("auth_in_progress".to_string());
        }
        drop(device_login_guard);
        // Snapshot the current active identity before login overwrites the home,
        // so the previously-active account keeps its latest tokens.
        self.snapshot_account_before_login(app);

        // Clear any stale cancel request, run the (blocking) login, then clear
        // again so a late cancel can't leak into the next attempt.
        self.inner.login_cancel.store(false, Ordering::SeqCst);
        let login_result = run_codex_login(app, api_key.as_deref(), &self.inner.login_cancel);
        self.inner.login_cancel.store(false, Ordering::SeqCst);
        let response = match login_result {
            Ok(()) => {
                // Keep the auth guard set until account capture and thread reset
                // finish; otherwise a concurrent switch can overwrite the newly
                // written credential in the narrow post-process window.
                self.finalize_codex_login(app);
                Ok(json!({ "success": true, "account": self.account_info(app) }))
            }
            Err(err) => Err(err),
        };
        self.inner.local_login_active.store(false, Ordering::SeqCst);
        response
    }

    /// Post-login bookkeeping shared by the browser-OAuth (`account_login`) and
    /// device-code (`account_login_device_poll`) flows: in unified mode register
    /// the freshly-authenticated identity as the active account, then drop the
    /// app-server connection so the next request respawns it with the new auth.
    fn finalize_codex_login(&self, app: &HostContext) {
        if codex_unified_enabled(app) {
            if let (Some(app_data), Some(shared)) = (app.data_dir_opt(), shared_home(app)) {
                let _swap = self.inner.unified_swap_lock.lock();
                match codex_account_store::capture_current(&app_data, &shared, None) {
                    Ok(account) => {
                        // The shared home already holds this identity → just mark active.
                        let _ = codex_account_store::set_active(&app_data, &account.id);
                        let _ = codex_account_store::mark_account_valid(&app_data, &account.id);
                    }
                    Err(err) => app_cmd::log_tauri(
                        app,
                        &format!("[codex-account] capture after login failed: {err}"),
                    ),
                }
            }
        }
        self.drop_connection(app, "account-login");
        if let Err(err) = self.reset_sessions_after_account_change(app) {
            app_cmd::log_tauri(
                app,
                &format!("[codex-account] session reset after login failed: {err}"),
            );
        }
    }

    /// Start Codex's structured app-server device-code flow. No credential or
    /// raw CLI output crosses the BAT remote transport.
    pub fn account_login_device_start(&self, app: &HostContext) -> Result<Value, String> {
        let _start = self
            .inner
            .device_login_start_lock
            .lock()
            .map_err(|_| "codex device login start lock poisoned".to_string())?;
        if self.inner.local_login_active.load(Ordering::SeqCst) {
            return Ok(json!({ "ok": false, "error": "auth_in_progress" }));
        }
        let stale = {
            let mut slot = self
                .inner
                .device_login
                .lock()
                .map_err(|_| "codex device login lock poisoned".to_string())?;
            match slot.as_ref() {
                Some(session)
                    if matches!(
                        session.status,
                        DeviceLoginStatus::Pending
                            | DeviceLoginStatus::Cancelling
                            | DeviceLoginStatus::Completing
                    ) && session.started.elapsed() < CODEX_LOGIN_TIMEOUT =>
                {
                    return Ok(json!({
                        "ok": false,
                        "error": "auth_in_progress",
                    }));
                }
                Some(_) => slot.take(),
                None => None,
            }
        };
        if let Some(stale) = stale {
            if matches!(
                stale.status,
                DeviceLoginStatus::Pending
                    | DeviceLoginStatus::Cancelling
                    | DeviceLoginStatus::Completing
            ) {
                if let Some(connection) = stale.connection {
                    let _ = connection.request(
                        "account/login/cancel",
                        json!({ "loginId": stale.login_id }),
                        REQUEST_TIMEOUT,
                    );
                }
            }
        }

        self.snapshot_account_before_login(app);
        let connection = self.ensure_connection(app)?;
        let result = connection
            .request(
                "account/login/start",
                json!({ "type": "chatgptDeviceCode" }),
                REQUEST_TIMEOUT,
            )
            .map_err(|err| sanitize_login_error(&err))?;
        let (login_id, url, code) = match parse_device_login_start(&result) {
            Ok(parsed) => parsed,
            Err(err) => {
                if let Some(login_id) = result.get("loginId").and_then(Value::as_str) {
                    let _ = connection.request(
                        "account/login/cancel",
                        json!({ "loginId": login_id }),
                        REQUEST_TIMEOUT,
                    );
                }
                return Err(err);
            }
        };
        *self
            .inner
            .device_login
            .lock()
            .map_err(|_| "codex device login lock poisoned".to_string())? =
            Some(DeviceLoginSession {
                login_id: login_id.clone(),
                connection: Some(connection),
                status: DeviceLoginStatus::Pending,
                started: Instant::now(),
            });
        Ok(json!({
            "ok": true,
            "url": url,
            "code": code,
            "loginId": login_id,
            "expiresInSeconds": CODEX_LOGIN_TIMEOUT.as_secs(),
        }))
    }

    fn handle_device_login_completed(&self, app: &HostContext, params: &Value) {
        let Some(login_id) = params
            .get("loginId")
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty())
        else {
            return;
        };
        {
            let Ok(mut slot) = self.inner.device_login.lock() else {
                return;
            };
            let Some(session) = slot.as_mut() else {
                return;
            };
            if session.login_id != login_id
                || !matches!(
                    session.status,
                    DeviceLoginStatus::Pending | DeviceLoginStatus::Cancelling
                )
            {
                return;
            }
            session.status = DeviceLoginStatus::Completing;
        }

        let success = params
            .get("success")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let status = if success {
            self.finalize_codex_login(app);
            DeviceLoginStatus::Success(self.account_info(app))
        } else {
            let error = params
                .get("error")
                .and_then(Value::as_str)
                .map(sanitize_login_error)
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| "Codex login was not completed".to_string());
            DeviceLoginStatus::Error(error)
        };

        let retained_connection = {
            let Ok(mut slot) = self.inner.device_login.lock() else {
                return;
            };
            let Some(session) = slot.as_mut() else {
                return;
            };
            if session.login_id != login_id {
                return;
            }
            session.status = status;
            session.connection.take()
        };
        // Successful finalization removes the app-server from `inner`; keep any
        // final Arc drop off its own stdout reader thread.
        if success {
            if let Some(connection) = retained_connection {
                std::thread::spawn(move || drop(connection));
            }
        }
    }

    fn device_login_in_progress(&self) -> bool {
        self.inner
            .device_login
            .lock()
            .ok()
            .and_then(|slot| {
                slot.as_ref().map(|session| {
                    matches!(
                        session.status,
                        DeviceLoginStatus::Pending
                            | DeviceLoginStatus::Cancelling
                            | DeviceLoginStatus::Completing
                    ) && session.started.elapsed() < CODEX_LOGIN_TIMEOUT
                })
            })
            .unwrap_or(false)
    }

    fn any_login_in_progress(&self) -> bool {
        self.inner.local_login_active.load(Ordering::SeqCst) || self.device_login_in_progress()
    }

    /// Poll an in-flight device-code login. New clients pass the opaque id;
    /// origin-less legacy calls remain valid while only one login exists.
    pub fn account_login_device_poll(
        &self,
        app: &HostContext,
        requested_login_id: Option<&str>,
    ) -> Result<Value, String> {
        let timed_out = {
            let slot = self
                .inner
                .device_login
                .lock()
                .map_err(|_| "codex device login lock poisoned".to_string())?;
            let Some(session) = slot.as_ref() else {
                return Ok(json!({ "status": "error", "error": "no codex login in progress" }));
            };
            if requested_login_id.is_some_and(|id| id != session.login_id) {
                return Ok(json!({
                    "status": "error",
                    "error": "invalid login session",
                    "terminal": false,
                }));
            }
            matches!(
                session.status,
                DeviceLoginStatus::Pending
                    | DeviceLoginStatus::Cancelling
                    | DeviceLoginStatus::Completing
            ) && session.started.elapsed() >= CODEX_LOGIN_TIMEOUT
        };
        if timed_out {
            let _ = self.account_login_device_cancel(app, requested_login_id);
            return Ok(json!({ "status": "error", "error": "codex login timed out" }));
        }

        let mut slot = self
            .inner
            .device_login
            .lock()
            .map_err(|_| "codex device login lock poisoned".to_string())?;
        let Some(session) = slot.as_ref() else {
            return Ok(json!({ "status": "error", "error": "no codex login in progress" }));
        };
        let response = match &session.status {
            DeviceLoginStatus::Pending
            | DeviceLoginStatus::Cancelling
            | DeviceLoginStatus::Completing => {
                json!({ "status": "pending", "loginId": session.login_id })
            }
            DeviceLoginStatus::Success(account) => json!({
                "status": "success",
                "loginId": session.login_id,
                "account": account,
            }),
            DeviceLoginStatus::Error(error) => json!({
                "status": "error",
                "loginId": session.login_id,
                "error": error,
            }),
        };
        if matches!(
            session.status,
            DeviceLoginStatus::Success(_) | DeviceLoginStatus::Error(_)
        ) {
            *slot = None;
        }
        Ok(response)
    }

    pub fn account_login_device_cancel(
        &self,
        _app: &HostContext,
        requested_login_id: Option<&str>,
    ) -> Result<Value, String> {
        let _start = self
            .inner
            .device_login_start_lock
            .lock()
            .map_err(|_| "codex device login start lock poisoned".to_string())?;
        let (login_id, connection) = {
            let mut slot = self
                .inner
                .device_login
                .lock()
                .map_err(|_| "codex device login lock poisoned".to_string())?;
            let Some(session) = slot.as_ref() else {
                return Ok(json!({ "ok": true, "cancelled": false }));
            };
            if requested_login_id.is_some_and(|id| id != session.login_id) {
                return Ok(json!({
                    "ok": false,
                    "cancelled": false,
                    "error": "invalid login session",
                    "terminal": false,
                }));
            }
            match &session.status {
                DeviceLoginStatus::Pending => {
                    let login_id = session.login_id.clone();
                    let connection = session.connection.clone();
                    // Retain the session while the cancel RPC is in flight. If a
                    // completion notification already won the race, its handler
                    // changes this to Completing and still finalizes the account.
                    slot.as_mut().expect("device login checked above").status =
                        DeviceLoginStatus::Cancelling;
                    (login_id, connection)
                }
                DeviceLoginStatus::Cancelling | DeviceLoginStatus::Completing => {
                    return Ok(json!({ "ok": true, "cancelled": false }));
                }
                DeviceLoginStatus::Success(_) | DeviceLoginStatus::Error(_) => {
                    *slot = None;
                    return Ok(json!({ "ok": true, "cancelled": false }));
                }
            }
        };
        if let Some(connection) = connection {
            let _ = connection.request(
                "account/login/cancel",
                json!({ "loginId": login_id }),
                REQUEST_TIMEOUT,
            );
        }
        let cancelled = {
            let mut slot = self
                .inner
                .device_login
                .lock()
                .map_err(|_| "codex device login lock poisoned".to_string())?;
            let should_clear = slot.as_ref().is_some_and(|session| {
                session.login_id == login_id
                    && matches!(session.status, DeviceLoginStatus::Cancelling)
            });
            if should_clear {
                *slot = None;
            }
            should_clear
        };
        Ok(json!({ "ok": true, "cancelled": cancelled }))
    }

    /// Request cancellation of the local browser-based `codex login` child.
    pub fn account_login_cancel(&self) -> Value {
        self.inner.login_cancel.store(true, Ordering::SeqCst);
        json!({ "success": true })
    }

    pub fn account_capture_current(
        &self,
        app: &HostContext,
        label: Option<String>,
    ) -> Result<Value, String> {
        let _device_login_guard = self
            .inner
            .device_login_start_lock
            .lock()
            .map_err(|_| "codex device login start lock poisoned".to_string())?;
        if self.any_login_in_progress() {
            return Err("auth_in_progress".to_string());
        }
        let _swap = self
            .inner
            .unified_swap_lock
            .lock()
            .map_err(|_| "codex swap lock poisoned".to_string())?;
        let app_data = app
            .data_dir_opt()
            .ok_or_else(|| "could not resolve app data dir".to_string())?;
        let shared =
            shared_home(app).ok_or_else(|| "could not resolve shared Codex home".to_string())?;
        let account = codex_account_store::capture_current(&app_data, &shared, label)
            .map_err(|err| err.to_string())?;
        Ok(json!({
            "success": true,
            "account": unified_account_info_value(&account, &shared, true),
        }))
    }

    pub fn account_remove_unified(
        &self,
        app: &HostContext,
        account_id: String,
    ) -> Result<Value, String> {
        let _device_login_guard = self
            .inner
            .device_login_start_lock
            .lock()
            .map_err(|_| "codex device login start lock poisoned".to_string())?;
        if self.any_login_in_progress() {
            return Err("auth_in_progress".to_string());
        }
        let _swap = self
            .inner
            .unified_swap_lock
            .lock()
            .map_err(|_| "codex swap lock poisoned".to_string())?;
        let app_data = app
            .data_dir_opt()
            .ok_or_else(|| "could not resolve app data dir".to_string())?;
        let shared =
            shared_home(app).ok_or_else(|| "could not resolve shared Codex home".to_string())?;
        let removed = codex_account_store::remove_account(&app_data, &shared, account_id.trim())
            .map_err(|err| err.to_string())?;
        if removed {
            self.drop_connection(app, "account-remove");
        }
        Ok(json!({ "success": removed }))
    }

    pub fn switch_account(&self, app: &HostContext, codex_home: String) -> Result<Value, String> {
        let _device_login_guard = self
            .inner
            .device_login_start_lock
            .lock()
            .map_err(|_| "codex device login start lock poisoned".to_string())?;
        if self.any_login_in_progress() {
            return Err("auth_in_progress".to_string());
        }
        if codex_unified_enabled(app) {
            return self.switch_unified(app, codex_home);
        }
        let trimmed = codex_home.trim();
        if trimmed.is_empty() {
            return Err("Codex home path is required".to_string());
        }
        let path = PathBuf::from(trimmed);
        if !path.is_absolute() {
            return Err("Codex home path must be absolute".to_string());
        }
        fs::create_dir_all(&path).map_err(|err| format!("could not create CODEX_HOME: {err}"))?;
        write_codex_account_state(
            app,
            &CodexAccountState {
                active_codex_home: Some(path.to_string_lossy().to_string()),
            },
        )?;

        self.drop_connection(app, "legacy-switch");
        self.inner
            .thread_to_session
            .lock()
            .map_err(|_| "codex thread map lock poisoned".to_string())?
            .clear();

        let mut updates = Vec::new();
        {
            let mut sessions = self
                .inner
                .sessions
                .lock()
                .map_err(|_| "codex sessions lock poisoned".to_string())?;
            for (session_id, session) in sessions.iter_mut() {
                session.thread_id = None;
                session.persistent = Default::default();
                session.thread_has_started_turn = false;
                session.active_turn_id = None;
                session.active_turn_key = None;
                session.active_turn_started = false;
                session.is_running = false;
                session.is_resting = false;
                session.abort_requested = false;
                set_runtime_status(
                    session,
                    "starting",
                    "Codex account switched. The next message will start a new Codex thread.",
                );
                updates.push((session_id.clone(), session.metadata()));
            }
        }
        for (session_id, meta) in updates {
            emit(app, "claude:status", &session_id, "meta", meta);
        }
        app_cmd::log_tauri(
            app,
            &format!(
                "[codex-account] switched CODEX_HOME={}",
                path.to_string_lossy()
            ),
        );

        Ok(json!({
            "success": true,
            "account": codex_account_info_value(app, path, true),
        }))
    }

    fn ensure_thread_for_session(
        &self,
        app: &HostContext,
        session_id: &str,
    ) -> Result<String, BridgeError> {
        let (model, cwd, approval_policy, sandbox_mode, existing_thread) = {
            let sessions = self.inner.sessions.lock().expect("codex sessions lock");
            let session = sessions
                .get(session_id)
                .ok_or_else(|| bridge_error("Codex session not started"))?;
            (
                session.model.clone(),
                session.cwd.clone(),
                session.approval_policy.clone(),
                session.sandbox_mode.clone(),
                session.thread_id.clone(),
            )
        };
        if let Some(thread_id) = existing_thread {
            return Ok(thread_id);
        }

        let connection = self.ensure_session_connection(app, session_id).map_err(|err| {
            self.inner
                .sessions
                .lock()
                .expect("codex sessions lock")
                .remove(session_id);
            bridge_error(err)
        })?;
        let response = connection
            .request_logged(
                app,
                session_id,
                "thread/start",
                build_thread_start_params(&model, &cwd, &approval_policy, &sandbox_mode),
                REQUEST_TIMEOUT,
            )
            .map_err(bridge_error)?;
        let Some(thread_id) = response
            .get("thread")
            .and_then(|v| v.get("id"))
            .and_then(Value::as_str)
            .or_else(|| response.get("threadId").and_then(Value::as_str))
            .map(str::to_string)
        else {
            self.inner
                .sessions
                .lock()
                .expect("codex sessions lock")
                .remove(session_id);
            return Err(bridge_error(
                "codex app-server thread/start returned no thread id",
            ));
        };
        {
            let mut sessions = self.inner.sessions.lock().expect("codex sessions lock");
            if let Some(session) = sessions.get_mut(session_id) {
                session.thread_id = Some(thread_id.clone());
                session.thread_has_started_turn = false;
                clear_runtime_status(session);
                emit(app, "claude:status", session_id, "meta", session.metadata());
            }
        }
        self.inner
            .thread_to_session
            .lock()
            .expect("codex thread map lock")
            .insert(thread_id.clone(), session_id.to_string());
        log_codex(
            app,
            session_id,
            format!("started new thread after Codex account switch thread={thread_id}"),
        );
        Ok(thread_id)
    }

    fn replace_unpersisted_thread(
        &self,
        app: &HostContext,
        connection: &CodexConnection,
        session_id: &str,
        old_thread_id: &str,
        model: &str,
        cwd: &str,
        approval_policy: &str,
        sandbox_mode: &str,
    ) -> Result<String, String> {
        log_codex(
            app,
            session_id,
            format!(
                "empty thread has no rollout after app-server restart; creating replacement oldThread={old_thread_id}"
            ),
        );
        let response = connection.request_logged(
            app,
            session_id,
            "thread/start",
            build_thread_start_params(model, cwd, approval_policy, sandbox_mode),
            REQUEST_TIMEOUT,
        )?;
        let new_thread_id = response
            .get("thread")
            .and_then(|value| value.get("id"))
            .and_then(Value::as_str)
            .or_else(|| response.get("threadId").and_then(Value::as_str))
            .ok_or_else(|| {
                "codex app-server replacement thread/start returned no thread id".to_string()
            })?
            .to_string();

        let meta = {
            let mut sessions = self.inner.sessions.lock().expect("codex sessions lock");
            let session = sessions
                .get_mut(session_id)
                .ok_or_else(|| "Codex session not started".to_string())?;
            if session.thread_id.as_deref() != Some(old_thread_id) {
                return Err("Codex thread changed while replacing an empty thread".to_string());
            }
            session.thread_id = Some(new_thread_id.clone());
            session.thread_has_started_turn = false;
            session.metadata()
        };
        self.remove_thread_owner_if_session(old_thread_id, session_id);
        self.inner
            .thread_to_session
            .lock()
            .expect("codex thread map lock")
            .insert(new_thread_id.clone(), session_id.to_string());
        emit(app, "claude:status", session_id, "meta", meta);
        log_codex(
            app,
            session_id,
            format!(
                "replacement thread/start ok oldThread={old_thread_id} newThread={new_thread_id}"
            ),
        );
        Ok(new_thread_id)
    }

    fn session_id_for_notification(&self, params: &Value) -> Option<String> {
        if let Some(thread_id) = thread_id_from_params(params) {
            if let Some(session_id) = self
                .inner
                .thread_to_session
                .lock()
                .expect("codex thread map lock")
                .get(&thread_id)
                .cloned()
            {
                return Some(session_id);
            }
        }
        let sessions = self.inner.sessions.lock().expect("codex sessions lock");
        if sessions.len() != 1 {
            return None;
        }
        let (id, session) = sessions.iter().next()?;
        if session.persistent_running() {
            // An unrelated thread/started notification must not retarget a
            // live Steer or the host watchdog through the single-tab fallback.
            let thread = thread_id_from_params(params)
                .or_else(|| params["thread"]["id"].as_str().map(str::to_owned));
            if thread.is_some() && thread != session.thread_id {
                return None;
            }
        }
        Some(id.clone())
    }

    fn stale_turn_notification(
        &self,
        session_id: &str,
        method: &str,
        params: &Value,
    ) -> Option<(String, Option<String>)> {
        let turn_id = turn_id_from_params(params)?;
        let sessions = self.inner.sessions.lock().expect("codex sessions lock");
        let session = sessions.get(session_id)?;
        if turn_is_stale_for_session(session, method, &turn_id) {
            return Some((turn_id, session.active_turn_id.clone()));
        }
        None
    }

    fn update_stale_turn_warning_message(
        &self,
        session_id: &str,
        turn_id: &str,
        method: &str,
    ) -> Option<Value> {
        let mut sessions = self.inner.sessions.lock().expect("codex sessions lock");
        let session = sessions.get_mut(session_id)?;
        let first_event = remember_warned_stale_turn(session, turn_id);
        let count = session
            .stale_turn_event_counts
            .entry(turn_id.to_string())
            .and_modify(|count| *count = count.saturating_add(1))
            .or_insert(1);
        let count = *count;
        let message_id = format!("sys-stale-turn-{turn_id}");
        let existing_timestamp = session
            .messages
            .iter()
            .find(|message| message.get("id").and_then(Value::as_str) == Some(&message_id))
            .and_then(|message| message.get("timestamp"))
            .cloned();
        let event_word = if count == 1 { "event" } else { "events" };
        let mut message = make_system_message(
            session_id,
            format!(
                "BAT ignored {count} late {event_word} from an older Codex turn. The older turn may still be finishing or flushing buffered output."
            ),
        );
        message["id"] = json!(message_id);
        message["kind"] = json!("stale-turn-warning");
        message["staleTurnId"] = json!(turn_id);
        message["staleEventCount"] = json!(count);
        message["lastStaleEvent"] = json!(method);
        if let Some(timestamp) = existing_timestamp {
            message["timestamp"] = timestamp;
        }
        if let Some(existing) = session
            .messages
            .iter_mut()
            .find(|item| item.get("id").and_then(Value::as_str) == Some(&message_id))
        {
            *existing = message.clone();
        } else {
            push_session_item(session, message.clone());
        }

        // Streaming deltas can arrive hundreds of times per second. Update the
        // visible aggregate at exponential milestones and always on terminal
        // events, while retaining the exact count in session history.
        let terminal_event = matches!(method, "turn/completed" | "error");
        (first_event || count.is_power_of_two() || terminal_event).then_some(message)
    }

    fn take_thread_ownership(
        &self,
        app: &HostContext,
        thread_id: &str,
        owner_session_id: &str,
    ) -> Result<Vec<String>, BridgeError> {
        self.claim_thread(app, thread_id, owner_session_id, None)
    }

    fn claim_thread(
        &self,
        app: &HostContext,
        thread_id: &str,
        owner_session_id: &str,
        resumed: Option<CodexSession>,
    ) -> Result<Vec<String>, BridgeError> {
        let mut status_updates: Vec<(String, Value)> = Vec::new();
        let mut remote_turns_to_interrupt: Vec<String> = Vec::new();
        let mut ownership_logs: Vec<String> = Vec::new();

        {
            let mut sessions = self.inner.sessions.lock().expect("codex sessions lock");
            if sessions.iter().any(|(id, s)| id != owner_session_id
                && s.thread_id.as_deref() == Some(thread_id) && s.persistent_running()) {
                return Err(bridge_error("Persistent work is running. Reopen the original panel to follow or steer it."));
            }
            // A resume can race a turn started in another panel during the
            // thread/resume RPC. Install its snapshot only after winning ownership.
            if let Some(session) = resumed {
                sessions.insert(owner_session_id.to_owned(), session);
            }
            let mut owner_ignored_turns: Vec<String> = Vec::new();

            for (session_id, session) in sessions.iter_mut() {
                if session_id == owner_session_id {
                    continue;
                }
                if session.thread_id.as_deref() != Some(thread_id) {
                    continue;
                }

                let was_active = session.is_running
                    || session.is_resting
                    || session.abort_requested
                    || session.active_turn_id.is_some()
                    || session.active_turn_key.is_some()
                    || session.runtime_status.is_some()
                    || session.runtime_message.is_some();

                if let Some(turn_id) = session.active_turn_id.clone() {
                    remember_ignored_turn(session, turn_id.clone());
                    if !owner_ignored_turns.iter().any(|id| id == &turn_id) {
                        owner_ignored_turns.push(turn_id.clone());
                    }
                    if !remote_turns_to_interrupt.iter().any(|id| id == &turn_id) {
                        remote_turns_to_interrupt.push(turn_id.clone());
                    }
                    ownership_logs.push(format!(
                        "thread ownership transferred thread={thread_id} from session={session_id} activeTurn={turn_id}"
                    ));
                } else if let Some(turn_key) = session.active_turn_key.clone() {
                    remember_ignored_turn(session, turn_key.clone());
                    if !owner_ignored_turns.iter().any(|id| id == &turn_key) {
                        owner_ignored_turns.push(turn_key);
                    }
                }

                session.is_running = false;
                session.is_resting = false;
                session.abort_requested = false;
                session.active_turn_id = None;
                session.active_turn_key = None;
                session.active_turn_started = false;
                let had_runtime_status = clear_runtime_status_if_set(session);

                if was_active || had_runtime_status {
                    status_updates.push((session_id.clone(), session.metadata()));
                }
            }

            if let Some(owner) = sessions.get_mut(owner_session_id) {
                owner.thread_id = Some(thread_id.to_string());
                for turn_id in owner_ignored_turns {
                    remember_ignored_turn(owner, turn_id);
                }
            }
            self.inner.thread_to_session.lock().expect("codex thread map lock")
                .insert(thread_id.to_string(), owner_session_id.to_string());
        }

        for (session_id, metadata) in status_updates {
            emit(app, "claude:status", &session_id, "meta", metadata);
        }
        for message in ownership_logs {
            log_codex(app, owner_session_id, message);
        }

        Ok(remote_turns_to_interrupt)
    }

    fn turn_operation_lock(&self, session_id: &str) -> Arc<Mutex<()>> {
        let mut locks = self
            .inner
            .turn_operation_locks
            .lock()
            .expect("codex turn operation locks");
        locks
            .entry(session_id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    fn local_turn_state(&self, session_id: &str, turn_id: &str) -> LocalTurnState {
        let sessions = self.inner.sessions.lock().expect("codex sessions lock");
        let Some(session) = sessions.get(session_id) else {
            return LocalTurnState::Finished;
        };
        if !session.is_running {
            return LocalTurnState::Finished;
        }
        match session.active_turn_id.as_deref() {
            Some(active_turn_id) if active_turn_id == turn_id => {
                if session.active_turn_started {
                    LocalTurnState::Started
                } else {
                    LocalTurnState::PendingStart
                }
            }
            Some(active_turn_id) => LocalTurnState::Different(active_turn_id.to_string()),
            None => LocalTurnState::PendingStart,
        }
    }

    fn wait_for_pending_turn_start(
        &self,
        session_id: &str,
        turn_id: &str,
    ) -> Result<LocalTurnState, String> {
        let started = Instant::now();
        loop {
            let state = self.local_turn_state(session_id, turn_id);
            if state != LocalTurnState::PendingStart {
                return Ok(state);
            }
            if started.elapsed() >= PENDING_TURN_INTERRUPT_TIMEOUT {
                return Err(format!(
                    "timed out waiting for Codex turn {turn_id} to become interruptible"
                ));
            }
            std::thread::sleep(PENDING_TURN_POLL_INTERVAL);
        }
    }

    fn wait_for_active_turn_id(&self, session_id: &str) -> Result<Option<String>, String> {
        let started = Instant::now();
        loop {
            let state = {
                let sessions = self.inner.sessions.lock().expect("codex sessions lock");
                let Some(session) = sessions.get(session_id) else {
                    return Ok(None);
                };
                if let Some(turn_id) = session.active_turn_id.clone() {
                    return Ok(Some(turn_id));
                }
                session.is_running
            };
            if !state {
                return Ok(None);
            }
            if started.elapsed() >= PENDING_TURN_INTERRUPT_TIMEOUT {
                return Err("timed out waiting for Codex to return an active turn id".to_string());
            }
            std::thread::sleep(PENDING_TURN_POLL_INTERVAL);
        }
    }

    fn interrupt_turn_for_replacement(
        &self,
        app: &HostContext,
        connection: &CodexConnection,
        session_id: &str,
        thread_id: &str,
        turn_id: &str,
    ) -> Result<TurnInterruptResolution, String> {
        let mut turns_to_ignore = vec![turn_id.to_string()];
        let mut turn_to_interrupt = turn_id.to_string();
        let mut retried_found_turn = false;
        let mut retried_started_turn = 0_u8;

        loop {
            match connection.request_logged(
                app,
                session_id,
                "turn/interrupt",
                json!({ "threadId": thread_id, "turnId": turn_to_interrupt.clone() }),
                REQUEST_TIMEOUT,
            ) {
                Ok(_) => {
                    log_codex(
                        app,
                        session_id,
                        format!("replacement turn/interrupt ok turn={turn_to_interrupt}"),
                    );
                    return Ok(TurnInterruptResolution {
                        ignored_turn_ids: turns_to_ignore,
                        interrupted_turn_id: Some(turn_to_interrupt),
                    });
                }
                Err(err) => {
                    if !retried_found_turn {
                        if let Some(found_turn_id) = found_active_turn_from_interrupt_error(&err) {
                            if found_turn_id != turn_to_interrupt {
                                log_codex(
                                    app,
                                    session_id,
                                    format!(
                                        "replacement turn/interrupt found active turn mismatch; retrying found turn={found_turn_id}"
                                    ),
                                );
                                turns_to_ignore.push(found_turn_id.clone());
                                turn_to_interrupt = found_turn_id;
                                retried_found_turn = true;
                                continue;
                            }
                        }
                    }
                    if is_no_active_turn_interrupt_error(&err) {
                        match self.local_turn_state(session_id, &turn_to_interrupt) {
                            LocalTurnState::PendingStart => {
                                log_codex(
                                    app,
                                    session_id,
                                    format!(
                                        "turn/interrupt found pending turn; waiting for turn/started turn={turn_to_interrupt}"
                                    ),
                                );
                                match self
                                    .wait_for_pending_turn_start(session_id, &turn_to_interrupt)?
                                {
                                    LocalTurnState::Started => continue,
                                    LocalTurnState::Finished => {
                                        return Ok(TurnInterruptResolution {
                                            ignored_turn_ids: turns_to_ignore,
                                            interrupted_turn_id: None,
                                        });
                                    }
                                    LocalTurnState::Different(active_turn_id) => {
                                        return Err(format!(
                                            "Codex active turn changed from {turn_to_interrupt} to {active_turn_id} while waiting to interrupt"
                                        ));
                                    }
                                    LocalTurnState::PendingStart => {
                                        unreachable!("pending turn wait must resolve or time out")
                                    }
                                }
                            }
                            LocalTurnState::Started if retried_started_turn < 3 => {
                                retried_started_turn += 1;
                                std::thread::sleep(Duration::from_millis(50));
                                continue;
                            }
                            LocalTurnState::Started => {
                                return Err(format!(
                                    "Codex reported no active turn after turn/started for {turn_to_interrupt}"
                                ));
                            }
                            LocalTurnState::Finished => {
                                log_codex(
                                    app,
                                    session_id,
                                    format!(
                                        "turn/interrupt found no active remote turn after local completion turn={turn_to_interrupt}"
                                    ),
                                );
                                return Ok(TurnInterruptResolution {
                                    ignored_turn_ids: turns_to_ignore,
                                    interrupted_turn_id: None,
                                });
                            }
                            LocalTurnState::Different(active_turn_id) => {
                                return Err(format!(
                                    "Codex active turn changed from {turn_to_interrupt} to {active_turn_id} before interrupt"
                                ));
                            }
                        }
                    }
                    return Err(err);
                }
            }
        }
    }

    fn remove_thread_owner_if_session(&self, thread_id: &str, session_id: &str) {
        let mut thread_map = self
            .inner
            .thread_to_session
            .lock()
            .expect("codex thread map lock");
        if thread_map
            .get(thread_id)
            .map(|owner| owner == session_id)
            .unwrap_or(false)
        {
            thread_map.remove(thread_id);
        }
    }

    // Read the account-level 5h/weekly rate-limit snapshot over the EXISTING
    // shared connection (one app-server process, one active account — so one
    // poll covers every session/window). Returns None when codex isn't in use:
    // we never spawn an app-server just to read usage.
    pub fn fetch_account_rate_limits(&self, app: &HostContext) -> Option<Value> {
        let connection = self.live_connection().or_else(|| {
            let runtimes = self.inner.session_runtimes.lock().ok()?.values().cloned().collect::<Vec<_>>();
            runtimes.into_iter().find_map(|runtime|
                Self { inner: self.inner.clone(), runtime: Some(runtime) }.live_connection())
        })?;
        connection
            .request_logged(
                app,
                "usage",
                "account/rateLimits/read",
                json!({}),
                Duration::from_secs(15),
            )
            .ok()
    }

    fn clear_connection_if_pid(&self, pid: u32) -> bool {
        let Ok(mut guard) = self.connection_slot().lock() else {
            return false;
        };
        let should_clear = guard
            .as_ref()
            .map(|connection| connection.pid == pid)
            .unwrap_or(false);
        if should_clear {
            *guard = None;
        }
        should_clear
    }

    fn ensure_connection(&self, app: &HostContext) -> Result<Arc<CodexConnection>, String> {
        let _spawn_guard = self.spawn_lock().lock().map_err(|_| "codex spawn lock poisoned")?;
        let (active_changed, current_auth_id) =
            self.sync_unified_active_from_shared(app, "ensure-connection")?;
        if active_changed {
            self.drop_connection(app, "sync-active-changed");
        }

        let resolved_identity = resolve_codex_binary(app).identity();
        match self.reuse_or_recycle_connection(
            codex_unified_enabled(app),
            &current_auth_id,
            &resolved_identity,
        )? {
            ConnectionReuse::Reuse {
                existing,
                stale_binary,
            } => {
                if stale_binary {
                    log_codex_global(
                        app,
                        format!(
                            "ensure_connection reuse pid={} with stale binary [{}] (now resolves [{}]); turn in flight, recycling deferred",
                            existing.pid, existing.binary_identity, resolved_identity
                        ),
                    );
                } else {
                    log_codex_global(
                        app,
                        format!("ensure_connection reuse existing pid={}", existing.pid),
                    );
                }
                self.touch_connection_activity();
                self.ensure_idle_reaper(app);
                return Ok(existing);
            }
            ConnectionReuse::Recycled(recycled) => {
                match recycled.reason {
                    RecycleReason::AuthMismatch => log_codex_global(
                        app,
                        format!(
                            "ensure_connection dropping pid={} auth changed from {} to {}",
                            recycled.pid,
                            recycled.auth_account_id.as_deref().unwrap_or("none"),
                            current_auth_id.as_deref().unwrap_or("none")
                        ),
                    ),
                    RecycleReason::BinaryChanged => log_codex_global(
                        app,
                        format!(
                            "ensure_connection dropping pid={} binary changed [{}] -> [{}]",
                            recycled.pid, recycled.binary_identity, resolved_identity
                        ),
                    ),
                }
                log_codex_global(
                    app,
                    format!(
                        "drop_connection reason={} pid={} action=kill-and-wait",
                        recycled.reason.as_str(),
                        recycled.pid
                    ),
                );
            }
            ConnectionReuse::Missing => {}
        }

        let (spawn_auth_id, spawn_auth_summary) = if codex_unified_enabled(app) {
            if let Some(shared) = shared_home(app) {
                (
                    Self::shared_auth_account_id(&shared),
                    Some(Self::auth_debug_summary(&shared)),
                )
            } else {
                (None, None)
            }
        } else {
            (None, None)
        };
        log_codex_global(
            app,
            format!(
                "ensure_connection spawning codex app-server spawnAuthId={} spawnAuth=[{}]",
                spawn_auth_id.as_deref().unwrap_or("none"),
                spawn_auth_summary.as_deref().unwrap_or("non-unified")
            ),
        );
        ensure_codex_home_writable(app)?;
        let binary_identity = resolve_codex_binary(app).identity();
        let mut child = build_codex_command(app)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .map_err(|err| format!("failed to start codex app-server: {err}"))?;
        let pid = child.id();
        log_codex_global(
            app,
            format!("codex app-server spawned pid={pid} binary=[{binary_identity}]"),
        );
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "codex app-server stdin unavailable".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "codex app-server stdout unavailable".to_string())?;
        let pending = Arc::new(PendingTable::default());
        let connection = Arc::new(CodexConnection {
            stdin: Mutex::new(stdin),
            next_id: AtomicU64::new(0),
            pending: pending.clone(),
            child: Mutex::new(child),
            pid,
            auth_account_id: spawn_auth_id,
            binary_identity,
        });

        let app_for_reader = app.clone();
        let state_for_reader = self.clone();
        let connection_for_reader = Arc::downgrade(&connection);
        std::thread::spawn(move || {
            log_codex_global(&app_for_reader, format!("reader started pid={pid}"));
            for line in BufReader::new(stdout).lines() {
                match line {
                    Ok(line) if !line.trim().is_empty() => {
                        if let Ok(message) = serde_json::from_str::<Value>(&line) {
                            handle_server_message(
                                &app_for_reader,
                                &state_for_reader,
                                &pending,
                                &connection_for_reader,
                                message,
                            );
                        } else {
                            log_codex_global(
                                &app_for_reader,
                                format!("reader non-json line pid={pid} bytes={}", line.len()),
                            );
                        }
                    }
                    Ok(_) => {}
                    Err(err) => {
                        log_codex_global(
                            &app_for_reader,
                            format!("reader failed pid={pid} error={err}"),
                        );
                        break;
                    }
                }
            }
            for tx in pending.drain_all() {
                let _ = tx.send(Err("codex app-server exited".to_string()));
            }
            state_for_reader.cancel_dead_pending_approvals(&app_for_reader);
            let cleared = state_for_reader.clear_connection_if_pid(pid);
            log_codex_global(
                &app_for_reader,
                format!("reader exited pid={pid} clearedConnection={cleared}"),
            );
        });

        {
            let mut guard = self.connection_slot()
                .lock()
                .map_err(|_| "codex connection lock poisoned")?;
            *guard = Some(connection.clone());
        }

        if let Err(err) = connection.request_logged(
            app,
            "init",
            "initialize",
            json!({
                "clientInfo": {
                    "name": "better_agent_terminal",
                    "title": "Better Agent Terminal",
                    "version": app.version()
                },
                "capabilities": { "experimentalApi": true }
            }),
            REQUEST_TIMEOUT,
        ) {
            let cleared = self.clear_connection_if_pid(pid);
            log_codex_global(
                app,
                format!("initialize failed pid={pid} clearedConnection={cleared} error={err}"),
            );
            return Err(err);
        }
        log_codex_global(app, format!("initialize ok pid={pid}"));
        if let Err(err) = connection.notify("initialized", json!({})) {
            let cleared = self.clear_connection_if_pid(pid);
            log_codex_global(
                app,
                format!(
                    "initialized notification failed pid={pid} clearedConnection={cleared} error={err}"
                ),
            );
            return Err(err);
        }
        log_codex_global(app, format!("initialized notification sent pid={pid}"));
        self.touch_connection_activity();
        self.ensure_idle_reaper(app);
        Ok(connection)
    }

    pub fn start_session(
        &self,
        app: &HostContext,
        session_id: String,
        options: Option<Value>,
    ) -> Result<Value, BridgeError> {
        let operation_lock = self.turn_operation_lock(&session_id);
        let guard = operation_lock.lock()
            .map_err(|_| bridge_error("Codex turn operation lock poisoned"))?;
        if let Some(existing) = self.attach_existing_session(app, &session_id) {
            return Ok(existing);
        }
        let options = options.unwrap_or(Value::Null);
        let cwd = effective_cwd(&options, "startSession")?;
        let model = options
            .get("model")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(DEFAULT_CODEX_MODEL)
            .to_string();
        let sandbox_mode =
            normalize_sandbox(options.get("codexSandboxMode").and_then(Value::as_str));
        let approval_policy =
            normalize_approval(options.get("codexApprovalPolicy").and_then(Value::as_str));
        let effort = normalize_effort(options.get("effort").and_then(Value::as_str));
        log_codex(
            app,
            &session_id,
            format!(
                "start_session requested cwd={cwd} model={model} effort={effort} sandbox={sandbox_mode} approval={approval_policy}"
            ),
        );
        let session = CodexSession {
            session_id: session_id.clone(),
            thread_id: None,
            thread_has_started_turn: false,
            cwd: cwd.clone(),
            model: model.clone(),
            sandbox_mode: sandbox_mode.clone(),
            approval_policy: approval_policy.clone(),
            effort,
            fast_mode: false,
            fast_mode_epoch: 0,
            turn_fast_mode: false,
            turn_blue_model: None,
            persistent: Default::default(),
            fast_mode_data_dir: app.data_dir_opt(),
            context_window: codex_context_window_for_model(&model),
            start_time: Instant::now(),
            active_turn_id: None,
            active_turn_key: None,
            active_turn_started: false,
            assistant_text: String::new(),
            thinking_text: String::new(),
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            last_input_tokens: 0,
            last_output_tokens: 0,
            last_cache_read_tokens: 0,
            num_turns: 0,
            last_turn_started_at: None,
            last_turn_first_token_ms: None,
            last_turn_duration_ms: None,
            messages: Vec::new(),
            remote_history: Default::default(),
            temporary_image_paths: Vec::new(),
            command_outputs: HashMap::new(),
            command_output_last_emit: HashMap::new(),
            runtime_status: None,
            runtime_message: None,
            runtime_status_started_at: None,
            is_running: false,
            is_resting: false,
            abort_requested: false,
            ignored_turn_ids: Vec::new(),
            warned_stale_turn_ids: Vec::new(),
            stale_turn_event_counts: HashMap::new(),
        };
        self.inner
            .sessions
            .lock()
            .expect("codex sessions lock")
            .insert(session_id.clone(), session);

        let connection = self.ensure_session_connection(app, &session_id).map_err(|err| {
            self.inner
                .sessions
                .lock()
                .expect("codex sessions lock")
                .remove(&session_id);
            bridge_error(err)
        })?;
        let response = connection
            .request_logged(
                app,
                &session_id,
                "thread/start",
                build_thread_start_params(&model, &cwd, &approval_policy, &sandbox_mode),
                REQUEST_TIMEOUT,
            )
            .map_err(|err| {
                self.inner
                    .sessions
                    .lock()
                    .expect("codex sessions lock")
                    .remove(&session_id);
                bridge_error(err)
            })?;
        let thread_id = response
            .get("thread")
            .and_then(|v| v.get("id"))
            .and_then(Value::as_str)
            .or_else(|| response.get("threadId").and_then(Value::as_str))
            .ok_or_else(|| bridge_error("codex app-server thread/start returned no thread id"))?
            .to_string();
        log_codex(
            app,
            &session_id,
            format!("start_session thread/start ok thread={thread_id}"),
        );

        {
            let mut sessions = self.inner.sessions.lock().expect("codex sessions lock");
            if let Some(session) = sessions.get_mut(&session_id) {
                session.thread_id = Some(thread_id.clone());
                let msg = make_system_message(
                    &session_id,
                    format!(
                        "Codex session started (sandbox: {}, approval: {})",
                        session.sandbox_mode, session.approval_policy
                    ),
                );
                push_session_item(session, msg.clone());
                emit(app, "claude:message", &session_id, "message", msg);
                emit(
                    app,
                    "claude:status",
                    &session_id,
                    "meta",
                    session.metadata(),
                );
                if let Some(payload) = worktree_payload(&options) {
                    emit(app, "claude:worktree-info", &session_id, "payload", payload);
                }
            }
        }
        self.take_thread_ownership(app, &thread_id, &session_id)?;
        // send_message takes the same operation lock.
        drop(guard);

        if let Some(prompt) = options.get("prompt").and_then(Value::as_str) {
            if !prompt.trim().is_empty() {
                self.send_message(app, session_id.clone(), prompt.to_string(), Vec::new(), Vec::new())?;
            }
        }
        Ok(json!({ "ok": true, "sessionId": session_id, "sdkSessionId": thread_id }))
    }

    fn attach_existing_session(&self, app: &HostContext, session_id: &str) -> Option<Value> {
        let (thread_id, meta, messages) = {
            let sessions = self.inner.sessions.lock().expect("codex sessions lock");
            let session = sessions.get(session_id)?;
            (session.thread_id.clone(), session.metadata(), session.messages.clone())
        };
        emit(app, "claude:history", session_id, "items", Value::Array(messages));
        emit(app, "claude:status", session_id, "meta", meta);
        Some(json!({ "ok": true, "sessionId": session_id,
            "sdkSessionId": thread_id, "alreadyLive": true }))
    }

    /// Reopening a client view reads the host-owned thread and its settings.
    /// A stale client must never select a different thread for a live session.
    pub fn client_resume(
        &self,
        app: &HostContext,
        session_id: String,
        sdk_session_id: String,
        options: Option<Value>,
    ) -> Result<Value, BridgeError> {
        let operation_lock = self.turn_operation_lock(&session_id);
        let _guard = operation_lock.lock()
            .map_err(|_| bridge_error("Codex turn operation lock poisoned"))?;
        if let Some(existing) = self.attach_existing_session(app, &session_id) {
            return Ok(existing);
        }
        self.resume_session_locked(app, session_id, sdk_session_id, options)
    }

    pub fn inject_context(
        &self,
        app: &HostContext,
        session_id: String,
        context_markdown: String,
    ) -> Result<Value, BridgeError> {
        let item = codex_context_transfer_item(&context_markdown).map_err(bridge_error)?;
        let turn_operation_lock = self.turn_operation_lock(&session_id);
        let _turn_operation_guard = turn_operation_lock
            .lock()
            .map_err(|_| bridge_error("Codex turn operation lock poisoned"))?;
        let thread_id = {
            let sessions = self.inner.sessions.lock().expect("codex sessions lock");
            let session = sessions
                .get(&session_id)
                .ok_or_else(|| bridge_error("Codex session not started"))?;
            if session.is_running {
                return Err(bridge_error(
                    "Cannot inject transferred context while a Codex turn is running",
                ));
            }
            session
                .thread_id
                .clone()
                .ok_or_else(|| bridge_error("Codex thread not started"))?
        };

        log_codex(
            app,
            &session_id,
            format!(
                "inject_context requested thread={} bytes={}",
                thread_id,
                context_markdown.len()
            ),
        );
        let connection = self.ensure_session_connection(app, &session_id).map_err(bridge_error)?;
        connection
            .request_logged(
                app,
                &session_id,
                "thread/inject_items",
                json!({ "threadId": thread_id, "items": [item] }),
                REQUEST_TIMEOUT,
            )
            .map_err(bridge_error)?;
        self.touch_connection_activity();

        let message = json!({
            "id": format!("context-transfer-{}", now_millis()),
            "sessionId": session_id,
            "role": "assistant",
            "content": context_markdown.trim(),
            "timestamp": now_millis(),
        });
        {
            let mut sessions = self.inner.sessions.lock().expect("codex sessions lock");
            let session = sessions
                .get_mut(&session_id)
                .ok_or_else(|| bridge_error("Codex session stopped during context transfer"))?;
            session.thread_has_started_turn = true;
            push_session_item(session, message.clone());
        }
        emit(app, "claude:message", &session_id, "message", message);
        log_codex(app, &session_id, "inject_context complete");
        Ok(json!({ "ok": true, "sessionId": session_id, "sdkSessionId": thread_id }))
    }

    pub fn resume_session(
        &self,
        app: &HostContext,
        session_id: String,
        sdk_session_id: String,
        options: Option<Value>,
    ) -> Result<Value, BridgeError> {
        let operation_lock = self.turn_operation_lock(&session_id);
        let _guard = operation_lock.lock()
            .map_err(|_| bridge_error("Codex turn operation lock poisoned"))?;
        self.resume_session_locked(app, session_id, sdk_session_id, options)
    }

    fn resume_session_locked(
        &self,
        app: &HostContext,
        session_id: String,
        sdk_session_id: String,
        options: Option<Value>,
    ) -> Result<Value, BridgeError> {
        // Reconnecting must not reconfigure a live thread or interrupt another
        // panel's work. Reuse the original owner and its in-flight snapshot.
        let reattach = {
            let sessions = self.inner.sessions.lock().expect("codex sessions lock");
            if sessions.iter().any(|(id, s)| s.persistent_running()
                && (id == &session_id) != (s.thread_id.as_ref() == Some(&sdk_session_id))) {
                return Err(bridge_error("Persistent work is running. Reopen the original panel to follow or steer it."));
            }
            sessions.get(&session_id).is_some_and(CodexSession::persistent_running)
        };
        if reattach {
            return self.attach_existing_session(app, &session_id)
                .ok_or_else(|| bridge_error("Session closed while reconnecting"));
        }
        let options = options.unwrap_or(Value::Null);
        let cwd = effective_cwd(&options, "resumeSession")?;
        let model = options
            .get("model")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(DEFAULT_CODEX_MODEL)
            .to_string();
        let sandbox_mode =
            normalize_sandbox(options.get("codexSandboxMode").and_then(Value::as_str));
        let approval_policy =
            normalize_approval(options.get("codexApprovalPolicy").and_then(Value::as_str));
        log_codex(
            app,
            &session_id,
            format!(
                "resume_session requested thread={} cwd={cwd} model={model} sandbox={sandbox_mode} approval={approval_policy}",
                sdk_session_id
            ),
        );
        let connection = self.ensure_session_connection(app, &session_id).map_err(bridge_error)?;
        emit(
            app,
            "claude:resume-loading",
            &session_id,
            "loading",
            json!(true),
        );
        let response = connection.request_logged(
            app,
            &session_id,
            "thread/resume",
            json!({
                "threadId": sdk_session_id,
                "model": model,
                "cwd": cwd,
                "approvalPolicy": approval_policy,
                "sandbox": app_server_sandbox(&sandbox_mode),
                "serviceName": "better_agent_terminal",
            }),
            REQUEST_TIMEOUT,
        );
        if let Err(err) = response {
            emit(
                app,
                "claude:resume-loading",
                &session_id,
                "loading",
                json!(false),
            );
            return Err(bridge_error(err));
        }

        let context_window = codex_context_window_for_model(&model);
        let session = CodexSession {
            session_id: session_id.clone(),
            thread_id: Some(sdk_session_id.clone()),
            // A successful thread/resume proves this thread has persisted
            // state; never silently replace it if a later resume fails.
            thread_has_started_turn: true,
            cwd,
            model,
            sandbox_mode,
            approval_policy,
            effort: normalize_effort(options.get("effort").and_then(Value::as_str)),
            fast_mode: false,
            fast_mode_epoch: 0,
            turn_fast_mode: false,
            turn_blue_model: None,
            persistent: Default::default(),
            fast_mode_data_dir: app.data_dir_opt(),
            context_window,
            start_time: Instant::now(),
            active_turn_id: None,
            active_turn_key: None,
            active_turn_started: false,
            assistant_text: String::new(),
            thinking_text: String::new(),
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            last_input_tokens: 0,
            last_output_tokens: 0,
            last_cache_read_tokens: 0,
            num_turns: 0,
            last_turn_started_at: None,
            last_turn_first_token_ms: None,
            last_turn_duration_ms: None,
            messages: Vec::new(),
            remote_history: Default::default(),
            temporary_image_paths: Vec::new(),
            command_outputs: HashMap::new(),
            command_output_last_emit: HashMap::new(),
            runtime_status: None,
            runtime_message: None,
            runtime_status_started_at: None,
            is_running: false,
            is_resting: false,
            abort_requested: false,
            ignored_turn_ids: Vec::new(),
            warned_stale_turn_ids: Vec::new(),
            stale_turn_event_counts: HashMap::new(),
        };
        let takeover_turns = match self.claim_thread(app, &sdk_session_id, &session_id, Some(session.clone())) {
            Ok(turns) => turns,
            Err(error) => {
                emit(app, "claude:resume-loading", &session_id, "loading", json!(false));
                return Err(error);
            }
        };
        let mut takeover_turns_to_remember: Vec<String> = Vec::new();
        for turn_id in takeover_turns {
            match self.interrupt_turn_for_replacement(
                app,
                &connection,
                &session_id,
                &sdk_session_id,
                &turn_id,
            ) {
                Ok(resolution) => {
                    takeover_turns_to_remember.extend(resolution.ignored_turn_ids)
                }
                Err(err) => log_codex(
                    app,
                    &session_id,
                    format!(
                        "thread takeover turn/interrupt failed during resume; continuing thread={sdk_session_id} turn={turn_id} error={err}"
                    ),
                ),
            }
        }
        if !takeover_turns_to_remember.is_empty() {
            let mut sessions = self.inner.sessions.lock().expect("codex sessions lock");
            if let Some(session) = sessions.get_mut(&session_id) {
                for turn_id in takeover_turns_to_remember {
                    remember_ignored_turn(session, turn_id);
                }
            }
        }
        emit(
            app,
            "claude:status",
            &session_id,
            "meta",
            session.metadata(),
        );
        if let Some(payload) = worktree_payload(&options) {
            emit(app, "claude:worktree-info", &session_id, "payload", payload);
        }
        let history_items = load_codex_history_items(app, &session_id, &sdk_session_id);
        log_codex(
            app,
            &session_id,
            format!(
                "resume_session thread/resume ok thread={} historyItems={}",
                sdk_session_id,
                history_items.len()
            ),
        );
        let split = history_items.len().saturating_sub(MSG_BUFFER_CAP);
        let history = crate::remote_history::History::default();
        history.append(&history_items[..split]);
        {
            let mut sessions = self.inner.sessions.lock().expect("codex sessions lock");
            if let Some(session) = sessions.get_mut(&session_id) {
                session.remote_history = history;
                session.messages = history_items[split..].to_vec();
            }
        }
        emit(
            app,
            "claude:history",
            &session_id,
            "items",
            Value::Array(history_items),
        );
        emit(
            app,
            "claude:resume-loading",
            &session_id,
            "loading",
            json!(false),
        );
        Ok(json!({ "ok": true, "sessionId": session_id, "sdkSessionId": sdk_session_id }))
    }

    pub fn send_message(
        &self,
        app: &HostContext,
        session_id: String,
        prompt: String,
        images: Vec<String>,
        audio_paths: Vec<String>,
    ) -> Result<Value, BridgeError> {
        let owner = self.for_session(&session_id);
        if self.inner.reloading_sessions.lock().expect("codex reload lock").contains(&session_id) {
            return Err(bridge_error("Session is reloading; wait before sending a message"));
        }
        let image_count = images.len();
        let prompt = turn_prompt(&prompt, &images, &audio_paths).to_owned();
        log_codex(
            app,
            &session_id,
            format!(
                "send_message requested promptLen={} images={}",
                prompt.len(),
                image_count
            ),
        );
        if prompt.is_empty() {
            log_codex(app, &session_id, "send_message rejected: empty prompt");
            return Ok(json!({ "ok": false, "error": "empty prompt" }));
        }
        let turn_operation_lock = self.turn_operation_lock(&session_id);
        let _turn_operation_guard = turn_operation_lock
            .lock()
            .map_err(|_| bridge_error("Codex turn operation lock poisoned"))?;
        if !owner.owns_session_runtime(&session_id)
            || self.inner.reloading_sessions.lock().expect("codex reload lock").contains(&session_id) {
            return Ok(json!({ "ok": false, "cancelled": true, "error": "Agent restarted; queued message cancelled" }));
        }
        if let Err(error) = validate_audio_paths(&audio_paths) {
            return Ok(json!({ "ok": false, "error": error }));
        }
        if self.inner.sessions.lock().expect("codex sessions lock").get(&session_id)
            .is_some_and(CodexSession::persistent_running) {
            return Ok(json!({"ok":false,"error":"Persistent turn is active. Use Steer or stop it first."}));
        }
        // Freeze the preference before thread/process startup can block. A
        // checkbox change during startup still belongs to the following turn.
        let (fast_mode, fast_mode_epoch) = {
            let mut sessions = self.inner.sessions.lock().expect("codex sessions lock");
            let session = sessions.get_mut(&session_id)
                .ok_or_else(|| bridge_error("Codex session not started"))?;
            session.turn_fast_mode = session.effective_fast_mode();
            (session.turn_fast_mode, session.fast_mode_epoch)
        };
        let (input, mut temp_image_paths) = match build_turn_input(&prompt, images, &audio_paths) {
            Ok(input) => input,
            Err(err) => {
                log_codex(
                    app,
                    &session_id,
                    format!("send_message build_turn_input failed: {err}"),
                );
                self.fail_turn(app, &session_id, err.clone());
                return Ok(json!({
                    "ok": false,
                    "error": err,
                    "errorEmitted": true
                }));
            }
        };
        if let Err(err) = self.ensure_thread_for_session(app, &session_id) {
            cleanup_temp_images(temp_image_paths);
            return Err(err);
        }
        let (
            thread_id,
            model,
            effort,
            cwd,
            approval_policy,
            sandbox_mode,
            interrupted_turn,
            thread_has_started_turn,
        ) = {
            let mut sessions = self.inner.sessions.lock().expect("codex sessions lock");
            let Some(session) = sessions.get_mut(&session_id) else {
                cleanup_temp_images(temp_image_paths);
                log_codex(
                    app,
                    &session_id,
                    "send_message rejected: session not started",
                );
                return Err(bridge_error("Codex session not started"));
            };
            log_codex(
                app,
                &session_id,
                format!(
                    "send_message session state is_running={} activeTurn={} thread={}",
                    session.is_running,
                    session.active_turn_id.as_deref().unwrap_or("none"),
                    session.thread_id.as_deref().unwrap_or("none")
                ),
            );
            // Check the actual turn model after startup, in case it changed
            // while the client was waiting for the thread to become ready.
            if let Err(error) = validate_audio_model(&session.model, &audio_paths) {
                cleanup_temp_images(temp_image_paths);
                return Ok(json!({ "ok": false, "error": error }));
            }
            let interrupted_turn = if let Some(turn_id) = session.active_turn_id.clone() {
                let Some(thread_id) = session.thread_id.clone() else {
                    cleanup_temp_images(temp_image_paths);
                    let message =
                        "Codex turn already running but no thread id is available to interrupt.";
                    log_codex(
                        app,
                        &session_id,
                        format!("send_message rejected: {message}"),
                    );
                    return Ok(json!({ "ok": false, "error": message }));
                };
                log_codex(
                    app,
                    &session_id,
                    format!("send_message replacing active turn={turn_id}"),
                );
                Some((thread_id, turn_id))
            } else if session.is_running {
                cleanup_temp_images(temp_image_paths);
                let message = "Codex turn is still starting; wait for it to become interruptible.";
                log_codex(
                    app,
                    &session_id,
                    format!("send_message rejected: {message}"),
                );
                return Ok(json!({ "ok": false, "error": message }));
            } else {
                None
            };
            let Some(session_thread_id) = session.thread_id.clone() else {
                cleanup_temp_images(temp_image_paths);
                return Err(bridge_error("Codex thread not started"));
            };
            (
                session_thread_id,
                session.model.clone(),
                session.turn_effort().to_owned(),
                session.cwd.clone(),
                session.approval_policy.clone(),
                session.sandbox_mode.clone(),
                interrupted_turn,
                session.thread_has_started_turn,
            )
        };
        let connection = match self.ensure_session_connection(app, &session_id) {
            Ok(connection) => connection,
            Err(err) => {
                cleanup_temp_images(temp_image_paths);
                return Err(bridge_error(err));
            }
        };
        // Query the connection that will run this turn, outside the session lock.
        // Blue can fall back to standard mode. Persistent requires explicit support.
        let persistent_catalog = if effort == "persistent" {
            match connection.model_catalog(app) {
                Ok(page) if persistent::models(&page).iter().any(|m| m == codex_base_model(&model)) => Some(page),
                _ => {
                    cleanup_temp_images(temp_image_paths);
                    return Ok(json!({"ok":false,"error":"Cannot confirm Persistent support on this host. Check the model and account or turn Persistent off."}));
                }
            }
        } else { None };
        let blue_mode = use_blue_for_turn(read_codex_settings(app).codex_blue_mode, &model, || {
            match &persistent_catalog {
                Some(page) => Ok(blue_models_from_catalog(page)),
                None => connection.blue_models(app),
            }
        });
        let takeover_turns = match self.take_thread_ownership(app, &thread_id, &session_id) {
            Ok(turns) => turns,
            Err(err) => {
                cleanup_temp_images(temp_image_paths);
                return Err(err);
            }
        };
        let mut turns_to_remember: Vec<String> = Vec::new();
        for turn_id in takeover_turns {
            match self.interrupt_turn_for_replacement(
                app,
                &connection,
                &session_id,
                &thread_id,
                &turn_id,
            ) {
                Ok(resolution) => turns_to_remember.extend(resolution.ignored_turn_ids),
                Err(err) => {
                    cleanup_temp_images(temp_image_paths);
                    log_codex(
                        app,
                        &session_id,
                        format!("thread takeover turn/interrupt failed before turn/start: {err}"),
                    );
                    return Ok(json!({
                        "ok": false,
                        "error": format!("Codex turn is still running and could not be interrupted: {err}")
                    }));
                }
            }
        }
        if let Some((interrupt_thread_id, interrupt_turn_id)) = interrupted_turn {
            match self.interrupt_turn_for_replacement(
                app,
                &connection,
                &session_id,
                &interrupt_thread_id,
                &interrupt_turn_id,
            ) {
                Ok(resolution) => turns_to_remember.extend(resolution.ignored_turn_ids),
                Err(err) => {
                    cleanup_temp_images(temp_image_paths);
                    log_codex(
                        app,
                        &session_id,
                        format!("replacement turn/interrupt failed before turn/start: {err}"),
                    );
                    return Ok(json!({
                        "ok": false,
                        "error": format!("Codex turn is still running and could not be interrupted: {err}")
                    }));
                }
            }
        }
        if !turns_to_remember.is_empty() {
            let mut sessions = self.inner.sessions.lock().expect("codex sessions lock");
            if let Some(session) = sessions.get_mut(&session_id) {
                for turn_id in turns_to_remember {
                    remember_ignored_turn(session, turn_id);
                }
            }
        }
        let (local_turn_key, watch) = {
            let mut sessions = self.inner.sessions.lock().expect("codex sessions lock");
            let Some(session) = sessions.get_mut(&session_id) else {
                cleanup_temp_images(temp_image_paths);
                log_codex(
                    app,
                    &session_id,
                    "send_message rejected after interrupt: session not found",
                );
                return Err(bridge_error("Codex session not started"));
            };
            let owns_thread = self.inner.thread_to_session.lock().expect("codex thread map lock")
                .get(&thread_id) == Some(&session_id);
            if !owns_thread || session.thread_id.as_ref() != Some(&thread_id)
                || session.turn_effort() != effort || session.model != model
            {
                cleanup_temp_images(temp_image_paths);
                return Ok(json!({"ok":false,"error":"Codex configuration changed. Please resend."}));
            }
            let watch = session.persistent.begin(
                session.input_tokens.saturating_add(session.output_tokens), session.thread_has_started_turn,
            );
            cleanup_session_temp_images(session);
            session.temporary_image_paths.append(&mut temp_image_paths);
            session.abort_requested = false;
            session.is_running = true;
            session.is_resting = false;
            session.active_turn_id = None;
            session.active_turn_started = false;
            session.turn_blue_model = blue_mode.then(|| model.clone());
            session.num_turns += 1;
            let local_turn_key = format!("local-{}-{}", session.session_id, session.num_turns);
            session.active_turn_key = Some(local_turn_key.clone());
            session.last_turn_started_at = Some(Instant::now());
            session.last_turn_first_token_ms = None;
            session.last_turn_duration_ms = None;
            session.assistant_text.clear();
            session.thinking_text.clear();
            session.command_outputs.clear();
            session.command_output_last_emit.clear();
            set_runtime_status(
                session,
                "waiting_for_api",
                "Still waiting for Codex API response.",
            );
            let msg = make_user_message(&session_id, &prompt, image_count, &audio_paths);
            push_session_item(session, msg.clone());
            emit(app, "claude:message", &session_id, "message", msg);
            emit(
                app,
                "claude:status",
                &session_id,
                "meta",
                session.metadata(),
            );
            (local_turn_key, watch)
        };
        if let Some(started) = watch {
            self.watch_limits(app, &session_id, started);
        }
        // Keep the turn's tier through retries. A new preference affects the
        // next turn, while host policy revocation still applies immediately.
        let turn_params = |thread: &str, input: Value| {
            let (allowed, epoch) = crate::commands::settings::fast_mode_policy(app.data_dir_opt().as_deref());
            let mut params = build_turn_start_params(
                thread, input, &model, &effort, &approval_policy, &sandbox_mode,
                fast_mode && allowed && fast_mode_epoch == epoch,
            );
            apply_blue_mode(&mut params, blue_mode);
            params
        };
        log_codex(
            app,
            &session_id,
            format!(
                "turn/start request thread={} model={} effort={}",
                thread_id, model, effort
            ),
        );
        let response = match connection.request_logged(
            app,
            &session_id,
            "turn/start",
            turn_params(&thread_id, input.clone()),
            TURN_START_TIMEOUT,
        ) {
            Ok(response) => response,
            Err(err) => {
                log_codex(app, &session_id, format!("turn/start failed: {err}"));
                if is_thread_not_found_error(&err) {
                    log_codex(
                        app,
                        &session_id,
                        format!("thread not found; attempting thread/resume thread={thread_id}"),
                    );
                    {
                        let mut sessions = self.inner.sessions.lock().expect("codex sessions lock");
                        if let Some(session) = sessions.get_mut(&session_id) {
                            set_runtime_status(
                                session,
                                "starting",
                                "Resuming Codex thread before retrying the API request.",
                            );
                            emit(
                                app,
                                "claude:status",
                                &session_id,
                                "meta",
                                session.metadata(),
                            );
                        }
                    }
                    match connection.request_logged(
                        app,
                        &session_id,
                        "thread/resume",
                        build_thread_resume_params(
                            &thread_id,
                            &model,
                            &cwd,
                            &approval_policy,
                            &sandbox_mode,
                        ),
                        REQUEST_TIMEOUT,
                    ) {
                        Ok(_) => {
                            log_codex(
                                app,
                                &session_id,
                                format!("thread/resume ok; retrying turn/start thread={thread_id}"),
                            );
                            self.take_thread_ownership(app, &thread_id, &session_id)?;
                            match connection.request_logged(
                                app,
                                &session_id,
                                "turn/start",
                                turn_params(&thread_id, input),
                                TURN_START_TIMEOUT,
                            ) {
                                Ok(response) => response,
                                Err(retry_err) => {
                                    log_codex(
                                        app,
                                        &session_id,
                                        format!("turn/start retry failed after thread/resume: {retry_err}"),
                                    );
                                    self.fail_turn(
                                        app,
                                        &session_id,
                                        format!("Codex error after thread resume: {retry_err}"),
                                    );
                                    return Ok(json!({
                                        "ok": false,
                                        "error": retry_err,
                                        "errorEmitted": true
                                    }));
                                }
                            }
                        }
                        Err(resume_err) => {
                            log_codex(
                                app,
                                &session_id,
                                format!("thread/resume failed: {resume_err}"),
                            );
                            if should_replace_unpersisted_thread(
                                thread_has_started_turn,
                                &resume_err,
                            ) {
                                let replacement_thread_id = match self.replace_unpersisted_thread(
                                    app,
                                    connection.as_ref(),
                                    &session_id,
                                    &thread_id,
                                    &model,
                                    &cwd,
                                    &approval_policy,
                                    &sandbox_mode,
                                ) {
                                    Ok(replacement_thread_id) => replacement_thread_id,
                                    Err(replacement_err) => {
                                        let message = format!(
                                            "Codex could not recreate an empty thread after restart: {replacement_err}"
                                        );
                                        self.fail_turn(app, &session_id, message.clone());
                                        return Ok(json!({
                                            "ok": false,
                                            "error": message,
                                            "errorEmitted": true
                                        }));
                                    }
                                };
                                log_codex(
                                    app,
                                    &session_id,
                                    format!(
                                        "retrying first turn on replacement thread={replacement_thread_id}"
                                    ),
                                );
                                match connection.request_logged(
                                    app,
                                    &session_id,
                                    "turn/start",
                                    turn_params(&replacement_thread_id, input),
                                    TURN_START_TIMEOUT,
                                ) {
                                    Ok(response) => response,
                                    Err(retry_err) => {
                                        let message = format!(
                                            "Codex error after recreating an empty thread: {retry_err}"
                                        );
                                        self.fail_turn(app, &session_id, message.clone());
                                        return Ok(json!({
                                            "ok": false,
                                            "error": message,
                                            "errorEmitted": true
                                        }));
                                    }
                                }
                            } else {
                                let message = format!(
                                    "Codex error: thread not found: {thread_id}; resume failed: {resume_err}"
                                );
                                self.fail_turn(app, &session_id, message.clone());
                                return Ok(json!({
                                    "ok": false,
                                    "error": message,
                                    "errorEmitted": true
                                }));
                            }
                        }
                    }
                } else {
                    self.fail_turn(app, &session_id, format!("Codex error: {err}"));
                    return Ok(json!({
                        "ok": false,
                        "error": err,
                        "errorEmitted": true
                    }));
                }
            }
        };
        {
            let mut sessions = self.inner.sessions.lock().expect("codex sessions lock");
            if let Some(session) = sessions.get_mut(&session_id) {
                session.thread_has_started_turn = true;
            }
        }
        if let Some(turn_id) = response
            .get("turn")
            .and_then(|v| v.get("id"))
            .and_then(Value::as_str)
        {
            let applied = if let Some(session) = self
                .inner
                .sessions
                .lock()
                .expect("codex sessions lock")
                .get_mut(&session_id)
            {
                let needs_status = session.active_turn_id.is_none();
                let applied = apply_turn_start_response(session, &local_turn_key, turn_id);
                if applied && needs_status {
                    emit(app, "claude:status", &session_id, "meta", session.metadata());
                }
                applied
            } else {
                false
            };
            if applied {
                log_codex(
                    app,
                    &session_id,
                    format!("turn/start ok activeTurn={turn_id}"),
                );
            } else {
                log_codex(
                    app,
                    &session_id,
                    format!(
                        "turn/start response ignored after local turn state advanced turn={turn_id} localKey={local_turn_key}"
                    ),
                );
            }
        } else {
            log_codex(
                app,
                &session_id,
                "turn/start ok without turn id in response",
            );
        }
        Ok(json!({ "ok": true }))
    }

    fn fail_turn(&self, app: &HostContext, session_id: &str, message: String) {
        log_codex(app, session_id, format!("fail_turn: {message}"));
        self.cancel_pending_approvals(app, session_id);
        if Self::auth_failure_message(&message) {
            self.mark_shared_auth_needs_login(app, &message);
        }
        let (meta, turn_id, thread_id) = {
            let mut sessions = self.inner.sessions.lock().expect("codex sessions lock");
            sessions.get_mut(session_id).map(|session| {
                let turn_id = session
                    .active_turn_id
                    .clone()
                    .or_else(|| session.active_turn_key.clone());
                let thread_id = session.thread_id.clone();
                session.abort_requested = false;
                session.is_running = false;
                session.active_turn_id = None;
                session.active_turn_key = None;
                session.active_turn_started = false;
                clear_runtime_status(session);
                if let Some(started_at) = session.last_turn_started_at {
                    session.last_turn_duration_ms = Some(started_at.elapsed().as_millis() as u64);
                }
                cleanup_session_temp_images(session);
                session.command_outputs.clear();
                session.command_output_last_emit.clear();
                (Some(session.metadata()), turn_id, thread_id)
            })
        }
        .unwrap_or_else(|| (None, None, None));
        if let Some(meta) = meta {
            emit(app, "claude:status", session_id, "meta", meta);
        }
        emit(app, "claude:error", session_id, "error", json!(message));
        emit(
            app,
            "claude:turn-end",
            session_id,
            "payload",
            json!({ "reason": "error", "error": message, "turnId": turn_id, "sdkSessionId": thread_id }),
        );
    }

    pub fn abort_session(
        &self,
        app: &HostContext,
        session_id: String,
    ) -> Result<Value, BridgeError> {
        log_codex(app, &session_id, "abort_session requested");
        let turn_operation_lock = self.turn_operation_lock(&session_id);
        let _turn_operation_guard = turn_operation_lock
            .lock()
            .map_err(|_| bridge_error("Codex turn operation lock poisoned"))?;
        self.abort_session_locked(app, session_id)
    }

    fn abort_session_locked(&self, app: &HostContext, session_id: String) -> Result<Value, BridgeError> {
        // Answer any approval prompt with "cancel" first so a pending approval
        // cannot keep the turn (and the interrupt below) blocked.
        self.cancel_pending_approvals(app, &session_id);
        let (thread_id, mut interrupt_turn_id, is_running, persistent_running) = {
            let sessions = self.inner.sessions.lock().expect("codex sessions lock");
            let Some(session) = sessions.get(&session_id) else {
                log_codex(app, &session_id, "abort_session ignored: session not found");
                return Ok(json!({ "ok": true }));
            };
            log_codex(
                app,
                &session_id,
                format!(
                    "abort_session state is_running={} activeTurn={} thread={}",
                    session.is_running,
                    session.active_turn_id.as_deref().unwrap_or("none"),
                    session.thread_id.as_deref().unwrap_or("none")
                ),
            );
            (
                session.thread_id.clone(),
                session.active_turn_id.clone(),
                session.is_running,
                session.persistent_running(),
            )
        };

        if !is_running && interrupt_turn_id.is_none() {
            log_codex(app, &session_id, "abort_session ignored: no running turn");
            return Ok(json!({ "ok": true, "alreadyStopped": true }));
        }
        if interrupt_turn_id.is_none() {
            interrupt_turn_id = match self.wait_for_active_turn_id(&session_id) {
                Ok(turn_id) => turn_id,
                Err(err) => {
                    log_codex(
                        app,
                        &session_id,
                        format!("abort_session could not resolve pending turn: {err}"),
                    );
                    return Ok(json!({ "ok": false, "error": err }));
                }
            };
        }
        let (Some(thread_id), Some(turn_id)) = (thread_id, interrupt_turn_id) else {
            log_codex(
                app,
                &session_id,
                "abort_session completed while waiting for an active turn id",
            );
            return Ok(json!({ "ok": true, "alreadyFinished": true }));
        };
        let connection = if persistent_running {
            self.for_session(&session_id).live_connection()
                .ok_or_else(|| bridge_error("Cannot stop Persistent work while Codex is disconnected."))?
        } else {
            self.ensure_session_connection(app, &session_id).map_err(bridge_error)?
        };
        let resolution = match self.interrupt_turn_for_replacement(
            app,
            &connection,
            &session_id,
            &thread_id,
            &turn_id,
        ) {
            Ok(resolution) => resolution,
            Err(err) => {
                log_codex(
                    app,
                    &session_id,
                    format!(
                        "abort_session turn/interrupt failed without clearing local state: {err}"
                    ),
                );
                return Ok(json!({ "ok": false, "error": err }));
            }
        };
        let Some(interrupted_turn_id) = resolution.interrupted_turn_id else {
            log_codex(
                app,
                &session_id,
                "abort_session observed that the turn had already finished",
            );
            return Ok(json!({ "ok": true, "alreadyFinished": true }));
        };
        let meta = {
            let mut sessions = self.inner.sessions.lock().expect("codex sessions lock");
            let Some(session) = sessions.get_mut(&session_id) else {
                return Ok(json!({ "ok": true, "alreadyFinished": true }));
            };
            if !session.is_running
                || !resolution
                    .ignored_turn_ids
                    .iter()
                    .any(|turn_id| session.active_turn_id.as_deref() == Some(turn_id.as_str()))
            {
                return Ok(json!({ "ok": true, "alreadyFinished": true }));
            }
            for ignored_turn_id in resolution.ignored_turn_ids {
                remember_ignored_turn(session, ignored_turn_id);
            }
            session.abort_requested = false;
            session.is_running = false;
            session.active_turn_id = None;
            session.active_turn_key = None;
            session.active_turn_started = false;
            clear_runtime_status(session);
            cleanup_session_temp_images(session);
            session.command_outputs.clear();
            session.command_output_last_emit.clear();
            session.metadata()
        };
        emit(app, "claude:status", &session_id, "meta", meta);
        emit(
            app,
            "claude:turn-end",
            &session_id,
            "payload",
            json!({ "reason": "aborted", "turnId": interrupted_turn_id, "sdkSessionId": thread_id }),
        );
        Ok(json!({ "ok": true }))
    }

    pub fn stop_session(&self, app: &HostContext, session_id: String) -> Value {
        let turn_operation_lock = self.turn_operation_lock(&session_id);
        let turn_operation_guard = turn_operation_lock
            .lock()
            .expect("codex turn operation lock");
        // A shared app-server survives closing this panel. Finish any request
        // already being dispatched before we remove its owner and dismiss it.
        let removed = {
            let _notifications = self.inner.notification_lock.lock().expect("codex notification lock");
            self.inner.sessions.lock().expect("codex sessions lock").remove(&session_id)
        };
        self.cancel_pending_approvals(app, &session_id);
        let result = if let Some(mut session) = removed {
            cleanup_session_temp_images(&mut session);
            if let Some(thread_id) = session.thread_id {
                self.remove_thread_owner_if_session(&thread_id, &session_id);
            }
            json!({ "ok": true, "existed": true })
        } else {
            json!({ "ok": true, "existed": false })
        };
        let runtime = self.inner.session_runtimes.lock().expect("codex runtime map lock").remove(&session_id);
        if let Some(runtime) = runtime {
            Self { inner: self.inner.clone(), runtime: Some(runtime) }.terminate_runtime();
        }
        drop(turn_operation_guard);
        self.inner
            .turn_operation_locks
            .lock()
            .expect("codex turn operation locks")
            .remove(&session_id);
        result
    }

    pub fn reset_session(
        &self,
        app: &HostContext,
        session_id: String,
    ) -> Result<Value, BridgeError> {
        let turn_operation_lock = self.turn_operation_lock(&session_id);
        let _turn_operation_guard = turn_operation_lock
            .lock()
            .map_err(|_| bridge_error("Codex turn operation lock poisoned"))?;
        let (model, cwd, approval_policy, sandbox_mode, thread_id) = {
            let sessions = self.inner.sessions.lock().expect("codex sessions lock");
            let session = sessions
                .get(&session_id)
                .ok_or_else(|| bridge_error("Codex session not started"))?;
            (
                session.model.clone(),
                session.cwd.clone(),
                session.approval_policy.clone(),
                session.sandbox_mode.clone(),
                session.thread_id.clone(),
            )
        };
        if let Some(thread_id) = thread_id {
            let _notifications = self.inner.notification_lock.lock().expect("codex notification lock");
            self.remove_thread_owner_if_session(&thread_id, &session_id);
        }
        self.cancel_pending_approvals(app, &session_id);
        let connection = self.ensure_session_connection(app, &session_id).map_err(bridge_error)?;
        let response = connection
            .request_logged(
                app,
                &session_id,
                "thread/start",
                build_thread_start_params(&model, &cwd, &approval_policy, &sandbox_mode),
                REQUEST_TIMEOUT,
            )
            .map_err(bridge_error)?;
        let new_thread_id = response
            .get("thread")
            .and_then(|v| v.get("id"))
            .and_then(Value::as_str)
            .or_else(|| response.get("threadId").and_then(Value::as_str))
            .ok_or_else(|| bridge_error("codex app-server reset returned no thread id"))?
            .to_string();
        let meta = {
            let mut sessions = self.inner.sessions.lock().expect("codex sessions lock");
            let session = sessions
                .get_mut(&session_id)
                .ok_or_else(|| bridge_error("Codex session not started"))?;
            session.thread_id = Some(new_thread_id.clone());
            session.thread_has_started_turn = false;
            session.active_turn_id = None;
            session.active_turn_key = None;
            session.active_turn_started = false;
            session.assistant_text.clear();
            session.thinking_text.clear();
            session.input_tokens = 0;
            session.output_tokens = 0;
            session.cache_read_tokens = 0;
            session.last_input_tokens = 0;
            session.last_output_tokens = 0;
            session.last_cache_read_tokens = 0;
            session.num_turns = 0;
            session.persistent = Default::default();
            session.last_turn_started_at = None;
            session.last_turn_first_token_ms = None;
            session.last_turn_duration_ms = None;
            session.messages.clear();
            session.remote_history = Default::default();
            session.warned_stale_turn_ids.clear();
            session.stale_turn_event_counts.clear();
            cleanup_session_temp_images(session);
            session.command_outputs.clear();
            session.command_output_last_emit.clear();
            session.abort_requested = false;
            session.is_running = false;
            session.is_resting = false;
            session.start_time = Instant::now();
            session.metadata()
        };
        self.inner
            .thread_to_session
            .lock()
            .expect("codex thread map lock")
            .insert(new_thread_id, session_id.clone());
        emit(
            app,
            "claude:session-reset",
            &session_id,
            "__none__",
            Value::Null,
        );
        emit(app, "claude:status", &session_id, "meta", meta);
        Ok(json!(true))
    }

    pub fn reload_session(&self, app: &HostContext, session_id: &str) -> Result<Value, BridgeError> {
        if !self.inner.reloading_sessions.lock().expect("codex reload lock").insert(session_id.to_string()) {
            return Err(bridge_error("Session is already reloading"));
        }
        let _reload_guard = SessionReloadGuard { inner: self.inner.clone(), session_id: session_id.to_string() };
        // Wait for turn/start to return, then terminate the target even when a
        // turn, approval or background task is still in progress.
        let operation_lock = self.turn_operation_lock(session_id);
        let _guard = operation_lock.lock()
            .map_err(|_| bridge_error("Codex turn operation lock poisoned"))?;
        let (mut snapshot, partial, interrupted_tools, had_work) = {
            let _notifications = self.inner.notification_lock.lock().expect("codex notification lock");
            let mut sessions = self.inner.sessions.lock().expect("codex sessions lock");
            let session = sessions.get_mut(session_id)
                .ok_or_else(|| bridge_error("Codex session not started"))?;
            session.check_reload_available()?;
            let (partial, interrupted_tools, had_work) = session.prepare_reload();
            (session.clone(), partial, interrupted_tools, had_work)
        };
        emit(app, "claude:status", session_id, "meta", snapshot.metadata());
        emit(app, "claude:resume-loading", session_id, "loading", json!(true));
        if let Some(message) = partial { emit(app, "claude:message", session_id, "message", message); }
        if had_work {
            emit(app, "claude:turn-end", session_id, "payload",
                json!({ "reason": "aborted", "sdkSessionId": snapshot.thread_id }));
        }
        for result in interrupted_tools { emit(app, "claude:tool-result", session_id, "result", result); }
        self.cancel_pending_approvals(app, session_id);
        let old_state = self.for_session(session_id);
        let result = (|| {
            let old_connection = old_state.live_connection();
            let mut archived = false;
            // Archive flushes the rollout and shuts down this thread and its
            // agents/MCP clients. It leaves other threads on the shared process
            // alone. Restore the archive in the replacement process immediately.
            if let (Some(connection), Some(thread_id)) = (&old_connection, &snapshot.thread_id) {
                let archive = connection.request_logged(app, session_id, "thread/archive",
                    json!({ "threadId": thread_id }), REQUEST_TIMEOUT);
                if old_state.runtime.is_none() { archive.as_ref().map_err(|err| bridge_error(err.clone()))?; }
                archived = archive.is_ok();
            }
            if old_state.runtime.is_some() { old_state.terminate_runtime(); }
            if archived {
                snapshot.thread_has_started_turn = true;
                if let Some(session) = self.inner.sessions.lock().expect("codex sessions lock").get_mut(session_id) {
                    session.thread_has_started_turn = true;
                }
            }
            // Retain an unfinished unarchive across failures so Retry can restore
            // the same conversation, even if initialize failed after shutdown.
            let pending_unarchive = if archived { snapshot.thread_id.clone() } else {
                old_state.runtime.as_ref().and_then(|runtime| runtime.pending_unarchive.lock().ok()?.clone())
            };
            let runtime = Arc::new(CodexRuntime::default());
            *runtime.pending_unarchive.lock().expect("codex unarchive lock") = pending_unarchive;
            self.inner.session_runtimes.lock().expect("codex runtime map lock")
                .insert(session_id.to_string(), runtime.clone());
            let replacement = Self { inner: self.inner.clone(), runtime: Some(runtime.clone()) };
            let connection = replacement.ensure_connection(app).map_err(bridge_error)?;
            let unarchive = runtime.pending_unarchive.lock().expect("codex unarchive lock").clone();
            if let Some(thread_id) = unarchive {
                connection.request_logged(app, session_id, "thread/unarchive",
                    json!({ "threadId": thread_id }), REQUEST_TIMEOUT).map_err(bridge_error)?;
                *runtime.pending_unarchive.lock().expect("codex unarchive lock") = None;
            }
            reload_codex_runtime(&snapshot, |method, params| {
                connection.request_logged(app, session_id, method, params, REQUEST_TIMEOUT).map_err(bridge_error)
            })
        })();
        let meta = {
            let mut sessions = self.inner.sessions.lock().expect("codex sessions lock");
            let session = sessions.get_mut(session_id)
                .ok_or_else(|| bridge_error("Codex session changed during reload"))?;
            cleanup_session_temp_images(session);
            clear_runtime_status(session);
            if let Ok(thread_id) = &result {
                session.thread_id = Some(thread_id.clone());
                session.is_resting = false;
            }
            session.metadata()
        };
        if let Ok(thread_id) = &result {
            if let Some(old_thread_id) = snapshot.thread_id.as_deref() {
                if old_thread_id != thread_id { self.remove_thread_owner_if_session(old_thread_id, session_id); }
            }
            self.take_thread_ownership(app, thread_id, session_id)?;
        }
        emit(app, "claude:status", session_id, "meta", meta.clone());
        emit(app, "claude:resume-loading", session_id, "loading", json!(false));
        let thread_id = result?;
        log_codex(app, session_id, "reload_session complete; agent process restarted");
        Ok(json!({ "ok": true, "sessionId": session_id, "sdkSessionId": thread_id,
            "deferred": false, "meta": meta }))
    }

    pub fn rest_session(&self, app: &HostContext, session_id: &str) -> Option<Value> {
        let mut sessions = self.inner.sessions.lock().expect("codex sessions lock");
        let session = sessions.get_mut(session_id)?;
        // Manual rest clears the local turn id. Keep the native turn and its
        // budget under host supervision until it has actually stopped.
        if session.persistent_running() {
            let msg = make_system_message(session_id, "Stop Persistent work before putting this session to rest.".into());
            push_session_item(session, msg.clone());
            emit(app, "claude:message", session_id, "message", msg);
            return Some(json!(false));
        }
        session.is_resting = true;
        session.is_running = false;
        session.active_turn_id = None;
        session.active_turn_key = None;
        session.active_turn_started = false;
        session.abort_requested = false;
        let msg = make_system_message(
            session_id,
            "Session is resting. Send a message to wake it up.".to_string(),
        );
        push_session_item(session, msg.clone());
        drop(sessions);
        emit(app, "claude:message", session_id, "message", msg);
        emit(
            app,
            "claude:turn-end",
            session_id,
            "payload",
            json!({ "reason": "resting" }),
        );
        Some(json!(true))
    }

    pub fn wake_session(&self, session_id: &str) -> Option<Value> {
        let mut sessions = self.inner.sessions.lock().expect("codex sessions lock");
        let session = sessions.get_mut(session_id)?;
        session.is_resting = false;
        Some(json!(true))
    }

    pub fn is_resting(&self, session_id: &str) -> Option<Value> {
        let sessions = self.inner.sessions.lock().expect("codex sessions lock");
        let session = sessions.get(session_id)?;
        Some(json!(session.is_resting))
    }

    pub fn get_session_state(&self, session_id: &str) -> Option<Value> {
        self.session_state_for_client(session_id, false)
    }

    pub(crate) fn remote_tail(&self, session_id: &str) -> Option<Vec<Value>> {
        let sessions = self.inner.sessions.lock().ok()?;
        let session = sessions.get(session_id)?;
        Some(session.remote_history.tail(&session.messages))
    }

    pub(crate) fn remote_page(&self, session_id: &str, params: &Value) -> Result<Value, String> {
        let (history, total) = {
            let sessions = self.inner.sessions.lock().map_err(|_| "Sessions unavailable")?;
            let session = sessions.get(session_id).ok_or("Session unavailable")?;
            (session.remote_history.clone(), session.remote_history.len() + session.messages.len())
        };
        // Disk reads, previews and serialization run outside the shared session
        // lock. A row evicted since the count was read is now in the prefix.
        history.page(total, params, |index| {
            let sessions = self.inner.sessions.lock().map_err(|_| "Sessions unavailable")?;
            let session = sessions.get(session_id).ok_or("Session unavailable")?;
            if !history.same_session(&session.remote_history) {
                return Err("History changed. Reload the session.".into());
            }
            Ok(index.checked_sub(history.len()).and_then(|i| session.messages.get(i)).cloned())
        })
    }

    pub(crate) fn session_state_for_client(&self, session_id: &str, remote: bool) -> Option<Value> {
        let pending_permission = self.pending_approval_data(session_id);
        self.inner
            .sessions
            .lock()
            .expect("codex sessions lock")
            .get(session_id)
            .map(|session| {
                let mut snapshot = json!({
                    "sessionId": session.session_id,
                    "meta": session.metadata(),
                    "isStreaming": session.is_running,
                    "pendingPermission": pending_permission,
                });
                snapshot["messages"] = Value::Array(if remote {
                    session.remote_history.tail(&session.messages)
                } else {
                    session.messages.clone()
                });
                for (key, text) in [("streamingText", &session.assistant_text),
                                    ("streamingThinking", &session.thinking_text)] {
                    // Even fully escaped control characters fit alongside the page.
                    let mut start = if remote { text.len().saturating_sub(192 * 1024) } else { 0 };
                    while !text.is_char_boundary(start) { start += 1; }
                    if start > 0 { snapshot["streamingTruncated"] = json!(true); }
                    snapshot[key] = json!(&text[start..]);
                }
                snapshot
            })
    }

    /// The approval this session is blocked on, if any, in the same shape the
    /// one-shot `claude:permission-request` carried. Taken before the sessions
    /// lock; release the approvals lock before acquiring the sessions lock.
    /// Turn completion takes them in the other order to claim its cleanup.
    fn pending_approval_data(&self, session_id: &str) -> Option<Value> {
        self.inner
            .pending_approvals
            .lock()
            .expect("codex approvals lock")
            .values()
            .find(|pending| pending.session_id == session_id)
            .map(|pending| pending.request_data.clone())
    }

    pub fn get_session_meta(&self, session_id: &str) -> Option<Value> {
        self.inner
            .sessions
            .lock()
            .expect("codex sessions lock")
            .get(session_id)
            .map(CodexSession::metadata)
    }

    pub fn get_context_usage(&self, session_id: &str) -> Option<Value> {
        let sessions = self.inner.sessions.lock().expect("codex sessions lock");
        let session = sessions.get(session_id)?;
        let total_tokens = session.last_input_tokens + session.last_output_tokens;
        if total_tokens == 0 {
            return None;
        }
        let max_tokens = session.context_window;
        let percentage = if max_tokens > 0 {
            ((total_tokens as f64 / max_tokens as f64) * 100.0).round() as u64
        } else {
            0
        };
        Some(json!({
            "categories": [{ "name": "Context", "tokens": total_tokens, "color": "#10B981" }],
            "totalTokens": total_tokens,
            "maxTokens": max_tokens,
            "percentage": percentage,
            "model": session.model,
            "apiUsage": {
                "input_tokens": session.last_input_tokens,
                "output_tokens": session.last_output_tokens,
                "cache_creation_input_tokens": 0,
                "cache_read_input_tokens": session.last_cache_read_tokens,
            },
        }))
    }

    pub fn set_model(&self, app: &HostContext, session_id: &str, model: String) -> Option<Value> {
        let mut sessions = self.inner.sessions.lock().expect("codex sessions lock");
        let session = sessions.get_mut(session_id)?;
        if session.model == model {
            return Some(json!(true));
        }
        if session.persistent_running() { return Some(json!(false)); }
        if codex_base_model(&session.model) != codex_base_model(&model) {
            session.persistent = Default::default();
        }
        session.model = model;
        if !supports_codex_fast_mode(&session.model) { session.fast_mode = false; }
        session.context_window = codex_context_window_for_model(&session.model);
        let meta = session.metadata();
        let msg = make_system_message(
            session_id,
            format!("Codex model updated to {}.", session.model),
        );
        push_session_item(session, msg.clone());
        emit(app, "claude:message", session_id, "message", msg);
        emit(app, "claude:status", session_id, "meta", meta.clone());
        Some(json!(true))
    }

    pub fn set_fast_mode(&self, app: &HostContext, session_id: &str, enabled: bool) -> Option<Result<Value, BridgeError>> {
        let mut sessions = self.inner.sessions.lock().expect("codex sessions lock");
        let session = sessions.get_mut(session_id)?;
        if enabled && !crate::commands::settings::fast_mode_debug_enabled() {
            return Some(Err(bridge_error("Fast mode requires BAT_DEBUG=1 on the host.")));
        }
        let (allowed, epoch) = crate::commands::settings::fast_mode_policy(app.data_dir_opt().as_deref());
        if enabled && !allowed { return Some(Err(bridge_error("Enable Fast mode in host settings first."))); }
        if enabled && !supports_codex_fast_mode(&session.model) { return Some(Err(bridge_error("This model does not support Fast mode."))); }
        session.fast_mode = enabled;
        session.fast_mode_epoch = epoch;
        let meta = session.metadata();
        emit(app, "claude:status", session_id, "meta", meta.clone());
        Some(Ok(meta))
    }

    pub fn set_effort(&self, app: &HostContext, session_id: &str, effort: String) -> Option<Value> {
        let mut sessions = self.inner.sessions.lock().expect("codex sessions lock");
        let session = sessions.get_mut(session_id)?;
        // Persistent is opt-in through turn_control, with host catalog validation.
        if effort == "persistent" || session.persistent_running() { return Some(json!(false)); }
        let next = normalize_effort(Some(&effort));
        if session.effort == next && session.persistent.limits.is_none() {
            return Some(json!(true));
        }
        session.persistent = Default::default();
        session.effort = next;
        let meta = session.metadata();
        let msg = make_system_message(
            session_id,
            format!("Codex reasoning effort updated to {}.", session.effort),
        );
        push_session_item(session, msg.clone());
        emit(app, "claude:message", session_id, "message", msg);
        emit(app, "claude:status", session_id, "meta", meta);
        Some(json!(true))
    }

    pub fn set_sandbox_mode(
        &self,
        app: &HostContext,
        session_id: &str,
        mode: String,
    ) -> Option<Value> {
        let mut sessions = self.inner.sessions.lock().expect("codex sessions lock");
        let session = sessions.get_mut(session_id)?;
        let next = normalize_sandbox(Some(&mode));
        if session.sandbox_mode == next {
            return Some(json!(true));
        }
        session.sandbox_mode = next;
        let msg = make_system_message(
            session_id,
            format!("Codex sandbox updated to {}.", session.sandbox_mode),
        );
        push_session_item(session, msg.clone());
        emit(app, "claude:message", session_id, "message", msg);
        Some(json!(true))
    }

    pub fn set_approval_policy(
        &self,
        app: &HostContext,
        session_id: &str,
        policy: String,
    ) -> Option<Value> {
        let mut sessions = self.inner.sessions.lock().expect("codex sessions lock");
        let session = sessions.get_mut(session_id)?;
        let next = normalize_approval(Some(&policy));
        if session.approval_policy == next {
            return Some(json!(true));
        }
        session.approval_policy = next;
        let msg = make_system_message(
            session_id,
            format!("Codex approval updated to {}.", session.approval_policy),
        );
        push_session_item(session, msg.clone());
        emit(app, "claude:message", session_id, "message", msg);
        Some(json!(true))
    }

    pub fn reconfigure_session(
        &self,
        app: &HostContext,
        session_id: &str,
    ) -> Result<Value, BridgeError> {
        let (thread_id, model, cwd, approval_policy, sandbox_mode, meta) = {
            let sessions = self.inner.sessions.lock().expect("codex sessions lock");
            let session = sessions
                .get(session_id)
                .ok_or_else(|| bridge_error("Codex session not started"))?;
            let thread_id = session
                .thread_id
                .clone()
                .ok_or_else(|| bridge_error("Codex thread not started"))?;
            (
                thread_id,
                session.model.clone(),
                session.cwd.clone(),
                session.approval_policy.clone(),
                session.sandbox_mode.clone(),
                session.metadata(),
            )
        };
        let connection = self.ensure_session_connection(app, &session_id).map_err(bridge_error)?;
        connection
            .request_logged(
                app,
                session_id,
                "thread/resume",
                json!({
                    "threadId": thread_id,
                    "model": model,
                    "cwd": cwd,
                    "approvalPolicy": approval_policy,
                    "sandbox": app_server_sandbox(&sandbox_mode),
                    "serviceName": "better_agent_terminal",
                }),
                REQUEST_TIMEOUT,
            )
            .map_err(bridge_error)?;
        emit(app, "claude:status", session_id, "meta", meta);
        Ok(json!(true))
    }

    // Surface server->client approval requests to the renderer through the
    // existing claude:permission-request event shape and remember the JSON-RPC
    // request id so resolve_permission() can answer codex later.
    fn handle_approval_request(
        &self,
        app: &HostContext,
        connection: &Weak<CodexConnection>,
        request_id: Value,
        method: &str,
        params: Value,
    ) {
        let kind = if method == MCP_ELICITATION {
            ApprovalKind::McpConfirmation
        } else {
            ApprovalKind::Tool
        };
        let session_id = if kind == ApprovalKind::McpConfirmation {
            // Never use the single-tab fallback to grant access to a different thread.
            thread_id_from_params(&params).and_then(|thread| {
                self.inner.thread_to_session.lock().expect("codex thread map lock")
                    .get(&thread).cloned()
            })
        } else {
            self.session_id_for_notification(&params)
        };
        let Some(session_id) = session_id else {
            log_codex_global(
                app,
                format!("approval request {method} has no session mapping; declining"),
            );
            if let Some(connection) = connection.upgrade() {
                let _ = connection.send_response(request_id, kind.response("decline"));
            }
            return;
        };
        if let Some((turn_id, active_turn_id)) =
            self.stale_turn_notification(&session_id, method, &params)
        {
            update_stale_turn_warning(
                app,
                self,
                &session_id,
                method,
                &turn_id,
                active_turn_id.as_deref(),
            );
            log_codex(
                app,
                &session_id,
                format!(
                    "approval request {method} cancelled for stale turn={turn_id} activeTurn={}",
                    active_turn_id.as_deref().unwrap_or("none")
                ),
            );
            if let Some(connection) = connection.upgrade() {
                let _ = connection.send_response(request_id, kind.response("cancel"));
            }
            return;
        }
        // JSON-RPC ids can repeat across independent app-server processes.
        static NEXT_APPROVAL_ID: AtomicU64 = AtomicU64::new(1);
        let tool_use_id = format!(
            "codex-approval-{}",
            NEXT_APPROVAL_ID.fetch_add(1, Ordering::Relaxed)
        );
        let (tool_name, input) = if kind == ApprovalKind::McpConfirmation {
            let Some(prompt) = mcp_confirmation(&params) else {
                log_codex(app, &session_id, "declining unsupported MCP elicitation");
                if let Some(connection) = connection.upgrade() {
                    let _ = connection.send_response(request_id, kind.response("decline"));
                }
                return;
            };
            prompt
        } else if method == "item/fileChange/requestApproval" {
            let saved_input = params
                .get("itemId")
                .and_then(Value::as_str)
                .and_then(|item_id| {
                    self.inner
                        .sessions
                        .lock()
                        .expect("codex sessions lock")
                        .get(&session_id)
                        .and_then(|session| {
                            session.messages.iter().find(|item| item["id"] == item_id)
                        })
                        .and_then(|item| item.get("input"))
                        .cloned()
                });
            ("Edit", file_change_approval_input(&params, saved_input))
        } else {
            let mut input = serde_json::Map::new();
            if let Some(command) = params.get("command") {
                let command_text = match command {
                    Value::String(text) => text.clone(),
                    Value::Array(parts) => parts
                        .iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(" "),
                    other => other.to_string(),
                };
                input.insert("command".to_string(), json!(command_text));
            }
            if let Some(cwd) = params.get("cwd").and_then(Value::as_str) {
                input.insert("cwd".to_string(), json!(cwd));
            }
            ("Bash", Value::Object(input))
        };
        if kind == ApprovalKind::Tool {
            log_codex(app, &session_id, format!("approval request {method} params={params}"));
        }
        let reason_key = match kind {
            ApprovalKind::McpConfirmation => "message",
            ApprovalKind::Tool => "reason",
        };
        let decision_reason = params
            .get(reason_key)
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| {
                // Network-blocked commands carry the blocked host; surface it
                // so the user understands what approving means.
                params
                    .get("networkApprovalContext")
                    .and_then(|ctx| ctx.get("host"))
                    .and_then(Value::as_str)
                    .map(|host| format!("Needs network access to {host}"))
            });
        let request_data = json!({
            "toolUseId": tool_use_id,
            "toolName": tool_name,
            "input": input,
            "suggestions": [],
            "decisionReason": decision_reason,
        });
        self.inner
            .pending_approvals
            .lock()
            .expect("codex approvals lock")
            .insert(
                tool_use_id.clone(),
                PendingApproval {
                    kind,
                    request_id,
                    session_id: session_id.clone(),
                    connection: connection.clone(),
                    request_data: request_data.clone(),
                },
            );
        log_codex(
            app,
            &session_id,
            format!("approval request {method} pending as {tool_use_id}"),
        );
        emit(
            app,
            "claude:permission-request",
            &session_id,
            "data",
            request_data,
        );
    }

    pub fn resolve_permission(
        &self,
        app: &HostContext,
        session_id: &str,
        tool_use_id: &str,
        result: &Value,
    ) -> Result<Value, BridgeError> {
        let pending = {
            let mut approvals = self
                .inner
                .pending_approvals
                .lock()
                .expect("codex approvals lock");
            match approvals.get(tool_use_id) {
                Some(entry) if entry.session_id == session_id => approvals.remove(tool_use_id),
                Some(_) => {
                    return Err(bridge_error(
                        "Permission request does not belong to this session",
                    ))
                }
                None => None,
            }
        };
        let Some(pending) = pending else {
            // Already resolved (e.g. from another window). Re-broadcast the
            // dismissal so every window clears the prompt, matching the
            // sidecar's idempotent behavior.
            emit(
                app,
                "claude:permission-resolved",
                session_id,
                "toolUseId",
                json!(tool_use_id),
            );
            return Ok(json!(false));
        };
        let decision = pending.kind.decision(result);
        let connection = pending
            .connection
            .upgrade()
            .ok_or_else(|| bridge_error("Codex app-server connection closed"))?;
        connection
            .send_response(pending.request_id, pending.kind.response(decision))
            .map_err(bridge_error)?;
        log_codex(
            app,
            session_id,
            format!("approval {tool_use_id} resolved decision={decision}"),
        );
        emit(
            app,
            "claude:permission-resolved",
            session_id,
            "toolUseId",
            json!(tool_use_id),
        );
        Ok(json!(true))
    }

    // Cancel any approvals still waiting on a session whose turn ended or was
    // aborted: answer codex with "cancel" and dismiss the renderer prompts.
    fn cancel_pending_approvals(&self, app: &HostContext, session_id: &str) {
        let drained = self.take_pending_approvals(session_id);
        Self::cancel_approvals(app, drained);
    }

    fn take_pending_approvals(&self, session_id: &str) -> Vec<(String, PendingApproval)> {
        // When both locks are needed, take sessions before approvals. Responses
        // and events are dispatched only after releasing both locks.
        let mut approvals = self.inner.pending_approvals.lock().expect("codex approvals lock");
        let keys: Vec<String> = approvals
            .iter()
            .filter(|(_, entry)| entry.session_id == session_id)
            .map(|(key, _)| key.clone())
            .collect();
        keys.into_iter()
            .filter_map(|key| approvals.remove(&key).map(|entry| (key, entry)))
            .collect()
    }

    fn cancel_approvals(app: &HostContext, drained: Vec<(String, PendingApproval)>) {
        for (tool_use_id, pending) in drained {
            log_codex(
                app,
                &pending.session_id,
                format!("approval {tool_use_id} cancelled (turn ended)"),
            );
            if let Some(connection) = pending.connection.upgrade() {
                let _ =
                    connection.send_response(pending.request_id, pending.kind.response("cancel"));
            }
            emit(
                app,
                "claude:permission-resolved",
                &pending.session_id,
                "toolUseId",
                json!(tool_use_id),
            );
        }
    }

    // Dismiss prompts whose connection died (app-server exited): there is no
    // one to answer anymore, just clear the renderer state.
    fn cancel_dead_pending_approvals(&self, app: &HostContext) {
        let drained: Vec<(String, PendingApproval)> = {
            let mut approvals = self
                .inner
                .pending_approvals
                .lock()
                .expect("codex approvals lock");
            let keys: Vec<String> = approvals
                .iter()
                .filter(|(_, entry)| entry.connection.upgrade().is_none())
                .map(|(key, _)| key.clone())
                .collect();
            keys.into_iter()
                .filter_map(|key| approvals.remove(&key).map(|entry| (key, entry)))
                .collect()
        };
        for (tool_use_id, pending) in drained {
            emit(
                app,
                "claude:permission-resolved",
                &pending.session_id,
                "toolUseId",
                json!(tool_use_id),
            );
        }
    }
}

fn handle_server_message(
    app: &HostContext,
    state: &CodexAppServerState,
    pending: &Arc<PendingTable>,
    connection: &Weak<CodexConnection>,
    message: Value,
) {
    // JSON-RPC discrimination: a message carrying BOTH `method` and `id` is a
    // server->client REQUEST that requires a response (codex blocks the turn
    // until it gets one). `method` without `id` is a notification; `id`
    // without `method` is a response to one of our requests. Checking the
    // request case first also prevents a server request id from being
    // mis-consumed as a response when it numerically collides with one of our
    // pending request ids.
    if let Some(method) = message
        .get("method")
        .and_then(Value::as_str)
        .map(str::to_string)
    {
        let _notifications = state.inner.notification_lock.lock().expect("codex notification lock");
        let params = message.get("params").cloned().unwrap_or(Value::Null);
        let source_pid = connection.upgrade().map(|connection| connection.pid);
        let current_pid = state.connection_slot().lock().ok()
            .and_then(|connection| connection.as_ref().map(|connection| connection.pid));
        if source_pid != current_pid { return; }
        if let Some(session_id) = state.session_id_for_notification(&params)
            .filter(|_| !method.starts_with("account/") && !method.starts_with("config/")) {
            if !state.accepts_session_events(&session_id) {
                if let (Some(id), Some(connection)) = (message.get("id"), connection.upgrade()) {
                    let _ = connection.send_error_response(id.clone(), -32000, "Agent is restarting or has been replaced");
                }
                return;
            }
        }
        match message.get("id") {
            Some(id) if !id.is_null() => {
                handle_server_request(app, state, connection, id.clone(), &method, params);
            }
            _ => handle_notification(app, state, &method, params),
        }
        return;
    }

    if let Some(id) = message.get("id").and_then(Value::as_u64) {
        if let Some(tx) = pending.take(id) {
            let result = if let Some(error) = message.get("error") {
                let error_message = error
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("codex app-server error");
                if codex_debug_enabled() {
                    app_cmd::log_tauri(
                        app,
                        &format!(
                            "[codex-app-server] response id={id} error={}",
                            sanitize_login_error(error_message)
                        ),
                    );
                }
                Err(error_message.to_string())
            } else {
                Ok(message.get("result").cloned().unwrap_or(Value::Null))
            };
            let _ = tx.send(result);
        }
    }
}

fn handle_server_request(
    app: &HostContext,
    state: &CodexAppServerState,
    connection: &Weak<CodexConnection>,
    request_id: Value,
    method: &str,
    params: Value,
) {
    match method {
        "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" | MCP_ELICITATION => {
            state.handle_approval_request(app, connection, request_id, method, params);
        }
        _ => {
            // Unknown server->client request: answer with a JSON-RPC error so
            // codex never blocks the turn waiting for us.
            app_cmd::log_tauri(
                app,
                &format!("[codex-app-server] unhandled server request {method}; replying with method-not-found"),
            );
            if let Some(connection) = connection.upgrade() {
                let _ = connection.send_error_response(
                    request_id,
                    -32601,
                    &format!("better_agent_terminal does not handle {method}"),
                );
            }
        }
    }
}

fn handle_notification(
    app: &HostContext,
    state: &CodexAppServerState,
    method: &str,
    params: Value,
) {
    // Account-level notifications carry no thread/session id and must be
    // handled BEFORE the session-mapping requirement below drops them.
    if method == "account/login/completed" {
        state.handle_device_login_completed(app, &params);
        return;
    }
    if method == "account/rateLimits/updated" {
        // Not desktop-only: this feeds the desktop status line AND the usage
        // broadcast/pull that remote clients consume, including clients paired
        // with a headless host.
        crate::claude_usage::publish_codex_usage_update(app, &params);
        return;
    }
    let Some(session_id) = state.session_id_for_notification(&params) else {
        if codex_debug_enabled() {
            app_cmd::log_tauri(
                app,
                &format!("[codex-app-server] notification {method} skipped: no session mapping"),
            );
        }
        return;
    };
    if let Some((turn_id, active_turn_id)) =
        state.stale_turn_notification(&session_id, method, &params)
    {
        let warning_emitted = update_stale_turn_warning(
            app,
            state,
            &session_id,
            method,
            &turn_id,
            active_turn_id.as_deref(),
        );
        if !warning_emitted && matches!(method, "turn/completed" | "error") {
            log_codex(
                app,
                &session_id,
                format!(
                    "notification {method} ignored for stale turn={turn_id} activeTurn={}",
                    active_turn_id.as_deref().unwrap_or("none")
                ),
            );
        }
        return;
    }
    match method {
        "thread/started" => {
            log_codex(app, &session_id, "notification thread/started");
            if let Some(thread_id) = thread_id_from_params(&params).or_else(|| {
                params
                    .get("thread")
                    .and_then(|v| v.get("id"))
                    .and_then(Value::as_str)
                    .map(str::to_string)
            }) {
                state
                    .inner
                    .thread_to_session
                    .lock()
                    .expect("codex thread map lock")
                    .insert(thread_id.clone(), session_id.clone());
                if let Some(session) = state
                    .inner
                    .sessions
                    .lock()
                    .expect("codex sessions lock")
                    .get_mut(&session_id)
                {
                    session.thread_id = Some(thread_id);
                    emit(
                        app,
                        "claude:status",
                        &session_id,
                        "meta",
                        session.metadata(),
                    );
                }
            }
        }
        "turn/started" => {
            let turn_id = params
                .get("turn")
                .and_then(|v| v.get("id"))
                .and_then(Value::as_str)
                .map(str::to_string);
            log_codex(
                app,
                &session_id,
                format!(
                    "notification turn/started turn={}",
                    turn_id.as_deref().unwrap_or("none")
                ),
            );
            let pending_interrupt = {
                let mut sessions = state.inner.sessions.lock().expect("codex sessions lock");
                sessions.get_mut(&session_id).and_then(|session| {
                    if session.abort_requested {
                        session.is_running = false;
                        session.active_turn_id = None;
                        session.active_turn_key = None;
                        session.active_turn_started = false;
                        clear_runtime_status_if_set(session);
                        return session.thread_id.clone().zip(turn_id.clone());
                    }
                    session.is_running = true;
                    clear_runtime_status_if_set(session);
                    if session.last_turn_started_at.is_none() {
                        session.num_turns += 1;
                        session.last_turn_started_at = Some(Instant::now());
                        session.last_turn_first_token_ms = None;
                        session.last_turn_duration_ms = None;
                    }
                    session.active_turn_id = turn_id.clone();
                    if turn_id.is_some() {
                        session.active_turn_key = turn_id.clone();
                        session.active_turn_started = true;
                    }
                    None
                })
            };
            if let Some((thread_id, turn_id)) = pending_interrupt {
                log_codex(
                    app,
                    &session_id,
                    format!("turn/started arrived after abort; interrupting turn={turn_id}"),
                );
                let interrupt_app = app.clone();
                let interrupt_state = state.clone();
                let interrupt_session_id = session_id.clone();
                std::thread::spawn(move || {
                    match interrupt_state
                        .ensure_session_connection(&interrupt_app, &interrupt_session_id)
                        .and_then(|connection| {
                            connection.request_logged(
                                &interrupt_app,
                                &interrupt_session_id,
                                "turn/interrupt",
                                json!({ "threadId": thread_id, "turnId": turn_id }),
                                REQUEST_TIMEOUT,
                            )
                        }) {
                        Ok(_) => log_codex(
                            &interrupt_app,
                            &interrupt_session_id,
                            "late turn/interrupt ok",
                        ),
                        Err(err) => log_codex(
                            &interrupt_app,
                            &interrupt_session_id,
                            format!("late turn/interrupt failed: {err}"),
                        ),
                    }
                });
            }
            if let Some(meta) = state.get_session_meta(&session_id) {
                emit(app, "claude:status", &session_id, "meta", meta);
            }
        }
        "error" => {
            log_codex(
                app,
                &session_id,
                format!("notification error params={params}"),
            );
            handle_error_notification(app, state, &session_id, &params)
        }
        "turn/completed" => {
            log_codex(
                app,
                &session_id,
                format!(
                    "notification turn/completed status={}",
                    params
                        .get("turn")
                        .and_then(|v| v.get("status"))
                        .and_then(Value::as_str)
                        .unwrap_or("unknown")
                ),
            );
            handle_turn_completed(app, state, &session_id, &params)
        }
        "rawResponseItem/completed" => {
            if let Some(item) = params.get("item") {
                append_completed_reasoning_if_missing(app, state, &session_id, item);
            }
        }
        "thread/tokenUsage/updated" => handle_usage_updated(app, state, &session_id, &params),
        "item/started" => {
            if let Some(item) = params.get("item") {
                if item["type"] == "sleep" {
                    state.sleep_event(app, &session_id, &params, true);
                }
                handle_item_started(app, state, &session_id, item);
            }
        }
        "item/completed" => {
            if let Some(item) = params.get("item") {
                if item["type"] == "sleep" {
                    state.sleep_event(app, &session_id, &params, false);
                }
                handle_item_completed(app, state, &session_id, item);
            }
        }
        "item/agentMessage/delta" => {
            let delta = text_from_value(&params);
            if !delta.is_empty() {
                append_stream_delta(app, state, &session_id, "text", delta);
            }
        }
        "item/reasoning/summaryTextDelta" | "item/reasoning/textDelta" => {
            let delta = text_from_value(&params);
            if !delta.is_empty() {
                append_stream_delta(app, state, &session_id, "thinking", delta);
            }
        }
        "item/reasoning/summaryPartAdded" => {
            let separator = {
                let sessions = state.inner.sessions.lock().expect("codex sessions lock");
                sessions
                    .get(&session_id)
                    .and_then(|session| reasoning_part_separator(&session.thinking_text))
            };
            if let Some(separator) = separator {
                append_stream_delta(app, state, &session_id, "thinking", separator.to_string());
            }
        }
        "item/commandExecution/outputDelta" => {
            handle_command_execution_output_delta(app, state, &session_id, &params);
        }
        other if is_quiet_codex_notification(other) => {}
        other => log_codex(app, &session_id, format!("unhandled notification {other}")),
    }
}

fn update_stale_turn_warning(
    app: &HostContext,
    state: &CodexAppServerState,
    session_id: &str,
    method: &str,
    turn_id: &str,
    active_turn_id: Option<&str>,
) -> bool {
    let Some(message) = state.update_stale_turn_warning_message(session_id, turn_id, method) else {
        return false;
    };
    let count = message
        .get("staleEventCount")
        .and_then(Value::as_u64)
        .unwrap_or(1);
    app_cmd::log_tauri(
        app,
        &format!(
            "[codex-app-server:{}] WARNING: {method} ignored for stale turn={turn_id} activeTurn={} staleEvents={count}",
            short_session_id(session_id),
            active_turn_id.unwrap_or("none")
        ),
    );
    emit(app, "claude:message", session_id, "message", message);
    true
}

fn handle_error_notification(
    app: &HostContext,
    state: &CodexAppServerState,
    session_id: &str,
    params: &Value,
) {
    let message = params
        .get("error")
        .and_then(turn_error_message_from_value)
        .unwrap_or_else(|| "Codex turn failed.".to_string());
    if error_notification_will_retry(params) {
        let meta = preserve_retrying_turn(state, session_id, &message);
        log_codex(
            app,
            session_id,
            format!("retryable error; preserving active turn: {message}"),
        );
        if let Some(meta) = meta {
            emit(app, "claude:status", session_id, "meta", meta);
        }
        return;
    }
    state.fail_turn(app, session_id, message);
}

fn error_notification_will_retry(params: &Value) -> bool {
    params
        .get("willRetry")
        .or_else(|| params.get("will_retry"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

fn preserve_retrying_turn(
    state: &CodexAppServerState,
    session_id: &str,
    message: &str,
) -> Option<Value> {
    let mut sessions = state.inner.sessions.lock().expect("codex sessions lock");
    sessions.get_mut(session_id).and_then(|session| {
        if !session.is_running || session.abort_requested {
            return None;
        }
        set_runtime_status(session, "reconnecting", message);
        Some(session.metadata())
    })
}

fn append_stream_delta(
    app: &HostContext,
    state: &CodexAppServerState,
    session_id: &str,
    key: &str,
    delta: String,
) {
    {
        let mut sessions = state.inner.sessions.lock().expect("codex sessions lock");
        if let Some(session) = sessions.get_mut(session_id) {
            if session.last_turn_first_token_ms.is_none() {
                if let Some(started_at) = session.last_turn_started_at {
                    session.last_turn_first_token_ms =
                        Some(started_at.elapsed().as_millis() as u64);
                }
            }
            if key == "text" {
                session.assistant_text.push_str(&delta);
            } else {
                session.thinking_text.push_str(&delta);
            }
            clear_runtime_status(session);
        }
    }
    emit(
        app,
        "claude:stream",
        session_id,
        "data",
        json!({ key: delta }),
    );
}

fn append_completed_reasoning_if_missing(
    app: &HostContext,
    state: &CodexAppServerState,
    session_id: &str,
    item: &Value,
) {
    let delta = reasoning_text_from_item(item);
    if delta.trim().is_empty() {
        return;
    }
    let completed_id = item
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty());
    let should_emit = {
        let sessions = state.inner.sessions.lock().expect("codex sessions lock");
        sessions
            .get(session_id)
            .map(|session| {
                let already_committed = session.messages.iter().rev().take(8).any(|message| {
                    completed_id
                        .is_some_and(|id| message.get("id").and_then(Value::as_str) == Some(id))
                });
                session.thinking_text.trim().is_empty() && !already_committed
            })
            .unwrap_or(false)
    };
    if should_emit {
        append_stream_delta(app, state, session_id, "thinking", delta);
    }
}

fn handle_command_execution_output_delta(
    app: &HostContext,
    state: &CodexAppServerState,
    session_id: &str,
    params: &Value,
) {
    let Some(item_id) = params.get("itemId").and_then(Value::as_str) else {
        return;
    };
    let delta = params
        .get("delta")
        .and_then(Value::as_str)
        .map(sanitize_terminal_output)
        .unwrap_or_default();
    if delta.is_empty() {
        return;
    }
    let result = {
        let mut sessions = state.inner.sessions.lock().expect("codex sessions lock");
        let Some(session) = sessions.get_mut(session_id) else {
            return;
        };
        let output = session
            .command_outputs
            .entry(item_id.to_string())
            .or_default();
        output.push_str(&delta);
        let now = Instant::now();
        let should_emit = match session.command_output_last_emit.get(item_id) {
            Some(prev) => now.duration_since(*prev) >= COMMAND_OUTPUT_EMIT_INTERVAL,
            None => true,
        };
        if !should_emit {
            return;
        }
        session
            .command_output_last_emit
            .insert(item_id.to_string(), now);
        let output_snapshot = output.snapshot();
        update_session_tool_call(
            session,
            item_id,
            json!({
                "status": "running",
                "result": output_snapshot,
            }),
        );
        output_snapshot
    };
    emit(
        app,
        "claude:tool-result",
        session_id,
        "result",
        json!({
            "id": item_id,
            "status": "running",
            "result": result,
        }),
    );
}

fn completed_command_execution_result(
    state: &CodexAppServerState,
    session_id: &str,
    item: &Value,
) -> Option<String> {
    let item_id = item_id(item);
    let raw = item
        .get("aggregatedOutput")
        .or_else(|| item.get("result"))
        .or_else(|| item.get("error"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let accumulated = {
        let mut sessions = state.inner.sessions.lock().expect("codex sessions lock");
        sessions.get_mut(session_id).and_then(|session| {
            session.command_output_last_emit.remove(&item_id);
            session.command_outputs.remove(&item_id)
        })
    };
    // The app-server's aggregatedOutput is the whole thing; bound it the same
    // way as the streamed buffer so a completed tool row cannot carry megabytes
    // into session state, the webview and every remote client.
    raw.map(|value| BoundedCommandOutput::from_text(&sanitize_terminal_output(&value)).snapshot())
        .or_else(|| accumulated.map(|output| output.snapshot()))
}

fn handle_item_started(
    app: &HostContext,
    state: &CodexAppServerState,
    session_id: &str,
    item: &Value,
) {
    let cleared_meta = {
        let mut sessions = state.inner.sessions.lock().expect("codex sessions lock");
        sessions.get_mut(session_id).and_then(|session| {
            if clear_runtime_status_if_set(session) {
                Some(session.metadata())
            } else {
                None
            }
        })
    };
    if let Some(meta) = cleared_meta {
        emit(app, "claude:status", session_id, "meta", meta);
    }

    match item_type(item) {
        Some("agentMessage") => {
            if let Some(session) = state
                .inner
                .sessions
                .lock()
                .expect("codex sessions lock")
                .get_mut(session_id)
            {
                session.assistant_text.clear();
            }
        }
        Some("commandExecution") => {
            let id = item_id(item);
            let tool_call = json!({
                "id": id,
                "sessionId": session_id,
                "toolName": "Bash",
                "input": { "command": item.get("command").and_then(Value::as_str).unwrap_or("") },
                "status": tool_status(item),
                "timestamp": now_millis(),
            });
            {
                let mut sessions = state.inner.sessions.lock().expect("codex sessions lock");
                if let Some(session) = sessions.get_mut(session_id) {
                    session.command_outputs.entry(id.clone()).or_default();
                    upsert_session_tool_call(session, tool_call.clone());
                }
            }
            emit(app, "claude:tool-use", session_id, "toolCall", tool_call);
        }
        Some("fileChange") => {
            let tool_call = json!({
                "id": item_id(item),
                "sessionId": session_id,
                "toolName": "Edit",
                "input": file_change_input(item.get("changes").unwrap_or(&Value::Null)),
                "status": tool_status(item),
                "timestamp": now_millis(),
            });
            if let Some(session) = state
                .inner
                .sessions
                .lock()
                .expect("codex sessions lock")
                .get_mut(session_id)
            {
                upsert_session_tool_call(session, tool_call.clone());
            }
            emit(app, "claude:tool-use", session_id, "toolCall", tool_call);
        }
        Some("mcpToolCall") => {
            let name = match (
                item.get("server").and_then(Value::as_str),
                item.get("tool").and_then(Value::as_str),
            ) {
                (Some(server), Some(tool)) => format!("{server}/{tool}"),
                (_, Some(tool)) => tool.to_string(),
                _ => "MCP".to_string(),
            };
            let tool_call = json!({
                "id": item_id(item),
                "sessionId": session_id,
                "toolName": name,
                "input": item.get("arguments").cloned().unwrap_or_else(|| json!({})),
                "status": tool_status(item),
                "timestamp": now_millis(),
            });
            if let Some(session) = state
                .inner
                .sessions
                .lock()
                .expect("codex sessions lock")
                .get_mut(session_id)
            {
                upsert_session_tool_call(session, tool_call.clone());
            }
            emit(app, "claude:tool-use", session_id, "toolCall", tool_call);
        }
        Some("webSearch") => {
            let tool_call = json!({
                "id": item_id(item),
                "sessionId": session_id,
                "toolName": "WebSearch",
                "input": web_search_input(item),
                "status": "running",
                "timestamp": now_millis(),
            });
            if let Some(session) = state
                .inner
                .sessions
                .lock()
                .expect("codex sessions lock")
                .get_mut(session_id)
            {
                upsert_session_tool_call(session, tool_call.clone());
            }
            emit(app, "claude:tool-use", session_id, "toolCall", tool_call);
        }
        // Everything below is an item type Codex has been sending all along and
        // bat used to drop on the floor. None of them need bespoke rendering —
        // an honest tool row beats a silent gap in the transcript.
        Some("imageGeneration") => {
            // "image_gen" is the name CodexAgentPanel keys its image card on.
            push_tool_call(
                app,
                state,
                session_id,
                started_tool_call(
                    session_id,
                    item,
                    "image_gen",
                    json!({ "prompt": first_str(item, &["revisedPrompt", "prompt"]).unwrap_or("") }),
                ),
            );
        }
        Some("imageView") => {
            // The same card renders this: an image the agent opened rather than
            // drew, but a path on disk either way.
            push_tool_call(
                app,
                state,
                session_id,
                started_tool_call(
                    session_id,
                    item,
                    "image_view",
                    json!({ "path": first_str(item, &["path"]).unwrap_or("") }),
                ),
            );
        }
        Some("dynamicToolCall") => {
            let name = match (
                item.get("namespace").and_then(Value::as_str),
                item.get("tool").and_then(Value::as_str),
            ) {
                (Some(namespace), Some(tool)) => format!("{namespace}/{tool}"),
                (_, Some(tool)) => tool.to_string(),
                _ => "Tool".to_string(),
            };
            let input = item.get("arguments").cloned().unwrap_or_else(|| json!({}));
            push_tool_call(
                app,
                state,
                session_id,
                started_tool_call(session_id, item, &name, input),
            );
        }
        Some("collabAgentToolCall") => {
            let name = first_str(item, &["tool"]).unwrap_or("collab");
            push_tool_call(
                app,
                state,
                session_id,
                started_tool_call(
                    session_id,
                    item,
                    name,
                    json!({
                        "prompt": first_str(item, &["prompt"]).unwrap_or(""),
                        "model": item.get("model").cloned(),
                    }),
                ),
            );
        }
        Some("subAgentActivity") => {
            push_tool_call(
                app,
                state,
                session_id,
                started_tool_call(
                    session_id,
                    item,
                    "subagent",
                    json!({
                        "kind": first_str(item, &["kind"]).unwrap_or(""),
                        "agent": first_str(item, &["agentPath"]).unwrap_or(""),
                    }),
                ),
            );
        }
        Some("plan") => {
            push_tool_call(
                app,
                state,
                session_id,
                started_tool_call(
                    session_id,
                    item,
                    "plan",
                    json!({ "text": first_str(item, &["text"]).unwrap_or("") }),
                ),
            );
        }
        Some("sleep") => {
            push_tool_call(
                app,
                state,
                session_id,
                started_tool_call(
                    session_id,
                    item,
                    "sleep",
                    json!({ "durationMs": item.get("durationMs").cloned() }),
                ),
            );
        }
        Some("contextCompaction") => {
            // Codex auto-compacts at 90% of the context window. Surface it the
            // same way the Claude side does: a runtime status the panel renders
            // in place of the bare "thinking" spinner, with elapsed time.
            let meta = {
                let mut sessions = state.inner.sessions.lock().expect("codex sessions lock");
                sessions.get_mut(session_id).map(|session| {
                    set_runtime_status(
                        session,
                        "compacting",
                        "Codex is compacting the conversation context.",
                    );
                    session.metadata()
                })
            };
            if let Some(meta) = meta {
                emit(app, "claude:status", session_id, "meta", meta);
            }
        }
        // Reasoning streams through summaryTextDelta and is committed on
        // item/completed; user messages are our own echo. Neither needs a
        // log line per turn.
        Some("reasoning" | "userMessage") => {}
        other => log_codex(
            app,
            session_id,
            format!("item/started: unhandled item type {:?}", other),
        ),
    }
}

fn handle_item_completed(
    app: &HostContext,
    state: &CodexAppServerState,
    session_id: &str,
    item: &Value,
) {
    if item_type(item) == Some("reasoning") {
        let message = {
            let mut sessions = state.inner.sessions.lock().expect("codex sessions lock");
            let Some(session) = sessions.get_mut(session_id) else {
                return;
            };
            let message = completed_reasoning_message(session_id, &mut session.thinking_text, item);
            if let Some(message) = message {
                let duplicate = session.messages.iter().any(|existing| {
                    existing.get("id").and_then(Value::as_str)
                        == message.get("id").and_then(Value::as_str)
                });
                if duplicate {
                    None
                } else {
                    push_session_item(session, message.clone());
                    Some(message)
                }
            } else {
                None
            }
        };
        if let Some(message) = message {
            emit(app, "claude:message", session_id, "message", message);
        }
        return;
    }

    if item_type(item) == Some("agentMessage") {
        let text = text_from_value(item);
        let (content, thinking) = {
            let mut sessions = state.inner.sessions.lock().expect("codex sessions lock");
            let Some(session) = sessions.get_mut(session_id) else {
                return;
            };
            let content = if text.trim().is_empty() {
                session.assistant_text.clone()
            } else {
                text
            };
            // A fallback reasoning buffer belongs only to this assistant item.
            // Taking it prevents later reasoning/tool phases in the same turn
            // from inheriting and re-emitting an already displayed summary.
            let thinking = std::mem::take(&mut session.thinking_text);
            if !content.trim().is_empty() {
                let mut msg = json!({
                    "id": format!("assistant-{}", now_millis()),
                    "sessionId": session_id,
                    "role": "assistant",
                    "content": content,
                    "timestamp": now_millis(),
                });
                if !thinking.is_empty() {
                    msg["thinking"] = json!(thinking);
                }
                push_session_item(session, msg.clone());
                (Some(msg), None)
            } else {
                (None, Some(()))
            }
        };
        if let Some(msg) = content {
            emit(app, "claude:message", session_id, "message", msg);
        }
        let _ = thinking;
        return;
    }

    match item_type(item) {
        Some("commandExecution") => {
            let result = completed_command_execution_result(state, session_id, item);
            let tool_result = json!({
                "id": item_id(item),
                "status": tool_status(item),
                "result": result,
            });
            if let Some(session) = state
                .inner
                .sessions
                .lock()
                .expect("codex sessions lock")
                .get_mut(session_id)
            {
                update_session_tool_call(session, &item_id(item), tool_result.clone());
            }
            emit(app, "claude:tool-result", session_id, "result", tool_result);
        }
        Some("fileChange") => {
            let mut tool_result = completed_tool_result(item);
            let input = file_change_input(item.get("changes").unwrap_or(&Value::Null));
            if input["changes"].as_array().is_some_and(|changes| !changes.is_empty()) {
                tool_result["input"] = input;
            }
            if let Some(session) = state
                .inner
                .sessions
                .lock()
                .expect("codex sessions lock")
                .get_mut(session_id)
            {
                update_session_tool_call(session, &item_id(item), tool_result.clone());
            }
            emit(app, "claude:tool-result", session_id, "result", tool_result);
        }
        Some("mcpToolCall" | "webSearch") => {
            let tool_result = completed_tool_result(item);
            if let Some(session) = state
                .inner
                .sessions
                .lock()
                .expect("codex sessions lock")
                .get_mut(session_id)
            {
                update_session_tool_call(session, &item_id(item), tool_result.clone());
            }
            emit(app, "claude:tool-result", session_id, "result", tool_result);
        }
        Some("imageGeneration") => {
            // Fall back to whatever the item carried when there is no saved
            // path, so a failed generation still surfaces its error instead of
            // rendering as an empty card.
            let result = image_generation_result(item)
                .map(Value::String)
                .or_else(|| tool_result_value(item));
            let mut tool_result = json!({
                "id": item_id(item),
                "status": completed_tool_status(item),
                "result": result,
            });
            if let Some(prompt) = first_str(item, &["revisedPrompt", "prompt"]) {
                tool_result["input"] = json!({ "prompt": prompt });
            }
            push_tool_result(app, state, session_id, tool_result);
        }
        Some("imageView") => {
            push_tool_result(
                app,
                state,
                session_id,
                json!({
                    "id": item_id(item),
                    "status": completed_tool_status(item),
                    "result": image_view_result(item).map(Value::String).or_else(|| tool_result_value(item)),
                }),
            );
        }
        Some("dynamicToolCall") => {
            // contentItems is a list of inputText/inputImage blocks;
            // text_from_value keeps the prose and drops the rest.
            let text = text_from_value(item.get("contentItems").unwrap_or(&Value::Null));
            push_tool_result(
                app,
                state,
                session_id,
                json!({
                    "id": item_id(item),
                    "status": completed_tool_status(item),
                    "result": if text.is_empty() { tool_result_value(item) } else { Some(json!(text)) },
                }),
            );
        }
        Some("collabAgentToolCall" | "subAgentActivity" | "sleep") => {
            push_tool_result(
                app,
                state,
                session_id,
                json!({
                    "id": item_id(item),
                    "status": completed_tool_status(item),
                    "result": tool_result_value(item),
                }),
            );
        }
        Some("plan") => {
            push_tool_result(
                app,
                state,
                session_id,
                json!({
                    "id": item_id(item),
                    "status": "completed",
                    "input": { "text": first_str(item, &["text"]).unwrap_or("") },
                    "result": first_str(item, &["text"]),
                }),
            );
        }
        Some("contextCompaction") => {
            let meta = {
                let mut sessions = state.inner.sessions.lock().expect("codex sessions lock");
                sessions.get_mut(session_id).and_then(|session| {
                    if clear_runtime_status_if_set(session) {
                        Some(session.metadata())
                    } else {
                        None
                    }
                })
            };
            if let Some(meta) = meta {
                emit(app, "claude:status", session_id, "meta", meta);
            }
            log_codex(app, session_id, "context compaction finished".to_string());
        }
        Some("userMessage") => {}
        other => log_codex(
            app,
            session_id,
            format!("item/completed: unhandled item type {:?}", other),
        ),
    }
}

fn handle_usage_updated(
    app: &HostContext,
    state: &CodexAppServerState,
    session_id: &str,
    params: &Value,
) {
    let mut sessions = state.inner.sessions.lock().expect("codex sessions lock");
    let Some(session) = sessions.get_mut(session_id) else {
        return;
    };
    if turn_id_from_params(params).is_some_and(|turn| turn_is_stale_for_session(session, "thread/tokenUsage/updated", &turn)) {
        return;
    }
    update_session_usage(session, params);
    if session.persistent_running() {
        session.persistent.usage(
            session.input_tokens.saturating_add(session.output_tokens),
            session.last_input_tokens.saturating_add(session.last_output_tokens),
        );
    }
    emit(app, "claude:status", session_id, "meta", session.metadata());
}

fn update_session_usage(session: &mut CodexSession, params: &Value) {
    let usage = params
        .get("tokenUsage")
        .or_else(|| params.get("token_usage"))
        .or_else(|| params.get("usage"))
        .unwrap_or(params);
    let cumulative_usage = usage_section(
        usage,
        &[
            "total",
            "cumulative",
            "totalTokenUsage",
            "total_token_usage",
        ],
    )
    .unwrap_or(usage);
    let last_usage = usage_section(usage, &["last", "lastTokenUsage", "last_token_usage"])
        .unwrap_or(cumulative_usage);

    if let Some(v) = read_usage_u64(cumulative_usage, &["inputTokens", "input_tokens", "input"]) {
        session.input_tokens = v;
    }
    if let Some(v) = read_usage_u64(
        cumulative_usage,
        &["outputTokens", "output_tokens", "output"],
    ) {
        session.output_tokens = v;
    }
    if let Some(v) = read_usage_u64(
        cumulative_usage,
        &[
            "cacheReadTokens",
            "cachedInputTokens",
            "cached_input_tokens",
            "cache_read_tokens",
        ],
    ) {
        session.cache_read_tokens = v;
    }
    update_session_last_usage(session, last_usage);
    if let Some(v) = read_usage_u64(usage, &["modelContextWindow", "model_context_window"])
        .filter(|value| *value > 0)
    {
        session.context_window = v;
    }
}

fn usage_section<'a>(usage: &'a Value, keys: &[&str]) -> Option<&'a Value> {
    keys.iter()
        .find_map(|key| usage.get(*key))
        .filter(|value| value.is_object())
}

fn update_session_last_usage(session: &mut CodexSession, usage: &Value) {
    if let Some(v) = read_usage_u64(usage, &["inputTokens", "input_tokens", "input"]) {
        session.last_input_tokens = v;
    }
    if let Some(v) = read_usage_u64(usage, &["outputTokens", "output_tokens", "output"]) {
        session.last_output_tokens = v;
    }
    if let Some(v) = read_usage_u64(
        usage,
        &[
            "cacheReadTokens",
            "cachedInputTokens",
            "cached_input_tokens",
            "cache_read_tokens",
        ],
    ) {
        session.last_cache_read_tokens = v;
    }
}

fn read_usage_u64(usage: &Value, keys: &[&str]) -> Option<u64> {
    for key in keys {
        if let Some(value) = usage.get(*key).and_then(Value::as_u64) {
            return Some(value);
        }
    }
    for nested_key in ["total", "cumulative", "usage"] {
        if let Some(value) = usage
            .get(nested_key)
            .and_then(|nested| read_usage_u64(nested, keys))
        {
            return Some(value);
        }
    }
    None
}

fn handle_turn_completed(
    app: &HostContext,
    state: &CodexAppServerState,
    session_id: &str,
    params: &Value,
) {
    state.touch_connection_activity();
    let (reason, result, meta, error_message, turn_id, thread_id, approvals) = {
        let mut sessions = state.inner.sessions.lock().expect("codex sessions lock");
        let Some(session) = sessions.get_mut(session_id) else {
            return;
        };
        // The early notification filter runs before logging and other work.
        // A replacement can install its images in that gap. Recheck under the
        // same lock that protects the state transition and file cleanup.
        if let Some(id) = turn_id_from_params(params) {
            if turn_is_stale_for_session(session, "turn/completed", &id) {
                drop(sessions);
                log_codex(app, session_id, format!("late completion ignored at state update turn={id}"));
                return;
            }
        }
        // Capture only this turn's approvals before another send can start.
        // Answer them after releasing the sessions lock, so an IPC response
        // or event callback never runs while that lock is held.
        let approvals = state.take_pending_approvals(session_id);
        let turn = params.get("turn").unwrap_or(params);
        let turn_id = turn_id_from_params(params)
            .or_else(|| session.active_turn_id.clone())
            .or_else(|| turn.get("id").and_then(Value::as_str).map(str::to_string))
            .or_else(|| session.active_turn_key.clone());
        let thread_id = session.thread_id.clone();
        session.is_running = false;
        session.active_turn_id = None;
        session.active_turn_key = None;
        session.active_turn_started = false;
        session.abort_requested = false;
        clear_runtime_status(session);
        cleanup_session_temp_images(session);
        session.command_outputs.clear();
        if let Some(usage) = turn.get("usage") {
            // turn.completed.usage is per-turn, not lifetime cumulative. It is
            // a fallback for app-server versions that omit tokenUsage.last.
            update_session_last_usage(session, usage);
            if session.input_tokens == 0 && session.output_tokens == 0 {
                session.input_tokens = session.last_input_tokens;
                session.output_tokens = session.last_output_tokens;
                session.cache_read_tokens = session.last_cache_read_tokens;
            }
        }
        if let Some(started_at) = session.last_turn_started_at {
            session.last_turn_duration_ms = Some(started_at.elapsed().as_millis() as u64);
        }
        let status = turn
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("completed");
        let reason = match status {
            "interrupted" => "aborted",
            "failed" => "error",
            _ => "completed",
        };
        let error_message = if reason == "error" {
            turn.get("error")
                .and_then(turn_error_message_from_value)
                .unwrap_or_else(|| "Codex turn failed.".to_string())
        } else {
            String::new()
        };
        let result = session.assistant_text.clone();
        (
            reason.to_string(),
            result,
            session.metadata(),
            error_message,
            turn_id,
            thread_id,
            approvals,
        )
    };
    CodexAppServerState::cancel_approvals(app, approvals);
    emit(app, "claude:status", session_id, "meta", meta);
    if reason == "completed" {
        state.mark_shared_auth_valid(app, "turn-completed");
        emit(
            app,
            "claude:result",
            session_id,
            "result",
            json!({ "subtype": "success", "result": if result.is_empty() { Value::Null } else { json!(result) }, "totalCost": 0 }),
        );
    } else if reason == "error" {
        if CodexAppServerState::auth_failure_message(&error_message) {
            state.mark_shared_auth_needs_login(app, &error_message);
        }
        emit(
            app,
            "claude:error",
            session_id,
            "error",
            json!(error_message),
        );
    }
    emit(
        app,
        "claude:turn-end",
        session_id,
        "payload",
        if reason == "error" {
            json!({ "reason": reason, "error": error_message, "turnId": turn_id, "sdkSessionId": thread_id })
        } else {
            json!({ "reason": reason, "result": result, "turnId": turn_id, "sdkSessionId": thread_id })
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;

    #[test]
    fn bounded_command_output_keeps_small_output_verbatim() {
        let mut output = BoundedCommandOutput::default();
        output.push_str("hello ");
        output.push_str("world");
        assert_eq!(output.snapshot(), "hello world");
        assert_eq!(output.dropped_bytes, 0);
    }

    #[test]
    fn bounded_command_output_keeps_head_and_latest_tail() {
        let mut output = BoundedCommandOutput::default();
        let total = 4 * 1024 * 1024;
        let mut last_chunk = String::new();
        for i in 0..(total / 1024) {
            let chunk = format!("{i:07}") + &"x".repeat(1024 - 8) + "\n";
            assert_eq!(chunk.len(), 1024);
            output.push_str(&chunk);
            last_chunk = chunk;
        }
        let snapshot = output.snapshot();
        assert!(snapshot.starts_with("0000000xxx"), "head kept");
        assert!(snapshot.ends_with(&last_chunk), "latest output kept");
        assert!(snapshot.contains("bytes of output omitted by BAT"));
        assert_eq!(output.head.len(), COMMAND_OUTPUT_HEAD_LIMIT);
        assert_eq!(output.tail.len(), COMMAND_OUTPUT_TAIL_LIMIT);
        assert_eq!(
            output.head.len() + output.tail.len() + output.dropped_bytes,
            total
        );
        assert!(snapshot.len() < COMMAND_OUTPUT_HEAD_LIMIT + COMMAND_OUTPUT_TAIL_LIMIT + 128);
    }

    #[test]
    fn bounded_command_output_single_huge_delta_keeps_only_the_end() {
        let mut output = BoundedCommandOutput::default();
        output.push_str("old tail");
        let huge = "a".repeat(COMMAND_OUTPUT_HEAD_LIMIT)
            + &"b".repeat(COMMAND_OUTPUT_TAIL_LIMIT * 3)
            + "END";
        output.push_str(&huge);
        let snapshot = output.snapshot();
        assert!(snapshot.starts_with("old tail"));
        assert!(snapshot.ends_with("END"));
        assert_eq!(output.tail.len(), COMMAND_OUTPUT_TAIL_LIMIT);
        assert_eq!(
            output.head.len() + output.tail.len() + output.dropped_bytes,
            8 + huge.len()
        );
    }

    #[test]
    fn bounded_command_output_never_splits_a_multibyte_char() {
        let mut output = BoundedCommandOutput::default();
        // 3-byte chars whose count is not aligned to either limit.
        let chunk = "\u{4e2d}".repeat(1000);
        for _ in 0..40 {
            output.push_str(&chunk);
        }
        let snapshot = output.snapshot();
        assert!(output.head.len() <= COMMAND_OUTPUT_HEAD_LIMIT);
        assert!(output.tail.len() <= COMMAND_OUTPUT_TAIL_LIMIT);
        assert!(snapshot.chars().all(|c| c == '\u{4e2d}' || c.is_ascii()));
    }

    #[test]
    fn bounded_command_output_from_text_bounds_completed_results() {
        let text = "h".repeat(COMMAND_OUTPUT_HEAD_LIMIT)
            + &"m".repeat(1_000_000)
            + &"t".repeat(COMMAND_OUTPUT_TAIL_LIMIT);
        let snapshot = BoundedCommandOutput::from_text(&text).snapshot();
        assert!(snapshot.starts_with(&"h".repeat(COMMAND_OUTPUT_HEAD_LIMIT)));
        assert!(snapshot.ends_with(&"t".repeat(COMMAND_OUTPUT_TAIL_LIMIT)));
        assert!(snapshot.contains("[... 1000000 bytes of output omitted by BAT ...]"));
    }

    #[test]
    fn reasoning_part_separator_only_between_parts() {
        assert_eq!(reasoning_part_separator(""), None);
        assert_eq!(reasoning_part_separator("   "), None);
        assert_eq!(reasoning_part_separator("First part."), Some("\n\n"));
        assert_eq!(reasoning_part_separator("First part.\n\n"), None);
    }

    #[test]
    fn quiet_codex_notifications_skip_the_unhandled_log() {
        assert!(is_quiet_codex_notification("turn/diff/updated"));
        assert!(is_quiet_codex_notification("thread/status/changed"));
        assert!(is_quiet_codex_notification("mcpServer/startupStatus/updated"));
        assert!(!is_quiet_codex_notification("warning"));
        assert!(!is_quiet_codex_notification("item/reasoning/summaryPartAdded"));
    }

    #[test]
    fn daybreak_blue_requires_host_opt_in_and_live_model_access() {
        let catalog = json!({ "data": [
            {"model":"gpt-6-sol","availableAccessPrograms":{"cyber":["standard","daybreakBlue"],"daybreakAvailability":"available"}},
            {"model":"gpt-6.2-sol","availableAccessPrograms":{"cyber":["standard"]}},
            {"model":"gpt-6-cyber","availableAccessPrograms":{"cyber":["daybreakRed"]}},
            {"model":"hidden","hidden":true,"availableAccessPrograms":{"cyber":["daybreakBlue"]}},
            {"model":"old"}
        ]});
        let lookup = || Ok(blue_models_from_catalog(&catalog));
        let disabled: CodexSettingsProbe = serde_json::from_value(json!({})).unwrap();
        let enabled: CodexSettingsProbe = serde_json::from_value(json!({"codexBlueMode":true})).unwrap();
        assert!(!use_blue_for_turn(disabled.codex_blue_mode, "gpt-6-sol", || panic!("unexpected lookup")));
        assert!(!use_blue_for_turn(true, "fugu", || panic!("unexpected lookup")));
        assert_eq!(lookup().unwrap(), vec!["gpt-6-sol"]);
        assert!(use_blue_for_turn(enabled.codex_blue_mode, "gpt-6-sol:872k", lookup));
        assert!(!use_blue_for_turn(true, "gpt-6.2-sol", lookup));
        assert!(!use_blue_for_turn(true, "gpt-6-sol", || Ok(vec![])));
        assert!(!use_blue_for_turn(true, "gpt-6-sol", || Err("offline".into())));
        let mut params = build_turn_start_params("t", json!([]), "gpt-6-sol:872k", "high", "never", "read-only", true);
        apply_blue_mode(&mut params, true);
        assert_eq!(params["model"], "gpt-6-sol");
        assert_eq!(params["cyberAccessProgram"], "daybreakBlue");
        assert_eq!(params["serviceTier"], "fast");
        apply_blue_mode(&mut params, false);
        assert_eq!(params["cyberAccessProgram"], "standard");
        let mut other = json!({"model":"fugu"});
        apply_blue_mode(&mut other, false);
        assert!(other.get("cyberAccessProgram").is_none());
    }

    fn test_codex_session() -> CodexSession {
        CodexSession {
            session_id: "session-1".to_string(),
            thread_id: Some("thread-1".to_string()),
            thread_has_started_turn: true,
            cwd: "/repo".to_string(),
            model: "gpt-5.6-sol".to_string(),
            sandbox_mode: "workspace-write".to_string(),
            approval_policy: "on-request".to_string(),
            effort: "high".to_string(),
            fast_mode: false,
            fast_mode_epoch: 0,
            turn_fast_mode: false,
            turn_blue_model: None,
            persistent: Default::default(),
            fast_mode_data_dir: None,
            context_window: GPT_5_6_CONTEXT_WINDOW_FALLBACK,
            start_time: Instant::now(),
            active_turn_id: Some("turn-1".to_string()),
            active_turn_key: Some("turn-1".to_string()),
            active_turn_started: true,
            assistant_text: String::new(),
            thinking_text: String::new(),
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            last_input_tokens: 0,
            last_output_tokens: 0,
            last_cache_read_tokens: 0,
            num_turns: 1,
            last_turn_started_at: Some(Instant::now()),
            last_turn_first_token_ms: None,
            last_turn_duration_ms: None,
            messages: Vec::new(),
            remote_history: Default::default(),
            temporary_image_paths: Vec::new(),
            command_outputs: HashMap::new(),
            command_output_last_emit: HashMap::new(),
            runtime_status: None,
            runtime_message: None,
            runtime_status_started_at: None,
            is_running: true,
            is_resting: false,
            abort_requested: false,
            ignored_turn_ids: Vec::new(),
            warned_stale_turn_ids: Vec::new(),
            stale_turn_event_counts: HashMap::new(),
        }
    }

    #[cfg(not(feature = "desktop"))]
    impl CodexAppServerState {
        pub(crate) fn seed_remote_history_test(&self) {
            let mut session = test_codex_session();
            session.messages.clear();
            for i in 0..350 {
                push_session_item(&mut session, json!({"id":i.to_string(), "role":"assistant","content":"row"}));
            }
            push_session_item(&mut session, json!({"id":"large","toolName":"Read","input":{},"result":"x".repeat(5_000_000)}));
            self.inner.sessions.lock().unwrap().insert("session-1".into(), session);
        }
    }

    #[cfg(not(feature = "desktop"))]
    fn session_sync_test_host() -> (HostContext, Arc<Mutex<Vec<(String, Value)>>>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        let captured = events.clone();
        let mut host = crate::host_context::HeadlessHost::new(None, Arc::new(move |topic, payload| {
            captured.lock().unwrap().push((topic.into(), payload.clone()));
        }));
        host.manage(crate::event_hub::RuntimeEventHubState::default());
        host.manage(crate::commands::notification::AgentNotificationState::default());
        (HostContext::from_headless(Arc::new(host)), events)
    }

    #[test]
    fn persistent_effort_only_overrides_the_current_session() {
        let mut session = test_codex_session();
        session.model = "gpt-6.3-astra:872k".into();
        session.persistent.limits = Some(Default::default());
        let params = build_turn_start_params(
            "thread-1", json!([]), &session.model, session.turn_effort(),
            &session.approval_policy, &session.sandbox_mode, false,
        );
        assert_eq!(params["effort"], "persistent");
        assert_eq!(params["model"], "gpt-6.3-astra");
        assert_eq!(session.metadata()["effort"], "persistent");
        assert_eq!(session.effort, "high");
        session.persistent = Default::default();
        assert_eq!(session.turn_effort(), "high");
    }

    // Supply one JSON-RPC acknowledgement to the existing test connection.
    // This exercises the real sender and host event paths without an API turn.
    #[cfg(not(feature = "desktop"))]
    fn persistent_test_reply(state: &CodexAppServerState, response: Value) {
        let connection = reload_test_connection();
        let pending = connection.pending.clone();
        *state.inner.connection.lock().unwrap() = Some(connection);
        std::thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(10);
            while Instant::now() < deadline {
                if let Some(tx) = pending.take(1) {
                    let _ = tx.send(Ok(response));
                    return;
                }
                std::thread::sleep(Duration::from_millis(5));
            }
        });
    }

    #[test]
    #[cfg(not(feature = "desktop"))]
    fn steer_media_stays_with_the_acknowledged_turn() {
        let (app, _) = session_sync_test_host();
        let state = CodexAppServerState::default();
        let id = "session-1";
        let mut session = test_codex_session();
        let image = "data:image/png;base64,aGVsbG8=";
        let original = data_url_to_temp_image(image).unwrap();
        session.temporary_image_paths.push(original.clone());
        state.inner.sessions.lock().unwrap().insert(id.into(), session);
        let audio = env::temp_dir().join(format!("bat-steer-{}.wav", std::process::id()));
        fs::write(&audio, b"audio").unwrap();
        let request = json!({
            "op":"steer", "expectedTurnId":"turn-1", "images":[image], "audioPaths":[audio]
        });
        assert!(state.turn_control(&app, id, request.clone()).unwrap_err().contains("Astra"));
        state.inner.sessions.lock().unwrap().get_mut(id).unwrap().model = "gpt-6.3-astra:872k".into();
        persistent_test_reply(&state, json!({"turnId":"other"}));
        assert!(state.turn_control(&app, id, request.clone()).is_err());
        assert_eq!(state.session_state_for_client(id, true).unwrap()["messages"], json!([]));
        assert!(original.is_file());

        persistent_test_reply(&state, json!({"turnId":"turn-1"}));
        state.turn_control(&app, id, request).unwrap();
        let snapshot = state.session_state_for_client(id, true).unwrap();
        assert_eq!(snapshot["meta"]["activeTurnId"], "turn-1");
        assert_eq!(snapshot["isStreaming"], true);
        assert_eq!(snapshot["messages"][0]["kind"], "steer");
        assert_eq!(snapshot["messages"][0]["content"], format!(
            "Please analyze the attached media.\n[1 image attached]\n[Audio: {}]",
            audio.file_name().unwrap().to_string_lossy()
        ));
        let paths = state.inner.sessions.lock().unwrap()[id].temporary_image_paths.clone();
        assert_eq!(paths.len(), 2);
        assert_eq!(paths[0], original);
        assert!(paths.iter().all(|p| p.is_file()));
        handle_turn_completed(&app, &state, id, &json!({
            "threadId":"thread-1", "turn":{"id":"turn-1","status":"completed"}
        }));
        assert!(paths.iter().all(|p| !p.exists()));
        assert_eq!(fs::read(&audio).unwrap(), b"audio");
        fs::remove_file(audio).unwrap();
    }

    #[test]
    #[cfg(not(feature = "desktop"))]
    fn persistent_steer_requires_ack_and_limit_stops_the_same_turn_without_a_client() {
        let (app, events) = session_sync_test_host();
        let state = CodexAppServerState::default();
        let id = "session-1";
        let mut session = test_codex_session();
        session.persistent.limits = Some(persistent::Limits { tokens: 10, minutes: 0 });
        let started = session.persistent.begin(0, false).unwrap();
        session.assistant_text = "partial".into();
        state.inner.sessions.lock().unwrap().insert(id.into(), session);

        let request = json!({"op":"steer", "expectedTurnId":"turn-1", "text":"keep testing"});
        persistent_test_reply(&state, json!({"turnId":"other"}));
        assert!(state.turn_control(&app, id, request.clone()).is_err());
        assert_eq!(state.session_state_for_client(id, true).unwrap()["messages"], json!([]));

        persistent_test_reply(&state, json!({"turnId":"turn-1"}));
        let reply = state.turn_control(&app, id, request).unwrap();
        assert_eq!(reply["turnId"], "turn-1");
        let snapshot = state.session_state_for_client(id, true).unwrap();
        assert_eq!(snapshot["messages"][0]["kind"], "steer");
        assert_eq!(snapshot["streamingText"], "partial");
        assert_eq!(snapshot["isStreaming"], true);
        assert_eq!(snapshot["meta"]["activeTurnId"], "turn-1");

        persistent_test_reply(&state, json!({}));
        state.watch_limits(&app, id, started);
        handle_usage_updated(&app, &state, id, &json!({
            "turnId":"turn-1", "tokenUsage":{"total":{"inputTokens":6,"outputTokens":4}}
        }));
        let deadline = Instant::now() + Duration::from_secs(8);
        while !events.lock().unwrap().iter().any(|(name, _)| name == "claude:turn-end") {
            assert!(Instant::now() < deadline, "host did not interrupt the bounded turn");
            std::thread::sleep(Duration::from_millis(25));
        }
        let stopped = state.session_state_for_client(id, true).unwrap();
        assert_eq!(stopped["isStreaming"], false);
        assert_eq!(stopped["meta"]["persistent"]["limitReached"], "token");
        assert_eq!(stopped["meta"]["persistent"]["tokensUsed"], 10);
    }

    #[test]
    #[cfg(not(feature = "desktop"))]
    fn persistent_host_keeps_sleep_usage_and_turn_identity_on_reconnect() {
        let (app, _) = session_sync_test_host();
        let state = CodexAppServerState::default();
        let id = "session-1";
        let mut session = test_codex_session();
        session.persistent.limits = Some(persistent::Limits { tokens: 500, minutes: 10 });
        session.persistent.begin(100, true);
        state.inner.sessions.lock().unwrap().insert(id.into(), session);
        let sleep = |event: &str, key: &str| handle_notification(&app, &state, event, json!({
            "threadId":"thread-1", "turnId":"turn-1",
            "item":{"type":"sleep","id":key,"durationMs":120000}
        }));
        sleep("item/started", "sleep-2");
        sleep("item/completed", "sleep-1");
        handle_notification(&app, &state, "thread/tokenUsage/updated", json!({
            "threadId":"thread-1","turnId":"turn-1",
            "tokenUsage":{"total":{"inputTokens":150,"outputTokens":20,"cachedInputTokens":25}}
        }));
        handle_notification(&app, &state, "thread/started", json!({"thread":{"id":"unrelated"}}));
        assert_eq!(state.get_session_meta(id).unwrap()["sdkSessionId"], "thread-1");
        assert!(state.take_thread_ownership(&app, "thread-1", "other").is_err());
        assert!(state.claim_thread(&app, "thread-1", "other", Some(test_codex_session())).is_err());
        assert!(!state.is_owned("other"));
        assert!(state.resume_session(&app, "other".into(), "thread-1".into(), None).is_err());
        assert!(state.resume_session(&app, id.into(), "other".into(), None).is_err());
        for reply in [
            state.resume_session(&app, id.into(), "thread-1".into(), None),
            state.client_resume(&app, id.into(), "thread-1".into(), None),
        ] {
            assert_eq!(reply.unwrap()["alreadyLive"], true);
        }
        assert_eq!(state.rest_session(&app, id), Some(json!(false)));
        let replacement = state.send_message(&app, id.into(), "no".into(), vec![], vec![]).unwrap();
        assert_eq!(replacement["ok"], false);
        let stale = json!({"op":"steer","text":"no","expectedTurnId":"turn-0"});
        assert!(state.turn_control(&app, id, stale).unwrap_err().contains("changed"));
        let snapshot = state.session_state_for_client(id, true).unwrap();
        assert_eq!(snapshot["isStreaming"], true);
        assert_eq!(snapshot["meta"]["activeTurnId"], "turn-1");
        let info = &snapshot["meta"]["persistent"];
        assert_eq!(info["tokensUsed"], 70);
        assert_eq!(info["limits"]["tokens"], 500);
        assert!(info["sleepRemainingMs"].as_u64().unwrap() > 0);
        sleep("item/completed", "sleep-2");
        let after = state.session_state_for_client(id, false).unwrap();
        assert!(after["meta"]["persistent"]["sleepRemainingMs"].is_null());
        let off = json!({"op":"configure","model":"gpt-5.6-sol","limits":null});
        assert!(state.turn_control(&app, id, off.clone()).is_err());
        state.inner.sessions.lock().unwrap().get_mut(id).unwrap().is_running = false;
        let meta = state.turn_control(&app, id, off).unwrap();
        assert_eq!(meta["effort"], "high");
        assert!(meta["persistent"].is_null());
    }

    #[test]
    #[cfg(not(feature = "desktop"))]
    fn late_client_attach_and_repeated_start_keep_phone_thread_and_running_turn() {
        let (app, events) = session_sync_test_host();
        let state = CodexAppServerState::default();
        let mut session = test_codex_session();
        session.sandbox_mode = "read-only".into();
        session.approval_policy = "untrusted".into();
        session.messages = vec![json!({ "id": "phone-message", "content": "Phone conversation" })];
        session.assistant_text = "Partial answer".into();
        let before = session.metadata();
        state.inner.sessions.lock().unwrap().insert("session-1".into(), session);
        let options = Some(json!({ "cwd": "/stale", "model": "stale", "codexSandboxMode": "danger-full-access", "codexApprovalPolicy": "never" }));
        let attached = state.client_resume(&app, "session-1".into(), "stale-thread".into(), options).unwrap();
        assert_eq!(attached["sdkSessionId"], "thread-1");
        assert_eq!(attached["alreadyLive"], true);
        // A second client racing to start the same BAT panel cannot create a
        // replacement thread or resend a prompt into the ongoing turn.
        let started = state.start_session(&app, "session-1".into(), Some(json!({ "prompt": "do not resend" }))).unwrap();
        assert_eq!(started["sdkSessionId"], "thread-1");
        let snapshot = state.get_session_state("session-1").unwrap();
        let mut after_meta = snapshot["meta"].clone();
        let mut before_meta = before;
        after_meta.as_object_mut().unwrap().remove("durationMs");
        before_meta.as_object_mut().unwrap().remove("durationMs");
        assert_eq!(after_meta, before_meta);
        assert_eq!(snapshot["messages"][0]["id"], "phone-message");
        assert_eq!(snapshot["streamingText"], "Partial answer");
        let sessions = state.inner.sessions.lock().unwrap();
        let session = sessions.get("session-1").unwrap();
        assert_eq!(session.active_turn_id.as_deref(), Some("turn-1"));
        assert!(!session.abort_requested);
        assert_eq!(session.sandbox_mode, "read-only");
        assert_eq!(session.approval_policy, "untrusted");
        assert_eq!(events.lock().unwrap().iter().filter(|(topic, _)| topic == "claude:history").count(), 2);
    }

    #[test]
    #[cfg(not(feature = "desktop"))]
    fn late_attachment_reads_phone_permission_changes_without_changing_identity() {
        let (app, events) = session_sync_test_host();
        let state = CodexAppServerState::default();
        state.inner.sessions.lock().unwrap().insert("session-1".into(), test_codex_session());
        assert_eq!(state.set_sandbox_mode(&app, "session-1", "read-only".into()), Some(json!(true)));
        assert_eq!(state.set_approval_policy(&app, "session-1", "untrusted".into()), Some(json!(true)));
        state.client_resume(&app, "session-1".into(), "stale-thread".into(), None).unwrap();
        let captured = events.lock().unwrap();
        let statuses: Vec<_> = captured.iter().filter(|(topic, _)| topic == "claude:status").collect();
        assert_eq!(statuses.len(), 1);
        assert_eq!(statuses[0].1["meta"]["codexSandboxMode"], "read-only");
        assert_eq!(statuses[0].1["meta"]["codexApprovalPolicy"], "untrusted");
        assert_eq!(statuses[0].1["meta"]["sdkSessionId"], "thread-1");
        assert_eq!(statuses[0].1["meta"]["isStreaming"], true);
    }

    #[test]
    fn retryable_error_preserves_the_active_turn() {
        let params = json!({
            "error": { "message": "Reconnecting... 2/5" },
            "threadId": "thread-1",
            "turnId": "turn-1",
            "willRetry": true,
        });
        assert!(error_notification_will_retry(&params));
        assert!(!error_notification_will_retry(&json!({
            "error": { "message": "Model is at capacity" },
            "willRetry": false,
        })));

        let state = CodexAppServerState::default();
        state
            .inner
            .sessions
            .lock()
            .expect("codex sessions lock")
            .insert("session-1".to_string(), test_codex_session());

        let meta = preserve_retrying_turn(&state, "session-1", "Reconnecting... 2/5")
            .expect("retrying metadata");
        assert_eq!(meta["isStreaming"], true);
        assert_eq!(meta["runtimeStatus"], "reconnecting");
        assert_eq!(meta["runtimeMessage"], "Reconnecting... 2/5");
        {
            let sessions = state.inner.sessions.lock().expect("codex sessions lock");
            let session = sessions.get("session-1").expect("session");
            assert!(session.is_running);
            assert_eq!(session.active_turn_id.as_deref(), Some("turn-1"));
            assert_eq!(session.active_turn_key.as_deref(), Some("turn-1"));
        }
        assert!(state
            .stale_turn_notification(
                "session-1",
                "item/completed",
                &json!({ "turnId": "turn-1" }),
            )
            .is_none());
    }

    #[test]
    fn turn_start_response_only_applies_to_the_matching_live_local_turn() {
        let mut session = test_codex_session();
        session.active_turn_id = None;
        session.active_turn_key = Some("local-session-1-2".to_string());
        session.active_turn_started = false;
        assert!(apply_turn_start_response(
            &mut session,
            "local-session-1-2",
            "turn-2"
        ));
        assert_eq!(session.active_turn_id.as_deref(), Some("turn-2"));

        session.is_running = false;
        session.active_turn_id = None;
        session.active_turn_key = None;
        session.active_turn_started = false;
        assert!(!apply_turn_start_response(
            &mut session,
            "local-session-1-2",
            "turn-2"
        ));
        assert_eq!(session.active_turn_id, None);
    }

    #[test]
    fn local_turn_state_distinguishes_pending_started_and_finished_turns() {
        let state = CodexAppServerState::default();
        let mut session = test_codex_session();
        session.active_turn_started = false;
        state
            .inner
            .sessions
            .lock()
            .expect("codex sessions lock")
            .insert("session-1".to_string(), session);

        assert_eq!(
            state.local_turn_state("session-1", "turn-1"),
            LocalTurnState::PendingStart
        );
        {
            let mut sessions = state.inner.sessions.lock().expect("codex sessions lock");
            sessions
                .get_mut("session-1")
                .expect("session")
                .active_turn_started = true;
        }
        assert_eq!(
            state.local_turn_state("session-1", "turn-1"),
            LocalTurnState::Started
        );
        assert_eq!(
            state.local_turn_state("session-1", "another-turn"),
            LocalTurnState::Different("turn-1".to_string())
        );
        {
            let mut sessions = state.inner.sessions.lock().expect("codex sessions lock");
            sessions.get_mut("session-1").expect("session").is_running = false;
        }
        assert_eq!(
            state.local_turn_state("session-1", "turn-1"),
            LocalTurnState::Finished
        );
    }

    #[test]
    fn stale_turn_warning_is_aggregated_per_turn() {
        let state = CodexAppServerState::default();
        state
            .inner
            .sessions
            .lock()
            .expect("codex sessions lock")
            .insert("session-1".to_string(), test_codex_session());

        let warning = state
            .update_stale_turn_warning_message("session-1", "old-turn", "item/started")
            .expect("first warning");
        assert_eq!(warning["kind"], "stale-turn-warning");
        assert_eq!(warning["staleEventCount"], 1);
        assert!(state
            .update_stale_turn_warning_message("session-1", "old-turn", "item/completed")
            .is_some());
        assert!(state
            .update_stale_turn_warning_message("session-1", "old-turn", "item/started")
            .is_none());
        let terminal = state
            .update_stale_turn_warning_message("session-1", "old-turn", "turn/completed")
            .expect("terminal aggregate update");
        assert_eq!(terminal["staleEventCount"], 4);
        assert_eq!(terminal["lastStaleEvent"], "turn/completed");
        assert!(state
            .update_stale_turn_warning_message("session-1", "old-turn", "item/started")
            .is_none());

        let sessions = state.inner.sessions.lock().expect("codex sessions lock");
        let session = sessions.get("session-1").expect("session");
        assert_eq!(session.warned_stale_turn_ids, vec!["old-turn"]);
        assert_eq!(session.stale_turn_event_counts.get("old-turn"), Some(&5));
        assert_eq!(session.messages.len(), 1);
        assert_eq!(session.messages[0]["staleEventCount"], 5);
    }

    #[test]
    fn idle_connection_reaper_never_interrupts_live_work() {
        let stale = CODEX_CONNECTION_IDLE_TIMEOUT + Duration::from_secs(1);
        assert!(should_reap_codex_connection(stale, false, false, false));
        assert!(!should_reap_codex_connection(stale, true, false, false));
        assert!(!should_reap_codex_connection(stale, false, true, false));
        assert!(!should_reap_codex_connection(stale, false, false, true));
        assert!(!should_reap_codex_connection(
            CODEX_CONNECTION_IDLE_TIMEOUT - Duration::from_secs(1),
            false,
            false,
            false,
        ));
    }

    #[test]
    fn device_login_parser_reads_structured_app_server_response() {
        let parsed = parse_device_login_start(&json!({
            "type": "chatgptDeviceCode",
            "loginId": "f54ef60d-6420-47f8-822a-123456789abc",
            "verificationUrl": "https://auth.openai.com/codex/device",
            "userCode": "G0GT-244PL",
        }))
        .expect("structured device login response");
        assert_eq!(parsed.0, "f54ef60d-6420-47f8-822a-123456789abc");
        assert_eq!(parsed.1, "https://auth.openai.com/codex/device");
        assert_eq!(parsed.2, "G0GT-244PL");
        assert!(parse_device_login_start(&json!({
            "loginId": "login-id",
            "verificationUrl": "https://example.com/codex/device",
            "userCode": "G0GT-244PL",
        }))
        .is_err());
    }

    #[test]
    fn device_code_pattern_is_strict() {
        assert!(is_device_code("G0GT-244PL"));
        assert!(is_device_code("ABCD-EFGHI"));
        assert!(!is_device_code("app-server"));
        assert!(!is_device_code("expires in 15 minutes"));
        assert!(!is_device_code("https://auth.openai.com/codex/device"));
        assert!(!is_device_code("one-time-code"));
        assert!(!is_device_code("plain"));
    }

    #[test]
    fn device_login_errors_redact_urls_and_codes() {
        assert_eq!(
            sanitize_login_error(
                "approval failed at https://auth.openai.com/codex/device for G0GT-244PL"
            ),
            "approval failed at <redacted-url> for <redacted-code>"
        );
        assert_eq!(
            sanitize_login_error("codex app-server exited"),
            "codex app-server exited"
        );
    }

    #[test]
    fn codex_home_write_probe_accepts_a_writable_directory() {
        let path = env::temp_dir().join(format!(
            "bat-codex-home-probe-{}-{}",
            std::process::id(),
            CODEX_HOME_PROBE_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&path).expect("create writable Codex home fixture");
        ensure_codex_home_writable_path(&path).expect("writable Codex home");
        assert_eq!(fs::read_dir(&path).expect("read fixture").count(), 0);
        fs::remove_dir(&path).expect("remove writable Codex home fixture");
    }

    #[test]
    fn codex_home_write_probe_rejects_a_file_path() {
        let path = env::temp_dir().join(format!(
            "bat-codex-home-file-{}-{}",
            std::process::id(),
            CODEX_HOME_PROBE_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        fs::write(&path, b"not a directory").expect("create Codex home file fixture");
        let error = ensure_codex_home_writable_path(&path).expect_err("file path must fail");
        assert!(error.contains("Codex home is not writable"));
        assert!(error.contains("path is not a directory"));
        fs::remove_file(&path).expect("remove Codex home file fixture");
    }

    #[test]
    fn app_server_sandbox_uses_protocol_values() {
        assert_eq!(app_server_sandbox("read-only"), "read-only");
        assert_eq!(app_server_sandbox("workspace-write"), "workspace-write");
        assert_eq!(
            app_server_sandbox("danger-full-access"),
            "danger-full-access"
        );
    }

    #[test]
    fn codex_worktree_preset_routes_to_rust_runtime() {
        assert!(should_handle_codex(&Some(json!({
            "agentPreset": "codex-agent",
            "cwd": "/repo"
        }))));
        assert!(should_handle_codex(&Some(json!({
            "agentPreset": "codex-agent-worktree",
            "cwd": "/repo",
            "useWorktree": true
        }))));
        assert!(should_handle_codex(&Some(json!({
            "agentPreset": "codex-agent-worktree",
            "cwd": "/repo",
            "useWorktree": true,
            "worktreePath": "/repo/.bat-worktrees/abc12345"
        }))));
    }

    #[test]
    fn codex_runtime_presets_come_from_the_registry() {
        // Codex Fugu Agent runs on the Codex app-server too; it used to fall
        // through to the sidecar because only codex-agent* were listed.
        assert!(should_handle_codex(&Some(
            json!({ "agentPreset": "codex-fugu", "cwd": "/repo" })
        )));
        assert!(is_codex_agent_preset_id(Some("openai-agent")));
        assert!(!is_codex_agent_preset_id(Some("codex-cli")));
        assert!(!is_codex_agent_preset_id(Some("claude-code")));
        assert!(!is_codex_agent_preset_id(None));
    }

    #[test]
    fn codex_worktree_uses_worktree_path_as_effective_cwd() {
        let options = json!({
            "agentPreset": "codex-agent-worktree",
            "cwd": "/repo",
            "useWorktree": true,
            "worktreePath": "/repo/.bat-worktrees/abc12345"
        });
        assert_eq!(
            effective_cwd(&options, "test").expect("cwd"),
            "/repo/.bat-worktrees/abc12345"
        );
    }

    #[test]
    fn supported_models_returns_codex_models_not_claude_models() {
        let state = CodexAppServerState::default();
        let models = state.supported_models();
        let values = models
            .as_array()
            .expect("models")
            .iter()
            .filter_map(|model| model.get("value").and_then(Value::as_str))
            .collect::<Vec<_>>();
        assert_eq!(values[0], "gpt-6.3-astra", "the latest Astra leads the picker");
        assert_eq!(models[0]["inputModalities"], json!(["text", "image", "audio"]));
        for base in ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.1-sol", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna"] {
            assert!(values.contains(&base), "{base} missing");
            let k272 = format!("{base}:272k");
            let k872 = format!("{base}:872k");
            assert!(values.contains(&k272.as_str()), "{k272} missing");
            assert!(values.contains(&k872.as_str()), "{k872} missing");
        }
        assert!(!values.iter().any(|value| value.starts_with("gpt-6-pro")));
        assert!(!values.iter().any(|value| value.starts_with("gpt-5.6-sol:")));
        assert!(values.contains(&"gpt-5.6-sol"));
        assert!(values.contains(&"gpt-5.6-terra"));
        assert!(values.contains(&"gpt-5.6-luna"));
        assert!(values.contains(&"gpt-5.5"));
        for removed in ["gpt-5.4", "gpt-5.3", "o3", "o4", "gpt-4.1"] {
            assert!(!values.iter().any(|value| value.starts_with(removed)), "{removed} still listed");
        }
        assert!(!values.iter().any(|value| value.starts_with("claude-")));
    }

    #[test]
    fn codex_audio_uses_host_paths_and_survives_turn_cleanup() {
        let path = env::temp_dir().join(format!("bat audio {}.WAV", std::process::id()));
        let paths = vec![path.to_string_lossy().into_owned()];
        fs::write(&path, b"").unwrap();
        assert!(validate_audio_paths(&paths).is_err());
        fs::write(&path, b"audio").unwrap();
        validate_audio_paths(&paths).unwrap();
        let (items, temps) = build_turn_input(
            "Listen",
            vec!["data:image/png;base64,aGVsbG8=".into()],
            &paths,
        ).unwrap();
        assert_eq!(items[0]["type"], "localImage");
        assert_eq!(items[1], json!({ "type": "localAudio", "path": paths[0] }));
        assert_eq!(items[2]["text"], "Listen");
        cleanup_temp_images(temps);
        assert_eq!(fs::read(&path).unwrap(), b"audio");
        fs::remove_file(path).unwrap();
        assert!(validate_audio_paths(&paths).is_err());
        assert!(validate_audio_paths(&["movie.mp4".into()]).unwrap_err().contains("format"));
        assert!(supports_codex_fast_mode("gpt-6.3-astra:872k"));
        assert_eq!(codex_context_window_for_model("gpt-6.3-astra"), GPT_6_CONTEXT_WINDOW_FALLBACK);
    }

    #[test]
    fn codex_history_pairs_audio_rollouts_with_plain_user_messages() {
        let content = r#"{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<audio name=[Audio #1] path=\"/tmp/test.wav\">"},{"type":"input_audio","audio_url":"data:audio/wav;base64,AAAA"},{"type":"input_text","text":"</audio>"},{"type":"input_text","text":"Listen"}]}}
{"type":"event_msg","payload":{"type":"user_message","message":"Listen"}}"#;
        let messages = codex_history_items_from_content("s", content);
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["content"], "Listen");
    }

    #[test]
    fn codex_turn_input_converts_data_url_images_to_local_image_items() {
        let (input, temp_images) = build_turn_input(
            "describe this",
            vec!["data:image/png;base64,aGVsbG8=".to_string()],
            &[],
        )
        .expect("turn input");
        let items = input.as_array().expect("input items");
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["type"], "localImage");
        let path = items[0]["path"].as_str().expect("image path").to_string();
        assert!(Path::new(&path).is_file());
        assert_eq!(
            items[1],
            json!({ "type": "text", "text": "describe this", "text_elements": [] })
        );
        cleanup_temp_images(temp_images);
        assert!(!Path::new(&path).exists());
    }

    #[test]
    fn codex_turn_input_uses_protocol_url_field_for_remote_images() {
        let (input, temp_images) = build_turn_input(
            "describe this",
            vec!["https://example.com/screenshot.png".to_string()],
            &[],
        )
        .expect("turn input");
        assert!(temp_images.is_empty());
        let items = input.as_array().expect("input items");
        assert_eq!(
            items[0],
            json!({ "type": "image", "url": "https://example.com/screenshot.png" })
        );
    }

    #[test]
    #[cfg(not(feature = "desktop"))]
    fn replaced_turn_completion_cannot_delete_new_image() {
        let (app, events) = session_sync_test_host();
        let state = CodexAppServerState::default();
        state.inner.sessions.lock().unwrap().insert("session-1".into(), test_codex_session());
        let old_completion = json!({
            "threadId": "thread-1",
            "turn": { "id": "turn-1", "status": "interrupted" },
        });
        // The reader passed the early stale-event check before send_message
        // installed the replacement turn. Its completion handler runs later.
        assert!(state.stale_turn_notification("session-1", "turn/completed", &old_completion).is_none());
        let (_, images) = build_turn_input("new image", vec![
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jz1sAAAAASUVORK5CYII=".into(),
        ], &[]).unwrap();
        let image_path = images[0].clone();
        {
            let mut sessions = state.inner.sessions.lock().unwrap();
            let session = sessions.get_mut("session-1").unwrap();
            remember_ignored_turn(session, "turn-1".into());
            session.active_turn_id = None;
            session.active_turn_key = Some("local-session-1-2".into());
            session.active_turn_started = false;
            session.temporary_image_paths = images;
            session.assistant_text = "new turn output".into();
        }
        state.inner.pending_approvals.lock().unwrap().insert("new-approval".into(), PendingApproval {
            kind: ApprovalKind::Tool,
            request_id: json!(42),
            session_id: "session-1".into(),
            connection: Weak::new(),
            request_data: json!({ "toolUseId": "new-approval" }),
        });

        handle_turn_completed(&app, &state, "session-1", &old_completion);
        assert!(image_path.is_file(), "late old completion must not unlink the new upload");
        {
            let mut sessions = state.inner.sessions.lock().unwrap();
            let session = sessions.get_mut("session-1").unwrap();
            assert!(session.is_running);
            assert_eq!(session.active_turn_key.as_deref(), Some("local-session-1-2"));
            assert_eq!(session.assistant_text, "new turn output");
            assert!(apply_turn_start_response(session, "local-session-1-2", "turn-2"));
            session.ignored_turn_ids.clear();
        }
        // Once the server id is known, ownership also rejects older ids even
        // if they are no longer in the bounded ignored-turn history.
        handle_turn_completed(&app, &state, "session-1", &old_completion);
        assert!(image_path.is_file());
        assert!(state.inner.pending_approvals.lock().unwrap().contains_key("new-approval"));
        assert!(events.lock().unwrap().is_empty(), "old completion must not end the new turn in the UI");

        handle_turn_completed(&app, &state, "session-1", &json!({
            "threadId": "thread-1",
            "turn": { "id": "turn-2", "status": "completed" },
        }));
        assert!(!image_path.exists(), "the owning turn still cleans up its own upload");
        assert!(!state.inner.sessions.lock().unwrap()["session-1"].is_running);
        assert!(state.inner.pending_approvals.lock().unwrap().is_empty());
        assert!(events.lock().unwrap().iter().any(|(topic, event)|
            topic == "claude:turn-end" && event["payload"]["turnId"] == "turn-2"));
    }

    #[test]
    fn codex_turn_start_params_request_reasoning_summary() {
        let params = build_turn_start_params(
            "thread-1",
            json!([{ "type": "text", "text": "hello", "text_elements": [] }]),
            "gpt-5.6-sol",
            "max",
            "on-request",
            "workspace-write",
            false,
        );
        assert_eq!(params["threadId"], "thread-1");
        assert_eq!(params["model"], "gpt-5.6-sol");
        assert_eq!(params["effort"], "max");
        assert_eq!(params["serviceTier"], "default");
        assert_eq!(params["summary"], DEFAULT_CODEX_REASONING_SUMMARY);
        assert!(params.get("reasoningEffort").is_none());
        assert_eq!(params["approvalPolicy"], "on-request");
        assert_eq!(params["sandboxPolicy"], json!({ "type": "workspaceWrite" }));
    }

    #[test]
    fn codex_fast_tier_requires_per_turn_opt_in_and_threads_start_standard() {
        let fast = build_turn_start_params("thread-1", json!([]), "gpt-6-astra:872k", "high", "on-request", "workspace-write", true);
        assert_eq!(fast["serviceTier"], "fast");
        let standard = build_turn_start_params("thread-1", json!([]), "gpt-6-astra:872k", "high", "on-request", "workspace-write", false);
        assert_eq!(standard["serviceTier"], "default");
        let start = build_thread_start_params("gpt-6-astra", "/repo", "on-request", "workspace-write");
        let resume = build_thread_resume_params("thread-1", "gpt-6-astra", "/repo", "on-request", "workspace-write");
        assert_eq!(start["serviceTier"], "default");
        assert_eq!(resume["serviceTier"], "default");
        assert!(supports_codex_fast_mode("gpt-6-astra:872k"));
        assert!(!supports_codex_fast_mode("fugu"));
        assert!(!supports_codex_fast_mode("gpt-5.3-codex-spark"));
        let mut session = test_codex_session();
        session.fast_mode = true;
        assert_eq!(session.metadata()["fastMode"], false, "an in-memory opt-in cannot bypass the host policy");
        assert_eq!(session.metadata()["fastModeAllowed"], false, "remote clients must see the host policy rather than their local opt-in");
        assert!(session.metadata()["fastModeDisabledReason"].as_str().is_some());
    }

    #[test]
    #[cfg(not(feature = "desktop"))]
    fn codex_fast_change_during_turn_preserves_the_active_request() {
        for running in [true, false] {
            let (app, events) = session_sync_test_host();
            let state = CodexAppServerState::default();
            let mut session = test_codex_session();
            session.fast_mode = true;
            session.turn_fast_mode = true;
            session.is_running = running;
            set_runtime_status(&mut session, if running { "waiting_for_api" } else { "starting" }, "Preparing request");
            let active_turn = session.active_turn_id.clone();
            let transcript = session.messages.clone();
            state.inner.sessions.lock().unwrap().insert("session-1".into(), session);

            let meta = state.set_fast_mode(&app, "session-1", false).unwrap().unwrap();
            assert_eq!(meta["fastMode"], false);
            assert_eq!(meta["fastModePending"], true);
            let mut sessions = state.inner.sessions.lock().unwrap();
            let session = sessions.get_mut("session-1").unwrap();
            assert_eq!(session.is_running, running);
            assert_eq!(session.active_turn_id, active_turn);
            assert_eq!(session.messages, transcript);
            assert!(!session.abort_requested);
            let current = build_turn_start_params("thread-1", json!([]), &session.model, &session.effort,
                &session.approval_policy, &session.sandbox_mode, session.turn_fast_mode);
            assert_eq!(current["serviceTier"], "fast", "the admitted turn and its retries retain their tier");
            // Admit the next turn using the host-owned preference, as send_message does.
            session.turn_fast_mode = session.effective_fast_mode();
            let next = build_turn_start_params("thread-1", json!([]), &session.model, &session.effort,
                &session.approval_policy, &session.sandbox_mode, session.turn_fast_mode);
            assert_eq!(next["serviceTier"], "default");
            assert_eq!(session.metadata()["fastModePending"], false);
            let events = events.lock().unwrap();
            assert_eq!(events.len(), 1);
            assert_eq!(events[0].0, "claude:status");
            assert_eq!(events[0].1["meta"]["fastModePending"], true);
        }
    }

    #[test]
    fn codex_model_selection_splits_context_window_preset() {
        assert_eq!(split_codex_model_selection("gpt-6-astra"), ("gpt-6-astra", None));
        assert_eq!(
            split_codex_model_selection("gpt-6-astra:272k"),
            ("gpt-6-astra", Some(272_000))
        );
        assert_eq!(
            split_codex_model_selection("gpt-6-astra:872k"),
            ("gpt-6-astra", Some(872_000))
        );
        // Unknown suffixes are left alone so custom model ids still pass through.
        assert_eq!(split_codex_model_selection("vendor:model"), ("vendor:model", None));
        assert_eq!(split_codex_model_selection("gpt-6-astra:0k"), ("gpt-6-astra:0k", None));
        assert_eq!(codex_context_window_for_model("gpt-6-astra:872k"), 872_000);
        assert_eq!(codex_context_window_for_model("gpt-6.2-astra:872k"), 872_000);
        assert_eq!(codex_context_window_for_model("gpt-6.3-astra:272k"), 272_000);
        assert_eq!(codex_context_window_for_model("gpt-6.3-astra:872k"), 872_000);
        assert_eq!(codex_context_window_for_model("gpt-6.3-astra"), GPT_6_CONTEXT_WINDOW_FALLBACK);
        assert_eq!(codex_context_window_for_model("gpt-6.2-astra"), GPT_6_CONTEXT_WINDOW_FALLBACK);
        for base in ["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.1-sol"] {
            assert_eq!(codex_context_window_for_model(base), 500_000);
            assert_eq!(codex_context_window_for_model(&format!("{base}:272k")), 272_000);
            assert_eq!(codex_context_window_for_model(&format!("{base}:872k")), 872_000);
            assert!(supports_codex_fast_mode(&format!("{base}:872k")));
        }
        assert_eq!(codex_context_window_for_model("gpt-6-sol"), GPT_6_CONTEXT_WINDOW_FALLBACK);
        assert_eq!(codex_context_window_for_model("gpt-6-luna"), GPT_6_CONTEXT_WINDOW_FALLBACK);
        assert_eq!(
            codex_context_window_for_model("gpt-6-astra"),
            GPT_6_CONTEXT_WINDOW_FALLBACK
        );
    }

    #[test]
    fn codex_thread_params_translate_context_window_preset_to_config_override() {
        let params =
            build_thread_start_params("gpt-6-astra:872k", "/repo", "on-request", "workspace-write");
        assert_eq!(params["model"], "gpt-6-astra");
        assert_eq!(params["config"]["model_context_window"], 872_000);

        let resume = build_thread_resume_params(
            "thread-1",
            "gpt-6-astra:272k",
            "/repo",
            "on-request",
            "workspace-write",
        );
        assert_eq!(resume["model"], "gpt-6-astra");
        assert_eq!(resume["config"]["model_context_window"], 272_000);

        // Bare selections stay byte-identical: no config key at all.
        let bare = build_thread_start_params("gpt-6-astra", "/repo", "on-request", "workspace-write");
        assert_eq!(bare["model"], "gpt-6-astra");
        assert!(bare.get("config").is_none());

        let turn = build_turn_start_params(
            "thread-1",
            json!([]),
            "gpt-6-astra:872k",
            "high",
            "on-request",
            "workspace-write",
            false,
        );
        assert_eq!(turn["model"], "gpt-6-astra");
        assert!(turn.get("config").is_none());
    }

    #[test]
    fn astra_63_presets_support_start_resume_and_fast_turns() {
        for (selection, window) in [("gpt-6.3-astra:272k", 272_000), ("gpt-6.3-astra:872k", 872_000)] {
            let start = build_thread_start_params(selection, "/repo", "on-request", "workspace-write");
            let resume = build_thread_resume_params("thread-1", selection, "/repo", "on-request", "workspace-write");
            for params in [start, resume] {
                assert_eq!(params["model"], "gpt-6.3-astra");
                assert_eq!(params["config"]["model_context_window"], window);
                assert_eq!(params["serviceTier"], "default");
            }
            assert!(supports_codex_fast_mode(selection));
            for (fast, tier) in [(false, "default"), (true, "fast")] {
                let turn = build_turn_start_params("thread-1", json!([]), selection, "high", "on-request", "workspace-write", fast);
                assert_eq!(turn["model"], "gpt-6.3-astra");
                assert_eq!(turn["serviceTier"], tier);
                assert!(turn.get("config").is_none());
            }
        }
        let bare = build_thread_start_params("gpt-6.3-astra", "/repo", "on-request", "workspace-write");
        assert!(bare.get("config").is_none());
        assert!(supports_codex_fast_mode("gpt-6.3-astra"));
    }

    #[test]
    fn codex_effort_normalization_preserves_all_supported_tiers() {
        for effort in ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"] {
            assert_eq!(normalize_effort(Some(effort)), effort);
        }
        assert_eq!(normalize_effort(None), "high");
        assert_eq!(normalize_effort(Some("invalid")), "high");
    }

    #[test]
    fn codex_turn_start_sandbox_policy_uses_tagged_protocol_values() {
        assert_eq!(
            app_server_sandbox_policy("read-only"),
            json!({ "type": "readOnly" })
        );
        assert_eq!(
            app_server_sandbox_policy("danger-full-access"),
            json!({ "type": "dangerFullAccess" })
        );
        assert_eq!(
            app_server_sandbox_policy("anything-else"),
            json!({ "type": "workspaceWrite" })
        );
    }

    #[test]
    fn codex_thread_resume_params_preserve_runtime_options() {
        let params = build_thread_resume_params(
            "thread-1",
            "gpt-5.5",
            "/repo",
            "never",
            "danger-full-access",
        );
        assert_eq!(params["threadId"], "thread-1");
        assert_eq!(params["model"], "gpt-5.5");
        assert_eq!(params["cwd"], "/repo");
        assert_eq!(params["approvalPolicy"], "never");
        assert_eq!(params["sandbox"], "danger-full-access");
        assert_eq!(params["serviceName"], "better_agent_terminal");
    }

    #[test]
    fn codex_thread_not_found_detector_matches_protocol_errors() {
        assert!(is_thread_not_found_error(
            "thread not found: 019e1bfc-e8f6-77e1-9886-1833ce991217"
        ));
        assert!(is_thread_not_found_error(
            "Codex error: Thread 019e1bfc not found"
        ));
        assert!(!is_thread_not_found_error(
            "turn failed: rate limit exceeded"
        ));
    }

    #[test]
    fn codex_only_replaces_an_unpersisted_thread_when_no_rollout_exists() {
        let missing_rollout = "no rollout found for thread id 019e1bfc-e8f6-77e1-9886-1833ce991217";
        assert!(should_replace_unpersisted_thread(false, missing_rollout));
        assert!(!should_replace_unpersisted_thread(true, missing_rollout));
        assert!(!should_replace_unpersisted_thread(
            false,
            "authentication required"
        ));
    }

    #[test]
    fn codex_interrupt_error_extracts_found_active_turn() {
        assert_eq!(
            found_active_turn_from_interrupt_error(
                "expected active turn id old-turn but found 019e5e58-d5ed-7bd1-8e8a-a6e3d2b836b7"
            )
            .as_deref(),
            Some("019e5e58-d5ed-7bd1-8e8a-a6e3d2b836b7")
        );
        assert_eq!(
            found_active_turn_from_interrupt_error("turn already completed"),
            None
        );
        assert_eq!(
            found_active_turn_from_interrupt_error(
                "expected active turn id old-turn but found none"
            ),
            None
        );
    }

    #[test]
    fn codex_interrupt_error_detects_no_active_turn() {
        assert!(is_no_active_turn_interrupt_error(
            "no active turn to interrupt"
        ));
        assert!(is_no_active_turn_interrupt_error(
            "expected active turn id old-turn but found none"
        ));
        assert!(!is_no_active_turn_interrupt_error(
            "expected active turn id old-turn but found new-turn"
        ));
        assert!(!is_no_active_turn_interrupt_error(
            "request timed out while interrupting turn"
        ));
    }

    #[test]
    fn codex_reasoning_text_prefers_summary() {
        let text = reasoning_text_from_item(&json!({
            "type": "reasoning",
            "summary": [{ "type": "summary_text", "text": "summary text" }],
            "content": [{ "type": "reasoning_text", "text": "raw reasoning text" }],
            "encrypted_content": null,
        }));
        assert_eq!(text, "summary text");
    }

    #[test]
    fn codex_reasoning_text_reads_thread_item_content_fallback() {
        let text = reasoning_text_from_item(&json!({
            "type": "reasoning",
            "id": "reasoning-1",
            "summary": [],
            "content": ["fallback reasoning text"],
        }));
        assert_eq!(text, "fallback reasoning text");
    }

    #[test]
    fn codex_completed_reasoning_becomes_a_timeline_message() {
        let mut streaming = "partial streamed summary".to_string();
        let message = completed_reasoning_message(
            "session-1",
            &mut streaming,
            &json!({
                "type": "reasoning",
                "id": "reasoning-1",
                "summary": [{ "type": "summary_text", "text": "authoritative summary" }],
            }),
        )
        .expect("reasoning message");

        assert!(streaming.is_empty());
        assert_eq!(message["id"], "reasoning-1");
        assert_eq!(message["sessionId"], "session-1");
        assert_eq!(message["role"], "assistant");
        assert_eq!(message["content"], "");
        assert_eq!(message["thinking"], "authoritative summary");
    }

    #[test]
    fn codex_completed_reasoning_falls_back_to_streamed_summary() {
        let mut streaming = "streamed summary".to_string();
        let message = completed_reasoning_message(
            "session-1",
            &mut streaming,
            &json!({ "type": "reasoning", "id": "reasoning-1", "summary": [] }),
        )
        .expect("reasoning message");

        assert!(streaming.is_empty());
        assert_eq!(message["thinking"], "streamed summary");
    }

    #[test]
    fn codex_terminal_output_sanitizer_removes_control_codes() {
        let output = sanitize_terminal_output(
            "vite build\u{1b}[2K\rtransforming...\n\u{1b}[32m✓\u{1b}[0m done",
        );
        assert_eq!(output, "vite build\ntransforming...\n✓ done");
    }

    #[test]
    fn codex_path_dir_detects_packaged_runtime_tools() {
        let root = env::temp_dir().join(format!(
            "bat-codex-runtime-path-{}-{}",
            std::process::id(),
            now_millis()
        ));
        let runtime = root.join("codex-runtime");
        let path_dir = runtime.join("path");
        fs::create_dir_all(&path_dir).expect("create codex path dir");
        let binary = runtime.join(codex_exe_name());
        fs::write(&binary, "").expect("write fake codex binary");

        assert_eq!(
            codex_path_dir_for_binary(&binary).as_deref(),
            Some(path_dir.as_path())
        );
        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn codex_path_dir_detects_package_layout_runtime_tools() {
        let root = env::temp_dir().join(format!(
            "bat-codex-package-layout-path-{}-{}",
            std::process::id(),
            now_millis()
        ));
        let runtime = root.join("codex-runtime");
        let bin_dir = runtime.join("bin");
        let path_dir = runtime.join("codex-path");
        fs::create_dir_all(&bin_dir).expect("create codex bin dir");
        fs::create_dir_all(&path_dir).expect("create codex-path dir");
        let binary = bin_dir.join(codex_exe_name());
        fs::write(&binary, "").expect("write fake codex binary");

        assert_eq!(
            codex_path_dir_for_binary(&binary).as_deref(),
            Some(path_dir.as_path())
        );
        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn codex_path_dir_detects_vendor_runtime_tools() {
        let root = env::temp_dir().join(format!(
            "bat-codex-vendor-path-{}-{}",
            std::process::id(),
            now_millis()
        ));
        let triple = root.join("vendor").join("x86_64-pc-windows-msvc");
        let codex_dir = triple.join("codex");
        let path_dir = triple.join("path");
        fs::create_dir_all(&codex_dir).expect("create codex dir");
        fs::create_dir_all(&path_dir).expect("create codex path dir");
        let binary = codex_dir.join(codex_exe_name());
        fs::write(&binary, "").expect("write fake codex binary");

        assert_eq!(
            codex_path_dir_for_binary(&binary).as_deref(),
            Some(path_dir.as_path())
        );
        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn codex_augmented_path_prepends_runtime_tools() {
        let root = env::temp_dir().join(format!(
            "bat-codex-augmented-path-{}-{}",
            std::process::id(),
            now_millis()
        ));
        let path_dir = root.join("path");
        fs::create_dir_all(&path_dir).expect("create path dir");

        let path = augmented_path_with_runtime_dirs(&[path_dir.clone()]).expect("augmented PATH");
        let first = std::env::split_paths(&path).next();

        assert_eq!(first.as_deref(), Some(path_dir.as_path()));
        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn codex_web_search_input_reads_nested_action_query() {
        let input = web_search_input(&json!({
            "type": "webSearch",
            "id": "ws_1",
            "query": "",
            "action": {
                "type": "search",
                "query": "tauri nsis PageReinstall",
                "queries": ["tauri nsis PageReinstall"]
            }
        }));
        assert_eq!(input, json!({ "query": "tauri nsis PageReinstall" }));
    }

    #[test]
    fn codex_web_search_input_falls_back_to_query_list() {
        let input = web_search_input(&json!({
            "type": "webSearch",
            "id": "ws_1",
            "action": {
                "type": "search",
                "queries": ["codex app-server webSearch event shape"]
            }
        }));
        assert_eq!(
            input,
            json!({ "query": "codex app-server webSearch event shape" })
        );
    }

    #[test]
    fn codex_web_search_input_reads_open_page_url() {
        let input = web_search_input(&json!({
            "type": "webSearch",
            "id": "ws_1",
            "action": {
                "type": "open_page",
                "url": "https://tauri.app/distribute/windows-installer/"
            }
        }));
        assert_eq!(
            input,
            json!({ "url": "https://tauri.app/distribute/windows-installer/" })
        );
    }

    #[test]
    fn codex_metadata_includes_context_window() {
        let session = CodexSession {
            session_id: "s-1".to_string(),
            thread_id: Some("thread-1".to_string()),
            thread_has_started_turn: true,
            cwd: "/repo".to_string(),
            model: "gpt-5.6-sol".to_string(),
            sandbox_mode: "workspace-write".to_string(),
            approval_policy: "on-request".to_string(),
            effort: "high".to_string(),
            fast_mode: false,
            fast_mode_epoch: 0,
            turn_fast_mode: false,
            turn_blue_model: None,
            persistent: Default::default(),
            fast_mode_data_dir: None,
            context_window: codex_context_window_for_model("gpt-5.6-sol"),
            start_time: Instant::now(),
            active_turn_id: None,
            active_turn_key: None,
            active_turn_started: false,
            assistant_text: String::new(),
            thinking_text: String::new(),
            input_tokens: 100,
            output_tokens: 50,
            cache_read_tokens: 25,
            last_input_tokens: 100,
            last_output_tokens: 50,
            last_cache_read_tokens: 25,
            num_turns: 1,
            last_turn_started_at: None,
            last_turn_first_token_ms: None,
            last_turn_duration_ms: None,
            messages: Vec::new(),
            remote_history: Default::default(),
            temporary_image_paths: Vec::new(),
            command_outputs: HashMap::new(),
            command_output_last_emit: HashMap::new(),
            runtime_status: None,
            runtime_message: None,
            runtime_status_started_at: None,
            is_running: true,
            is_resting: false,
            abort_requested: false,
            ignored_turn_ids: Vec::new(),
            warned_stale_turn_ids: Vec::new(),
            stale_turn_event_counts: HashMap::new(),
        };

        let meta = session.metadata();
        assert_eq!(meta["contextWindow"], GPT_5_6_CONTEXT_WINDOW_FALLBACK);
        assert_eq!(meta["contextTokens"], 150);
        assert_eq!(meta["isStreaming"], true);
    }

    #[test]
    fn codex_runtime_status_clear_reports_only_when_status_was_set() {
        let mut session = CodexSession {
            session_id: "s-1".to_string(),
            thread_id: Some("thread-1".to_string()),
            thread_has_started_turn: true,
            cwd: "/repo".to_string(),
            model: "gpt-5.5".to_string(),
            sandbox_mode: "workspace-write".to_string(),
            approval_policy: "on-request".to_string(),
            effort: "high".to_string(),
            fast_mode: false,
            fast_mode_epoch: 0,
            turn_fast_mode: false,
            turn_blue_model: None,
            persistent: Default::default(),
            fast_mode_data_dir: None,
            context_window: DEFAULT_CODEX_CONTEXT_WINDOW,
            start_time: Instant::now(),
            active_turn_id: None,
            active_turn_key: None,
            active_turn_started: false,
            assistant_text: String::new(),
            thinking_text: String::new(),
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            last_input_tokens: 0,
            last_output_tokens: 0,
            last_cache_read_tokens: 0,
            num_turns: 0,
            last_turn_started_at: None,
            last_turn_first_token_ms: None,
            last_turn_duration_ms: None,
            messages: Vec::new(),
            remote_history: Default::default(),
            temporary_image_paths: Vec::new(),
            command_outputs: HashMap::new(),
            command_output_last_emit: HashMap::new(),
            runtime_status: None,
            runtime_message: None,
            runtime_status_started_at: None,
            is_running: false,
            is_resting: false,
            abort_requested: false,
            ignored_turn_ids: Vec::new(),
            warned_stale_turn_ids: Vec::new(),
            stale_turn_event_counts: HashMap::new(),
        };

        assert!(!clear_runtime_status_if_set(&mut session));
        set_runtime_status(
            &mut session,
            "waiting_for_api",
            "Still waiting for Codex API response.",
        );
        assert!(clear_runtime_status_if_set(&mut session));
        assert_eq!(session.runtime_status, None);
        assert_eq!(session.runtime_message, None);
        assert_eq!(session.runtime_status_started_at, None);
        assert!(!clear_runtime_status_if_set(&mut session));
    }

    #[test]
    fn codex_context_usage_uses_app_server_usage_shape() {
        let state = CodexAppServerState::default();
        let mut session = CodexSession {
            session_id: "s-1".to_string(),
            thread_id: Some("thread-1".to_string()),
            thread_has_started_turn: true,
            cwd: "/repo".to_string(),
            model: "gpt-5.6-sol".to_string(),
            sandbox_mode: "workspace-write".to_string(),
            approval_policy: "on-request".to_string(),
            effort: "high".to_string(),
            fast_mode: false,
            fast_mode_epoch: 0,
            turn_fast_mode: false,
            turn_blue_model: None,
            persistent: Default::default(),
            fast_mode_data_dir: None,
            context_window: DEFAULT_CODEX_CONTEXT_WINDOW,
            start_time: Instant::now(),
            active_turn_id: None,
            active_turn_key: None,
            active_turn_started: false,
            assistant_text: String::new(),
            thinking_text: String::new(),
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            last_input_tokens: 0,
            last_output_tokens: 0,
            last_cache_read_tokens: 0,
            num_turns: 1,
            last_turn_started_at: None,
            last_turn_first_token_ms: None,
            last_turn_duration_ms: None,
            messages: Vec::new(),
            remote_history: Default::default(),
            temporary_image_paths: Vec::new(),
            command_outputs: HashMap::new(),
            command_output_last_emit: HashMap::new(),
            runtime_status: None,
            runtime_message: None,
            runtime_status_started_at: None,
            is_running: false,
            is_resting: false,
            abort_requested: false,
            ignored_turn_ids: Vec::new(),
            warned_stale_turn_ids: Vec::new(),
            stale_turn_event_counts: HashMap::new(),
        };
        update_session_usage(
            &mut session,
            &json!({
                "threadId": "thread-1",
                "turnId": "turn-1",
                "tokenUsage": {
                    "modelContextWindow": 258_400,
                    "last": {
                        "inputTokens": 189_143,
                        "cachedInputTokens": 186_112,
                        "outputTokens": 2_721,
                        "reasoningOutputTokens": 2_527,
                        "totalTokens": 191_864
                    },
                    "total": {
                        "inputTokens": 306_762_694,
                        "cachedInputTokens": 299_112_704,
                        "outputTokens": 773_851,
                        "reasoningOutputTokens": 380_197,
                        "totalTokens": 307_536_545
                    }
                }
            }),
        );
        state
            .inner
            .sessions
            .lock()
            .expect("codex sessions lock")
            .insert("s-1".to_string(), session);

        let usage = state.get_context_usage("s-1").expect("usage");
        assert_eq!(usage["totalTokens"], 191_864);
        assert_eq!(usage["maxTokens"], 258_400);
        assert_eq!(usage["percentage"], 74);
        assert_eq!(usage["model"], "gpt-5.6-sol");
        assert_eq!(usage["apiUsage"]["input_tokens"], 189_143);
        assert_eq!(usage["apiUsage"]["output_tokens"], 2_721);
        assert_eq!(usage["apiUsage"]["cache_read_input_tokens"], 186_112);
        assert_eq!(usage["categories"][0]["name"], "Context");
        let meta = state.get_session_meta("s-1").expect("meta");
        assert_eq!(meta["contextTokens"], 191_864);
        assert_eq!(meta["inputTokens"], 306_762_694);
        assert_eq!(meta["outputTokens"], 773_851);
        assert_eq!(state.get_context_usage("missing"), None);
    }

    #[test]
    fn codex_history_loader_reads_user_and_assistant_messages() {
        let content = r#"
{"timestamp":"2026-05-11T00:00:00Z","type":"session_meta","payload":{"id":"thread-1"}}
{"timestamp":"2026-05-11T00:00:01Z","type":"event_msg","payload":{"type":"user_message","message":"ping"}}
{"timestamp":"2026-05-11T00:00:02Z","type":"event_msg","payload":{"type":"agent_message","message":"pong"}}
{"timestamp":"2026-05-11T00:00:03Z","type":"event_msg","payload":{"type":"other","message":"ignored"}}
"#;
        let items = codex_history_items_from_content("s-1", content);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["sessionId"], "s-1");
        assert_eq!(items[0]["role"], "user");
        assert_eq!(items[0]["content"], "ping");
        assert_eq!(items[0]["timestamp"].as_u64(), Some(1_778_457_601_000));
        assert_eq!(items[1]["role"], "assistant");
        assert_eq!(items[1]["content"], "pong");
        assert_eq!(items[1]["timestamp"].as_u64(), Some(1_778_457_602_000));
    }

    #[test]
    fn context_transfer_item_is_marked_assistant_history() {
        let item = codex_context_transfer_item(
            "# BAT Context Transfer\n\n## Provenance\n\n- Source provider: Claude Code",
        )
        .expect("valid context transfer item");
        assert_eq!(item["type"], "message");
        assert_eq!(item["role"], "assistant");
        assert_eq!(item["content"][0]["type"], "output_text");
        assert!(item["content"][0]["text"]
            .as_str()
            .is_some_and(|text| text.starts_with(BAT_CONTEXT_TRANSFER_MARKER)));
        assert!(codex_context_transfer_item("ordinary assistant text").is_err());
        let oversized = format!(
            "{}\n{}",
            BAT_CONTEXT_TRANSFER_MARKER,
            "x".repeat(MAX_CONTEXT_TRANSFER_BYTES)
        );
        assert!(codex_context_transfer_item(&oversized).is_err());
    }

    #[test]
    fn codex_history_loader_restores_context_transfer_and_response_messages() {
        let content = r##"
{"timestamp":"2026-05-11T00:00:01Z","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"# BAT Context Transfer\n\nportable context"}]}}
{"timestamp":"2026-05-11T00:00:02Z","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"ordinary response item"}]}}
"##;
        let items = codex_history_items_from_content("s-1", content);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["role"], "assistant");
        assert_eq!(
            items[0]["content"],
            "# BAT Context Transfer\n\nportable context"
        );
        assert_eq!(items[1]["role"], "assistant");
        assert_eq!(items[1]["content"], "ordinary response item");
    }

    #[test]
    fn codex_history_loader_restores_response_only_conversation_in_order() {
        // Current rollouts have response_item messages and item_completed
        // notifications, without the old user_message / agent_message events.
        let content = r#"
{"timestamp":"2026-09-09T00:00:00Z","type":"event_msg","payload":{"type":"task_started","turn_id":"turn-1"}}
{"timestamp":"2026-09-09T00:00:01Z","type":"response_item","payload":{"type":"message","id":"user-1","role":"user","content":[{"type":"input_text","text":"Check the project"}],"internal_chat_message_metadata_passthrough":{"turn_id":"turn-1","content_item_kinds":["user.text"]}}}
{"timestamp":"2026-09-09T00:00:02Z","type":"response_item","payload":{"type":"message","id":"progress-1","role":"assistant","phase":"commentary","content":[{"type":"output_text","text":"I will check it."}],"internal_chat_message_metadata_passthrough":{"content_item_kinds":["unknown"]}}}
{"timestamp":"2026-09-09T00:00:03Z","type":"response_item","payload":{"type":"reasoning","id":"reasoning-1","summary":[{"type":"summary_text","text":"Inspect the working tree"}]}}
{"timestamp":"2026-09-09T00:00:04Z","type":"response_item","payload":{"type":"custom_tool_call","name":"exec","input":"text(await tools.exec_command({cmd: 'git status'}))","call_id":"call-1"}}
{"timestamp":"2026-09-09T00:00:05Z","type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"call-1","output":"working tree clean"}}
{"timestamp":"2026-09-09T00:00:06Z","type":"response_item","payload":{"type":"message","id":"answer-1","role":"assistant","phase":"final","content":[{"type":"output_text","text":"Checks passed."},{"type":"output_text","text":"The working tree is clean."}]}}
{"timestamp":"2026-09-09T00:00:06Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"AgentMessage","text":"Checks passed."}}}
"#;
        let items = codex_history_items_from_content("s-1", content);
        assert_eq!(items.len(), 5);
        assert!(items.iter().all(|item| item["sessionId"] == "s-1"));
        assert_eq!(items[0]["id"], "user-1");
        assert_eq!(items[0]["role"], "user");
        assert_eq!(items[0]["content"], "Check the project");
        assert_eq!(items[0]["timestamp"].as_u64(), Some(1_788_912_001_000));
        assert_eq!(items[1]["content"], "I will check it.");
        assert_eq!(items[2]["thinking"], "Inspect the working tree");
        assert_eq!(items[3]["toolName"], "exec");
        assert_eq!(items[3]["status"], "completed");
        assert_eq!(items[3]["result"], "working tree clean");
        assert_eq!(items[4]["id"], "answer-1");
        assert_eq!(items[4]["role"], "assistant");
        assert_eq!(
            items[4]["content"],
            "Checks passed.\n\nThe working tree is clean."
        );
    }

    #[test]
    fn codex_history_loader_replaces_code_mode_scripts_with_their_tool_calls() {
        // Codex 0.153+ records every call an exec script makes as an
        // item_completed entry. The build outlives the script that started it
        // and completes while a second script polls it.
        let content = r#"
{"timestamp":"2026-10-03T00:00:00Z","type":"event_msg","payload":{"type":"task_started","turn_id":"turn-1"}}
{"timestamp":"2026-10-03T00:00:01Z","type":"response_item","payload":{"type":"custom_tool_call","name":"exec","call_id":"script-1","input":"await Promise.allSettled([tools.exec_command({cmd:\"git status\"}), tools.web__run({search_query:[{q:\"codex rollout\"}]})])"}}
{"timestamp":"2026-10-03T00:00:02Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"CommandExecution","id":"exec-1","process_id":"101","command":["pwsh.exe","-Command","git status"],"status":"completed","aggregated_output":"clean","exit_code":0}}}
{"timestamp":"2026-10-03T00:00:03Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"Extension","kind":"web.search","id":"exec-2","query":"codex rollout","action":{"type":"search","query":"codex rollout"}}}}
{"timestamp":"2026-10-03T00:00:04Z","type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"script-1","output":[{"type":"input_text","text":"Script completed"}]}}
{"timestamp":"2026-10-03T00:00:05Z","type":"response_item","payload":{"type":"custom_tool_call","name":"exec","call_id":"script-2","input":"await tools.apply_patch(\"*** Begin Patch\\n*** Add File: notes.txt\\n+hi\\n*** End Patch\"); text(await tools.exec_command({cmd:\"exit 1\"}))"}}
{"timestamp":"2026-10-03T00:00:06Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"FileChange","id":"exec-3","changes":{"notes.txt":{"type":"add","content":"hi\n"}},"status":"completed","stdout":"Success. Updated the following files:\nA notes.txt\n"}}}
{"timestamp":"2026-10-03T00:00:07Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"CommandExecution","id":"exec-4","process_id":"102","command":["pwsh.exe","-Command","exit 1"],"status":"failed","aggregated_output":"","exit_code":1}}}
{"timestamp":"2026-10-03T00:00:08Z","type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"script-2","output":"Script failed"}}
{"timestamp":"2026-10-03T00:00:09Z","type":"response_item","payload":{"type":"custom_tool_call","name":"exec","call_id":"script-3","input":"await tools.view_image({path:\"console.png\"})"}}
{"timestamp":"2026-10-03T00:00:10Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"ImageView","id":"exec-5","path":"file:///D:/VMs/test%20vm/console.png"}}}
{"timestamp":"2026-10-03T00:00:11Z","type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"script-3","output":"Script completed"}}
{"timestamp":"2026-10-03T00:00:12Z","type":"response_item","payload":{"type":"custom_tool_call","name":"exec","call_id":"script-4","input":"text(await tools.exec_command({cmd:\"cargo build\",yield_time_ms:1000}))"}}
{"timestamp":"2026-10-03T00:00:13Z","type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"script-4","output":[{"type":"input_text","text":"Script completed\nOutput:\n"},{"type":"input_text","text":"{\"chunk_id\":\"a1\",\"session_id\":4242,\"output\":\"Compiling\"}"}]}}
{"timestamp":"2026-10-03T00:00:14Z","type":"response_item","payload":{"type":"custom_tool_call","name":"exec","call_id":"script-5","input":"text(await tools.write_stdin({session_id:4242,chars:\"\"}))"}}
{"timestamp":"2026-10-03T00:00:20Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"CommandExecution","id":"exec-6","process_id":"4242","command":["pwsh.exe","-Command","cargo build"],"status":"completed","aggregated_output":"Finished","exit_code":0}}}
{"timestamp":"2026-10-03T00:00:21Z","type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"script-5","output":"{\"session_id\":4242,\"output\":\"Finished\"}"}}
{"timestamp":"2026-10-03T00:00:22Z","type":"response_item","payload":{"type":"custom_tool_call","name":"exec","call_id":"script-6","input":"text(await tools.write_stdin({session_id:5151,chars:\"\"}))"}}
{"timestamp":"2026-10-03T00:00:23Z","type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"script-6","output":"Process running"}}
{"timestamp":"2026-10-03T00:00:24Z","type":"event_msg","payload":{"type":"task_complete","turn_id":"turn-1"}}
"#;
        let items = codex_history_items_from_content("s-1", content);
        let ids: Vec<&str> = items.iter().map(|item| item["id"].as_str().unwrap()).collect();
        assert_eq!(
            ids,
            vec!["exec-1", "exec-2", "exec-3", "exec-4", "exec-5", "exec-6", "script-6"]
        );
        assert_eq!(items[0]["toolName"], "Bash");
        assert_eq!(items[0]["input"]["command"], "git status");
        assert_eq!(items[0]["status"], "completed");
        assert_eq!(items[0]["result"], "clean");
        assert_eq!(items[1]["toolName"], "WebSearch");
        assert_eq!(items[1]["input"], json!({"query": "codex rollout"}));
        assert_eq!(items[2]["toolName"], "Edit");
        assert_eq!(items[2]["input"]["file_path"], "notes.txt");
        assert_eq!(items[2]["input"]["changes"][0]["diff"], "+hi");
        assert_eq!(items[3]["input"]["command"], "exit 1");
        assert_eq!(items[3]["status"], "error");
        assert_eq!(items[4]["toolName"], "image_view");
        assert_eq!(items[4]["input"]["path"], "D:\\VMs\\test vm\\console.png");
        // Placed where the build started, as the live panel showed it.
        assert_eq!(items[5]["toolName"], "Bash");
        assert_eq!(items[5]["input"]["command"], "cargo build");
        assert_eq!(items[5]["result"], "Finished");
        assert_eq!(items[5]["timestamp"].as_u64(), Some(1_790_985_612_000));
        // A poll nothing else accounts for keeps its own row.
        assert_eq!(items[6]["toolName"], "exec");
        assert_eq!(items[6]["result"], "Process running");
    }

    #[test]
    fn codex_history_loader_fills_direct_calls_from_their_completed_items() {
        // Outside code mode the item_completed entry reuses the call's id.
        let content = r#"
{"timestamp":"2026-10-03T00:00:01Z","type":"response_item","payload":{"type":"function_call","name":"exec_command","arguments":"{\"cmd\":\"cargo test\"}","call_id":"call-1"}}
{"timestamp":"2026-10-03T00:00:05Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"CommandExecution","id":"call-1","process_id":"77","command":["pwsh.exe","-Command","cargo test"],"status":"failed","aggregated_output":"1 failed","exit_code":1}}}
{"timestamp":"2026-10-03T00:00:06Z","type":"response_item","payload":{"type":"function_call_output","call_id":"call-1","output":"Process exited with code 1\n1 failed"}}
{"timestamp":"2026-10-03T00:00:07Z","type":"response_item","payload":{"type":"function_call","name":"sleep","arguments":"{\"duration_ms\":20000}","call_id":"call-2"}}
{"timestamp":"2026-10-03T00:00:27Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"Extension","kind":"clock.sleep","id":"call-2","durationMs":20000}}}
{"timestamp":"2026-10-03T00:00:28Z","type":"response_item","payload":{"type":"function_call_output","call_id":"call-2","output":"Sleep completed."}}
"#;
        let items = codex_history_items_from_content("s-1", content);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["id"], "call-1");
        assert_eq!(items[0]["toolName"], "Bash");
        assert_eq!(items[0]["input"]["command"], "cargo test");
        // The output that follows the item must not hide the failure.
        assert_eq!(items[0]["status"], "error");
        assert_eq!(items[0]["timestamp"].as_u64(), Some(1_790_985_601_000));
        assert_eq!(items[1]["toolName"], "sleep");
        assert_eq!(items[1]["input"], json!({"durationMs": 20000}));
        assert_eq!(items[1]["status"], "completed");
        assert_eq!(items[1]["result"], "Sleep completed.");
    }

    #[test]
    fn codex_history_native_path_from_file_uri_decodes_rollout_paths() {
        assert_eq!(native_path_from_file_uri("file:///D:/a%20b/c.png"), "D:\\a b\\c.png");
        assert_eq!(native_path_from_file_uri("file:///tmp/%E5%9C%96.png"), "/tmp/圖.png");
        assert_eq!(native_path_from_file_uri("file:///tmp/100%.png"), "/tmp/100%.png");
        assert_eq!(native_path_from_file_uri("C:\\plain.png"), "C:\\plain.png");
    }

    #[test]
    fn codex_history_loader_pairs_formats_without_losing_repeated_messages() {
        let content = r#"
{"type":"event_msg","payload":{"type":"task_started","turn_id":"turn-1"}}
{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"again"}]}}
{"type":"event_msg","payload":{"type":"user_message","message":"again"}}
{"type":"event_msg","payload":{"type":"agent_message","message":"Checking"}}
{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Checking"}]}}
{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Checking"}]}}
{"type":"event_msg","payload":{"type":"agent_message","message":"Checking"}}
{"type":"event_msg","payload":{"type":"agent_message","message":"Legacy-only reply"}}
{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Response-only reply"}]}}
{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"again"}]}}
{"type":"event_msg","payload":{"type":"task_complete","turn_id":"turn-1"}}
{"type":"event_msg","payload":{"type":"task_started","turn_id":"turn-2"}}
{"type":"event_msg","payload":{"type":"user_message","message":"again"}}
{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Repeated reply"}]}}
{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Repeated reply"}]}}
"#;
        let items = codex_history_items_from_content("s-1", content);
        let messages: Vec<&str> = items
            .iter()
            .map(|item| item["content"].as_str().unwrap())
            .collect();
        assert_eq!(
            messages,
            vec![
                "again",
                "Checking",
                "Checking",
                "Legacy-only reply",
                "Response-only reply",
                "again",
                "again",
                "Repeated reply",
                "Repeated reply",
            ]
        );
    }

    #[test]
    fn codex_history_loader_keeps_matching_text_across_turn_contexts() {
        let content = r#"
{"type":"turn_context","payload":{"turn_id":"turn-1"}}
{"type":"event_msg","payload":{"type":"agent_message","message":"Done"}}
{"type":"turn_context","payload":{"turn_id":"turn-2"}}
{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Done"}]}}
"#;
        let items = codex_history_items_from_content("s-1", content);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["content"], "Done");
        assert_eq!(items[1]["content"], "Done");
    }

    #[test]
    fn codex_history_loader_pairs_user_prompt_with_image_attachment_labels() {
        let content = r#"
{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<image name=[Image #1] path=\"/tmp/screenshot.png\">"},{"type":"input_image","image_url":"data:image/png;base64,AAAA"},{"type":"input_text","text":"</image>"},{"type":"input_text","text":"Why is this incomplete?"}]}}
{"type":"event_msg","payload":{"type":"user_message","message":"Why is this incomplete?","local_images":["/tmp/screenshot.png"]}}
"#;
        let items = codex_history_items_from_content("s-1", content);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["role"], "user");
        assert_eq!(items[0]["content"], "Why is this incomplete?");
    }

    #[test]
    fn codex_history_loader_filters_injected_context_per_content_block() {
        let content = r##"
{"type":"response_item","payload":{"type":"message","role":"system","content":[{"type":"input_text","text":"System instructions"}]}}
{"type":"response_item","payload":{"type":"message","role":"developer","content":[{"type":"input_text","text":"Developer instructions"}]}}
{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Injected plugins"},{"type":"input_text","text":"Injected environment"}],"internal_chat_message_metadata_passthrough":{"content_item_kinds":["plugins.recommendations","environments.environment_context"]}}}
{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Workspace rules"},{"type":"input_text","text":"Actual user prompt"}],"internal_chat_message_metadata_passthrough":{"content_item_kinds":["environments.agents_md","user.text"]}}}
{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<recommended_plugins>hidden</recommended_plugins>"},{"type":"input_text","text":"<environment_context>hidden</environment_context>"},{"type":"input_text","text":"# AGENTS.md instructions for /tmp\nHidden rules"}]}}
{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<environment_context>quoted by the user</environment_context>"}],"internal_chat_message_metadata_passthrough":{"content_item_kinds":["user.text"]}}}
{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Ordinary older prompt"}]}}
{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"   "}]}}
{"type":"response_item","payload":{"type":"message","role":"user","content":[]}}
invalid json
"##;
        let items = codex_history_items_from_content("s-1", content);
        assert_eq!(items.len(), 3);
        assert_eq!(items[0]["content"], "Actual user prompt");
        assert_eq!(
            items[1]["content"],
            "<environment_context>quoted by the user</environment_context>"
        );
        assert_eq!(items[2]["content"], "Ordinary older prompt");
    }

    #[test]
    fn codex_history_loader_reads_tool_calls() {
        let content = r#"
{"timestamp":"2026-05-11T00:00:00Z","type":"session_meta","payload":{"id":"thread-1"}}
{"timestamp":"2026-05-11T00:00:01Z","type":"response_item","payload":{"type":"function_call","name":"exec_command","arguments":"{\"cmd\":\"ls -la\",\"workdir\":\"/tmp\"}","call_id":"call-1"}}
{"timestamp":"2026-05-11T00:00:02Z","type":"event_msg","payload":{"type":"exec_command_end","call_id":"call-1","command":["/bin/zsh","-lc","ls -la"],"aggregated_output":"total 0","exit_code":0,"status":"completed"}}
{"timestamp":"2026-05-11T00:00:03Z","type":"response_item","payload":{"type":"custom_tool_call","name":"apply_patch","input":"*** Begin Patch","call_id":"call-2"}}
{"timestamp":"2026-05-11T00:00:04Z","type":"event_msg","payload":{"type":"patch_apply_end","call_id":"call-2","stdout":"Success","success":true,"status":"completed","changes":{"/tmp/added.txt":{"type":"add","content":"hello\nworld\n"},"/tmp/changed.txt":{"type":"update","unified_diff":"@@ -1 +1 @@\n-old\n+new","move_path":null},"/tmp/deleted.txt":{"type":"delete","content":"gone\n"}}}}
"#;
        let items = codex_history_items_from_content("s-1", content);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["id"], "call-1");
        assert_eq!(items[0]["sessionId"], "s-1");
        assert_eq!(items[0]["toolName"], "Bash");
        assert_eq!(items[0]["input"]["command"], "ls -la");
        assert_eq!(items[0]["status"], "completed");
        assert_eq!(items[0]["result"], "total 0");
        assert_eq!(items[1]["id"], "call-2");
        assert_eq!(items[1]["toolName"], "apply_patch");
        assert_eq!(items[1]["input"]["file_path"], "/tmp/added.txt");
        assert_eq!(items[1]["input"]["changes"][0], json!({
            "path": "/tmp/added.txt", "kind": "add", "diff": "+hello\n+world", "move_path": null
        }));
        assert_eq!(items[1]["input"]["changes"][1]["diff"], "@@ -1 +1 @@\n-old\n+new");
        assert_eq!(items[1]["input"]["changes"][2]["diff"], "-gone");
        assert_eq!(items[1]["result"], "Success");
    }

    #[test]
    fn file_change_input_normalizes_app_server_changes() {
        let input = file_change_input(&json!([
            {"path":"new.txt","kind":{"type":"add"},"diff":"first\nsecond"},
            {"path":"old.txt","kind":{"type":"delete"},"diff":"removed"},
            {"path":"moved.txt","kind":{"type":"update","move_path":"renamed.txt"},"diff":"@@ -1 +1 @@\n-old\n+new"}
        ]));
        assert_eq!(input["file_path"], "new.txt");
        assert_eq!(input["changes"][0]["kind"], "add");
        assert_eq!(input["changes"][0]["diff"], "+first\n+second");
        assert_eq!(input["changes"][1]["diff"], "-removed");
        assert_eq!(input["changes"][2]["move_path"], "renamed.txt");
        assert_eq!(input["changes"][2]["diff"], "@@ -1 +1 @@\n-old\n+new");
    }

    #[test]
    fn file_change_approval_reuses_started_item_changes() {
        let saved = file_change_input(&json!([{
            "path": "src/main.rs", "kind": {"type": "update"}, "diff": "@@ -1 +1 @@\n-old\n+new"
        }]));
        let input = file_change_approval_input(
            &json!({"itemId": "patch-1", "grantRoot": "/repo"}),
            Some(saved.clone()),
        );
        assert_eq!(input["changes"], saved["changes"]);
        assert_eq!(input["grantRoot"], "/repo");
    }

    #[test]
    fn codex_history_loader_keeps_older_patch_without_changes() {
        let content = r#"{"type":"response_item","payload":{"type":"custom_tool_call","name":"apply_patch","input":"*** Begin Patch","call_id":"old-patch"}}
{"type":"event_msg","payload":{"type":"patch_apply_end","call_id":"old-patch","stdout":"Success","success":true}}"#;
        let items = codex_history_items_from_content("s-1", content);
        assert_eq!(items[0]["input"]["input"], "*** Begin Patch");
    }

    #[test]
    fn codex_history_loader_preserves_reasoning_around_tools() {
        let content = r#"
{"timestamp":"2026-05-11T00:00:01Z","type":"response_item","payload":{"type":"reasoning","id":"reasoning-1","summary":[{"type":"summary_text","text":"inspect first"}]}}
{"timestamp":"2026-05-11T00:00:02Z","type":"response_item","payload":{"type":"function_call","name":"exec_command","arguments":"{\"cmd\":\"git status\"}","call_id":"call-1"}}
{"timestamp":"2026-05-11T00:00:03Z","type":"response_item","payload":{"type":"function_call_output","call_id":"call-1","output":"clean"}}
{"timestamp":"2026-05-11T00:00:04Z","type":"response_item","payload":{"type":"reasoning","id":"reasoning-2","summary":[{"type":"summary_text","text":"verify next"}]}}
"#;
        let items = codex_history_items_from_content("s-1", content);

        assert_eq!(items.len(), 3);
        assert_eq!(items[0]["id"], "reasoning-1");
        assert_eq!(items[0]["thinking"], "inspect first");
        assert_eq!(items[1]["id"], "call-1");
        assert_eq!(items[1]["toolName"], "Bash");
        assert_eq!(items[1]["status"], "completed");
        assert_eq!(items[2]["id"], "reasoning-2");
        assert_eq!(items[2]["thinking"], "verify next");
    }

    #[test]
    fn codex_history_loader_recovers_generated_image() {
        // The three lines a real image generation leaves behind, in the order
        // the rollout writes them. Only the middle one knows where the file
        // went, and the output block it is sandwiched between carries no text.
        let content = r#"
{"timestamp":"2026-05-11T00:00:01Z","type":"response_item","payload":{"type":"function_call","name":"imagegen","namespace":"image_gen","arguments":"{\"prompt\":\"flowchart\"}","call_id":"call-img"}}
{"timestamp":"2026-05-11T00:00:02Z","type":"event_msg","payload":{"type":"image_generation_end","call_id":"call-img","status":"completed","revised_prompt":"a wide flowchart","saved_path":"C:\\tmp\\call-img.png"}}
{"timestamp":"2026-05-11T00:00:03Z","type":"response_item","payload":{"type":"function_call_output","call_id":"call-img","output":[{"type":"input_image","image_url":"data:image/png;base64,AAAA"}]}}
"#;
        let items = codex_history_items_from_content("s-1", content);

        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["id"], "call-img");
        assert_eq!(items[0]["toolName"], "image_gen");
        assert_eq!(items[0]["status"], "completed");
        assert_eq!(items[0]["input"]["prompt"], "flowchart");

        let result = items[0]["result"]
            .as_str()
            .expect("image result should survive the empty function_call_output");
        let parsed: Value = serde_json::from_str(result).expect("image result is json");
        assert_eq!(parsed["type"], "image_generation");
        assert_eq!(parsed["path"], "C:\\tmp\\call-img.png");
        assert_eq!(parsed["revisedPrompt"], "a wide flowchart");
    }

    #[test]
    fn codex_image_generation_result_reads_live_and_replay_spellings() {
        let live = image_generation_result(&json!({
            "type": "imageGeneration",
            "savedPath": "/tmp/live.png",
            "revisedPrompt": "live prompt"
        }))
        .expect("live item yields a result");
        let live: Value = serde_json::from_str(&live).expect("json");
        assert_eq!(live["path"], "/tmp/live.png");
        assert_eq!(live["revisedPrompt"], "live prompt");

        let replay = image_generation_result(&json!({"saved_path": "/tmp/replay.png"}))
            .expect("replay item yields a result");
        let replay: Value = serde_json::from_str(&replay).expect("json");
        assert_eq!(replay["path"], "/tmp/replay.png");
        assert!(replay.get("revisedPrompt").is_none());

        // No path means nothing to show; the caller falls back to the raw item.
        assert!(image_generation_result(&json!({"savedPath": ""})).is_none());
        assert!(image_generation_result(&json!({"status": "failed"})).is_none());
    }

    #[test]
    fn codex_image_view_result_reads_the_viewed_path() {
        let path = r"E:\SSIR開工區(Hermes)\Mermaid_桌面PNG連結測試.png";
        let item = json!({"type":"imageView", "id":"view-1", "path":path});
        let result = image_view_result(&item).expect("viewed images use path, not savedPath");
        let result: Value = serde_json::from_str(&result).unwrap();
        assert_eq!(result, json!({"type":"image_generation", "path":path}));
        assert!(image_view_result(&json!({"type":"imageView"})).is_none());
    }

    #[test]
    #[cfg(not(feature = "desktop"))]
    fn codex_image_view_completion_emits_a_renderable_image_result() {
        let (app, events) = session_sync_test_host();
        let state = CodexAppServerState::default();
        state.inner.sessions.lock().unwrap().insert("session-1".into(), test_codex_session());
        let path = r"E:\SSIR開工區(Hermes)\Mermaid_桌面PNG連結測試.png";
        let item = json!({"type":"imageView", "id":"view-1", "path":path});
        handle_item_started(&app, &state, "session-1", &item);
        handle_item_completed(&app, &state, "session-1", &item);
        let snapshot = state.get_session_state("session-1").unwrap();
        let tool = snapshot["messages"].as_array().unwrap().iter().find(|item| item["id"] == "view-1").unwrap();
        assert_eq!(tool["toolName"], "image_view");
        assert_eq!(tool["input"]["path"], path);
        assert_eq!(tool["status"], "completed");
        let result: Value = serde_json::from_str(tool["result"].as_str().expect("image result must survive session snapshots")).unwrap();
        assert_eq!(result, json!({"type":"image_generation", "path":path}));
        let events = events.lock().unwrap();
        let (_, event) = events.iter().find(|(topic, _)| topic == "claude:tool-result").unwrap();
        assert_eq!(event["result"]["result"], tool["result"]);
    }

    #[test]
    fn codex_item_id_falls_back_to_call_id() {
        assert_eq!(item_id(&json!({"call_id": "ws-full-id"})), "ws-full-id");
    }

    #[test]
    fn codex_completed_web_search_result_normalizes_status_and_input() {
        let search_result = completed_tool_result(&json!({
            "type": "webSearch",
            "call_id": "ws-search",
            "query": "IDEXX InterLink integration",
            "action": {
                "type": "search",
                "queries": ["IDEXX InterLink integration"]
            }
        }));

        assert_eq!(search_result["id"], "ws-search");
        assert_eq!(search_result["status"], "completed");
        assert_eq!(
            search_result["input"],
            json!({"query": "IDEXX InterLink integration"})
        );
        assert!(search_result["result"].is_null());

        let open_result = completed_tool_result(&json!({
            "type": "webSearch",
            "call_id": "ws-open",
            "action": {
                "type": "open_page",
                "url": "https://example.com/report.pdf"
            }
        }));

        assert_eq!(open_result["id"], "ws-open");
        assert_eq!(open_result["status"], "completed");
        assert_eq!(
            open_result["input"],
            json!({"url": "https://example.com/report.pdf"})
        );
    }

    #[test]
    fn codex_history_loader_normalizes_web_search_end_input() {
        let content = r#"
{"timestamp":"2026-05-11T00:00:00Z","type":"session_meta","payload":{"id":"thread-1"}}
{"timestamp":"2026-05-11T00:00:01Z","type":"event_msg","payload":{"type":"web_search_end","call_id":"ws-1","query":"IDEXX InterLink integration","action":{"type":"search","queries":["IDEXX InterLink integration"]}}}
"#;

        let items = codex_history_items_from_content("s-1", content);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["id"], "ws-1");
        assert_eq!(items[0]["sessionId"], "s-1");
        assert_eq!(items[0]["toolName"], "WebSearch");
        assert_eq!(
            items[0]["input"],
            json!({"query": "IDEXX InterLink integration"})
        );
        assert_eq!(items[0]["status"], "completed");
    }

    #[test]
    fn codex_history_timestamp_parser_handles_fractional_and_offsets() {
        assert_eq!(
            parse_rfc3339_timestamp_millis("2026-05-11T00:00:02.123Z"),
            Some(1_778_457_602_123)
        );
        assert_eq!(
            parse_rfc3339_timestamp_millis("2026-05-11T08:00:02+08:00"),
            Some(1_778_457_602_000)
        );
        assert_eq!(parse_rfc3339_timestamp_millis("not-a-time"), None);
    }

    #[test]
    fn codex_session_lookup_only_opens_the_named_rollout_and_stops_at_metadata() {
        // Put the target last so a directory-order scan fails this test.
        let mut files: Vec<_> = (0..81)
            .map(|i| PathBuf::from(format!("rollout-other-{i}.jsonl")))
            .collect();
        let target = PathBuf::from("2026/12/31/rollout-2026-12-31-thread-xyz.jsonl");
        files.push(target.clone());
        let header = format!(
            "preamble\n{}\r\n",
            json!({"type":"session_meta","payload":{"id":"thread-xyz","instructions":"x".repeat(22_000)}})
        );
        let mut contents = header.as_bytes().to_vec();
        contents.resize(contents.len() + 1024 * 1024, b'x');
        let mut reader = std::io::Cursor::new(contents);
        let mut opened = Vec::new();
        let found = select_codex_session_log(files, "thread-xyz", |path| {
            opened.push(path.to_owned());
            read_session_meta_id(&mut reader)
        });
        assert_eq!(found.as_ref(), Some(&target));
        assert_eq!(opened, [target]);
        assert_eq!(reader.position(), header.len() as u64);
    }

    #[test]
    fn codex_session_lookup_uses_a_metadata_free_filename_only_as_last_resort() {
        let dir = tempfile::tempdir().unwrap();
        let legacy = dir.path().join("rollout-thread-1.jsonl");
        fs::write(&legacy, r#"{"type":"event_msg","payload":{}}"#).unwrap();
        let find = || find_codex_session_log(dir.path(), "thread-1");
        assert_eq!(find().as_ref(), Some(&legacy));
        let renamed = dir.path().join("renamed.jsonl");
        fs::write(
            &renamed,
            r#"{"type":"session_meta","payload":{"id":"thread-1"}}"#,
        )
        .unwrap();
        assert_eq!(find(), Some(renamed));
        assert!(find_codex_session_log(dir.path(), "unknown").is_none());
        assert!(find_codex_session_log(dir.path(), "").is_none());
    }

    #[test]
    fn codex_streamed_history_handles_long_rows_and_unterminated_last_line() {
        let message = "a".repeat(128 * 1024);
        let input = format!(
            "{}\r\ninvalid JSON\n{}",
            json!({"type":"event_msg","payload":{"type":"user_message","message":message}}),
            json!({"type":"event_msg","payload":{"type":"agent_message","message":"done"}})
        );
        let reader = BufReader::with_capacity(256, input.as_bytes());
        let items = codex_history_items_from_reader("s", reader).unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["content"], message);
        assert_eq!(items[1]["content"], "done");
    }

    #[test]
    fn codex_session_log_prefers_session_meta_over_path_match() {
        let root = env::temp_dir().join(format!(
            "bat-codex-log-test-{}-{}",
            std::process::id(),
            now_millis()
        ));
        let nested = root.join("nested");
        fs::create_dir_all(&nested).expect("create temp codex session dir");

        let path_only_match = root.join("thread-1-stale.jsonl");
        fs::write(
            &path_only_match,
            r#"{"type":"session_meta","payload":{"id":"different-thread"}}"#,
        )
        .expect("write path-only match");

        let exact_match = nested.join("session.jsonl");
        fs::write(
            &exact_match,
            r#"{"type":"session_meta","payload":{"id":"thread-1"}}"#,
        )
        .expect("write exact match");

        let found = find_codex_session_log(&root, "thread-1").expect("find session log");
        assert_eq!(found, exact_match);

        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn session_reload_preserves_identity_and_initializes_without_inference() {
        let mut session = test_codex_session();
        // A running turn is a valid reload target.
        session.check_reload_available().unwrap();
        session.messages = vec![json!({ "id": "kept", "content": "conversation" })];
        session.cwd = "C:/worktrees/project".into();
        session.model = "gpt-6.1-sol:272k".into();
        session.fast_mode = true;
        let before = session.metadata();
        let mut requests = Vec::new();
        let id = reload_codex_runtime(&session, |method, params| {
            requests.push((method.to_string(), params));
            Ok(json!({ "thread": { "id": "thread-1" } }))
        }).unwrap();
        assert_eq!(id, "thread-1");
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].0, "thread/resume");
        assert_eq!(requests[0].1["threadId"], "thread-1");
        assert_eq!(requests[0].1["cwd"], session.cwd);
        assert_eq!(requests[0].1["model"], "gpt-6.1-sol");
        assert_eq!(requests[0].1["config"]["model_context_window"], 272_000);
        assert_eq!(requests[0].1["approvalPolicy"], session.approval_policy);
        assert_eq!(session.metadata(), before);
        assert_eq!(session.messages[0]["id"], "kept");
        assert!(session.fast_mode, "restart retains explicit Fast opt-in");
    }

    #[test]
    fn session_reload_interrupts_tools_and_preserves_partial_transcript_and_settings() {
        let mut session = test_codex_session();
        let id = session.thread_id.clone();
        let old_turn = session.active_turn_id.clone().unwrap();
        session.fast_mode = true;
        session.assistant_text = "Partial answer".into();
        session.thinking_text = "Partial reasoning".into();
        session.messages.push(json!({ "id": "tool", "toolName": "Bash", "status": "running" }));
        let old_model = session.model.clone();
        let old_usage = (session.input_tokens, session.output_tokens, session.num_turns);
        let (partial, tools, had_work) = session.prepare_reload();
        assert!(had_work);
        assert!(!session.is_running);
        assert!(session.active_turn_id.is_none());
        assert!(session.ignored_turn_ids.contains(&old_turn));
        assert_eq!(session.thread_id, id);
        assert_eq!(session.model, old_model);
        assert_eq!((session.input_tokens, session.output_tokens, session.num_turns), old_usage);
        assert!(session.fast_mode);
        assert_eq!(session.runtime_status.as_deref(), Some("reloading"));
        assert_eq!(partial.unwrap()["content"], "Partial answer");
        assert_eq!(session.messages.last().unwrap()["thinking"], "Partial reasoning");
        assert_eq!(session.messages[0]["status"], "error");
        assert_eq!(tools[0]["id"], "tool");
        assert!(session.assistant_text.is_empty() && session.thinking_text.is_empty());
    }

    #[test]
    fn session_reload_never_replaces_a_failed_persisted_conversation() {
        let mut session = test_codex_session();
        session.runtime_status = Some("reloading".into());
        assert!(session.check_reload_available().is_err());
        session.runtime_status = None;
        let original = session.thread_id.clone();
        let mut methods = Vec::new();
        assert!(reload_codex_runtime(&session, |method, _| {
            methods.push(method.to_string());
            Err(bridge_error("resume failed"))
        }).is_err());
        assert_eq!(methods, vec!["thread/resume"]);
        assert_eq!(session.thread_id, original);
        assert!(reload_codex_runtime(&session, |_, _|
            Ok(json!({ "thread": { "id": "different-conversation" } }))).is_err());
        // The only fresh-thread case is an empty unpersisted thread whose old
        // process already exited before it could materialize a rollout.
        session.thread_has_started_turn = false;
        methods.clear();
        assert_eq!(reload_codex_runtime(&session, |method, _| {
            methods.push(method.to_string());
            Ok(json!({ "thread": { "id": "empty-replacement" } }))
        }).unwrap(), "empty-replacement");
        assert_eq!(methods, vec!["thread/start"]);
    }

    fn reload_test_connection() -> Arc<CodexConnection> {
        let mut command = if cfg!(windows) {
            let mut command = Command::new("cmd");
            command.args(["/Q", "/C", "set /p bat_reload_wait="]);
            command
        } else { Command::new("cat") };
        let mut child = command.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null())
            .spawn().expect("spawn idle test process");
        let stdin = child.stdin.take().unwrap();
        let pid = child.id();
        Arc::new(CodexConnection { stdin: Mutex::new(stdin), child: Mutex::new(child), pid,
            pending: Arc::new(PendingTable::default()), next_id: AtomicU64::new(0),
            auth_account_id: None, binary_identity: "reload-test".into() })
    }

    #[test]
    fn session_reload_terminates_target_process_and_rejects_stale_runtime_events() {
        let state = CodexAppServerState::default();
        let target = Arc::new(CodexRuntime::default());
        let old = reload_test_connection();
        let other = reload_test_connection();
        assert!(old.child.lock().unwrap().try_wait().unwrap().is_none());
        let (tx, rx) = channel();
        old.pending.insert(1, tx);
        *target.connection.lock().unwrap() = Some(old.clone());
        *state.inner.connection.lock().unwrap() = Some(other.clone());
        state.inner.session_runtimes.lock().unwrap().insert("session-1".into(), target);
        let mut other_session = test_codex_session();
        other_session.session_id = "other".into();
        {
            let mut sessions = state.inner.sessions.lock().unwrap();
            sessions.insert("session-1".into(), test_codex_session());
            sessions.insert("other".into(), other_session);
        }
        let previous = state.for_session("session-1");
        assert!(previous.accepts_session_events("session-1"));
        assert!(!state.accepts_session_events("session-1"));
        state.inner.reloading_sessions.lock().unwrap().insert("session-1".into());
        assert!(!previous.accepts_session_events("session-1"));
        previous.terminate_runtime();
        assert!(old.child.lock().unwrap().try_wait().unwrap().is_some(), "kill even while the caller retains an Arc");
        assert!(rx.recv_timeout(Duration::from_secs(1)).unwrap().is_err(), "old RPC cannot hang");
        let replacement = Arc::new(CodexRuntime::default());
        let new = reload_test_connection();
        *replacement.connection.lock().unwrap() = Some(new.clone());
        state.inner.session_runtimes.lock().unwrap().insert("session-1".into(), replacement);
        state.inner.reloading_sessions.lock().unwrap().remove("session-1");
        assert_ne!(old.pid, new.pid);
        assert!(!previous.accepts_session_events("session-1"));
        assert!(state.for_session("session-1").accepts_session_events("session-1"));
        assert!(state.accepts_session_events("other"));
        assert!(other.child.lock().unwrap().try_wait().unwrap().is_none(), "another session keeps its process");
        state.for_session("session-1").terminate_runtime();
        state.terminate_runtime();
    }

    fn chrome_approval() -> Value {
        json!({
            "threadId": "thread-1", "turnId": null, "serverName": "cua_repl",
            "mode": "form", "message": "Allow Codex to use chrome?",
            "requestedSchema": { "type": "object", "properties": {} },
            "_meta": {
                "connector_id": "computer-use", "persist": ["session", "always"],
                "tool_params": { "app": "chrome", "private": "not for display" }
            }
        })
    }

    #[test]
    fn mcp_elicitation_only_surfaces_confirmation_prompts() {
        let params = chrome_approval();
        let (title, input) = mcp_confirmation(&params).unwrap();
        assert_eq!(title, "Computer Use");
        assert_eq!(input, json!({"mcpServer": "cua_repl", "app": "chrome"}));
        for (field, value) in [
            ("mode", json!("url")),
            ("mode", json!("openai/userVerification")),
            ("message", json!("   ")),
            ("requestedSchema", Value::Null),
            ("requestedSchema", json!({"type":"object", "properties":{"code":{"type":"string"}}})),
        ] {
            let mut invalid = params.clone();
            invalid[field] = value;
            assert!(mcp_confirmation(&invalid).is_none(), "{field}");
        }
    }

    #[test]
    fn mcp_elicitation_uses_action_without_granting_persistent_access() {
        let mcp = ApprovalKind::McpConfirmation;
        let tool = ApprovalKind::Tool;
        let allow = json!({"behavior":"allow","dontAskAgain":true,"updatedInput":{"persist":"always"}});
        assert_eq!(mcp.response(mcp.decision(&allow)), json!({"action":"accept","content":{},"_meta":null}));
        assert_eq!(tool.response(tool.decision(&allow)), json!({"decision":"acceptForSession"}));
        for (result, action) in [
            (json!({"behavior":"deny"}), "decline"),
            (json!({"behavior":"cancel"}), "cancel"),
            (json!({}), "decline"),
        ] {
            assert_eq!(mcp.response(mcp.decision(&result)), json!({"action":action,"content":null,"_meta":null}));
        }
        assert_eq!(tool.response("cancel"), json!({"decision":"cancel"}));
    }

    #[test]
    #[cfg(not(feature = "desktop"))]
    fn mcp_elicitation_drops_stale_requests_and_cancels_on_close() {
        for (field, value, should_prompt) in [
            ("threadId", json!("other-thread"), false),
            ("turnId", json!("old-turn"), false),
            ("mode", json!("url"), false),
            ("turnId", json!("turn-1"), true),
        ] {
            let (app, events) = session_sync_test_host();
            let state = CodexAppServerState::default();
            let id = "session-1";
            state.inner.sessions.lock().unwrap().insert(id.into(), test_codex_session());
            state.inner.thread_to_session.lock().unwrap().insert("thread-1".into(), id.into());
            let connection = reload_test_connection();
            let mut params = chrome_approval();
            params[field] = value;
            handle_server_request(
                &app, &state, &Arc::downgrade(&connection), json!(7), MCP_ELICITATION, params,
            );
            assert_eq!(state.pending_approval_data(id).is_some(), should_prompt);
            state.stop_session(&app, id.into());
            assert!(state.pending_approval_data(id).is_none());
            let dismissed = events.lock().unwrap().iter().any(|(topic, _)|
                topic == "claude:permission-resolved"
            );
            assert_eq!(dismissed, should_prompt);
        }
    }

    #[test]
    #[cfg(not(feature = "desktop"))]
    fn mcp_elicitation_round_trips_through_the_session_permission_card() {
        let (app, events) = session_sync_test_host();
        let state = CodexAppServerState::default();
        let id = "session-1";
        state.inner.sessions.lock().unwrap().insert(id.into(), test_codex_session());
        state.inner.thread_to_session.lock().unwrap().insert("thread-1".into(), id.into());
        let connection = reload_test_connection();
        *state.inner.connection.lock().unwrap() = Some(connection.clone());
        let request = |params: Value| {
            handle_server_message(
                &app, &state, &connection.pending, &Arc::downgrade(&connection),
                json!({"method": MCP_ELICITATION, "id": "rpc-1", "params": params}),
            );
        };
        request(chrome_approval());
        let card = state.get_session_state(id).unwrap()["pendingPermission"].clone();
        assert_eq!(card["decisionReason"], "Allow Codex to use chrome?");
        assert!(events.lock().unwrap().iter().any(|(topic, payload)|
            topic == "claude:permission-request" && payload["sessionId"] == id && payload["data"] == card
        ));
        let key = card["toolUseId"].as_str().unwrap();
        let allow = json!({"behavior":"allow"});
        assert!(state.resolve_permission(&app, "other", key, &allow).is_err());
        assert_eq!(state.resolve_permission(&app, id, key, &allow).unwrap(), true);
        assert!(state.pending_approval_data(id).is_none());
        assert!(events.lock().unwrap().iter().any(|(topic, payload)|
            topic == "claude:permission-resolved" && payload["toolUseId"] == key
        ));
        assert_eq!(state.resolve_permission(&app, id, key, &allow).unwrap(), false);
    }

    // claude:permission-request is announced once and never repeated, so a
    // panel that was not mounted at that instant could never learn the turn is
    // blocked on it. Session state is the recovery path.
    #[test]
    fn codex_session_state_reports_the_approval_it_is_blocked_on() {
        let state = CodexAppServerState::default();
        state
            .inner
            .sessions
            .lock()
            .expect("codex sessions lock")
            .insert("session-1".to_string(), test_codex_session());

        assert_eq!(
            state.get_session_state("session-1").expect("state")["pendingPermission"],
            Value::Null,
            "a session blocked on nothing must report no pending approval"
        );

        let request_data = json!({
            "toolUseId": "call-1",
            "toolName": "shell",
            "input": { "command": "rm -rf build" },
            "suggestions": [],
            "decisionReason": "Deletes a directory",
        });
        state
            .inner
            .pending_approvals
            .lock()
            .expect("codex approvals lock")
            .insert(
                "call-1".to_string(),
                PendingApproval {
                    kind: ApprovalKind::Tool,
                    request_id: json!(7),
                    session_id: "session-1".to_string(),
                    connection: Weak::new(),
                    request_data: request_data.clone(),
                },
            );

        let recovered = state.get_session_state("session-1").expect("state");
        assert_eq!(recovered["pendingPermission"], request_data);
        let remote = state.session_state_for_client("session-1", true).unwrap();
        assert_eq!(remote["pendingPermission"], request_data);
        // Another session's approval is not this session's problem.
        assert!(state.get_session_state("session-2").is_none());
    }

    #[test]
    fn remote_codex_large_history_pages_survive_live_eviction_and_fit_both_protocols() {
        use crate::remote_core::{guard_remote_history_event, guard_remote_invoke_response, serialized_response_size};
        let state = CodexAppServerState::default();
        let mut session = test_codex_session();
        session.messages.clear();
        session.assistant_text = "串流".repeat(200_000);
        session.thinking_text = "推理".repeat(200_000);
        for i in 0..420 {
            let item = if i == 418 {
                json!({"id":i.to_string(), "toolName":"Bash", "input":{}, "result":"x".repeat(26_098_420)})
            } else {
                json!({"id":i.to_string(), "role":"assistant", "content":"界".repeat(4000)})
            };
            push_session_item(&mut session, item);
        }
        assert_eq!(session.messages.len(), MSG_BUFFER_CAP);
        state.inner.sessions.lock().unwrap().insert("session-1".into(), session);
        let snapshot = state.session_state_for_client("session-1", true).unwrap();
        assert_eq!(snapshot["streamingTruncated"], true);
        assert!(snapshot["streamingText"].as_str().unwrap().ends_with("串流"));
        let rows = snapshot["messages"].as_array().unwrap();
        assert!(rows.len() < 120 && rows.len() > 1);
        assert!(serialized_response_size(&snapshot["messages"]) <= 1024 * 1024);
        let page = rows[0]["remotePage"].clone();
        assert_eq!(page["total"], 420);
        assert_eq!(rows[rows.len()-2]["remoteDetail"]["index"], 418);
        assert_eq!(rows[rows.len()-2]["payloadPreview"]["result"], true);
        let frame = guard_remote_history_event(json!({
            "type":"event", "channel":"agent:history",
            "params":{"sessionId":"session-1","items":rows}, "args":["session-1",rows]
        }));
        assert_eq!(frame["params"]["items"][0]["remotePage"], page);
        let response = guard_remote_invoke_response(json!({"type":"invoke-result","result":{"state":snapshot}}));
        assert_eq!(response["type"], "invoke-result");
        {
            let mut sessions = state.inner.sessions.lock().unwrap();
            let session = sessions.get_mut("session-1").unwrap();
            assert_eq!(session.messages[MSG_BUFFER_CAP - 2]["result"].as_str().unwrap().len(), 26_098_420);
            push_session_item(session, json!({"id":"420","role":"assistant","content":"new"}));
        }
        let mut end = page["before"].as_u64().unwrap() as usize;
        assert_eq!(end + rows.len(), 420);
        for (i,row) in rows.iter().enumerate() { assert_eq!(row["id"], (end+i).to_string()); }
        while end > 0 {
            let earlier = state.remote_page("session-1", &json!({"key":page["key"],"before":end,"limit":100})).unwrap();
            assert_eq!(earlier["end"], end);
            let start = earlier["start"].as_u64().unwrap() as usize;
            let items = earlier["messages"].as_array().unwrap();
            assert!(start < end && end - start == items.len());
            for (i,row) in items.iter().enumerate() { assert_eq!(row["id"], (start+i).to_string()); }
            end = start;
        }
        state.inner.sessions.lock().unwrap().insert("session-1".into(), test_codex_session());
        assert!(state.remote_page("session-1", &json!({"key":page["key"],"before":0})).is_err());
    }

    const BUNDLED_CODEX: &str = "native:/opt/bat-server/releases/v3.2.5/codex-runtime/bin/codex";
    const MANAGED_CODEX: &str =
        "native:/home/u/.bat-server/runtimes/codex/0.152.1/linux-x64/bin/codex";

    /// A CodexConnection around a short-lived child. These tests never write
    /// to stdin; Drop only kills and reaps whatever is left.
    fn test_connection(binary_identity: &str, auth_account_id: Option<&str>) -> Arc<CodexConnection> {
        let mut command = if cfg!(windows) {
            let mut command = Command::new("cmd");
            command.args(["/C", "exit", "0"]);
            command
        } else {
            Command::new("true")
        };
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn test child");
        let stdin = child.stdin.take().expect("test child stdin");
        let pid = child.id();
        Arc::new(CodexConnection {
            stdin: Mutex::new(stdin),
            next_id: AtomicU64::new(0),
            pending: Arc::new(PendingTable::default()),
            child: Mutex::new(child),
            pid,
            auth_account_id: auth_account_id.map(str::to_string),
            binary_identity: binary_identity.to_string(),
        })
    }

    /// Runs the reuse/recycle decision on a helper thread so a regression back
    /// to holding the connection mutex across the recycle fails the test
    /// instead of hanging the whole run.
    fn reuse_or_recycle_with_watchdog(
        state: &CodexAppServerState,
        unified: bool,
        current_auth_id: Option<&str>,
        resolved_identity: &str,
    ) -> ConnectionReuse {
        let worker = state.clone();
        let current_auth_id = current_auth_id.map(str::to_string);
        let resolved_identity = resolved_identity.to_string();
        let (tx, rx) = channel();
        std::thread::spawn(move || {
            let _ = tx.send(worker.reuse_or_recycle_connection(
                unified,
                &current_auth_id,
                &resolved_identity,
            ));
        });
        rx.recv_timeout(Duration::from_secs(10))
            .expect("reuse_or_recycle_connection deadlocked on the connection mutex")
            .expect("reuse_or_recycle_connection failed")
    }

    // Regression: bat-server on a fresh host spawned the app-server from the
    // bundled fallback while the managed runtime was still installing; once
    // the install finished the binary identity changed and the recycle branch
    // self-deadlocked on the connection mutex, hanging every Codex call.
    #[test]
    fn binary_change_recycles_connection_without_holding_the_lock() {
        let state = CodexAppServerState::default();
        let old = test_connection(BUNDLED_CODEX, None);
        let old_pid = old.pid;
        *state.inner.connection.lock().unwrap() = Some(old);

        match reuse_or_recycle_with_watchdog(&state, false, None, MANAGED_CODEX) {
            ConnectionReuse::Recycled(recycled) => {
                assert_eq!(recycled.reason, RecycleReason::BinaryChanged);
                assert_eq!(recycled.pid, old_pid);
                assert_eq!(recycled.binary_identity, BUNDLED_CODEX);
                assert_eq!(recycled.auth_account_id, None);
            }
            ConnectionReuse::Reuse { .. } => panic!("stale binary must be recycled while idle"),
            ConnectionReuse::Missing => panic!("connection slot was populated"),
        }
        let slot = state
            .inner
            .connection
            .try_lock()
            .expect("connection mutex must be free for the spawn path");
        assert!(slot.is_none(), "recycled connection must leave the slot empty");
    }

    #[test]
    fn auth_mismatch_recycles_connection_without_holding_the_lock() {
        let state = CodexAppServerState::default();
        let old = test_connection(MANAGED_CODEX, Some("acct-old"));
        let old_pid = old.pid;
        *state.inner.connection.lock().unwrap() = Some(old);

        match reuse_or_recycle_with_watchdog(&state, true, Some("acct-new"), MANAGED_CODEX) {
            ConnectionReuse::Recycled(recycled) => {
                assert_eq!(recycled.reason, RecycleReason::AuthMismatch);
                assert_eq!(recycled.pid, old_pid);
                assert_eq!(recycled.auth_account_id.as_deref(), Some("acct-old"));
            }
            _ => panic!("auth mismatch must recycle the connection"),
        }
        let slot = state
            .inner
            .connection
            .try_lock()
            .expect("connection mutex must be free for the spawn path");
        assert!(slot.is_none());
    }

    #[test]
    fn auth_mismatch_is_ignored_outside_unified_mode() {
        let state = CodexAppServerState::default();
        let old = test_connection(MANAGED_CODEX, Some("acct-old"));
        let old_pid = old.pid;
        *state.inner.connection.lock().unwrap() = Some(old);

        match reuse_or_recycle_with_watchdog(&state, false, Some("acct-new"), MANAGED_CODEX) {
            ConnectionReuse::Reuse {
                existing,
                stale_binary,
            } => {
                assert!(!stale_binary);
                assert_eq!(existing.pid, old_pid);
            }
            _ => panic!("legacy mode must not recycle on auth id differences"),
        }
    }

    #[test]
    fn stale_binary_is_reused_while_a_turn_is_in_flight() {
        let state = CodexAppServerState::default();
        let old = test_connection(BUNDLED_CODEX, None);
        let old_pid = old.pid;
        *state.inner.connection.lock().unwrap() = Some(old);
        // test_codex_session() is mid-turn (is_running: true).
        state
            .inner
            .sessions
            .lock()
            .unwrap()
            .insert("session-1".to_string(), test_codex_session());

        match reuse_or_recycle_with_watchdog(&state, false, None, MANAGED_CODEX) {
            ConnectionReuse::Reuse {
                existing,
                stale_binary,
            } => {
                assert!(stale_binary, "deferred recycle must be reported as stale");
                assert_eq!(existing.pid, old_pid);
            }
            _ => panic!("recycling must be deferred while a turn is in flight"),
        }
        assert!(state.inner.connection.try_lock().unwrap().is_some());
    }

    #[test]
    fn matching_binary_and_auth_reuse_the_connection() {
        let state = CodexAppServerState::default();
        let old = test_connection(MANAGED_CODEX, Some("acct-1"));
        let old_pid = old.pid;
        *state.inner.connection.lock().unwrap() = Some(old);

        match reuse_or_recycle_with_watchdog(&state, true, Some("acct-1"), MANAGED_CODEX) {
            ConnectionReuse::Reuse {
                existing,
                stale_binary,
            } => {
                assert!(!stale_binary);
                assert_eq!(existing.pid, old_pid);
            }
            _ => panic!("matching connection must be reused"),
        }
        assert!(state.inner.connection.try_lock().unwrap().is_some());
    }

    #[test]
    fn missing_connection_reports_missing() {
        let state = CodexAppServerState::default();
        assert!(matches!(
            reuse_or_recycle_with_watchdog(&state, true, Some("acct-1"), MANAGED_CODEX),
            ConnectionReuse::Missing
        ));
        assert!(state.inner.connection.try_lock().unwrap().is_none());
    }
}
