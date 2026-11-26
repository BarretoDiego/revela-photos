use std::path::{Path, PathBuf};

use axum::{
    body::Body,
    http::{HeaderValue, StatusCode, header},
    response::Response,
};
use tokio::{
    fs,
    io::{AsyncReadExt, AsyncSeekExt, SeekFrom},
};
use tokio_util::io::ReaderStream;

use crate::error;

pub async fn file_path(root: &Path, relative: &Path) -> Result<PathBuf, StatusCode> {
    if relative.is_absolute() {
        return Err(StatusCode::NOT_FOUND);
    }
    let resolved = fs::canonicalize(root.join(relative))
        .await
        .map_err(|_| StatusCode::NOT_FOUND)?;
    if !resolved.starts_with(root) {
        return Err(StatusCode::NOT_FOUND);
    }
    Ok(resolved)
}

pub async fn stream(
    root: &Path,
    rel: &Path,
    mime: &str,
    filename: Option<&str>,
    range: Option<&str>,
) -> Response {
    let Ok(path) = file_path(root, rel).await else {
        return error(StatusCode::NOT_FOUND, "file_not_found");
    };
    let Ok(mut file) = fs::File::open(path).await else {
        return error(StatusCode::NOT_FOUND, "file_not_found");
    };
    let Ok(meta) = file.metadata().await else {
        return error(StatusCode::NOT_FOUND, "file_not_found");
    };
    if !meta.is_file() {
        return error(StatusCode::NOT_FOUND, "file_not_found");
    }
    let size = meta.len();
    let mut builder = Response::builder()
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CACHE_CONTROL, "private, no-store")
        .header(
            header::CONTENT_TYPE,
            HeaderValue::from_str(mime)
                .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream")),
        );
    if let Some(filename) = filename {
        builder = builder.header(
            header::CONTENT_DISPOSITION,
            format!("attachment; filename*=UTF-8''{}", url_encode(filename)),
        );
    }
    let (start, length) = if let Some(range) = range {
        let Some((start, end)) = single_range(range, size) else {
            return builder
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{size}"))
                .body(Body::empty())
                .unwrap_or_else(|_| error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error"));
        };
        builder = builder
            .status(StatusCode::PARTIAL_CONTENT)
            .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{size}"));
        (start, end - start + 1)
    } else {
        (0, size)
    };
    if start != 0 && file.seek(SeekFrom::Start(start)).await.is_err() {
        return error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error");
    }
    builder
        .header(header::CONTENT_LENGTH, length)
        .body(Body::from_stream(ReaderStream::new(file.take(length))))
        .unwrap_or_else(|_| error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error"))
}

fn single_range(header: &str, size: u64) -> Option<(u64, u64)> {
    let (start, last) = header.trim().strip_prefix("bytes=")?.split_once('-')?;
    if size == 0
        || !start
            .bytes()
            .chain(last.bytes())
            .all(|b| b.is_ascii_digit())
    {
        return None;
    }
    if start.is_empty() {
        let suffix = last.parse::<u64>().ok()?;
        return (suffix > 0).then_some((size.saturating_sub(suffix), size - 1));
    }
    let start = start.parse::<u64>().ok()?;
    let last = if last.is_empty() {
        size - 1
    } else {
        last.parse::<u64>().ok()?.min(size - 1)
    };
    (start <= last).then_some((start, last))
}

pub fn hls_segment(name: &str) -> bool {
    name.rsplit_once('.').is_some_and(|(stem, ext)| {
        !stem.is_empty()
            && matches!(ext, "m3u8" | "ts" | "m4s")
            && stem
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
    })
}

pub fn url_encode(raw: &str) -> String {
    use std::fmt::Write;
    let mut result = String::with_capacity(raw.len());
    for part in raw.bytes() {
        if part.is_ascii_alphanumeric() || matches!(part, b'-' | b'.' | b'_' | b'~' | b'!') {
            result.push(char::from(part));
        } else {
            let _ = write!(result, "%{part:02X}");
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn single_ranges_accept_suffixes_and_clamp_end() {
        assert_eq!(single_range("bytes=1-99", 5), Some((1, 4)));
        assert_eq!(single_range("bytes=-2", 5), Some((3, 4)));
        assert_eq!(single_range("bytes=2-", 5), Some((2, 4)));
        for invalid in [
            "bytes=5-",
            "bytes=-0",
            "bytes=2-1",
            "bytes=2-3,4-6",
            "bytes=-",
        ] {
            assert_eq!(single_range(invalid, 5), None);
        }
    }
}
