use std::{
    fs::{self, File},
    io::BufReader,
    path::{Path, PathBuf},
    process::{Output, Stdio},
    sync::LazyLock,
    time::Duration,
};

use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::{DateTime, Local, NaiveDate, NaiveDateTime, SecondsFormat, TimeZone, Utc};
use exif::{Field, In, Reader, Tag, Value as ExifValue};
use image::{DynamicImage, ImageDecoder, ImageReader, imageops::FilterType};
use regex::Regex;
use serde_json::Value;
use tokio::{process::Command, time::timeout};
use uuid::Uuid;

#[derive(Default)]
pub struct Metadata {
    pub taken: String,
    pub width: Option<i64>,
    pub height: Option<i64>,
    pub duration: Option<f64>,
    pub make: Option<String>,
    pub model: Option<String>,
    pub lens: Option<String>,
    pub iso: Option<i64>,
    pub f_number: Option<f64>,
    pub exposure: Option<String>,
    pub lat: Option<f64>,
    pub lon: Option<f64>,
}

#[derive(Default)]
pub struct Derivatives {
    pub width: Option<i64>,
    pub height: Option<i64>,
    pub thumbhash: Option<String>,
    pub thumb: Option<String>,
    pub preview: Option<String>,
    pub stream: Option<String>,
    pub hls: Option<String>,
}

pub fn iso_now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn normalize_date(raw: &str) -> Option<String> {
    if let Ok(date) = DateTime::parse_from_rfc3339(raw) {
        return Some(
            date.with_timezone(&Utc)
                .to_rfc3339_opts(SecondsFormat::Millis, true),
        );
    }
    for format in [
        "%Y:%m:%d %H:%M:%S",
        "%Y-%m-%d %H:%M:%S%.f",
        "%Y-%m-%dT%H:%M:%S%.f",
    ] {
        if let Ok(naive) = NaiveDateTime::parse_from_str(raw.trim(), format) {
            return Local.from_local_datetime(&naive).earliest().map(|date| {
                date.with_timezone(&Utc)
                    .to_rfc3339_opts(SecondsFormat::Millis, true)
            });
        }
    }
    let date = NaiveDate::parse_from_str(raw.trim(), "%Y-%m-%d")
        .ok()?
        .and_hms_opt(0, 0, 0)?;
    Some(date.and_utc().to_rfc3339_opts(SecondsFormat::Millis, true))
}

fn pure_string(field: Option<&Field>) -> Option<String> {
    match &field?.value {
        ExifValue::Ascii(values) => Some(
            String::from_utf8_lossy(values.first()?)
                .trim_end_matches('\0')
                .trim()
                .to_owned(),
        ),
        _ => None,
    }
}
fn ratio(field: Option<&Field>) -> Option<f64> {
    let value = match &field?.value {
        ExifValue::Rational(values) => values.first()?.to_f64(),
        ExifValue::SRational(values) => values.first()?.to_f64(),
        value => value.get_uint(0)? as f64,
    };
    value.is_finite().then_some(value)
}
fn location(field: Option<&Field>, reference: Option<&Field>, negative: &str) -> Option<f64> {
    let ExifValue::Rational(values) = &field?.value else {
        return None;
    };
    if values.len() != 3 {
        return None;
    }
    let mut degrees = values[0].to_f64() + values[1].to_f64() / 60.0 + values[2].to_f64() / 3600.0;
    if pure_string(reference).is_some_and(|raw| raw.eq_ignore_ascii_case(negative)) {
        degrees = -degrees;
    }
    degrees.is_finite().then_some(degrees)
}

fn image_metadata(file: &Path, fallback: String) -> Metadata {
    let mut metadata = Metadata {
        taken: fallback,
        ..Metadata::default()
    };
    let Ok(input) = File::open(file) else {
        return metadata;
    };
    let Ok(tags) = Reader::new().read_from_container(&mut BufReader::new(input)) else {
        return metadata;
    };
    let field = |tag| tags.get_field(tag, In::PRIMARY);
    if let Some(date) = [Tag::DateTimeOriginal, Tag::DateTimeDigitized, Tag::DateTime]
        .iter()
        .find_map(|&tag| pure_string(field(tag)).and_then(|v| normalize_date(&v)))
    {
        metadata.taken = date;
    }
    metadata.width = field(Tag::PixelXDimension)
        .and_then(|f| f.value.get_uint(0))
        .map(i64::from);
    metadata.height = field(Tag::PixelYDimension)
        .and_then(|f| f.value.get_uint(0))
        .map(i64::from);
    metadata.make = pure_string(field(Tag::Make));
    metadata.model = pure_string(field(Tag::Model));
    metadata.lens = pure_string(field(Tag::LensModel));
    metadata.iso = field(Tag::PhotographicSensitivity)
        .and_then(|f| f.value.get_uint(0))
        .map(i64::from);
    metadata.f_number = ratio(field(Tag::FNumber)).map(|num| (num * 100.0).round() / 100.0);
    metadata.exposure = ratio(field(Tag::ExposureTime))
        .filter(|val| *val > 0.0)
        .map(|val| {
            if val >= 1.0 {
                format!("{val:.1}s")
            } else {
                format!("1/{:.0}s", (1.0 / val).round())
            }
        });
    metadata.lat = location(field(Tag::GPSLatitude), field(Tag::GPSLatitudeRef), "S");
    metadata.lon = location(field(Tag::GPSLongitude), field(Tag::GPSLongitudeRef), "W");
    metadata
}

static QUICKTIME_LOCATION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"([+-][0-9]+(?:\.[0-9]+)?)([+-][0-9]+(?:\.[0-9]+)?)").expect("valid constant regex")
});

async fn command_output(tool: &str, args: &[&str], seconds: u64) -> Option<Output> {
    let mut command = Command::new(tool);
    command
        .args(args)
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stderr(Stdio::null());
    let result = timeout(Duration::from_secs(seconds), command.output())
        .await
        .ok()?
        .ok()?;
    result.status.success().then_some(result)
}

async fn ffmpeg(args: &[&str], seconds: u64) -> bool {
    let mut command = Command::new("ffmpeg");
    command
        .args(["-y", "-nostdin", "-hide_banner", "-loglevel", "error"])
        .args(args)
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    timeout(Duration::from_secs(seconds), command.status())
        .await
        .ok()
        .and_then(Result::ok)
        .is_some_and(|status| status.success())
}

async fn video_metadata(file: &Path, fallback: String) -> Metadata {
    let mut metadata = Metadata {
        taken: fallback,
        ..Metadata::default()
    };
    let Some(path) = file.to_str() else {
        return metadata;
    };
    let Some(output) = command_output(
        "ffprobe",
        &[
            "-v",
            "quiet",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
            path,
        ],
        10,
    )
    .await
    else {
        return metadata;
    };
    let Ok(body) = serde_json::from_slice::<Value>(&output.stdout) else {
        return metadata;
    };
    let video = body["streams"]
        .as_array()
        .and_then(|streams| streams.iter().find(|s| s["codec_type"] == "video"));
    let tags = &body["format"]["tags"];
    if let Some(date) = tags["creation_time"].as_str().and_then(normalize_date) {
        metadata.taken = date;
    }
    metadata.width = video.and_then(|v| v["width"].as_i64());
    metadata.height = video.and_then(|v| v["height"].as_i64());
    metadata.duration = body["format"]["duration"]
        .as_str()
        .or_else(|| video.and_then(|v| v["duration"].as_str()))
        .and_then(|d| d.parse::<f64>().ok())
        .filter(|d| d.is_finite())
        .map(|d| (d * 100.0).round() / 100.0);
    metadata.make = tags["com.apple.quicktime.make"].as_str().map(str::to_owned);
    metadata.model = tags["com.apple.quicktime.model"]
        .as_str()
        .map(str::to_owned);
    if let Some(point) = tags["com.apple.quicktime.location.ISO6709"]
        .as_str()
        .or_else(|| tags["location"].as_str())
        .and_then(|place| QUICKTIME_LOCATION.captures(place))
    {
        metadata.lat = point[1].parse::<f64>().ok().filter(|d| d.is_finite());
        metadata.lon = point[2].parse::<f64>().ok().filter(|d| d.is_finite());
    }
    metadata
}

pub async fn metadata(file: PathBuf, fallback: Option<&str>, video: bool) -> Metadata {
    let fallback = fallback.and_then(normalize_date).unwrap_or_else(iso_now);
    if video {
        return video_metadata(&file, fallback).await;
    }
    let default = fallback.clone();
    tokio::task::spawn_blocking(move || image_metadata(&file, fallback))
        .await
        .unwrap_or(Metadata {
            taken: default,
            ..Metadata::default()
        })
}

fn thumbnail(image: &DynamicImage, size: u32) -> image::RgbaImage {
    if image.width() <= size && image.height() <= size {
        return image.to_rgba8();
    }
    image.resize(size, size, FilterType::Lanczos3).into_rgba8()
}

fn render_image(root: &Path, id: &str, source: &Path) -> Option<Derivatives> {
    let mut decoder = ImageReader::open(source)
        .ok()?
        .with_guessed_format()
        .ok()?
        .into_decoder()
        .ok()?;
    let orientation = decoder.orientation().ok();
    let mut image = DynamicImage::from_decoder(decoder).ok()?;
    let (width, height) = (image.width(), image.height());
    if let Some(orientation) = orientation {
        image.apply_orientation(orientation)
    }
    save_image(root, id, &image, width, height)
}

fn save_image(
    root: &Path,
    id: &str,
    image: &DynamicImage,
    width: u32,
    height: u32,
) -> Option<Derivatives> {
    let thumb = format!("cache/thumbs/{id}.webp");
    let preview = format!("cache/previews/{id}.webp");
    for (relative, max, quality) in [(&thumb, 320, 78.0), (&preview, 1600, 84.0)] {
        let pixels = thumbnail(image, max);
        let out = webp::Encoder::from_rgba(pixels.as_raw(), pixels.width(), pixels.height())
            .encode_simple(false, quality)
            .ok()?;
        let file = crate::storage::safe_path(root, Path::new(relative)).ok()?;
        let parent = file.parent()?;
        fs::create_dir_all(parent).ok()?;
        if !fs::canonicalize(parent).ok()?.starts_with(root) {
            return None;
        }
        fs::write(file, &*out).ok()?;
    }
    let micro = thumbnail(image, 64);
    let hash = thumbhash::rgba_to_thumb_hash(
        micro.width() as usize,
        micro.height() as usize,
        micro.as_raw(),
    );
    Some(Derivatives {
        width: Some(i64::from(width)),
        height: Some(i64::from(height)),
        thumbhash: Some(STANDARD.encode(hash)),
        thumb: Some(thumb),
        preview: Some(preview),
        ..Derivatives::default()
    })
}

static SVG_OPTIONS: LazyLock<resvg::usvg::Options<'static>> = LazyLock::new(|| {
    let mut options = resvg::usvg::Options::default();
    options.image_href_resolver.resolve_string = Box::new(|_, _| None);
    options.fontdb_mut().load_system_fonts();
    options
});

fn render_svg(root: &Path, id: &str, source: &Path) -> Option<Derivatives> {
    let svg = fs::read_to_string(source).ok()?;
    let graphic = resvg::usvg::Tree::from_str(&svg, &SVG_OPTIONS).ok()?;
    let size = graphic.size();
    let scale = (1600.0_f32 / size.width().max(size.height())).min(1.0);
    let width = (size.width() * scale).round().max(1.0) as u32;
    let height = (size.height() * scale).round().max(1.0) as u32;
    let mut pixels = resvg::tiny_skia::Pixmap::new(width, height)?;
    resvg::render(
        &graphic,
        resvg::tiny_skia::Transform::from_scale(scale, scale),
        &mut pixels.as_mut(),
    );
    let pixels = pixels
        .pixels()
        .iter()
        .flat_map(|pixel| {
            let pixel = pixel.demultiply();
            [pixel.red(), pixel.green(), pixel.blue(), pixel.alpha()]
        })
        .collect::<Vec<_>>();
    let image = DynamicImage::ImageRgba8(image::RgbaImage::from_raw(width, height, pixels)?);
    let original = size.to_int_size();
    save_image(root, id, &image, original.width(), original.height())
}

async fn image_derivatives(root: &Path, id: &str, source: &Path) -> Derivatives {
    let (root, id, source) = (root.to_owned(), id.to_owned(), source.to_owned());
    tokio::task::spawn_blocking(move || render_image(&root, &id, &source))
        .await
        .ok()
        .flatten()
        .unwrap_or_default()
}

pub async fn process(root: &Path, id: &str, file: &Path, video: bool) -> Derivatives {
    if video {
        return video_derivatives(root, id, file).await;
    }
    let decoded = image_derivatives(root, id, file).await;
    if decoded.thumb.is_some() {
        return decoded;
    }
    let extension = file
        .extension()
        .and_then(|v| v.to_str())
        .map(str::to_ascii_lowercase);
    let Some(ext) = extension.as_deref() else {
        return decoded;
    };
    let raw = matches!(
        ext,
        "dng" | "cr2" | "cr3" | "nef" | "arw" | "raf" | "orf" | "rw2"
    );
    if ext == "svg" {
        let (root, id, source) = (root.to_owned(), id.to_owned(), file.to_owned());
        return tokio::task::spawn_blocking(move || render_svg(&root, &id, &source))
            .await
            .ok()
            .flatten()
            .unwrap_or_default();
    }
    if !raw && !matches!(ext, "heic" | "heif" | "avif") {
        return decoded;
    }
    let staged = crate::storage::uploads(root).join(format!("preview_{}.jpg", Uuid::new_v4()));
    let (Some(input), Some(output)) = (file.to_str(), staged.to_str()) else {
        return decoded;
    };
    match ext {
        "heic" | "heif" => {
            let _ = command_output("heif-convert", &[input, output], 60).await;
        }
        "avif" => {
            let _ = ffmpeg(&["-i", input, "-frames:v", "1", output], 30).await;
        }
        _ => {
            for tag in ["-JpgFromRaw", "-PreviewImage"] {
                if let Some(result) = command_output("exiftool", &["-b", tag, input], 30).await
                    && !result.stdout.is_empty()
                    && result.stdout.len() <= 48 * 1024 * 1024
                    && tokio::fs::write(&staged, result.stdout).await.is_ok()
                {
                    break;
                }
            }
        }
    }
    let output = image_derivatives(root, id, &staged).await;
    let _ = tokio::fs::remove_file(staged).await;
    output
}

async fn video_derivatives(root: &Path, id: &str, file: &Path) -> Derivatives {
    let rel = format!("cache/streams/{id}");
    let path = root.join(&rel);
    if tokio::fs::create_dir_all(&path).await.is_err()
        || !tokio::fs::canonicalize(&path)
            .await
            .is_ok_and(|resolved| resolved.starts_with(root))
    {
        return Derivatives::default();
    }
    let poster = path.join("poster.jpg");
    let stream = path.join("stream.mp4");
    let (Some(input), Some(poster_path), Some(stream_path)) =
        (file.to_str(), poster.to_str(), stream.to_str())
    else {
        return Derivatives::default();
    };
    let mut derivatives = Derivatives::default();
    if ffmpeg(
        &["-i", input, "-frames:v", "1", "-q:v", "2", poster_path],
        20,
    )
    .await
    {
        derivatives = image_derivatives(root, id, &poster).await;
    }
    let _ = tokio::fs::remove_file(poster).await;
    let created=ffmpeg(&["-i",input,"-map","0:v:0","-map","0:a:0?","-vf",
        "scale=w='min(1280,iw)':h='min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
        "-pix_fmt","yuv420p","-force_key_frames","expr:gte(t,n_forced*4)","-maxrate","2500k","-bufsize","5000k",
        "-c:v","libx264","-preset","veryfast","-crf","24","-movflags","+faststart","-c:a","aac","-b:a","128k",stream_path],120).await;
    if !created {
        return derivatives;
    }
    derivatives.stream = Some(format!("{rel}/stream.mp4"));
    let high = path.join("high.m3u8");
    let low = path.join("low.m3u8");
    let (Some(high), Some(low)) = (high.to_str(), low.to_str()) else {
        return derivatives;
    };
    let options = [
        "-hls_time",
        "4",
        "-hls_playlist_type",
        "vod",
        "-hls_flags",
        "independent_segments",
        "-f",
        "hls",
    ];
    let mut high_args = vec!["-i", stream_path, "-c", "copy"];
    high_args.extend(options);
    high_args.push(high);
    let mut low_args = vec![
        "-i",
        stream_path,
        "-vf",
        "scale=w='min(640,iw)':h='min(360,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "28",
        "-maxrate",
        "700k",
        "-bufsize",
        "1400k",
        "-force_key_frames",
        "expr:gte(t,n_forced*4)",
        "-c:a",
        "aac",
        "-b:a",
        "64k",
    ];
    low_args.extend(options);
    low_args.push(low);
    if ffmpeg(&high_args,60).await && ffmpeg(&low_args,120).await &&
        tokio::fs::write(path.join("index.m3u8"),"#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2900000\nhigh.m3u8\n").await.is_ok()
    {
        derivatives.hls=Some(format!("{rel}/index.m3u8"));
    }
    derivatives
}

pub fn infer_mime(filename: &str, provided: Option<&str>) -> String {
    if let Some(mime) = provided.filter(|v| !v.is_empty() && *v != "application/octet-stream") {
        return mime.to_owned();
    }
    let extension = filename
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase());
    match extension.as_deref() {
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("png") => "image/png",
        Some("webp") => "image/webp",
        Some("heic") => "image/heic",
        Some("heif") => "image/heif",
        Some("avif") => "image/avif",
        Some("dng") => "image/x-adobe-dng",
        Some("cr2") => "image/x-canon-cr2",
        Some("cr3") => "image/x-canon-cr3",
        Some("nef") => "image/x-nikon-nef",
        Some("arw") => "image/x-sony-arw",
        Some("mp4") => "video/mp4",
        Some("mov") => "video/quicktime",
        Some("m4v") => "video/x-m4v",
        Some("webm") => "video/webm",
        _ => "application/octet-stream",
    }
    .to_owned()
}

pub fn is_video(filename: &str, mime: &str) -> bool {
    mime.to_ascii_lowercase().starts_with("video/")
        || filename.rsplit_once('.').is_some_and(|(_, ext)| {
            matches!(
                ext.to_ascii_lowercase().as_str(),
                "mp4" | "mov" | "m4v" | "webm" | "mkv" | "3gp"
            )
        })
}
