//! Read Outlook virtual files from the drag IDataObject, never the clipboard.
//! FileContents is indexed by the position in FileGroupDescriptor.
use super::{format, Medium};
use bat_filesystem::UPLOAD_MAX_TOTAL_BYTES;
use std::{
    fs::{self, File},
    io::Write,
    mem::size_of,
    os::windows::ffi::OsStrExt,
    path::{Path, PathBuf},
    sync::Mutex,
};
use windows::{
    core::PCWSTR,
    Win32::{
        Foundation::S_OK,
        Globalization::{MultiByteToWideChar, CP_ACP, MULTI_BYTE_TO_WIDE_CHAR_FLAGS},
        System::{
            Com::{
                IDataObject, IStream, StructuredStorage::StgCreateDocfile, STATFLAG_NONAME,
                STATSTG, STGM_READWRITE, STGM_SHARE_EXCLUSIVE, STREAM_SEEK_SET, TYMED_HGLOBAL,
                TYMED_ISTORAGE, TYMED_ISTREAM,
            },
            DataExchange::RegisterClipboardFormatW,
            Memory::{GlobalLock, GlobalSize, GlobalUnlock},
        },
        UI::Shell::{
            CFSTR_FILECONTENTS, CFSTR_FILEDESCRIPTORA, CFSTR_FILEDESCRIPTORW, FD_FILESIZE,
            FILEDESCRIPTORA, FILEDESCRIPTORW,
        },
    },
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const MAX_FILES: usize = 10; // Both agent panels have ten file slots.
                             // Referenced by path, including after Send or a panel switch. Keep files
                             // until BAT exits, and let TempDir remove incomplete batches on any error.
static DROPS: Mutex<Vec<tempfile::TempDir>> = Mutex::new(Vec::new());

pub(crate) fn cleanup() {
    if let Ok(mut dirs) = DROPS.lock() {
        dirs.clear();
    }
}

fn descriptor(wide: bool) -> windows::Win32::System::Com::FORMATETC {
    let name = if wide {
        CFSTR_FILEDESCRIPTORW
    } else {
        CFSTR_FILEDESCRIPTORA
    };
    format(
        unsafe { RegisterClipboardFormatW(name) } as u16,
        -1,
        TYMED_HGLOBAL.0 as u32,
    )
}

pub(super) fn offered(data: &IDataObject) -> bool {
    // Don't ask Outlook to render the message while merely hovering.
    [true, false]
        .into_iter()
        .any(|wide| unsafe { data.QueryGetData(&descriptor(wide)) == S_OK })
}

impl Medium {
    fn with_bytes<T>(&self, read: impl FnOnce(&[u8]) -> Result<T>) -> Result<T> {
        if self.0.tymed != TYMED_HGLOBAL.0 as u32 {
            return Err("expected HGLOBAL".into());
        }
        let handle = unsafe { self.0.u.hGlobal };
        let len = unsafe { GlobalSize(handle) };
        if len == 0 || len > UPLOAD_MAX_TOTAL_BYTES as usize {
            return Err("invalid memory size".into());
        }
        let ptr = unsafe { GlobalLock(handle) };
        if ptr.is_null() {
            return Err("could not lock drop data".into());
        }
        // The medium stays alive and locked for the duration of the callback.
        let result = read(unsafe { std::slice::from_raw_parts(ptr.cast(), len) });
        let _ = unsafe { GlobalUnlock(handle) };
        result
    }
}

#[derive(Debug)]
struct Mail {
    name: String,
    size: Option<u64>,
}

fn mail_name(raw: &str) -> Option<String> {
    let name = raw.rsplit(['/', '\\']).next()?.trim();
    let (stem, ext) = name.rsplit_once('.')?;
    if !ext.eq_ignore_ascii_case("msg") && !ext.eq_ignore_ascii_case("eml") {
        return None;
    }
    let stem: String = stem
        .trim_matches([' ', '.'])
        .chars()
        .take(90)
        .map(|c| {
            if c.is_control() || "<>:\"|?*".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    // Keep the subject intact, except for Windows device names.
    let base = stem.split('.').next()?.trim_end().to_ascii_uppercase();
    let reserved = matches!(
        base.as_str(),
        "" | "CON" | "AUX" | "PRN" | "NUL" | "CONIN$" | "CONOUT$"
    ) || ["COM", "LPT"].iter().any(|prefix| {
        base.strip_prefix(prefix)
            .is_some_and(|s| s.chars().count() == 1 && s.chars().all(|c| c.is_numeric()))
    });
    Some(format!(
        "{}{stem}.{ext}",
        if reserved { "mail-" } else { "" }
    ))
}

fn parse(bytes: &[u8], wide: bool) -> Result<Vec<Mail>> {
    let count = u32::from_le_bytes(bytes.get(..4).ok_or("missing count")?.try_into()?) as usize;
    let stride = if wide {
        size_of::<FILEDESCRIPTORW>()
    } else {
        size_of::<FILEDESCRIPTORA>()
    };
    if !(1..=MAX_FILES).contains(&count) || bytes.len() < 4 + count * stride {
        return Err("invalid file descriptor count".into());
    }
    let mut files = Vec::with_capacity(count);
    for chunk in bytes[4..].chunks_exact(stride).take(count) {
        // FILEGROUPDESCRIPTOR is packed and has a variable length array.
        let (name, flags, hi, lo) = if wide {
            let d = unsafe { chunk.as_ptr().cast::<FILEDESCRIPTORW>().read_unaligned() };
            let buf = d.cFileName;
            let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
            (
                String::from_utf16_lossy(&buf[..len]),
                d.dwFlags,
                d.nFileSizeHigh,
                d.nFileSizeLow,
            )
        } else {
            let d = unsafe { chunk.as_ptr().cast::<FILEDESCRIPTORA>().read_unaligned() };
            let src = d.cFileName.map(|c| c as u8);
            let len = src.iter().position(|&c| c == 0).unwrap_or(src.len());
            let mut buf = [0u16; 260];
            let n = unsafe {
                MultiByteToWideChar(
                    CP_ACP,
                    MULTI_BYTE_TO_WIDE_CHAR_FLAGS(0),
                    &src[..len],
                    Some(&mut buf),
                )
            };
            (
                String::from_utf16_lossy(&buf[..n as usize]),
                d.dwFlags,
                d.nFileSizeHigh,
                d.nFileSizeLow,
            )
        };
        let name = mail_name(&name).ok_or("not an Outlook message")?;
        let size = ((hi as u64) << 32) | lo as u64;
        let size = (flags & FD_FILESIZE.0 as u32 != 0 && size > 0).then_some(size);
        if size.is_some_and(|n| n > UPLOAD_MAX_TOTAL_BYTES) {
            return Err("message too large".into());
        }
        files.push(Mail { name, size });
    }
    Ok(files)
}

fn copy_stream(stream: &IStream, file: &mut File) -> Result<()> {
    // Some providers supply a non-seekable stream already at position zero.
    let _ = unsafe { stream.Seek(0, STREAM_SEEK_SET, None) };
    let mut buffer = vec![0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let mut n = 0;
        unsafe {
            stream
                .Read(
                    buffer.as_mut_ptr().cast(),
                    buffer.len() as u32,
                    Some(&mut n),
                )
                .ok()?;
        }
        if n == 0 {
            return Ok(());
        }
        total += n as u64;
        if total > UPLOAD_MAX_TOTAL_BYTES {
            return Err("message too large".into());
        }
        file.write_all(buffer.get(..n as usize).ok_or("invalid stream length")?)?;
    }
}

fn write_contents(medium: &Medium, path: &Path, size: Option<u64>) -> Result<()> {
    // Only access the STGMEDIUM union member selected by its actual tymed.
    match medium.0.tymed as i32 {
        kind if kind == TYMED_ISTORAGE.0 => unsafe {
            // Classic Outlook supplies a compound document, not a byte
            // stream. Preserve all substorages, attachments and root CLSID.
            let source = medium.0.u.pstg.as_ref().ok_or("missing storage")?;
            let name: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
            let dest = StgCreateDocfile(
                PCWSTR(name.as_ptr()),
                STGM_READWRITE | STGM_SHARE_EXCLUSIVE,
                None,
            )?;
            source.CopyTo(None, None, &dest)?;
            let mut stat = STATSTG::default();
            if source.Stat(&mut stat, STATFLAG_NONAME.0 as u32).is_ok() {
                dest.SetClass(&stat.clsid)?;
            }
            dest.Commit(0)?;
        },
        kind if kind == TYMED_ISTREAM.0 => {
            let stream = unsafe { medium.0.u.pstm.as_ref() }.ok_or("missing stream")?;
            copy_stream(stream, &mut File::create_new(path)?)?;
        }
        kind if kind == TYMED_HGLOBAL.0 => medium.with_bytes(|bytes| {
            let len = size.map_or(bytes.len(), |n| n as usize);
            File::create_new(path)?.write_all(bytes.get(..len).ok_or("truncated drop")?)?;
            Ok(())
        })?,
        _ => return Err("unsupported mail medium".into()),
    }
    let written = fs::metadata(path)?.len();
    if !(1..=UPLOAD_MAX_TOTAL_BYTES).contains(&written) {
        return Err("invalid message size".into());
    }
    // A reconstructed compound file can have different sector padding.
    // Byte streams should agree with the size promised by the descriptor.
    if medium.0.tymed == TYMED_ISTREAM.0 as u32 && size.is_some_and(|n| n != written) {
        return Err("incomplete mail stream".into());
    }
    Ok(())
}

pub(super) fn save(data: &IDataObject) -> Result<Vec<PathBuf>> {
    let (wide, group) = [true, false]
        .into_iter()
        .find_map(|wide| unsafe {
            data.GetData(&descriptor(wide))
                .ok()
                .map(|m| (wide, Medium(m)))
        })
        .ok_or("missing mail descriptors")?;
    let files = group.with_bytes(|bytes| parse(bytes, wide))?;
    let dir = tempfile::Builder::new().prefix("bat-outlook-").tempdir()?;
    let contents = unsafe { RegisterClipboardFormatW(CFSTR_FILECONTENTS) } as u16;
    let mut paths = Vec::with_capacity(files.len());
    for (index, file) in files.iter().enumerate() {
        // Some Outlook versions require an exact TYMED instead of a bitmask.
        let medium = [TYMED_ISTORAGE, TYMED_ISTREAM, TYMED_HGLOBAL]
            .into_iter()
            .find_map(|ty| unsafe {
                data.GetData(&format(contents, index as i32, ty.0 as u32))
                    .ok()
            })
            .map(Medium)
            .ok_or("missing message contents")?;
        // Distinct directories let two messages keep the same subject.
        let folder = dir.path().join(index.to_string());
        fs::create_dir(&folder)?;
        let path = folder.join(&file.name);
        write_contents(&medium, &path, file.size)?;
        paths.push(path);
    }
    DROPS
        .lock()
        .map_err(|_| "mail storage unavailable")?
        .push(dir);
    Ok(paths)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mail_only_uses_safe_basenames() {
        assert_eq!(
            mail_name(r"..\..\信件:報價?.MSG").as_deref(),
            Some("信件_報價_.MSG")
        );
        assert_eq!(mail_name("folder/con.msg").as_deref(), Some("mail-con.msg"));
        assert_eq!(mail_name("some.eml").as_deref(), Some("some.eml"));
        assert!(mail_name("mail.msg.exe").is_none());
        assert!(mail_name("message.msg:ads").is_none());
    }

    #[test]
    fn parses_legacy_descriptors_and_rejects_invalid_sizes() {
        let mut bytes = vec![0; 4 + size_of::<FILEDESCRIPTORA>()];
        bytes[..4].copy_from_slice(&1u32.to_le_bytes());
        let name = 4 + std::mem::offset_of!(FILEDESCRIPTORA, cFileName);
        bytes[name..name + 7].copy_from_slice(b"old.msg");
        assert_eq!(parse(&bytes, false).unwrap()[0].name, "old.msg");
        assert!(parse(&bytes, true).is_err());
        bytes[4..8].copy_from_slice(&FD_FILESIZE.0.to_le_bytes());
        bytes[4 + std::mem::offset_of!(FILEDESCRIPTORA, nFileSizeHigh)] = 1;
        assert!(parse(&bytes, false).is_err());
        assert!(parse(&u32::MAX.to_le_bytes(), true).is_err());
    }
}
