//! Docs domain module (`FrModule`) providing Nextcloud notebook tree listing,
//! account-scoped SQLite session & recent-document persistence, and Markdown
//! workspace services over any [`StorageBackend`].

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use chrono::{DateTime, Utc};
use directories::ProjectDirs;
use fr_core::{FrError, FrModule, ModuleCapability, ModuleDescriptor, ModuleStatus, Result};
use fr_storage::{CloudPath, FileKind, StorageBackend};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use specta::Type;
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

        for attempt in 1u32..=100 {
            let candidate_name = if attempt == 1 {
                format!("{stem}.{ext}")
            } else {
                format!("{stem}-{attempt}.{ext}")
            };
            let dest = assets_dir.join(&candidate_name)?;
            match self.storage.create_new(&dest, bytes.clone()).await {
                Ok(_) => return Ok((dest, format!("./assets/{candidate_name}"))),
                Err(FrError::AlreadyExists(_)) => continue,
                Err(err) => return Err(err),
            }
        }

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

        let rel1 = service
            .upload_doc_asset(
                "/Docs/Aero/spec.md",
                "../../wing plot (1).PNG",
                Bytes::from_static(b"\x89PNG\r\n\x1a\nfake"),
            )
            .await
            .unwrap();
        assert_eq!(rel1, "./assets/wing-plot-1.png");

        // Uploading same name again gets collision-safe `-2` suffix
        let rel2 = service
            .upload_doc_asset(
                "/Docs/Aero/spec.md",
                "wing plot (1).png",
                Bytes::from_static(b"\x89PNG\r\n\x1a\nfake2"),
            )
            .await
            .unwrap();
        assert_eq!(rel2, "./assets/wing-plot-1-2.png");

        assert!(
            storage
                .stat(&CloudPath::parse("/Docs/Aero/assets/wing-plot-1.png").unwrap())
                .await
                .is_ok()
        );
        assert!(
            storage
                .stat(&CloudPath::parse("/Docs/Aero/assets/wing-plot-1-2.png").unwrap())
                .await
                .is_ok()
        );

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
}
