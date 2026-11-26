use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
};

use chrono::{DateTime, Utc};
use sha2::{Digest, Sha256};
use uuid::Uuid;

pub fn uploads(root: &Path) -> PathBuf {
    root.join("tmp/uploads")
}

pub fn upload_path(root: &Path, id: Uuid) -> PathBuf {
    uploads(root).join(format!("chunk_{id}.part"))
}

pub fn writable_uploads(root: &Path) -> io::Result<PathBuf> {
    let dir = uploads(root);
    fs::create_dir_all(&dir)?;
    let resolved = fs::canonicalize(&dir)?;
    if !resolved.starts_with(root) {
        return Err(io::Error::from(io::ErrorKind::PermissionDenied));
    }
    Ok(dir)
}

pub fn regular_file(path: &Path) -> io::Result<File> {
    if !fs::symlink_metadata(path)?.file_type().is_file() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let file = File::open(path)?;
    if !file.metadata()?.is_file() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(file)
}

pub fn hash_reader(mut input: impl Read) -> io::Result<(String, i64)> {
    let mut hash = Sha256::new();
    let mut size = 0;
    let mut buf = [0; 64 * 1024];
    loop {
        let n = input.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
        size += n as i64;
    }
    Ok((hex::encode(hash.finalize()), size))
}

pub fn integrity(root: &Path, relative: &str, expected: &str) -> bool {
    safe_existing(root, Path::new(relative))
        .and_then(|file| regular_file(&file))
        .and_then(hash_reader)
        .is_ok_and(|(sha, _)| sha == expected)
}

pub fn safe_existing(root: &Path, relative: &Path) -> io::Result<PathBuf> {
    let path = safe_path(root, relative)?;
    let resolved = fs::canonicalize(path)?;
    if !resolved.starts_with(root) {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(resolved)
}

pub fn safe_path(root: &Path, relative: &Path) -> io::Result<PathBuf> {
    if relative.as_os_str().is_empty()
        || relative
            .components()
            .any(|part| !matches!(part, Component::Normal(_)))
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(root.join(relative))
}

pub fn original_relative(taken: &str, sha: &str, filename: &str) -> String {
    let day = DateTime::parse_from_rfc3339(taken)
        .ok()
        .map(|d| d.with_timezone(&Utc));
    let folder = day.map_or_else(
        || "unknown/00".to_owned(),
        |d| d.format("%Y/%m").to_string(),
    );
    let name = Path::new(filename)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("");
    let mut cleaned = String::new();
    let mut invalid_run = false;
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '_' | '.' | '-' | '(' | ')' | ' ') {
            cleaned.push(ch);
            invalid_run = false;
        } else if !invalid_run {
            cleaned.push('_');
            invalid_run = true;
        }
    }
    let mut sanitized = String::new();
    let mut gap = false;
    for ch in cleaned.trim().chars() {
        if ch == ' ' {
            if !gap {
                sanitized.push('_')
            }
            gap = true;
        } else {
            sanitized.push(ch);
            gap = false;
        }
        if sanitized.len() >= 120 {
            break;
        }
    }
    if sanitized.is_empty() {
        sanitized.push_str("asset.bin")
    }
    format!("library/{folder}/{sha}_{sanitized}")
}

pub fn write_original(root: &Path, relative: &str, source: &Path) -> io::Result<()> {
    let target = safe_path(root, Path::new(relative))?;
    let folder = target.parent().ok_or(io::ErrorKind::InvalidInput)?;
    fs::create_dir_all(folder)?;
    if !fs::canonicalize(folder)?.starts_with(root) {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let staging = folder.join(format!(".original_{}.tmp", Uuid::new_v4()));
    let result = (|| {
        match fs::hard_link(source, &staging) {
            Ok(()) => {}
            Err(_) => {
                fs::copy(source, &staging)?;
            }
        }
        File::open(&staging)?.sync_all()?;
        fs::rename(&staging, &target)?;
        File::open(folder)?.sync_all()
    })();
    let _ = fs::remove_file(&staging);
    result
}

pub fn append_chunk(path: &Path, offset: u64, body: &[u8]) -> io::Result<u64> {
    if !fs::symlink_metadata(path)?.file_type().is_file() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let mut file = OpenOptions::new().append(true).open(path)?;
    if file.metadata()?.len() != offset {
        return Err(io::ErrorKind::WouldBlock.into());
    }
    if let Err(err) = file.write_all(body).and_then(|()| file.sync_data()) {
        let _ = file.set_len(offset);
        return Err(err);
    }
    Ok(offset + body.len() as u64)
}
