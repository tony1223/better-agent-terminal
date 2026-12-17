//! In-process OLE source. Exercises the actual IDropTarget ABI without
//! touching the user's Outlook profile or clipboard.
use super::*;
use std::{
    cell::RefCell,
    fs,
    mem::{offset_of, size_of, ManuallyDrop},
    path::Path,
};
use windows::{
    core::{w, Result, GUID, HRESULT, PCWSTR},
    Win32::{
        Foundation::{DV_E_FORMATETC, E_NOTIMPL, HGLOBAL, S_OK},
        System::{
            Com::{
                IAdviseSink, IDataObject_Impl, IEnumFORMATETC, IEnumSTATDATA,
                StructuredStorage::{
                    CreateILockBytesOnHGlobal, CreateStreamOnHGlobal, StgCreateDocfileOnILockBytes,
                    StgOpenStorage,
                },
                STGMEDIUM_0, STGM_READWRITE, STGM_SHARE_EXCLUSIVE, TYMED_ISTORAGE, TYMED_ISTREAM,
            },
            DataExchange::RegisterClipboardFormatW,
            Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE},
            Ole::{OleInitialize, OleUninitialize, DROPEFFECT_MOVE},
        },
        UI::Shell::{
            CFSTR_FILECONTENTS, CFSTR_FILEDESCRIPTORW, DROPFILES, FD_FILESIZE, FILEDESCRIPTORW,
        },
    },
};

fn global(bytes: &[u8]) -> Result<STGMEDIUM> {
    unsafe {
        let handle = GlobalAlloc(GMEM_MOVEABLE, bytes.len())?;
        let dst = GlobalLock(handle);
        if dst.is_null() {
            return Err(windows::core::Error::from_win32());
        }
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), dst.cast(), bytes.len());
        let _ = GlobalUnlock(handle);
        Ok(STGMEDIUM {
            tymed: TYMED_HGLOBAL.0 as u32,
            u: STGMEDIUM_0 { hGlobal: handle },
            ..Default::default()
        })
    }
}

fn put_wide(dst: &mut [u8], name: &str) {
    for (unit, pair) in name.encode_utf16().zip(dst.chunks_exact_mut(2)) {
        pair.copy_from_slice(&unit.to_le_bytes());
    }
}

const SUBJECT: &str = "專案報告.msg";
const REAL: &str = r"C:\mail\已儲存.msg";
const CLSID: GUID = GUID::from_u128(0x00020d0b_0000_0000_c000_000000000046);
const PAYLOAD: &[u8] = b"attachment data";

#[implement(IDataObject)]
struct SourceData {
    real: bool,
    invalid: bool,
    reads: Rc<Cell<usize>>,
}

impl IDataObject_Impl for SourceData_Impl {
    fn QueryGetData(&self, request: *const FORMATETC) -> HRESULT {
        let id = unsafe { (*request).cfFormat };
        let descriptor = unsafe { RegisterClipboardFormatW(CFSTR_FILEDESCRIPTORW) } as u16;
        let contents = unsafe { RegisterClipboardFormatW(CFSTR_FILECONTENTS) } as u16;
        if (self.real && id == CF_HDROP.0) || (!self.real && (id == descriptor || id == contents)) {
            S_OK
        } else {
            DV_E_FORMATETC
        }
    }

    fn GetData(&self, request: *const FORMATETC) -> Result<STGMEDIUM> {
        self.QueryGetData(request).ok()?;
        let req = unsafe { &*request };
        if self.real {
            let mut bytes = vec![0; size_of::<DROPFILES>() + 2 * (REAL.encode_utf16().count() + 2)];
            bytes[..4].copy_from_slice(&(size_of::<DROPFILES>() as u32).to_le_bytes());
            bytes[offset_of!(DROPFILES, fWide)] = 1;
            put_wide(&mut bytes[size_of::<DROPFILES>()..], REAL);
            return global(&bytes);
        }
        if req.cfFormat == unsafe { RegisterClipboardFormatW(CFSTR_FILEDESCRIPTORW) } as u16 {
            let mut bytes = vec![0; 4 + 3 * size_of::<FILEDESCRIPTORW>()];
            bytes[..4].copy_from_slice(&3u32.to_le_bytes());
            for (i, row) in bytes[4..]
                .chunks_mut(size_of::<FILEDESCRIPTORW>())
                .enumerate()
            {
                put_wide(&mut row[offset_of!(FILEDESCRIPTORW, cFileName)..], SUBJECT);
                if i == 2 {
                    row[..4].copy_from_slice(&FD_FILESIZE.0.to_le_bytes());
                    let at = offset_of!(FILEDESCRIPTORW, nFileSizeLow);
                    row[at..at + 4].copy_from_slice(&(PAYLOAD.len() as u32).to_le_bytes());
                }
            }
            if self.invalid {
                bytes.truncate(8);
            }
            return global(&bytes);
        }
        let mode = STGM_READWRITE | STGM_SHARE_EXCLUSIVE;
        unsafe {
            let u = match req.lindex {
                0 if req.tymed == TYMED_ISTORAGE.0 as u32 => {
                    let mem = CreateILockBytesOnHGlobal(None, true)?;
                    let doc = StgCreateDocfileOnILockBytes(
                        &mem,
                        mode | windows::Win32::System::Com::STGM_CREATE,
                        0,
                    )?;
                    doc.SetClass(&CLSID)?;
                    let sub = doc.CreateStorage(w!("__attach_version1.0_#00000000"), mode, 0, 0)?;
                    let stream = sub.CreateStream(w!("__substg1.0_37010102"), mode, 0, 0)?;
                    stream
                        .Write(PAYLOAD.as_ptr().cast(), PAYLOAD.len() as u32, None)
                        .ok()?;
                    drop(stream);
                    drop(sub);
                    doc.Commit(0)?;
                    STGMEDIUM_0 {
                        pstg: ManuallyDrop::new(Some(doc)),
                    }
                }
                1 if req.tymed == TYMED_ISTREAM.0 as u32 => {
                    let stream = CreateStreamOnHGlobal(HGLOBAL::default(), true)?;
                    stream
                        .Write(PAYLOAD.as_ptr().cast(), PAYLOAD.len() as u32, None)
                        .ok()?;
                    STGMEDIUM_0 {
                        pstm: ManuallyDrop::new(Some(stream)),
                    }
                }
                2 if req.tymed == TYMED_HGLOBAL.0 as u32 => {
                    self.reads.set(self.reads.get() + 1);
                    return global(PAYLOAD);
                }
                _ => return Err(DV_E_FORMATETC.into()),
            };
            self.reads.set(self.reads.get() + 1);
            Ok(STGMEDIUM {
                tymed: req.tymed,
                u,
                ..Default::default()
            })
        }
    }
    fn GetDataHere(&self, _: *const FORMATETC, _: *mut STGMEDIUM) -> Result<()> {
        Err(E_NOTIMPL.into())
    }
    fn GetCanonicalFormatEtc(&self, _: *const FORMATETC, _: *mut FORMATETC) -> HRESULT {
        E_NOTIMPL
    }
    fn SetData(&self, _: *const FORMATETC, _: *const STGMEDIUM, _: BOOL) -> Result<()> {
        Err(E_NOTIMPL.into())
    }
    fn EnumFormatEtc(&self, _: u32) -> Result<IEnumFORMATETC> {
        Err(E_NOTIMPL.into())
    }
    fn DAdvise(&self, _: *const FORMATETC, _: u32, _: Ref<'_, IAdviseSink>) -> Result<u32> {
        Err(E_NOTIMPL.into())
    }
    fn DUnadvise(&self, _: u32) -> Result<()> {
        Err(E_NOTIMPL.into())
    }
    fn EnumDAdvise(&self) -> Result<IEnumSTATDATA> {
        Err(E_NOTIMPL.into())
    }
}

#[test]
fn windows_ole_drop_preserves_outlook_storage_stream_memory_and_explorer_paths() {
    unsafe {
        OleInitialize(None).unwrap();
    }
    let events = Rc::new(RefCell::new(Vec::new()));
    let capture = events.clone();
    let target: IDropTarget = Target {
        container: HWND::default(),
        active: Cell::new(None),
        sink: Rc::new(move |name, payload| capture.borrow_mut().push((name, payload))),
    }
    .into();
    let pt = POINTL { x: 50, y: 100 };
    let keys = MODIFIERKEYS_FLAGS(0);
    for (real, invalid) in [(false, false), (false, true), (true, false)] {
        let reads = Rc::new(Cell::new(0));
        let source: IDataObject = SourceData {
            real,
            invalid,
            reads: reads.clone(),
        }
        .into();
        let mut effect = DROPEFFECT_COPY | DROPEFFECT_MOVE;
        unsafe {
            target.DragEnter(&source, keys, pt, &mut effect).unwrap();
            target.DragOver(keys, pt, &mut effect).unwrap();
            assert_eq!(effect, DROPEFFECT_COPY);
            target.DragLeave().unwrap();
            assert_eq!(reads.get(), 0);
            target.DragEnter(&source, keys, pt, &mut effect).unwrap();
            target.Drop(&source, keys, pt, &mut effect).unwrap();
        }
        let (name, payload) = events.borrow_mut().pop().unwrap();
        if invalid {
            assert_eq!(effect, DROPEFFECT_NONE);
            assert_eq!(name, "bat:mail-drop-error");
            assert_eq!(reads.get(), 0);
        } else if real {
            assert_eq!(name, "tauri://drag-drop");
            assert_eq!(payload["paths"], json!([REAL]));
        } else {
            assert_eq!(name, "tauri://drag-drop");
            assert_eq!(effect, DROPEFFECT_COPY);
            assert_eq!(reads.get(), 3);
            let paths: Vec<PathBuf> = serde_json::from_value(payload["paths"].clone()).unwrap();
            assert_eq!(paths.len(), 3);
            for path in &paths {
                assert_eq!(path.file_name().unwrap(), SUBJECT);
                // Remote sessions pass through the transfer path guard.
                assert!(crate::path_guard::resolve_transfer_path(path).is_ok());
            }
            assert_ne!(paths[1], paths[2]);
            assert_eq!(fs::read(&paths[1]).unwrap(), PAYLOAD);
            assert_eq!(fs::read(&paths[2]).unwrap(), PAYLOAD);
            check_storage(&paths[0]);
            cleanup();
            assert!(paths.iter().all(|p| !p.exists()));
        }
    }
    drop(target);
    unsafe { OleUninitialize() };
}

fn check_storage(path: &Path) {
    use std::os::windows::ffi::OsStrExt;
    let name: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    unsafe {
        let doc =
            StgOpenStorage(PCWSTR(name.as_ptr()), None, STGM_SHARE_EXCLUSIVE, None, 0).unwrap();
        let mut stat = Default::default();
        doc.Stat(&mut stat, 1).unwrap();
        assert_eq!(stat.clsid, CLSID);
        let sub = doc
            .OpenStorage(
                w!("__attach_version1.0_#00000000"),
                None,
                STGM_SHARE_EXCLUSIVE,
                std::ptr::null(),
                0,
            )
            .unwrap();
        let stream = sub
            .OpenStream(w!("__substg1.0_37010102"), None, STGM_SHARE_EXCLUSIVE, 0)
            .unwrap();
        let mut buf = [0u8; PAYLOAD.len()];
        stream
            .Read(buf.as_mut_ptr().cast(), buf.len() as u32, None)
            .ok()
            .unwrap();
        assert_eq!(buf, PAYLOAD);
    }
}
