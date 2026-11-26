use std::{
    env,
    path::Path,
    process::{Output, Stdio},
    time::{Duration, Instant},
};

use reqwest::{Client, StatusCode, header};
use serde_json::{Value, json};
use tokio::{process::Command, sync::Mutex, time::timeout};
use tokio_util::io::ReaderStream;
use url::form_urlencoded;

use super::{Candidate, Config};

const OAUTH_UNCONFIGURED: &str = "Credenciais OAuth do Google Photos (CLIENT_ID, CLIENT_SECRET, REFRESH_TOKEN) ainda não configuradas no ambiente do homelab.";

pub struct UploadError {
    pub message: String,
    pub retry: bool,
}

impl UploadError {
    fn new(message: impl Into<String>, retry: bool) -> Self {
        Self {
            message: message.into(),
            retry,
        }
    }

    pub fn integrity() -> Self {
        Self::new("Arquivo original ausente ou com SHA-256 divergente.", false)
    }

    fn oauth(err: reqwest::Error) -> Self {
        let reason = if err.is_timeout() {
            "tempo limite excedido"
        } else {
            "falha de comunicação"
        };
        Self::new(format!("Erro Google Photos OAuth: {reason}"), true)
    }
}

pub type UploadResult = Result<(String, String), UploadError>;

pub struct Providers {
    http: Client,
    token: Mutex<Option<Token>>,
    token_url: String,
    photos_url: String,
    client_id: String,
    client_secret: String,
    refresh_token: String,
}

struct Token {
    client_id: String,
    access: String,
    expires: Instant,
}

impl Providers {
    pub fn new() -> Result<Self, reqwest::Error> {
        Ok(Self {
            http: Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .build()?,
            token: Mutex::new(None),
            token_url: "https://oauth2.googleapis.com/token".to_owned(),
            photos_url: "https://photoslibrary.googleapis.com/v1".to_owned(),
            client_id: env::var("FOTOTECA_GPHOTOS_OAUTH_CLIENT_ID").unwrap_or_default(),
            client_secret: env::var("FOTOTECA_GPHOTOS_OAUTH_CLIENT_SECRET").unwrap_or_default(),
            refresh_token: env::var("FOTOTECA_GPHOTOS_OAUTH_REFRESH_TOKEN").unwrap_or_default(),
        })
    }

    fn client_id<'a>(&'a self, cfg: &'a Config) -> &'a str {
        if cfg.client_id.is_empty() {
            &self.client_id
        } else {
            &cfg.client_id
        }
    }

    pub async fn readiness(&self, cfg: &Config) -> Value {
        let failure = match cfg.mode() {
            "gphotos_oauth"
                if self.client_id(cfg).is_empty()
                    || self.client_secret.is_empty()
                    || self.refresh_token.is_empty() =>
            {
                Some(OAUTH_UNCONFIGURED.to_owned())
            }
            "rclone" => rclone_failure(&cfg.remote).await,
            _ => None,
        };
        match failure {
            Some(reason) => json!({"ready":false,"configured":false,"reason":reason}),
            None => json!({"ready":true,"configured":true}),
        }
    }

    pub async fn upload(&self, cfg: &Config, asset: &Candidate, path: &Path) -> UploadResult {
        match cfg.mode() {
            "gphotos_oauth" if !cfg.simulate() => self.upload_oauth(cfg, asset, path).await,
            "gphotos_oauth" => Ok((
                format!("dryrun:gphotos:{}", prefix(&asset.sha, 12)),
                format!(
                    "[dry-run] Google Photos Library API upload simulado para {}",
                    asset.filename
                ),
            )),
            "rclone" => upload_rclone(cfg, asset, path).await,
            _ => Ok((
                format!("dryrun:{}", prefix(&asset.sha, 16)),
                format!(
                    "[dry-run] Validado envio de {} ({} bytes)",
                    asset.filename, asset.size
                ),
            )),
        }
    }

    async fn access_token(&self, client_id: &str) -> Result<String, UploadError> {
        let mut cache = self.token.lock().await;
        if let Some(token) = cache.as_ref().filter(|token| {
            token.client_id == client_id && Instant::now() + Duration::from_secs(60) < token.expires
        }) {
            return Ok(token.access.clone());
        }
        let body = form_urlencoded::Serializer::new(String::new())
            .append_pair("client_id", client_id)
            .append_pair("client_secret", &self.client_secret)
            .append_pair("refresh_token", &self.refresh_token)
            .append_pair("grant_type", "refresh_token")
            .finish();
        let response = self
            .http
            .post(&self.token_url)
            .timeout(Duration::from_secs(20))
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(body)
            .send()
            .await
            .map_err(UploadError::oauth)?;
        if !response.status().is_success() {
            return Err(UploadError::new(
                format!(
                    "OAuth token refresh failed ({})",
                    response.status().as_u16()
                ),
                true,
            ));
        }
        let data: Value = response.json().await.map_err(UploadError::oauth)?;
        let access = data["access_token"]
            .as_str()
            .filter(|value| !value.is_empty())
            .ok_or_else(|| UploadError::new("OAuth response missing access_token", true))?
            .to_owned();
        let seconds = data["expires_in"].as_u64().unwrap_or(3600).min(86_400);
        *cache = Some(Token {
            client_id: client_id.to_owned(),
            access: access.clone(),
            expires: Instant::now() + Duration::from_secs(seconds),
        });
        Ok(access)
    }

    async fn upload_oauth(&self, cfg: &Config, asset: &Candidate, path: &Path) -> UploadResult {
        let max_size = if asset.media == "video" {
            20_000_000_000
        } else {
            200_000_000
        };
        if !(0..=max_size).contains(&asset.size) {
            return Err(UploadError::new(
                "Arquivo acima do tamanho aceito pelo Google Photos.",
                false,
            ));
        }
        let access = self.access_token(self.client_id(cfg)).await?;
        let file = tokio::fs::File::open(path)
            .await
            .map_err(|_| UploadError::integrity())?;
        if file
            .metadata()
            .await
            .map_err(|_| UploadError::integrity())?
            .len()
            != asset.size as u64
        {
            return Err(UploadError::integrity());
        }
        let upload = self
            .http
            .post(format!("{}/uploads", self.photos_url))
            .timeout(Duration::from_secs(900))
            .bearer_auth(&access)
            .header(header::CONTENT_TYPE, "application/octet-stream")
            .header(header::CONTENT_LENGTH, asset.size)
            .header("x-goog-upload-content-type", &asset.mime)
            .header("x-goog-upload-protocol", "raw")
            .body(reqwest::Body::wrap_stream(ReaderStream::new(file)))
            .send()
            .await
            .map_err(UploadError::oauth)?;
        let status = upload.status();
        if !status.is_success() {
            self.invalidate(status).await;
            return Err(http_error(
                "Falha no upload de bytes para Google Photos",
                status,
            ));
        }
        let upload_token = upload.text().await.map_err(UploadError::oauth)?;
        if upload_token.trim().is_empty() {
            return Err(UploadError::new(
                "Google Photos não retornou um token de upload.",
                true,
            ));
        }
        let response = self
            .http
            .post(format!("{}/mediaItems:batchCreate", self.photos_url))
            .timeout(Duration::from_secs(60))
            .bearer_auth(&access)
            .json(&json!({"newMediaItems":[{
                "description":format!("Fototeca SHA-256:{}",prefix(&asset.sha,16)),
                "simpleMediaItem":{"fileName":asset.filename,"uploadToken":upload_token.trim()},
            }]}))
            .send()
            .await
            .map_err(UploadError::oauth)?;
        let status = response.status();
        if !status.is_success() {
            self.invalidate(status).await;
            return Err(http_error("Falha em mediaItems:batchCreate", status));
        }
        let data: Value = response.json().await.map_err(UploadError::oauth)?;
        let id = data["newMediaItemResults"][0]["mediaItem"]["id"]
            .as_str()
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                UploadError::new("Google Photos rejeitou o item: resposta inesperada", true)
            })?;
        Ok((
            id.to_owned(),
            format!("Backup confirmado no Google Photos ({id})"),
        ))
    }

    async fn invalidate(&self, status: StatusCode) {
        if status == StatusCode::UNAUTHORIZED {
            *self.token.lock().await = None;
        }
    }
}

fn http_error(label: &str, status: StatusCode) -> UploadError {
    UploadError::new(
        format!("{label} (HTTP {})", status.as_u16()),
        status.is_server_error() || status == StatusCode::TOO_MANY_REQUESTS,
    )
}

fn prefix(value: &str, length: usize) -> &str {
    value.get(..length).unwrap_or(value)
}

async fn rclone(args: &[&str], seconds: u64, stdout: bool) -> Result<Output, ()> {
    let mut command = Command::new("rclone");
    command
        .args(args)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    if !stdout {
        command.stdout(Stdio::null());
    }
    let output = timeout(Duration::from_secs(seconds), command.output())
        .await
        .map_err(|_| ())?
        .map_err(|_| ())?;
    if !output.status.success() {
        return Err(());
    }
    Ok(output)
}

async fn rclone_failure(remote: &str) -> Option<String> {
    if remote.trim().is_empty() {
        return Some("rclone remote não configurado.".to_owned());
    }
    if rclone(&["version"], 5, false).await.is_err() {
        return Some(
            "Binário 'rclone' não encontrado no homelab. Instale rclone ou use modo dry-run/OAuth."
                .to_owned(),
        );
    }
    let root = format!("{}:", remote.split(':').next().unwrap_or_default());
    match rclone(&["listremotes"], 5, true).await {
        Ok(output)
            if String::from_utf8_lossy(&output.stdout)
                .lines()
                .any(|name| name.trim() == root) =>
        {
            None
        }
        Ok(_) => Some(format!(
            "Remote '{root}' ainda não configurado em rclone config."
        )),
        Err(()) => Some("Falha ao listar remotes rclone.".to_owned()),
    }
}

async fn upload_rclone(cfg: &Config, asset: &Candidate, source: &Path) -> UploadResult {
    let basename = source
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(UploadError::integrity)?;
    let prefix = cfg.remote.trim_end_matches('/');
    if prefix.starts_with('-') {
        return Err(UploadError::new("rclone remote inválido.", false));
    }
    let dest = if cfg.dest.is_empty() {
        "Fototeca"
    } else {
        cfg.dest.as_str()
    };
    let month = asset
        .taken
        .get(..7)
        .unwrap_or(&asset.taken)
        .replace('-', "/");
    let separator = if prefix.ends_with(':') { "" } else { "/" };
    let target = format!(
        "{prefix}{separator}{}/{month}/{basename}",
        dest.trim_end_matches('/')
    );
    if cfg.simulate() {
        return Ok((
            format!("dryrun:rclone:{}", self::prefix(&asset.sha, 12)),
            format!("[dry-run] rclone copyto {basename} -> {target}"),
        ));
    }
    let source = source.to_str().ok_or_else(UploadError::integrity)?;
    rclone(
        &[
            "copyto",
            "--no-traverse",
            "--gphotos-batch-mode",
            "sync",
            "--",
            source,
            &target,
        ],
        180,
        false,
    )
    .await
    .map_err(|_| {
        UploadError::new(
            "Erro rclone: falha na transferência ou tempo limite excedido.",
            true,
        )
    })?;
    Ok((
        format!("rclone:{target}"),
        format!("Enviado via rclone para {target}"),
    ))
}

#[cfg(test)]
mod tests {
    use std::{
        io::Write,
        sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        },
    };

    use axum::{Json, Router, body::Bytes, http::HeaderMap, response::IntoResponse, routing::post};
    use tempfile::NamedTempFile;
    use tokio::net::TcpListener;

    use super::*;

    #[tokio::test]
    async fn oauth_streams_original_bytes_and_only_accepts_confirmed_media_ids() {
        let accepted = Arc::new(AtomicUsize::new(0));
        let counter = accepted.clone();
        let service = Router::new().route("/token", post(|body: String| async move {
            assert!(body.contains("refresh_token=test-refresh"));
            Json(json!({"access_token":"fixture-access","expires_in":3600}))
        })).route("/v1/uploads", post(|headers: HeaderMap, bytes: Bytes| async move {
            assert_eq!(headers["authorization"], "Bearer fixture-access");
            assert_eq!(headers["x-goog-upload-protocol"], "raw");
            assert_eq!(headers["x-goog-upload-content-type"], "image/jpeg");
            assert_eq!(&bytes[..], b"fixture original bytes");
            "fixture-upload"
        })).route("/v1/mediaItems:batchCreate", post(move |Json(body): Json<Value>| async move {
            assert_eq!(body["newMediaItems"][0]["simpleMediaItem"]["uploadToken"], "fixture-upload");
            if counter.fetch_add(1, Ordering::SeqCst) == 0 {
                Json(json!({"newMediaItemResults":[{"status":{"message":"private token value"}}]})).into_response()
            } else {
                Json(json!({"newMediaItemResults":[{"mediaItem":{"id":"confirmed"}}]})).into_response()
            }
        }));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let serve = tokio::spawn(async move { axum::serve(listener, service).await.unwrap() });
        let provider = Providers {
            http: Client::builder().no_proxy().build().unwrap(),
            token: Mutex::new(None),
            token_url: format!("{url}/token"),
            photos_url: format!("{url}/v1"),
            client_id: "test-client".into(),
            client_secret: "test-secret".into(),
            refresh_token: "test-refresh".into(),
        };
        let cfg = Config {
            enabled: 1,
            adapter: "gphotos_oauth".into(),
            dry_run: 0,
            remote: String::new(),
            dest: String::new(),
            client_id: String::new(),
            rate: 20,
            max_retries: 5,
            batch: 10,
            updated: String::new(),
        };
        let mut file = NamedTempFile::new().unwrap();
        file.write_all(b"fixture original bytes").unwrap();
        let candidate = Candidate {
            id: "test".into(),
            sha: "abc".into(),
            filename: "picture.jpg".into(),
            mime: "image/jpeg".into(),
            media: "image".into(),
            size: 22,
            taken: String::new(),
            relative: String::new(),
            attempts: 0,
        };
        let denied = provider
            .upload(&cfg, &candidate, file.path())
            .await
            .err()
            .unwrap();
        assert!(denied.retry);
        assert!(!denied.message.contains("private token"));
        let (remote, _) = provider
            .upload(&cfg, &candidate, file.path())
            .await
            .ok()
            .unwrap();
        assert_eq!(remote, "confirmed");
        assert_eq!(accepted.load(Ordering::SeqCst), 2);
        serve.abort();
    }
}
