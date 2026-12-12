//! Docs domain module (`FrModule`) providing Nextcloud notebook tree listing,
//! account-scoped SQLite session & recent-document persistence, and Markdown
//! workspace services over any [`StorageBackend`].

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use chrono::{DateTime, Utc};
use directories::ProjectDirs;
use fr_core::{FrError, FrModule, ModuleCapability, ModuleDescriptor, ModuleStatus, Result};
use fr_storage::{CloudPath, FileKind, StorageBackend};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use specta::Type;

const MAX_NOTEBOOK_DIRS: usize = 80;
const MAX_NOTEBOOK_DEPTH: usize = 5;
const MAX_OPEN_TABS: usize = 32;
const MAX_RECENT_DOCS: usize = 30;

/// Distinguishes folders from Markdown documents in a notebook tree.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum NotebookNodeKind {
    Directory,
    Markdown,
}

/// Tree node representing a folder or Markdown file inside a Nextcloud notebook root.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct NotebookNode {
    pub path: CloudPath,
    pub name: String,
    pub kind: NotebookNodeKind,
    pub children: Vec<NotebookNode>,
    pub modified_at: Option<DateTime<Utc>>,
    #[specta(type = Option<f64>)]
    pub size: Option<u64>,
}

/// Entry tracking a recently opened Markdown document.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RecentDoc {
    pub path: CloudPath,
    pub name: String,
    pub last_opened_at: DateTime<Utc>,
}

/// Account-scoped workspace session for the Docs module.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DocsSessionState {
    #[serde(default)]
    pub open_tabs: Vec<CloudPath>,
    #[serde(default)]
    pub active_tab: Option<CloudPath>,
    #[serde(default)]
    pub recent_files: Vec<RecentDoc>,
}

/// Pluggable Docs module descriptor registered in the host [`fr_core::ModuleRegistry`].
#[derive(Debug, Default)]
pub struct DocsModule;

impl FrModule for DocsModule {
    fn descriptor(&self) -> ModuleDescriptor {
        ModuleDescriptor {
            id: "docs".into(),
            name: "Docs".into(),
            description: "Author Markdown documentation, engineering notes, math, and diagrams synced to Nextcloud."
                .into(),
            icon: "book-open".into(),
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

/// Account-scoped SQLite persistence store for the Docs module (sessions, recents, and
/// future formula library entries).
pub struct DocsStore {
    conn: Mutex<Connection>,
}

impl DocsStore {
    /// Resolves the default cross-platform SQLite file path for Docs state.
    pub fn default_db_path() -> Result<PathBuf> {
        let proj_dirs =
            ProjectDirs::from("de", "foerderacer", "FRUniversalApp").ok_or_else(|| {
                FrError::InvalidConfig("unable to resolve OS data directory for Docs".into())
            })?;
        Ok(proj_dirs.data_local_dir().join("docs.sqlite"))
    }

    /// Opens (or initializes) the SQLite database at `path`.
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let path = path.as_ref();
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(path).map_err(sqlite_err)?;
        conn.pragma_update(None, "journal_mode", "WAL")
            .map_err(sqlite_err)?;
        conn.pragma_update(None, "synchronous", "NORMAL")
            .map_err(sqlite_err)?;
        Self::init_schema(&conn)?;

        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    /// Opens an ephemeral in-memory SQLite database so desktop startup degrades gracefully
    /// if both the app data directory and OS temp directory are unwritable.
    pub fn open_in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory().map_err(sqlite_err)?;
        Self::init_schema(&conn)?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    fn init_schema(conn: &Connection) -> Result<()> {
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS docs_sessions (
                account_scope TEXT PRIMARY KEY,
                session_json TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );",
        )
        .map_err(sqlite_err)
    }

    /// Loads the saved Docs session for `account_scope`, returning an empty default if none exists.
    pub fn get_session(&self, account_scope: &str) -> Result<DocsSessionState> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| FrError::Other("DocsStore mutex poisoned".into()))?;
        Self::read_session_locked(&conn, account_scope)
    }

    /// Persists the normalized Docs session for `account_scope`.
    pub fn save_session(&self, account_scope: &str, session: &DocsSessionState) -> Result<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| FrError::Other("DocsStore mutex poisoned".into()))?;
        Self::write_session_locked(&conn, account_scope, session)
    }

    fn read_session_locked(conn: &Connection, account_scope: &str) -> Result<DocsSessionState> {
        let raw: Option<String> = conn
            .query_row(
                "SELECT session_json FROM docs_sessions WHERE account_scope = ?1",
                params![account_scope],
                |row| row.get(0),
            )
            .optional()
            .map_err(sqlite_err)?;

        match raw {
            Some(json) => {
                let parsed: DocsSessionState = serde_json::from_str(&json)?;
                Ok(normalize_session(parsed))
            }
            None => Ok(DocsSessionState::default()),
        }
    }

    fn write_session_locked(
        conn: &Connection,
        account_scope: &str,
        session: &DocsSessionState,
    ) -> Result<()> {
        let normalized = normalize_session(session.clone());
        let json = serde_json::to_string(&normalized)?;
        let now = Utc::now().to_rfc3339();
        conn.execute(
            "INSERT INTO docs_sessions (account_scope, session_json, updated_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(account_scope) DO UPDATE SET
                session_json = excluded.session_json,
                updated_at = excluded.updated_at",
            params![account_scope, json, now],
        )
        .map_err(sqlite_err)?;
        Ok(())
    }

    /// Reconciles persisted open tabs, active tab, and recent files atomically when a file
    /// or folder is renamed or moved (e.g. from the Files module while Docs is unmounted).
    pub fn reconcile_rename(
        &self,
        account_scope: &str,
        from: &CloudPath,
        to: &CloudPath,
    ) -> Result<()> {
        let mut conn = self
            .conn
            .lock()
            .map_err(|_| FrError::Other("DocsStore mutex poisoned".into()))?;
        let tx = conn.transaction().map_err(sqlite_err)?;
        let mut session = Self::read_session_locked(&tx, account_scope)?;
        let mut changed = false;

        for tab in &mut session.open_tabs {
            if let Some(remapped) = remap_cloud_path(tab, from, to) {
                *tab = remapped;
                changed = true;
            }
        }
        if let Some(ref mut active) = session.active_tab
            && let Some(remapped) = remap_cloud_path(active, from, to)
        {
            *active = remapped;
            changed = true;
        }
        for recent in &mut session.recent_files {
            if let Some(remapped) = remap_cloud_path(&recent.path, from, to) {
                recent.name = remapped.file_name().unwrap_or(&recent.name).to_owned();
                recent.path = remapped;
                changed = true;
            }
        }

        if changed {
            Self::write_session_locked(&tx, account_scope, &session)?;
        }
        tx.commit().map_err(sqlite_err)?;
        Ok(())
    }

    /// Reconciles persisted open tabs, active tab, and recent files atomically when a file
    /// or folder is deleted elsewhere in the workspace.
    pub fn reconcile_delete(&self, account_scope: &str, deleted: &CloudPath) -> Result<()> {
        let mut conn = self
            .conn
            .lock()
            .map_err(|_| FrError::Other("DocsStore mutex poisoned".into()))?;
        let tx = conn.transaction().map_err(sqlite_err)?;
        let mut session = Self::read_session_locked(&tx, account_scope)?;
        let orig_tabs = session.open_tabs.len();
        let orig_recents = session.recent_files.len();
        let orig_active = session.active_tab.clone();

        session
            .open_tabs
            .retain(|p| !matches_cloud_path_or_subtree(p, deleted));
        session
            .recent_files
            .retain(|r| !matches_cloud_path_or_subtree(&r.path, deleted));
        if session
            .active_tab
            .as_ref()
            .is_some_and(|p| matches_cloud_path_or_subtree(p, deleted))
        {
            session.active_tab = session.open_tabs.first().cloned();
        }

        if session.open_tabs.len() != orig_tabs
            || session.recent_files.len() != orig_recents
            || session.active_tab != orig_active
        {
            Self::write_session_locked(&tx, account_scope, &session)?;
        }
        tx.commit().map_err(sqlite_err)?;
        Ok(())
    }
}

fn matches_cloud_path_or_subtree(path: &CloudPath, target: &CloudPath) -> bool {
    let p = path.as_str();
    let t = target.as_str();
    if p == t {
        return true;
    }
    if t == "/" {
        return true;
    }
    p.strip_prefix(t).is_some_and(|rest| rest.starts_with('/'))
}

fn remap_cloud_path(path: &CloudPath, from: &CloudPath, to: &CloudPath) -> Option<CloudPath> {
    let p = path.as_str();
    let f = from.as_str();
    let t = to.as_str();
    if p == f {
        return Some(to.clone());
    }
    let suffix = if f == "/" {
        p.strip_prefix('/')
    } else {
        p.strip_prefix(f).and_then(|rest| rest.strip_prefix('/'))
    }?;
    let next = if t == "/" {
        format!("/{suffix}")
    } else {
        format!("{t}/{suffix}")
    };
    CloudPath::parse(&next).ok()
}

fn normalize_session(session: DocsSessionState) -> DocsSessionState {
    let mut seen_tabs = HashSet::new();
    let mut open_tabs = Vec::new();
    for tab in session.open_tabs {
        if open_tabs.len() >= MAX_OPEN_TABS {
            break;
        }
        if seen_tabs.insert(tab.as_str().to_owned()) {
            open_tabs.push(tab);
        }
    }

    let active_tab = session
        .active_tab
        .filter(|active| open_tabs.iter().any(|t| t == active))
        .or_else(|| open_tabs.first().cloned());

    let mut seen_recent = HashSet::new();
    let mut recent_files = Vec::new();
    for doc in session.recent_files {
        if recent_files.len() >= MAX_RECENT_DOCS {
            break;
        }
        if seen_recent.insert(doc.path.as_str().to_owned()) {
            recent_files.push(doc);
        }
    }

    DocsSessionState {
        open_tabs,
        active_tab,
        recent_files,
    }
}

fn sqlite_err(err: rusqlite::Error) -> FrError {
    FrError::Other(format!("Docs SQLite error: {err}"))
}

/// Returns `true` if a file name represents a Markdown document (`.md` or `.markdown`).
pub fn is_markdown_filename(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".md") || lower.ends_with(".markdown")
}

/// Validates and normalizes the Docs default view mode.
pub fn normalize_docs_view_mode(mode: &str) -> &'static str {
    match mode.trim().to_ascii_lowercase().as_str() {
        "editor" => "editor",
        "preview" => "preview",
        "rich" => "rich",
        _ => "split",
    }
}

/// Pure-Rust Docs service backed by any [`StorageBackend`].
#[derive(Clone)]
pub struct DocsService {
    storage: Arc<dyn StorageBackend>,
}

impl DocsService {
    pub fn new(storage: Arc<dyn StorageBackend>) -> Self {
        Self { storage }
    }

    pub fn storage(&self) -> &Arc<dyn StorageBackend> {
        &self.storage
    }

    /// Recursively lists folders and Markdown files under `root_path`, bounded by depth and
    /// total directory visits to stay responsive over remote WebDAV storage.
    pub async fn list_notebook_tree(
        &self,
        root_path: &str,
        max_depth: usize,
    ) -> Result<Vec<NotebookNode>> {
        let root = CloudPath::parse(root_path)?;
        let capped_depth = max_depth.min(MAX_NOTEBOOK_DEPTH);
        let mut visited_dirs = 0usize;
        self.list_notebook_dir(&root, 0, capped_depth, &mut visited_dirs)
            .await
    }

    async fn list_notebook_dir(
        &self,
        dir: &CloudPath,
        depth: usize,
        max_depth: usize,
        visited_dirs: &mut usize,
    ) -> Result<Vec<NotebookNode>> {
        if *visited_dirs >= MAX_NOTEBOOK_DIRS {
            return Ok(Vec::new());
        }
        *visited_dirs += 1;

        let entries = self.storage.list(dir).await?;
        let mut nodes = Vec::new();

        for entry in entries {
            match entry.kind {
                FileKind::Directory => {
                    // Skip hidden/system folders like `.git` or `@eaDir`
                    if entry.name.starts_with('.') {
                        continue;
                    }
                    let children = if depth < max_depth && *visited_dirs < MAX_NOTEBOOK_DIRS {
                        Box::pin(self.list_notebook_dir(
                            &entry.path,
                            depth + 1,
                            max_depth,
                            visited_dirs,
                        ))
                        .await
                        .unwrap_or_default()
                    } else {
                        Vec::new()
                    };
                    nodes.push(NotebookNode {
                        path: entry.path,
                        name: entry.name,
                        kind: NotebookNodeKind::Directory,
                        children,
                        modified_at: entry.modified_at,
                        size: None,
                    });
                }
                FileKind::File => {
                    if is_markdown_filename(&entry.name) {
                        nodes.push(NotebookNode {
                            path: entry.path,
                            name: entry.name,
                            kind: NotebookNodeKind::Markdown,
                            children: Vec::new(),
                            modified_at: entry.modified_at,
                            size: Some(entry.size),
                        });
                    }
                }
            }
        }

        nodes.sort_by(|a, b| {
            let kind_ord = (a.kind != NotebookNodeKind::Directory)
                .cmp(&(b.kind != NotebookNodeKind::Directory));
            kind_ord.then_with(|| {
                a.name
                    .to_ascii_lowercase()
                    .cmp(&b.name.to_ascii_lowercase())
            })
        });

        Ok(nodes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Bytes;
    use fr_storage::LocalFsBackend;
    use tempfile::tempdir;

    #[tokio::test]
    async fn list_notebook_tree_filters_markdown_and_respects_depth() {
        let dir = tempdir().expect("tempdir");
        let storage: Arc<dyn StorageBackend> = Arc::new(LocalFsBackend::new(dir.path()));
        let service = DocsService::new(storage.clone());

        storage
            .mkdir(&CloudPath::parse("/Docs").unwrap())
            .await
            .unwrap();
        storage
            .mkdir(&CloudPath::parse("/Docs/Aero").unwrap())
            .await
            .unwrap();
        storage
            .mkdir(&CloudPath::parse("/Docs/Aero/Deep").unwrap())
            .await
            .unwrap();
        storage
            .mkdir(&CloudPath::parse("/Docs/.hidden").unwrap())
            .await
            .unwrap();

        storage
            .write(
                &CloudPath::parse("/Docs/readme.md").unwrap(),
                Bytes::from_static(b"# Readme"),
                None,
            )
            .await
            .unwrap();
        storage
            .write(
                &CloudPath::parse("/Docs/photo.png").unwrap(),
                Bytes::from_static(b"PNG"),
                None,
            )
            .await
            .unwrap();
        storage
            .write(
                &CloudPath::parse("/Docs/Aero/wing.markdown").unwrap(),
                Bytes::from_static(b"# Wing"),
                None,
            )
            .await
            .unwrap();
        storage
            .write(
                &CloudPath::parse("/Docs/Aero/Deep/secret.md").unwrap(),
                Bytes::from_static(b"# Deep"),
                None,
            )
            .await
            .unwrap();
        storage
            .write(
                &CloudPath::parse("/Docs/.hidden/skip.md").unwrap(),
                Bytes::from_static(b"# Hidden"),
                None,
            )
            .await
            .unwrap();

        // Depth 1 includes /Docs/Aero and wing.markdown, but stops before Deep's children
        let tree = service.list_notebook_tree("/Docs", 1).await.unwrap();
        assert_eq!(tree.len(), 2);
        assert_eq!(tree[0].kind, NotebookNodeKind::Directory);
        assert_eq!(tree[0].name, "Aero");
        assert_eq!(tree[0].children.len(), 2); // Deep dir + wing.markdown
        assert_eq!(tree[0].children[0].name, "Deep");
        assert!(tree[0].children[0].children.is_empty());
        assert_eq!(tree[0].children[1].name, "wing.markdown");
        assert_eq!(tree[1].kind, NotebookNodeKind::Markdown);
        assert_eq!(tree[1].name, "readme.md");
    }

    #[test]
    fn docs_store_session_round_trip_and_account_isolation() {
        let dir = tempdir().expect("tempdir");
        let store = DocsStore::open(dir.path().join("docs.sqlite")).expect("open store");

        let scope_a = "https://cloud.a.test|alice";
        let scope_b = "https://cloud.b.test|bob";

        assert_eq!(
            store.get_session(scope_a).expect("empty session"),
            DocsSessionState::default()
        );

        let doc1 = CloudPath::parse("/Docs/spec.md").unwrap();
        let doc2 = CloudPath::parse("/Docs/notes.md").unwrap();
        let session = DocsSessionState {
            open_tabs: vec![doc1.clone(), doc1.clone(), doc2.clone()],
            active_tab: Some(doc2.clone()),
            recent_files: vec![RecentDoc {
                path: doc2.clone(),
                name: "notes.md".into(),
                last_opened_at: Utc::now(),
            }],
        };

        store.save_session(scope_a, &session).expect("save session");
        let loaded_a = store.get_session(scope_a).expect("load session a");
        assert_eq!(loaded_a.open_tabs, vec![doc1, doc2.clone()]);
        assert_eq!(loaded_a.active_tab, Some(doc2));
        assert_eq!(loaded_a.recent_files.len(), 1);

        let loaded_b = store.get_session(scope_b).expect("load session b");
        assert_eq!(loaded_b, DocsSessionState::default());
    }

    #[test]
    fn docs_module_descriptor_matches_contract() {
        let desc = DocsModule.descriptor();
        assert_eq!(desc.id, "docs");
        assert_eq!(desc.name, "Docs");
        assert_eq!(desc.icon, "book-open");
        assert_eq!(desc.status, ModuleStatus::Active);
    }

    #[test]
    fn docs_store_in_memory_fallback_works() {
        let store = DocsStore::open_in_memory().expect("open in-memory store");
        let scope = "https://cloud.test|alice";
        let path = CloudPath::parse("/Docs/hello.md").unwrap();
        store
            .save_session(
                scope,
                &DocsSessionState {
                    open_tabs: vec![path.clone()],
                    active_tab: Some(path.clone()),
                    recent_files: Vec::new(),
                },
            )
            .expect("save in-memory session");
        let loaded = store.get_session(scope).expect("load in-memory session");
        assert_eq!(loaded.open_tabs, vec![path]);
    }

    #[test]
    fn docs_store_reconciles_folder_rename_and_delete() {
        let store = DocsStore::open_in_memory().expect("open store");
        let scope = "https://cloud.test|alice";
        let aero_doc = CloudPath::parse("/Docs/Aero/wing.md").unwrap();
        let sibling_doc = CloudPath::parse("/Docs/AeroNotes/keep.md").unwrap();

        store
            .save_session(
                scope,
                &DocsSessionState {
                    open_tabs: vec![aero_doc.clone(), sibling_doc.clone()],
                    active_tab: Some(aero_doc.clone()),
                    recent_files: vec![
                        RecentDoc {
                            path: aero_doc.clone(),
                            name: "wing.md".into(),
                            last_opened_at: Utc::now(),
                        },
                        RecentDoc {
                            path: sibling_doc.clone(),
                            name: "keep.md".into(),
                            last_opened_at: Utc::now(),
                        },
                    ],
                },
            )
            .unwrap();

        store
            .reconcile_rename(
                scope,
                &CloudPath::parse("/Docs/Aero").unwrap(),
                &CloudPath::parse("/Docs/Aerodynamics").unwrap(),
            )
            .unwrap();
        let renamed_doc = CloudPath::parse("/Docs/Aerodynamics/wing.md").unwrap();
        let after_rename = store.get_session(scope).unwrap();
        assert_eq!(
            after_rename.open_tabs,
            vec![renamed_doc.clone(), sibling_doc.clone()]
        );
        assert_eq!(after_rename.active_tab, Some(renamed_doc.clone()));
        assert_eq!(after_rename.recent_files[0].path, renamed_doc);
        assert_eq!(after_rename.recent_files[1].path, sibling_doc);

        store
            .reconcile_delete(scope, &CloudPath::parse("/Docs/Aerodynamics").unwrap())
            .unwrap();
        let after_delete = store.get_session(scope).unwrap();
        assert_eq!(after_delete.open_tabs, vec![sibling_doc.clone()]);
        assert_eq!(after_delete.active_tab, Some(sibling_doc.clone()));
        assert_eq!(after_delete.recent_files.len(), 1);
        assert_eq!(after_delete.recent_files[0].path, sibling_doc);
    }
}
