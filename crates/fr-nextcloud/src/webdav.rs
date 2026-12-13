use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex, OnceLock, Weak};

use async_trait::async_trait;
use bytes::Bytes;
use chrono::{DateTime, Utc};
use fr_core::{FrError, Result};
use fr_storage::{CloudPath, Etag, FileEntry, FileKind, StorageBackend};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use quick_xml::Reader;
use quick_xml::events::Event;
use reqwest::{Method, StatusCode};
use tokio::sync::Mutex as AsyncMutex;
use url::Url;
use uuid::Uuid;

use crate::auth::NextcloudCredentials;
use crate::build_http_client;

/// Files larger than 10 MiB automatically use Nextcloud Chunked Upload v2.
pub const DEFAULT_CHUNK_THRESHOLD: usize = 10 * 1024 * 1024;
/// Default chunk size (5 MiB) for Nextcloud Chunked Upload v2.
pub const DEFAULT_CHUNK_SIZE: usize = 5 * 1024 * 1024;

/// Characters kept unencoded inside a single WebDAV URL path segment (RFC 3986 pchar subset).
const PATH_SEGMENT_ENCODE_SET: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'~');

const PROPFIND_BODY: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">
  <d:prop>
    <d:resourcetype/>
    <d:getcontentlength/>
    <d:getcontenttype/>
    <d:getetag/>
    <d:getlastmodified/>
    <oc:fileid/>
    <oc:id/>
  </d:prop>
</d:propfind>"#;

/// Production [`StorageBackend`] communicating directly with Nextcloud WebDAV & Preview APIs.
#[derive(Clone)]
pub struct NextcloudBackend {
    client: reqwest::Client,
    creds: NextcloudCredentials,
    dav_base_path: String,
    chunk_threshold: usize,
    chunk_size: usize,
}

impl std::fmt::Debug for NextcloudBackend {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("NextcloudBackend")
            .field("server_url", &self.creds.server_url)
            .field("login_name", &self.creds.login_name)
            .finish()
    }
}

impl NextcloudBackend {
    pub fn new(creds: NextcloudCredentials) -> Result<Self> {
        let client = build_http_client()?;
        Self::with_client(client, creds)
    }

    pub fn with_client(client: reqwest::Client, creds: NextcloudCredentials) -> Result<Self> {
        let parsed = Url::parse(&creds.server_url)
            .map_err(|err| FrError::InvalidConfig(format!("invalid Nextcloud URL: {err}")))?;
        let base_prefix = parsed.path().trim_end_matches('/');
        let encoded_user = utf8_percent_encode(&creds.login_name, PATH_SEGMENT_ENCODE_SET);
        let dav_base_path = format!("{base_prefix}/remote.php/dav/files/{encoded_user}");

        Ok(Self {
            client,
            creds,
            dav_base_path,
            chunk_threshold: DEFAULT_CHUNK_THRESHOLD,
            chunk_size: DEFAULT_CHUNK_SIZE,
        })
    }

    /// Overrides chunked upload thresholds (useful for testing chunked uploads with small buffers).
    pub fn with_chunk_config(mut self, threshold: usize, chunk_size: usize) -> Self {
        self.chunk_threshold = threshold.max(1);
        self.chunk_size = chunk_size.max(1);
        self
    }

    pub fn credentials(&self) -> &NextcloudCredentials {
        &self.creds
    }

    fn create_path_lock(&self, path: &CloudPath) -> Arc<AsyncMutex<()>> {
        static LOCKS: OnceLock<StdMutex<HashMap<String, Weak<AsyncMutex<()>>>>> = OnceLock::new();
        let map_mutex = LOCKS.get_or_init(|| StdMutex::new(HashMap::new()));
        let key = format!(
            "{}\0{}\0{}",
            self.creds.server_url.trim_end_matches('/'),
            self.creds.login_name,
            path.as_str().to_ascii_lowercase()
        );
        let mut map = map_mutex
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        map.retain(|_, weak| weak.strong_count() > 0);
        if let Some(existing) = map.get(&key).and_then(Weak::upgrade) {
            return existing;
        }
        let fresh = Arc::new(AsyncMutex::new(()));
        map.insert(key, Arc::downgrade(&fresh));
        fresh
    }

    fn dav_url(&self, path: &CloudPath) -> String {
        let mut url = format!(
            "{}/remote.php/dav/files/{}",
            self.creds.server_url,
            utf8_percent_encode(&self.creds.login_name, PATH_SEGMENT_ENCODE_SET)
        );
        for seg in path.segments() {
            url.push('/');
            url.push_str(&utf8_percent_encode(seg, PATH_SEGMENT_ENCODE_SET).to_string());
        }
        url
    }

    fn uploads_base_url(&self, upload_id: &str) -> String {
        format!(
            "{}/remote.php/dav/uploads/{}/{}",
            self.creds.server_url,
            utf8_percent_encode(&self.creds.login_name, PATH_SEGMENT_ENCODE_SET),
            utf8_percent_encode(upload_id, PATH_SEGMENT_ENCODE_SET)
        )
    }

    fn normalize_etag(raw: &str) -> Etag {
        let trimmed = raw.trim();
        let no_weak = trimmed
            .strip_prefix("W/")
            .or_else(|| trimmed.strip_prefix("w/"))
            .unwrap_or(trimmed);
        Etag::new(no_weak.trim_matches('"'))
    }

    fn format_if_match(etag: &Etag) -> String {
        let clean = etag.as_str().trim_matches('"');
        format!("\"{clean}\"")
    }

    fn map_status_error(
        status: StatusCode,
        path: &CloudPath,
        expected_etag: Option<&Etag>,
    ) -> FrError {
        match status {
            StatusCode::UNAUTHORIZED => {
                FrError::AuthRequired("Nextcloud session expired or unauthorized".into())
            }
            StatusCode::FORBIDDEN => {
                FrError::PermissionDenied(format!("Access denied for '{path}'"))
            }
            StatusCode::NOT_FOUND => FrError::NotFound(path.to_string()),
            StatusCode::METHOD_NOT_ALLOWED | StatusCode::CONFLICT => {
                FrError::AlreadyExists(path.to_string())
            }
            StatusCode::PRECONDITION_FAILED => match expected_etag {
                Some(etag) => FrError::Conflict {
                    path: path.to_string(),
                    expected: etag.as_str().to_owned(),
                    actual: "modified-on-server".into(),
                },
                None => FrError::AlreadyExists(path.to_string()),
            },
            other => FrError::Network(format!(
                "Nextcloud WebDAV request for '{path}' failed with HTTP {}",
                other.as_u16()
            )),
        }
    }

    async fn propfind(&self, path: &CloudPath, depth: &str) -> Result<Vec<FileEntry>> {
        let method = Method::from_bytes(b"PROPFIND")
            .map_err(|err| FrError::Other(format!("invalid WebDAV method: {err}")))?;
        let url = self.dav_url(path);

        let resp = self
            .client
            .request(method, &url)
            .basic_auth(&self.creds.login_name, Some(&self.creds.app_password))
            .header("Depth", depth)
            .header("Content-Type", "application/xml; charset=utf-8")
            .body(PROPFIND_BODY)
            .send()
            .await
            .map_err(|err| FrError::Network(format!("PROPFIND failed: {err}")))?;

        if !resp.status().is_success() && resp.status() != StatusCode::MULTI_STATUS {
            return Err(Self::map_status_error(resp.status(), path, None));
        }

        let xml = resp
            .text()
            .await
            .map_err(|err| FrError::Network(format!("failed reading PROPFIND XML: {err}")))?;

        parse_multistatus_xml(&xml, &self.dav_base_path, path, depth == "1")
    }

    async fn write_chunked(
        &self,
        path: &CloudPath,
        data: Bytes,
        expected_etag: Option<&Etag>,
        create_only: bool,
    ) -> Result<Etag> {
        if create_only {
            match self.stat(path).await {
                Ok(_) => return Err(FrError::AlreadyExists(path.to_string())),
                Err(FrError::NotFound(_)) => {}
                Err(err) => return Err(err),
            }
        } else if let Some(expected) = expected_etag {
            // SabreDAV evaluates `If-Match` on `MOVE` against the temporary `.file` source node,
            // not the destination file. Perform a pre-flight ETag check against the destination
            // before starting the chunked upload (note: a narrow TOCTOU window remains during upload).
            let remote = self.stat(path).await?;
            let actual = remote.etag.as_ref().map(Etag::as_str).unwrap_or_default();
            if actual != expected.as_str() {
                return Err(FrError::Conflict {
                    path: path.to_string(),
                    expected: expected.as_str().to_owned(),
                    actual: actual.to_owned(),
                });
            }
        }

        let upload_id = format!("fr-{}", Uuid::new_v4());
        let upload_dir_url = self.uploads_base_url(&upload_id);
        let dest_url = self.dav_url(path);
        let mkcol = Method::from_bytes(b"MKCOL")
            .map_err(|err| FrError::Other(format!("invalid MKCOL method: {err}")))?;

        // Nextcloud Chunked Upload v2 requires the `Destination` header on MKCOL, chunk PUTs,
        // and the final assemble MOVE.
        let mkcol_resp = self
            .client
            .request(mkcol, &upload_dir_url)
            .basic_auth(&self.creds.login_name, Some(&self.creds.app_password))
            .header("Destination", &dest_url)
            .send()
            .await
            .map_err(|err| FrError::Network(format!("chunked upload MKCOL failed: {err}")))?;
        if !mkcol_resp.status().is_success() {
            return Err(Self::map_status_error(
                mkcol_resp.status(),
                path,
                expected_etag,
            ));
        }

        let total_len = data.len();
        let mut offset = 0usize;
        let mut part_index = 1usize;

        while offset < total_len {
            let end = (offset + self.chunk_size).min(total_len);
            let chunk = data.slice(offset..end);
            let part_url = format!("{upload_dir_url}/{part_index:08}");

            let put_res = self
                .client
                .put(&part_url)
                .basic_auth(&self.creds.login_name, Some(&self.creds.app_password))
                .header("Destination", &dest_url)
                .header("OC-Total-Length", total_len.to_string())
                .body(chunk)
                .send()
                .await;

            match put_res {
                Ok(resp) if resp.status().is_success() => {}
                Ok(resp) => {
                    let _ = self.abort_chunked_upload(&upload_dir_url).await;
                    return Err(Self::map_status_error(resp.status(), path, expected_etag));
                }
                Err(err) => {
                    let _ = self.abort_chunked_upload(&upload_dir_url).await;
                    return Err(FrError::Network(format!("chunk upload failed: {err}")));
                }
            }

            offset = end;
            part_index += 1;
        }

        let move_method = Method::from_bytes(b"MOVE")
            .map_err(|err| FrError::Other(format!("invalid MOVE method: {err}")))?;
        let assemble_url = format!("{upload_dir_url}/.file");

        let mut move_req = self
            .client
            .request(move_method, &assemble_url)
            .basic_auth(&self.creds.login_name, Some(&self.creds.app_password))
            .header("Destination", &dest_url)
            .header("OC-Total-Length", total_len.to_string());
        if create_only {
            move_req = move_req.header("Overwrite", "F");
        }
        let move_resp = move_req.send().await.map_err(|err| {
            FrError::Network(format!("chunked upload assemble MOVE failed: {err}"))
        })?;

        if !move_resp.status().is_success() {
            let status = move_resp.status();
            let _ = self.abort_chunked_upload(&upload_dir_url).await;
            return Err(Self::map_status_error(status, path, expected_etag));
        }

        let new_etag = move_resp
            .headers()
            .get("etag")
            .and_then(|v| v.to_str().ok())
            .map(Self::normalize_etag);

        if let Some(etag) = new_etag {
            Ok(etag)
        } else {
            let entry = self.stat(path).await?;
            Ok(entry.etag.unwrap_or_else(|| Etag::new("")))
        }
    }

    async fn abort_chunked_upload(&self, upload_dir_url: &str) -> Result<()> {
        let _ = self
            .client
            .delete(upload_dir_url)
            .basic_auth(&self.creds.login_name, Some(&self.creds.app_password))
            .send()
            .await;
        Ok(())
    }

    async fn read_range_internal(
        &self,
        path: &CloudPath,
        start: u64,
        end: Option<u64>,
        expected_etag: Option<&Etag>,
    ) -> Result<Bytes> {
        if let Some(inclusive_end) = end
            && inclusive_end < start
        {
            return Ok(Bytes::new());
        }

        let max_needed_opt = match end {
            Some(inclusive_end) => {
                // Use u128 so `start = 0, end = u64::MAX` never overflows u64 before validation.
                let needed_u128 = u128::from(inclusive_end - start) + 1;
                let max_needed = usize::try_from(needed_u128).map_err(|_| {
                    FrError::InvalidInput("requested range exceeds addressable memory".into())
                })?;
                Some((inclusive_end, max_needed))
            }
            None => None,
        };

        let url = self.dav_url(path);
        let range_header = match end {
            Some(inclusive_end) => format!("bytes={start}-{inclusive_end}"),
            None => format!("bytes={start}-"),
        };

        let mut req = self
            .client
            .get(&url)
            .basic_auth(&self.creds.login_name, Some(&self.creds.app_password))
            .header("Range", range_header);
        if let Some(etag) = expected_etag {
            req = req.header("If-Match", Self::format_if_match(etag));
        }

        let mut resp = req
            .send()
            .await
            .map_err(|err| FrError::Network(format!("WebDAV range GET failed: {err}")))?;

        if resp.status() == StatusCode::RANGE_NOT_SATISFIABLE {
            if let Some(expected) = expected_etag {
                let actual = resp
                    .headers()
                    .get("etag")
                    .and_then(|v| v.to_str().ok())
                    .map(Self::normalize_etag);
                if actual.as_ref() != Some(expected) {
                    return Err(FrError::Conflict {
                        path: path.to_string(),
                        expected: expected.as_str().to_owned(),
                        actual: actual
                            .map(|e| e.as_str().to_owned())
                            .unwrap_or_else(|| "missing-etag".into()),
                    });
                }
            }
            return Ok(Bytes::new());
        }
        if !resp.status().is_success() {
            return Err(Self::map_status_error(resp.status(), path, expected_etag));
        }
        if let Some(expected) = expected_etag {
            let actual = resp
                .headers()
                .get("etag")
                .and_then(|v| v.to_str().ok())
                .map(Self::normalize_etag);
            if actual.as_ref() != Some(expected) {
                return Err(FrError::Conflict {
                    path: path.to_string(),
                    expected: expected.as_str().to_owned(),
                    actual: actual
                        .map(|e| e.as_str().to_owned())
                        .unwrap_or_else(|| "missing-etag".into()),
                });
            }
        }

        let status = resp.status();
        if let Some((inclusive_end, max_needed)) = max_needed_opt {
            let mut out = Vec::with_capacity(max_needed.min(64 * 1024));

            if status == StatusCode::OK {
                // Server ignored Range and sent the full body; stream and stop as soon as we collect `max_needed` bytes starting at `start`.
                let mut offset: u64 = 0;
                while let Some(chunk) = resp
                    .chunk()
                    .await
                    .map_err(|err| FrError::Network(format!("failed reading range body: {err}")))?
                {
                    let remaining = max_needed.saturating_sub(out.len());
                    if remaining == 0 {
                        break;
                    }
                    let chunk_len = chunk.len() as u64;
                    let chunk_end = offset.saturating_add(chunk_len);
                    if chunk_end > start && offset <= inclusive_end {
                        let slice_start = start.saturating_sub(offset) as usize;
                        let slice_end = chunk.len().min(slice_start.saturating_add(remaining));
                        if slice_start < slice_end {
                            out.extend_from_slice(&chunk[slice_start..slice_end]);
                        }
                    }
                    offset = chunk_end;
                    if out.len() >= max_needed || offset > inclusive_end {
                        break;
                    }
                }
                return Ok(Bytes::from(out));
            }

            // 206 Partial Content: still cap at `max_needed` bytes in case the server sends extra data.
            while let Some(chunk) = resp
                .chunk()
                .await
                .map_err(|err| FrError::Network(format!("failed reading range body: {err}")))?
            {
                let remaining = max_needed.saturating_sub(out.len());
                if remaining == 0 {
                    break;
                }
                let take = chunk.len().min(remaining);
                out.extend_from_slice(&chunk[..take]);
                if out.len() >= max_needed {
                    break;
                }
            }
            return Ok(Bytes::from(out));
        }

        let bytes = resp
            .bytes()
            .await
            .map_err(|err| FrError::Network(format!("failed reading range body: {err}")))?;

        // If the server returned 200 OK (ignored open-ended Range), slice from `start`.
        if status == StatusCode::OK {
            let len = bytes.len() as u64;
            if start >= len {
                return Ok(Bytes::new());
            }
            return Ok(bytes.slice((start as usize)..));
        }

        Ok(bytes)
    }
}

#[async_trait]
impl StorageBackend for NextcloudBackend {
    async fn list(&self, path: &CloudPath) -> Result<Vec<FileEntry>> {
        let mut entries = self.propfind(path, "1").await?;
        entries.sort_by(|a, b| {
            let rank = |k: FileKind| match k {
                FileKind::Directory => 0_u8,
                FileKind::File => 1_u8,
            };
            rank(a.kind)
                .cmp(&rank(b.kind))
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        Ok(entries)
    }

    async fn stat(&self, path: &CloudPath) -> Result<FileEntry> {
        let mut entries = self.propfind(path, "0").await?;
        entries
            .pop()
            .ok_or_else(|| FrError::NotFound(path.to_string()))
    }

    async fn read(&self, path: &CloudPath) -> Result<(Bytes, Etag)> {
        let url = self.dav_url(path);
        let resp = self
            .client
            .get(&url)
            .basic_auth(&self.creds.login_name, Some(&self.creds.app_password))
            .send()
            .await
            .map_err(|err| FrError::Network(format!("WebDAV GET failed: {err}")))?;

        if !resp.status().is_success() {
            return Err(Self::map_status_error(resp.status(), path, None));
        }

        let etag = resp
            .headers()
            .get("etag")
            .and_then(|v| v.to_str().ok())
            .map(Self::normalize_etag)
            .unwrap_or_else(|| Etag::new(""));

        let bytes = resp
            .bytes()
            .await
            .map_err(|err| FrError::Network(format!("failed reading response body: {err}")))?;

        Ok((bytes, etag))
    }

    async fn read_if_match(&self, path: &CloudPath, expected_etag: &Etag) -> Result<(Bytes, Etag)> {
        let url = self.dav_url(path);
        let resp = self
            .client
            .get(&url)
            .basic_auth(&self.creds.login_name, Some(&self.creds.app_password))
            .header("If-Match", Self::format_if_match(expected_etag))
            .send()
            .await
            .map_err(|err| FrError::Network(format!("WebDAV conditional GET failed: {err}")))?;

        if !resp.status().is_success() {
            return Err(Self::map_status_error(
                resp.status(),
                path,
                Some(expected_etag),
            ));
        }

        let actual_etag = resp
            .headers()
            .get("etag")
            .and_then(|v| v.to_str().ok())
            .map(Self::normalize_etag);

        match actual_etag {
            Some(ref actual) if actual == expected_etag => {
                let bytes = resp.bytes().await.map_err(|err| {
                    FrError::Network(format!("failed reading conditional GET body: {err}"))
                })?;
                Ok((bytes, actual.clone()))
            }
            Some(actual) => Err(FrError::Conflict {
                path: path.to_string(),
                expected: expected_etag.as_str().to_owned(),
                actual: actual.as_str().to_owned(),
            }),
            None => Err(FrError::Conflict {
                path: path.to_string(),
                expected: expected_etag.as_str().to_owned(),
                actual: "missing-etag".into(),
            }),
        }
    }

    async fn read_range(&self, path: &CloudPath, start: u64, end: Option<u64>) -> Result<Bytes> {
        self.read_range_internal(path, start, end, None).await
    }

    async fn read_range_if_match(
        &self,
        path: &CloudPath,
        start: u64,
        end: Option<u64>,
        expected_etag: &Etag,
    ) -> Result<Bytes> {
        self.read_range_internal(path, start, end, Some(expected_etag))
            .await
    }

    async fn write(
        &self,
        path: &CloudPath,
        data: Bytes,
        expected_etag: Option<&Etag>,
    ) -> Result<Etag> {
        if path.is_root() {
            return Err(FrError::InvalidPath("cannot write directly to root".into()));
        }

        // Only use chunked upload v2 for unconditional writes; SabreDAV evaluates `If-Match` on
        // chunk-assemble `MOVE` against `.file` rather than the destination, so any ETag-guarded
        // write MUST use an atomic single WebDAV `PUT` with `If-Match`.
        if expected_etag.is_none() && data.len() > self.chunk_threshold {
            return self.write_chunked(path, data, None, false).await;
        }

        let url = self.dav_url(path);
        let mut req = self
            .client
            .put(&url)
            .basic_auth(&self.creds.login_name, Some(&self.creds.app_password))
            .body(data);

        if let Some(etag) = expected_etag {
            req = req.header("If-Match", Self::format_if_match(etag));
        }

        let resp = req
            .send()
            .await
            .map_err(|err| FrError::Network(format!("WebDAV PUT failed: {err}")))?;

        if !resp.status().is_success() {
            return Err(Self::map_status_error(resp.status(), path, expected_etag));
        }

        if let Some(etag) = resp
            .headers()
            .get("etag")
            .and_then(|v| v.to_str().ok())
            .map(Self::normalize_etag)
        {
            Ok(etag)
        } else {
            let entry = self.stat(path).await?;
            Ok(entry.etag.unwrap_or_else(|| Etag::new("")))
        }
    }

    async fn create_new(&self, path: &CloudPath, data: Bytes) -> Result<Etag> {
        if path.is_root() {
            return Err(FrError::InvalidPath("cannot write directly to root".into()));
        }

        // Serialize concurrent in-process creations for the same (server, account, path)
        // before sending WebDAV create-only preconditions (`If-None-Match: *` / `Overwrite: F`).
        // Note: upstream Nextcloud/SabreDAV evaluates preconditions before running the write/
        // chunk-finalizer handler without locking non-existent paths, so cross-client races on
        // the exact same user-chosen path still have a narrow server-side window.
        let path_lock = self.create_path_lock(path);
        let _guard = path_lock.lock().await;

        if data.len() > self.chunk_threshold {
            return self.write_chunked(path, data, None, true).await;
        }

        let url = self.dav_url(path);
        let resp = self
            .client
            .put(&url)
            .basic_auth(&self.creds.login_name, Some(&self.creds.app_password))
            .header("If-None-Match", "*")
            .body(data)
            .send()
            .await
            .map_err(|err| FrError::Network(format!("WebDAV create-only PUT failed: {err}")))?;

        if !resp.status().is_success() {
            return Err(Self::map_status_error(resp.status(), path, None));
        }

        if let Some(etag) = resp
            .headers()
            .get("etag")
            .and_then(|v| v.to_str().ok())
            .map(Self::normalize_etag)
        {
            Ok(etag)
        } else {
            let entry = self.stat(path).await?;
            Ok(entry.etag.unwrap_or_else(|| Etag::new("")))
        }
    }

    async fn mkdir(&self, path: &CloudPath) -> Result<()> {
        if path.is_root() {
            return Ok(());
        }
        let method = Method::from_bytes(b"MKCOL")
            .map_err(|err| FrError::Other(format!("invalid MKCOL method: {err}")))?;
        let url = self.dav_url(path);

        let resp = self
            .client
            .request(method, &url)
            .basic_auth(&self.creds.login_name, Some(&self.creds.app_password))
            .send()
            .await
            .map_err(|err| FrError::Network(format!("WebDAV MKCOL failed: {err}")))?;

        if !resp.status().is_success() {
            return Err(Self::map_status_error(resp.status(), path, None));
        }
        Ok(())
    }

    async fn rename(&self, from: &CloudPath, to: &CloudPath) -> Result<()> {
        if from.is_root() || to.is_root() {
            return Err(FrError::InvalidPath("cannot rename root directory".into()));
        }
        let method = Method::from_bytes(b"MOVE")
            .map_err(|err| FrError::Other(format!("invalid MOVE method: {err}")))?;
        let from_url = self.dav_url(from);
        let to_url = self.dav_url(to);

        let resp = self
            .client
            .request(method, &from_url)
            .basic_auth(&self.creds.login_name, Some(&self.creds.app_password))
            .header("Destination", to_url)
            .header("Overwrite", "F")
            .send()
            .await
            .map_err(|err| FrError::Network(format!("WebDAV MOVE failed: {err}")))?;

        if !resp.status().is_success() {
            if resp.status() == StatusCode::PRECONDITION_FAILED {
                return Err(FrError::AlreadyExists(to.to_string()));
            }
            return Err(Self::map_status_error(resp.status(), from, None));
        }
        Ok(())
    }

    async fn delete(&self, path: &CloudPath) -> Result<()> {
        if path.is_root() {
            return Err(FrError::InvalidPath("cannot delete root directory".into()));
        }
        let url = self.dav_url(path);
        let resp = self
            .client
            .delete(&url)
            .basic_auth(&self.creds.login_name, Some(&self.creds.app_password))
            .send()
            .await
            .map_err(|err| FrError::Network(format!("WebDAV DELETE failed: {err}")))?;

        if !resp.status().is_success() {
            return Err(Self::map_status_error(resp.status(), path, None));
        }
        Ok(())
    }

    async fn thumbnail(&self, file_id: &str, width: u32, height: u32) -> Result<Option<Bytes>> {
        if file_id.trim().is_empty() {
            return Ok(None);
        }
        let mut url = Url::parse(&format!("{}/index.php/core/preview", self.creds.server_url))
            .map_err(|err| FrError::InvalidConfig(format!("invalid preview URL: {err}")))?;
        url.query_pairs_mut()
            .append_pair("fileId", file_id)
            .append_pair("x", &width.to_string())
            .append_pair("y", &height.to_string())
            .append_pair("a", "true");

        let resp = self
            .client
            .get(url)
            .basic_auth(&self.creds.login_name, Some(&self.creds.app_password))
            .send()
            .await
            .map_err(|err| FrError::Network(format!("thumbnail fetch failed: {err}")))?;

        match resp.status() {
            StatusCode::OK => {
                let bytes = resp
                    .bytes()
                    .await
                    .map_err(|err| FrError::Network(format!("thumbnail body error: {err}")))?;
                Ok(Some(bytes))
            }
            StatusCode::NOT_FOUND
            | StatusCode::UNSUPPORTED_MEDIA_TYPE
            | StatusCode::BAD_REQUEST => Ok(None),
            StatusCode::UNAUTHORIZED => {
                Err(FrError::AuthRequired("Nextcloud session expired".into()))
            }
            StatusCode::FORBIDDEN => Err(FrError::PermissionDenied(
                "You don't have permission to access this file thumbnail.".into(),
            )),
            other => Err(FrError::Network(format!(
                "Nextcloud thumbnail endpoint returned HTTP {}",
                other.as_u16()
            ))),
        }
    }

    async fn resolve_file_by_id(&self, file_id: &str) -> Result<Option<FileEntry>> {
        let Some(clean_id) = parse_positive_numeric_id(file_id) else {
            return Ok(None);
        };
        let method = Method::from_bytes(b"SEARCH")
            .map_err(|err| FrError::Other(format!("invalid WebDAV SEARCH method: {err}")))?;
        let url = format!(
            "{}/remote.php/dav/",
            self.creds.server_url.trim_end_matches('/')
        );
        let encoded_user = utf8_percent_encode(&self.creds.login_name, PATH_SEGMENT_ENCODE_SET);
        let body = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<d:searchrequest xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">
  <d:basicsearch>
    <d:select>
      <d:prop>
        <d:resourcetype/>
        <d:getcontentlength/>
        <d:getcontenttype/>
        <d:getetag/>
        <d:getlastmodified/>
        <oc:fileid/>
        <oc:id/>
      </d:prop>
    </d:select>
    <d:from>
      <d:scope>
        <d:href>/files/{encoded_user}</d:href>
        <d:depth>infinity</d:depth>
      </d:scope>
    </d:from>
    <d:where>
      <d:eq>
        <d:prop><oc:fileid/></d:prop>
        <d:literal>{clean_id}</d:literal>
      </d:eq>
    </d:where>
    <d:limit>
      <d:nresults>1</d:nresults>
    </d:limit>
  </d:basicsearch>
</d:searchrequest>"#
        );

        let resp = self
            .client
            .request(method, &url)
            .basic_auth(&self.creds.login_name, Some(&self.creds.app_password))
            .header("Content-Type", "text/xml; charset=utf-8")
            .body(body)
            .send()
            .await
            .map_err(|err| FrError::Network(format!("WebDAV SEARCH failed: {err}")))?;

        match resp.status() {
            StatusCode::MULTI_STATUS | StatusCode::OK => {
                let xml = resp.text().await.map_err(|err| {
                    FrError::Network(format!("failed reading WebDAV SEARCH XML: {err}"))
                })?;
                let entries =
                    parse_multistatus_xml(&xml, &self.dav_base_path, &CloudPath::root(), false)?;
                Ok(entries.into_iter().find(|e| e.id == clean_id))
            }
            StatusCode::UNAUTHORIZED => Err(FrError::AuthRequired(
                "Nextcloud session expired or unauthorized".into(),
            )),
            StatusCode::FORBIDDEN => Err(FrError::PermissionDenied(
                "You don't have permission to search files on Nextcloud.".into(),
            )),
            StatusCode::NOT_FOUND
            | StatusCode::METHOD_NOT_ALLOWED
            | StatusCode::NOT_IMPLEMENTED
            | StatusCode::BAD_REQUEST => Ok(None),
            other => Err(FrError::Network(format!(
                "Nextcloud WebDAV SEARCH returned HTTP {}",
                other.as_u16()
            ))),
        }
    }
}

fn local_name(raw: &str) -> String {
    raw.rsplit(':').next().unwrap_or(raw).to_ascii_lowercase()
}

fn href_to_cloud_path(href: &str, dav_base_path: &str) -> Option<CloudPath> {
    let path_only = if href.contains("://") {
        Url::parse(href).ok()?.path().to_owned()
    } else {
        href.to_owned()
    };

    let decoded_href = percent_decode_str(&path_only).decode_utf8().ok()?;
    let decoded_base = percent_decode_str(dav_base_path).decode_utf8().ok()?;

    let trimmed_href = decoded_href.trim_end_matches('/');
    let trimmed_base = decoded_base.trim_end_matches('/');

    let rel = trimmed_href.strip_prefix(trimmed_base)?;
    if rel.is_empty() {
        Some(CloudPath::root())
    } else {
        CloudPath::parse(rel).ok()
    }
}

#[derive(Default)]
struct RawPropStat {
    status: String,
    is_collection: bool,
    size: u64,
    mime_type: Option<String>,
    etag: Option<Etag>,
    modified_at: Option<DateTime<Utc>>,
    oc_fileid: Option<String>,
    oc_id: Option<String>,
}

/// Parses a positive base-10 Nextcloud file ID that fits in `u64` (rejecting `"0"`, leading
/// signs, non-digits, and integer overflow), returning its canonical decimal representation.
fn parse_positive_numeric_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let parsed = trimmed.parse::<u64>().ok()?;
    (parsed > 0).then(|| parsed.to_string())
}

/// Extracts a positive numeric file ID from Nextcloud's `<oc:id>` value:
/// - pure positive numeric IDs (`"42"`, `"00000420"`), or
/// - recognized Nextcloud composite IDs (`<digits>oc<alnum+>`, e.g. `"00009981ocabcdef1234"`).
///
/// Unknown opaque suffixes (e.g. `"123garbage"`) and zero/overflow IDs return `None` so the
/// caller preserves the original opaque value instead of manufacturing an incorrect file ID.
fn extract_numeric_id_from_oc_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if let Some(numeric) = parse_positive_numeric_id(trimmed) {
        return Some(numeric);
    }
    let digits_len = trimmed.bytes().take_while(u8::is_ascii_digit).count();
    if digits_len == 0 {
        return None;
    }
    let suffix = &trimmed[digits_len..];
    let instance_rest = suffix.strip_prefix("oc")?;
    if instance_rest.is_empty() || !instance_rest.chars().all(|c| c.is_ascii_alphanumeric()) {
        return None;
    }
    parse_positive_numeric_id(&trimmed[..digits_len])
}

#[derive(Default)]
struct RawResponse {
    href: String,
    propstats: Vec<RawPropStat>,
}

fn parse_multistatus_xml(
    xml: &str,
    dav_base_path: &str,
    requested_path: &CloudPath,
    skip_self: bool,
) -> Result<Vec<FileEntry>> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);

    let mut responses: Vec<RawResponse> = Vec::new();
    let mut current_resp: Option<RawResponse> = None;
    let mut current_ps: Option<RawPropStat> = None;
    let mut current_tag: Option<String> = None;
    let mut tag_buf = String::new();
    let mut in_resourcetype = false;

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let tag = local_name(e.name().as_ref());
                match tag.as_str() {
                    "response" => {
                        current_resp = Some(RawResponse::default());
                    }
                    "propstat" => {
                        current_ps = Some(RawPropStat::default());
                    }
                    "resourcetype" => {
                        in_resourcetype = true;
                    }
                    "collection" if in_resourcetype => {
                        if let Some(ps) = current_ps.as_mut() {
                            ps.is_collection = true;
                        }
                    }
                    _ => {
                        tag_buf.clear();
                        current_tag = Some(tag);
                    }
                }
            }
            Ok(Event::Empty(e)) => {
                let tag = local_name(e.name().as_ref());
                if tag == "collection"
                    && in_resourcetype
                    && let Some(ps) = current_ps.as_mut()
                {
                    ps.is_collection = true;
                }
            }
            Ok(Event::Text(e)) => {
                if current_tag.is_some() {
                    tag_buf.push_str(&e.xml10_content());
                }
            }
            Ok(Event::GeneralRef(e)) => {
                if current_tag.is_some() {
                    match e.resolve_char_ref() {
                        Ok(Some(ch)) => tag_buf.push(ch),
                        _ => match e.xml10_content().as_ref() {
                            "amp" => tag_buf.push('&'),
                            "lt" => tag_buf.push('<'),
                            "gt" => tag_buf.push('>'),
                            "quot" => tag_buf.push('"'),
                            "apos" => tag_buf.push('\''),
                            _ => {}
                        },
                    }
                }
            }
            Ok(Event::End(e)) => {
                let tag = local_name(e.name().as_ref());
                if current_tag.as_deref() == Some(tag.as_str()) {
                    let text = std::mem::take(&mut tag_buf);
                    if tag == "href" {
                        if let Some(resp) = current_resp.as_mut() {
                            resp.href = text;
                        }
                    } else if let Some(ps) = current_ps.as_mut() {
                        match tag.as_str() {
                            "status" => ps.status = text,
                            "getcontentlength" => {
                                if let Ok(v) = text.trim().parse::<u64>() {
                                    ps.size = v;
                                }
                            }
                            "getcontenttype" if !text.trim().is_empty() => {
                                ps.mime_type = Some(text.trim().to_owned());
                            }
                            "getetag" if !text.trim().is_empty() => {
                                ps.etag = Some(NextcloudBackend::normalize_etag(&text));
                            }
                            "getlastmodified" => {
                                if let Ok(dt) = DateTime::parse_from_rfc2822(text.trim()) {
                                    ps.modified_at = Some(dt.with_timezone(&Utc));
                                }
                            }
                            "fileid" if !text.trim().is_empty() => {
                                ps.oc_fileid = Some(text.trim().to_owned());
                            }
                            "id" if !text.trim().is_empty() => {
                                ps.oc_id = Some(text.trim().to_owned());
                            }
                            _ => {}
                        }
                    }
                    current_tag = None;
                }
                match tag.as_str() {
                    "response" => {
                        if let Some(resp) = current_resp.take() {
                            responses.push(resp);
                        }
                    }
                    "propstat" => {
                        if let (Some(resp), Some(ps)) = (current_resp.as_mut(), current_ps.take()) {
                            resp.propstats.push(ps);
                        }
                    }
                    "resourcetype" => {
                        in_resourcetype = false;
                    }
                    _ => {}
                }
            }
            Ok(Event::Eof) => break,
            Err(err) => {
                return Err(FrError::Network(format!(
                    "failed to parse WebDAV multistatus XML: {err}"
                )));
            }
            _ => {}
        }
    }

    let mut entries = Vec::new();
    let mut unmatched_count = 0usize;
    let total_responses = responses.len();
    for resp in responses {
        let Some(cloud_path) = href_to_cloud_path(&resp.href, dav_base_path) else {
            unmatched_count += 1;
            continue;
        };
        if skip_self && cloud_path == *requested_path {
            continue;
        }

        let mut is_dir = false;
        let mut size = 0u64;
        let mut mime_type = None;
        let mut etag = None;
        let mut modified_at = None;
        let mut oc_fileid = None;
        let mut oc_id = None;

        for ps in resp.propstats {
            if !ps.status.contains(" 200") {
                continue;
            }
            is_dir |= ps.is_collection;
            if ps.size > 0 {
                size = ps.size;
            }
            if ps.mime_type.is_some() {
                mime_type = ps.mime_type;
            }
            if ps.etag.is_some() {
                etag = ps.etag;
            }
            if ps.modified_at.is_some() {
                modified_at = ps.modified_at;
            }
            if ps.oc_fileid.is_some() {
                oc_fileid = ps.oc_fileid;
            }
            if ps.oc_id.is_some() {
                oc_id = ps.oc_id;
            }
        }

        let resolved_id = oc_fileid
            .as_deref()
            .and_then(parse_positive_numeric_id)
            .or_else(|| oc_id.as_deref().and_then(extract_numeric_id_from_oc_id))
            .or(oc_fileid)
            .or(oc_id)
            .unwrap_or_else(|| cloud_path.as_str().to_owned());

        let name = cloud_path.file_name().unwrap_or("/").to_owned();
        entries.push(FileEntry {
            id: resolved_id,
            name,
            path: cloud_path,
            kind: if is_dir {
                FileKind::Directory
            } else {
                FileKind::File
            },
            size: if is_dir { 0 } else { size },
            mime_type: if is_dir { None } else { mime_type },
            etag,
            modified_at,
        });
    }

    if total_responses > 0 && unmatched_count == total_responses {
        return Err(FrError::Network(format!(
            "Nextcloud WebDAV response paths did not match expected prefix '{dav_base_path}'"
        )));
    }

    Ok(entries)
}

#[cfg(test)]
mod tests {
    use super::*;
    use wiremock::matchers::{header, method, path, query_param};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    fn test_backend(uri: String) -> NextcloudBackend {
        NextcloudBackend::new(NextcloudCredentials {
            server_url: uri,
            login_name: "alice".into(),
            app_password: "secret".into(),
        })
        .unwrap()
    }

    #[tokio::test]
    async fn webdav_propfind_lists_folders_and_files() {
        let server = MockServer::start().await;
        let xml = r#"<?xml version="1.0"?>
        <d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">
          <d:response>
            <d:href>/remote.php/dav/files/alice/</d:href>
            <d:propstat>
              <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
              <d:status>HTTP/1.1 200 OK</d:status>
            </d:propstat>
          </d:response>
          <d:response>
            <d:href>/remote.php/dav/files/alice/Team%20Docs/</d:href>
            <d:propstat>
              <d:prop>
                <d:resourcetype><d:collection/></d:resourcetype>
                <d:getetag>"dir-etag"</d:getetag>
                <oc:fileid>101</oc:fileid>
              </d:prop>
              <d:status>HTTP/1.1 200 OK</d:status>
            </d:propstat>
          </d:response>
          <d:response>
            <d:href>/remote.php/dav/files/alice/part%201.sldprt</d:href>
            <d:propstat>
              <d:prop>
                <d:resourcetype/>
                <d:getcontentlength>4096</d:getcontentlength>
                <d:getcontenttype>application/octet-stream</d:getcontenttype>
                <d:getetag>"abc123"</d:getetag>
                <d:getlastmodified>Wed, 25 Nov 2026 12:00:00 GMT</d:getlastmodified>
                <oc:fileid>202</oc:fileid>
              </d:prop>
              <d:status>HTTP/1.1 200 OK</d:status>
            </d:propstat>
          </d:response>
        </d:multistatus>"#;

        Mock::given(method("PROPFIND"))
            .and(path("/remote.php/dav/files/alice"))
            .and(header("Depth", "1"))
            .respond_with(ResponseTemplate::new(207).set_body_string(xml))
            .mount(&server)
            .await;

        let backend = test_backend(server.uri());
        let entries = backend.list(&CloudPath::root()).await.unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].name, "Team Docs");
        assert_eq!(entries[0].kind, FileKind::Directory);
        assert_eq!(entries[0].id, "101");
        assert_eq!(entries[1].name, "part 1.sldprt");
        assert_eq!(entries[1].kind, FileKind::File);
        assert_eq!(entries[1].size, 4096);
        assert_eq!(entries[1].etag, Some(Etag::new("abc123")));
        assert_eq!(entries[1].id, "202");
    }

    #[tokio::test]
    async fn webdav_put_maps_http_412_to_conflict() {
        let server = MockServer::start().await;
        Mock::given(method("PUT"))
            .and(path("/remote.php/dav/files/alice/notes.md"))
            .and(header("If-Match", "\"old-etag\""))
            .respond_with(ResponseTemplate::new(412))
            .mount(&server)
            .await;

        let backend = test_backend(server.uri());
        let err = backend
            .write(
                &CloudPath::parse("/notes.md").unwrap(),
                Bytes::from_static(b"# edited"),
                Some(&Etag::new("old-etag")),
            )
            .await
            .unwrap_err();
        assert!(matches!(err, FrError::Conflict { .. }));
    }

    #[tokio::test]
    async fn webdav_range_read_and_thumbnail() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/remote.php/dav/files/alice/video.mp4"))
            .and(header("Range", "bytes=0-3"))
            .respond_with(ResponseTemplate::new(206).set_body_bytes(b"ftyp".as_slice()))
            .mount(&server)
            .await;

        Mock::given(method("GET"))
            .and(path("/index.php/core/preview"))
            .and(query_param("fileId", "202"))
            .and(query_param("x", "256"))
            .and(query_param("y", "256"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(b"PNG".as_slice()))
            .mount(&server)
            .await;

        let backend = test_backend(server.uri());
        let range = backend
            .read_range(&CloudPath::parse("/video.mp4").unwrap(), 0, Some(3))
            .await
            .unwrap();
        assert_eq!(range, Bytes::from_static(b"ftyp"));

        let thumb = backend.thumbnail("202", 256, 256).await.unwrap();
        assert_eq!(thumb, Some(Bytes::from_static(b"PNG")));
    }

    #[tokio::test]
    async fn webdav_chunked_upload_v2_splits_and_assembles() {
        let server = MockServer::start().await;
        let expected_dest = format!("{}/remote.php/dav/files/alice/big.bin", server.uri());

        Mock::given(method("MKCOL"))
            .and(header("Destination", expected_dest.as_str()))
            .respond_with(ResponseTemplate::new(201))
            .expect(1)
            .mount(&server)
            .await;

        Mock::given(method("PUT"))
            .and(header("Destination", expected_dest.as_str()))
            .and(header("OC-Total-Length", "10"))
            .respond_with(ResponseTemplate::new(201))
            .expect(3)
            .mount(&server)
            .await;

        Mock::given(method("MOVE"))
            .and(header("Destination", expected_dest.as_str()))
            .and(header("OC-Total-Length", "10"))
            .respond_with(ResponseTemplate::new(201).insert_header("ETag", "\"chunked-etag\""))
            .expect(1)
            .mount(&server)
            .await;

        let backend = test_backend(server.uri()).with_chunk_config(5, 4);
        let etag = backend
            .write(
                &CloudPath::parse("/big.bin").unwrap(),
                Bytes::from_static(b"0123456789"),
                None,
            )
            .await
            .unwrap();
        assert_eq!(etag, Etag::new("chunked-etag"));
    }

    #[tokio::test]
    async fn webdav_rename_412_maps_to_already_exists() {
        let server = MockServer::start().await;
        Mock::given(method("MOVE"))
            .and(header("Overwrite", "F"))
            .respond_with(ResponseTemplate::new(412))
            .mount(&server)
            .await;

        let backend = test_backend(server.uri());
        let err = backend
            .rename(
                &CloudPath::parse("/a.md").unwrap(),
                &CloudPath::parse("/b.md").unwrap(),
            )
            .await
            .unwrap_err();
        assert!(matches!(err, FrError::AlreadyExists(_)));
    }

    #[tokio::test]
    async fn webdav_propfind_errors_when_all_hrefs_unmatched() {
        let server = MockServer::start().await;
        let xml = r#"<?xml version="1.0"?>
        <d:multistatus xmlns:d="DAV:">
          <d:response>
            <d:href>/wrong-prefix/dav/files/alice/file.txt</d:href>
            <d:propstat>
              <d:prop><d:resourcetype/></d:prop>
              <d:status>HTTP/1.1 200 OK</d:status>
            </d:propstat>
          </d:response>
        </d:multistatus>"#;

        Mock::given(method("PROPFIND"))
            .respond_with(ResponseTemplate::new(207).set_body_string(xml))
            .mount(&server)
            .await;

        let backend = test_backend(server.uri());
        let err = backend.list(&CloudPath::root()).await.unwrap_err();
        assert!(matches!(err, FrError::Network(_)));
    }

    #[tokio::test]
    async fn webdav_create_new_uses_if_none_match_and_maps_412() {
        let server = MockServer::start().await;
        Mock::given(method("PUT"))
            .and(path("/remote.php/dav/files/alice/new.md"))
            .and(header("If-None-Match", "*"))
            .respond_with(ResponseTemplate::new(412))
            .expect(1)
            .mount(&server)
            .await;

        let backend = test_backend(server.uri());
        let err = backend
            .create_new(
                &CloudPath::parse("/new.md").unwrap(),
                Bytes::from_static(b"# Hi"),
            )
            .await
            .unwrap_err();
        assert!(matches!(err, FrError::AlreadyExists(_)));
    }

    #[tokio::test]
    async fn webdav_create_new_chunked_sets_overwrite_f_and_aborts_on_412() {
        let server = MockServer::start().await;
        let expected_dest = format!("{}/remote.php/dav/files/alice/big-new.bin", server.uri());

        Mock::given(method("PROPFIND"))
            .and(path("/remote.php/dav/files/alice/big-new.bin"))
            .respond_with(ResponseTemplate::new(404))
            .expect(1)
            .mount(&server)
            .await;

        Mock::given(method("MKCOL"))
            .and(header("Destination", expected_dest.as_str()))
            .respond_with(ResponseTemplate::new(201))
            .expect(1)
            .mount(&server)
            .await;

        Mock::given(method("PUT"))
            .and(header("Destination", expected_dest.as_str()))
            .respond_with(ResponseTemplate::new(201))
            .expect(3)
            .mount(&server)
            .await;

        Mock::given(method("MOVE"))
            .and(header("Destination", expected_dest.as_str()))
            .and(header("Overwrite", "F"))
            .respond_with(ResponseTemplate::new(412))
            .expect(1)
            .mount(&server)
            .await;

        Mock::given(method("DELETE"))
            .respond_with(ResponseTemplate::new(204))
            .expect(1)
            .mount(&server)
            .await;

        let backend = test_backend(server.uri()).with_chunk_config(5, 4);
        let err = backend
            .create_new(
                &CloudPath::parse("/big-new.bin").unwrap(),
                Bytes::from_static(b"0123456789"),
            )
            .await
            .unwrap_err();
        assert!(matches!(err, FrError::AlreadyExists(_)));
    }

    #[tokio::test]
    async fn webdav_range_read_200_slices_bounded_window() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/remote.php/dav/files/alice/huge.md"))
            .and(header("Range", "bytes=2-5"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(b"0123456789abcdef".as_slice()))
            .mount(&server)
            .await;

        let backend = test_backend(server.uri());
        let bytes = backend
            .read_range(&CloudPath::parse("/huge.md").unwrap(), 2, Some(5))
            .await
            .unwrap();
        assert_eq!(bytes, Bytes::from_static(b"2345"));
    }

    #[tokio::test]
    async fn webdav_range_read_full_u64_max_rejects_without_overflow() {
        let server = MockServer::start().await;
        let backend = test_backend(server.uri());
        let err = backend
            .read_range(&CloudPath::parse("/huge.md").unwrap(), 0, Some(u64::MAX))
            .await
            .unwrap_err();
        assert!(matches!(err, FrError::InvalidInput(_)));
    }

    #[tokio::test]
    async fn webdav_propfind_prefers_numeric_oc_fileid_over_oc_id_across_propstats() {
        let server = MockServer::start().await;
        let xml = r#"<?xml version="1.0"?>
        <d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">
          <d:response>
            <d:href>/remote.php/dav/files/alice/</d:href>
            <d:propstat>
              <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
              <d:status>HTTP/1.1 200 OK</d:status>
            </d:propstat>
          </d:response>
          <d:response>
            <d:href>/remote.php/dav/files/alice/fileid_first.pdf</d:href>
            <d:propstat>
              <d:prop>
                <d:resourcetype/>
                <oc:fileid>9981</oc:fileid>
              </d:prop>
              <d:status>HTTP/1.1 200 OK</d:status>
            </d:propstat>
            <d:propstat>
              <d:prop>
                <oc:id>00007777ocabcdef1234</oc:id>
              </d:prop>
              <d:status>HTTP/1.1 200 OK</d:status>
            </d:propstat>
          </d:response>
          <d:response>
            <d:href>/remote.php/dav/files/alice/oc_id_first.pdf</d:href>
            <d:propstat>
              <d:prop>
                <d:resourcetype/>
                <oc:id>00006666ocabcdef1234</oc:id>
              </d:prop>
              <d:status>HTTP/1.1 200 OK</d:status>
            </d:propstat>
            <d:propstat>
              <d:prop>
                <oc:fileid>8882</oc:fileid>
              </d:prop>
              <d:status>HTTP/1.1 200 OK</d:status>
            </d:propstat>
          </d:response>
          <d:response>
            <d:href>/remote.php/dav/files/alice/only_oc_id.pdf</d:href>
            <d:propstat>
              <d:prop>
                <d:resourcetype/>
                <oc:id>00000420ocabcdef1234</oc:id>
              </d:prop>
              <d:status>HTTP/1.1 200 OK</d:status>
            </d:propstat>
            <d:propstat>
              <d:prop>
                <oc:fileid>5555</oc:fileid>
              </d:prop>
              <d:status>HTTP/1.1 404 Not Found</d:status>
            </d:propstat>
          </d:response>
          <d:response>
            <d:href>/remote.php/dav/files/alice/malformed_suffix.pdf</d:href>
            <d:propstat>
              <d:prop>
                <d:resourcetype/>
                <oc:id>123garbage</oc:id>
              </d:prop>
              <d:status>HTTP/1.1 200 OK</d:status>
            </d:propstat>
          </d:response>
          <d:response>
            <d:href>/remote.php/dav/files/alice/zero_oc_id.pdf</d:href>
            <d:propstat>
              <d:prop>
                <d:resourcetype/>
                <oc:id>00000000ocabcdef1234</oc:id>
              </d:prop>
              <d:status>HTTP/1.1 200 OK</d:status>
            </d:propstat>
          </d:response>
        </d:multistatus>"#;

        Mock::given(method("PROPFIND"))
            .and(path("/remote.php/dav/files/alice"))
            .respond_with(ResponseTemplate::new(207).set_body_string(xml))
            .mount(&server)
            .await;

        let backend = test_backend(server.uri());
        let entries = backend.list(&CloudPath::root()).await.unwrap();
        assert_eq!(entries.len(), 5);

        let fileid_first = entries
            .iter()
            .find(|e| e.name == "fileid_first.pdf")
            .unwrap();
        assert_eq!(fileid_first.id, "9981");

        let oc_id_first = entries
            .iter()
            .find(|e| e.name == "oc_id_first.pdf")
            .unwrap();
        assert_eq!(oc_id_first.id, "8882");

        let only_oc = entries.iter().find(|e| e.name == "only_oc_id.pdf").unwrap();
        assert_eq!(only_oc.id, "420");

        let malformed = entries
            .iter()
            .find(|e| e.name == "malformed_suffix.pdf")
            .unwrap();
        assert_eq!(malformed.id, "123garbage");

        let zero_oc = entries.iter().find(|e| e.name == "zero_oc_id.pdf").unwrap();
        assert_eq!(zero_oc.id, "00000000ocabcdef1234");
    }

    #[tokio::test]
    async fn webdav_resolve_file_by_id_queries_search_endpoint() {
        let server = MockServer::start().await;
        let xml = r#"<?xml version="1.0"?>
        <d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">
          <d:response>
            <d:href>/remote.php/dav/files/alice/Shared/wing_mount.sldprt</d:href>
            <d:propstat>
              <d:prop>
                <d:resourcetype/>
                <d:getcontentlength>524288</d:getcontentlength>
                <d:getcontenttype>application/octet-stream</d:getcontenttype>
                <d:getetag>"abc123"</d:getetag>
                <oc:fileid>9981</oc:fileid>
              </d:prop>
              <d:status>HTTP/1.1 200 OK</d:status>
            </d:propstat>
          </d:response>
        </d:multistatus>"#;

        Mock::given(method("SEARCH"))
            .and(path("/remote.php/dav/"))
            .and(wiremock::matchers::body_string_contains(
                "<d:href>/files/alice</d:href>",
            ))
            .and(wiremock::matchers::body_string_contains(
                "<d:literal>9981</d:literal>",
            ))
            .respond_with(ResponseTemplate::new(207).set_body_string(xml))
            .expect(1)
            .mount(&server)
            .await;

        let backend = test_backend(server.uri());
        let resolved = backend.resolve_file_by_id("9981").await.unwrap().unwrap();
        assert_eq!(resolved.id, "9981");
        assert_eq!(resolved.path.as_str(), "/Shared/wing_mount.sldprt");
        assert_eq!(resolved.size, 524_288);

        // Zero and non-numeric IDs must short-circuit without calling SEARCH.
        assert!(backend.resolve_file_by_id("0").await.unwrap().is_none());
        assert!(
            backend
                .resolve_file_by_id("not-a-number")
                .await
                .unwrap()
                .is_none()
        );
    }

    #[tokio::test]
    async fn webdav_distinguishes_403_permission_denied_from_401_auth_required() {
        let server = MockServer::start().await;
        Mock::given(method("PROPFIND"))
            .and(path("/remote.php/dav/files/alice/restricted.md"))
            .respond_with(ResponseTemplate::new(403))
            .mount(&server)
            .await;
        Mock::given(method("PROPFIND"))
            .and(path("/remote.php/dav/files/alice/expired.md"))
            .respond_with(ResponseTemplate::new(401))
            .mount(&server)
            .await;

        let backend = test_backend(server.uri());
        let forbidden = backend
            .stat(&CloudPath::parse("/restricted.md").unwrap())
            .await
            .unwrap_err();
        assert!(matches!(forbidden, FrError::PermissionDenied(_)));

        let expired = backend
            .stat(&CloudPath::parse("/expired.md").unwrap())
            .await
            .unwrap_err();
        assert!(matches!(expired, FrError::AuthRequired(_)));
    }

    #[tokio::test]
    async fn webdav_conditional_reads_and_large_guarded_put_enforce_if_match() {
        let server = MockServer::start().await;

        // Conditional GET returns 412 Conflict when ETag changed.
        Mock::given(method("GET"))
            .and(path("/remote.php/dav/files/alice/replaced.md"))
            .and(header("If-Match", "\"etag-old\""))
            .respond_with(ResponseTemplate::new(412))
            .mount(&server)
            .await;

        // Conditional Range GET enforces If-Match and validates returned ETag.
        Mock::given(method("GET"))
            .and(path("/remote.php/dav/files/alice/video.mp4"))
            .and(header("Range", "bytes=0-3"))
            .and(header("If-Match", "\"etag-v1\""))
            .respond_with(
                ResponseTemplate::new(206)
                    .insert_header("ETag", "\"etag-v1\"")
                    .set_body_bytes(b"ftyp".as_slice()),
            )
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/remote.php/dav/files/alice/video.mp4"))
            .and(header("Range", "bytes=0-3"))
            .and(header("If-Match", "\"etag-stale\""))
            .respond_with(ResponseTemplate::new(412))
            .mount(&server)
            .await;

        // Guarded write exceeding chunk_threshold MUST use atomic single PUT with If-Match
        // rather than chunked MKCOL/MOVE.
        Mock::given(method("PUT"))
            .and(path("/remote.php/dav/files/alice/large_doc.md"))
            .and(header("If-Match", "\"etag-v1\""))
            .respond_with(ResponseTemplate::new(204).insert_header("ETag", "\"etag-v2\""))
            .expect(1)
            .mount(&server)
            .await;

        let backend = test_backend(server.uri()).with_chunk_config(5, 4);

        let read_err = backend
            .read_if_match(
                &CloudPath::parse("/replaced.md").unwrap(),
                &Etag::new("etag-old"),
            )
            .await
            .unwrap_err();
        assert!(matches!(read_err, FrError::Conflict { .. }));

        let ok_range = backend
            .read_range_if_match(
                &CloudPath::parse("/video.mp4").unwrap(),
                0,
                Some(3),
                &Etag::new("etag-v1"),
            )
            .await
            .unwrap();
        assert_eq!(ok_range.as_ref(), b"ftyp");

        let stale_range = backend
            .read_range_if_match(
                &CloudPath::parse("/video.mp4").unwrap(),
                0,
                Some(3),
                &Etag::new("etag-stale"),
            )
            .await
            .unwrap_err();
        assert!(matches!(stale_range, FrError::Conflict { .. }));

        let new_etag = backend
            .write(
                &CloudPath::parse("/large_doc.md").unwrap(),
                Bytes::from_static(b"0123456789-bigger-than-threshold"),
                Some(&Etag::new("etag-v1")),
            )
            .await
            .unwrap();
        assert_eq!(new_etag, Etag::new("etag-v2"));
    }
}
