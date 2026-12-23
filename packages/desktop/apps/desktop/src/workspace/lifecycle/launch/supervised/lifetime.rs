//! Passive owner and file notifications remain armed even while the
//! application has no sockets. No timer or polling thread.
#![allow(unsafe_code)]
use super::{binding, lock, presence};
use std::fs::{File, Metadata};
use std::io;
use std::path::{Path, PathBuf};

#[cfg(unix)]
pub(super) fn stamp(_: &Path, meta: &Metadata) -> io::Result<u64> {
    use std::os::unix::fs::MetadataExt;
    Ok(meta.ino())
}

#[cfg(unix)]
pub(super) fn close_pipes() {
    use std::os::fd::AsRawFd;
    let null = File::options()
        .read(true)
        .write(true)
        .open("/dev/null")
        .unwrap_or_else(|_| lock());
    // SAFETY: the bootstrap reader has dropped stdin. Reserve these numbers
    // so an unrelated file cannot become a child's standard handle.
    unsafe {
        if libc::dup2(null.as_raw_fd(), 0) != 0 || libc::dup2(null.as_raw_fd(), 1) != 1 {
            lock()
        }
    }
}

#[cfg(target_os = "macos")]
pub(super) fn observe(pid: u32, paths: [PathBuf; 3]) -> io::Result<()> {
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    let files = paths
        .iter()
        .map(File::open)
        .collect::<io::Result<Vec<_>>>()?;
    // SAFETY: kqueue returns a new descriptor. The observer owns the
    // descriptors until exit. All event slots are sized for the kernel ABI.
    let queue = unsafe { libc::kqueue() };
    if queue < 0 {
        return Err(io::Error::last_os_error());
    }
    let queue = unsafe { OwnedFd::from_raw_fd(queue) };
    let mut changes = Vec::new();
    for file in &files {
        changes.push(libc::kevent {
            ident: file.as_raw_fd() as _,
            filter: libc::EVFILT_VNODE,
            flags: libc::EV_ADD | libc::EV_CLEAR,
            fflags: libc::NOTE_DELETE | libc::NOTE_RENAME | libc::NOTE_WRITE | libc::NOTE_REVOKE,
            data: 0,
            udata: std::ptr::null_mut(),
        });
    }
    changes.push(libc::kevent {
        ident: pid as _,
        filter: libc::EVFILT_PROC,
        flags: libc::EV_ADD | libc::EV_ONESHOT,
        fflags: libc::NOTE_EXIT,
        data: 0,
        udata: std::ptr::null_mut(),
    });
    if unsafe {
        libc::kevent(
            queue.as_raw_fd(),
            changes.as_ptr(),
            changes.len() as _,
            std::ptr::null_mut(),
            0,
            std::ptr::null(),
        )
    } < 0
    {
        return Err(io::Error::last_os_error());
    }
    std::thread::spawn(move || {
        let _files = files;
        loop {
            let mut event = std::mem::MaybeUninit::<libc::kevent>::uninit();
            let n = unsafe {
                libc::kevent(
                    queue.as_raw_fd(),
                    std::ptr::null(),
                    0,
                    event.as_mut_ptr(),
                    1,
                    std::ptr::null(),
                )
            };
            if n < 0 && io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
                continue;
            }
            if n != 1 {
                lock()
            }
            let event = unsafe { event.assume_init() };
            if event.filter == libc::EVFILT_PROC
                || event.fflags & (libc::NOTE_DELETE | libc::NOTE_RENAME | libc::NOTE_REVOKE) != 0
            {
                lock()
            }
            if binding::current().is_err() {
                presence::uncertain()
            }
        }
    });
    Ok(())
}

#[cfg(windows)]
pub(super) fn stamp(path: &Path, _: &Metadata) -> io::Result<u64> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
    };
    let file = File::open(path)?;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: file stays open and info is a writable value of the declared type.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow))
}

#[cfg(windows)]
pub(super) fn close_pipes() {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Console::{
        GetStdHandle, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, SetStdHandle,
    };
    // SAFETY: no remaining users of the two private bootstrap pipes.
    unsafe {
        for kind in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE] {
            let pipe = GetStdHandle(kind);
            if SetStdHandle(kind, std::ptr::null_mut()) == 0 {
                lock()
            }
            CloseHandle(pipe);
        }
    }
}

#[cfg(windows)]
pub(super) fn observe(pid: u32, paths: [PathBuf; 3]) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_NOTIFY_CHANGE_FILE_NAME, FILE_NOTIFY_CHANGE_LAST_WRITE, FILE_NOTIFY_CHANGE_SIZE,
        FindCloseChangeNotification, FindFirstChangeNotificationW, FindNextChangeNotification,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_SYNCHRONIZE, WaitForMultipleObjects,
    };
    // Change notifications use a special destructor, not CloseHandle.
    struct Watch(usize);
    impl Drop for Watch {
        fn drop(&mut self) {
            unsafe {
                FindCloseChangeNotification(std::ptr::with_exposed_provenance_mut(self.0));
            }
        }
    }
    // SAFETY: the wait thread owns every handle, and each path is NUL terminated.
    let owner = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
    if owner.is_null() {
        return Err(io::Error::last_os_error());
    }
    let owner = unsafe { OwnedHandle::from_raw_handle(owner) };
    let mut watches = Vec::new();
    for (i, path) in paths.iter().enumerate() {
        let dir: Vec<_> = path
            .parent()
            .ok_or_else(binding::denied)?
            .as_os_str()
            .encode_wide()
            .chain([0])
            .collect();
        // Database writes beside the lease are unrelated to its identity.
        let mask = FILE_NOTIFY_CHANGE_FILE_NAME
            | if i == 1 {
                0
            } else {
                FILE_NOTIFY_CHANGE_SIZE | FILE_NOTIFY_CHANGE_LAST_WRITE
            };
        let handle = unsafe { FindFirstChangeNotificationW(dir.as_ptr(), 0, mask) };
        if handle == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        watches.push(Watch(handle.expose_provenance()));
    }
    std::thread::spawn(move || {
        let mut handles = vec![owner.as_raw_handle()];
        handles.extend(
            watches
                .iter()
                .map(|w| std::ptr::with_exposed_provenance_mut(w.0)),
        );
        loop {
            let index = unsafe {
                WaitForMultipleObjects(handles.len() as u32, handles.as_ptr(), 0, u32::MAX)
            } as usize;
            if index == 0 || index >= handles.len() {
                lock()
            }
            if unsafe { FindNextChangeNotification(handles[index]) } == 0 {
                lock()
            }
            if binding::current().is_err() {
                presence::uncertain()
            }
        }
    });
    Ok(())
}

#[cfg(not(any(windows, target_os = "macos")))]
pub(super) fn observe(_: u32, _: [PathBuf; 3]) -> io::Result<()> {
    Err(io::ErrorKind::Unsupported.into())
}
