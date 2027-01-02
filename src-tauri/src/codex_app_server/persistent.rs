// Persistent is a per-session override, never a workspace default. Keep the
// underlying effort so disabling it restores the previous reasoning level.
use super::*;

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Limits {
    pub(super) minutes: u32,
    pub(super) tokens: u64,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum Control {
    Capabilities,
    Configure {
        model: String,
        limits: Option<Limits>,
    },
    Steer {
        #[serde(rename = "expectedTurnId")]
        expected_turn_id: String,
        #[serde(default)]
        text: String,
        #[serde(default)]
        images: Vec<String>,
        #[serde(default, rename = "audioPaths")]
        audio_paths: Vec<String>,
    },
}

// The running turn owns its earlier images. Keep new uploads separate until
// the server acknowledges this steer, including when completion races the reply.
struct PendingSteerImages(Vec<PathBuf>);

impl Drop for PendingSteerImages {
    fn drop(&mut self) {
        cleanup_temp_images(std::mem::take(&mut self.0));
    }
}

#[derive(Default, Clone)]
pub(super) struct Persistent {
    pub(super) limits: Option<Limits>,
    started: Option<Instant>,
    last_total: Option<u64>,
    used: u64,
    sleep: Option<(String, Instant, u64)>,
    stop_reason: Option<&'static str>,
}

impl Persistent {
    pub(super) fn begin(&mut self, total: u64, resumed: bool) -> Option<Instant> {
        let limits = self.limits?;
        let started = Instant::now();
        self.started = Some(started);
        self.last_total = (!resumed || total != 0).then_some(total);
        self.sleep = None;
        self.stop_reason = None;
        self.used = 0;
        (limits.tokens != 0 || limits.minutes != 0).then_some(started)
    }

    // A resumed thread can have lifetime usage that predates this BAT session.
    // The first 'last' reading is the only attributable sample in that case.
    pub(super) fn usage(&mut self, total: u64, last: u64) {
        if self.started.is_none() {
            return;
        }
        let delta = self
            .last_total
            .replace(total)
            .and_then(|old| total.checked_sub(old))
            .unwrap_or(last);
        self.used = self.used.saturating_add(delta);
    }

    fn limit(&self, started: Instant) -> Option<&'static str> {
        let limits = self.limits?;
        if limits.tokens > 0 && self.used >= limits.tokens {
            Some("token")
        } else if limits.minutes > 0
            && started.elapsed().as_secs() >= u64::from(limits.minutes) * 60
        {
            Some("time")
        } else {
            None
        }
    }

    pub(super) fn metadata(&self, running: bool) -> Option<Value> {
        let limits = self.limits?;
        let elapsed = self
            .started
            .filter(|_| running)
            .map(|start| start.elapsed().as_millis());
        let remaining = self
            .sleep
            .as_ref()
            .filter(|_| running)
            .map(|(_, since, duration)| {
                duration.saturating_sub(since.elapsed().as_millis() as u64)
            });
        Some(json!({
            "limits": limits, "elapsedMs": elapsed, "tokensUsed": self.used,
            "sleepRemainingMs": remaining, "limitReached": self.stop_reason,
        }))
    }
}

pub(super) fn models(page: &Value) -> Vec<String> {
    page["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            if entry["hidden"] == true
                || !entry["supportedReasoningEfforts"]
                    .as_array()?
                    .iter()
                    .any(|level| level["reasoningEffort"] == "persistent")
            {
                return None;
            }
            entry["model"].as_str().map(str::to_owned)
        })
        .collect()
}

impl CodexSession {
    pub(super) fn persistent_running(&self) -> bool {
        self.is_running && self.persistent.limits.is_some()
    }

    pub(super) fn turn_effort(&self) -> &str {
        if self.persistent.limits.is_some() {
            "persistent"
        } else {
            &self.effort
        }
    }

    fn steer_target(&self, expected: &str) -> Result<String, String> {
        if !self.is_running
            || self.abort_requested
            || self.active_turn_id.as_deref() != Some(expected)
        {
            return Err("The active turn changed. Your instruction was not sent.".into());
        }
        self.thread_id
            .clone()
            .ok_or_else(|| "Codex thread not started".to_owned())
    }
}

impl CodexAppServerState {
    pub(crate) fn turn_control(
        &self,
        app: &HostContext,
        id: &str,
        request: Value,
    ) -> Result<Value, String> {
        let control: Control = serde_json::from_value(request).map_err(|e| e.to_string())?;
        if !self.is_owned(id) {
            return Err("Codex session not started".into());
        }
        if matches!(control, Control::Capabilities) {
            // A read from a reconnecting client must never recycle the process
            // that owns the active turn, or unarchive an idle thread.
            let conn = match self.for_session(id).live_connection() {
                Some(conn) => conn,
                None => self.ensure_connection(app)?,
            };
            return Ok(json!({"models": models(&conn.model_catalog(app)?)}));
        }
        let lock = self.turn_operation_lock(id);
        let _guard = lock
            .lock()
            .map_err(|_| "Codex turn operation lock poisoned")?;
        match control {
            Control::Capabilities => unreachable!(),
            Control::Configure { model, limits } => {
                if self
                    .inner
                    .sessions
                    .lock()
                    .expect("codex sessions lock")
                    .get(id)
                    .is_some_and(|s| s.is_running)
                {
                    return Err("Wait for the current turn to finish or stop it first.".into());
                }
                if let Some(limits) = limits {
                    if limits.tokens > 9_007_199_254_740_991 {
                        return Err("Invalid token limit".into());
                    }
                    let conn = self.ensure_session_connection(app, id)?;
                    if !models(&conn.model_catalog(app)?)
                        .iter()
                        .any(|m| m == codex_base_model(&model))
                    {
                        return Err("Persistent is unavailable for this model or account.".into());
                    }
                }
                let meta = {
                    let mut sessions = self.inner.sessions.lock().expect("codex sessions lock");
                    let session = sessions.get_mut(id).ok_or("Codex session not started")?;
                    if session.is_running {
                        return Err("Wait for the current turn to finish or stop it first.".into());
                    }
                    if limits.is_some() && session.model != model {
                        return Err("The host model changed. Select the model again.".into());
                    }
                    session.persistent = Persistent {
                        limits,
                        ..Default::default()
                    };
                    session.metadata()
                };
                emit(app, "claude:status", id, "meta", meta.clone());
                Ok(meta)
            }
            Control::Steer {
                expected_turn_id,
                text,
                images,
                audio_paths,
            } => {
                let prompt = turn_prompt(&text, &images, &audio_paths);
                if prompt.is_empty() {
                    return Err("Enter an instruction or attach a file to steer this turn.".into());
                }
                let thread = {
                    let sessions = self.inner.sessions.lock().expect("codex sessions lock");
                    let session = sessions.get(id).ok_or("Codex session not started")?;
                    let thread = session.steer_target(&expected_turn_id)?;
                    validate_audio_model(&session.model, &audio_paths)?;
                    thread
                };
                // Never start/recycle a process, resume a thread, or retry as a new
                // message when the old turn has already ended.
                let conn = self
                    .for_session(id)
                    .live_connection()
                    .ok_or("Codex is disconnected.")?;
                validate_audio_paths(&audio_paths)?;
                let image_count = images.len();
                let (input, paths) = build_turn_input(prompt, images, &audio_paths)?;
                let mut pending = PendingSteerImages(paths);
                let reply = conn.request_logged(
                    app,
                    id,
                    "turn/steer",
                    json!({
                        "threadId":thread, "expectedTurnId":expected_turn_id,
                        "input":input
                    }),
                    REQUEST_TIMEOUT,
                )?;
                if reply["turnId"] != expected_turn_id {
                    return Err("Unexpected Codex turn acknowledgement.".into());
                }
                let mut msg = make_user_message(id, prompt, image_count, &audio_paths);
                msg["kind"] = json!("steer");
                let mut sessions = self.inner.sessions.lock().expect("codex sessions lock");
                if let Some(s) = sessions
                    .get_mut(id)
                    .filter(|s| s.thread_id.as_ref() == Some(&thread))
                {
                    push_session_item(s, msg.clone());
                    emit(app, "claude:message", id, "message", msg);
                    if s.active_turn_id.as_ref() == Some(&expected_turn_id) {
                        s.temporary_image_paths.append(&mut pending.0);
                        s.persistent.sleep = None;
                        emit(app, "claude:status", id, "meta", s.metadata());
                    }
                }
                Ok(reply)
            }
        }
    }

    pub(super) fn sleep_event(&self, app: &HostContext, id: &str, params: &Value, started: bool) {
        let item = &params["item"];
        let Some(key) = item["id"].as_str() else {
            return;
        };
        let mut sessions = self.inner.sessions.lock().expect("codex sessions lock");
        let Some(s) = sessions.get_mut(id) else {
            return;
        };
        if !s.persistent_running()
            || turn_id_from_params(params)
                .is_some_and(|turn| turn_is_stale_for_session(s, "item/started", &turn))
        {
            return;
        }
        if started {
            let Some(duration) = item["durationMs"].as_u64() else {
                return;
            };
            s.persistent.sleep = Some((key.to_owned(), Instant::now(), duration));
            clear_runtime_status(s);
        } else if s
            .persistent
            .sleep
            .as_ref()
            .is_some_and(|(k, _, _)| k == key)
        {
            s.persistent.sleep = None;
        } else {
            return;
        }
        emit(app, "claude:status", id, "meta", s.metadata());
    }

    // One watchdog per bounded turn on the host. Do not interrupt on the
    // JSON-RPC reader thread: it must remain free to receive the reply.
    pub(super) fn watch_limits(&self, app: &HostContext, id: &str, started: Instant) {
        let state = self.clone();
        let app = app.clone();
        let id = id.to_owned();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(1));
            let due = || {
                let sessions = state.inner.sessions.lock().ok()?;
                let s = sessions.get(&id)?;
                if !s.persistent_running() || s.persistent.started != Some(started) {
                    return None;
                }
                Some(s.persistent.limit(started))
            };
            match due() {
                None => break,
                Some(None) => continue,
                Some(Some(_)) => {}
            }
            let lock = state.turn_operation_lock(&id);
            let Ok(_guard) = lock.lock() else {
                break;
            };
            let Some(Some(reason)) = due() else {
                break;
            };
            {
                let mut sessions = state.inner.sessions.lock().expect("codex sessions lock");
                let Some(s) = sessions.get_mut(&id) else {
                    break;
                };
                if !s.persistent_running() || s.persistent.started != Some(started) {
                    break;
                }
                if s.persistent.stop_reason.is_none() {
                    s.persistent.stop_reason = Some(reason);
                    let msg = make_system_message(
                        &id,
                        format!("Persistent {reason} limit reached. Requesting stop."),
                    );
                    push_session_item(s, msg.clone());
                    emit(&app, "claude:message", &id, "message", msg);
                    emit(&app, "claude:status", &id, "meta", s.metadata());
                }
            }
            let result = state.abort_session_locked(&app, id.clone());
            if result.as_ref().is_ok_and(|value| value["ok"] == true) {
                break;
            }
            log_codex(&app, &id, "Persistent interrupt failed; retrying");
            drop(_guard);
            std::thread::sleep(Duration::from_secs(4));
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unacknowledged_steer_cleans_only_its_own_uploads() {
        let image = "data:image/png;base64,aGVsbG8=";
        let original = data_url_to_temp_image(image).unwrap();
        let images = vec![original.to_string_lossy().into_owned(), image.into()];
        let prompt = turn_prompt(" ", &images, &[]);
        assert_eq!(prompt, "Please analyze the attached image.");
        let (input, paths) = build_turn_input(prompt, images, &[]).unwrap();
        let pending = PendingSteerImages(paths);
        assert_eq!(pending.0.len(), 1);
        let upload = pending.0[0].clone();
        assert_eq!(input[0], json!({"type":"localImage", "path":original}));
        assert_eq!(input[1], json!({"type":"localImage", "path":upload}));
        assert!(upload.is_file());
        drop(pending);
        assert!(!upload.exists());
        assert!(original.is_file());
        cleanup_temp_images(vec![original]);
    }

    #[test]
    fn persistent_catalog_requires_visible_advertised_effort() {
        let page = json!({"data":[
            {"model":"no-access", "supportedReasoningEfforts":[{"reasoningEffort":"high"}]},
            {"model":"hidden", "hidden":true, "supportedReasoningEfforts":[{"reasoningEffort":"persistent"}]},
            {"model":"new-model", "supportedReasoningEfforts":[{"reasoningEffort":"persistent"}]},
            {"model":"other"}
        ]});
        assert_eq!(models(&page), vec!["new-model"]);
    }

    #[test]
    fn persistent_limits_reset_per_turn_and_ignore_preexisting_usage() {
        let mut state = Persistent::default();
        assert!(state.begin(0, false).is_none());
        assert!(state.metadata(true).is_none());
        state.limits = Some(Limits {
            minutes: 1,
            tokens: 100,
        });
        let start = state.begin(0, true).unwrap();
        state.usage(80_000, 50);
        state.usage(80_000, 50);
        assert_eq!(state.used, 50);
        assert_eq!(state.limit(start), None);
        state.usage(80_050, 10);
        assert_eq!(state.limit(start), Some("token"));

        let next = state.begin(80_050, true).unwrap();
        assert_eq!(state.used, 0);
        state.usage(80_060, 50);
        assert_eq!(state.used, 10);
        state.usage(20, 5);
        assert_eq!(state.used, 15);
        assert_eq!(state.limit(next - Duration::from_secs(60)), Some("time"));
        state.limits = Some(Limits::default());
        assert!(state.begin(0, false).is_none());
        state.usage(100_000, 100);
        assert_eq!(state.used, 100_000);
        assert_eq!(state.limit(next - Duration::from_secs(600)), None);
    }
}
