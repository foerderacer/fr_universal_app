//! Docs domain module (`FrModule`) providing Nextcloud notebook tree listing,
//! account-scoped SQLite session & recent-document persistence, and Markdown
//! workspace services over any [`StorageBackend`].

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, RwLock};

use ammonia::UrlRelative;
use async_trait::async_trait;
use bytes::Bytes;
use chrono::{DateTime, Utc};
use directories::ProjectDirs;
use fr_core::{FrError, FrModule, ModuleCapability, ModuleDescriptor, ModuleStatus, Result};
use fr_mcp::{McpToolHandler, McpToolRegistry};
use fr_storage::{CloudPath, FileKind, StorageBackend};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use specta::Type;
use url::{Host, Url};
use uuid::Uuid;

const MAX_NOTEBOOK_DIRS: usize = 80;
const MAX_NOTEBOOK_DEPTH: usize = 5;
const MAX_OPEN_TABS: usize = 32;
const MAX_RECENT_DOCS: usize = 30;
const MAX_FORMULA_IMPORT_BYTES: usize = 1024 * 1024;
const MAX_FORMULA_IMPORT_COUNT: usize = 500;
const MAX_CLOUD_TEMPLATES: usize = 40;
const MAX_TEMPLATE_FILE_BYTES: u64 = 256 * 1024;
const MAX_DOC_ASSET_BYTES: usize = 15 * 1024 * 1024;
const MAX_EXPORT_HTML_BYTES: usize = 10 * 1024 * 1024;
const MAX_MCP_NOTE_BYTES: usize = 2 * 1024 * 1024;

/// Heading item included in a standalone HTML Table of Contents.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ExportTocItem {
    pub level: u8,
    pub text: String,
    pub slug: String,
    pub line: u32,
}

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

/// Reusable LaTeX formula stored in the account-scoped Docs Formula Library.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct FormulaEntry {
    pub id: String,
    pub name: String,
    pub category: String,
    pub latex: String,
    pub description: String,
    pub is_builtin: bool,
    pub updated_at: DateTime<Utc>,
}

/// Payload for creating or updating a formula entry in the Docs Formula Library.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct UpsertFormulaRequest {
    pub id: Option<String>,
    pub name: String,
    pub category: String,
    pub latex: String,
    pub description: String,
}

/// Summary returned after merging imported JSON formulas into the Formula Library.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ImportFormulasResult {
    pub imported_count: u32,
    pub skipped_count: u32,
    pub formulas: Vec<FormulaEntry>,
}

/// Built-in or Nextcloud-hosted Markdown document template.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DocTemplateItem {
    pub id: String,
    pub name: String,
    pub description: String,
    pub category: String,
    pub source: String,
    pub cloud_path: Option<CloudPath>,
    pub content: String,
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
            );
            CREATE TABLE IF NOT EXISTS formula_entries (
                account_scope TEXT NOT NULL,
                id TEXT NOT NULL,
                name TEXT NOT NULL,
                category TEXT NOT NULL,
                latex TEXT NOT NULL,
                description TEXT NOT NULL,
                is_builtin INTEGER NOT NULL DEFAULT 0,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (account_scope, id)
            );
            CREATE TABLE IF NOT EXISTS formula_seed_state (
                account_scope TEXT PRIMARY KEY,
                seeded_at TEXT NOT NULL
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

    fn seed_formulas_if_needed(tx: &Transaction<'_>, account_scope: &str) -> Result<()> {
        let already_seeded: Option<String> = tx
            .query_row(
                "SELECT seeded_at FROM formula_seed_state WHERE account_scope = ?1",
                params![account_scope],
                |row| row.get(0),
            )
            .optional()
            .map_err(sqlite_err)?;
        if already_seeded.is_some() {
            return Ok(());
        }

        let now = Utc::now().to_rfc3339();
        for (id, category, name, latex, description) in DEFAULT_SEED_FORMULAS {
            tx.execute(
                "INSERT OR IGNORE INTO formula_entries
                 (account_scope, id, name, category, latex, description, is_builtin, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7)",
                params![account_scope, id, name, category, latex, description, now],
            )
            .map_err(sqlite_err)?;
        }
        tx.execute(
            "INSERT INTO formula_seed_state (account_scope, seeded_at) VALUES (?1, ?2)",
            params![account_scope, now],
        )
        .map_err(sqlite_err)?;
        Ok(())
    }

    fn query_formulas_locked(
        conn: &Connection,
        account_scope: &str,
        category: Option<&str>,
        query: Option<&str>,
    ) -> Result<Vec<FormulaEntry>> {
        let mut stmt = conn
            .prepare(
                "SELECT id, name, category, latex, description, is_builtin, updated_at
                 FROM formula_entries
                 WHERE account_scope = ?1
                 ORDER BY LOWER(category) ASC, LOWER(name) ASC, id ASC",
            )
            .map_err(sqlite_err)?;

        let cat_filter = category
            .map(str::trim)
            .filter(|c| !c.is_empty() && !c.eq_ignore_ascii_case("all"))
            .map(str::to_lowercase);
        let q_filter = query
            .map(str::trim)
            .filter(|q| !q.is_empty())
            .map(str::to_lowercase);

        let rows = stmt
            .query_map(params![account_scope], |row| {
                let updated_raw: String = row.get(6)?;
                let updated_at = DateTime::parse_from_rfc3339(&updated_raw)
                    .map(|dt| dt.with_timezone(&Utc))
                    .unwrap_or_else(|_| Utc::now());
                let is_builtin_int: i64 = row.get(5)?;
                Ok(FormulaEntry {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    category: row.get(2)?,
                    latex: row.get(3)?,
                    description: row.get(4)?,
                    is_builtin: is_builtin_int != 0,
                    updated_at,
                })
            })
            .map_err(sqlite_err)?;

        let mut entries = Vec::new();
        for row in rows {
            let entry = row.map_err(sqlite_err)?;
            if let Some(ref cat) = cat_filter
                && entry.category.to_lowercase() != *cat
            {
                continue;
            }
            if let Some(ref needle) = q_filter {
                let matched = entry.name.to_lowercase().contains(needle)
                    || entry.category.to_lowercase().contains(needle)
                    || entry.latex.to_lowercase().contains(needle)
                    || entry.description.to_lowercase().contains(needle);
                if !matched {
                    continue;
                }
            }
            entries.push(entry);
        }
        Ok(entries)
    }

    /// Lists formulas for `account_scope`, seeding FördeRacer engineering defaults on first access.
    pub fn list_formulas(
        &self,
        account_scope: &str,
        category: Option<&str>,
        query: Option<&str>,
    ) -> Result<Vec<FormulaEntry>> {
        let mut conn = self
            .conn
            .lock()
            .map_err(|_| FrError::Other("DocsStore mutex poisoned".into()))?;
        let tx = conn.transaction().map_err(sqlite_err)?;
        Self::seed_formulas_if_needed(&tx, account_scope)?;
        let entries = Self::query_formulas_locked(&tx, account_scope, category, query)?;
        tx.commit().map_err(sqlite_err)?;
        Ok(entries)
    }

    /// Creates or updates a formula entry for `account_scope`.
    pub fn upsert_formula(
        &self,
        account_scope: &str,
        req: UpsertFormulaRequest,
    ) -> Result<FormulaEntry> {
        let name = req.name.trim().to_owned();
        if name.is_empty() || name.chars().count() > 120 {
            return Err(FrError::InvalidInput(
                "Formula name must be between 1 and 120 characters.".into(),
            ));
        }
        let category_raw = req.category.trim();
        let category = if category_raw.is_empty() {
            "Custom".to_owned()
        } else if category_raw.chars().count() > 60 {
            return Err(FrError::InvalidInput(
                "Formula category must be at most 60 characters.".into(),
            ));
        } else {
            category_raw.to_owned()
        };
        let latex = req.latex.trim().to_owned();
        if latex.is_empty() || latex.chars().count() > 4000 {
            return Err(FrError::InvalidInput(
                "LaTeX expression must be between 1 and 4000 characters.".into(),
            ));
        }
        let description = req.description.trim().to_owned();
        if description.chars().count() > 500 {
            return Err(FrError::InvalidInput(
                "Formula description must be at most 500 characters.".into(),
            ));
        }

        let id = req
            .id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 100)
            .map(str::to_owned)
            .unwrap_or_else(|| format!("usr-{}", Uuid::new_v4()));

        let mut conn = self
            .conn
            .lock()
            .map_err(|_| FrError::Other("DocsStore mutex poisoned".into()))?;
        let tx = conn.transaction().map_err(sqlite_err)?;
        Self::seed_formulas_if_needed(&tx, account_scope)?;

        let existing_builtin: Option<i64> = tx
            .query_row(
                "SELECT is_builtin FROM formula_entries WHERE account_scope = ?1 AND id = ?2",
                params![account_scope, id],
                |row| row.get(0),
            )
            .optional()
            .map_err(sqlite_err)?;
        let is_builtin = existing_builtin.unwrap_or(0) != 0;

        let now = Utc::now();
        let now_str = now.to_rfc3339();
        tx.execute(
            "INSERT INTO formula_entries
             (account_scope, id, name, category, latex, description, is_builtin, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(account_scope, id) DO UPDATE SET
                name = excluded.name,
                category = excluded.category,
                latex = excluded.latex,
                description = excluded.description,
                updated_at = excluded.updated_at",
            params![
                account_scope,
                id,
                name,
                category,
                latex,
                description,
                i64::from(is_builtin),
                now_str
            ],
        )
        .map_err(sqlite_err)?;
        tx.commit().map_err(sqlite_err)?;

        Ok(FormulaEntry {
            id,
            name,
            category,
            latex,
            description,
            is_builtin,
            updated_at: now,
        })
    }

    /// Deletes a formula entry by `id` strictly within `account_scope`.
    pub fn delete_formula(&self, account_scope: &str, id: &str) -> Result<bool> {
        let trimmed = id.trim();
        if trimmed.is_empty() {
            return Ok(false);
        }
        let mut conn = self
            .conn
            .lock()
            .map_err(|_| FrError::Other("DocsStore mutex poisoned".into()))?;
        let tx = conn.transaction().map_err(sqlite_err)?;
        Self::seed_formulas_if_needed(&tx, account_scope)?;
        let affected = tx
            .execute(
                "DELETE FROM formula_entries WHERE account_scope = ?1 AND id = ?2",
                params![account_scope, trimmed],
            )
            .map_err(sqlite_err)?;
        tx.commit().map_err(sqlite_err)?;
        Ok(affected > 0)
    }

    /// Merges a JSON array (or `{ "formulas": [...] }` object) into `account_scope`,
    /// skipping invalid items and exact `(category, name, latex)` duplicates.
    pub fn import_formulas_json(
        &self,
        account_scope: &str,
        json_text: &str,
    ) -> Result<ImportFormulasResult> {
        if json_text.len() > MAX_FORMULA_IMPORT_BYTES {
            return Err(FrError::InvalidInput(
                "Formula import file exceeds the 1 MiB limit.".into(),
            ));
        }

        #[derive(Deserialize)]
        struct RawFormulaItem {
            name: Option<String>,
            category: Option<String>,
            latex: Option<String>,
            description: Option<String>,
        }

        #[derive(Deserialize)]
        #[serde(untagged)]
        enum ImportPayload {
            List(Vec<serde_json::Value>),
            Wrapped { formulas: Vec<serde_json::Value> },
        }

        let payload: ImportPayload = serde_json::from_str(json_text)
            .map_err(|err| FrError::InvalidInput(format!("Invalid formula library JSON: {err}")))?;
        let items = match payload {
            ImportPayload::List(v) => v,
            ImportPayload::Wrapped { formulas } => formulas,
        };
        if items.len() > MAX_FORMULA_IMPORT_COUNT {
            return Err(FrError::InvalidInput(format!(
                "Formula import supports at most {MAX_FORMULA_IMPORT_COUNT} entries at once."
            )));
        }

        let mut conn = self
            .conn
            .lock()
            .map_err(|_| FrError::Other("DocsStore mutex poisoned".into()))?;
        let tx = conn.transaction().map_err(sqlite_err)?;
        Self::seed_formulas_if_needed(&tx, account_scope)?;

        let existing = Self::query_formulas_locked(&tx, account_scope, None, None)?;
        let mut seen: HashSet<(String, String, String)> = existing
            .iter()
            .map(|e| {
                (
                    e.category.to_lowercase(),
                    e.name.to_lowercase(),
                    e.latex.trim().to_owned(),
                )
            })
            .collect();

        let mut imported_count = 0u32;
        let mut skipped_count = 0u32;
        let now_str = Utc::now().to_rfc3339();

        for raw_item in items {
            let Ok(item) = serde_json::from_value::<RawFormulaItem>(raw_item) else {
                skipped_count += 1;
                continue;
            };
            let name = item.name.as_deref().map(str::trim).unwrap_or("");
            let latex = item.latex.as_deref().map(str::trim).unwrap_or("");
            let category = item
                .category
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("Custom");
            let description = item.description.as_deref().map(str::trim).unwrap_or("");

            if name.is_empty()
                || name.chars().count() > 120
                || latex.is_empty()
                || latex.chars().count() > 4000
                || category.chars().count() > 60
                || description.chars().count() > 500
            {
                skipped_count += 1;
                continue;
            }

            let dedupe_key = (
                category.to_lowercase(),
                name.to_lowercase(),
                latex.to_owned(),
            );
            if !seen.insert(dedupe_key) {
                skipped_count += 1;
                continue;
            }

            let id = format!("imp-{}", Uuid::new_v4());
            tx.execute(
                "INSERT INTO formula_entries
                 (account_scope, id, name, category, latex, description, is_builtin, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7)",
                params![
                    account_scope,
                    id,
                    name,
                    category,
                    latex,
                    description,
                    now_str
                ],
            )
            .map_err(sqlite_err)?;
            imported_count += 1;
        }

        let formulas = Self::query_formulas_locked(&tx, account_scope, None, None)?;
        tx.commit().map_err(sqlite_err)?;

        Ok(ImportFormulasResult {
            imported_count,
            skipped_count,
            formulas,
        })
    }
}

const DEFAULT_SEED_FORMULAS: &[(&str, &str, &str, &str, &str)] = &[
    // Mathematics
    (
        "builtin-math-quadratic",
        "Mathematics",
        "Quadratic Formula",
        r"x = \frac{-b \pm \sqrt{b^2 - 4ac}}{2a}",
        "Roots of ax^2 + bx + c = 0",
    ),
    (
        "builtin-math-integral",
        "Mathematics",
        "Definite Integral",
        r"\int_{a}^{b} f(x)\,dx = F(b) - F(a)",
        "Fundamental theorem of calculus",
    ),
    (
        "builtin-math-euler",
        "Mathematics",
        "Euler's Identity",
        r"e^{i\pi} + 1 = 0",
        "Complex exponential identity",
    ),
    (
        "builtin-math-stddev",
        "Mathematics",
        "Sample Standard Deviation",
        r"s = \sqrt{\frac{1}{N - 1} \sum_{i=1}^{N} (x_i - \bar{x})^2}",
        "Dispersion across N measurements",
    ),
    // Physics
    (
        "builtin-phys-newton2",
        "Physics",
        "Newton's Second Law",
        r"\vec{F} = m \vec{a}",
        "Force, mass, and acceleration",
    ),
    (
        "builtin-phys-kinetic",
        "Physics",
        "Kinetic Energy",
        r"E_k = \frac{1}{2} m v^2",
        "Translational kinetic energy",
    ),
    (
        "builtin-phys-ohm",
        "Physics",
        "Ohm's Law & Power",
        r"V = I R, \quad P = V I = I^2 R",
        "DC circuit voltage, current, and dissipation",
    ),
    (
        "builtin-phys-fourier",
        "Physics",
        "Heat Conduction (Fourier)",
        r"\dot{Q} = -k A \frac{\Delta T}{\Delta x}",
        "Steady-state conductive heat transfer",
    ),
    // Mechanics
    (
        "builtin-mech-bending",
        "Mechanics",
        "Bending Stress",
        r"\sigma = \frac{M y}{I}",
        "Normal stress in a beam under bending moment M",
    ),
    (
        "builtin-mech-torque-power",
        "Mechanics",
        "Rotational Power & Torque",
        r"P = T \omega = \frac{2\pi n T}{60}",
        "Drivetrain power from torque T and speed n (RPM)",
    ),
    (
        "builtin-mech-centripetal",
        "Mechanics",
        "Lateral Cornering Force",
        r"F_y = \frac{m v^2}{R}",
        "Centripetal cornering force at radius R",
    ),
    (
        "builtin-mech-weight-transfer",
        "Mechanics",
        "Longitudinal Weight Transfer",
        r"\Delta F_z = \frac{m \, a_x \, h_{\text{CG}}}{L}",
        "Axle load shift under braking or acceleration",
    ),
    // Fluid Mechanics
    (
        "builtin-fluid-reynolds",
        "Fluid Mechanics",
        "Reynolds Number",
        r"\mathrm{Re} = \frac{\rho v L}{\mu}",
        "Ratio of inertial to viscous flow forces",
    ),
    (
        "builtin-fluid-downforce",
        "Fluid Mechanics",
        "Aerodynamic Downforce",
        r"F_L = \frac{1}{2} \rho v^2 C_L A",
        "Vertical aerodynamic load for wing/undertray",
    ),
    (
        "builtin-fluid-drag",
        "Fluid Mechanics",
        "Aerodynamic Drag",
        r"F_D = \frac{1}{2} \rho v^2 C_D A",
        "Aerodynamic drag force at velocity v",
    ),
    (
        "builtin-fluid-bernoulli",
        "Fluid Mechanics",
        "Bernoulli's Equation",
        r"p + \frac{1}{2}\rho v^2 + \rho g z = \text{const.}",
        "Incompressible inviscid streamline energy conservation",
    ),
    // Engineering
    (
        "builtin-eng-pack-energy",
        "Engineering",
        "Accumulator Pack Energy",
        r"E_{\text{pack}} = N_s V_{\text{cell}} \cdot N_p C_{\text{cell}}",
        "Series/parallel HV battery pack energy (Wh)",
    ),
    (
        "builtin-eng-safety-factor",
        "Engineering",
        "Factor of Safety",
        r"\mathrm{SF} = \frac{\sigma_{\text{yield}}}{\sigma_{\max}}",
        "Structural margin against material yield",
    ),
    (
        "builtin-eng-gear-ratio",
        "Engineering",
        "Wheel Torque via Gear Ratio",
        r"T_{\text{wheel}} = T_{\text{motor}} \cdot i_{\text{gear}} \cdot \eta_{\text{drive}}",
        "Effective wheel torque including drivetrain efficiency",
    ),
];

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

    /// Lists built-in starter templates plus any Markdown templates inside `templates_folder`.
    pub async fn list_templates(
        &self,
        templates_folder: Option<&str>,
    ) -> Result<Vec<DocTemplateItem>> {
        let mut templates = builtin_doc_templates();

        if let Some(raw_folder) = templates_folder.map(str::trim).filter(|s| !s.is_empty()) {
            let folder = CloudPath::parse(raw_folder)?;
            match self.storage.list(&folder).await {
                Ok(entries) => {
                    let mut md_entries: Vec<_> = entries
                        .into_iter()
                        .filter(|e| {
                            e.kind == FileKind::File
                                && is_markdown_filename(&e.name)
                                && e.size <= MAX_TEMPLATE_FILE_BYTES
                        })
                        .collect();
                    md_entries.sort_by(|a, b| {
                        a.name
                            .to_ascii_lowercase()
                            .cmp(&b.name.to_ascii_lowercase())
                    });

                    for entry in md_entries.into_iter().take(MAX_CLOUD_TEMPLATES) {
                        // Fetch at most `MAX_TEMPLATE_FILE_BYTES + 1` bytes using a bounded range
                        // request so a stale or zero PROPFIND size can never buffer a huge file.
                        if let Ok(bytes) = self
                            .storage
                            .read_range(&entry.path, 0, Some(MAX_TEMPLATE_FILE_BYTES))
                            .await
                            && bytes.len() as u64 <= MAX_TEMPLATE_FILE_BYTES
                            && let Ok(content) = String::from_utf8(bytes.to_vec())
                        {
                            let display_name = strip_markdown_extension(&entry.name);
                            templates.push(DocTemplateItem {
                                id: format!("cloud:{}", entry.path.as_str()),
                                name: display_name,
                                description: format!("Team template from {}", entry.path.as_str()),
                                category: "Team".into(),
                                source: "nextcloud".into(),
                                cloud_path: Some(entry.path),
                                content,
                            });
                        }
                    }
                }
                Err(FrError::NotFound(_)) => {
                    // Configured templates folder not yet created on Nextcloud — return built-ins cleanly.
                }
                Err(err) => return Err(err),
            }
        }

        Ok(templates)
    }

    /// Creates a new Markdown document at `target_path` from `template_content`,
    /// substituting `{{title}}` and `{{date}}` in a single pass and refusing to clobber
    /// any existing file.
    pub async fn create_from_template(
        &self,
        target_path: &str,
        template_content: &str,
        title: &str,
    ) -> Result<CloudPath> {
        let dest = CloudPath::parse(target_path)?;
        let file_name = dest.file_name().ok_or_else(|| {
            FrError::InvalidInput("Target path must include a Markdown file name.".into())
        })?;
        if !is_markdown_filename(file_name) {
            return Err(FrError::InvalidInput(
                "Template documents must use a .md or .markdown extension.".into(),
            ));
        }

        if let Some(parent) = dest.parent()
            && parent.as_str() != "/"
        {
            self.ensure_dir_recursive(&parent).await?;
        }

        let effective_title = {
            let trimmed = title.trim();
            if trimmed.is_empty() {
                strip_markdown_extension(file_name)
            } else {
                trimmed.to_owned()
            }
        };
        let date_str = Utc::now().format("%Y-%m-%d").to_string();
        let rendered = render_template_content(template_content, &effective_title, &date_str);

        self.storage
            .create_new(&dest, Bytes::from(rendered.into_bytes()))
            .await
            .map_err(|err| match err {
                FrError::AlreadyExists(_) => FrError::AlreadyExists(format!(
                    "A document already exists at '{}'. Choose a different file name.",
                    dest.as_str()
                )),
                other => other,
            })?;
        Ok(dest)
    }

    /// Ensures every directory prefix of `dir` exists on the storage backend.
    async fn ensure_dir_recursive(&self, dir: &CloudPath) -> Result<()> {
        let mut ancestors = Vec::new();
        let mut cur = dir.clone();
        while cur.as_str() != "/" {
            ancestors.push(cur.clone());
            match cur.parent() {
                Some(p) => cur = p,
                None => break,
            }
        }
        ancestors.reverse();
        for folder in ancestors {
            match self.storage.mkdir(&folder).await {
                Ok(()) | Err(FrError::AlreadyExists(_)) => {}
                Err(err) => return Err(err),
            }
        }
        Ok(())
    }

    /// Uploads a raster image asset into `<doc_parent>/assets/` with a sanitized,
    /// collision-safe filename and returns `(uploaded_cloud_path, relative_markdown_path)`.
    pub async fn upload_doc_asset_with_path(
        &self,
        doc_path: &str,
        file_name: &str,
        bytes: Bytes,
    ) -> Result<(CloudPath, String)> {
        if bytes.is_empty() {
            return Err(FrError::InvalidInput(
                "Image asset payload is empty.".into(),
            ));
        }
        if bytes.len() > MAX_DOC_ASSET_BYTES {
            return Err(FrError::InvalidInput(
                "Image asset exceeds the 15 MiB maximum size.".into(),
            ));
        }

        let doc = CloudPath::parse(doc_path)?;
        let parent = doc.parent().unwrap_or_else(CloudPath::root);
        let assets_dir = parent.join("assets")?;

        let (stem, ext) = sanitize_asset_filename(file_name)?;
        self.ensure_dir_recursive(&assets_dir).await?;

        // Allocate a fresh 8-hex random suffix (`{stem}-{8hex}.{ext}`) and write with `create_new`
        // to greatly reduce cross-client filename collisions (e.g., concurrent `image.png` pastes)
        // and retry with a fresh suffix if the backend reports `AlreadyExists`.
        for _ in 0..8 {
            let short_id = &Uuid::new_v4().simple().to_string()[..8];
            let candidate_name = format!("{stem}-{short_id}.{ext}");
            let dest = assets_dir.join(&candidate_name)?;
            match self.storage.create_new(&dest, bytes.clone()).await {
                Ok(_) => return Ok((dest, format!("./assets/{candidate_name}"))),
                Err(FrError::AlreadyExists(_)) => continue,
                Err(err) => return Err(err),
            }
        }

        Err(FrError::AlreadyExists(format!(
            "Could not allocate a unique asset filename for '{stem}.{ext}' in '{}'.",
            assets_dir.as_str()
        )))
    }

    /// Uploads a raster image asset into `<doc_parent>/assets/` with a sanitized,
    /// collision-safe filename and returns its relative Markdown path (`./assets/<file>`).
    pub async fn upload_doc_asset(
        &self,
        doc_path: &str,
        file_name: &str,
        bytes: Bytes,
    ) -> Result<String> {
        let (_cloud_path, rel) = self
            .upload_doc_asset_with_path(doc_path, file_name, bytes)
            .await?;
        Ok(rel)
    }

    /// Creates a new Markdown note at `target_path` with verbatim `content` (without template
    /// substitution), refusing to clobber any existing file.
    pub async fn create_note_raw(&self, target_path: &str, content: &str) -> Result<CloudPath> {
        let dest = CloudPath::parse(target_path)?;
        let file_name = dest.file_name().ok_or_else(|| {
            FrError::InvalidInput("Target path must include a Markdown file name.".into())
        })?;
        if !is_markdown_filename(file_name) {
            return Err(FrError::InvalidInput(
                "Markdown documents must use a .md or .markdown extension.".into(),
            ));
        }

        if let Some(parent) = dest.parent()
            && parent.as_str() != "/"
        {
            self.ensure_dir_recursive(&parent).await?;
        }

        self.storage
            .create_new(&dest, Bytes::from(content.as_bytes().to_vec()))
            .await
            .map_err(|err| match err {
                FrError::AlreadyExists(_) => FrError::AlreadyExists(format!(
                    "A document already exists at '{}'. Choose a different file name.",
                    dest.as_str()
                )),
                other => other,
            })?;
        Ok(dest)
    }

    /// Exports a rendered Markdown document as a self-contained standalone `.html` file
    /// beside `doc_path` on Nextcloud (e.g., `/Docs/spec.md` -> `/Docs/spec.html`).
    /// Refuses to clobber an existing `.html` file unless `overwrite` is explicitly `true`.
    pub async fn export_doc_html_to_cloud(
        &self,
        doc_path: &str,
        title: &str,
        rendered_body_html: &str,
        theme: &str,
        toc: &[ExportTocItem],
        overwrite: bool,
    ) -> Result<CloudPath> {
        let src = CloudPath::parse(doc_path)?;
        let src_name = src.file_name().ok_or_else(|| {
            FrError::InvalidInput("Source document path must point to a Markdown file.".into())
        })?;
        if !is_markdown_filename(src_name) {
            return Err(FrError::InvalidInput(
                "Standalone HTML export requires a .md or .markdown source path.".into(),
            ));
        }

        // Verify the source document still exists before writing a sibling `.html` so a
        // concurrent rename/move/delete cannot leave behind an orphaned stale export.
        match self.storage.stat(&src).await {
            Ok(meta) if meta.kind == FileKind::File => {}
            Ok(_) | Err(FrError::NotFound(_)) => {
                return Err(FrError::NotFound(format!(
                    "Source document '{}' no longer exists (it may have been renamed or deleted).",
                    src.as_str()
                )));
            }
            Err(err) => return Err(err),
        }

        let html_file_name = format!("{}.html", strip_markdown_extension(src_name));
        let parent = src.parent().unwrap_or_else(CloudPath::root);
        let dest = parent.join(&html_file_name)?;

        let effective_title = {
            let trimmed = title.trim();
            if trimmed.is_empty() {
                strip_markdown_extension(src_name)
            } else {
                trimmed.to_owned()
            }
        };

        let standalone = build_standalone_html(&effective_title, rendered_body_html, theme, toc)?;
        let bytes = Bytes::from(standalone.into_bytes());

        // Never call `ensure_dir_recursive(&parent)` here: since `src` must already exist,
        // `parent` already exists unless the folder was renamed/moved concurrently, in which
        // case writing must fail rather than recreating the old folder. Never issue an
        // unconditional post-write `delete` without ETag protection either, so another client's
        // concurrent edits to `dest` can never be destroyed.
        if overwrite {
            match self.storage.stat(&dest).await {
                Ok(meta) => {
                    self.storage.write(&dest, bytes, meta.etag.as_ref()).await?;
                }
                Err(FrError::NotFound(_)) => {
                    match self.storage.create_new(&dest, bytes.clone()).await {
                        Ok(_) => {}
                        Err(FrError::AlreadyExists(_)) => {
                            let meta = self.storage.stat(&dest).await?;
                            self.storage.write(&dest, bytes, meta.etag.as_ref()).await?;
                        }
                        Err(err) => return Err(err),
                    }
                }
                Err(err) => return Err(err),
            }
        } else {
            self.storage
                .create_new(&dest, bytes)
                .await
                .map_err(|err| match err {
                    FrError::AlreadyExists(_) => FrError::AlreadyExists(format!(
                        "An exported HTML file already exists at '{}'. Enable overwrite to replace it.",
                        dest.as_str()
                    )),
                    other => other,
                })?;
        }

        Ok(dest)
    }
}

fn escape_html(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_loopback() || v4.is_unspecified(),
        IpAddr::V6(v6) => {
            v6.is_loopback()
                || v6.is_unspecified()
                || v6
                    .to_ipv4_mapped()
                    .or_else(|| v6.to_ipv4())
                    .is_some_and(|v4| v4.is_loopback() || v4.is_unspecified())
        }
    }
}

fn is_blocked_export_host(host: Option<Host<&str>>) -> bool {
    match host {
        None => true,
        Some(Host::Domain(domain)) => {
            let normalized = domain.trim_end_matches('.').to_ascii_lowercase();
            if normalized.is_empty()
                || normalized == "localhost"
                || normalized.ends_with(".localhost")
            {
                return true;
            }
            normalized.parse::<IpAddr>().is_ok_and(is_blocked_ip)
        }
        Some(Host::Ipv4(v4)) => is_blocked_ip(IpAddr::V4(v4)),
        Some(Host::Ipv6(v6)) => is_blocked_ip(IpAddr::V6(v6)),
    }
}

fn is_safe_export_url(raw: &str, allow_mailto: bool) -> bool {
    let trimmed = raw.trim_matches(|c: char| c <= '\u{20}');
    if trimmed.is_empty() {
        return false;
    }
    if let Ok(parsed) = Url::parse(trimmed) {
        return match parsed.scheme() {
            "mailto" => allow_mailto,
            "http" | "https" => !is_blocked_export_host(parsed.host()),
            _ => false,
        };
    }

    // Relative references must stay strictly on the synthetic same-origin base under WHATWG URL
    // resolution, rejecting browser-equivalent network-path references such as `//host`, `/\host`,
    // `\/host`, or tab/newline-obfuscated prefixes.
    let stripped_tabs: String = trimmed
        .chars()
        .filter(|&c| !matches!(c, '\t' | '\r' | '\n'))
        .collect();
    if stripped_tabs.is_empty()
        || stripped_tabs.starts_with('\\')
        || stripped_tabs.starts_with("//")
        || stripped_tabs.starts_with("/\\")
    {
        return false;
    }

    static EXPORT_DUMMY_BASE: OnceLock<Url> = OnceLock::new();
    let base = EXPORT_DUMMY_BASE
        .get_or_init(|| Url::parse("https://export.invalid/doc/page.html").expect("dummy base"));
    let Ok(resolved) = base.join(trimmed) else {
        return false;
    };
    resolved.scheme() == "https"
        && resolved.host_str() == Some("export.invalid")
        && resolved.port().is_none()
        && resolved.username().is_empty()
        && resolved.password().is_none()
}

fn is_safe_svg_fragment_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.eq_ignore_ascii_case("none") {
        return true;
    }
    let Some(inner) = trimmed
        .strip_prefix("url(")
        .and_then(|s| s.strip_suffix(')'))
    else {
        return false;
    };
    let inner = inner.trim();
    let inner = if let Some(s) = inner.strip_prefix('"').and_then(|s| s.strip_suffix('"')) {
        s
    } else if let Some(s) = inner.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')) {
        s
    } else {
        inner
    };
    let Some(frag) = inner.strip_prefix('#') else {
        return false;
    };
    !frag.is_empty()
        && frag
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | ':'))
}

fn is_safe_svg_color(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 96 || trimmed.contains('\\') {
        return false;
    }
    // Hex color: #rgb, #rgba, #rrggbb, #rrggbbaa
    if let Some(hex) = trimmed.strip_prefix('#') {
        return matches!(hex.len(), 3 | 4 | 6 | 8) && hex.chars().all(|c| c.is_ascii_hexdigit());
    }
    // Named color or CSS paint keyword (e.g. none, transparent, currentColor, steelblue)
    if trimmed.len() <= 32 && trimmed.chars().all(|c| c.is_ascii_alphabetic() || c == '-') {
        return true;
    }
    // Standard color functions: rgb(...), rgba(...), hsl(...), hsla(...)
    let lower = trimmed.to_ascii_lowercase();
    for prefix in ["rgb(", "rgba(", "hsl(", "hsla("] {
        if let Some(inner) = lower.strip_prefix(prefix).and_then(|s| s.strip_suffix(')')) {
            return !inner.is_empty()
                && inner.chars().all(|c| {
                    c.is_ascii_digit()
                        || matches!(
                            c,
                            ' ' | ','
                                | '.'
                                | '%'
                                | '/'
                                | '+'
                                | '-'
                                | 'd'
                                | 'e'
                                | 'g'
                                | 'r'
                                | 'a'
                                | 't'
                                | 'u'
                                | 'n'
                        )
                });
        }
    }
    false
}

fn is_safe_svg_paint(raw: &str) -> bool {
    is_safe_svg_color(raw) || is_safe_svg_fragment_url(raw)
}

/// Sanitizes arbitrary body HTML at the Rust export trust boundary using `ammonia` (html5ever).
///
/// Strips `<script>`, `<style>`, `<iframe>`, `<object>`, `<button>`, `<form>`, `<foreignObject>`,
/// all inline `style` attributes, all `on*` event handlers, unsafe protocols, and loopback
/// (`127.*` / `localhost` / `::1` / `0.0.0.0`) URLs from both `href` and `src`.
/// Preserves GFM Markdown HTML, KaTeX MathML, and safe Mermaid SVG primitives.
pub fn sanitize_export_body_html(raw_html: &str) -> String {
    let mut builder = ammonia::Builder::default();

    let extra_tags = [
        "section",
        "nav",
        "article",
        "figure",
        "figcaption",
        "input",
        // KaTeX MathML
        "math",
        "semantics",
        "mrow",
        "mi",
        "mn",
        "mo",
        "ms",
        "mtext",
        "mspace",
        "msqrt",
        "mroot",
        "mfrac",
        "msup",
        "msub",
        "msubsup",
        "mover",
        "munder",
        "munderover",
        "mtable",
        "mtr",
        "mtd",
        "mstyle",
        "mpadded",
        "mphantom",
        "menclose",
        "annotation",
        // Safe Mermaid SVG primitives (no foreignObject, script, style, use, image, animate)
        "svg",
        "g",
        "path",
        "rect",
        "circle",
        "ellipse",
        "line",
        "polyline",
        "polygon",
        "text",
        "tspan",
        "defs",
        "marker",
        "linearGradient",
        "lineargradient",
        "radialGradient",
        "radialgradient",
        "stop",
        "clipPath",
        "clippath",
        "title",
        "desc",
    ];
    builder.add_tags(extra_tags);
    builder.add_clean_content_tags([
        "script",
        "style",
        "foreignObject",
        "foreignobject",
        "iframe",
        "object",
    ]);

    let generic_attrs = ["id", "class", "title", "aria-label", "aria-hidden", "role"];
    builder.add_generic_attributes(generic_attrs);

    let mut tag_attrs: HashMap<&str, HashSet<&str>> = HashMap::new();
    tag_attrs.insert("a", HashSet::from(["href", "target"]));
    tag_attrs.insert("img", HashSet::from(["src", "alt", "width", "height"]));
    tag_attrs.insert("input", HashSet::from(["type", "checked", "disabled"]));
    tag_attrs.insert("th", HashSet::from(["align", "colspan", "rowspan"]));
    tag_attrs.insert("td", HashSet::from(["align", "colspan", "rowspan"]));
    tag_attrs.insert("ol", HashSet::from(["start"]));
    tag_attrs.insert("math", HashSet::from(["display", "xmlns"]));
    tag_attrs.insert("annotation", HashSet::from(["encoding"]));
    tag_attrs.insert(
        "mo",
        HashSet::from([
            "stretchy",
            "fence",
            "separator",
            "lspace",
            "rspace",
            "movablelimits",
        ]),
    );
    tag_attrs.insert("mspace", HashSet::from(["width", "height", "depth"]));
    tag_attrs.insert("mfrac", HashSet::from(["linethickness"]));
    tag_attrs.insert("mstyle", HashSet::from(["mathvariant", "displaystyle"]));

    // html5ever normalizes SVG attribute names to their SVG case (e.g. viewBox, markerWidth, refX).
    let svg_common = [
        "viewBox",
        "viewbox",
        "width",
        "height",
        "x",
        "y",
        "x1",
        "y1",
        "x2",
        "y2",
        "cx",
        "cy",
        "r",
        "rx",
        "ry",
        "d",
        "points",
        "transform",
        "fill",
        "fill-opacity",
        "fill-rule",
        "stroke",
        "stroke-width",
        "stroke-dasharray",
        "stroke-linecap",
        "stroke-linejoin",
        "stroke-miterlimit",
        "stroke-opacity",
        "opacity",
        "text-anchor",
        "dominant-baseline",
        "alignment-baseline",
        "dx",
        "dy",
        "font-size",
        "font-weight",
        "font-family",
        "letter-spacing",
        "word-spacing",
        "preserveAspectRatio",
        "preserveaspectratio",
        "xmlns",
        "markerWidth",
        "markerwidth",
        "markerHeight",
        "markerheight",
        "refX",
        "refx",
        "refY",
        "refy",
        "orient",
        "markerUnits",
        "markerunits",
        "marker-end",
        "marker-start",
        "marker-mid",
        "clip-path",
        "clip-rule",
        "clipPathUnits",
        "gradientUnits",
        "gradientTransform",
        "spreadMethod",
        "textLength",
        "lengthAdjust",
        "vector-effect",
        "shape-rendering",
        "offset",
        "stop-color",
        "stop-opacity",
    ];
    for svg_tag in [
        "svg",
        "g",
        "path",
        "rect",
        "circle",
        "ellipse",
        "line",
        "polyline",
        "polygon",
        "text",
        "tspan",
        "defs",
        "marker",
        "linearGradient",
        "lineargradient",
        "radialGradient",
        "radialgradient",
        "stop",
        "clipPath",
        "clippath",
    ] {
        tag_attrs.insert(svg_tag, svg_common.into_iter().collect());
    }
    builder.tag_attributes(tag_attrs);

    builder.url_schemes(HashSet::from(["http", "https", "mailto"]));
    builder.url_relative(UrlRelative::PassThrough);
    builder.attribute_filter(|element, attribute, value| {
        if attribute.eq_ignore_ascii_case("style") {
            return None;
        }
        if attribute.eq_ignore_ascii_case("href") {
            return is_safe_export_url(value, true).then_some(Cow::Borrowed(value));
        }
        if attribute.eq_ignore_ascii_case("src") {
            return is_safe_export_url(value, false).then_some(Cow::Borrowed(value));
        }
        if element == "input" {
            if attribute == "type" {
                return value
                    .eq_ignore_ascii_case("checkbox")
                    .then_some(Cow::Borrowed("checkbox"));
            }
            if attribute == "disabled" {
                return Some(Cow::Borrowed(""));
            }
        }
        if matches!(
            attribute,
            "marker-end" | "marker-start" | "marker-mid" | "clip-path"
        ) {
            return is_safe_svg_fragment_url(value).then_some(Cow::Borrowed(value));
        }
        if attribute == "fill" || attribute == "stroke" {
            return is_safe_svg_paint(value).then_some(Cow::Borrowed(value));
        }
        if attribute == "stop-color" {
            return is_safe_svg_color(value).then_some(Cow::Borrowed(value));
        }
        Some(Cow::Borrowed(value))
    });

    builder.clean(raw_html).to_string()
}

/// Builds a self-contained, print-ready standalone `.html` document matching
/// FR Universal App's light/dark design tokens, with server-side `ammonia` HTML
/// sanitization and strict CSP headers.
pub fn build_standalone_html(
    title: &str,
    rendered_body_html: &str,
    theme: &str,
    toc: &[ExportTocItem],
) -> Result<String> {
    if rendered_body_html.len() > MAX_EXPORT_HTML_BYTES {
        return Err(FrError::InvalidInput(
            "Rendered HTML export exceeds the 10 MiB limit.".into(),
        ));
    }

    let safe_body_html = sanitize_export_body_html(rendered_body_html);

    let safe_title = {
        let trimmed = title.trim();
        escape_html(if trimmed.is_empty() {
            "Document"
        } else {
            trimmed
        })
    };
    let dark_mode = theme.trim().eq_ignore_ascii_case("dark");
    let html_class = if dark_mode { " class=\"dark\"" } else { "" };

    let valid_toc: Vec<(u32, String, String)> = toc
        .iter()
        .filter_map(|item| {
            let safe_slug = escape_html(item.slug.trim());
            let safe_text = escape_html(item.text.trim());
            if safe_slug.is_empty() || safe_text.is_empty() {
                return None;
            }
            let level = item.level.clamp(1, 6);
            let indent_px = u32::from(level - 1) * 12;
            Some((indent_px, safe_slug, safe_text))
        })
        .take(200)
        .collect();

    let mut toc_html = String::new();
    if !valid_toc.is_empty() {
        toc_html.push_str("<nav class=\"fr-export-toc\" aria-label=\"Table of contents\">");
        toc_html.push_str("<div class=\"fr-export-toc-title\">Contents</div><ul>");
        for (indent_px, safe_slug, safe_text) in valid_toc {
            toc_html.push_str(&format!(
                "<li style=\"padding-left:{indent_px}px\"><a href=\"#{safe_slug}\">{safe_text}</a></li>"
            ));
        }
        toc_html.push_str("</ul></nav>");
    }

    let doc = format!(
        r#"<!DOCTYPE html>
<html lang="en"{html_class}>
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; img-src 'self' https: http: data:; style-src 'unsafe-inline'; font-src data:;">
<title>{safe_title}</title>
<style>
:root {{
  color-scheme: light;
  --bg-app: #f3f4f6;
  --bg-sidebar: #f7f8fa;
  --bg-surface: #ffffff;
  --border-hairline: rgba(15, 17, 21, 0.09);
  --text-primary: #141518;
  --text-secondary: #4a4e58;
  --text-muted: #5f6470;
  --accent: #5562cc;
  --accent-text: #4754bc;
  --accent-soft: rgba(85, 98, 204, 0.12);
  --status-positive-text: #136c2e;
  --status-danger-text: #b61d28;
  --chart-2: #2e7d8a;
  --chart-4: #8a6d3b;
  --chart-5: #7b5b7a;
}}
html.dark {{
  color-scheme: dark;
  --bg-app: #0e0f12;
  --bg-sidebar: #121317;
  --bg-surface: #16181d;
  --border-hairline: rgba(255, 255, 255, 0.08);
  --text-primary: #eceef2;
  --text-secondary: #a4a9b5;
  --text-muted: #8e94a3;
  --accent: #5e6ad2;
  --accent-text: #8b96f0;
  --accent-soft: rgba(94, 106, 210, 0.14);
  --status-positive-text: #3fb950;
  --status-danger-text: #f06a63;
  --chart-2: #5b9aa6;
  --chart-4: #a8906a;
  --chart-5: #9d7b9b;
}}
* {{ box-sizing: border-box; }}
body {{
  margin: 0;
  padding: 2rem 1.25rem 3.5rem;
  background: var(--bg-app);
  color: var(--text-primary);
  font-family: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  font-size: 14px;
  line-height: 1.65;
}}
.fr-export-shell {{
  max-width: 860px;
  margin: 0 auto;
  background: var(--bg-surface);
  border: 1px solid var(--border-hairline);
  border-radius: 10px;
  padding: 2rem 2.25rem;
}}
.fr-export-toc {{
  margin-bottom: 1.75rem;
  padding: 0.9rem 1rem;
  border: 1px solid var(--border-hairline);
  border-radius: 8px;
  background: var(--bg-sidebar);
}}
.fr-export-toc-title {{
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--text-muted);
  margin-bottom: 0.45rem;
}}
.fr-export-toc ul {{
  list-style: none;
  margin: 0;
  padding: 0;
}}
.fr-export-toc li {{
  margin: 0.18rem 0;
  font-size: 12.5px;
}}
.fr-export-toc a {{
  color: var(--text-secondary);
  text-decoration: none;
}}
.fr-export-toc a:hover {{
  color: var(--accent-text);
  text-decoration: underline;
}}
.fr-md-preview h1, .fr-md-preview h2, .fr-md-preview h3, .fr-md-preview h4 {{
  color: var(--text-primary);
  font-weight: 600;
  line-height: 1.3;
  margin-top: 1.5rem;
  margin-bottom: 0.6rem;
  break-after: avoid;
}}
.fr-md-preview h1 {{ font-size: 1.7rem; padding-bottom: 0.4rem; border-bottom: 1px solid var(--border-hairline); margin-top: 0; }}
.fr-md-preview h2 {{ font-size: 1.3rem; padding-bottom: 0.3rem; border-bottom: 1px solid var(--border-hairline); }}
.fr-md-preview h3 {{ font-size: 1.08rem; }}
.fr-md-preview p {{ margin: 0.65rem 0; color: var(--text-primary); }}
.fr-md-preview a {{ color: var(--accent-text); text-decoration: underline; text-underline-offset: 2px; }}
.fr-md-preview blockquote {{
  margin: 0.9rem 0;
  padding: 0.45rem 0.9rem;
  border-left: 3px solid var(--accent);
  background: var(--bg-sidebar);
  color: var(--text-secondary);
  border-radius: 0 6px 6px 0;
  break-inside: avoid;
}}
.fr-md-preview code {{
  font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 0.85em;
  background: var(--bg-sidebar);
  border: 1px solid var(--border-hairline);
  border-radius: 4px;
  padding: 0.1rem 0.32rem;
}}
.fr-md-preview pre {{
  margin: 0.9rem 0;
  padding: 0.85rem 1rem;
  border-radius: 8px;
  border: 1px solid var(--border-hairline);
  background: var(--bg-sidebar);
  overflow-x: auto;
  break-inside: avoid;
}}
.fr-md-preview pre code {{ border: none; background: transparent; padding: 0; font-size: 12.5px; line-height: 1.55; }}
.fr-md-preview table {{
  width: 100%;
  border-collapse: collapse;
  margin: 1rem 0;
  font-size: 13px;
  break-inside: avoid;
}}
.fr-md-preview th, .fr-md-preview td {{
  border: 1px solid var(--border-hairline);
  padding: 0.45rem 0.65rem;
  text-align: left;
}}
.fr-md-preview th {{ background: var(--bg-sidebar); font-weight: 600; }}
.fr-md-preview img {{ max-width: 100%; height: auto; border-radius: 6px; }}
.fr-md-preview .fr-mermaid-block {{
  margin: 1rem 0;
  padding: 0.75rem;
  border-radius: 8px;
  border: 1px solid var(--border-hairline);
  background: var(--bg-sidebar);
  display: flex;
  justify-content: center;
  overflow-x: auto;
  break-inside: avoid;
}}
.fr-md-preview .fr-mermaid-block svg {{ max-width: 100%; height: auto; font-family: "Inter", sans-serif; }}
.fr-md-preview .fr-mermaid-block svg .node rect,
.fr-md-preview .fr-mermaid-block svg .node polygon,
.fr-md-preview .fr-mermaid-block svg .node circle,
.fr-md-preview .fr-mermaid-block svg .node ellipse,
.fr-md-preview .fr-mermaid-block svg .actor,
.fr-md-preview .fr-mermaid-block svg .classGroup rect {{ fill: var(--bg-surface); stroke: var(--accent); stroke-width: 1.5px; }}
.fr-md-preview .fr-mermaid-block svg .edgePath .path,
.fr-md-preview .fr-mermaid-block svg .flowchart-link,
.fr-md-preview .fr-mermaid-block svg .relation,
.fr-md-preview .fr-mermaid-block svg .divider,
.fr-md-preview .fr-mermaid-block svg .messageLine0,
.fr-md-preview .fr-mermaid-block svg .loopLine,
.fr-md-preview .fr-mermaid-block svg .actor-line,
.fr-md-preview .fr-mermaid-block svg .classGroup line {{ stroke: var(--text-secondary); fill: none; stroke-width: 1.5px; }}
.fr-md-preview .fr-mermaid-block svg .messageLine1 {{ stroke: var(--text-secondary); fill: none; stroke-width: 1.5px; stroke-dasharray: 2, 2; }}
.fr-md-preview .fr-mermaid-block svg .dashed-line,
.fr-md-preview .fr-mermaid-block svg .edge-pattern-dashed {{ stroke-dasharray: 5, 5; }}
.fr-md-preview .fr-mermaid-block svg .dotted-line,
.fr-md-preview .fr-mermaid-block svg .edge-pattern-dotted {{ stroke-dasharray: 2, 2; }}
.fr-md-preview .fr-mermaid-block svg :where(marker path:not([fill="none"]):not([fill="transparent"]), marker polygon:not([fill="none"]):not([fill="transparent"]), marker circle:not([fill="none"]):not([fill="transparent"])),
.fr-md-preview .fr-mermaid-block svg .composition,
.fr-md-preview .fr-mermaid-block svg .dependency,
.fr-md-preview .fr-mermaid-block svg .arrowheadPath {{ fill: var(--text-secondary); stroke: var(--text-secondary); }}
.fr-md-preview .fr-mermaid-block svg marker line,
.fr-md-preview .fr-mermaid-block svg marker path[fill="none"],
.fr-md-preview .fr-mermaid-block svg marker polygon[fill="none"],
.fr-md-preview .fr-mermaid-block svg marker circle[fill="none"],
.fr-md-preview .fr-mermaid-block svg marker path[fill="transparent"],
.fr-md-preview .fr-mermaid-block svg marker polygon[fill="transparent"],
.fr-md-preview .fr-mermaid-block svg marker circle[fill="transparent"],
.fr-md-preview .fr-mermaid-block svg marker[id*="contains"] circle,
.fr-md-preview .fr-mermaid-block svg marker[id*="contains"] line,
.fr-md-preview .fr-mermaid-block svg marker[id*="aggregation"] path,
.fr-md-preview .fr-mermaid-block svg marker[id*="aggregation"] polygon,
.fr-md-preview .fr-mermaid-block svg .aggregation,
.fr-md-preview .fr-mermaid-block svg marker[id*="extension"] path,
.fr-md-preview .fr-mermaid-block svg marker[id*="extension"] polygon,
.fr-md-preview .fr-mermaid-block svg .extension,
.fr-md-preview .fr-mermaid-block svg marker[id*="lollipop"] circle,
.fr-md-preview .fr-mermaid-block svg .lollipop,
.fr-md-preview .fr-mermaid-block svg marker[id*="cross"] path,
.fr-md-preview .fr-mermaid-block svg marker.cross path,
.fr-md-preview .fr-mermaid-block svg marker[id*="stickTopArrowHead"] path,
.fr-md-preview .fr-mermaid-block svg marker[id*="stickBottomArrowHead"] path,
.fr-md-preview .fr-mermaid-block svg marker[id*="circleStart"] circle,
.fr-md-preview .fr-mermaid-block svg marker[id*="circleEnd"] circle,
.fr-md-preview .fr-mermaid-block svg marker[id*="onlyOne"] path,
.fr-md-preview .fr-mermaid-block svg marker[id*="zeroOrOne"] path,
.fr-md-preview .fr-mermaid-block svg marker[id*="zeroOrOne"] circle,
.fr-md-preview .fr-mermaid-block svg marker[id*="oneOrMore"] path,
.fr-md-preview .fr-mermaid-block svg marker[id*="zeroOrMore"] path,
.fr-md-preview .fr-mermaid-block svg marker[id*="zeroOrMore"] circle {{ fill: transparent; stroke: var(--text-secondary); stroke-width: 1.5px; }}
.fr-md-preview .fr-mermaid-block svg text {{ fill: var(--text-primary); }}
.fr-md-preview .fr-mermaid-block svg .cluster rect {{ fill: var(--bg-app); stroke: var(--border-hairline); }}
.fr-md-preview .fr-mermaid-block svg .task {{ fill: var(--accent); stroke: var(--accent-text); }}
.fr-md-preview .fr-mermaid-block svg .done0,
.fr-md-preview .fr-mermaid-block svg .done1,
.fr-md-preview .fr-mermaid-block svg .done2,
.fr-md-preview .fr-mermaid-block svg .done3 {{ fill: var(--bg-app); stroke: var(--text-muted); }}
.fr-md-preview .fr-mermaid-block svg .crit0,
.fr-md-preview .fr-mermaid-block svg .crit1,
.fr-md-preview .fr-mermaid-block svg .crit2,
.fr-md-preview .fr-mermaid-block svg .crit3 {{ fill: var(--status-danger-text); stroke: var(--status-danger-text); }}
.fr-md-preview .fr-math-block {{ margin: 0.9rem 0; text-align: center; overflow-x: auto; break-inside: avoid; }}
.fr-md-preview .katex-html {{ display: none; }}
.fr-md-preview .katex-mathml {{ display: inline-block; }}
.fr-md-preview .katex-mathml math {{ font-size: 1.05em; }}
.fr-md-preview .footnotes {{ margin-top: 1.75rem; padding-top: 0.75rem; border-top: 1px solid var(--border-hairline); font-size: 12.5px; color: var(--text-secondary); }}
.fr-md-preview .hljs-comment, .fr-md-preview .hljs-quote {{ color: var(--text-muted); font-style: italic; }}
.fr-md-preview .hljs-keyword, .fr-md-preview .hljs-selector-tag, .fr-md-preview .hljs-literal, .fr-md-preview .hljs-section {{ color: var(--accent-text); font-weight: 500; }}
.fr-md-preview .hljs-string, .fr-md-preview .hljs-attr, .fr-md-preview .hljs-addition {{ color: var(--status-positive-text); }}
.fr-md-preview .hljs-number, .fr-md-preview .hljs-built_in, .fr-md-preview .hljs-type {{ color: var(--chart-4); }}
.fr-md-preview .hljs-title, .fr-md-preview .hljs-function, .fr-md-preview .hljs-name {{ color: var(--chart-2); }}
.fr-md-preview .hljs-variable, .fr-md-preview .hljs-attribute {{ color: var(--chart-5); }}
.fr-md-preview .hljs-deletion {{ color: var(--status-danger-text); }}
@page {{ margin: 16mm; }}
@media print {{
  :root, html.dark {{
    color-scheme: light;
    --bg-app: #ffffff;
    --bg-sidebar: #f7f8fa;
    --bg-surface: #ffffff;
    --border-hairline: rgba(15, 17, 21, 0.14);
    --text-primary: #141518;
    --text-secondary: #3f434c;
    --text-muted: #5f6470;
    --accent: #4754bc;
    --accent-text: #4754bc;
    --accent-soft: rgba(85, 98, 204, 0.10);
    --status-positive-text: #136c2e;
    --status-danger-text: #b61d28;
    --chart-2: #2e7d8a;
    --chart-4: #8a6d3b;
    --chart-5: #7b5b7a;
  }}
  body {{ background: #ffffff; padding: 0; color: #141518; }}
  .fr-export-shell {{ max-width: none; border: none; border-radius: 0; padding: 0; background: #ffffff; }}
}}
</style>
</head>
<body>
<main class="fr-export-shell">
{toc_html}
<article class="fr-md-preview">
{safe_body_html}
</article>
</main>
</body>
</html>
"#
    );

    Ok(doc)
}

/// Shared storage slot type matching `fr_preview::SharedBackendSlot`.
pub type SharedStorageSlot = Arc<RwLock<Option<Arc<dyn StorageBackend>>>>;

/// Provider closure returning the currently configured Docs notebook folder paths.
pub type DocsNotebooksProvider = Arc<dyn Fn() -> Vec<String> + Send + Sync>;

fn require_storage(slot: &SharedStorageSlot) -> Result<Arc<dyn StorageBackend>> {
    let guard = slot.read().unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.as_ref().cloned().ok_or_else(|| {
        FrError::AuthRequired("Connect to Nextcloud before using Docs tools.".into())
    })
}

fn collect_markdown_paths(nodes: &[NotebookNode], out: &mut Vec<String>) {
    for node in nodes {
        match node.kind {
            NotebookNodeKind::Markdown => out.push(node.path.as_str().to_owned()),
            NotebookNodeKind::Directory => collect_markdown_paths(&node.children, out),
        }
    }
}

/// Registers the Docs module's built-in MCP Server tools (`docs_list_notebooks`,
/// `docs_list_markdown_files`, and write-gated `docs_create_note`).
pub fn register_docs_tools(
    registry: &McpToolRegistry,
    storage_slot: SharedStorageSlot,
    notebooks_provider: DocsNotebooksProvider,
) {
    registry.register(DocsListNotebooksTool(notebooks_provider.clone()));
    registry.register(DocsListMarkdownFilesTool(
        storage_slot.clone(),
        notebooks_provider,
    ));
    registry.register(DocsCreateNoteTool(storage_slot));
}

fn expect_args_object<'a>(
    args: &'a Value,
    allowed_keys: &[&str],
) -> Result<&'a serde_json::Map<String, Value>> {
    match args {
        Value::Object(map) => {
            for key in map.keys() {
                if !allowed_keys.contains(&key.as_str()) {
                    return Err(FrError::InvalidInput(format!(
                        "Unexpected argument '{key}'."
                    )));
                }
            }
            Ok(map)
        }
        _ => Err(FrError::InvalidInput(
            "Tool arguments must be a JSON object.".into(),
        )),
    }
}

fn optional_string_arg<'a>(
    map: &'a serde_json::Map<String, Value>,
    key: &str,
) -> Result<Option<&'a str>> {
    match map.get(key) {
        None => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.as_str())),
        Some(_) => Err(FrError::InvalidInput(format!(
            "Argument '{key}' must be a string."
        ))),
    }
}

struct DocsListNotebooksTool(DocsNotebooksProvider);

#[async_trait]
impl McpToolHandler for DocsListNotebooksTool {
    fn name(&self) -> &str {
        "docs_list_notebooks"
    }
    fn description(&self) -> &str {
        "List the Nextcloud notebook folder roots configured in the Docs module."
    }
    fn module_id(&self) -> &str {
        "docs"
    }
    fn is_write(&self) -> bool {
        false
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {},
            "additionalProperties": false
        })
    }
    fn summarize_audit(&self, _args: &Value) -> String {
        "List configured Docs notebooks".into()
    }
    async fn call(&self, args: Value) -> Result<Value> {
        let _ = expect_args_object(&args, &[])?;
        let notebooks = (self.0)();
        Ok(json!({
            "notebooks": notebooks,
            "count": notebooks.len()
        }))
    }
}

struct DocsListMarkdownFilesTool(SharedStorageSlot, DocsNotebooksProvider);

#[async_trait]
impl McpToolHandler for DocsListMarkdownFilesTool {
    fn name(&self) -> &str {
        "docs_list_markdown_files"
    }
    fn description(&self) -> &str {
        "List Markdown documents (.md / .markdown) inside a Nextcloud folder or across configured Docs notebooks."
    }
    fn module_id(&self) -> &str {
        "docs"
    }
    fn is_write(&self) -> bool {
        false
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "folder": {
                    "type": "string",
                    "description": "Optional Nextcloud folder path (e.g. '/Docs'). Defaults to all configured notebook folders."
                },
                "max_depth": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 5,
                    "description": "Maximum folder recursion depth (default 4, max 5)."
                }
            },
            "additionalProperties": false
        })
    }
    fn summarize_audit(&self, args: &Value) -> String {
        match args
            .get("folder")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(folder) => format!("List Markdown files under '{folder}'"),
            None => "List Markdown files across configured notebooks".into(),
        }
    }
    async fn call(&self, args: Value) -> Result<Value> {
        let map = expect_args_object(&args, &["folder", "max_depth"])?;
        let folder_arg = match optional_string_arg(map, "folder")? {
            Some(raw) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    return Err(FrError::InvalidInput(
                        "Argument 'folder' cannot be empty when provided.".into(),
                    ));
                }
                Some(trimmed)
            }
            None => None,
        };
        let max_depth = match map.get("max_depth") {
            None => 4usize,
            Some(Value::Number(num)) => {
                let Some(val) = num.as_u64() else {
                    return Err(FrError::InvalidInput(format!(
                        "Argument 'max_depth' must be an integer between 1 and {MAX_NOTEBOOK_DEPTH}."
                    )));
                };
                if val < 1 || val > MAX_NOTEBOOK_DEPTH as u64 {
                    return Err(FrError::InvalidInput(format!(
                        "Argument 'max_depth' must be between 1 and {MAX_NOTEBOOK_DEPTH}."
                    )));
                }
                val as usize
            }
            Some(_) => {
                return Err(FrError::InvalidInput(format!(
                    "Argument 'max_depth' must be an integer between 1 and {MAX_NOTEBOOK_DEPTH}."
                )));
            }
        };

        let storage = require_storage(&self.0)?;
        let service = DocsService::new(storage);

        if let Some(folder) = folder_arg {
            let tree = service.list_notebook_tree(folder, max_depth).await?;
            let mut markdown_files = Vec::new();
            collect_markdown_paths(&tree, &mut markdown_files);
            return Ok(json!({
                "folder": CloudPath::parse(folder)?.as_str(),
                "tree": tree,
                "markdownFiles": markdown_files,
                "count": markdown_files.len()
            }));
        }

        let roots = (self.1)();
        let mut notebooks_out = Vec::new();
        let mut all_markdown = Vec::new();
        let mut seen = HashSet::new();

        for root in roots {
            match service.list_notebook_tree(&root, max_depth).await {
                Ok(tree) => {
                    let mut paths = Vec::new();
                    collect_markdown_paths(&tree, &mut paths);
                    for p in &paths {
                        if seen.insert(p.clone()) {
                            all_markdown.push(p.clone());
                        }
                    }
                    notebooks_out.push(json!({
                        "folder": root,
                        "tree": tree,
                        "count": paths.len()
                    }));
                }
                Err(FrError::NotFound(_)) => {
                    notebooks_out.push(json!({
                        "folder": root,
                        "tree": [],
                        "count": 0
                    }));
                }
                Err(err) => return Err(err),
            }
        }

        Ok(json!({
            "notebooks": notebooks_out,
            "markdownFiles": all_markdown,
            "count": all_markdown.len()
        }))
    }
}

struct DocsCreateNoteTool(SharedStorageSlot);

#[async_trait]
impl McpToolHandler for DocsCreateNoteTool {
    fn name(&self) -> &str {
        "docs_create_note"
    }
    fn description(&self) -> &str {
        "Create a new Markdown note on Nextcloud without overwriting any existing file. Requires user write approval when enabled."
    }
    fn module_id(&self) -> &str {
        "docs"
    }
    fn is_write(&self) -> bool {
        true
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "required": ["path"],
            "properties": {
                "path": {
                    "type": "string",
                    "description": "Target Nextcloud path ending in .md or .markdown (e.g. '/Docs/meeting-notes.md')."
                },
                "title": {
                    "type": "string",
                    "description": "Optional document title used to substitute {{title}} in templates or default header."
                },
                "content": {
                    "type": "string",
                    "description": "Optional raw Markdown body (max 2 MiB). If omitted, uses template_id or a clean title header."
                },
                "template_id": {
                    "type": "string",
                    "description": "Optional built-in template ID (e.g. 'builtin-blank', 'builtin-meeting', 'builtin-engineering-spec') used when content is omitted."
                }
            },
            "additionalProperties": false
        })
    }
    fn summarize_audit(&self, args: &Value) -> String {
        let path = args.get("path").and_then(Value::as_str).unwrap_or("?");
        format!("Create Markdown note at '{path}'")
    }
    fn summarize_approval(&self, args: &Value) -> String {
        let path = args.get("path").and_then(Value::as_str).unwrap_or("?");
        format!("Create Markdown note '{path}'")
    }
    async fn call(&self, args: Value) -> Result<Value> {
        let map = expect_args_object(&args, &["path", "title", "content", "template_id"])?;
        let raw_path = optional_string_arg(map, "path")?
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| FrError::InvalidInput("Missing required string field 'path'.".into()))?;
        let title = optional_string_arg(map, "title")?.unwrap_or("").trim();
        let content_opt = optional_string_arg(map, "content")?;
        let template_id_opt = match optional_string_arg(map, "template_id")? {
            Some(raw) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    return Err(FrError::InvalidInput(
                        "Argument 'template_id' cannot be empty when provided.".into(),
                    ));
                }
                Some(trimmed)
            }
            None => None,
        };

        let storage = require_storage(&self.0)?;
        let service = DocsService::new(storage);

        let created = if let Some(content) = content_opt {
            if content.len() > MAX_MCP_NOTE_BYTES {
                return Err(FrError::InvalidInput(
                    "Note content exceeds the 2 MiB maximum size.".into(),
                ));
            }
            service.create_note_raw(raw_path, content).await?
        } else {
            let template_body = if let Some(tpl_id) = template_id_opt {
                let builtins = builtin_doc_templates();
                builtins
                    .into_iter()
                    .find(|t| t.id == tpl_id)
                    .map(|t| t.content)
                    .ok_or_else(|| {
                        FrError::InvalidInput(format!("Unknown built-in template_id '{tpl_id}'."))
                    })?
            } else {
                "# {{title}}\n\n".to_owned()
            };
            service
                .create_from_template(raw_path, &template_body, title)
                .await?
        };

        Ok(json!({
            "path": created.as_str(),
            "created": true
        }))
    }
}

fn strip_markdown_extension(name: &str) -> String {
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".markdown") {
        name[..name.len() - ".markdown".len()].to_owned()
    } else if lower.ends_with(".md") {
        name[..name.len() - ".md".len()].to_owned()
    } else {
        name.to_owned()
    }
}

/// Single-pass `{{title}}` and `{{date}}` substitution (never re-expands placeholders inside `title`).
pub fn render_template_content(template: &str, title: &str, date_str: &str) -> String {
    let mut out = String::with_capacity(template.len() + title.len() + date_str.len());
    let mut rest = template;
    while !rest.is_empty() {
        if let Some(after) = rest.strip_prefix("{{title}}") {
            out.push_str(title);
            rest = after;
        } else if let Some(after) = rest.strip_prefix("{{date}}") {
            out.push_str(date_str);
            rest = after;
        } else {
            let first_len = rest.chars().next().map_or(0, char::len_utf8);
            if let Some(idx) = rest[first_len..].find("{{") {
                let split_at = first_len + idx;
                out.push_str(&rest[..split_at]);
                rest = &rest[split_at..];
            } else {
                out.push_str(rest);
                break;
            }
        }
    }
    out
}

fn sanitize_asset_filename(raw: &str) -> Result<(String, &'static str)> {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or("").trim();
    let (raw_stem, raw_ext) = match base.rsplit_once('.') {
        Some((s, e)) => (s, e.to_ascii_lowercase()),
        None => {
            return Err(FrError::InvalidInput(
                "Image asset file name must include a supported extension (.png, .jpg, .jpeg, .webp, .gif)."
                    .into(),
            ));
        }
    };

    let ext: &'static str = match raw_ext.as_str() {
        "png" => "png",
        "jpg" => "jpg",
        "jpeg" => "jpeg",
        "webp" => "webp",
        "gif" => "gif",
        _ => {
            return Err(FrError::InvalidInput(
                "Only raster image files (.png, .jpg, .jpeg, .webp, .gif) are supported for Docs assets."
                    .into(),
            ));
        }
    };

    let mut clean = String::new();
    let mut prev_dash = false;
    for ch in raw_stem.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            clean.push(ch);
            prev_dash = false;
        } else if !prev_dash && !clean.is_empty() {
            clean.push('-');
            prev_dash = true;
        }
        if clean.len() >= 64 {
            break;
        }
    }
    let stem = clean.trim_matches('-').to_owned();
    let final_stem = if stem.is_empty() {
        "image".to_owned()
    } else {
        stem
    };
    Ok((final_stem, ext))
}

fn builtin_doc_templates() -> Vec<DocTemplateItem> {
    vec![
        DocTemplateItem {
            id: "builtin-blank".into(),
            name: "Blank Note".into(),
            description: "Clean Markdown document with a top-level title heading.".into(),
            category: "Starter".into(),
            source: "builtin".into(),
            cloud_path: None,
            content: "# {{title}}\n\n".into(),
        },
        DocTemplateItem {
            id: "builtin-meeting".into(),
            name: "Meeting Notes".into(),
            description: "Structured agenda, decisions, and actionable checklist.".into(),
            category: "Team".into(),
            source: "builtin".into(),
            cloud_path: None,
            content: "# {{title}}\n\n**Date:** {{date}}  \n**Attendees:** \n\n## Agenda\n\n1. Status updates\n2. Open engineering blockers\n3. Next sprint milestones\n\n## Decisions\n\n- \n\n## Action Items\n\n- [ ] Assign owner and deadline\n- [ ] Follow up on review feedback\n".into(),
        },
        DocTemplateItem {
            id: "builtin-engineering-spec".into(),
            name: "Engineering Specification".into(),
            description: "Technical spec with requirements table, equations, diagram, and sign-off.".into(),
            category: "Engineering".into(),
            source: "builtin".into(),
            cloud_path: None,
            content: "# {{title}}\n\n**Date:** {{date}}  \n**Subsystem:** \n**Revision:** v0.1\n\n## 1. Overview\n\nSummarize the component purpose, operating envelope, and interfaces.\n\n## 2. Requirements\n\n| ID | Parameter | Target | Tolerance | Verification |\n| --- | --- | ---: | ---: | --- |\n| REQ-01 | Mass | 0.0 kg | ±5% | Scale |\n| REQ-02 | Safety Factor | 2.0 | min | FEA |\n\n## 3. Calculations\n\n$$\n\\mathrm{SF} = \\frac{\\sigma_{\\text{yield}}}{\\sigma_{\\max}}\n$$\n\n## 4. Architecture\n\n```mermaid\nflowchart LR\n  Input[Sensor Input] --> Controller[ECU / Controller]\n  Controller --> Actuator[Output Stage]\n```\n\n## 5. Verification Checklist\n\n- [ ] CAD & drawing review completed\n- [ ] Thermal / structural analysis verified\n- [ ] Bench test passed\n".into(),
        },
        DocTemplateItem {
            id: "builtin-lab-report".into(),
            name: "Lab / Test Report".into(),
            description: "Test setup, measurement log, analysis equations, and citations.".into(),
            category: "Engineering".into(),
            source: "builtin".into(),
            cloud_path: None,
            content: "# {{title}}\n\n**Test Date:** {{date}}  \n**Operator:** \n\n## Objective\n\nState the hypothesis or validation target for this test session[^1].\n\n## Test Setup\n\n- Hardware revision:\n- Instrumentation:\n- Ambient conditions:\n\n## Measurements\n\n| Run | Input | Measured Output | Notes |\n| --- | ---: | ---: | --- |\n| 1 | 0.0 | 0.0 | Baseline |\n\n## Analysis\n\nInline formula example: $P = T \\omega$.\n\n## Conclusions & Next Steps\n\n- [ ] Archive raw telemetry logs\n- [ ] Update subsystem design parameters\n\n[^1]: Reference test procedure or ruleset clause here.\n".into(),
        },
    ]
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

    #[test]
    fn formula_library_seeds_once_supports_crud_search_and_account_isolation() {
        let store = DocsStore::open_in_memory().expect("open store");
        let scope_a = "https://cloud.a.test|alice";
        let scope_b = "https://cloud.b.test|bob";

        let seeded = store.list_formulas(scope_a, None, None).unwrap();
        assert!(seeded.len() >= 15);
        assert!(seeded.iter().any(|f| f.id == "builtin-fluid-downforce"));

        // Deleting a built-in must persist and NOT re-seed on subsequent list calls
        assert!(
            store
                .delete_formula(scope_a, "builtin-fluid-downforce")
                .unwrap()
        );
        let after_del = store.list_formulas(scope_a, None, None).unwrap();
        assert!(!after_del.iter().any(|f| f.id == "builtin-fluid-downforce"));

        // Account B still receives the full seeded library independently
        let b_seeded = store.list_formulas(scope_b, None, None).unwrap();
        assert!(b_seeded.iter().any(|f| f.id == "builtin-fluid-downforce"));

        // Upsert create + update + search/category filter
        let created = store
            .upsert_formula(
                scope_a,
                UpsertFormulaRequest {
                    id: None,
                    name: "Brake Bias".into(),
                    category: "Chassis".into(),
                    latex: r"\beta = \frac{F_{\text{front}}}{F_{\text{total}}}".into(),
                    description: "Front-to-total braking distribution".into(),
                },
            )
            .unwrap();
        assert!(!created.is_builtin);

        let updated = store
            .upsert_formula(
                scope_a,
                UpsertFormulaRequest {
                    id: Some(created.id.clone()),
                    name: "Brake Bias Ratio".into(),
                    category: "Chassis".into(),
                    latex: r"\beta = \frac{F_f}{F_f + F_r}".into(),
                    description: "Updated distribution formula".into(),
                },
            )
            .unwrap();
        assert_eq!(updated.id, created.id);
        assert_eq!(updated.name, "Brake Bias Ratio");

        let by_cat = store
            .list_formulas(scope_a, Some("chassis"), Some("ratio"))
            .unwrap();
        assert_eq!(by_cat.len(), 1);
        assert_eq!(by_cat[0].id, created.id);
    }

    #[test]
    fn formula_import_merges_and_deduplicates_safely() {
        let store = DocsStore::open_in_memory().expect("open store");
        let scope = "https://cloud.test|alice";

        let payload = r#"{
            "formulas": [
                { "name": "Newton's Second Law", "category": "Physics", "latex": "\\vec{F} = m \\vec{a}", "description": "Duplicate of builtin" },
                { "name": "Custom Slip Ratio", "category": "Tires", "latex": "\\kappa = \\frac{\\omega r - v}{v}", "description": "Longitudinal tire slip" },
                { "name": "Custom Slip Ratio", "category": "Tires", "latex": "\\kappa = \\frac{\\omega r - v}{v}", "description": "Duplicate inside same batch" },
                { "name": "", "category": "Tires", "latex": "x=1" }
            ]
        }"#;

        let res = store.import_formulas_json(scope, payload).unwrap();
        assert_eq!(res.imported_count, 1);
        assert_eq!(res.skipped_count, 3);
        assert!(res.formulas.iter().any(|f| f.name == "Custom Slip Ratio"));

        // Invalid JSON fails cleanly
        assert!(store.import_formulas_json(scope, "{not-json").is_err());
    }

    #[tokio::test]
    async fn templates_list_substitute_single_pass_and_refuse_clobber() {
        let dir = tempdir().expect("tempdir");
        let storage: Arc<dyn StorageBackend> = Arc::new(LocalFsBackend::new(dir.path()));
        let service = DocsService::new(storage.clone());

        // Missing templates folder gracefully returns only built-ins
        let builtins_only = service
            .list_templates(Some("/Templates"))
            .await
            .expect("list builtins");
        assert_eq!(builtins_only.len(), 4);

        // Add Nextcloud team template
        storage
            .mkdir(&CloudPath::parse("/Templates").unwrap())
            .await
            .unwrap();
        storage
            .write(
                &CloudPath::parse("/Templates/Sprint Review.md").unwrap(),
                Bytes::from_static(b"# {{title}}\nDate: {{date}}\n"),
                None,
            )
            .await
            .unwrap();

        let all_templates = service
            .list_templates(Some("/Templates"))
            .await
            .expect("list with cloud template");
        assert_eq!(all_templates.len(), 5);
        let team = all_templates
            .iter()
            .find(|t| t.source == "nextcloud")
            .expect("team template");
        assert_eq!(team.name, "Sprint Review");

        // Single-pass substitution must NOT re-expand `{{date}}` inside `title`
        let rendered = render_template_content(
            "# {{title}}\nDate: {{date}}",
            "Literal {{date}} Title",
            "2026-12-12",
        );
        assert_eq!(rendered, "# Literal {{date}} Title\nDate: 2026-12-12");

        // Create from template succeeds once, then refuses to clobber
        let created = service
            .create_from_template("/Docs/sprint-1.md", &team.content, "Sprint 1")
            .await
            .unwrap();
        assert_eq!(created.as_str(), "/Docs/sprint-1.md");

        let (bytes, _) = storage.read(&created).await.unwrap();
        let text = String::from_utf8(bytes.to_vec()).unwrap();
        assert!(text.starts_with("# Sprint 1\nDate: "));

        let clobber_err = service
            .create_from_template("/Docs/sprint-1.md", "# Overwrite", "Other")
            .await
            .unwrap_err();
        assert!(matches!(clobber_err, FrError::AlreadyExists(_)));

        // Non-markdown extension rejected
        let ext_err = service
            .create_from_template("/Docs/bad.txt", "# Hi", "Hi")
            .await
            .unwrap_err();
        assert!(matches!(ext_err, FrError::InvalidInput(_)));
    }

    #[tokio::test]
    async fn upload_doc_asset_sanitizes_avoids_collisions_and_rejects_svg() {
        let dir = tempdir().expect("tempdir");
        let storage: Arc<dyn StorageBackend> = Arc::new(LocalFsBackend::new(dir.path()));
        let service = DocsService::new(storage.clone());

        let (path1, rel1) = service
            .upload_doc_asset_with_path(
                "/Docs/Aero/spec.md",
                "../../wing plot (1).PNG",
                Bytes::from_static(b"\x89PNG\r\n\x1a\nfake"),
            )
            .await
            .unwrap();
        assert!(rel1.starts_with("./assets/wing-plot-1-"));
        assert!(rel1.ends_with(".png"));

        // Uploading same name again produces a distinct collision-free filename
        let (path2, rel2) = service
            .upload_doc_asset_with_path(
                "/Docs/Aero/spec.md",
                "wing plot (1).png",
                Bytes::from_static(b"\x89PNG\r\n\x1a\nfake2"),
            )
            .await
            .unwrap();
        assert!(rel2.starts_with("./assets/wing-plot-1-"));
        assert!(rel2.ends_with(".png"));
        assert_ne!(rel1, rel2);
        assert_ne!(path1, path2);

        assert!(storage.stat(&path1).await.is_ok());
        assert!(storage.stat(&path2).await.is_ok());

        // SVG and empty payloads rejected
        assert!(
            service
                .upload_doc_asset(
                    "/Docs/Aero/spec.md",
                    "diagram.svg",
                    Bytes::from_static(b"<svg></svg>"),
                )
                .await
                .is_err()
        );
        assert!(
            service
                .upload_doc_asset("/Docs/Aero/spec.md", "empty.png", Bytes::new())
                .await
                .is_err()
        );
    }

    #[test]
    fn render_template_content_handles_multibyte_utf8_and_triple_braces() {
        let rendered = render_template_content(
            "Übersicht 🚀 {{title}} — äöü {{{title}}} {{unknown}} {{date}} 日本語",
            "FördeRacer {{date}}",
            "2026-04-12",
        );
        assert_eq!(
            rendered,
            "Übersicht 🚀 FördeRacer {{date}} — äöü {FördeRacer {{date}}} {{unknown}} 2026-04-12 日本語"
        );
    }

    #[test]
    fn import_formulas_json_skips_malformed_rows_without_aborting_valid_rows() {
        let dir = tempdir().expect("tempdir");
        let store = DocsStore::open(dir.path().join("docs.sqlite")).unwrap();
        let json = r#"{
            "formulas": [
                { "name": "Valid A", "category": "Aero", "latex": "F = m a", "description": "Newton" },
                { "name": 12345, "category": "Broken", "latex": "x = 1" },
                "not-an-object",
                { "name": "Valid B", "category": "Aero", "latex": "P = U I" }
            ]
        }"#;
        let res = store.import_formulas_json("scope-malformed", json).unwrap();
        assert_eq!(res.imported_count, 2);
        assert_eq!(res.skipped_count, 2);
        let all = store
            .list_formulas("scope-malformed", Some("Aero"), Some("Valid"))
            .unwrap();
        assert_eq!(all.len(), 2);
    }

    #[tokio::test]
    async fn concurrent_template_creation_and_asset_uploads_never_clobber() {
        let dir = tempdir().expect("tempdir");
        let storage: Arc<dyn StorageBackend> = Arc::new(LocalFsBackend::new(dir.path()));
        let service = DocsService::new(storage.clone());

        // Two concurrent creates targeting the exact same path: exactly 1 succeeds, 1 gets AlreadyExists
        let (r1, r2) = tokio::join!(
            service.create_from_template("/Docs/race.md", "# {{title}} A", "Alpha"),
            service.create_from_template("/Docs/race.md", "# {{title}} B", "Beta"),
        );
        let ok_count = usize::from(r1.is_ok()) + usize::from(r2.is_ok());
        let exists_count = usize::from(matches!(r1, Err(FrError::AlreadyExists(_))))
            + usize::from(matches!(r2, Err(FrError::AlreadyExists(_))));
        assert_eq!(ok_count, 1);
        assert_eq!(exists_count, 1);

        // Concurrent asset uploads with identical filename produce distinct files without clobbering
        let (a1, a2, a3) = tokio::join!(
            service.upload_doc_asset_with_path(
                "/Docs/spec.md",
                "plot.png",
                Bytes::from_static(b"payload-1"),
            ),
            service.upload_doc_asset_with_path(
                "/Docs/spec.md",
                "plot.png",
                Bytes::from_static(b"payload-2"),
            ),
            service.upload_doc_asset_with_path(
                "/Docs/spec.md",
                "plot.png",
                Bytes::from_static(b"payload-3"),
            ),
        );
        let (p1, rel1) = a1.unwrap();
        let (p2, rel2) = a2.unwrap();
        let (p3, rel3) = a3.unwrap();
        let rels: HashSet<String> = [rel1, rel2, rel3].into_iter().collect();
        assert_eq!(rels.len(), 3);

        let mut contents: Vec<Vec<u8>> = Vec::new();
        for p in [p1, p2, p3] {
            contents.push(storage.read(&p).await.unwrap().0.to_vec());
        }
        contents.sort();
        assert_eq!(
            contents,
            vec![
                b"payload-1".to_vec(),
                b"payload-2".to_vec(),
                b"payload-3".to_vec(),
            ]
        );
    }

    #[test]
    fn build_standalone_html_escapes_title_toc_sanitizes_body_and_overrides_print_palette() {
        let toc = vec![
            ExportTocItem {
                level: 1,
                text: "Overview <script>alert(1)</script>".into(),
                slug: "overview\"onclick".into(),
                line: 1,
            },
            ExportTocItem {
                level: 2,
                text: "Load & Margin".into(),
                slug: "load-margin".into(),
                line: 8,
            },
        ];
        let untrusted_body = r##"
            <h1 id="overview">Overview</h1>
            <p style="background:url(https://evil.example/track)">Safe body</p>
            <script>alert(1)</script>
            <button class="fr-code-copy">Copy</button>
            <a href="http://127.0.0.1:43210/media?token=secret">Loopback link</a>
            <a href="http://localhost./dot-local">Dot localhost link</a>
            <a href="http://sub.localhost./sub-local">Sub localhost link</a>
            <a href="http://[::ffff:127.0.0.1]:8080/mapped">Mapped IPv6 link</a>
            <a href="http://[::ffff:7f00:1]/mapped-hex">Mapped hex link</a>
            <a href="http://[::]/unspec">Unspecified IPv6</a>
            <a href="/\127.0.0.1/backslash-net">Backslash netpath</a>
            <a href="&#9;//evil.example/tab-net">Tab netpath</a>
            <a href="https://example.com/spec">Public link</a>
            <img src="http://localhost:8080/secret.png" alt="local">
            <img src="http://localhost./dot.png" alt="dot">
            <img src="http://[::1]:8080/v6.png" alt="v6">
            <img src="http://[::ffff:127.0.0.1]/v4mapped.png" alt="v4mapped">
            <img src="http://2130706433/dec.png" alt="dec">
            <img src="/\127.0.0.1/media.png" alt="netpath">
            <img src="./assets/plot.png" alt="chart" onerror="alert(1)">
            <math><mfrac><mi>a</mi><mi>b</mi></mfrac></math>
            <svg id="fr-export-mmd-1" viewBox="0 0 240 120" preserveAspectRatio="xMidYMid meet">
                <defs>
                    <marker id="arrow-end" viewBox="0 0 10 10" refX="8" refY="5" markerUnits="userSpaceOnUse" markerWidth="11" markerHeight="11" orient="auto">
                        <path d="M 0 0 L 10 5 L 0 10 z"/>
                    </marker>
                </defs>
                <foreignObject><div>dropped-foreign-body</div><script>alert(2)</script></foreignObject>
                <rect x="0" y="0" width="10" height="10" fill="rgb(236, 236, 255)" stroke="hsl(240, 100%, 76%)"/>
                <path class="relation" d="M 10 60 L 180 60" marker-end="url(#arrow-end)" stroke="#333" fill="url(#grad-1)"/>
                <path d="M 0 0 L 5 5" marker-end="url(https://evil.example/x.svg#a)" fill="\75rl(https://evil.example/fill.svg#f)" stroke="u\72l(https://evil.example/stroke.svg#s)"/>
            </svg>
        "##;
        let html = build_standalone_html(
            "Chassis \"Rev 4\" <Spec> & Notes",
            untrusted_body,
            "dark",
            &toc,
        )
        .unwrap();

        assert!(html.contains("<html lang=\"en\" class=\"dark\">"));
        assert!(html.contains("<title>Chassis &quot;Rev 4&quot; &lt;Spec&gt; &amp; Notes</title>"));
        assert!(html.contains("script-src 'none'"));
        assert!(html.contains("Overview &lt;script&gt;alert(1)&lt;/script&gt;"));
        assert!(html.contains("href=\"#overview&quot;onclick\""));
        assert!(html.contains("Load &amp; Margin"));
        // Server-side sanitizer stripped scripts, inline styles, buttons, loopback/netpath URLs, foreignObject
        assert!(!html.contains("<script>"));
        assert!(!html.contains("evil.example"));
        assert!(!html.contains("fr-code-copy"));
        assert!(!html.contains("127.0.0.1"));
        assert!(!html.contains("localhost:8080"));
        assert!(!html.contains("localhost."));
        assert!(!html.contains("[::1]"));
        assert!(!html.contains("::ffff:"));
        assert!(!html.contains("http://[::]"));
        assert!(!html.contains("2130706433"));
        assert!(!html.contains("backslash-net"));
        assert!(!html.contains("tab-net"));
        assert!(!html.contains("media.png"));
        assert!(!html.contains("onerror="));
        assert!(!html.contains("foreignobject"));
        assert!(!html.contains("foreignObject"));
        assert!(!html.contains("dropped-foreign-body"));
        // Safe content & Mermaid SVG geometry/arrowheads preserved
        assert!(html.contains("https://example.com/spec"));
        assert!(html.contains("./assets/plot.png"));
        assert!(html.contains("<mfrac>"));
        assert!(html.contains("<rect"));
        assert!(html.contains("viewBox=\"0 0 240 120\""));
        assert!(html.contains("preserveAspectRatio=\"xMidYMid meet\""));
        assert!(html.contains("markerWidth=\"11\""));
        assert!(html.contains("markerHeight=\"11\""));
        assert!(html.contains("refX=\"8\""));
        assert!(html.contains("refY=\"5\""));
        assert!(html.contains("markerUnits=\"userSpaceOnUse\""));
        assert!(html.contains("marker-end=\"url(#arrow-end)\""));
        assert!(html.contains("fill=\"rgb(236, 236, 255)\""));
        assert!(html.contains("stroke=\"hsl(240, 100%, 76%)\""));
        assert!(html.contains("fill=\"url(#grad-1)\""));
        // CSS-escaped url() paint exfiltration stripped; Mermaid class & sequence distinctions preserved
        assert!(!html.contains("fill.svg"));
        assert!(!html.contains("stroke.svg"));
        assert!(html.contains(".fr-mermaid-block svg .relation"));
        assert!(html.contains(".fr-mermaid-block svg .messageLine1 { stroke: var(--text-secondary); fill: none; stroke-width: 1.5px; stroke-dasharray: 2, 2; }"));
        assert!(html.contains(
            ".fr-mermaid-block svg :where(marker path:not([fill=\"none\"]):not([fill=\"transparent\"]),",
        ));
        assert!(html.contains(".fr-mermaid-block svg marker line,"));
        assert!(html.contains(".fr-mermaid-block svg marker circle[fill=\"none\"],"));
        assert!(html.contains(".fr-mermaid-block svg marker[id*=\"contains\"] circle,"));
        assert!(html.contains(".fr-mermaid-block svg marker[id*=\"contains\"] line,"));
        assert!(html.contains(".fr-mermaid-block svg marker[id*=\"aggregation\"] path,"));
        assert!(html.contains(".fr-mermaid-block svg marker[id*=\"cross\"] path,"));
        assert!(html.contains("fill: transparent; stroke: var(--text-secondary);"));
        // Dark theme matches app tokens & print palette overrides dark text tokens
        assert!(html.contains("--accent: #5e6ad2;"));
        assert!(html.contains(":root, html.dark {"));
    }

    #[tokio::test]
    async fn export_doc_html_to_cloud_writes_sibling_and_respects_overwrite() {
        let dir = tempdir().expect("tempdir");
        let storage: Arc<dyn StorageBackend> = Arc::new(LocalFsBackend::new(dir.path()));
        let service = DocsService::new(storage.clone());

        // Missing/renamed source document (including in a missing folder) must be rejected without
        // recreating the old parent directory or writing an orphaned .html
        let missing_err = service
            .export_doc_html_to_cloud(
                "/MovedFolder/renamed-away.md",
                "Missing",
                "<h1>Missing</h1>",
                "light",
                &[],
                false,
            )
            .await
            .unwrap_err();
        assert!(matches!(missing_err, FrError::NotFound(_)));
        assert!(
            storage
                .stat(&CloudPath::parse("/MovedFolder").unwrap())
                .await
                .is_err()
        );
        assert!(
            storage
                .stat(&CloudPath::parse("/MovedFolder/renamed-away.html").unwrap())
                .await
                .is_err()
        );

        // Create source document before exporting sibling HTML
        service
            .create_note_raw("/Docs/aero-spec.md", "# Aero\n")
            .await
            .unwrap();

        let exported = service
            .export_doc_html_to_cloud(
                "/Docs/aero-spec.md",
                "Aero Spec",
                "<h1>Aero</h1>",
                "light",
                &[],
                false,
            )
            .await
            .unwrap();
        assert_eq!(exported.as_str(), "/Docs/aero-spec.html");

        let (bytes, _) = storage.read(&exported).await.unwrap();
        let html = String::from_utf8(bytes.to_vec()).unwrap();
        assert!(html.contains("<title>Aero Spec</title>"));
        assert!(html.contains("<h1>Aero</h1>"));

        // Refuses overwrite when overwrite = false
        let err = service
            .export_doc_html_to_cloud(
                "/Docs/aero-spec.md",
                "Updated",
                "<h1>New</h1>",
                "light",
                &[],
                false,
            )
            .await
            .unwrap_err();
        assert!(matches!(err, FrError::AlreadyExists(_)));

        // Replaces cleanly when overwrite = true
        let overwritten = service
            .export_doc_html_to_cloud(
                "/Docs/aero-spec.md",
                "Updated",
                "<h1>New</h1>",
                "dark",
                &[],
                true,
            )
            .await
            .unwrap();
        assert_eq!(overwritten.as_str(), "/Docs/aero-spec.html");
        let (bytes2, _) = storage.read(&overwritten).await.unwrap();
        let html2 = String::from_utf8(bytes2.to_vec()).unwrap();
        assert!(html2.contains("<title>Updated</title>"));
        assert!(html2.contains("class=\"dark\""));
    }

    #[tokio::test]
    async fn docs_mcp_tools_list_notebooks_list_files_and_create_note_safely() {
        let dir = tempdir().expect("tempdir");
        let storage: Arc<dyn StorageBackend> = Arc::new(LocalFsBackend::new(dir.path()));
        let slot: SharedStorageSlot = Arc::new(RwLock::new(Some(storage.clone())));
        let notebooks_provider: DocsNotebooksProvider =
            Arc::new(|| vec!["/Docs".into(), "/Engineering".into()]);

        let registry = McpToolRegistry::new();
        register_docs_tools(&registry, slot.clone(), notebooks_provider);

        let list_nb = registry.get("docs_list_notebooks").expect("tool");
        assert!(!list_nb.is_write());
        let nb_res = list_nb.call(json!({})).await.unwrap();
        assert_eq!(nb_res["count"], 2);

        let create = registry.get("docs_create_note").expect("tool");
        assert!(create.is_write());
        let audit = create.summarize_audit(&json!({
            "path": "/Docs/mcp-note.md",
            "content": "TOP_SECRET_BODY"
        }));
        assert!(!audit.contains("TOP_SECRET_BODY"));
        assert!(audit.contains("/Docs/mcp-note.md"));

        let created_res = create
            .call(json!({
                "path": "/Docs/mcp-note.md",
                "title": "MCP Note",
                "template_id": "builtin-meeting"
            }))
            .await
            .unwrap();
        assert_eq!(created_res["path"], "/Docs/mcp-note.md");
        assert_eq!(created_res["created"], true);

        // Creating same path again must fail with AlreadyExists
        let dup_err = create
            .call(json!({
                "path": "/Docs/mcp-note.md",
                "content": "Overwrite attempt"
            }))
            .await
            .unwrap_err();
        assert!(matches!(dup_err, FrError::AlreadyExists(_)));

        // Non-markdown extension rejected
        let bad_ext = create
            .call(json!({ "path": "/Docs/script.sh", "content": "echo hi" }))
            .await
            .unwrap_err();
        assert!(matches!(bad_ext, FrError::InvalidInput(_)));

        // Strict schema enforcement rejects explicit nulls, mistyped arguments & unknown keys
        assert!(matches!(
            list_nb.call(json!(null)).await.unwrap_err(),
            FrError::InvalidInput(_)
        ));
        assert!(matches!(
            create
                .call(json!({ "path": "/Docs/null-content.md", "content": null }))
                .await
                .unwrap_err(),
            FrError::InvalidInput(_)
        ));
        assert!(matches!(
            create
                .call(json!({ "path": "/Docs/null-title.md", "title": null }))
                .await
                .unwrap_err(),
            FrError::InvalidInput(_)
        ));
        assert!(matches!(
            create
                .call(json!({ "path": "/Docs/null-tpl.md", "template_id": null }))
                .await
                .unwrap_err(),
            FrError::InvalidInput(_)
        ));
        assert!(matches!(
            create
                .call(json!({ "path": "/Docs/bad-type.md", "content": 123 }))
                .await
                .unwrap_err(),
            FrError::InvalidInput(_)
        ));
        assert!(matches!(
            create
                .call(json!({ "path": "/Docs/extra.md", "unknown": true }))
                .await
                .unwrap_err(),
            FrError::InvalidInput(_)
        ));
        assert!(matches!(
            list_nb.call(json!({ "extra": 1 })).await.unwrap_err(),
            FrError::InvalidInput(_)
        ));

        // Explicit `content` is written verbatim without template placeholder expansion
        create
            .call(json!({
                "path": "/Docs/raw-note.md",
                "title": "Ignored",
                "content": "Literal {{title}} placeholder"
            }))
            .await
            .unwrap();
        let (raw_bytes, _) = storage
            .read(&CloudPath::parse("/Docs/raw-note.md").unwrap())
            .await
            .unwrap();
        assert_eq!(
            String::from_utf8(raw_bytes.to_vec()).unwrap(),
            "Literal {{title}} placeholder"
        );

        // Listing Markdown files finds the newly created notes and enforces folder/max_depth schema
        let list_files = registry.get("docs_list_markdown_files").expect("tool");
        assert!(!list_files.is_write());
        assert!(matches!(
            list_files.call(json!(null)).await.unwrap_err(),
            FrError::InvalidInput(_)
        ));
        assert!(matches!(
            list_files
                .call(json!({ "folder": null }))
                .await
                .unwrap_err(),
            FrError::InvalidInput(_)
        ));
        assert!(matches!(
            list_files
                .call(json!({ "max_depth": null }))
                .await
                .unwrap_err(),
            FrError::InvalidInput(_)
        ));
        assert!(matches!(
            list_files.call(json!({ "folder": 42 })).await.unwrap_err(),
            FrError::InvalidInput(_)
        ));
        assert!(matches!(
            list_files
                .call(json!({ "max_depth": 0 }))
                .await
                .unwrap_err(),
            FrError::InvalidInput(_)
        ));
        assert!(matches!(
            list_files
                .call(json!({ "max_depth": 99 }))
                .await
                .unwrap_err(),
            FrError::InvalidInput(_)
        ));
        let listed = list_files.call(json!({})).await.unwrap();
        assert_eq!(listed["count"], 2);
        assert_eq!(listed["markdownFiles"][0], "/Docs/mcp-note.md");

        // Disconnected storage returns AuthRequired
        *slot.write().unwrap() = None;
        let auth_err = list_files.call(json!({})).await.unwrap_err();
        assert!(matches!(auth_err, FrError::AuthRequired(_)));
    }
}
