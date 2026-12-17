//! Outlook drags have no CF_HDROP paths. WebView2 has only one OLE target
//! per child HWND, so handle real paths and virtual mail in the same target.
//! Deliver the same window-scoped events and physical coordinates as Wry.
mod mail;
#[cfg(test)]
mod tests;

use crate::{commands::app::log_tauri, host_context::HostContext};
use serde_json::{json, Value};
use std::{cell::Cell, path::PathBuf, rc::Rc};
use tauri::{Emitter, EventTarget, Manager, WebviewWindow};
use windows::{
    core::{implement, Ref, BOOL},
    Win32::{
        Foundation::{HWND, LPARAM, LRESULT, POINT, POINTL, WPARAM},
        Graphics::Gdi::ScreenToClient,
        System::{
            Com::{IDataObject, DVASPECT_CONTENT, FORMATETC, STGMEDIUM, TYMED_HGLOBAL},
            Ole::{
                IDropTarget, IDropTarget_Impl, RegisterDragDrop, ReleaseStgMedium, RevokeDragDrop,
                CF_HDROP, DROPEFFECT, DROPEFFECT_COPY, DROPEFFECT_NONE,
            },
            SystemServices::MODIFIERKEYS_FLAGS,
            Threading::GetCurrentThreadId,
        },
        UI::{
            Shell::{
                DefSubclassProc, DragQueryFileW, RemoveWindowSubclass, SetWindowSubclass, HDROP,
            },
            WindowsAndMessaging::{EnumChildWindows, GetWindowThreadProcessId, WM_NCDESTROY},
        },
    },
};

pub(crate) use mail::cleanup;

// GetData transfers ownership, including the optional pUnkForRelease. Do
// not DragFinish or drop the stream/storage separately.
struct Medium(STGMEDIUM);
impl Drop for Medium {
    fn drop(&mut self) {
        unsafe { ReleaseStgMedium(&mut self.0) };
    }
}

fn format(id: u16, index: i32, tymed: u32) -> FORMATETC {
    FORMATETC {
        cfFormat: id,
        dwAspect: DVASPECT_CONTENT.0,
        lindex: index,
        tymed,
        ..Default::default()
    }
}

fn file_paths(data: &IDataObject) -> Option<Vec<PathBuf>> {
    let request = format(CF_HDROP.0, -1, TYMED_HGLOBAL.0 as u32);
    let medium = Medium(unsafe { data.GetData(&request) }.ok()?);
    if medium.0.tymed != request.tymed {
        return None;
    }
    let handle = HDROP(unsafe { medium.0.u.hGlobal }.0);
    if handle.0.is_null() {
        return None;
    }
    let count = unsafe { DragQueryFileW(handle, u32::MAX, None) };
    let mut paths = Vec::new();
    for i in 0..count {
        let len = unsafe { DragQueryFileW(handle, i, None) };
        if len == 0 || len > 32767 {
            continue;
        }
        let mut buf = vec![0; len as usize + 1];
        let n = unsafe { DragQueryFileW(handle, i, Some(&mut buf)) } as usize;
        if n > 0 && n < buf.len() {
            paths.push(String::from_utf16(&buf[..n]).ok()?.into());
        }
    }
    Some(paths)
}

type Sink = Rc<dyn Fn(&'static str, Value)>;

#[derive(Clone, Copy)]
enum Source {
    Paths,
    Mail,
}

#[implement(IDropTarget)]
struct Target {
    container: HWND,
    sink: Sink,
    active: Cell<Option<Source>>,
}

impl Target {
    fn position(&self, pt: &POINTL) -> Value {
        let mut p = POINT { x: pt.x, y: pt.y };
        let _ = unsafe { ScreenToClient(self.container, &mut p) };
        json!({"x": p.x, "y": p.y})
    }
}

impl IDropTarget_Impl for Target_Impl {
    fn DragEnter(
        &self,
        data: Ref<'_, IDataObject>,
        _: MODIFIERKEYS_FLAGS,
        pt: &POINTL,
        effect: *mut DROPEFFECT,
    ) -> windows::core::Result<()> {
        self.active.set(None);
        let data = data.ok()?;
        let paths = file_paths(data);
        let kind = if paths.as_ref().is_some_and(|v| !v.is_empty()) {
            Some(Source::Paths)
        } else if mail::offered(data) {
            Some(Source::Mail)
        } else {
            paths.as_ref().map(|_| Source::Paths)
        };
        self.active.set(kind);
        if kind.is_some() {
            (self.sink)(
                "tauri://drag-enter",
                json!({"paths":paths.unwrap_or_default(), "position":self.position(pt)}),
            );
        }
        unsafe {
            *effect = if kind.is_some() {
                *effect & DROPEFFECT_COPY
            } else {
                DROPEFFECT_NONE
            }
        };
        Ok(())
    }

    fn DragOver(
        &self,
        _: MODIFIERKEYS_FLAGS,
        pt: &POINTL,
        effect: *mut DROPEFFECT,
    ) -> windows::core::Result<()> {
        if self.active.get().is_some() {
            (self.sink)("tauri://drag-over", json!({"position":self.position(pt)}));
            unsafe { *effect &= DROPEFFECT_COPY };
        } else {
            unsafe { *effect = DROPEFFECT_NONE };
        }
        Ok(())
    }

    fn DragLeave(&self) -> windows::core::Result<()> {
        if self.active.take().is_some() {
            (self.sink)("tauri://drag-leave", Value::Null);
        }
        Ok(())
    }

    fn Drop(
        &self,
        data: Ref<'_, IDataObject>,
        _: MODIFIERKEYS_FLAGS,
        pt: &POINTL,
        effect: *mut DROPEFFECT,
    ) -> windows::core::Result<()> {
        let allowed = unsafe { *effect & DROPEFFECT_COPY };
        unsafe { *effect = DROPEFFECT_NONE };
        let Some(kind) = self.active.take() else {
            return Ok(());
        };
        if allowed == DROPEFFECT_NONE {
            (self.sink)("tauri://drag-leave", Value::Null);
            return Ok(());
        }
        let data = data.ok()?;
        let paths = match kind {
            Source::Paths => file_paths(data),
            Source::Mail => mail::save(data).ok(),
        };
        if let Some(paths) = paths {
            (self.sink)(
                "tauri://drag-drop",
                json!({"paths":paths,"position":self.position(pt)}),
            );
            unsafe { *effect = DROPEFFECT_COPY };
        } else {
            (self.sink)("tauri://drag-leave", Value::Null);
            if matches!(kind, Source::Mail) {
                (self.sink)("bat:mail-drop-error", Value::Null);
            }
        }
        Ok(())
    }
}

// Revoke on the owning STA before the child handle becomes invalid. OLE
// holds a reference to the target (and therefore our event sink) until then.
unsafe extern "system" fn subclass(
    hwnd: HWND,
    msg: u32,
    w: WPARAM,
    l: LPARAM,
    id: usize,
    _: usize,
) -> LRESULT {
    if msg == WM_NCDESTROY {
        let _ = RevokeDragDrop(hwnd);
        let _ = RemoveWindowSubclass(hwnd, Some(subclass), id);
    }
    DefSubclassProc(hwnd, msg, w, l)
}

fn register(container: HWND, sink: Sink) -> usize {
    unsafe extern "system" fn collect(child: HWND, param: LPARAM) -> BOOL {
        if GetWindowThreadProcessId(child, None) == GetCurrentThreadId() {
            (*(param.0 as *mut Vec<HWND>)).push(child);
        }
        BOOL(1)
    }
    let mut children: Vec<HWND> = Vec::new();
    // EnumChildWindows is synchronous. Never install on WebView2's other
    // processes or on unrelated application windows.
    unsafe {
        let _ = EnumChildWindows(
            Some(container),
            Some(collect),
            LPARAM((&mut children as *mut Vec<HWND>) as isize),
        );
    }
    let mut installed = 0;
    for child in children {
        let target: IDropTarget = Target {
            container,
            sink: sink.clone(),
            active: Cell::new(None),
        }
        .into();
        unsafe {
            if !SetWindowSubclass(child, Some(subclass), 1, 0).as_bool() {
                continue;
            }
            if RevokeDragDrop(child).is_ok() && RegisterDragDrop(child, &target).is_ok() {
                installed += 1;
            } else {
                let _ = RemoveWindowSubclass(child, Some(subclass), 1);
            }
        }
    }
    installed
}

pub(crate) fn install(window: &WebviewWindow) {
    let app = window.app_handle().clone();
    let label = window.label().to_owned();
    let ctx = HostContext::from_app(app.clone());
    if window
        .with_webview(move |webview| {
            let mut container = HWND::default();
            if unsafe { webview.controller().ParentWindow(&mut container) }.is_err()
                || container.0.is_null()
            {
                log_tauri(&ctx, "[drop] WebView2 parent unavailable");
                return;
            }
            let count = register(
                container,
                Rc::new(move |event, payload| {
                    if event == "tauri://drag-drop" {
                        let scopes = app.state::<tauri::scope::Scopes>();
                        for path in payload["paths"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(Value::as_str)
                        {
                            if std::path::Path::new(path).is_file() {
                                let _ = scopes.allow_file(path);
                            } else {
                                let _ = scopes.allow_directory(path, false);
                            }
                        }
                    }
                    let _ = app.emit_to(EventTarget::webview(&label), event, payload);
                }),
            );
            log_tauri(
                &ctx,
                &format!("[drop] installed {count} WebView2 drop targets"),
            );
        })
        .is_err()
    {
        log_tauri(
            &HostContext::from_app(window.app_handle().clone()),
            "[drop] could not access WebView2",
        );
    }
}
