use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::Manager;

mod commands;
mod policy;
mod pty;

use policy::Policy;
use pty::PtyManager;

pub struct AppState {
    pub root: PathBuf,
    pub policy: Mutex<Policy>,
    pub pty: Mutex<PtyManager>,
}

fn resolve_workspace_root() -> PathBuf {
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));

    for candidate in [
        Some(cwd.clone()),
        cwd.parent().map(Path::to_path_buf),
        cwd.parent().and_then(Path::parent).map(Path::to_path_buf),
    ]
    .into_iter()
    .flatten()
    {
        if candidate.join("anchor.policy.toml").is_file() {
            return candidate;
        }
    }

    if cwd.file_name().and_then(|n| n.to_str()) == Some("src-tauri") {
        if let Some(parent) = cwd.parent() {
            return parent.to_path_buf();
        }
    }

    cwd
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let root = resolve_workspace_root();
    let policy = Policy::load_or_default(&root.join("anchor.policy.toml"));

    let state = AppState {
        root,
        policy: Mutex::new(policy),
        pty: Mutex::new(PtyManager::default()),
    };

    tauri::Builder::default()
        .manage(state)
        .setup(|app| {
            // Get the app handle and set it on the PtyManager for event emission
            let app_handle = app.handle().clone();
            let handle_for_state = app_handle.clone();
            let state: tauri::State<'_, AppState> = handle_for_state.state();
            let mut pty = state.pty.lock().unwrap();
            pty.set_app_handle(app_handle);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_workspace_files,
            commands::read_workspace_file,
            commands::write_workspace_file,
            commands::create_workspace_folder,
            commands::rename_workspace_entry,
            commands::delete_workspace_entry,
            commands::pty_spawn,
            commands::pty_write,
            commands::pty_resize,
            commands::pty_kill,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Scrinium");
}