use std::path::{Path, PathBuf};
use std::sync::Mutex;
use serde::{Deserialize, Serialize};
use tauri::Manager;

mod commands;
mod policy;
mod pty;

use policy::Policy;
use pty::PtyManager;

/// Resolved state for the currently open workspace.
///
/// `root`, `policy` and `resource_dir` are snapshotted together under a short
/// lock so commands never mix a workspace root with another workspace's policy.
#[derive(Clone)]
pub struct WorkspaceRuntime {
    pub root: PathBuf,
    pub policy: Policy,
    pub resource_dir: Option<PathBuf>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceInfo {
    pub root: String,
    pub name: String,
    pub policy_path: Option<String>,
}

impl WorkspaceRuntime {
    pub fn info(&self) -> WorkspaceInfo {
        let name = self
            .root
            .file_name()
            .and_then(|name| name.to_str())
            .filter(|name| !name.is_empty())
            .unwrap_or("workspace")
            .to_string();
        let policy_file = self.root.join("anchor.policy.toml");
        WorkspaceInfo {
            root: self.root.to_string_lossy().into_owned(),
            name,
            policy_path: policy_file
                .is_file()
                .then(|| policy_file.to_string_lossy().into_owned()),
        }
    }
}

pub struct AppState {
    pub workspace: Mutex<WorkspaceRuntime>,
    pub pty: Mutex<PtyManager>,
    /// Location of the per-user `settings.json` that remembers the last workspace.
    pub config_path: PathBuf,
}

impl AppState {
    pub fn snapshot_workspace(&self) -> Result<WorkspaceRuntime, String> {
        self.workspace
            .lock()
            .map(|workspace| workspace.clone())
            .map_err(|_| "Workspace state lock poisoned".to_string())
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct PersistedSettings {
    #[serde(default)]
    workspace: Option<String>,
}

/// Strip the Windows verbatim prefix (`\\?\`) that `canonicalize` adds so
/// workspace paths shown in the UI and saved to settings stay familiar.
pub fn clean_canonical_path(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let raw = path.to_string_lossy();
        if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = raw.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    path
}

/// Load the last explicitly selected workspace if it still exists on disk.
pub fn load_persisted_workspace(config_path: &Path) -> Option<PathBuf> {
    let raw = std::fs::read_to_string(config_path).ok()?;
    let settings: PersistedSettings = serde_json::from_str(&raw).ok()?;
    let candidate = PathBuf::from(settings.workspace?);
    if !candidate.is_dir() {
        return None;
    }
    candidate.canonicalize().ok().map(clean_canonical_path)
}

/// Remember the selected workspace for the next app launch.
pub fn save_persisted_workspace(config_path: &Path, root: &Path) -> Result<(), String> {
    if let Some(parent) = config_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create settings directory: {e}"))?;
    }
    let settings = PersistedSettings {
        workspace: Some(root.to_string_lossy().into_owned()),
    };
    let encoded = serde_json::to_string_pretty(&settings)
        .map_err(|e| format!("Failed to encode settings: {e}"))?;
    std::fs::write(config_path, encoded)
        .map_err(|e| format!("Failed to persist workspace selection: {e}"))
}

/// Initial workspace when the user has not picked one yet.
fn default_workspace_root() -> PathBuf {
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    // Under `tauri dev` the process can start inside `src-tauri`; use the
    // project root there instead of treating the Tauri crate as a workspace.
    if cwd.file_name().and_then(|name| name.to_str()) == Some("src-tauri") {
        if let Some(parent) = cwd.parent() {
            return parent.to_path_buf();
        }
    }
    cwd
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let app_config_dir = app
                .path()
                .app_config_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("scrinium"));
            let config_path = app_config_dir.join("settings.json");

            let root = load_persisted_workspace(&config_path)
                .unwrap_or_else(default_workspace_root);
            let policy = Policy::load_or_default(&root.join("anchor.policy.toml"));
            let resource_dir = app.path().resource_dir().ok();

            let state = AppState {
                workspace: Mutex::new(WorkspaceRuntime {
                    root,
                    policy,
                    resource_dir,
                }),
                pty: Mutex::new(PtyManager::default()),
                config_path,
            };

            let app_handle = app.handle().clone();
            app.manage(state);

            let state: tauri::State<'_, AppState> = app.state();
            let mut pty = state
                .pty
                .lock()
                .map_err(|e| format!("PTY state lock poisoned: {e}"))?;
            pty.set_app_handle(app_handle);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_workspace_info,
            commands::open_workspace,
            commands::list_workspace_files,
            commands::search_workspace_files,
            commands::read_workspace_file,
            commands::read_workspace_file_bytes,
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

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let unique = format!(
            "scrinium-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos()
        );
        let dir = std::env::temp_dir().join(unique);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn persisted_workspace_roundtrips_and_ignores_missing_folders() {
        let dir = temp_dir("settings");
        let config = dir.join("config").join("settings.json");
        let workspace = dir.join("project");
        std::fs::create_dir_all(&workspace).expect("create workspace");

        assert!(load_persisted_workspace(&config).is_none());
        save_persisted_workspace(&config, &workspace).expect("persist workspace");
        assert_eq!(
            load_persisted_workspace(&config),
            Some(clean_canonical_path(
                workspace.canonicalize().expect("canonical workspace")
            ))
        );

        std::fs::remove_dir_all(&workspace).expect("remove workspace");
        assert!(load_persisted_workspace(&config).is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn canonical_workspace_paths_are_stored_without_windows_verbatim_prefix() {
        #[cfg(windows)]
        {
            assert_eq!(
                clean_canonical_path(PathBuf::from(r"\\?\C:\work\project")),
                PathBuf::from(r"C:\work\project")
            );
            assert_eq!(
                clean_canonical_path(PathBuf::from(r"\\?\UNC\server\share\project")),
                PathBuf::from(r"\\server\share\project")
            );
        }

        let dir = temp_dir("canonical");
        let canonical = dir.canonicalize().expect("canonical temp dir");
        let cleaned = clean_canonical_path(canonical.clone());
        #[cfg(windows)]
        assert!(!cleaned.to_string_lossy().starts_with(r"\\?\"));
        #[cfg(not(windows))]
        assert_eq!(cleaned, canonical);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
