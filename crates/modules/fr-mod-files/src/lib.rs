//! Files domain module (`FrModule`) providing high-level file browsing, CRUD, Markdown editing
//! with ETag conflict protection, and unified preview extraction over any [`StorageBackend`].

use std::path::Path;
use std::sync::Arc;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use bytes::Bytes;
use chrono::Utc;
use fr_core::{FrError, FrModule, ModuleCapability, ModuleDescriptor, ModuleStatus, Result};
use fr_preview::{
    ImageDimensions, PreviewKind, SolidWorksPreview, classify_preview, extract_solidworks_preview,
    inspect_image_dimensions, is_editable_in_app, needs_png_transcode,
};
use fr_storage::{CloudPath, Etag, FileEntry, FileKind, MarkdownDraft, StorageBackend};
use serde::{Deserialize, Serialize};
use specta::Type;

const MAX_INLINE_TEXT_BYTES: usize = 2 * 1024 * 1024;
const MAX_SOLIDWORKS_BYTES: usize = 128 * 1024 * 1024;

/// Enriched file/folder item returned by the Files module for UI and MCP consumers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct FileItemView {
    pub entry: FileEntry,
    pub preview_kind: Option<PreviewKind>,
    pub editable: bool,
}

/// Markdown document opened for WYSIWYG / raw editing, including any unsaved local draft.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MarkdownDocument {
    pub path: CloudPath,
    pub name: String,
    pub content: String,
    pub etag: Etag,
    pub draft: Option<MarkdownDraft>,
}

/// Unified preview payload dispatched by [`FilesService::build_preview`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct FilePreviewPayload {
    pub entry: FileEntry,
    pub preview_kind: PreviewKind,
    pub media_url: Option<String>,
    pub text_content: Option<String>,
    pub image_dimensions: Option<ImageDimensions>,
    pub solidworks: Option<SolidWorksPreview>,
    pub thumbnail_data_url: Option<String>,
    pub note: Option<String>,
}

/// Pluggable Files module descriptor registered in the host [`fr_core::ModuleRegistry`].
#[derive(Debug, Default)]
pub struct FilesModule;

impl FrModule for FilesModule {
    fn descriptor(&self) -> ModuleDescriptor {
        ModuleDescriptor {
            id: "files".into(),
            name: "Files".into(),
            description: "Browse Nextcloud folders, preview media & CAD files, and edit Markdown."
                .into(),
            icon: "folder".into(),
            version: env!("CARGO_PKG_VERSION").into(),
            status: ModuleStatus::Active,
            capabilities: vec![
                ModuleCapability::Storage,
                ModuleCapability::Preview,
                ModuleCapability::McpServerTools,
            ],
        }
    }
}

/// Pure-Rust service orchestrating file browsing, CRUD, Markdown editing, and preview extraction.
#[derive(Clone)]
pub struct FilesService {
    storage: Arc<dyn StorageBackend>,
}

impl FilesService {
    pub fn new(storage: Arc<dyn StorageBackend>) -> Self {
        Self { storage }
    }

    pub fn storage(&self) -> &Arc<dyn StorageBackend> {
        &self.storage
    }

    pub async fn list_folder(&self, raw_path: &str) -> Result<Vec<FileItemView>> {
        let path = CloudPath::parse(raw_path)?;
        let entries = self.storage.list(&path).await?;
        Ok(entries.into_iter().map(Self::enrich).collect())
    }

    /// Resolves a referenced Nextcloud file by its numeric file ID before previewing or editing.
    ///
    /// If `hint_path` is supplied (e.g. from a Talk rich-object snapshot), `stat` is tried first
    /// as a fast path, **only accepting the entry if its `id` matches `file_id` and it is a file**.
    /// On a missing path or mismatched ID (e.g. another user has an unrelated file at the sender's
    /// path, or the file was moved/mounted elsewhere), falls back to `StorageBackend::resolve_file_by_id`.
    pub async fn resolve_file_reference(
        &self,
        file_id: &str,
        hint_path: Option<&str>,
    ) -> Result<FileItemView> {
        let trimmed = file_id.trim();
        if trimmed.is_empty() || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
            return Err(FrError::InvalidInput(
                "This file reference does not have a valid numeric Nextcloud file ID.".into(),
            ));
        }
        let parsed = trimmed.parse::<u64>().map_err(|_| {
            FrError::InvalidInput(
                "This file reference does not have a valid numeric Nextcloud file ID.".into(),
            )
        })?;
        if parsed == 0 {
            return Err(FrError::InvalidInput(
                "This file reference does not have a valid numeric Nextcloud file ID.".into(),
            ));
        }
        let canonical_id = parsed.to_string();

        if let Some(raw_hint) = hint_path.map(str::trim).filter(|s| !s.is_empty())
            && let Ok(cloud_hint) = CloudPath::parse(raw_hint)
            && !cloud_hint.is_root()
        {
            match self.storage.stat(&cloud_hint).await {
                Ok(entry) if entry.kind == FileKind::File && entry.id == canonical_id => {
                    return Ok(Self::enrich(entry));
                }
                Err(FrError::AuthRequired(msg)) => return Err(FrError::AuthRequired(msg)),
                Ok(_) | Err(_) => {
                    // Mismatched file ID, directory, or missing path in viewer's account:
                    // fall through to authoritative file-ID lookup.
                }
            }
        }

        if let Some(entry) = self.storage.resolve_file_by_id(&canonical_id).await?
            && entry.kind == FileKind::File
            && entry.id == canonical_id
        {
            return Ok(Self::enrich(entry));
        }

        Err(FrError::NotFound(format!(
            "Referenced file #{canonical_id} was not found in your Nextcloud account."
        )))
    }

    pub async fn search_folder(
        &self,
        raw_path: &str,
        query: &str,
        max_depth: usize,
    ) -> Result<Vec<FileItemView>> {
        let root = CloudPath::parse(raw_path)?;
        let needle = query.trim().to_ascii_lowercase();
        if needle.is_empty() {
            return self.list_folder(root.as_str()).await;
        }

        let mut matches = Vec::new();
        let mut queue = std::collections::VecDeque::new();
        let mut visited_dirs = 0usize;
        const MAX_SEARCH_DIRS: usize = 60;
        queue.push_back((root, 0usize));

        while let Some((dir, depth)) = queue.pop_front() {
            if visited_dirs >= MAX_SEARCH_DIRS {
                break;
            }
            visited_dirs += 1;
            let Ok(entries) = self.storage.list(&dir).await else {
                continue;
            };
            for entry in entries {
                let is_dir = entry.kind == FileKind::Directory;
                let entry_path = entry.path.clone();
                if entry.name.to_ascii_lowercase().contains(&needle) {
                    matches.push(Self::enrich(entry));
                }
                if is_dir
                    && depth < max_depth
                    && matches.len() < 200
                    && visited_dirs + queue.len() < MAX_SEARCH_DIRS
                {
                    queue.push_back((entry_path, depth + 1));
                }
            }
            if matches.len() >= 200 {
                break;
            }
        }

        Ok(matches)
    }

    pub async fn create_folder(&self, raw_path: &str) -> Result<()> {
        let path = CloudPath::parse(raw_path)?;
        self.storage.mkdir(&path).await
    }

    pub async fn rename_item(&self, raw_from: &str, raw_to: &str) -> Result<()> {
        let from = CloudPath::parse(raw_from)?;
        let to = CloudPath::parse(raw_to)?;
        self.storage.rename(&from, &to).await
    }

    pub async fn delete_item(&self, raw_path: &str) -> Result<()> {
        let path = CloudPath::parse(raw_path)?;
        self.storage.delete(&path).await
    }

    pub async fn upload_bytes(&self, raw_path: &str, data: Bytes, overwrite: bool) -> Result<Etag> {
        let path = CloudPath::parse(raw_path)?;
        if !overwrite && self.storage.stat(&path).await.is_ok() {
            return Err(FrError::AlreadyExists(path.as_str().to_owned()));
        }
        self.storage.write(&path, data, None).await
    }

    /// Creates a brand-new Markdown note, refusing to overwrite an existing file.
    pub async fn create_markdown(&self, raw_path: &str, content: &str) -> Result<Etag> {
        let path = CloudPath::parse(raw_path)?;
        if self.storage.stat(&path).await.is_ok() {
            return Err(FrError::AlreadyExists(path.as_str().to_owned()));
        }
        self.storage
            .write(&path, Bytes::from(content.as_bytes().to_vec()), None)
            .await
    }

    /// Normalizes pure base-10 numeric IDs (e.g. `"0009981"` -> `"9981"`) while preserving
    /// non-numeric backend IDs verbatim so canonical and zero-padded inputs compare consistently.
    fn canonicalize_file_id(raw: &str) -> String {
        let trimmed = raw.trim();
        if !trimmed.is_empty()
            && trimmed.bytes().all(|b| b.is_ascii_digit())
            && let Ok(parsed) = trimmed.parse::<u64>()
            && parsed > 0
        {
            return parsed.to_string();
        }
        trimmed.to_owned()
    }

    /// Verifies that the file currently located at `path` still matches `expected_file_id` and
    /// carries a usable revision (ETag).
    ///
    /// - Returns `FrError::NotFound` on identity mismatch (independently of ETag conflicts).
    /// - Fails closed with `FrError::Other` if the verified entry lacks a non-empty ETag so
    ///   guarded reads, previews, and writes can never fall back to unconditional I/O.
    pub async fn verify_expected_file_id(
        &self,
        path: &CloudPath,
        expected_file_id: Option<&str>,
    ) -> Result<Option<(FileEntry, Etag)>> {
        let Some(raw_expected) = expected_file_id.map(str::trim).filter(|s| !s.is_empty()) else {
            return Ok(None);
        };
        let expected = Self::canonicalize_file_id(raw_expected);
        let entry = self.storage.stat(path).await?;
        let actual_id = Self::canonicalize_file_id(&entry.id);
        if entry.kind != FileKind::File || actual_id != expected {
            return Err(FrError::NotFound(format!(
                "Referenced file #{expected} is no longer at '{path}' (found #{}).",
                entry.id
            )));
        }
        let Some(etag) = entry.etag.clone().filter(|e| !e.as_str().trim().is_empty()) else {
            return Err(FrError::Other(format!(
                "Referenced file #{expected} at '{path}' has no server revision (ETag) and cannot be safely verified."
            )));
        };
        Ok(Some((entry, etag)))
    }

    /// Reads file bytes while enforcing file identity and revision (`If-Match`) when
    /// `expected_file_id` is supplied. If the file is replaced between `stat` and `GET`,
    /// rejects the read before exposing any bytes (mapping identity change to `NotFound`).
    pub async fn read_verified_bytes(
        &self,
        path: &CloudPath,
        expected_file_id: Option<&str>,
    ) -> Result<(Bytes, Etag)> {
        let Some((_, verified_etag)) = self.verify_expected_file_id(path, expected_file_id).await?
        else {
            return self.storage.read(path).await;
        };

        match self.storage.read_if_match(path, &verified_etag).await {
            Ok(res) => Ok(res),
            Err(FrError::Conflict {
                path: p,
                expected,
                actual,
            }) => {
                // Distinguish replacement by a different file ID (`NotFound`) from an in-place
                // revision update to the same file (`Conflict`).
                let _ = self.verify_expected_file_id(path, expected_file_id).await?;
                Err(FrError::Conflict {
                    path: p,
                    expected,
                    actual,
                })
            }
            Err(other) => Err(other),
        }
    }

    pub async fn read_markdown(&self, raw_path: &str) -> Result<(CloudPath, String, Etag)> {
        self.read_markdown_with_expected_id(raw_path, None).await
    }

    pub async fn read_markdown_with_expected_id(
        &self,
        raw_path: &str,
        expected_file_id: Option<&str>,
    ) -> Result<(CloudPath, String, Etag)> {
        let path = CloudPath::parse(raw_path)?;
        let (bytes, etag) = self.read_verified_bytes(&path, expected_file_id).await?;
        let text = String::from_utf8(bytes.to_vec())
            .map_err(|_| FrError::Other("file is not valid UTF-8 text".into()))?;
        Ok((path, text, etag))
    }

    pub async fn write_markdown(
        &self,
        raw_path: &str,
        content: &str,
        expected_etag: Option<&Etag>,
    ) -> Result<Etag> {
        self.write_markdown_with_expected_id(raw_path, content, expected_etag, None)
            .await
    }

    pub async fn write_markdown_with_expected_id(
        &self,
        raw_path: &str,
        content: &str,
        expected_etag: Option<&Etag>,
        expected_file_id: Option<&str>,
    ) -> Result<Etag> {
        let path = CloudPath::parse(raw_path)?;
        let verified = self
            .verify_expected_file_id(&path, expected_file_id)
            .await?;
        // When `expected_file_id` is supplied, `verify_expected_file_id` guarantees a usable
        // ETag (failing closed if missing), so even force-overwrite (`expected_etag == None`)
        // always executes an ETag-guarded write bound to the verified file revision.
        let effective_etag = match (&verified, expected_etag) {
            (Some((_, verified_etag)), None) => Some(verified_etag),
            (_, supplied) => supplied,
        };
        match self
            .storage
            .write(
                &path,
                Bytes::from(content.as_bytes().to_vec()),
                effective_etag,
            )
            .await
        {
            Ok(etag) => Ok(etag),
            Err(FrError::Conflict {
                path: p,
                expected,
                actual,
            }) if verified.is_some() => {
                let _ = self
                    .verify_expected_file_id(&path, expected_file_id)
                    .await?;
                Err(FrError::Conflict {
                    path: p,
                    expected,
                    actual,
                })
            }
            Err(other) => Err(other),
        }
    }

    /// Writes `content` to a unique timestamped sibling copy (e.g. `spec (copy 2026-11-25 143022).md`)
    /// using create-only semantics (`create_new`), retrying with a disambiguating suffix on
    /// `AlreadyExists` so recovery copies can never overwrite an existing file.
    pub async fn save_markdown_as_copy(
        &self,
        original_raw_path: &str,
        content: &str,
    ) -> Result<(CloudPath, Etag)> {
        let original = CloudPath::parse(original_raw_path)?;
        let file_name = original
            .file_name()
            .ok_or_else(|| FrError::InvalidPath("cannot copy root path".into()))?;
        let (stem, ext) = match file_name.rsplit_once('.') {
            Some((s, e)) => (s, format!(".{e}")),
            None => (file_name, ".md".to_owned()),
        };
        let stamp = Utc::now().format("%Y-%m-%d %H%M%S");
        let parent = original.parent().unwrap_or_else(CloudPath::root);
        let payload = Bytes::from(content.as_bytes().to_vec());

        for attempt in 0u32..32 {
            let copy_name = if attempt == 0 {
                format!("{stem} (copy {stamp}){ext}")
            } else {
                format!("{stem} (copy {stamp} #{attempt}){ext}")
            };
            let copy_path = parent.join(&copy_name)?;
            match self.storage.create_new(&copy_path, payload.clone()).await {
                Ok(etag) => return Ok((copy_path, etag)),
                Err(FrError::AlreadyExists(_)) => continue,
                Err(err) => return Err(err),
            }
        }

        Err(FrError::AlreadyExists(format!(
            "Could not allocate a unique copy name for '{original}'."
        )))
    }

    pub async fn fetch_thumbnail_data_url(
        &self,
        file_id: &str,
        width: u32,
        height: u32,
    ) -> Result<Option<String>> {
        let Some(bytes) = self.storage.thumbnail(file_id, width, height).await? else {
            return Ok(None);
        };
        let mime = if bytes.starts_with(&[137, 80, 78, 71]) {
            "image/png"
        } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
            "image/jpeg"
        } else if bytes.starts_with(b"RIFF") {
            "image/webp"
        } else {
            "image/png"
        };
        Ok(Some(format!("data:{mime};base64,{}", BASE64.encode(bytes))))
    }

    /// Builds a complete preview payload for any file, using `media_url_builder` for streamed
    /// formats (video, PDF, AI, images, 3D CAD).
    pub async fn build_preview<F>(
        &self,
        raw_path: &str,
        media_url_builder: F,
    ) -> Result<FilePreviewPayload>
    where
        F: Fn(&CloudPath, bool) -> Option<String>,
    {
        self.build_preview_with_expected_id(raw_path, None, |path, transcode, _, _| {
            media_url_builder(path, transcode)
        })
        .await
    }

    /// Builds a preview payload while optionally verifying that the entry at `raw_path` still has
    /// `expected_file_id` and a usable revision (ETag), pinning both inline reads and generated
    /// media-proxy URLs to that verified identity and revision.
    pub async fn build_preview_with_expected_id<F>(
        &self,
        raw_path: &str,
        expected_file_id: Option<&str>,
        media_url_builder: F,
    ) -> Result<FilePreviewPayload>
    where
        F: Fn(&CloudPath, bool, Option<&str>, Option<&Etag>) -> Option<String>,
    {
        let path = CloudPath::parse(raw_path)?;
        let (entry, verified_pin) = match self
            .verify_expected_file_id(&path, expected_file_id)
            .await?
        {
            Some((verified_entry, verified_etag)) => {
                let id = verified_entry.id.clone();
                (verified_entry, Some((id, verified_etag)))
            }
            None => (self.storage.stat(&path).await?, None),
        };
        if entry.kind == FileKind::Directory {
            return Err(FrError::InvalidPath("cannot preview a folder".into()));
        }

        let pin_id = verified_pin.as_ref().map(|(id, _)| id.as_str());
        let pin_etag = verified_pin.as_ref().map(|(_, etag)| etag);

        let kind = classify_preview(&entry.name);
        let mut payload = FilePreviewPayload {
            entry: entry.clone(),
            preview_kind: kind,
            media_url: None,
            text_content: None,
            image_dimensions: None,
            solidworks: None,
            thumbnail_data_url: None,
            note: None,
        };

        match kind {
            PreviewKind::Image => {
                let transcode = needs_png_transcode(&entry.name);
                payload.media_url = media_url_builder(&path, transcode, pin_id, pin_etag);
                if entry.size > 0 && entry.size <= 32 * 1024 * 1024 {
                    let read_res = match pin_etag {
                        Some(etag) => self.storage.read_if_match(&path, etag).await,
                        None => self.storage.read(&path).await,
                    };
                    if let Ok((bytes, _)) = read_res {
                        payload.image_dimensions = inspect_image_dimensions(&bytes);
                    }
                }
            }
            PreviewKind::Video | PreviewKind::Pdf | PreviewKind::VectorAi | PreviewKind::Cad3d => {
                payload.media_url = media_url_builder(&path, false, pin_id, pin_etag);
                if kind == PreviewKind::Video
                    && Path::new(&entry.name)
                        .extension()
                        .and_then(|e| e.to_str())
                        .is_some_and(|e| e.eq_ignore_ascii_case("mkv"))
                {
                    payload.note = Some(
                        "MKV files may require an external media player if your OS WebView lacks the codec."
                            .into(),
                    );
                }
            }
            PreviewKind::VectorSvg
            | PreviewKind::VectorDxf
            | PreviewKind::PlainText
            | PreviewKind::Markdown => {
                if entry.size as usize > MAX_INLINE_TEXT_BYTES {
                    payload.note = Some(
                        "File is larger than 2 MB — open it in a native app to view the full contents."
                            .into(),
                    );
                } else {
                    let (bytes, _) = match pin_etag {
                        Some(etag) => match self.storage.read_if_match(&path, etag).await {
                            Ok(res) => res,
                            Err(FrError::Conflict {
                                path: p,
                                expected,
                                actual,
                            }) => {
                                let _ = self
                                    .verify_expected_file_id(&path, expected_file_id)
                                    .await?;
                                return Err(FrError::Conflict {
                                    path: p,
                                    expected,
                                    actual,
                                });
                            }
                            Err(other) => return Err(other),
                        },
                        None => self.storage.read(&path).await?,
                    };
                    payload.text_content = Some(String::from_utf8_lossy(&bytes).into_owned());
                }
            }
            PreviewKind::SolidWorks => {
                if entry.size as usize > MAX_SOLIDWORKS_BYTES {
                    payload.note = Some(
                        "This SolidWorks file is larger than 128 MB. Click \"Open in SolidWorks\" to inspect the 3D model."
                            .into(),
                    );
                } else {
                    let (bytes, _) = match pin_etag {
                        Some(etag) => match self.storage.read_if_match(&path, etag).await {
                            Ok(res) => res,
                            Err(FrError::Conflict {
                                path: p,
                                expected,
                                actual,
                            }) => {
                                let _ = self
                                    .verify_expected_file_id(&path, expected_file_id)
                                    .await?;
                                return Err(FrError::Conflict {
                                    path: p,
                                    expected,
                                    actual,
                                });
                            }
                            Err(other) => return Err(other),
                        },
                        None => self.storage.read(&path).await?,
                    };
                    let extracted =
                        tokio::task::spawn_blocking(move || extract_solidworks_preview(&bytes))
                            .await;
                    match extracted {
                        Ok(Ok(sw)) => payload.solidworks = Some(sw),
                        _ => {
                            payload.note = Some(
                                "This SolidWorks file doesn't include a readable embedded preview. Click \"Open in SolidWorks\" to inspect the 3D model."
                                    .into(),
                            );
                        }
                    }
                }
            }
            PreviewKind::VectorEps | PreviewKind::Unsupported => {
                if let Ok(Some(thumb)) = self.fetch_thumbnail_data_url(&entry.id, 600, 600).await {
                    payload.thumbnail_data_url = Some(thumb);
                }
                payload.media_url = media_url_builder(&path, false, pin_id, pin_etag);
            }
        }

        Ok(payload)
    }

    pub fn enrich(entry: FileEntry) -> FileItemView {
        match entry.kind {
            FileKind::Directory => FileItemView {
                entry,
                preview_kind: None,
                editable: false,
            },
            FileKind::File => {
                let kind = classify_preview(&entry.name);
                let editable = is_editable_in_app(kind);
                FileItemView {
                    entry,
                    preview_kind: Some(kind),
                    editable,
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use fr_storage::LocalFsBackend;
    use tempfile::tempdir;

    #[tokio::test]
    async fn lists_files_with_preview_classification() {
        let dir = tempdir().expect("tempdir");
        let backend = Arc::new(LocalFsBackend::new(dir.path()));
        backend
            .write(
                &CloudPath::parse("/handbook.md").unwrap(),
                Bytes::from_static(b"# Team Handbook"),
                None,
            )
            .await
            .unwrap();
        backend
            .write(
                &CloudPath::parse("/chassis.sldprt").unwrap(),
                Bytes::from_static(b"binary"),
                None,
            )
            .await
            .unwrap();

        let service = FilesService::new(backend);
        let items = service.list_folder("/").await.unwrap();
        assert_eq!(items.len(), 2);

        let cad = items
            .iter()
            .find(|i| i.entry.name == "chassis.sldprt")
            .unwrap();
        assert_eq!(cad.preview_kind, Some(PreviewKind::SolidWorks));
        assert!(!cad.editable);

        let md = items
            .iter()
            .find(|i| i.entry.name == "handbook.md")
            .unwrap();
        assert_eq!(md.preview_kind, Some(PreviewKind::Markdown));
        assert!(md.editable);
    }

    #[tokio::test]
    async fn markdown_save_copy_and_search_work() {
        let dir = tempdir().expect("tempdir");
        let backend = Arc::new(LocalFsBackend::new(dir.path()));
        let service = FilesService::new(backend);

        service.create_folder("/Docs").await.unwrap();
        let etag = service
            .write_markdown("/Docs/guide.md", "# Original", None)
            .await
            .unwrap();

        let (copy_path, _) = service
            .save_markdown_as_copy("/Docs/guide.md", "# Conflict Copy")
            .await
            .unwrap();
        assert!(copy_path.as_str().starts_with("/Docs/guide (copy "));
        assert!(copy_path.as_str().ends_with(").md"));

        // A second recovery copy in the same second MUST NOT overwrite the first copy.
        let (copy_path_2, _) = service
            .save_markdown_as_copy("/Docs/guide.md", "# Second Recovery Copy")
            .await
            .unwrap();
        assert_ne!(copy_path_2, copy_path);
        let (_, first_copy_body, _) = service.read_markdown(copy_path.as_str()).await.unwrap();
        let (_, second_copy_body, _) = service.read_markdown(copy_path_2.as_str()).await.unwrap();
        assert_eq!(first_copy_body, "# Conflict Copy");
        assert_eq!(second_copy_body, "# Second Recovery Copy");

        // Stale ETag write fails with Conflict.
        let _ = service
            .write_markdown("/Docs/guide.md", "# v2", Some(&etag))
            .await
            .unwrap();
        let conflict = service
            .write_markdown("/Docs/guide.md", "# stale", Some(&etag))
            .await;
        assert!(matches!(conflict, Err(FrError::Conflict { .. })));

        // Search finds original + both recovery copies.
        let found = service.search_folder("/", "guide", 2).await.unwrap();
        assert_eq!(found.len(), 3);

        // Creating a note or uploading without overwrite refuses to clobber existing files.
        assert!(matches!(
            service.create_markdown("/Docs/guide.md", "# Clobber").await,
            Err(FrError::AlreadyExists(_))
        ));
        assert!(matches!(
            service
                .upload_bytes("/Docs/guide.md", Bytes::from_static(b"x"), false)
                .await,
            Err(FrError::AlreadyExists(_))
        ));
        assert!(
            service
                .upload_bytes("/Docs/guide.md", Bytes::from_static(b"# Replaced"), true)
                .await
                .is_ok()
        );
    }

    struct MockIdBackend {
        entries: std::sync::Mutex<Vec<(FileEntry, String)>>,
        forbidden_paths: Vec<String>,
        auth_expired_paths: Vec<String>,
        /// Optional hook invoked right after `stat` succeeds to simulate a concurrent replacement
        /// occurring between `stat` verification and the subsequent `read_if_match` / `write`.
        swap_on_next_read: std::sync::Mutex<Option<(FileEntry, String)>>,
    }

    impl MockIdBackend {
        fn new(entries: Vec<(FileEntry, &str)>) -> Self {
            Self {
                entries: std::sync::Mutex::new(
                    entries
                        .into_iter()
                        .map(|(e, body)| (e, body.to_owned()))
                        .collect(),
                ),
                forbidden_paths: Vec::new(),
                auth_expired_paths: Vec::new(),
                swap_on_next_read: std::sync::Mutex::new(None),
            }
        }
    }

    #[async_trait::async_trait]
    impl StorageBackend for MockIdBackend {
        async fn list(&self, _path: &CloudPath) -> Result<Vec<FileEntry>> {
            Ok(self
                .entries
                .lock()
                .unwrap()
                .iter()
                .map(|(e, _)| e.clone())
                .collect())
        }
        async fn stat(&self, path: &CloudPath) -> Result<FileEntry> {
            if self.auth_expired_paths.iter().any(|p| p == path.as_str()) {
                return Err(FrError::AuthRequired("session expired".into()));
            }
            if self.forbidden_paths.iter().any(|p| p == path.as_str()) {
                return Err(FrError::PermissionDenied(format!(
                    "Access denied for '{path}'"
                )));
            }
            self.entries
                .lock()
                .unwrap()
                .iter()
                .find(|(e, _)| e.path == *path)
                .map(|(e, _)| e.clone())
                .ok_or_else(|| FrError::NotFound(path.to_string()))
        }
        async fn read(&self, path: &CloudPath) -> Result<(Bytes, Etag)> {
            if let Some(replacement) = self.swap_on_next_read.lock().unwrap().take() {
                let mut guard = self.entries.lock().unwrap();
                guard.retain(|(e, _)| e.path != replacement.0.path);
                guard.push(replacement);
            }
            self.entries
                .lock()
                .unwrap()
                .iter()
                .find(|(e, _)| e.path == *path)
                .map(|(e, body)| {
                    (
                        Bytes::from(body.as_bytes().to_vec()),
                        e.etag.clone().unwrap_or_else(|| Etag::new("etag")),
                    )
                })
                .ok_or_else(|| FrError::NotFound(path.to_string()))
        }
        async fn read_range(&self, path: &CloudPath, _s: u64, _e: Option<u64>) -> Result<Bytes> {
            Err(FrError::NotFound(path.to_string()))
        }
        async fn write(
            &self,
            path: &CloudPath,
            data: Bytes,
            expected_etag: Option<&Etag>,
        ) -> Result<Etag> {
            let mut guard = self.entries.lock().unwrap();
            let Some((entry, body)) = guard.iter_mut().find(|(e, _)| e.path == *path) else {
                return Err(FrError::NotFound(path.to_string()));
            };
            if let Some(exp) = expected_etag {
                let actual = entry.etag.as_ref().map(Etag::as_str).unwrap_or_default();
                if actual != exp.as_str() {
                    return Err(FrError::Conflict {
                        path: path.to_string(),
                        expected: exp.as_str().to_owned(),
                        actual: actual.to_owned(),
                    });
                }
            }
            *body = String::from_utf8_lossy(&data).into_owned();
            let next = Etag::new("etag-updated");
            entry.etag = Some(next.clone());
            Ok(next)
        }
        async fn create_new(&self, path: &CloudPath, _d: Bytes) -> Result<Etag> {
            Err(FrError::NotFound(path.to_string()))
        }
        async fn mkdir(&self, _path: &CloudPath) -> Result<()> {
            Ok(())
        }
        async fn rename(&self, _from: &CloudPath, _to: &CloudPath) -> Result<()> {
            Ok(())
        }
        async fn delete(&self, _path: &CloudPath) -> Result<()> {
            Ok(())
        }
        async fn thumbnail(&self, _id: &str, _w: u32, _h: u32) -> Result<Option<Bytes>> {
            Ok(None)
        }
        async fn resolve_file_by_id(&self, file_id: &str) -> Result<Option<FileEntry>> {
            Ok(self
                .entries
                .lock()
                .unwrap()
                .iter()
                .find(|(e, _)| e.id == file_id)
                .map(|(e, _)| e.clone()))
        }
    }

    fn mock_entry(id: &str, path: &str, kind: FileKind) -> FileEntry {
        let cloud_path = CloudPath::parse(path).unwrap();
        FileEntry {
            id: id.into(),
            name: cloud_path.file_name().unwrap_or("/").to_owned(),
            path: cloud_path,
            kind,
            size: 128,
            mime_type: Some("text/markdown".into()),
            etag: Some(Etag::new(format!("etag-{id}"))),
            modified_at: None,
        }
    }

    #[tokio::test]
    async fn resolve_file_reference_rejects_mismatched_id_at_hint_path_and_resolves_real_path() {
        // Bob has his own unrelated file #1234 at Alice's path `/Projects/spec.md`, while the
        // actual referenced file #9981 lives at `/Shared/Team/spec.md` in Bob's account.
        let backend = Arc::new(MockIdBackend::new(vec![
            (
                mock_entry("1234", "/Projects/spec.md", FileKind::File),
                "# Bob private",
            ),
            (
                mock_entry("9981", "/Shared/Team/spec.md", FileKind::File),
                "# Team spec",
            ),
        ]));
        let service = FilesService::new(backend);

        let resolved = service
            .resolve_file_reference("9981", Some("/Projects/spec.md"))
            .await
            .unwrap();
        assert_eq!(resolved.entry.id, "9981");
        assert_eq!(resolved.entry.path.as_str(), "/Shared/Team/spec.md");
        assert_eq!(resolved.preview_kind, Some(PreviewKind::Markdown));
        assert!(resolved.editable);

        // When Bob has an unrelated file at `/Projects/spec.md` and does NOT have access to
        // file #5555 at all, resolution MUST fail with NotFound rather than opening Bob's #1234.
        let missing = service
            .resolve_file_reference("5555", Some("/Projects/spec.md"))
            .await;
        assert!(matches!(missing, Err(FrError::NotFound(_))));

        // Invalid / zero / overflow file IDs are rejected before storage access.
        assert!(matches!(
            service
                .resolve_file_reference("0", Some("/Projects/spec.md"))
                .await,
            Err(FrError::InvalidInput(_))
        ));
        assert!(matches!(
            service
                .resolve_file_reference("99999999999999999999999999", None)
                .await,
            Err(FrError::InvalidInput(_))
        ));
    }

    #[tokio::test]
    async fn resolve_file_reference_falls_back_on_forbidden_hint_but_propagates_auth_required() {
        let mut raw = MockIdBackend::new(vec![(
            mock_entry("9981", "/TeamMount/spec.md", FileKind::File),
            "# Team spec",
        )]);
        raw.forbidden_paths.push("/Restricted/spec.md".into());
        raw.auth_expired_paths.push("/Expired/spec.md".into());
        let service = FilesService::new(Arc::new(raw));

        // 403 PermissionDenied on sender's hint path falls through to authoritative ID lookup.
        let resolved = service
            .resolve_file_reference("9981", Some("/Restricted/spec.md"))
            .await
            .unwrap();
        assert_eq!(resolved.entry.id, "9981");
        assert_eq!(resolved.entry.path.as_str(), "/TeamMount/spec.md");

        // 401 AuthRequired still surfaces immediately.
        let auth_err = service
            .resolve_file_reference("9981", Some("/Expired/spec.md"))
            .await;
        assert!(matches!(auth_err, Err(FrError::AuthRequired(_))));
    }

    #[tokio::test]
    async fn file_identity_guard_blocks_preview_reload_and_force_overwrite_after_replacement() {
        let backend = Arc::new(MockIdBackend::new(vec![(
            mock_entry("9981", "/Projects/spec.md", FileKind::File),
            "# Original spec",
        )]));
        let service = FilesService::new(backend.clone());

        // Initial resolution + read succeed for #9981.
        let resolved = service
            .resolve_file_reference("9981", Some("/Projects/spec.md"))
            .await
            .unwrap();
        assert_eq!(resolved.entry.id, "9981");
        let (_, text, _) = service
            .read_markdown_with_expected_id("/Projects/spec.md", Some("9981"))
            .await
            .unwrap();
        assert_eq!(text, "# Original spec");

        // Simulate #9981 being moved away and an unrelated file #4444 taking `/Projects/spec.md`.
        {
            let mut guard = backend.entries.lock().unwrap();
            guard.clear();
            guard.push((
                mock_entry("4444", "/Projects/spec.md", FileKind::File),
                "# Unrelated replacement file".into(),
            ));
        }

        // Preview, conflict reload, AND force-overwrite (`expected_etag = None`) must all reject
        // the identity mismatch independently of ETag conflicts and leave #4444 untouched.
        assert!(matches!(
            service
                .build_preview_with_expected_id("/Projects/spec.md", Some("9981"), |_, _, _, _| {
                    None
                })
                .await,
            Err(FrError::NotFound(_))
        ));
        assert!(matches!(
            service
                .read_markdown_with_expected_id("/Projects/spec.md", Some("9981"))
                .await,
            Err(FrError::NotFound(_))
        ));
        assert!(matches!(
            service
                .write_markdown_with_expected_id(
                    "/Projects/spec.md",
                    "# Clobber attempt",
                    None,
                    Some("9981"),
                )
                .await,
            Err(FrError::NotFound(_))
        ));

        // Verify the unrelated replacement file #4444 was never modified.
        let (_, untouched, _) = service.read_markdown("/Projects/spec.md").await.unwrap();
        assert_eq!(untouched, "# Unrelated replacement file");
    }

    #[tokio::test]
    async fn guarded_io_rejects_replacement_between_stat_and_read_and_fails_closed_without_etag() {
        // 1. Replacement occurs BETWEEN `stat` verification and `read_if_match`:
        //    must return NotFound and NEVER expose the replacement bytes.
        let backend = Arc::new(MockIdBackend::new(vec![(
            mock_entry("9981", "/Projects/spec.md", FileKind::File),
            "# Original spec",
        )]));
        *backend.swap_on_next_read.lock().unwrap() = Some((
            mock_entry("4444", "/Projects/spec.md", FileKind::File),
            "# Secret replacement".into(),
        ));
        let service = FilesService::new(backend);

        // Zero-padded canonical ID `"0009981"` matches `"9981"` on stat, then catches the swap on read.
        let raced_read = service
            .read_markdown_with_expected_id("/Projects/spec.md", Some("0009981"))
            .await;
        assert!(matches!(raced_read, Err(FrError::NotFound(_))));

        // 2. Entry missing ETag must fail closed on guarded read, preview, and force-overwrite.
        let mut no_etag_entry = mock_entry("9981", "/Projects/no_etag.md", FileKind::File);
        no_etag_entry.etag = None;
        let backend_no_etag = Arc::new(MockIdBackend::new(vec![(no_etag_entry, "# Body")]));
        let svc_no_etag = FilesService::new(backend_no_etag);

        assert!(matches!(
            svc_no_etag
                .read_markdown_with_expected_id("/Projects/no_etag.md", Some("9981"))
                .await,
            Err(FrError::Other(_))
        ));
        assert!(matches!(
            svc_no_etag
                .write_markdown_with_expected_id(
                    "/Projects/no_etag.md",
                    "# Overwrite",
                    None,
                    Some("9981")
                )
                .await,
            Err(FrError::Other(_))
        ));
        assert!(matches!(
            svc_no_etag
                .build_preview_with_expected_id(
                    "/Projects/no_etag.md",
                    Some("9981"),
                    |_, _, _, _| { None }
                )
                .await,
            Err(FrError::Other(_))
        ));
    }
}
