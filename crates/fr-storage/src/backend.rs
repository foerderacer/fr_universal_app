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
