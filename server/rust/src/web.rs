use std::{path::PathBuf, sync::Arc};

use axum::{
    extract::{Request, State},
    http::{HeaderName, Method, StatusCode, header},
    response::{IntoResponse, Response},
};
use tower::ServiceExt;
use tower_http::{
    cors::{AllowOrigin, CorsLayer},
    services::{ServeDir, ServeFile},
};

use crate::{App, error};

pub fn cors() -> CorsLayer {
    CorsLayer::new()
        .allow_origin(AllowOrigin::mirror_request())
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PATCH,
            Method::DELETE,
            Method::OPTIONS,
        ])
        .allow_headers([
            header::AUTHORIZATION,
            header::CONTENT_TYPE,
            header::RANGE,
            HeaderName::from_static("x-pair-secret"),
            HeaderName::from_static("x-file-name"),
            HeaderName::from_static("x-file-sha256"),
            HeaderName::from_static("x-taken-at"),
            HeaderName::from_static("x-place-name"),
            HeaderName::from_static("x-upload-offset"),
        ])
}

pub async fn fallback(State(app): State<Arc<App>>, mut request: Request) -> Response {
    let path = request.uri().path();
    if path.starts_with("/v1/") || path.starts_with("/.well-known/") {
        return error(StatusCode::NOT_FOUND, "not_found");
    }
    let Some(directory) = &app.web_dist else {
        return error(StatusCode::NOT_FOUND, "not_found");
    };
    let method = request.method().clone();
    if method != Method::GET && method != Method::HEAD {
        *request.method_mut() = Method::GET;
    }
    let files = ServeDir::new(directory).fallback(ServeFile::new(directory.join("index.html")));
    match files.oneshot(request).await {
        Ok(response) if response.status() != StatusCode::NOT_FOUND => response.into_response(),
        _ => error(StatusCode::NOT_FOUND, "not_found"),
    }
}

pub fn directory() -> Option<PathBuf> {
    let path = std::env::var_os("FOTOTECA_WEB_DIST").map_or_else(
        || {
            let local = PathBuf::from("web/dist");
            if local.is_dir() {
                local
            } else {
                PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../web/dist")
            }
        },
        PathBuf::from,
    );
    path.is_dir().then_some(path)
}
