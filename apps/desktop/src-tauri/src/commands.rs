use std::path::PathBuf;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use bytes::Bytes;
use chrono::Utc;
use fr_core::{
    AppConfig, AppEvent, ConfigStore, FrError, ModuleDescriptor, UserFacingError,
    default_nextcloud_url,
};
use fr_mcp::{
    ExternalMcpServer, ExternalMcpServerView, ExternalMcpTool, McpAuditEntry, McpServerConfig,
    McpServerStatus, McpToolCallOutput, PendingWriteApproval, build_client_config_snippet,
};
use fr_mod_docs::{
    DocTemplateItem, DocsService, DocsSessionState, ExportTocItem, FormulaEntry,
    ImportFormulasResult, NotebookNode, UpsertFormulaRequest, build_standalone_html,
    normalize_docs_view_mode,
};
use fr_mod_files::{FileItemView, FilePreviewPayload, FilesService, MarkdownDocument};
use fr_mod_finance::{FinanceCurrencySummary, FinanceEntry, UpsertFinanceEntryRequest};
use fr_nextcloud::{
    LoginPollResult, NextcloudConnectionStatus, UserAccountInfo, fetch_user_account_info,
    initiate_login_flow, normalize_server_url, poll_login_flow,
};
use fr_slicer::{
    MAX_MODEL_BYTES, MaterialPreset, PlateBoundsMm, PrinterSpecs, PrusaSlicerEngine, QualityPreset,
    QualityPresetInfo, RigidityPreset, RigidityPresetInfo, SliceEngineRequest, SliceJobRecord,
    SliceOverrides, SliceValidationRequest, SlicerBinaryInfo, builtin_materials,
    detect_prusaslicer_binary, engine::DEFAULT_SLICE_TIMEOUT, quality_presets_info,
    rigidity_presets_info, sanitize_gcode_filename, validate_slice_request,
};
use fr_storage::{CloudPath, Etag};
use fr_talk::{
    CreateTalkRoomRequest, MAX_ATTACHMENT_UPLOAD_BYTES, SendTalkMessageRequest,
    ShareTalkFileReferenceRequest, TalkCapabilities, TalkMessage, TalkMessagesPage, TalkRoom,
    TalkRoomsPage, validate_room_token,
};
use fr_workflows::{WorkflowDefinition, WorkflowRunRecord, WorkflowSyncReport};
use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::{Emitter, State};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::UpdaterExt;

use crate::state::AppState;

/// Initial snapshot loaded by the React workspace shell on startup.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceOverview {
    pub app_version: String,
    pub platform: String,
    pub config: AppConfig,
    pub default_nextcloud_url: String,
    pub connection_status: NextcloudConnectionStatus,
    pub account_info: Option<UserAccountInfo>,
    pub login_pending_url: Option<String>,
    pub mcp_server: McpServerConfig,
    pub modules: Vec<ModuleDescriptor>,
    pub startup_error: Option<UserFacingError>,
}

/// Partial update payload submitted from the Settings screen.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSettingsRequest {
    /// When `None`, the currently persisted `nextcloud_url` is preserved untouched so
    /// unrelated theme/cache saves can never race with a canonical URL update from login.
    #[serde(default)]
    pub nextcloud_url: Option<String>,
    pub cache_limit_mb: u32,
    pub mcp_server_enabled: bool,
    pub theme: String,
}

/// Returned when Nextcloud Login Flow v2 has been initiated and opened in the browser.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct LoginStartResponse {
    pub server_url: String,
    pub login_url: String,
    pub browser_opened: bool,
}

/// Returned on each Login Flow v2 poll tick.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct LoginPollStatusResponse {
    pub completed: bool,
    pub overview: Option<WorkspaceOverview>,
}

/// Result of saving a Markdown document to Nextcloud.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SaveMarkdownResponse {
    pub path: CloudPath,
    pub etag: Etag,
}

fn lock_error(detail: &str) -> UserFacingError {
    UserFacingError {
        code: "state_lock".into(),
        title: "Couldn't update workspace state".into(),
        message: "The app couldn't access its local state right now.".into(),
        recovery_hint: Some("Please restart the app and try again.".into()),
        technical_details: Some(detail.to_owned()),
    }
}

fn require_files_service(state: &AppState) -> Result<FilesService, UserFacingError> {
    let storage = state.current_storage().ok_or_else(|| {
        UserFacingError::from(FrError::AuthRequired(
            "Sign in to Nextcloud before browsing files".into(),
        ))
    })?;
    Ok(FilesService::new(storage))
}

/// Captures the active storage backend and authenticated account scope atomically
/// before any remote `.await`, preventing cross-account draft leakage on account switch.
fn require_authenticated_files_service(
    state: &AppState,
) -> Result<(FilesService, String), UserFacingError> {
    let (storage, scope) = state
        .authenticated_storage_session()
        .map_err(UserFacingError::from)?;
    Ok((FilesService::new(storage), scope))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FilesMutatedEvent {
    kind: &'static str,
    path: String,
    new_path: Option<String>,
}

fn require_docs_service(state: &AppState) -> Result<DocsService, UserFacingError> {
    let storage = state.current_storage().ok_or_else(|| {
        UserFacingError::from(FrError::AuthRequired(
            "Sign in to Nextcloud before opening Docs notebooks".into(),
        ))
    })?;
    Ok(DocsService::new(storage))
}

fn build_overview(state: &AppState) -> WorkspaceOverview {
    WorkspaceOverview {
        app_version: env!("CARGO_PKG_VERSION").to_owned(),
        platform: std::env::consts::OS.to_owned(),
        config: state.current_config(),
        default_nextcloud_url: default_nextcloud_url(),
        connection_status: state.connection_status(),
        account_info: state.current_account_info(),
        login_pending_url: state.login_pending_url(),
        mcp_server: state.mcp_server_config(),
        modules: state.modules.descriptors(),
        startup_error: state.current_startup_error(),
    }
}

#[tauri::command]
#[specta::specta]
pub fn get_workspace_overview(state: State<'_, AppState>) -> WorkspaceOverview {
    build_overview(&state)
}

#[tauri::command]
#[specta::specta]
pub async fn update_settings(
    state: State<'_, AppState>,
    input: UpdateSettingsRequest,
) -> Result<WorkspaceOverview, UserFacingError> {
    let requested_url = input
        .nextcloud_url
        .as_deref()
        .map(normalize_server_url)
        .transpose()
        .map_err(UserFacingError::from)?;

    let theme = match input.theme.as_str() {
        "system" | "light" | "dark" => input.theme,
        _ => "system".to_owned(),
    };

    let (server_changed, prev_server_and_user, new_cache_limit) = {
        let mut guard = state
            .config
            .lock()
            .map_err(|_| lock_error("Mutex poisoned while updating AppConfig"))?;

        let next_url = requested_url.unwrap_or_else(|| guard.nextcloud_url.clone());
        let server_changed = guard.nextcloud_url != next_url;
        let prev_server_and_user = if server_changed {
            guard
                .nextcloud_login_name
                .clone()
                .map(|user| (guard.nextcloud_url.clone(), user))
        } else {
            None
        };
        let mut candidate = guard.clone();
        candidate.nextcloud_url = next_url;
        if server_changed {
            candidate.nextcloud_login_name = None;
            candidate.pinned_folders.clear();
        }
        candidate.cache_limit_mb = input.cache_limit_mb.clamp(128, 32_768);
        candidate.mcp_server_enabled = input.mcp_server_enabled;
        candidate.theme = theme;

        // Persist atomically before updating in-memory state so disk and RAM never diverge on error.
        state
            .config_store
            .save(&candidate)
            .map_err(UserFacingError::from)?;

        let limit = candidate.cache_limit_mb;
        *guard = candidate;
        (server_changed, prev_server_and_user, limit)
    };

    if server_changed {
        if let Some((prev_url, prev_user)) = prev_server_and_user
            && !prev_url.trim().is_empty()
        {
            let _ = state.credential_store.delete(&prev_url, &prev_user);
        }
        state.clear_active_session(true);
    }
    if let Some(ref cache) = state.cache {
        let _ = cache.set_limit_mb(new_cache_limit);
    }

    if let Err(err) = state.sync_mcp_server_runtime(false).await {
        tracing::warn!("MCP server sync error after settings save: {err}");
        // Revert only the MCP enabled flag so disk & runtime stay consistent.
        if let Ok(mut guard) = state.config.lock() {
            let mut reverted = guard.clone();
            reverted.mcp_server_enabled = false;
            let _ = state.config_store.save(&reverted);
            *guard = reverted;
        }
        return Err(mcp_error_to_user_facing(err));
    }

    state.clear_startup_error();
    state.events.publish(AppEvent::ConfigUpdated {
        timestamp: Utc::now(),
    });

    Ok(build_overview(&state))
}

#[tauri::command]
#[specta::specta]
pub fn reset_nextcloud_url(
    state: State<'_, AppState>,
) -> Result<WorkspaceOverview, UserFacingError> {
    let default_url =
        normalize_server_url(&default_nextcloud_url()).map_err(UserFacingError::from)?;

    let (server_changed, prev_server_and_user) = {
        let mut guard = state
            .config
            .lock()
            .map_err(|_| lock_error("Mutex poisoned while resetting Nextcloud URL"))?;

        let server_changed = guard.nextcloud_url != default_url;
        let prev_server_and_user = if server_changed {
            guard
                .nextcloud_login_name
                .clone()
                .map(|user| (guard.nextcloud_url.clone(), user))
        } else {
            None
        };
        let mut candidate = guard.clone();
        candidate.nextcloud_url = default_url;
        if server_changed {
            candidate.nextcloud_login_name = None;
            candidate.pinned_folders.clear();
        }

        state
            .config_store
            .save(&candidate)
            .map_err(UserFacingError::from)?;

        *guard = candidate;
        (server_changed, prev_server_and_user)
    };

    if server_changed {
        if let Some((prev_url, prev_user)) = prev_server_and_user
            && !prev_url.trim().is_empty()
        {
            let _ = state.credential_store.delete(&prev_url, &prev_user);
        }
        state.clear_active_session(true);
    }

    state.clear_startup_error();
    state.events.publish(AppEvent::ConfigUpdated {
        timestamp: Utc::now(),
    });

    Ok(build_overview(&state))
}

#[tauri::command]
#[specta::specta]
pub async fn start_nextcloud_login(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<LoginStartResponse, UserFacingError> {
    let server_url = state.current_config().nextcloud_url;
    let session = initiate_login_flow(&state.http_client, &server_url)
        .await
        .map_err(UserFacingError::from)?;

    let login_url = session.login_url.clone();
    let normalized_server = session.server_url.clone();

    {
        let mut guard = state
            .active_login
            .lock()
            .map_err(|_| lock_error("Mutex poisoned while storing LoginFlowSession"))?;
        *guard = Some(session);
    }

    let browser_opened = app.opener().open_url(&login_url, None::<&str>).is_ok();

    Ok(LoginStartResponse {
        server_url: normalized_server,
        login_url,
        browser_opened,
    })
}

#[tauri::command]
#[specta::specta]
pub async fn poll_nextcloud_login(
    state: State<'_, AppState>,
) -> Result<LoginPollStatusResponse, UserFacingError> {
    let session = {
        let guard = state
            .active_login
            .lock()
            .map_err(|_| lock_error("Mutex poisoned while reading LoginFlowSession"))?;
        guard.clone()
    };

    let Some(session) = session else {
        return Ok(LoginPollStatusResponse {
            completed: false,
            overview: None,
        });
    };

    match poll_login_flow(&state.http_client, &session)
        .await
        .map_err(UserFacingError::from)?
    {
        LoginPollResult::Pending => Ok(LoginPollStatusResponse {
            completed: false,
            overview: None,
        }),
        LoginPollResult::Completed(creds) => {
            let still_active = {
                let guard = state
                    .active_login
                    .lock()
                    .map_err(|_| lock_error("Mutex poisoned while verifying LoginFlowSession"))?;
                guard.as_ref().is_some_and(|active| {
                    active.poll_token == session.poll_token
                        && active.server_url == session.server_url
                })
            };
            if !still_active || state.current_config().nextcloud_url != session.server_url {
                return Ok(LoginPollStatusResponse {
                    completed: false,
                    overview: None,
                });
            }

            // 1. Persist secret in OS Keychain first (never plaintext).
            state
                .credential_store
                .save(&creds)
                .map_err(UserFacingError::from)?;

            // 2. Persist non-secret account pointer in config.json.
            {
                let mut guard = state
                    .config
                    .lock()
                    .map_err(|_| lock_error("Mutex poisoned while saving Nextcloud account"))?;
                let mut candidate = guard.clone();
                candidate.nextcloud_url = creds.server_url.clone();
                candidate.nextcloud_login_name = Some(creds.login_name.clone());
                state
                    .config_store
                    .save(&candidate)
                    .map_err(UserFacingError::from)?;
                *guard = candidate;
            }

            // 3. Activate live WebDAV + SQLite cached storage session.
            state
                .activate_session(creds.clone())
                .map_err(UserFacingError::from)?;
            if let Ok(mut guard) = state.active_login.lock() {
                *guard = None;
            }

            if let Ok(info) = fetch_user_account_info(&state.http_client, &creds).await
                && let Ok(mut guard) = state.account_info.lock()
            {
                *guard = Some(info);
            }

            state.events.publish(AppEvent::ConfigUpdated {
                timestamp: Utc::now(),
            });

            Ok(LoginPollStatusResponse {
                completed: true,
                overview: Some(build_overview(&state)),
            })
        }
    }
}

#[tauri::command]
#[specta::specta]
pub fn cancel_nextcloud_login(state: State<'_, AppState>) -> WorkspaceOverview {
    if let Ok(mut guard) = state.active_login.lock() {
        *guard = None;
    }
    build_overview(&state)
}

#[tauri::command]
#[specta::specta]
pub fn sign_out_nextcloud(
    state: State<'_, AppState>,
) -> Result<WorkspaceOverview, UserFacingError> {
    let (server_url, login_name) = {
        let cfg = state.current_config();
        (cfg.nextcloud_url, cfg.nextcloud_login_name)
    };

    if let Some(ref user) = login_name
        && !server_url.trim().is_empty()
    {
        state
            .credential_store
            .delete(&server_url, user)
            .map_err(UserFacingError::from)?;
    }

    {
        let mut guard = state
            .config
            .lock()
            .map_err(|_| lock_error("Mutex poisoned while signing out"))?;
        let mut candidate = guard.clone();
        candidate.nextcloud_login_name = None;
        state
            .config_store
            .save(&candidate)
            .map_err(UserFacingError::from)?;
        *guard = candidate;
    }

    state.clear_active_session(true);
    state.events.publish(AppEvent::ConfigUpdated {
        timestamp: Utc::now(),
    });

    Ok(build_overview(&state))
}

#[tauri::command]
#[specta::specta]
pub async fn refresh_account_info(
    state: State<'_, AppState>,
) -> Result<Option<UserAccountInfo>, UserFacingError> {
    let creds = {
        let guard = state
            .active_credentials
            .lock()
            .map_err(|_| lock_error("Mutex poisoned while reading active credentials"))?;
        guard.clone()
    };

    let Some(creds) = creds else {
        return Ok(None);
    };

    let info = fetch_user_account_info(&state.http_client, &creds)
        .await
        .map_err(UserFacingError::from)?;

    if let Ok(mut guard) = state.account_info.lock() {
        *guard = Some(info.clone());
    }

    Ok(Some(info))
}

// ---------------------------------------------------------------------------
// Phase 1B: File Explorer, Previewer & Markdown Editor commands
// ---------------------------------------------------------------------------

#[tauri::command]
#[specta::specta]
pub async fn list_files(
    state: State<'_, AppState>,
    path: String,
) -> Result<Vec<FileItemView>, UserFacingError> {
    let service = require_files_service(&state)?;
    service
        .list_folder(&path)
        .await
        .map_err(UserFacingError::from)
}

#[tauri::command]
#[specta::specta]
pub async fn search_files(
    state: State<'_, AppState>,
    path: String,
    query: String,
) -> Result<Vec<FileItemView>, UserFacingError> {
    let service = require_files_service(&state)?;
    service
        .search_folder(&path, &query, 3)
        .await
        .map_err(UserFacingError::from)
}

#[tauri::command]
#[specta::specta]
pub async fn create_folder(
    state: State<'_, AppState>,
    path: String,
) -> Result<(), UserFacingError> {
    let service = require_files_service(&state)?;
    service
        .create_folder(&path)
        .await
        .map_err(UserFacingError::from)?;
    state.events.publish(AppEvent::FileCreated {
        path,
        timestamp: Utc::now(),
    });
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn rename_file(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    from: String,
    to: String,
) -> Result<(), UserFacingError> {
    let (service, account_scope) = require_authenticated_files_service(&state)?;
    let from_path = CloudPath::parse(&from).map_err(UserFacingError::from)?;
    let to_path = CloudPath::parse(&to).map_err(UserFacingError::from)?;
    service
        .rename_item(from_path.as_str(), to_path.as_str())
        .await
        .map_err(UserFacingError::from)?;

    if let Some(ref cache) = state.cache {
        let cache = cache.clone();
        let scope = account_scope.clone();
        let fp = from_path.clone();
        let tp = to_path.clone();
        let _ = tokio::task::spawn_blocking(move || cache.rekey_markdown_drafts(&scope, &fp, &tp))
            .await;
    }

    if let Some(ref docs_store) = state.docs_store {
        let docs_store = docs_store.clone();
        let scope = account_scope;
        let fp = from_path.clone();
        let tp = to_path.clone();
        let _ = tokio::task::spawn_blocking(move || docs_store.reconcile_rename(&scope, &fp, &tp))
            .await;
    }

    let _ = app.emit(
        "fr:files-mutated",
        FilesMutatedEvent {
            kind: "renamed",
            path: from_path.as_str().to_owned(),
            new_path: Some(to_path.as_str().to_owned()),
        },
    );
    state.events.publish(AppEvent::FileRenamed {
        from: from_path.as_str().to_owned(),
        to: to_path.as_str().to_owned(),
        timestamp: Utc::now(),
    });
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn delete_file(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    path: String,
) -> Result<(), UserFacingError> {
    let (service, account_scope) = require_authenticated_files_service(&state)?;
    let parsed = CloudPath::parse(&path).map_err(UserFacingError::from)?;
    service
        .delete_item(parsed.as_str())
        .await
        .map_err(UserFacingError::from)?;
    if let Some(ref docs_store) = state.docs_store {
        let docs_store = docs_store.clone();
        let p = parsed.clone();
        let _ =
            tokio::task::spawn_blocking(move || docs_store.reconcile_delete(&account_scope, &p))
                .await;
    }
    let _ = app.emit(
        "fr:files-mutated",
        FilesMutatedEvent {
            kind: "deleted",
            path: parsed.as_str().to_owned(),
            new_path: None,
        },
    );
    state.events.publish(AppEvent::FileDeleted {
        path: parsed.as_str().to_owned(),
        timestamp: Utc::now(),
    });
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn upload_file_base64(
    state: State<'_, AppState>,
    path: String,
    data_base64: String,
    overwrite: bool,
) -> Result<Etag, UserFacingError> {
    let service = require_files_service(&state)?;
    let raw = BASE64.decode(data_base64.as_bytes()).map_err(|err| {
        UserFacingError::from(FrError::Other(format!("invalid upload payload: {err}")))
    })?;
    let etag = service
        .upload_bytes(&path, Bytes::from(raw), overwrite)
        .await
        .map_err(UserFacingError::from)?;
    state.events.publish(AppEvent::FileCreated {
        path,
        timestamp: Utc::now(),
    });
    Ok(etag)
}

#[tauri::command]
#[specta::specta]
pub fn toggle_pin_folder(
    state: State<'_, AppState>,
    folder_path: String,
) -> Result<WorkspaceOverview, UserFacingError> {
    let parsed = CloudPath::parse(&folder_path).map_err(UserFacingError::from)?;
    let normalized = parsed.as_str().to_owned();

    {
        let mut guard = state
            .config
            .lock()
            .map_err(|_| lock_error("Mutex poisoned while toggling pinned folder"))?;
        let mut candidate = guard.clone();
        if let Some(pos) = candidate
            .pinned_folders
            .iter()
            .position(|p| p == &normalized)
        {
            candidate.pinned_folders.remove(pos);
        } else {
            candidate.pinned_folders.push(normalized);
        }
        state
            .config_store
            .save(&candidate)
            .map_err(UserFacingError::from)?;
        *guard = candidate;
    }

    Ok(build_overview(&state))
}

#[tauri::command]
#[specta::specta]
pub async fn create_markdown_file(
    state: State<'_, AppState>,
    path: String,
    content: String,
) -> Result<SaveMarkdownResponse, UserFacingError> {
    let service = require_files_service(&state)?;
    let cloud_path = CloudPath::parse(&path).map_err(UserFacingError::from)?;
    let etag = service
        .create_markdown(cloud_path.as_str(), &content)
        .await
        .map_err(UserFacingError::from)?;
    state.events.publish(AppEvent::FileCreated {
        path: cloud_path.as_str().to_owned(),
        timestamp: Utc::now(),
    });
    Ok(SaveMarkdownResponse {
        path: cloud_path,
        etag,
    })
}

#[tauri::command]
#[specta::specta]
pub async fn read_markdown_file(
    state: State<'_, AppState>,
    path: String,
    expected_file_id: Option<String>,
) -> Result<MarkdownDocument, UserFacingError> {
    let (service, account_scope) = require_authenticated_files_service(&state)?;
    let (cloud_path, content, etag) = service
        .read_markdown_with_expected_id(&path, expected_file_id.as_deref())
        .await
        .map_err(UserFacingError::from)?;

    let draft = if let Some(ref cache) = state.cache {
        let cache = cache.clone();
        let p = cloud_path.clone();
        let file_id_scope = expected_file_id.clone();
        tokio::task::spawn_blocking(move || {
            cache.get_markdown_draft_scoped(&account_scope, &p, file_id_scope.as_deref())
        })
        .await
        .ok()
        .and_then(|res| res.ok())
        .flatten()
    } else {
        None
    };

    let name = cloud_path.file_name().unwrap_or("document.md").to_owned();
    Ok(MarkdownDocument {
        path: cloud_path,
        name,
        content,
        etag,
        draft,
    })
}

#[tauri::command]
#[specta::specta]
pub async fn save_markdown_file(
    state: State<'_, AppState>,
    path: String,
    content: String,
    expected_etag: Option<Etag>,
    force_overwrite: bool,
    expected_file_id: Option<String>,
) -> Result<SaveMarkdownResponse, UserFacingError> {
    let (service, account_scope) = require_authenticated_files_service(&state)?;
    let cloud_path = CloudPath::parse(&path).map_err(UserFacingError::from)?;
    if !force_overwrite && expected_etag.is_none() {
        return Err(UserFacingError::from(FrError::InvalidInput(
            "Missing server revision (ETag). Reload the file before saving, or confirm overwrite."
                .into(),
        )));
    }
    let etag_arg = if force_overwrite {
        None
    } else {
        expected_etag.as_ref()
    };

    let save_started_at_ms = Utc::now().timestamp_millis();
    let new_etag = service
        .write_markdown_with_expected_id(
            cloud_path.as_str(),
            &content,
            etag_arg,
            expected_file_id.as_deref(),
        )
        .await
        .map_err(UserFacingError::from)?;

    if let Some(ref cache) = state.cache {
        let cache = cache.clone();
        let p = cloud_path.clone();
        let saved_snapshot = content.clone();
        let file_id_scope = expected_file_id.clone();
        let prev_etag_for_rebase = etag_arg.cloned();
        let next_etag_for_rebase = new_etag.clone();
        let _ = tokio::task::spawn_blocking(move || {
            cache.reconcile_markdown_draft_after_save(
                &account_scope,
                &p,
                file_id_scope.as_deref(),
                &saved_snapshot,
                prev_etag_for_rebase
                    .as_ref()
                    .map(|prev| (prev, &next_etag_for_rebase)),
                save_started_at_ms,
            )
        })
        .await;
    }

    state.events.publish(AppEvent::FileUpdated {
        path: cloud_path.as_str().to_owned(),
        etag: new_etag.as_str().to_owned(),
        timestamp: Utc::now(),
    });

    Ok(SaveMarkdownResponse {
        path: cloud_path,
        etag: new_etag,
    })
}

#[tauri::command]
#[specta::specta]
pub async fn save_markdown_copy(
    state: State<'_, AppState>,
    original_path: String,
    content: String,
    expected_file_id: Option<String>,
) -> Result<SaveMarkdownResponse, UserFacingError> {
    let (service, account_scope) = require_authenticated_files_service(&state)?;
    let save_started_at_ms = Utc::now().timestamp_millis();
    let (copy_path, etag) = service
        .save_markdown_as_copy(&original_path, &content)
        .await
        .map_err(UserFacingError::from)?;

    if let Some(ref cache) = state.cache
        && let Ok(orig) = CloudPath::parse(&original_path)
    {
        let cache = cache.clone();
        let saved_snapshot = content.clone();
        let file_id_scope = expected_file_id.clone();
        let _ = tokio::task::spawn_blocking(move || {
            cache.delete_markdown_draft_if_not_newer_scoped(
                &account_scope,
                &orig,
                file_id_scope.as_deref(),
                &saved_snapshot,
                save_started_at_ms,
            )
        })
        .await;
    }

    state.events.publish(AppEvent::FileCreated {
        path: copy_path.as_str().to_owned(),
        timestamp: Utc::now(),
    });

    Ok(SaveMarkdownResponse {
        path: copy_path,
        etag,
    })
}

#[tauri::command]
#[specta::specta]
pub async fn save_markdown_draft(
    state: State<'_, AppState>,
    path: String,
    content: String,
    base_etag: Option<Etag>,
    expected_file_id: Option<String>,
) -> Result<(), UserFacingError> {
    let account_scope = state
        .require_active_account_scope()
        .map_err(UserFacingError::from)?;
    let cloud_path = CloudPath::parse(&path).map_err(UserFacingError::from)?;
    let Some(ref cache) = state.cache else {
        return Err(UserFacingError {
            code: "draft_storage_unavailable".into(),
            title: "Local draft storage unavailable".into(),
            message: "Your changes could not be saved to a local draft.".into(),
            recovery_hint: Some("Use \"Save copy\" to preserve your edits on Nextcloud.".into()),
            technical_details: Some("Local cache store is not initialized.".into()),
        });
    };
    let cache = cache.clone();
    tokio::task::spawn_blocking(move || {
        cache.save_markdown_draft_scoped(
            &account_scope,
            &cloud_path,
            expected_file_id.as_deref(),
            &content,
            base_etag.as_ref(),
        )
    })
    .await
    .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))?
    .map_err(UserFacingError::from)
}

#[tauri::command]
#[specta::specta]
pub async fn discard_markdown_draft(
    state: State<'_, AppState>,
    path: String,
    expected_file_id: Option<String>,
) -> Result<(), UserFacingError> {
    let account_scope = state
        .require_active_account_scope()
        .map_err(UserFacingError::from)?;
    let cloud_path = CloudPath::parse(&path).map_err(UserFacingError::from)?;
    let Some(ref cache) = state.cache else {
        return Ok(());
    };
    let cache = cache.clone();
    tokio::task::spawn_blocking(move || {
        cache.delete_markdown_draft_scoped(&account_scope, &cloud_path, expected_file_id.as_deref())
    })
    .await
    .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))?
    .map_err(UserFacingError::from)
}

#[tauri::command]
#[specta::specta]
pub async fn get_file_preview(
    state: State<'_, AppState>,
    path: String,
    expected_file_id: Option<String>,
) -> Result<FilePreviewPayload, UserFacingError> {
    let service = require_files_service(&state)?;
    let proxy = state.current_media_proxy();
    service
        .build_preview_with_expected_id(
            &path,
            expected_file_id.as_deref(),
            move |cloud_path, transcode_png, pin_file_id, pin_etag| {
                proxy.as_ref().map(|p| {
                    p.media_url_with_identity(cloud_path, transcode_png, pin_file_id, pin_etag)
                })
            },
        )
        .await
        .map_err(UserFacingError::from)
}

#[tauri::command]
#[specta::specta]
pub async fn get_file_thumbnail(
    state: State<'_, AppState>,
    file_id: String,
    width: u32,
    height: u32,
) -> Result<Option<String>, UserFacingError> {
    let service = require_files_service(&state)?;
    service
        .fetch_thumbnail_data_url(&file_id, width.clamp(32, 1024), height.clamp(32, 1024))
        .await
        .map_err(UserFacingError::from)
}

#[tauri::command]
#[specta::specta]
pub fn get_media_proxy_url(
    state: State<'_, AppState>,
    path: String,
) -> Result<Option<String>, UserFacingError> {
    let cloud_path = CloudPath::parse(&path).map_err(UserFacingError::from)?;
    let transcode = fr_preview::needs_png_transcode(cloud_path.file_name().unwrap_or_default());
    Ok(state
        .current_media_proxy()
        .map(|proxy| proxy.media_url(&cloud_path, transcode)))
}

const MAX_NATIVE_OPEN_BYTES: u64 = 256 * 1024 * 1024;
const MAX_OPENED_FILE_DIRS: usize = 20;

fn is_dangerous_executable_name(file_name: &str) -> bool {
    let ext = std::path::Path::new(file_name)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    matches!(
        ext.as_deref(),
        Some(
            "exe"
                | "bat"
                | "cmd"
                | "com"
                | "msi"
                | "msp"
                | "ps1"
                | "psm1"
                | "vbs"
                | "vbe"
                | "js"
                | "jse"
                | "wsf"
                | "wsh"
                | "scr"
                | "pif"
                | "hta"
                | "jar"
                | "app"
                | "command"
                | "sh"
                | "dmg"
                | "pkg"
                | "lnk"
                | "reg"
        )
    )
}

fn sanitize_native_open_filename(raw: &str) -> fr_core::Result<String> {
    let replaced: String = raw
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            c if c.is_control() => '_',
            _ => c,
        })
        .collect();
    let trimmed = replaced.trim_end_matches(['.', ' ']);
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return Err(FrError::InvalidPath(
            "invalid file name for native open".into(),
        ));
    }

    let stem_upper = trimmed.split('.').next().unwrap_or("").to_ascii_uppercase();
    let is_windows_reserved = matches!(
        stem_upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    );
    if is_windows_reserved {
        Ok(format!("_{trimmed}"))
    } else {
        Ok(trimmed.to_owned())
    }
}

fn prune_old_opened_dirs(parent: &std::path::Path) {
    let Ok(entries) = std::fs::read_dir(parent) else {
        return;
    };
    let mut dirs: Vec<(std::time::SystemTime, PathBuf)> = entries
        .flatten()
        .filter_map(|e| {
            let meta = e.metadata().ok()?;
            if !meta.is_dir() {
                return None;
            }
            let modified = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
            Some((modified, e.path()))
        })
        .collect();
    if dirs.len() <= MAX_OPENED_FILE_DIRS {
        return;
    }
    dirs.sort_by_key(|a| std::cmp::Reverse(a.0));
    for (_, stale) in dirs.into_iter().skip(MAX_OPENED_FILE_DIRS) {
        let _ = std::fs::remove_dir_all(stale);
    }
}

#[tauri::command]
#[specta::specta]
pub async fn open_file_in_native_app(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    path: String,
    allow_executable: bool,
    expected_file_id: Option<String>,
) -> Result<String, UserFacingError> {
    let service = require_files_service(&state)?;
    let cloud_path = CloudPath::parse(&path).map_err(UserFacingError::from)?;
    let file_name = cloud_path
        .file_name()
        .ok_or_else(|| {
            UserFacingError::from(FrError::InvalidPath("cannot open root folder".into()))
        })?
        .to_owned();

    if !allow_executable && is_dangerous_executable_name(&file_name) {
        return Err(UserFacingError {
            code: "executable_blocked".into(),
            title: "Executable or script file".into(),
            message: format!(
                "\"{file_name}\" is a program or script from Nextcloud. Opening it could run code on your computer."
            ),
            recovery_hint: Some(
                "Only proceed if you trust the teammate who uploaded this file.".into(),
            ),
            technical_details: None,
        });
    }

    let safe_file_name =
        sanitize_native_open_filename(&file_name).map_err(UserFacingError::from)?;

    let (meta, verified_etag) = match service
        .verify_expected_file_id(&cloud_path, expected_file_id.as_deref())
        .await
        .map_err(UserFacingError::from)?
    {
        Some((verified, etag)) => (verified, Some(etag)),
        None => (
            service
                .storage()
                .stat(&cloud_path)
                .await
                .map_err(UserFacingError::from)?,
            None,
        ),
    };
    if meta.size > MAX_NATIVE_OPEN_BYTES {
        return Err(UserFacingError {
            code: "file_too_large".into(),
            title: "File is too large for quick open".into(),
            message: "This file is larger than 256 MB. Download it directly from Nextcloud in your browser to open it.".into(),
            recovery_hint: None,
            technical_details: Some(format!("size={} bytes", meta.size)),
        });
    }

    let (bytes, etag) = match verified_etag {
        Some(ref expected_etag) => match service
            .storage()
            .read_if_match(&cloud_path, expected_etag)
            .await
        {
            Ok(res) => res,
            Err(FrError::Conflict {
                path: p,
                expected,
                actual,
            }) => {
                service
                    .verify_expected_file_id(&cloud_path, expected_file_id.as_deref())
                    .await
                    .map_err(UserFacingError::from)?;
                return Err(UserFacingError::from(FrError::Conflict {
                    path: p,
                    expected,
                    actual,
                }));
            }
            Err(other) => return Err(UserFacingError::from(other)),
        },
        None => service
            .storage()
            .read(&cloud_path)
            .await
            .map_err(UserFacingError::from)?,
    };

    let safe_etag: String = etag
        .as_str()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(24)
        .collect();

    let opened_root: PathBuf = ConfigStore::default_cache_dir()
        .unwrap_or_else(|_| std::env::temp_dir())
        .join("opened-files");
    let base_dir = opened_root.join(if safe_etag.is_empty() {
        "latest"
    } else {
        safe_etag.as_str()
    });

    let target_path = base_dir.join(&safe_file_name);
    let target_clone = target_path.clone();
    tokio::task::spawn_blocking(move || -> fr_core::Result<()> {
        std::fs::create_dir_all(&base_dir)?;
        std::fs::write(&target_clone, &bytes)?;
        prune_old_opened_dirs(&opened_root);
        Ok(())
    })
    .await
    .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))?
    .map_err(UserFacingError::from)?;

    let path_str = target_path.to_string_lossy().into_owned();
    app.opener()
        .open_path(&path_str, None::<&str>)
        .map_err(|err| {
            UserFacingError::from(FrError::Other(format!(
                "failed to launch default app for '{safe_file_name}': {err}"
            )))
        })?;

    Ok(path_str)
}

// ---------------------------------------------------------------------------
// Phase 2: Dual MCP Server & External MCP Client commands
// ---------------------------------------------------------------------------

/// Maps MCP-specific `FrError` values into accurate, non-technical MCP messages (never blaming Nextcloud).
fn mcp_error_to_user_facing(err: FrError) -> UserFacingError {
    match &err {
        FrError::AuthRequired(_) => UserFacingError {
            code: "mcp_auth_failed".into(),
            title: "External MCP authentication failed".into(),
            message: "The external MCP server rejected the configured Bearer token.".into(),
            recovery_hint: Some(
                "Update the server's Bearer token in MCP / AI and try again.".into(),
            ),
            technical_details: Some(err.to_string()),
        },
        FrError::Network(_) => UserFacingError {
            code: "mcp_network_error".into(),
            title: "Couldn't reach the external MCP server".into(),
            message: "The MCP server did not respond or couldn't be reached.".into(),
            recovery_hint: Some(
                "Check the server URL or command in MCP / AI and confirm the server is running."
                    .into(),
            ),
            technical_details: Some(err.to_string()),
        },
        FrError::InvalidConfig(msg) => UserFacingError {
            code: "mcp_invalid_config".into(),
            title: "Invalid MCP setting".into(),
            message: msg.clone(),
            recovery_hint: Some("Check the values entered in MCP / AI and try again.".into()),
            technical_details: Some(err.to_string()),
        },
        FrError::Other(msg) if msg.contains("failed to bind local MCP Server") => UserFacingError {
            code: "mcp_port_in_use".into(),
            title: "Local MCP port is already in use".into(),
            message: "Another app is already using that local port on this computer.".into(),
            recovery_hint: Some(
                "Pick a different port between 1024 and 65535 (e.g. 38421) and click Apply."
                    .into(),
            ),
            technical_details: Some(err.to_string()),
        },
        FrError::Other(msg) if msg.contains("failed to start stdio MCP process") => {
            UserFacingError {
                code: "mcp_stdio_spawn_failed".into(),
                title: "Couldn't launch local MCP command".into(),
                message: "The configured program couldn't be found or started on this computer."
                    .into(),
                recovery_hint: Some(
                    "Check that the executable is installed and on your PATH, or enter its full path."
                        .into(),
                ),
                technical_details: Some(err.to_string()),
            }
        }
        _ => UserFacingError::from(err),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ConfigureMcpServerRequest {
    pub enabled: bool,
    pub port: u16,
    pub require_write_approval: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ConfigureMcpServerResponse {
    pub status: McpServerStatus,
    pub overview: WorkspaceOverview,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct McpClientConfigSnippetResponse {
    pub endpoint_url: String,
    pub json_snippet: String,
}

#[tauri::command]
#[specta::specta]
pub async fn get_mcp_server_status(
    state: State<'_, AppState>,
) -> Result<McpServerStatus, UserFacingError> {
    Ok(state.mcp_server_status().await)
}

#[tauri::command]
#[specta::specta]
pub async fn configure_mcp_server(
    state: State<'_, AppState>,
    input: ConfigureMcpServerRequest,
) -> Result<ConfigureMcpServerResponse, UserFacingError> {
    if input.port < 1024 {
        return Err(mcp_error_to_user_facing(FrError::InvalidConfig(
            "Choose a local port between 1024 and 65535.".into(),
        )));
    }

    let previous = state.current_config();
    {
        let mut guard = state
            .config
            .lock()
            .map_err(|_| lock_error("Mutex poisoned while saving MCP server settings"))?;
        let mut candidate = guard.clone();
        candidate.mcp_server_enabled = input.enabled;
        candidate.mcp_server_port = input.port;
        candidate.mcp_require_write_approval = input.require_write_approval;
        state
            .config_store
            .save(&candidate)
            .map_err(mcp_error_to_user_facing)?;
        *guard = candidate;
    }

    let status = match state.sync_mcp_server_runtime(false).await {
        Ok(s) => s,
        Err(err) => {
            // Roll back ONLY MCP server fields (preserving any concurrent sign-out, Docs,
            // or other preference saves) and restore previous runtime so config and live state never drift.
            if let Ok(mut guard) = state.config.lock() {
                let mut reverted = guard.clone();
                reverted.mcp_server_enabled = previous.mcp_server_enabled;
                reverted.mcp_server_port = previous.mcp_server_port;
                reverted.mcp_require_write_approval = previous.mcp_require_write_approval;
                let _ = state.config_store.save(&reverted);
                *guard = reverted;
            }
            let _ = state.sync_mcp_server_runtime(false).await;
            return Err(mcp_error_to_user_facing(err));
        }
    };

    state.events.publish(AppEvent::ConfigUpdated {
        timestamp: Utc::now(),
    });

    Ok(ConfigureMcpServerResponse {
        status,
        overview: build_overview(&state),
    })
}

/// Updates ONLY `mcp_require_write_approval` in config and live running server without
/// starting a stopped server or modifying `mcp_server_enabled` / `mcp_server_port`.
#[tauri::command]
#[specta::specta]
pub async fn set_mcp_require_write_approval(
    state: State<'_, AppState>,
    require_write_approval: bool,
) -> Result<ConfigureMcpServerResponse, UserFacingError> {
    {
        let mut guard = state
            .config
            .lock()
            .map_err(|_| lock_error("Mutex poisoned while saving MCP approval setting"))?;
        let mut candidate = guard.clone();
        candidate.mcp_require_write_approval = require_write_approval;
        state
            .config_store
            .save(&candidate)
            .map_err(mcp_error_to_user_facing)?;
        *guard = candidate;
    }

    let status = state
        .update_mcp_require_write_approval(require_write_approval)
        .await;

    state.events.publish(AppEvent::ConfigUpdated {
        timestamp: Utc::now(),
    });

    Ok(ConfigureMcpServerResponse {
        status,
        overview: build_overview(&state),
    })
}

#[tauri::command]
#[specta::specta]
pub async fn get_mcp_client_config_snippet(
    state: State<'_, AppState>,
) -> Result<McpClientConfigSnippetResponse, UserFacingError> {
    let status = state.mcp_server_status().await;
    let endpoint_url = status.endpoint_url.unwrap_or_else(|| {
        let addr = status
            .config
            .bind_host
            .parse::<std::net::IpAddr>()
            .map(|ip| std::net::SocketAddr::new(ip, status.config.port).to_string())
            .unwrap_or_else(|_| format!("{}:{}", status.config.bind_host, status.config.port));
        format!("http://{addr}/mcp")
    });
    let token_store = state.mcp_token_store.clone();
    let token = tokio::task::spawn_blocking(move || token_store.get_or_create_server_token())
        .await
        .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))?
        .map_err(mcp_error_to_user_facing)?;
    let json_snippet = build_client_config_snippet(&endpoint_url, &token);
    Ok(McpClientConfigSnippetResponse {
        endpoint_url,
        json_snippet,
    })
}

#[tauri::command]
#[specta::specta]
pub async fn rotate_mcp_server_token(
    state: State<'_, AppState>,
) -> Result<McpClientConfigSnippetResponse, UserFacingError> {
    let token_store = state.mcp_token_store.clone();
    let token = tokio::task::spawn_blocking(move || token_store.rotate_server_token())
        .await
        .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))?
        .map_err(mcp_error_to_user_facing)?;
    let status = state
        .sync_mcp_server_runtime(true)
        .await
        .map_err(mcp_error_to_user_facing)?;
    let endpoint_url = status.endpoint_url.unwrap_or_else(|| {
        let addr = status
            .config
            .bind_host
            .parse::<std::net::IpAddr>()
            .map(|ip| std::net::SocketAddr::new(ip, status.config.port).to_string())
            .unwrap_or_else(|_| format!("{}:{}", status.config.bind_host, status.config.port));
        format!("http://{addr}/mcp")
    });
    let json_snippet = build_client_config_snippet(&endpoint_url, &token);
    Ok(McpClientConfigSnippetResponse {
        endpoint_url,
        json_snippet,
    })
}

#[tauri::command]
#[specta::specta]
pub fn list_mcp_audit_log(state: State<'_, AppState>) -> Vec<McpAuditEntry> {
    state.mcp_audit.list()
}

#[tauri::command]
#[specta::specta]
pub fn clear_mcp_audit_log(state: State<'_, AppState>) {
    state.mcp_audit.clear();
}

#[tauri::command]
#[specta::specta]
pub fn list_pending_mcp_approvals(state: State<'_, AppState>) -> Vec<PendingWriteApproval> {
    state.mcp_approvals.list_pending()
}

#[tauri::command]
#[specta::specta]
pub fn resolve_mcp_approval(state: State<'_, AppState>, approval_id: String, allow: bool) -> bool {
    state.mcp_approvals.resolve(&approval_id, allow)
}

#[tauri::command]
#[specta::specta]
pub async fn list_external_mcp_servers(
    state: State<'_, AppState>,
) -> Result<Vec<ExternalMcpServerView>, UserFacingError> {
    let client = state.mcp_client.clone();
    tokio::task::spawn_blocking(move || client.list_servers())
        .await
        .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))
}

#[tauri::command]
#[specta::specta]
pub async fn upsert_external_mcp_server(
    state: State<'_, AppState>,
    server: ExternalMcpServer,
    bearer_token: Option<String>,
) -> Result<Vec<ExternalMcpServerView>, UserFacingError> {
    let client = state.mcp_client.clone();
    tokio::task::spawn_blocking(move || client.upsert_server(server, bearer_token))
        .await
        .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))?
        .map_err(mcp_error_to_user_facing)
}

#[tauri::command]
#[specta::specta]
pub async fn delete_external_mcp_server(
    state: State<'_, AppState>,
    server_id: String,
) -> Result<Vec<ExternalMcpServerView>, UserFacingError> {
    let client = state.mcp_client.clone();
    tokio::task::spawn_blocking(move || client.delete_server(&server_id))
        .await
        .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))?
        .map_err(mcp_error_to_user_facing)
}

#[tauri::command]
#[specta::specta]
pub async fn sync_team_mcp_servers(
    state: State<'_, AppState>,
) -> Result<Vec<ExternalMcpServerView>, UserFacingError> {
    let service = require_files_service(&state)?;
    state
        .mcp_client
        .sync_from_nextcloud(service.storage().as_ref())
        .await
        .map_err(|err| match err {
            FrError::NotFound(_) => UserFacingError {
                code: "team_mcp_registry_missing".into(),
                title: "No shared team MCP registry found".into(),
                message: "Your Nextcloud workspace doesn't have a /_FR_App/mcp-servers.json file yet.".into(),
                recovery_hint: Some("Ask your team admin to create /_FR_App/mcp-servers.json, or add servers manually.".into()),
                technical_details: None,
            },
            FrError::Serialization(ref se) => UserFacingError {
                code: "team_mcp_registry_invalid".into(),
                title: "Shared MCP registry couldn't be read".into(),
                message: "The team file /_FR_App/mcp-servers.json is not valid JSON.".into(),
                recovery_hint: Some("Fix the JSON syntax in Nextcloud and try syncing again.".into()),
                technical_details: Some(se.to_string()),
            },
            other => UserFacingError::from(other),
        })
}

#[tauri::command]
#[specta::specta]
pub async fn discover_external_mcp_tools(
    state: State<'_, AppState>,
    server_id: String,
) -> Result<Vec<ExternalMcpTool>, UserFacingError> {
    state
        .mcp_client
        .discover_tools(&server_id)
        .await
        .map_err(mcp_error_to_user_facing)
}

#[tauri::command]
#[specta::specta]
pub async fn test_external_mcp_tool(
    state: State<'_, AppState>,
    server_id: String,
    tool_name: String,
    arguments_json: String,
) -> Result<McpToolCallOutput, UserFacingError> {
    let args: serde_json::Value = if arguments_json.trim().is_empty() {
        serde_json::json!({})
    } else {
        serde_json::from_str(&arguments_json).map_err(|err| {
            mcp_error_to_user_facing(FrError::InvalidConfig(format!(
                "Tool arguments must be valid JSON: {err}"
            )))
        })?
    };
    state
        .mcp_client
        .call_tool(&server_id, &tool_name, args)
        .await
        .map_err(mcp_error_to_user_facing)
}

// ---------------------------------------------------------------------------
// Phase 3: Automation Workflows & Finance Ledger commands
// ---------------------------------------------------------------------------

#[tauri::command]
#[specta::specta]
pub async fn list_workflows(
    state: State<'_, AppState>,
) -> Result<Vec<WorkflowDefinition>, UserFacingError> {
    let store = state.workflow_runner.store().clone();
    tokio::task::spawn_blocking(move || store.list_workflows())
        .await
        .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))?
        .map_err(UserFacingError::from)
}

#[tauri::command]
#[specta::specta]
pub async fn upsert_workflow(
    state: State<'_, AppState>,
    workflow: WorkflowDefinition,
) -> Result<Vec<WorkflowDefinition>, UserFacingError> {
    let store = state.workflow_runner.store().clone();
    tokio::task::spawn_blocking(move || {
        store.upsert_workflow(workflow)?;
        store.list_workflows()
    })
    .await
    .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))?
    .map_err(UserFacingError::from)
}

#[tauri::command]
#[specta::specta]
pub async fn delete_workflow(
    state: State<'_, AppState>,
    workflow_id: String,
) -> Result<Vec<WorkflowDefinition>, UserFacingError> {
    let store = state.workflow_runner.store().clone();
    tokio::task::spawn_blocking(move || {
        store.delete_workflow(&workflow_id)?;
        store.list_workflows()
    })
    .await
    .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))?
    .map_err(UserFacingError::from)
}

#[tauri::command]
#[specta::specta]
pub async fn run_workflow_now(
    state: State<'_, AppState>,
    workflow_id: String,
) -> Result<WorkflowRunRecord, UserFacingError> {
    let service = require_files_service(&state)?;
    state
        .workflow_runner
        .run_workflow(&workflow_id, "manual", service.storage().as_ref())
        .await
        .map_err(UserFacingError::from)
}

#[tauri::command]
#[specta::specta]
pub async fn list_workflow_runs(
    state: State<'_, AppState>,
    workflow_id: Option<String>,
    limit: u32,
) -> Result<Vec<WorkflowRunRecord>, UserFacingError> {
    let store = state.workflow_runner.store().clone();
    tokio::task::spawn_blocking(move || store.list_runs(workflow_id.as_deref(), limit as usize))
        .await
        .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))?
        .map_err(UserFacingError::from)
}

#[tauri::command]
#[specta::specta]
pub async fn sync_workflows_from_nextcloud(
    state: State<'_, AppState>,
) -> Result<WorkflowSyncReport, UserFacingError> {
    let service = require_files_service(&state)?;
    state
        .workflow_runner
        .sync_from_nextcloud(service.storage().as_ref())
        .await
        .map_err(|err| match err {
            FrError::NotFound(_) => UserFacingError {
                code: "team_workflows_missing".into(),
                title: "No shared team workflows folder found".into(),
                message: "Your Nextcloud workspace doesn't have a /_FR_App/workflows/ folder yet."
                    .into(),
                recovery_hint: Some(
                    "Click Share to Nextcloud on any workflow to create the shared folder automatically."
                        .into(),
                ),
                technical_details: None,
            },
            other => UserFacingError::from(other),
        })
}

#[tauri::command]
#[specta::specta]
pub async fn push_workflow_to_nextcloud(
    state: State<'_, AppState>,
    workflow_id: String,
) -> Result<String, UserFacingError> {
    let service = require_files_service(&state)?;
    let path = state
        .workflow_runner
        .push_to_nextcloud(&workflow_id, service.storage().as_ref())
        .await
        .map_err(|err| match err {
            FrError::Conflict { .. } => UserFacingError {
                code: "workflow_conflict".into(),
                title: "A teammate updated this workflow on Nextcloud".into(),
                message:
                    "Another version of this workflow already exists in /_FR_App/workflows/."
                        .into(),
                recovery_hint: Some(
                    "Click Sync from Nextcloud first to pull the latest version before sharing changes."
                        .into(),
                ),
                technical_details: Some(err.to_string()),
            },
            other => UserFacingError::from(other),
        })?;
    Ok(path.as_str().to_owned())
}

#[tauri::command]
#[specta::specta]
pub async fn list_finance_entries(
    state: State<'_, AppState>,
) -> Result<Vec<FinanceEntry>, UserFacingError> {
    let ledger = state.finance_ledger.clone();
    let scope = state
        .require_active_account_scope()
        .map_err(UserFacingError::from)?;
    tokio::task::spawn_blocking(move || ledger.list_entries(&scope))
        .await
        .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))?
        .map_err(UserFacingError::from)
}

#[tauri::command]
#[specta::specta]
pub async fn upsert_finance_entry(
    state: State<'_, AppState>,
    input: UpsertFinanceEntryRequest,
) -> Result<FinanceEntry, UserFacingError> {
    let ledger = state.finance_ledger.clone();
    let scope = state
        .require_active_account_scope()
        .map_err(UserFacingError::from)?;
    let entry = tokio::task::spawn_blocking(move || ledger.upsert_entry(&scope, input))
        .await
        .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))?
        .map_err(UserFacingError::from)?;
    state.events.publish(AppEvent::FinanceEntryChanged {
        entry_id: entry.id.clone(),
        timestamp: Utc::now(),
    });
    Ok(entry)
}

#[tauri::command]
#[specta::specta]
pub async fn delete_finance_entry(
    state: State<'_, AppState>,
    entry_id: String,
) -> Result<(), UserFacingError> {
    let ledger = state.finance_ledger.clone();
    let scope = state
        .require_active_account_scope()
        .map_err(UserFacingError::from)?;
    let id_clone = entry_id.clone();
    tokio::task::spawn_blocking(move || ledger.delete_entry(&scope, &id_clone))
        .await
        .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))?
        .map_err(UserFacingError::from)?;
    state.events.publish(AppEvent::FinanceEntryChanged {
        entry_id,
        timestamp: Utc::now(),
    });
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn get_finance_summary(
    state: State<'_, AppState>,
) -> Result<Vec<FinanceCurrencySummary>, UserFacingError> {
    let ledger = state.finance_ledger.clone();
    let scope = state
        .require_active_account_scope()
        .map_err(UserFacingError::from)?;
    tokio::task::spawn_blocking(move || ledger.summarize(&scope))
        .await
        .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))?
        .map_err(UserFacingError::from)
}

#[tauri::command]
#[specta::specta]
pub async fn export_finance_csv(state: State<'_, AppState>) -> Result<String, UserFacingError> {
    let ledger = state.finance_ledger.clone();
    let scope = state
        .require_active_account_scope()
        .map_err(UserFacingError::from)?;
    tokio::task::spawn_blocking(move || ledger.export_csv(&scope))
        .await
        .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))?
        .map_err(UserFacingError::from)
}

#[tauri::command]
#[specta::specta]
pub fn set_finance_folder(
    state: State<'_, AppState>,
    folder_path: String,
) -> Result<WorkspaceOverview, UserFacingError> {
    let parsed = CloudPath::parse(&folder_path).map_err(UserFacingError::from)?;
    {
        let mut guard = state
            .config
            .lock()
            .map_err(|_| lock_error("Mutex poisoned while saving finance folder"))?;
        let mut candidate = guard.clone();
        candidate.finance_folder = parsed.as_str().to_owned();
        state
            .config_store
            .save(&candidate)
            .map_err(UserFacingError::from)?;
        *guard = candidate;
    }
    state.events.publish(AppEvent::ConfigUpdated {
        timestamp: Utc::now(),
    });
    Ok(build_overview(&state))
}

// ---------------------------------------------------------------------------
// Phase 4: Signed Auto-Updater commands (Plan 08)
// ---------------------------------------------------------------------------

const DEFAULT_UPDATER_ENDPOINT: &str =
    "https://github.com/foerderacer/fr_universal_app/releases/latest/download/latest.json";
const DEFAULT_RELEASES_PAGE_URL: &str = "https://github.com/foerderacer/fr_universal_app/releases";
const UPDATER_CHECK_TIMEOUT_SECS: u64 = 10;

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateCheckResult {
    pub configured: bool,
    pub available: bool,
    pub skipped: bool,
    pub current_version: String,
    pub latest_version: Option<String>,
    pub notes: Option<String>,
    pub release_url: String,
    pub last_checked_at: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSafetyStatus {
    pub safe_to_restart: bool,
    pub pending_drafts_count: u32,
    pub running_workflows_count: u32,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgressEvent {
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub percent: Option<u8>,
}

/// Parses one or more comma-separated updater endpoint URLs, enforcing strict `https://`.
pub(crate) fn parse_updater_endpoints(
    raw: Option<&str>,
) -> Result<Vec<tauri::Url>, UserFacingError> {
    let source = raw
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_UPDATER_ENDPOINT);
    let mut urls = Vec::new();
    for piece in source.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        let parsed = tauri::Url::parse(piece).map_err(|err| UserFacingError {
            code: "updater_invalid_endpoint".into(),
            title: "Updater configuration error".into(),
            message: "The built-in update server address is invalid.".into(),
            recovery_hint: None,
            technical_details: Some(err.to_string()),
        })?;
        if parsed.scheme() != "https" {
            return Err(UserFacingError {
                code: "updater_invalid_endpoint".into(),
                title: "Updater configuration error".into(),
                message: "The built-in update server address must use HTTPS.".into(),
                recovery_hint: None,
                technical_details: Some(piece.to_owned()),
            });
        }
        urls.push(parsed);
    }
    if urls.is_empty() {
        return Err(UserFacingError {
            code: "updater_invalid_endpoint".into(),
            title: "Updater configuration error".into(),
            message: "No valid HTTPS update endpoints are configured.".into(),
            recovery_hint: None,
            technical_details: None,
        });
    }
    Ok(urls)
}

/// Determines whether `available_version` should be offered to the user given an optional skipped version.
pub(crate) fn should_offer_update(available_version: &str, skipped_version: Option<&str>) -> bool {
    let normalized = available_version.trim().trim_start_matches('v');
    match skipped_version.map(|s| s.trim().trim_start_matches('v')) {
        Some(skipped) if !skipped.is_empty() => skipped != normalized,
        _ => true,
    }
}

/// Evaluates whether it is safe to run the installer and restart without risking unsaved edits.
pub(crate) fn evaluate_pre_restart_safety(
    pending_drafts_count: u32,
    running_workflows_count: u32,
) -> UpdateSafetyStatus {
    let mut warnings = Vec::new();
    if pending_drafts_count > 0 {
        warnings.push(format!(
            "You have {pending_drafts_count} unsaved Markdown draft{} stored locally. Save or discard before restarting.",
            if pending_drafts_count == 1 { "" } else { "s" }
        ));
    }
    if running_workflows_count > 0 {
        warnings.push(format!(
            "{running_workflows_count} automation workflow{} currently running and will be interrupted by a restart.",
            if running_workflows_count == 1 { " is" } else { "s are" }
        ));
    }
    UpdateSafetyStatus {
        safe_to_restart: warnings.is_empty(),
        pending_drafts_count,
        running_workflows_count,
        warnings,
    }
}

fn release_url_for_version(version: Option<&str>) -> String {
    match version
        .map(|v| v.trim().trim_start_matches('v'))
        .filter(|v| !v.is_empty())
    {
        Some(v) => format!("{DEFAULT_RELEASES_PAGE_URL}/tag/v{v}"),
        None => DEFAULT_RELEASES_PAGE_URL.to_owned(),
    }
}

fn build_configured_updater(
    app: &tauri::AppHandle,
    state: &AppState,
) -> Option<Result<tauri_plugin_updater::Updater, UserFacingError>> {
    let pubkey = option_env!("FR_UPDATER_PUBKEY")
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let urls = match parse_updater_endpoints(option_env!("FR_UPDATER_ENDPOINT")) {
        Ok(u) => u,
        Err(err) => return Some(Err(err)),
    };
    let cache_for_exit = state.cache.clone();
    let built = app
        .updater_builder()
        .pubkey(pubkey)
        .timeout(std::time::Duration::from_secs(UPDATER_CHECK_TIMEOUT_SECS))
        .on_before_exit(move || {
            // Last-chance SQLite WAL checkpoint before Windows NSIS exits the process.
            if let Some(ref cache) = cache_for_exit {
                cache.flush_wal();
            }
        })
        .endpoints(urls)
        .and_then(|b| b.build())
        .map_err(|err| UserFacingError {
            code: "updater_init_failed".into(),
            title: "Couldn't initialize updater".into(),
            message: "Automatic update checking isn't available in this build.".into(),
            recovery_hint: Some(
                "You can still download new versions manually from GitHub Releases.".into(),
            ),
            technical_details: Some(err.to_string()),
        });
    Some(built)
}

fn record_last_update_check(state: &AppState) -> String {
    let now = Utc::now().to_rfc3339();
    if let Ok(mut guard) = state.config.lock() {
        let mut candidate = guard.clone();
        candidate.last_update_check_at = Some(now.clone());
        if state.config_store.save(&candidate).is_ok() {
            *guard = candidate;
        }
    }
    now
}

/// Shared update-check implementation called by both manual Settings checks and the 6h background loop.
pub(crate) async fn perform_update_check(
    app: &tauri::AppHandle,
    state: &AppState,
) -> Result<AppUpdateCheckResult, UserFacingError> {
    let current_version = env!("CARGO_PKG_VERSION").to_owned();
    let cfg = state.current_config();
    let Some(updater_res) = build_configured_updater(app, state) else {
        return Ok(AppUpdateCheckResult {
            configured: false,
            available: false,
            skipped: false,
            current_version,
            latest_version: None,
            notes: None,
            release_url: DEFAULT_RELEASES_PAGE_URL.to_owned(),
            last_checked_at: cfg.last_update_check_at,
            message: "Automatic updates aren't enabled in this build (no updater signing key embedded). Check GitHub Releases manually for newer installers.".into(),
        });
    };
    let updater = updater_res?;
    match updater.check().await {
        Ok(Some(update)) => {
            let checked_at = record_last_update_check(state);
            let skipped = !should_offer_update(&update.version, cfg.skipped_update_version.as_deref());
            let release_url = release_url_for_version(Some(&update.version));
            Ok(AppUpdateCheckResult {
                configured: true,
                available: true,
                skipped,
                current_version,
                latest_version: Some(update.version.clone()),
                notes: update.body.clone(),
                release_url,
                last_checked_at: Some(checked_at),
                message: if skipped {
                    format!("Version {} is available (currently skipped).", update.version)
                } else {
                    format!("A new version ({}) of FR Universal App is ready.", update.version)
                },
            })
        }
        Ok(None) => {
            let checked_at = record_last_update_check(state);
            Ok(AppUpdateCheckResult {
                configured: true,
                available: false,
                skipped: false,
                current_version: current_version.clone(),
                latest_version: Some(current_version),
                notes: None,
                release_url: DEFAULT_RELEASES_PAGE_URL.to_owned(),
                last_checked_at: Some(checked_at),
                message: "You're running the latest version of FR Universal App.".into(),
            })
        }
        Err(err) => Err(UserFacingError {
            code: "updater_check_failed".into(),
            title: "Couldn't check for updates".into(),
            message: "We couldn't reach GitHub Releases right now.".into(),
            recovery_hint: Some(
                "Check your internet connection, try again later, or download the latest installer from GitHub Releases."
                    .into(),
            ),
            technical_details: Some(err.to_string()),
        }),
    }
}

#[tauri::command]
#[specta::specta]
pub async fn check_for_app_update(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<AppUpdateCheckResult, UserFacingError> {
    perform_update_check(&app, &state).await
}

async fn collect_update_safety_status(state: &AppState) -> UpdateSafetyStatus {
    let running_workflows = state.workflow_runner.active_run_count();
    let cache = state.cache.clone();
    let scope = state.active_account_scope();
    let pending_drafts = tokio::task::spawn_blocking(move || {
        cache
            .as_ref()
            .and_then(|c| c.count_markdown_drafts(Some(&scope)).ok())
            .unwrap_or(0)
    })
    .await
    .unwrap_or(0);
    let mut safety = evaluate_pre_restart_safety(pending_drafts, running_workflows);
    let active_slices = state.slicer_jobs.active_job_count();
    if active_slices > 0 {
        safety.safe_to_restart = false;
        safety.warnings.push(format!(
            "{active_slices} 3D slicing job{} currently running — wait or cancel before restarting.",
            if active_slices == 1 { " is" } else { "s are" }
        ));
    }
    if state.slicer_presets.has_material_draft() {
        safety.pending_drafts_count = safety.pending_drafts_count.saturating_add(1);
        safety.safe_to_restart = false;
        safety
            .warnings
            .push("You have an unsaved custom 3D filament preset draft in the 3D Slicer.".into());
    }
    safety
}

#[tauri::command]
#[specta::specta]
pub async fn get_update_safety_status(
    state: State<'_, AppState>,
) -> Result<UpdateSafetyStatus, UserFacingError> {
    Ok(collect_update_safety_status(&state).await)
}

#[tauri::command]
#[specta::specta]
pub fn skip_app_update(
    state: State<'_, AppState>,
    version: String,
) -> Result<WorkspaceOverview, UserFacingError> {
    let cleaned = version.trim().trim_start_matches('v').to_owned();
    if cleaned.is_empty() || cleaned.len() > 64 {
        return Err(UserFacingError::from(FrError::InvalidInput(
            "Invalid version to skip.".into(),
        )));
    }
    {
        let mut guard = state
            .config
            .lock()
            .map_err(|_| lock_error("Mutex poisoned while saving skipped update version"))?;
        let mut candidate = guard.clone();
        candidate.skipped_update_version = Some(cleaned);
        state
            .config_store
            .save(&candidate)
            .map_err(UserFacingError::from)?;
        *guard = candidate;
    }
    Ok(build_overview(&state))
}

#[tauri::command]
#[specta::specta]
pub fn clear_skipped_app_update(
    state: State<'_, AppState>,
) -> Result<WorkspaceOverview, UserFacingError> {
    {
        let mut guard = state
            .config
            .lock()
            .map_err(|_| lock_error("Mutex poisoned while clearing skipped update version"))?;
        let mut candidate = guard.clone();
        candidate.skipped_update_version = None;
        state
            .config_store
            .save(&candidate)
            .map_err(UserFacingError::from)?;
        *guard = candidate;
    }
    Ok(build_overview(&state))
}

#[tauri::command]
#[specta::specta]
pub async fn install_app_update(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    force: bool,
) -> Result<(), UserFacingError> {
    let Some(updater_res) = build_configured_updater(&app, &state) else {
        return Err(UserFacingError {
            code: "updater_not_configured".into(),
            title: "Auto-updates not enabled in this build".into(),
            message: "Download official releases from GitHub Releases to receive signed updates."
                .into(),
            recovery_hint: None,
            technical_details: None,
        });
    };

    // Pre-restart safety gate MUST run BEFORE download_and_install because on Windows
    // the NSIS installer automatically terminates the running process during install (H7).
    if !force {
        let safety = collect_update_safety_status(&state).await;
        if !safety.safe_to_restart {
            return Err(UserFacingError {
                code: "update_unsafe_to_restart".into(),
                title: "Save your work before installing".into(),
                message: safety.warnings.join(" "),
                recovery_hint: Some(
                    "Save your open drafts or wait for active workflows/slicing jobs to finish, or confirm you want to continue anyway."
                        .into(),
                ),
                technical_details: None,
            });
        }
    }

    if let Some(ref cache) = state.cache {
        let cache_clone = cache.clone();
        let _ = tokio::task::spawn_blocking(move || cache_clone.flush_wal()).await;
    }

    let updater = updater_res?;
    let Some(update) = updater.check().await.map_err(|err| UserFacingError {
        code: "updater_check_failed".into(),
        title: "Couldn't download update".into(),
        message: "We couldn't reach GitHub Releases right now.".into(),
        recovery_hint: Some(
            "Try again in a moment, or download the latest installer from GitHub Releases.".into(),
        ),
        technical_details: Some(err.to_string()),
    })?
    else {
        return Ok(());
    };

    let downloaded = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
    let last_emit = std::sync::Arc::new(std::sync::Mutex::new((
        Option::<u8>::None,
        std::time::Instant::now()
            .checked_sub(std::time::Duration::from_secs(1))
            .unwrap_or_else(std::time::Instant::now),
    )));
    let app_for_progress = app.clone();
    let downloaded_for_cb = downloaded.clone();
    let last_emit_for_cb = last_emit.clone();
    let app_for_done = app.clone();

    update
        .download_and_install(
            move |chunk_len, content_length| {
                let prev = downloaded_for_cb
                    .fetch_add(chunk_len as u64, std::sync::atomic::Ordering::Relaxed);
                let total_so_far = prev.saturating_add(chunk_len as u64);
                let percent = content_length
                    .and_then(|total| total_so_far.saturating_mul(100).checked_div(total))
                    .map(|pct| pct.min(100) as u8);

                // Throttle IPC progress events to avoid saturating the WebView on large installers.
                let should_emit = if let Ok(mut guard) = last_emit_for_cb.lock() {
                    let pct_changed = percent.is_some() && percent != guard.0;
                    let interval_elapsed =
                        guard.1.elapsed() >= std::time::Duration::from_millis(100);
                    if pct_changed || interval_elapsed {
                        guard.0 = percent;
                        guard.1 = std::time::Instant::now();
                        true
                    } else {
                        false
                    }
                } else {
                    false
                };

                if should_emit {
                    let payload = UpdateProgressEvent {
                        downloaded_bytes: total_so_far,
                        total_bytes: content_length,
                        percent,
                    };
                    let _ = app_for_progress.emit("app://update-progress", &payload);
                }
            },
            move || {
                let final_bytes = downloaded.load(std::sync::atomic::Ordering::Relaxed);
                let _ = app_for_done.emit(
                    "app://update-progress",
                    &UpdateProgressEvent {
                        downloaded_bytes: final_bytes,
                        total_bytes: Some(final_bytes),
                        percent: Some(100),
                    },
                );
            },
        )
        .await
        .map_err(|err| UserFacingError {
            code: "updater_install_failed".into(),
            title: "Update installation failed".into(),
            message: "The signed update couldn't be installed right now.".into(),
            recovery_hint: Some(
                "Try again or download the latest installer from GitHub Releases.".into(),
            ),
            technical_details: Some(err.to_string()),
        })?;
    app.restart();
}

// ---------------------------------------------------------------------------
// Plan 06: Nextcloud Talk Integration (Chat-only + Pure File-ID References)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TalkMessagesEvent {
    pub token: String,
    pub messages: Vec<TalkMessage>,
    pub last_given: Option<i64>,
}

/// Maps Talk-specific errors to domain-accurate, non-technical messages (never file-centric
/// copy like "File changed on server" or "Sign in required" for a 403 room permission denial).
fn talk_error_to_user_facing(err: FrError) -> UserFacingError {
    match &err {
        FrError::NotFound(_) => UserFacingError {
            code: "talk_not_found".into(),
            title: "Conversation or message not found".into(),
            message: "This Nextcloud Talk conversation or message is no longer available.".into(),
            recovery_hint: Some("Refresh your conversation list to sync the latest rooms.".into()),
            technical_details: Some(err.to_string()),
        },
        FrError::Network(msg) if msg.contains("talk_maintenance:") => UserFacingError {
            code: "talk_maintenance".into(),
            title: "Nextcloud is in maintenance mode".into(),
            message: "Your Nextcloud server is temporarily undergoing maintenance.".into(),
            recovery_hint: Some("Wait a few minutes and try again.".into()),
            technical_details: Some(msg.clone()),
        },
        FrError::Network(msg) if msg.contains("talk_rate_limit:") => UserFacingError {
            code: "talk_rate_limit".into(),
            title: "Nextcloud Talk is temporarily busy".into(),
            message:
                "Too many chat requests were sent in a short time. Slowing down automatically."
                    .into(),
            recovery_hint: Some("Wait a few seconds before sending again.".into()),
            technical_details: Some(msg.clone()),
        },
        FrError::Other(msg) if msg.contains("talk_upgrade_required:") => {
            let clean = msg
                .split_once("talk_upgrade_required:")
                .map(|(_, rest)| rest.trim())
                .unwrap_or("Your Nextcloud server requires a newer version of FR Universal App.");
            UserFacingError {
                code: "talk_upgrade_required".into(),
                title: "App update required for Talk".into(),
                message: clean.to_owned(),
                recovery_hint: Some(
                    "Open Settings → About & App Updates to install the latest version.".into(),
                ),
                technical_details: Some(msg.clone()),
            }
        }
        FrError::RemoteRejected { message, details } => UserFacingError {
            code: "talk_bad_request".into(),
            title: "Nextcloud Talk couldn't complete that action".into(),
            message: message.clone(),
            recovery_hint: Some(
                "Try again, or expand technical details if the problem persists.".into(),
            ),
            technical_details: details.clone(),
        },
        _ => UserFacingError::from(err),
    }
}

fn f64_to_i64_id(val: f64) -> Result<i64, UserFacingError> {
    if !val.is_finite() || val.fract() != 0.0 || val < 0.0 || val > (i64::MAX as f64) {
        return Err(UserFacingError::from(FrError::InvalidInput(
            "Invalid message identifier.".into(),
        )));
    }
    Ok(val as i64)
}

#[tauri::command]
#[specta::specta]
pub async fn get_talk_capabilities(
    state: State<'_, AppState>,
) -> Result<TalkCapabilities, UserFacingError> {
    let client = state.talk_client().map_err(talk_error_to_user_facing)?;
    let caps = client
        .fetch_capabilities()
        .await
        .map_err(talk_error_to_user_facing)?;
    if let Ok(mut guard) = state.talk_capabilities.lock() {
        *guard = Some(caps.clone());
    }
    Ok(caps)
}

#[tauri::command]
#[specta::specta]
pub async fn list_talk_rooms(
    state: State<'_, AppState>,
    modified_since: Option<f64>,
) -> Result<TalkRoomsPage, UserFacingError> {
    let client = state.talk_client().map_err(talk_error_to_user_facing)?;
    let scope = state
        .require_active_account_scope()
        .map_err(talk_error_to_user_facing)?;
    let since = modified_since.map(f64_to_i64_id).transpose()?;

    match client.list_rooms(since).await {
        Ok(page) => {
            if !page.rooms.is_empty() || since.is_none() {
                let cache = state.talk_cache.clone();
                let rooms_clone = page.rooms.clone();
                let replace = since.is_none();
                let _ = tokio::task::spawn_blocking(move || {
                    cache.put_rooms(&scope, &rooms_clone, replace)
                })
                .await;
            }
            Ok(page)
        }
        Err(FrError::Network(_)) => {
            let cache = state.talk_cache.clone();
            let cached = tokio::task::spawn_blocking(move || cache.list_rooms(&scope))
                .await
                .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))?
                .map_err(talk_error_to_user_facing)?;
            Ok(TalkRoomsPage {
                rooms: cached,
                modified_before: None,
                from_cache: true,
            })
        }
        Err(other) => Err(talk_error_to_user_facing(other)),
    }
}

#[tauri::command]
#[specta::specta]
pub async fn create_talk_room(
    state: State<'_, AppState>,
    input: CreateTalkRoomRequest,
) -> Result<TalkRoom, UserFacingError> {
    let client = state.talk_client().map_err(talk_error_to_user_facing)?;
    let scope = state
        .require_active_account_scope()
        .map_err(talk_error_to_user_facing)?;
    let room = client
        .create_room(&input)
        .await
        .map_err(talk_error_to_user_facing)?;
    let cache = state.talk_cache.clone();
    let room_clone = room.clone();
    let _ =
        tokio::task::spawn_blocking(move || cache.put_rooms(&scope, &[room_clone], false)).await;
    Ok(room)
}

#[tauri::command]
#[specta::specta]
pub async fn toggle_talk_room_favorite(
    state: State<'_, AppState>,
    token: String,
    favorite: bool,
) -> Result<(), UserFacingError> {
    let client = state.talk_client().map_err(talk_error_to_user_facing)?;
    client
        .set_favorite(&token, favorite)
        .await
        .map_err(talk_error_to_user_facing)
}

#[tauri::command]
#[specta::specta]
pub async fn leave_talk_room(
    state: State<'_, AppState>,
    token: String,
) -> Result<(), UserFacingError> {
    let client = state.talk_client().map_err(talk_error_to_user_facing)?;
    state.stop_talk_polling();
    client
        .leave_room(&token)
        .await
        .map_err(talk_error_to_user_facing)
}

#[tauri::command]
#[specta::specta]
pub async fn get_talk_messages(
    state: State<'_, AppState>,
    token: String,
    before_message_id: Option<f64>,
    limit: u32,
) -> Result<TalkMessagesPage, UserFacingError> {
    let token = validate_room_token(&token)
        .map_err(talk_error_to_user_facing)?
        .to_owned();
    let client = state.talk_client().map_err(talk_error_to_user_facing)?;
    let scope = state
        .require_active_account_scope()
        .map_err(talk_error_to_user_facing)?;
    let before = before_message_id.map(f64_to_i64_id).transpose()?;

    match client
        .fetch_messages(&token, false, before, limit, 15)
        .await
    {
        Ok(page) => {
            let cache = state.talk_cache.clone();
            let tok = token.clone();
            let msgs = page.messages.clone();
            let _ =
                tokio::task::spawn_blocking(move || cache.put_messages(&scope, &tok, &msgs)).await;
            Ok(page)
        }
        Err(FrError::Network(_)) if before.is_none() => {
            let cache = state.talk_cache.clone();
            let tok = token.clone();
            let cached = tokio::task::spawn_blocking(move || {
                cache.list_messages(&scope, &tok, limit as usize)
            })
            .await
            .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))?
            .map_err(talk_error_to_user_facing)?;
            Ok(TalkMessagesPage {
                messages: cached,
                last_given: None,
                last_common_read: None,
                from_cache: true,
            })
        }
        Err(other) => Err(talk_error_to_user_facing(other)),
    }
}

#[tauri::command]
#[specta::specta]
pub async fn send_talk_message(
    state: State<'_, AppState>,
    input: SendTalkMessageRequest,
) -> Result<TalkMessage, UserFacingError> {
    let tok = validate_room_token(&input.token)
        .map_err(talk_error_to_user_facing)?
        .to_owned();
    let client = state.talk_client().map_err(talk_error_to_user_facing)?;
    let scope = state
        .require_active_account_scope()
        .map_err(talk_error_to_user_facing)?;
    let sent = client
        .send_message(
            &tok,
            &input.message,
            input.reply_to,
            input.reference_id.as_deref(),
        )
        .await
        .map_err(talk_error_to_user_facing)?;
    let cache = state.talk_cache.clone();
    let msg_clone = sent.clone();
    let _ = tokio::task::spawn_blocking(move || {
        let _ = cache.put_messages(&scope, &tok, &[msg_clone]);
        let _ = cache.save_draft(&scope, &tok, "");
    })
    .await;
    Ok(sent)
}

#[tauri::command]
#[specta::specta]
pub async fn edit_talk_message(
    state: State<'_, AppState>,
    token: String,
    message_id: f64,
    message: String,
) -> Result<TalkMessage, UserFacingError> {
    let tok = validate_room_token(&token)
        .map_err(talk_error_to_user_facing)?
        .to_owned();
    let client = state.talk_client().map_err(talk_error_to_user_facing)?;
    let scope = state
        .require_active_account_scope()
        .map_err(talk_error_to_user_facing)?;
    let id = f64_to_i64_id(message_id)?;
    let edited = client
        .edit_message(&tok, id, &message)
        .await
        .map_err(talk_error_to_user_facing)?;
    let cache = state.talk_cache.clone();
    let msg_clone = edited.clone();
    let _ =
        tokio::task::spawn_blocking(move || cache.put_messages(&scope, &tok, &[msg_clone])).await;
    Ok(edited)
}

#[tauri::command]
#[specta::specta]
pub async fn delete_talk_message(
    state: State<'_, AppState>,
    token: String,
    message_id: f64,
) -> Result<TalkMessage, UserFacingError> {
    let tok = validate_room_token(&token)
        .map_err(talk_error_to_user_facing)?
        .to_owned();
    let client = state.talk_client().map_err(talk_error_to_user_facing)?;
    let scope = state
        .require_active_account_scope()
        .map_err(talk_error_to_user_facing)?;
    let id = f64_to_i64_id(message_id)?;
    let deleted = client
        .delete_message(&tok, id)
        .await
        .map_err(talk_error_to_user_facing)?;
    let cache = state.talk_cache.clone();
    let msg_clone = deleted.clone();
    let _ =
        tokio::task::spawn_blocking(move || cache.put_messages(&scope, &tok, &[msg_clone])).await;
    Ok(deleted)
}

#[tauri::command]
#[specta::specta]
pub async fn mark_talk_read(
    state: State<'_, AppState>,
    token: String,
    last_read_message_id: f64,
) -> Result<(), UserFacingError> {
    let client = state.talk_client().map_err(talk_error_to_user_facing)?;
    let id = f64_to_i64_id(last_read_message_id)?;
    client
        .mark_read(&token, id)
        .await
        .map_err(talk_error_to_user_facing)
}

#[tauri::command]
#[specta::specta]
pub async fn toggle_talk_reaction(
    state: State<'_, AppState>,
    token: String,
    message_id: f64,
    reaction: String,
    add: bool,
) -> Result<(), UserFacingError> {
    let client = state.talk_client().map_err(talk_error_to_user_facing)?;
    let id = f64_to_i64_id(message_id)?;
    client
        .set_reaction(&token, id, &reaction, add)
        .await
        .map_err(talk_error_to_user_facing)
}

#[tauri::command]
#[specta::specta]
pub async fn share_talk_file_reference(
    state: State<'_, AppState>,
    input: ShareTalkFileReferenceRequest,
) -> Result<TalkMessage, UserFacingError> {
    let tok = validate_room_token(&input.token)
        .map_err(talk_error_to_user_facing)?
        .to_owned();
    let client = state.talk_client().map_err(talk_error_to_user_facing)?;
    let scope = state
        .require_active_account_scope()
        .map_err(talk_error_to_user_facing)?;
    let sent = client
        .share_file_reference(&input)
        .await
        .map_err(talk_error_to_user_facing)?;
    let cache = state.talk_cache.clone();
    let msg_clone = sent.clone();
    let _ =
        tokio::task::spawn_blocking(move || cache.put_messages(&scope, &tok, &[msg_clone])).await;
    Ok(sent)
}

/// Resolves a Talk file reference by its numeric Nextcloud file ID before previewing or editing,
/// ensuring recipients never open an unrelated local file that happens to share the sender's path.
#[tauri::command]
#[specta::specta]
pub async fn resolve_talk_file_reference(
    state: State<'_, AppState>,
    file_id: String,
    hint_path: Option<String>,
) -> Result<FileItemView, UserFacingError> {
    let service = require_files_service(&state)?;
    service
        .resolve_file_reference(&file_id, hint_path.as_deref())
        .await
        .map_err(UserFacingError::from)
}

#[tauri::command]
#[specta::specta]
pub async fn upload_talk_attachment_base64(
    state: State<'_, AppState>,
    token: String,
    room_display_name: String,
    file_name: String,
    data_base64: String,
) -> Result<String, UserFacingError> {
    // Enforce the 50 MiB cap BEFORE base64 decoding so huge payloads never allocate full buffers.
    let max_encoded_len = (MAX_ATTACHMENT_UPLOAD_BYTES / 3 + 1) * 4 + 4;
    if data_base64.len() > max_encoded_len {
        return Err(talk_error_to_user_facing(FrError::InvalidInput(
            "Attachment exceeds the 50 MiB upload limit.".into(),
        )));
    }
    let client = state.talk_client().map_err(talk_error_to_user_facing)?;
    let service = require_files_service(&state)?;
    let caps = {
        let cached = state.talk_capabilities.lock().ok().and_then(|g| g.clone());
        match cached {
            Some(c) => c,
            None => {
                let fetched = client
                    .fetch_capabilities()
                    .await
                    .map_err(talk_error_to_user_facing)?;
                if let Ok(mut guard) = state.talk_capabilities.lock() {
                    *guard = Some(fetched.clone());
                }
                fetched
            }
        }
    };
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(&data_base64)
        .map_err(|err| UserFacingError {
            code: "invalid_upload".into(),
            title: "File upload couldn't be read".into(),
            message: "The selected file data wasn't valid.".into(),
            recovery_hint: Some("Select the file again and retry.".into()),
            technical_details: Some(err.to_string()),
        })?;
    let cloud_path = client
        .upload_and_attach_file(
            service.storage().as_ref(),
            &caps,
            &token,
            &room_display_name,
            &file_name,
            bytes::Bytes::from(decoded),
        )
        .await
        .map_err(talk_error_to_user_facing)?;
    Ok(cloud_path.as_str().to_owned())
}

#[tauri::command]
#[specta::specta]
pub async fn get_talk_draft(
    state: State<'_, AppState>,
    token: String,
) -> Result<Option<String>, UserFacingError> {
    let token = validate_room_token(&token)
        .map_err(talk_error_to_user_facing)?
        .to_owned();
    let scope = state
        .require_active_account_scope()
        .map_err(UserFacingError::from)?;
    let cache = state.talk_cache.clone();
    tokio::task::spawn_blocking(move || cache.get_draft(&scope, &token))
        .await
        .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))?
        .map_err(UserFacingError::from)
}

#[tauri::command]
#[specta::specta]
pub async fn save_talk_draft(
    state: State<'_, AppState>,
    token: String,
    text: String,
) -> Result<(), UserFacingError> {
    let token = validate_room_token(&token)
        .map_err(talk_error_to_user_facing)?
        .to_owned();
    let scope = state
        .require_active_account_scope()
        .map_err(UserFacingError::from)?;
    let cache = state.talk_cache.clone();
    tokio::task::spawn_blocking(move || cache.save_draft(&scope, &token, &text))
        .await
        .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))?
        .map_err(UserFacingError::from)
}

/// Starts a single Rust-owned long-poll loop (`lookIntoFuture=1&timeout=30`) for ONLY the
/// currently open conversation, automatically cancelling any previous conversation's loop.
#[tauri::command]
#[specta::specta]
pub async fn start_talk_polling(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    token: String,
    last_known_message_id: Option<f64>,
) -> Result<(), UserFacingError> {
    let token = validate_room_token(&token)
        .map_err(talk_error_to_user_facing)?
        .to_owned();
    let client = state.talk_client().map_err(talk_error_to_user_facing)?;
    let scope = state
        .require_active_account_scope()
        .map_err(talk_error_to_user_facing)?;
    let mut cursor = last_known_message_id.map(f64_to_i64_id).transpose()?;
    let cache = state.talk_cache.clone();

    state.stop_talk_polling();

    let handle = tauri::async_runtime::spawn(async move {
        let mut backoff_secs = 2u64;
        loop {
            let started = std::time::Instant::now();
            match client.fetch_messages(&token, true, cursor, 100, 30).await {
                Ok(page) => {
                    backoff_secs = 2;
                    if let Some(last_id) =
                        page.messages.iter().map(|m| m.id).max().or(page.last_given)
                    {
                        cursor = Some(last_id);
                    }
                    if !page.messages.is_empty() {
                        let cache_bg = cache.clone();
                        let scope_bg = scope.clone();
                        let tok_bg = token.clone();
                        let msgs_bg = page.messages.clone();
                        let _ = tokio::task::spawn_blocking(move || {
                            cache_bg.put_messages(&scope_bg, &tok_bg, &msgs_bg)
                        })
                        .await;
                        let _ = app.emit(
                            "talk://messages",
                            &TalkMessagesEvent {
                                token: token.clone(),
                                messages: page.messages,
                                last_given: cursor,
                            },
                        );
                    } else if started.elapsed() < std::time::Duration::from_millis(500) {
                        // Guard against proxies that return 304/empty immediately.
                        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                    }
                }
                Err(FrError::AuthRequired(_))
                | Err(FrError::NotFound(_))
                | Err(FrError::PermissionDenied(_)) => {
                    tracing::info!(
                        "Stopping Talk long-poll for room {token} (auth/permission/not found)"
                    );
                    break;
                }
                Err(err) => {
                    tracing::debug!("Talk long-poll retry in {backoff_secs}s: {err}");
                    tokio::time::sleep(std::time::Duration::from_secs(backoff_secs)).await;
                    backoff_secs = (backoff_secs * 2).min(60);
                }
            }
        }
    });

    if let Ok(mut guard) = state.talk_poll_handle.lock() {
        *guard = Some(handle);
    }
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub fn stop_talk_polling(state: State<'_, AppState>) {
    state.stop_talk_polling();
}

// ============================================================================
// 3D Printing Slicer (Prusa MK3S + headless PrusaSlicer CLI)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SlicerOverview {
    pub printer: PrinterSpecs,
    pub binary: SlicerBinaryInfo,
    pub rigidity_presets: Vec<RigidityPresetInfo>,
    pub quality_presets: Vec<QualityPresetInfo>,
    pub materials: Vec<MaterialPreset>,
    pub material_draft: Option<MaterialPreset>,
    pub recent_jobs: Vec<SliceJobRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct StartSliceJobRequest {
    pub model_file_name: String,
    pub model_base64: String,
    pub output_name: Option<String>,
    pub bounds: Option<PlateBoundsMm>,
    pub material_id: String,
    pub rigidity: RigidityPreset,
    pub quality: QualityPreset,
    pub overrides: SliceOverrides,
    pub save_to_cloud_folder: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CloudModelPayload {
    pub file_name: String,
    pub data_base64: String,
    pub size_bytes: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SliceGcodeDownload {
    pub file_name: String,
    pub data_base64: String,
    pub size_bytes: u32,
}

fn friendly_slicer_error(err: &FrError) -> (String, Option<String>) {
    let raw = err.to_string();
    if raw.contains("slicer_cancelled:") {
        return ("Slicing was cancelled.".into(), None);
    }
    if raw.contains("slicer_timeout:") {
        return (
            "Slicing took longer than expected and was stopped automatically. Try a simpler model or Fast quality."
                .into(),
            Some(raw),
        );
    }
    if raw.contains("slicer_failed:") {
        return (
            "We couldn't prepare this model for printing. Check that the STL/3MF mesh is manifold and fits on the Prusa MK3S bed."
                .into(),
            Some(raw),
        );
    }
    (
        "We couldn't prepare this model for printing.".into(),
        Some(raw),
    )
}

#[tauri::command]
#[specta::specta]
pub async fn get_slicer_overview(
    state: State<'_, AppState>,
) -> Result<SlicerOverview, UserFacingError> {
    let configured_path = state.current_config().prusaslicer_path;
    let binary = detect_prusaslicer_binary(configured_path.as_deref()).await;
    let store = state.slicer_presets.clone();
    let (materials, material_draft) = tokio::task::spawn_blocking(move || {
        let mats = store
            .list_all_materials()
            .unwrap_or_else(|_| builtin_materials());
        let draft = store.get_material_draft().ok().flatten();
        (mats, draft)
    })
    .await
    .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))?;

    Ok(SlicerOverview {
        printer: PrinterSpecs::default(),
        binary,
        rigidity_presets: rigidity_presets_info(),
        quality_presets: quality_presets_info(),
        materials,
        material_draft,
        recent_jobs: state.slicer_jobs.list_jobs(),
    })
}

#[tauri::command]
#[specta::specta]
pub async fn set_prusaslicer_path(
    state: State<'_, AppState>,
    path: Option<String>,
) -> Result<SlicerBinaryInfo, UserFacingError> {
    let cleaned = path
        .map(|s| s.trim().trim_matches('"').to_owned())
        .filter(|s| !s.is_empty());

    if let Some(ref p) = cleaned {
        if p.chars()
            .any(|c| matches!(c, '&' | '|' | ';' | '>' | '<' | '%' | '^' | '\n' | '\r'))
        {
            return Err(UserFacingError {
                code: "slicer_invalid_path".into(),
                title: "Invalid PrusaSlicer path".into(),
                message: "The executable path contains unsupported special characters.".into(),
                recovery_hint: Some(
                    "Provide a clean filesystem path to the PrusaSlicer executable.".into(),
                ),
                technical_details: Some(p.clone()),
            });
        }
        let pb = PathBuf::from(p);
        if !pb.is_file() {
            return Err(UserFacingError {
                code: "slicer_binary_not_found".into(),
                title: "PrusaSlicer executable not found".into(),
                message: "The selected path does not point to a PrusaSlicer program file.".into(),
                recovery_hint: Some(
                    "Choose prusa-slicer-console.exe (Windows) or PrusaSlicer.app/Contents/MacOS/PrusaSlicer (macOS), or leave blank for automatic detection."
                        .into(),
                ),
                technical_details: Some(p.clone()),
            });
        }
    }

    // Serialize config read-modify-save-commit under `state.config` mutex so concurrent
    // preference saves (e.g. Docs settings & slicer path) never overwrite each other or diverge.
    {
        let mut guard = state
            .config
            .lock()
            .map_err(|_| lock_error("Mutex poisoned while saving PrusaSlicer path"))?;
        let mut candidate = guard.clone();
        candidate.prusaslicer_path = cleaned.clone();
        state
            .config_store
            .save(&candidate)
            .map_err(UserFacingError::from)?;
        *guard = candidate;
    }

    state.events.publish(AppEvent::ConfigUpdated {
        timestamp: Utc::now(),
    });

    Ok(detect_prusaslicer_binary(cleaned.as_deref()).await)
}

#[tauri::command]
#[specta::specta]
pub async fn save_custom_material_preset(
    state: State<'_, AppState>,
    preset: MaterialPreset,
) -> Result<MaterialPreset, UserFacingError> {
    let store = state.slicer_presets.clone();
    tokio::task::spawn_blocking(move || store.save_custom_material(preset))
        .await
        .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))?
        .map_err(UserFacingError::from)
}

#[tauri::command]
#[specta::specta]
pub async fn delete_custom_material_preset(
    state: State<'_, AppState>,
    id: String,
) -> Result<(), UserFacingError> {
    let store = state.slicer_presets.clone();
    tokio::task::spawn_blocking(move || store.delete_custom_material(&id))
        .await
        .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))?
        .map_err(UserFacingError::from)
}

#[tauri::command]
#[specta::specta]
pub async fn save_material_preset_draft(
    state: State<'_, AppState>,
    draft: MaterialPreset,
) -> Result<(), UserFacingError> {
    let store = state.slicer_presets.clone();
    tokio::task::spawn_blocking(move || store.save_material_draft(&draft))
        .await
        .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))?
        .map_err(UserFacingError::from)
}

#[tauri::command]
#[specta::specta]
pub async fn clear_material_preset_draft(
    state: State<'_, AppState>,
) -> Result<(), UserFacingError> {
    let store = state.slicer_presets.clone();
    tokio::task::spawn_blocking(move || store.clear_material_draft())
        .await
        .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))?
        .map_err(UserFacingError::from)
}

#[tauri::command]
#[specta::specta]
pub fn validate_slicer_plate(
    state: State<'_, AppState>,
    file_name: String,
    model_size_bytes: u32,
    bounds: Option<PlateBoundsMm>,
    quality: QualityPreset,
    material_id: String,
) -> Result<(), UserFacingError> {
    let material = state
        .slicer_presets
        .find_material(&material_id)
        .map_err(UserFacingError::from)?;
    validate_slice_request(&SliceValidationRequest {
        file_name,
        model_size_bytes,
        bounds,
        quality,
        material,
    })
    .map_err(UserFacingError::from)
}

#[tauri::command]
#[specta::specta]
pub async fn load_cloud_model_base64(
    state: State<'_, AppState>,
    cloud_path: String,
) -> Result<CloudModelPayload, UserFacingError> {
    let lower = cloud_path.trim().to_ascii_lowercase();
    if !(lower.ends_with(".stl") || lower.ends_with(".3mf")) {
        return Err(UserFacingError::from(FrError::InvalidInput(
            "Select an STL (.stl) or 3MF (.3mf) file to load onto the build plate.".into(),
        )));
    }
    let storage = state.current_storage().ok_or_else(|| {
        UserFacingError::from(FrError::AuthRequired("Nextcloud is not signed in.".into()))
    })?;
    let path = CloudPath::parse(&cloud_path).map_err(UserFacingError::from)?;
    let stat = storage.stat(&path).await.map_err(UserFacingError::from)?;
    if stat.size > MAX_MODEL_BYTES as u64 {
        return Err(UserFacingError::from(FrError::InvalidInput(
            "This 3D model exceeds the 100 MiB size limit.".into(),
        )));
    }
    let (bytes, _etag) = storage.read(&path).await.map_err(UserFacingError::from)?;
    if bytes.len() > MAX_MODEL_BYTES {
        return Err(UserFacingError::from(FrError::InvalidInput(
            "This 3D model exceeds the 100 MiB size limit.".into(),
        )));
    }
    let file_name = path.file_name().unwrap_or("model.stl").to_owned();
    let size_bytes = u32::try_from(bytes.len()).unwrap_or(u32::MAX);
    let data_base64 = BASE64.encode(&bytes);
    Ok(CloudModelPayload {
        file_name,
        data_base64,
        size_bytes,
    })
}

#[tauri::command]
#[specta::specta]
pub async fn start_slice_job(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    request: StartSliceJobRequest,
) -> Result<SliceJobRecord, UserFacingError> {
    // Guard against huge payloads before base64 decoding.
    let max_b64_len = (MAX_MODEL_BYTES / 3 + 1) * 4 + 4;
    if request.model_base64.len() > max_b64_len {
        return Err(UserFacingError::from(FrError::InvalidInput(
            "The combined 3D model exceeds the 100 MiB slicing limit.".into(),
        )));
    }
    let model_raw = BASE64
        .decode(request.model_base64.as_bytes())
        .map_err(|_| {
            UserFacingError::from(FrError::InvalidInput(
                "The 3D model data could not be decoded.".into(),
            ))
        })?;
    let material = state
        .slicer_presets
        .find_material(&request.material_id)
        .map_err(UserFacingError::from)?;

    let model_size_bytes = u32::try_from(model_raw.len()).map_err(|_| {
        UserFacingError::from(FrError::InvalidInput(
            "The combined 3D model exceeds the 100 MiB slicing limit.".into(),
        ))
    })?;
    validate_slice_request(&SliceValidationRequest {
        file_name: request.model_file_name.clone(),
        model_size_bytes,
        bounds: request.bounds.clone(),
        quality: request.quality,
        material: material.clone(),
    })
    .map_err(UserFacingError::from)?;

    let configured_path = state.current_config().prusaslicer_path;
    let binary = detect_prusaslicer_binary(configured_path.as_deref()).await;
    let bin_path = binary.path.filter(|_| binary.available).ok_or_else(|| {
        UserFacingError {
            code: "slicer_not_installed".into(),
            title: "PrusaSlicer is required to slice models".into(),
            message:
                "FR Universal App uses the official PrusaSlicer CLI to generate safe Prusa MK3S G-code, but it wasn't found on this computer."
                    .into(),
            recovery_hint: Some(
                "Install PrusaSlicer from prusa3d.com or point to an existing prusa-slicer executable in the engine setup bar above."
                    .into(),
            ),
            technical_details: None,
        }
    })?;

    if state.slicer_jobs.active_job_count() >= 2 {
        return Err(UserFacingError {
            code: "slicer_busy".into(),
            title: "Slicing is already in progress".into(),
            message:
                "Wait for the current slicing job to finish or cancel it before starting another."
                    .into(),
            recovery_hint: None,
            technical_details: None,
        });
    }

    let output_file_name = sanitize_gcode_filename(
        request
            .output_name
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(&request.model_file_name),
    );
    let preserve_arrangement = request.bounds.is_some();
    let (record, cancel_rx) = state.slicer_jobs.create_job(
        output_file_name.clone(),
        material.name.clone(),
        request.rigidity,
        request.quality,
    );

    let job_id = record.id.clone();
    let jobs = state.slicer_jobs.clone();
    let storage = state.current_storage();
    let cloud_folder = request
        .save_to_cloud_folder
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());

    tauri::async_runtime::spawn(async move {
        let engine = PrusaSlicerEngine::new(bin_path);
        let jobs_prog = jobs.clone();
        let app_prog = app.clone();

        let res = engine
            .run_slice(
                SliceEngineRequest {
                    job_id: job_id.clone(),
                    model_file_name: request.model_file_name,
                    model_bytes: Bytes::from(model_raw),
                    bounds: request.bounds,
                    preserve_arrangement,
                    quality: request.quality,
                    rigidity: request.rigidity,
                    material,
                    overrides: request.overrides,
                    timeout: DEFAULT_SLICE_TIMEOUT,
                },
                cancel_rx,
                move |ev| {
                    jobs_prog.update_progress(&ev.job_id, ev.percent, ev.stage.clone());
                    let _ = app_prog.emit("slicer://progress", &ev);
                },
            )
            .await;

        match res {
            Ok(out) => {
                let mut saved_cloud_path: Option<String> = None;
                if let (Some(folder_raw), Some(backend)) = (cloud_folder, storage)
                    && let Ok(folder_path) = CloudPath::parse(&folder_raw)
                    && let Ok(dest) = folder_path.join(&output_file_name)
                {
                    let _ = backend.mkdir(&folder_path).await;
                    if backend
                        .write(&dest, out.gcode_bytes.clone(), None)
                        .await
                        .is_ok()
                    {
                        saved_cloud_path = Some(dest.as_str().to_owned());
                    }
                }
                if let Some(done) = jobs.mark_completed(
                    &job_id,
                    out.gcode_bytes,
                    out.estimated_time,
                    out.filament_grams,
                    out.filament_mm,
                    saved_cloud_path,
                    out.engine_log,
                ) {
                    let _ = app.emit("slicer://job-updated", &done);
                }
            }
            Err(err) => {
                if err.to_string().contains("slicer_cancelled:") {
                    if let Some(cancelled) = jobs.mark_cancelled(&job_id) {
                        let _ = app.emit("slicer://job-updated", &cancelled);
                    }
                } else {
                    let (friendly, tech) = friendly_slicer_error(&err);
                    if let Some(failed) = jobs.mark_failed(&job_id, friendly, tech) {
                        let _ = app.emit("slicer://job-updated", &failed);
                    }
                }
            }
        }
    });

    Ok(record)
}

#[tauri::command]
#[specta::specta]
pub fn cancel_slice_job(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    job_id: String,
) -> Result<SliceJobRecord, UserFacingError> {
    let updated = state
        .slicer_jobs
        .cancel_job(&job_id)
        .map_err(UserFacingError::from)?;
    let _ = app.emit("slicer://job-updated", &updated);
    Ok(updated)
}

#[tauri::command]
#[specta::specta]
pub fn get_slice_job_status(
    state: State<'_, AppState>,
    job_id: String,
) -> Result<SliceJobRecord, UserFacingError> {
    state.slicer_jobs.get_job(&job_id).ok_or_else(|| {
        UserFacingError::from(FrError::NotFound(format!(
            "Slice job '{job_id}' was not found."
        )))
    })
}

#[tauri::command]
#[specta::specta]
pub fn read_slice_job_gcode_base64(
    state: State<'_, AppState>,
    job_id: String,
) -> Result<SliceGcodeDownload, UserFacingError> {
    let (file_name, bytes) = state.slicer_jobs.get_gcode(&job_id).ok_or_else(|| {
        UserFacingError::from(FrError::NotFound(
            "G-code for this slicing job is no longer in memory. Slice the plate again to regenerate it."
                .into(),
        ))
    })?;
    Ok(SliceGcodeDownload {
        file_name,
        size_bytes: u32::try_from(bytes.len()).unwrap_or(u32::MAX),
        data_base64: BASE64.encode(&bytes),
    })
}

#[tauri::command]
#[specta::specta]
pub async fn save_slice_job_to_nextcloud(
    state: State<'_, AppState>,
    job_id: String,
    folder_path: String,
) -> Result<SliceJobRecord, UserFacingError> {
    let storage = state.current_storage().ok_or_else(|| {
        UserFacingError::from(FrError::AuthRequired("Nextcloud is not signed in.".into()))
    })?;
    let (file_name, bytes) = state.slicer_jobs.get_gcode(&job_id).ok_or_else(|| {
        UserFacingError::from(FrError::NotFound(
            "G-code for this slicing job is no longer available.".into(),
        ))
    })?;
    let folder = CloudPath::parse(&folder_path).map_err(UserFacingError::from)?;
    let dest = folder.join(&file_name).map_err(UserFacingError::from)?;
    match storage.mkdir(&folder).await {
        Ok(()) | Err(FrError::AlreadyExists(_)) => {}
        Err(err) => return Err(UserFacingError::from(err)),
    }
    storage
        .write(&dest, bytes, None)
        .await
        .map_err(UserFacingError::from)?;
    state
        .slicer_jobs
        .set_cloud_saved_path(&job_id, dest.as_str().to_owned())
        .ok_or_else(|| {
            UserFacingError::from(FrError::NotFound(format!(
                "Slice job '{job_id}' was not found."
            )))
        })
}

// ---------------------------------------------------------------------------
// Docs (Markdown) Module commands
// ---------------------------------------------------------------------------

#[tauri::command]
#[specta::specta]
pub async fn list_docs_notebook_tree(
    state: State<'_, AppState>,
    root_path: String,
) -> Result<Vec<NotebookNode>, UserFacingError> {
    let service = require_docs_service(&state)?;
    service
        .list_notebook_tree(&root_path, 4)
        .await
        .map_err(UserFacingError::from)
}

#[tauri::command]
#[specta::specta]
pub fn set_docs_notebooks(
    state: State<'_, AppState>,
    folders: Vec<String>,
) -> Result<WorkspaceOverview, UserFacingError> {
    let mut normalized = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for raw in folders {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parsed = CloudPath::parse(trimmed).map_err(UserFacingError::from)?;
        let path_str = parsed.as_str().to_owned();
        if seen.insert(path_str.clone()) {
            normalized.push(path_str);
        }
    }

    {
        let mut guard = state
            .config
            .lock()
            .map_err(|_| lock_error("Mutex poisoned while saving Docs notebooks"))?;
        let mut candidate = guard.clone();
        candidate.docs_notebooks = normalized;
        state
            .config_store
            .save(&candidate)
            .map_err(UserFacingError::from)?;
        *guard = candidate;
    }

    state.events.publish(AppEvent::ConfigUpdated {
        timestamp: Utc::now(),
    });
    Ok(build_overview(&state))
}

#[tauri::command]
#[specta::specta]
pub async fn get_docs_session(
    state: State<'_, AppState>,
) -> Result<DocsSessionState, UserFacingError> {
    let scope = state
        .require_active_account_scope()
        .map_err(UserFacingError::from)?;
    let Some(store) = state.docs_store.clone() else {
        return Ok(DocsSessionState::default());
    };
    tokio::task::spawn_blocking(move || store.get_session(&scope))
        .await
        .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))?
        .map_err(UserFacingError::from)
}

#[tauri::command]
#[specta::specta]
pub async fn save_docs_session(
    state: State<'_, AppState>,
    session: DocsSessionState,
) -> Result<(), UserFacingError> {
    let scope = state
        .require_active_account_scope()
        .map_err(UserFacingError::from)?;
    let Some(store) = state.docs_store.clone() else {
        return Ok(());
    };
    tokio::task::spawn_blocking(move || store.save_session(&scope, &session))
        .await
        .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))?
        .map_err(UserFacingError::from)
}

#[tauri::command]
#[specta::specta]
pub fn set_docs_templates_folder(
    state: State<'_, AppState>,
    folder_path: Option<String>,
) -> Result<WorkspaceOverview, UserFacingError> {
    let normalized = match folder_path.as_deref().map(str::trim) {
        Some(raw) if !raw.is_empty() => {
            let parsed = CloudPath::parse(raw).map_err(UserFacingError::from)?;
            Some(parsed.as_str().to_owned())
        }
        _ => None,
    };

    {
        let mut guard = state
            .config
            .lock()
            .map_err(|_| lock_error("Mutex poisoned while saving Docs templates folder"))?;
        let mut candidate = guard.clone();
        candidate.docs_templates_folder = normalized;
        state
            .config_store
            .save(&candidate)
            .map_err(UserFacingError::from)?;
        *guard = candidate;
    }

    state.events.publish(AppEvent::ConfigUpdated {
        timestamp: Utc::now(),
    });
    Ok(build_overview(&state))
}

#[tauri::command]
#[specta::specta]
pub async fn list_docs_templates(
    state: State<'_, AppState>,
) -> Result<Vec<DocTemplateItem>, UserFacingError> {
    let service = require_docs_service(&state)?;
    let templates_folder = state.current_config().docs_templates_folder;
    service
        .list_templates(templates_folder.as_deref())
        .await
        .map_err(UserFacingError::from)
}

#[tauri::command]
#[specta::specta]
pub async fn create_doc_from_template(
    state: State<'_, AppState>,
    target_path: String,
    template_content: String,
    title: String,
) -> Result<CloudPath, UserFacingError> {
    let service = require_docs_service(&state)?;
    let created = service
        .create_from_template(&target_path, &template_content, &title)
        .await
        .map_err(UserFacingError::from)?;
    state.events.publish(AppEvent::FileCreated {
        path: created.as_str().to_owned(),
        timestamp: Utc::now(),
    });
    Ok(created)
}

#[tauri::command]
#[specta::specta]
pub async fn upload_doc_asset_base64(
    state: State<'_, AppState>,
    doc_path: String,
    file_name: String,
    data_base64: String,
) -> Result<String, UserFacingError> {
    // 15 MiB binary -> ~20 MiB base64; guard before decoding to prevent OOM
    const MAX_DOC_ASSET_BASE64_BYTES: usize = 21 * 1024 * 1024;
    if data_base64.len() > MAX_DOC_ASSET_BASE64_BYTES {
        return Err(UserFacingError::from(FrError::InvalidInput(
            "Image asset exceeds the 15 MiB maximum size.".into(),
        )));
    }
    let service = require_docs_service(&state)?;
    let raw = BASE64.decode(data_base64.as_bytes()).map_err(|err| {
        UserFacingError::from(FrError::InvalidInput(format!(
            "Invalid image upload payload: {err}"
        )))
    })?;
    let (uploaded_path, rel_path) = service
        .upload_doc_asset_with_path(&doc_path, &file_name, Bytes::from(raw))
        .await
        .map_err(UserFacingError::from)?;
    state.events.publish(AppEvent::FileCreated {
        path: uploaded_path.as_str().to_owned(),
        timestamp: Utc::now(),
    });
    Ok(rel_path)
}

#[tauri::command]
#[specta::specta]
pub async fn list_formula_library(
    state: State<'_, AppState>,
    category: Option<String>,
    query: Option<String>,
) -> Result<Vec<FormulaEntry>, UserFacingError> {
    let scope = state
        .require_active_account_scope()
        .map_err(UserFacingError::from)?;
    let store = state.docs_store.clone().ok_or_else(|| {
        UserFacingError::from(FrError::Other(
            "Local Docs formula storage is currently unavailable.".into(),
        ))
    })?;
    tokio::task::spawn_blocking(move || {
        store.list_formulas(&scope, category.as_deref(), query.as_deref())
    })
    .await
    .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))?
    .map_err(UserFacingError::from)
}

#[tauri::command]
#[specta::specta]
pub async fn upsert_formula_entry(
    state: State<'_, AppState>,
    request: UpsertFormulaRequest,
) -> Result<FormulaEntry, UserFacingError> {
    let scope = state
        .require_active_account_scope()
        .map_err(UserFacingError::from)?;
    let store = state.docs_store.clone().ok_or_else(|| {
        UserFacingError::from(FrError::Other(
            "Local Docs formula storage is currently unavailable.".into(),
        ))
    })?;
    tokio::task::spawn_blocking(move || store.upsert_formula(&scope, request))
        .await
        .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))?
        .map_err(UserFacingError::from)
}

#[tauri::command]
#[specta::specta]
pub async fn delete_formula_entry(
    state: State<'_, AppState>,
    id: String,
) -> Result<bool, UserFacingError> {
    let scope = state
        .require_active_account_scope()
        .map_err(UserFacingError::from)?;
    let store = state.docs_store.clone().ok_or_else(|| {
        UserFacingError::from(FrError::Other(
            "Local Docs formula storage is currently unavailable.".into(),
        ))
    })?;
    tokio::task::spawn_blocking(move || store.delete_formula(&scope, &id))
        .await
        .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))?
        .map_err(UserFacingError::from)
}

#[tauri::command]
#[specta::specta]
pub async fn import_formula_library_json(
    state: State<'_, AppState>,
    json_text: String,
) -> Result<ImportFormulasResult, UserFacingError> {
    let scope = state
        .require_active_account_scope()
        .map_err(UserFacingError::from)?;
    let store = state.docs_store.clone().ok_or_else(|| {
        UserFacingError::from(FrError::Other(
            "Local Docs formula storage is currently unavailable.".into(),
        ))
    })?;
    tokio::task::spawn_blocking(move || store.import_formulas_json(&scope, &json_text))
        .await
        .map_err(|err| UserFacingError::from(FrError::Other(err.to_string())))?
        .map_err(UserFacingError::from)
}

#[tauri::command]
#[specta::specta]
pub fn set_docs_default_view_mode(
    state: State<'_, AppState>,
    mode: String,
) -> Result<WorkspaceOverview, UserFacingError> {
    let normalized = normalize_docs_view_mode(&mode).to_owned();
    {
        let mut guard = state
            .config
            .lock()
            .map_err(|_| lock_error("Mutex poisoned while saving Docs default view mode"))?;
        let mut candidate = guard.clone();
        candidate.docs_default_view_mode = normalized;
        state
            .config_store
            .save(&candidate)
            .map_err(UserFacingError::from)?;
        *guard = candidate;
    }
    state.events.publish(AppEvent::ConfigUpdated {
        timestamp: Utc::now(),
    });
    Ok(build_overview(&state))
}

#[tauri::command]
#[specta::specta]
pub fn print_active_window(window: tauri::WebviewWindow) -> Result<(), UserFacingError> {
    window.print().map_err(|err| UserFacingError {
        code: "print_failed".into(),
        title: "Couldn't open the Print dialog".into(),
        message: "Your operating system could not open the print dialog for this document.".into(),
        recovery_hint: Some(
            "You can download the document as Standalone HTML and print it from your browser."
                .into(),
        ),
        technical_details: Some(err.to_string()),
    })
}

#[tauri::command]
#[specta::specta]
pub fn build_standalone_doc_html(
    title: String,
    rendered_body_html: String,
    theme: String,
    toc: Vec<ExportTocItem>,
) -> Result<String, UserFacingError> {
    build_standalone_html(&title, &rendered_body_html, &theme, &toc).map_err(UserFacingError::from)
}

#[tauri::command]
#[specta::specta]
pub async fn export_doc_html_to_cloud(
    state: State<'_, AppState>,
    doc_path: String,
    title: String,
    rendered_body_html: String,
    theme: String,
    toc: Vec<ExportTocItem>,
    overwrite: bool,
) -> Result<CloudPath, UserFacingError> {
    let service = require_docs_service(&state)?;
    let exported = service
        .export_doc_html_to_cloud(
            &doc_path,
            &title,
            &rendered_body_html,
            &theme,
            &toc,
            overwrite,
        )
        .await
        .map_err(UserFacingError::from)?;
    state.events.publish(AppEvent::FileCreated {
        path: exported.as_str().to_owned(),
        timestamp: Utc::now(),
    });
    Ok(exported)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_windows_reserved_and_trailing_dot_names() {
        assert_eq!(
            sanitize_native_open_filename("CON.txt").unwrap(),
            "_CON.txt"
        );
        assert_eq!(sanitize_native_open_filename("nul").unwrap(), "_nul");
        assert_eq!(
            sanitize_native_open_filename("report.pdf. ").unwrap(),
            "report.pdf"
        );
        assert_eq!(
            sanitize_native_open_filename("a:b*c?.png").unwrap(),
            "a_b_c_.png"
        );
        assert!(sanitize_native_open_filename("...").is_err());
        assert!(sanitize_native_open_filename("   ").is_err());
    }

    #[test]
    fn detects_executable_and_script_extensions() {
        assert!(is_dangerous_executable_name("installer.exe"));
        assert!(is_dangerous_executable_name("script.PS1"));
        assert!(is_dangerous_executable_name("run.command"));
        assert!(!is_dangerous_executable_name("bracket.sldprt"));
        assert!(!is_dangerous_executable_name("drawing.pdf"));
    }

    #[test]
    fn updater_endpoints_enforce_https_and_support_fallbacks() {
        let default_urls = parse_updater_endpoints(None).unwrap();
        assert_eq!(default_urls.len(), 1);
        assert_eq!(default_urls[0].scheme(), "https");

        let multi = parse_updater_endpoints(Some(
            "https://github.com/a/b/latest.json, https://mirror.example.com/latest.json",
        ))
        .unwrap();
        assert_eq!(multi.len(), 2);

        assert!(parse_updater_endpoints(Some("http://insecure.example.com/latest.json")).is_err());
        assert!(parse_updater_endpoints(Some("file:///tmp/latest.json")).is_err());
    }

    #[test]
    fn skip_version_logic_suppresses_matching_and_offers_newer() {
        assert!(should_offer_update("0.2.0", None));
        assert!(!should_offer_update("0.2.0", Some("0.2.0")));
        assert!(!should_offer_update("v0.2.0", Some("0.2.0")));
        assert!(should_offer_update("0.2.1", Some("0.2.0")));
    }

    #[test]
    fn pre_restart_safety_gate_flags_drafts_and_active_workflows() {
        let clean = evaluate_pre_restart_safety(0, 0);
        assert!(clean.safe_to_restart);
        assert!(clean.warnings.is_empty());

        let dirty = evaluate_pre_restart_safety(2, 1);
        assert!(!dirty.safe_to_restart);
        assert_eq!(dirty.warnings.len(), 2);
    }

    #[test]
    fn parses_expected_latest_json_manifest_shape() {
        let sample = r#"{
            "version": "0.2.0",
            "notes": "Bug fixes and improvements",
            "pub_date": "2026-11-26T10:00:00Z",
            "platforms": {
                "windows-x86_64": {
                    "signature": "dW50cnVzdGVkIGNvbW1lbnQ6...",
                    "url": "https://github.com/foerderacer/fr_universal_app/releases/download/v0.2.0/FR.Universal.App_0.2.0_x64-setup.exe"
                },
                "darwin-aarch64": {
                    "signature": "dW50cnVzdGVkIGNvbW1lbnQ6...",
                    "url": "https://github.com/foerderacer/fr_universal_app/releases/download/v0.2.0/FR.Universal.App_universal.app.tar.gz"
                }
            }
        }"#;
        let parsed: serde_json::Value = serde_json::from_str(sample).unwrap();
        assert_eq!(parsed["version"].as_str(), Some("0.2.0"));
        assert!(
            parsed["platforms"]["windows-x86_64"]["url"]
                .as_str()
                .unwrap()
                .ends_with("-setup.exe")
        );
        assert!(parsed["platforms"]["darwin-aarch64"]["signature"].is_string());
    }

    #[test]
    fn talk_remote_rejected_keeps_primary_message_clean_and_preserves_details() {
        let uf = talk_error_to_user_facing(FrError::RemoteRejected {
            message: "Nextcloud Talk rejected this file reference.".into(),
            details: Some("HTTP 400 (message=raw | detail | stack, error=object)".into()),
        });
        assert_eq!(uf.code, "talk_bad_request");
        assert_eq!(uf.message, "Nextcloud Talk rejected this file reference.");
        assert_eq!(
            uf.technical_details.as_deref(),
            Some("HTTP 400 (message=raw | detail | stack, error=object)")
        );
    }
}
