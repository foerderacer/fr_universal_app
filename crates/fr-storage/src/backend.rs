use async_trait::async_trait;
use bytes::Bytes;
use fr_core::Result;

use crate::path::CloudPath;
use crate::types::{Etag, FileEntry};

/// Universal storage contract implemented by Nextcloud WebDAV (production) and
/// `LocalFsBackend` (tests / local offline workspace).
#[async_trait]
pub trait StorageBackend: Send + Sync {
    async fn list(&self, path: &CloudPath) -> Result<Vec<FileEntry>>;
    async fn stat(&self, path: &CloudPath) -> Result<FileEntry>;
    async fn read(&self, path: &CloudPath) -> Result<(Bytes, Etag)>;
    async fn read_range(&self, path: &CloudPath, start: u64, end: Option<u64>) -> Result<Bytes>;

    /// Reads the full file only if its current revision still matches `expected_etag`
    /// (e.g. WebDAV `GET` with `If-Match`), returning `FrError::Conflict` if the file was
    /// modified or replaced.
    async fn read_if_match(&self, path: &CloudPath, expected_etag: &Etag) -> Result<(Bytes, Etag)> {
        let (bytes, actual) = self.read(path).await?;
        if actual != *expected_etag {
            return Err(fr_core::FrError::Conflict {
                path: path.to_string(),
                expected: expected_etag.as_str().to_owned(),
                actual: actual.as_str().to_owned(),
            });
        }
        Ok((bytes, actual))
    }

    /// Reads a byte range only if the current revision still matches `expected_etag`
    /// (e.g. WebDAV Range `GET` with `If-Match`), returning `FrError::Conflict` if the file was
    /// modified or replaced.
    ///
    /// Default implementation slices a single verified snapshot from [`Self::read_if_match`]
    /// so backends without native conditional range support never suffer a `stat`->`read_range`
    /// TOCTOU race.
    async fn read_range_if_match(
        &self,
        path: &CloudPath,
        start: u64,
        end: Option<u64>,
        expected_etag: &Etag,
    ) -> Result<Bytes> {
        let (bytes, _) = self.read_if_match(path, expected_etag).await?;
        let len = bytes.len() as u64;
        if start >= len {
            return Ok(Bytes::new());
        }
        let inclusive_end = end.unwrap_or(len - 1).min(len - 1);
        if inclusive_end < start {
            return Ok(Bytes::new());
        }
        Ok(bytes.slice((start as usize)..=(inclusive_end as usize)))
    }
    async fn write(
        &self,
        path: &CloudPath,
        data: Bytes,
        expected_etag: Option<&Etag>,
    ) -> Result<Etag>;
    /// Creates a new file at `path` only if it does not already exist, returning
    /// `FrError::AlreadyExists` instead of overwriting an existing file or directory.
    ///
    /// Guarantees:
    /// - `LocalFsBackend` enforces strict filesystem atomicity (`root_lock` + `persist_noclobber`).
    /// - `NextcloudBackend` serializes concurrent in-process callers per path and sends the
    ///   strongest WebDAV create-only preconditions (`If-None-Match: *` for single PUT,
    ///   `Overwrite: F` for chunked MOVE). Note that upstream Nextcloud/SabreDAV checks those
    ///   preconditions before running the write/finalizer handler without locking missing paths,
    ///   so a narrow server-side window remains if two independent remote clients race on the
    ///   exact same non-existent path.
    async fn create_new(&self, path: &CloudPath, data: Bytes) -> Result<Etag>;
    async fn mkdir(&self, path: &CloudPath) -> Result<()>;
    async fn rename(&self, from: &CloudPath, to: &CloudPath) -> Result<()>;
    async fn delete(&self, path: &CloudPath) -> Result<()>;
    async fn thumbnail(&self, file_id: &str, width: u32, height: u32) -> Result<Option<Bytes>>;

    /// Resolves an accessible entry by its backend-specific numeric file ID (e.g. Nextcloud
    /// `oc:fileid`), independent of any sender-supplied path hint. Returns `Ok(None)` when the
    /// backend does not support ID lookup or no matching entry is accessible.
    async fn resolve_file_by_id(&self, _file_id: &str) -> Result<Option<FileEntry>> {
        Ok(None)
    }
}
