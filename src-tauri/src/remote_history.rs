//! Private, session-lifetime index for remote Codex scrollback. The runtime
//! retains the mutable tail. Only evicted rows go into the anonymous file.
//! Neither a panel's mutable BAT archive nor the original rollout is rewritten.
use serde_json::{json, Value};
use std::{
    fs::File,
    io::{Read, Seek, SeekFrom, Write},
    sync::{Arc, Mutex},
};

const MAX_ROWS: usize = 120;
const PAGE_BYTES: usize = 1024 * 1024;
const DETAIL_BYTES: usize = 64 * 1024;
const STALE: &str = "History changed. Reload the session.";
const UNAVAILABLE: &str = "Earlier history unavailable. Reopen the original transcript.";

#[derive(Default)]
struct Prefix {
    file: Option<File>,
    ends: Vec<u64>,
    failed: bool,
}

#[derive(Clone)]
pub(crate) struct History {
    key: String,
    prefix: Arc<Mutex<Prefix>>,
    // Cache at most one open detail from the mutable window. Page reads
    // must not repeatedly serialize an entire multi-MiB tool result.
    detail: Arc<Mutex<Option<(usize, Prefix)>>>,
}

impl Default for History {
    fn default() -> Self {
        Self {
            key: format!("{:032x}", rand::random::<u128>()),
            prefix: Default::default(),
            detail: Default::default(),
        }
    }
}

impl Prefix {
    fn append(&mut self, rows: &[Value]) -> std::io::Result<()> {
        if self.file.is_none() {
            self.file = Some(tempfile::tempfile()?);
        }
        let file = self.file.as_mut().unwrap();
        let mut end = file.seek(SeekFrom::End(0))?;
        for row in rows {
            let data = serde_json::to_vec(row)?;
            file.write_all(&data)?;
            end += data.len() as u64;
            self.ends.push(end);
        }
        Ok(())
    }

    fn read(&mut self, index: usize, offset: u64, limit: usize) -> Result<(Vec<u8>, bool), String> {
        let end = *self.ends.get(index).ok_or(STALE)?;
        if end == 0 {
            return Err(UNAVAILABLE.into());
        }
        let start = if index == 0 { 0 } else { self.ends[index - 1] };
        let start = start
            .checked_add(offset)
            .filter(|s| *s < end)
            .ok_or(STALE)?;
        let file = self.file.as_mut().ok_or(UNAVAILABLE)?;
        let mut data = vec![0; limit.min((end - start) as usize)];
        file.seek(SeekFrom::Start(start))
            .and_then(|_| file.read_exact(&mut data))
            .map_err(|_| UNAVAILABLE.to_string())?;
        let done = start + data.len() as u64 == end;
        Ok((data, done))
    }
}

impl History {
    pub fn append(&self, rows: &[Value]) {
        if rows.is_empty() {
            return;
        }
        let mut prefix = self.prefix.lock().expect("history prefix");
        let expected = prefix.ends.len() + rows.len();
        if prefix.failed || prefix.append(rows).is_err() {
            prefix.failed = true;
            // Keep absolute indices stable. Missing disk rows must fail the
            // read explicitly, never look like the beginning of the thread.
            prefix.ends.resize(expected, 0);
        }
    }

    pub fn len(&self) -> usize {
        self.prefix.lock().expect("history prefix").ends.len()
    }

    // Select newest first, but always return chronological order. Absolute
    // indices are stable across appends, including eviction from the live tail.
    pub fn tail(&self, live: &[Value]) -> Vec<Value> {
        let base = self.len();
        let end = base + live.len();
        let mut rows = self
            .collect(
                end,
                MAX_ROWS.min(live.len()),
                |i| Ok(live[i - base].clone()),
            )
            .expect("in-memory tail");
        let before = end - rows.len();
        if let Some(first) = rows.first_mut() {
            first["remotePage"] = json!({"key": self.key, "before":before, "total":end});
        }
        rows
    }

    fn collect(
        &self,
        end: usize,
        limit: usize,
        mut read: impl FnMut(usize) -> Result<Value, String>,
    ) -> Result<Vec<Value>, String> {
        let mut rows = Vec::new();
        let mut remaining = PAGE_BYTES - 1024;
        for index in (end.saturating_sub(limit.min(MAX_ROWS))..end).rev() {
            let mut row = read(index)?;
            if row.get("toolName").is_some() {
                crate::remote_tool_preview::compact(&mut row);
            }
            let mut bytes = crate::remote_core::serialized_response_size(&row);
            if bytes > PAGE_BYTES / 2 {
                // Large inline media, deeply nested tool output or a single
                // long message. Preserve identity and provide a detail cursor.
                let mut preview = json!({});
                for key in [
                    "id",
                    "sessionId",
                    "parentToolUseId",
                    "timestamp",
                    "role",
                    "toolName",
                    "status",
                ] {
                    if let Some(value) = row.get(key) {
                        if crate::remote_core::serialized_response_size(value) <= 4096 {
                            preview[key] = value.clone();
                        }
                    }
                }
                if row.get("toolName").is_some() {
                    preview["input"] = json!({});
                    preview["payloadPreview"] = json!({"input":true,"result":true});
                } else {
                    let text = row["content"].as_str().unwrap_or_default();
                    preview["content"] =
                        json!(format!("{}…", text.chars().take(4096).collect::<String>()));
                }
                row = preview;
                row["remoteDetail"] = json!({"key":self.key,"index":index});
                bytes = crate::remote_core::serialized_response_size(&row);
            } else if row.get("payloadPreview").is_some() {
                row["remoteDetail"] = json!({"key":self.key,"index":index});
                bytes = crate::remote_core::serialized_response_size(&row);
            }
            let bytes = bytes.saturating_add(1);
            if bytes > remaining {
                break;
            }
            remaining -= bytes;
            rows.push(row);
        }
        rows.reverse();
        Ok(rows)
    }

    pub fn same_session(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.prefix, &other.prefix)
    }

    pub fn page(
        &self,
        total: usize,
        params: &Value,
        mut live: impl FnMut(usize) -> Result<Option<Value>, String>,
    ) -> Result<Value, String> {
        if params["key"] != self.key {
            return Err(STALE.into());
        }
        let end = params["before"]
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .filter(|n| *n <= total)
            .ok_or(STALE)?;
        if let Some(offset) = params["detail"].as_u64() {
            let index = end.checked_sub(1).ok_or(STALE)?;
            let (bytes, done) = if index < self.len() {
                self.prefix
                    .lock()
                    .map_err(|_| UNAVAILABLE)?
                    .read(index, offset, DETAIL_BYTES)?
            } else {
                let mut cache = self.detail.lock().map_err(|_| UNAVAILABLE)?;
                if offset == 0 || cache.as_ref().map(|(i, _)| *i) != Some(index) {
                    if let Some(row) = live(index)? {
                        let mut file = Prefix::default();
                        file.append(&[row]).map_err(|_| UNAVAILABLE)?;
                        *cache = Some((index, file));
                    }
                }
                match cache.as_mut() {
                    Some((i, file)) if *i == index => file.read(0, offset, DETAIL_BYTES)?,
                    _ => self.prefix.lock().map_err(|_| UNAVAILABLE)?.read(
                        index,
                        offset,
                        DETAIL_BYTES,
                    )?,
                }
            };
            let text = match std::str::from_utf8(&bytes) {
                Ok(text) => text,
                Err(e) if !done && e.error_len().is_none() => {
                    std::str::from_utf8(&bytes[..e.valid_up_to()]).map_err(|_| STALE)?
                }
                _ => return Err(STALE.into()),
            };
            return Ok(json!({"text":text,"next":offset+text.len() as u64,"done":done}));
        }
        let limit = params["limit"]
            .as_u64()
            .unwrap_or(MAX_ROWS as u64)
            .clamp(1, MAX_ROWS as u64) as usize;
        let messages = self.collect(end, limit, |i| {
            if i >= self.len() {
                if let Some(row) = live(i)? {
                    return Ok(row);
                }
            }
            let (bytes, _) = self
                .prefix
                .lock()
                .map_err(|_| UNAVAILABLE)?
                .read(i, 0, usize::MAX)?;
            serde_json::from_slice(&bytes).map_err(|_| UNAVAILABLE.into())
        })?;
        let start = end - messages.len();
        Ok(json!({"start":start,"end":end,"messages":messages,"hasMore":start>0}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn details_reassemble_utf8_from_both_memory_and_disk() {
        let history = History::default();
        let row = json!({"id":"t","toolName":"Read","input":{},"result":"測試💡".repeat(21000)});
        let tail = history.tail(std::slice::from_ref(&row));
        assert_eq!(tail[0]["remoteDetail"]["index"], 0);
        for on_disk in [false, true] {
            if on_disk {
                history.append(std::slice::from_ref(&row));
            }
            let mut text = String::new();
            let mut reads = 0;
            loop {
                let part = history
                    .page(
                        1,
                        &json!({"key":history.key,"before":1,"detail":text.len()}),
                        |_| {
                            reads += 1;
                            Ok(Some(row.clone()))
                        },
                    )
                    .unwrap();
                let chunk = part["text"].as_str().unwrap();
                assert!(!chunk.is_empty() && chunk.len() <= DETAIL_BYTES);
                text.push_str(chunk);
                assert_eq!(part["next"], text.len());
                if part["done"] == true {
                    break;
                }
            }
            assert_eq!(reads, if on_disk { 0 } else { 1 });
            assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), row);
        }
    }

    #[test]
    fn unavailable_prefix_never_silently_renumbers_history() {
        let history = History::default();
        history.prefix.lock().unwrap().failed = true;
        history.append(&[json!({"id":"old"})]);
        let rows =
            history.tail(&[json!({"id":"new","role":"assistant","content":"a".repeat(800_000)})]);
        assert_eq!(rows[0]["remotePage"]["before"], 1);
        assert_eq!(rows[0]["remoteDetail"]["index"], 1);
        assert_eq!(
            history
                .page(
                    2,
                    &json!({"key":history.key,"before":1}),
                    |_| unreachable!()
                )
                .unwrap_err(),
            UNAVAILABLE
        );
    }
}
