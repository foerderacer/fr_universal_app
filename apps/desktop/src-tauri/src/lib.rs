pub mod commands;
pub mod state;

use std::sync::Arc;

use fr_preview::MediaProxyServer;
use specta_typescript::Typescript;
#[cfg(not(debug_assertions))]
use tauri::Emitter;
use tauri::Manager;
use tauri_specta::{Builder, collect_commands};
use tracing_subscriber::EnvFilter;

use crate::state::AppState;

pub fn specta_builder() -> Builder<tauri::Wry> {
    Builder::<tauri::Wry>::new().commands(collect_commands![
        commands::get_workspace_overview,
        commands::update_settings,
        commands::reset_nextcloud_url,
        commands::start_nextcloud_login,
        commands::poll_nextcloud_login,
        commands::cancel_nextcloud_login,
        commands::sign_out_nextcloud,
        commands::refresh_account_info,
        commands::list_files,
        commands::search_files,
        commands::create_folder,
        commands::rename_file,
        commands::delete_file,
        commands::upload_file_base64,
        commands::toggle_pin_folder,
        commands::create_markdown_file,
        commands::read_markdown_file,
        commands::save_markdown_file,
        commands::save_markdown_copy,
        commands::save_markdown_draft,
        commands::discard_markdown_draft,
        commands::get_file_preview,
        commands::get_file_thumbnail,
        commands::get_media_proxy_url,
        commands::open_file_in_native_app,
        commands::get_mcp_server_status,
        commands::configure_mcp_server,
        commands::set_mcp_require_write_approval,
        commands::get_mcp_client_config_snippet,
        commands::rotate_mcp_server_token,
        commands::list_mcp_audit_log,
        commands::clear_mcp_audit_log,
        commands::list_pending_mcp_approvals,
        commands::resolve_mcp_approval,
        commands::list_external_mcp_servers,
        commands::upsert_external_mcp_server,
        commands::delete_external_mcp_server,
        commands::sync_team_mcp_servers,
        commands::discover_external_mcp_tools,
        commands::test_external_mcp_tool,
        commands::list_workflows,
        commands::upsert_workflow,
        commands::delete_workflow,
        commands::run_workflow_now,
        commands::list_workflow_runs,
        commands::sync_workflows_from_nextcloud,
        commands::push_workflow_to_nextcloud,
        commands::list_finance_entries,
        commands::upsert_finance_entry,
        commands::delete_finance_entry,
        commands::get_finance_summary,
        commands::export_finance_csv,
        commands::set_finance_folder,
        commands::check_for_app_update,
        commands::get_update_safety_status,
        commands::skip_app_update,
        commands::clear_skipped_app_update,
        commands::install_app_update,
        commands::get_talk_capabilities,
        commands::list_talk_rooms,
        commands::create_talk_room,
        commands::toggle_talk_room_favorite,
        commands::leave_talk_room,
        commands::get_talk_messages,
        commands::send_talk_message,
        commands::edit_talk_message,
        commands::delete_talk_message,
        commands::mark_talk_read,
        commands::toggle_talk_reaction,
        commands::share_talk_file_reference,
        commands::resolve_talk_file_reference,
        commands::upload_talk_attachment_base64,
        commands::get_talk_draft,
        commands::save_talk_draft,
        commands::start_talk_polling,
        commands::stop_talk_polling,
        commands::get_slicer_overview,
        commands::set_prusaslicer_path,
        commands::save_custom_material_preset,
        commands::delete_custom_material_preset,
        commands::save_material_preset_draft,
        commands::clear_material_preset_draft,
        commands::validate_slicer_plate,
        commands::load_cloud_model_base64,
        commands::start_slice_job,
        commands::cancel_slice_job,
        commands::get_slice_job_status,
        commands::read_slice_job_gcode_base64,
        commands::save_slice_job_to_nextcloud,
        commands::list_docs_notebook_tree,
        commands::set_docs_notebooks,
        commands::get_docs_session,
        commands::save_docs_session,
        commands::set_docs_templates_folder,
        commands::list_docs_templates,
        commands::create_doc_from_template,
        commands::upload_doc_asset_base64,
        commands::list_formula_library,
        commands::upsert_formula_entry,
        commands::delete_formula_entry,
        commands::import_formula_library_json,
        commands::set_docs_default_view_mode,
        commands::print_active_window,
        commands::build_standalone_doc_html,
        commands::export_doc_html_to_cloud,
    ])
}

fn is_allowed_app_navigation(url: &tauri::Url) -> bool {
    match url.scheme() {
        "tauri" | "about" => true,
        "http" | "https" => matches!(
            (url.host_str(), url.port()),
            (Some("tauri.localhost"), None)
                | (Some("localhost"), Some(1420))
                | (Some("127.0.0.1"), Some(1420))
        ),
        _ => false,
    }
}

pub fn typescript_exporter() -> Typescript {
    Typescript::default().header(
        "// This file is auto-generated by tauri-specta. Do not edit manually.\n// Run `cargo test -p fr-desktop export_bindings` to regenerate.",
    )
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .try_init();

    let builder = specta_builder();
    let app_state = AppState::initialize();

    let nav_guard = tauri::plugin::Builder::<tauri::Wry>::new("nav-guard")
        .on_navigation(|_webview, url| is_allowed_app_navigation(url))
        .build();

    tauri::Builder::default()
        .plugin(nav_guard)
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(app_state)
        .invoke_handler(builder.invoke_handler())
        .setup(move |app| {
            builder.mount_events(app);
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let state = handle.state::<AppState>();
                match MediaProxyServer::start(state.storage.clone()).await {
                    Ok(proxy) => {
                        tracing::info!(
                            "Local Range-streaming media proxy listening on {}",
                            proxy.addr()
                        );
                        state.set_media_proxy(Arc::new(proxy));
                    }
                    Err(err) => {
                        tracing::error!("Failed to start local media proxy: {err}");
                    }
                }
                if state.current_config().mcp_server_enabled {
                    match state.sync_mcp_server_runtime(false).await {
                        Ok(status) => {
                            if let Some(ep) = status.endpoint_url {
                                tracing::info!("Built-in local MCP Server listening on {ep}");
                            }
                        }
                        Err(err) => {
                            tracing::error!("Failed to start local MCP Server: {err}");
                        }
                    }
                }
            });

            // Background workflow trigger loop (evaluates Schedule & FolderWatch triggers every 60s).
            let wf_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let mut ticker = tokio::time::interval(std::time::Duration::from_secs(60));
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                ticker.tick().await; // skip immediate boot tick
                loop {
                    ticker.tick().await;
                    let state = wf_handle.state::<AppState>();
                    if let Some(storage) = state.current_storage()
                        && let Err(err) = state
                            .workflow_runner
                            .evaluate_triggers(storage.as_ref())
                            .await
                    {
                        tracing::warn!("Background workflow trigger tick failed: {err}");
                    }
                }
            });

            // Background signed auto-update check loop (D4: ~10s startup delay, then every 6 hours;
            // disabled in debug builds so `cargo tauri dev` never hits GitHub Releases automatically).
            #[cfg(not(debug_assertions))]
            {
                let upd_handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(10)).await;
                    let mut ticker =
                        tokio::time::interval(std::time::Duration::from_secs(6 * 60 * 60));
                    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                    loop {
                        ticker.tick().await;
                        let state = upd_handle.state::<AppState>();
                        match commands::perform_update_check(&upd_handle, &state).await {
                            Ok(res) if res.configured && res.available && !res.skipped => {
                                let _ = upd_handle.emit("app://update-available", &res);
                            }
                            Ok(_) => {}
                            Err(err) => {
                                tracing::debug!(
                                    "Silent background update check failed: {}",
                                    err.technical_details.unwrap_or(err.message)
                                );
                            }
                        }
                    }
                });
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running FR Universal App");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn export_bindings() {
        let bindings_path =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../ui/src/bindings/tauri.ts");
        specta_builder()
            .export(typescript_exporter(), &bindings_path)
            .expect("Failed to export TypeScript bindings");
    }

    #[test]
    fn nav_guard_blocks_external_and_loopback_proxy_navigations() {
        assert!(is_allowed_app_navigation(
            &tauri::Url::parse("tauri://localhost/index.html").unwrap()
        ));
        assert!(is_allowed_app_navigation(
            &tauri::Url::parse("https://tauri.localhost/").unwrap()
        ));
        assert!(is_allowed_app_navigation(
            &tauri::Url::parse("http://localhost:1420/").unwrap()
        ));
        assert!(!is_allowed_app_navigation(
            &tauri::Url::parse("https://evil.example/phish").unwrap()
        ));
        assert!(!is_allowed_app_navigation(
            &tauri::Url::parse("http://127.0.0.1:54321/media/token?path=/x").unwrap()
        ));
    }
}
