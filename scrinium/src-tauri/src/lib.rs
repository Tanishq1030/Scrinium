use std::collections::BTreeMap;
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

/// Open tabs restored on the next launch for one workspace.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionState {
    #[serde(default)]
    pub open_tabs: Vec<String>,
    #[serde(default)]
    pub active_tab: Option<String>,
}

/// One persisted governance event (audit trail row).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditHistoryEntry {
    pub time: String,
    pub path: String,
    pub decision: String,
    #[serde(default)]
    pub rule_ids: Vec<String>,
    #[serde(default)]
    pub layer: String,
    #[serde(default)]
    pub tone: String,
    #[serde(default)]
    pub timestamp: Option<u64>,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedSettings {
    #[serde(default)]
    workspace: Option<String>,
    /// Most recently opened valid workspaces, newest first.
    #[serde(default)]
    recent_workspaces: Vec<String>,
    /// Per-workspace open tabs keyed by canonical workspace root.
    #[serde(default)]
    sessions: BTreeMap<String, SessionState>,
}

const MAX_RECENT_WORKSPACES: usize = 8;
const MAX_SESSION_TABS: usize = 32;
const MAX_AUDIT_HISTORY: usize = 500;

/// Serializes read-modify-write updates to settings.json and audit history.
static PERSIST_LOCK: Mutex<()> = Mutex::new(());

fn read_persisted_settings(config_path: &Path) -> PersistedSettings {
    std::fs::read_to_string(config_path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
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
    let _guard = PERSIST_LOCK.lock().ok()?;
    let settings = read_persisted_settings(config_path);
    let candidate = PathBuf::from(settings.workspace?);
    if !candidate.is_dir() {
        return None;
    }
    candidate.canonicalize().ok().map(clean_canonical_path)
}

/// Load recently opened workspaces, newest first, filtering out folders that
/// have since been moved or deleted.
pub fn load_persisted_recent_workspaces(config_path: &Path) -> Vec<String> {
    let Ok(_guard) = PERSIST_LOCK.lock() else {
        return Vec::new();
    };
    read_persisted_settings(config_path)
        .recent_workspaces
        .into_iter()
        .filter(|path| Path::new(path).is_dir())
        .take(MAX_RECENT_WORKSPACES)
        .collect()
}

fn write_persisted_settings(
    config_path: &Path,
    settings: &PersistedSettings,
) -> Result<(), String> {
    if let Some(parent) = config_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create settings directory: {e}"))?;
    }
    let encoded = serde_json::to_string_pretty(settings)
        .map_err(|e| format!("Failed to encode settings: {e}"))?;
    std::fs::write(config_path, encoded)
        .map_err(|e| format!("Failed to persist settings: {e}"))
}

/// Remember the selected workspace for the next app launch and move it to the
/// front of the recent-workspace list.
pub fn save_persisted_workspace(config_path: &Path, root: &Path) -> Result<(), String> {
    let _guard = PERSIST_LOCK
        .lock()
        .map_err(|_| "Settings lock poisoned".to_string())?;
    let mut settings = read_persisted_settings(config_path);
    let root_text = root.to_string_lossy().into_owned();
    settings.workspace = Some(root_text.clone());
    settings
        .recent_workspaces
        .retain(|path| !path.eq_ignore_ascii_case(&root_text) && Path::new(path).is_dir());
    settings.recent_workspaces.insert(0, root_text);
    settings.recent_workspaces.truncate(MAX_RECENT_WORKSPACES);

    write_persisted_settings(config_path, &settings)
}

/// Load the saved open-tab session for one workspace.
pub fn load_persisted_session(config_path: &Path, root: &Path) -> SessionState {
    let Ok(_guard) = PERSIST_LOCK.lock() else {
        return SessionState::default();
    };
    let settings = read_persisted_settings(config_path);
    let key = root.to_string_lossy().into_owned();
    settings.sessions.get(&key).cloned().unwrap_or_default()
}

/// Persist the open-tab session for one workspace. Only workspace-relative
/// paths are stored (never buffer contents), capped and de-duplicated.
pub fn save_persisted_session(
    config_path: &Path,
    root: &Path,
    session: &SessionState,
) -> Result<(), String> {
    let _guard = PERSIST_LOCK
        .lock()
        .map_err(|_| "Settings lock poisoned".to_string())?;
    let mut settings = read_persisted_settings(config_path);
    let key = root.to_string_lossy().into_owned();
    let mut seen = std::collections::HashSet::new();
    let open_tabs: Vec<String> = session
        .open_tabs
        .iter()
        .map(|path| path.trim().replace('\\', "/"))
        .filter(|path| {
            !path.is_empty()
                && !path.starts_with('/')
                && !path.split('/').any(|part| part == "..")
                && seen.insert(path.clone())
        })
        .take(MAX_SESSION_TABS)
        .collect();
    let active_tab = session
        .active_tab
        .as_ref()
        .map(|path| path.trim().replace('\\', "/"))
        .filter(|path| open_tabs.contains(path));

    let cleaned = SessionState {
        open_tabs,
        active_tab,
    };
    if cleaned.open_tabs.is_empty() {
        settings.sessions.remove(&key);
    } else {
        settings.sessions.insert(key, cleaned);
    }
    write_persisted_settings(config_path, &settings)
}

fn audit_history_key(root: &Path) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(root.to_string_lossy().as_bytes());
    format!("{:x}", hasher.finalize())[..16].to_string()
}

/// Sidecar file next to `settings.json` holding the workspace's audit log.
pub fn audit_history_path(config_path: &Path, root: &Path) -> PathBuf {
    let dir = config_path.parent().unwrap_or_else(|| Path::new("."));
    dir.join(format!("audit-history-{}.json", audit_history_key(root)))
}

fn read_audit_history_unlocked(config_path: &Path, root: &Path) -> Vec<AuditHistoryEntry> {
    let path = audit_history_path(config_path, root);
    let mut entries: Vec<AuditHistoryEntry> = std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    entries.truncate(MAX_AUDIT_HISTORY);
    entries
}

pub fn load_audit_history(config_path: &Path, root: &Path) -> Vec<AuditHistoryEntry> {
    let Ok(_guard) = PERSIST_LOCK.lock() else {
        return Vec::new();
    };
    read_audit_history_unlocked(config_path, root)
}

fn write_audit_history(
    config_path: &Path,
    root: &Path,
    entries: &[AuditHistoryEntry],
) -> Result<(), String> {
    let path = audit_history_path(config_path, root);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create audit history directory: {e}"))?;
    }
    let encoded = serde_json::to_string_pretty(entries)
        .map_err(|e| format!("Failed to encode audit history: {e}"))?;
    std::fs::write(&path, encoded).map_err(|e| format!("Failed to persist audit history: {e}"))
}

/// Prepend one audit event, keeping newest-first order and the history cap.
pub fn append_audit_history(
    config_path: &Path,
    root: &Path,
    entry: AuditHistoryEntry,
) -> Result<Vec<AuditHistoryEntry>, String> {
    let _guard = PERSIST_LOCK
        .lock()
        .map_err(|_| "Audit history lock poisoned".to_string())?;
    let mut entries = read_audit_history_unlocked(config_path, root);
    entries.insert(0, entry);
    entries.truncate(MAX_AUDIT_HISTORY);
    write_audit_history(config_path, root, &entries)?;
    Ok(entries)
}

pub fn clear_audit_history(config_path: &Path, root: &Path) -> Result<(), String> {
    let _guard = PERSIST_LOCK
        .lock()
        .map_err(|_| "Audit history lock poisoned".to_string())?;
    let path = audit_history_path(config_path, root);
    if path.exists() {
        std::fs::remove_file(path).map_err(|e| format!("Failed to clear audit history: {e}"))?;
    }
    Ok(())
}

/// Write an audit-history export next to the app config and return its path.
pub fn export_audit_history(
    config_path: &Path,
    entries: &[AuditHistoryEntry],
) -> Result<String, String> {
    let _guard = PERSIST_LOCK
        .lock()
        .map_err(|_| "Audit export lock poisoned".to_string())?;
    let dir = config_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("audit-exports");
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("Failed to create audit export directory: {e}"))?;
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or_default();
    let path = dir.join(format!("scrinium-audit-{millis}.json"));
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct AuditExport<'a> {
        exported_at_ms: u128,
        count: usize,
        entries: &'a [AuditHistoryEntry],
    }
    let payload = AuditExport {
        exported_at_ms: millis,
        count: entries.len(),
        entries,
    };
    let encoded = serde_json::to_string_pretty(&payload)
        .map_err(|e| format!("Failed to encode audit export: {e}"))?;
    std::fs::write(&path, encoded).map_err(|e| format!("Failed to export audit history: {e}"))?;
    Ok(path.to_string_lossy().into_owned())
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
            commands::get_recent_workspaces,
            commands::get_session_state,
            commands::save_session_state,
            commands::get_audit_history,
            commands::append_audit_history,
            commands::clear_audit_history,
            commands::export_audit_history,
            commands::list_workspace_files,
            commands::list_workspace_folder,
            commands::search_workspace_files,
            commands::replace_workspace_files,
            commands::read_workspace_file,
            commands::read_workspace_file_bytes,
            commands::write_workspace_file,
            commands::create_workspace_folder,
            commands::rename_workspace_entry,
            commands::delete_workspace_entry,
            commands::list_terminal_shells,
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

    #[test]
    fn recent_workspaces_are_deduped_capped_and_filtered() {
        let dir = temp_dir("recent");
        let config = dir.join("config").join("settings.json");

        let mut workspaces = Vec::new();
        for index in 0..10 {
            let workspace = dir.join(format!("project-{index}"));
            std::fs::create_dir_all(&workspace).expect("create workspace");
            workspaces.push(workspace);
        }

        for workspace in &workspaces {
            save_persisted_workspace(&config, workspace).expect("persist workspace");
        }
        // Re-opening an older workspace moves it to the front without duplicates.
        save_persisted_workspace(&config, &workspaces[5]).expect("persist repeat");

        let recent = load_persisted_recent_workspaces(&config);
        assert_eq!(recent.len(), MAX_RECENT_WORKSPACES);
        assert_eq!(recent[0], workspaces[5].to_string_lossy());
        assert_eq!(
            recent.iter().filter(|p| **p == recent[0]).count(),
            1,
            "recent list should not contain duplicates"
        );
        assert_eq!(load_persisted_workspace(&config), Some(workspaces[5].clone()));

        // Deleting a folder removes it from the recent list on read.
        let removed = workspaces[5].clone();
        std::fs::remove_dir_all(&removed).expect("remove workspace");
        let recent_after_delete = load_persisted_recent_workspaces(&config);
        assert!(!recent_after_delete.iter().any(|p| Path::new(p) == removed));
        assert_eq!(recent_after_delete.len(), MAX_RECENT_WORKSPACES - 1);

        // Corrupt settings fall back gracefully.
        std::fs::write(&config, "{not json").expect("write corrupt settings");
        assert!(load_persisted_recent_workspaces(&config).is_empty());
        assert!(load_persisted_workspace(&config).is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn session_state_roundtrips_per_workspace_and_sanitizes_tabs() {
        let dir = temp_dir("session");
        let config = dir.join("config").join("settings.json");
        let first = dir.join("first");
        let second = dir.join("second");
        std::fs::create_dir_all(&first).expect("first workspace");
        std::fs::create_dir_all(&second).expect("second workspace");

        assert_eq!(
            load_persisted_session(&config, &first),
            SessionState::default()
        );
        save_persisted_session(&config, &first, &SessionState {
            open_tabs: vec![
                "src/App.tsx".into(),
                "src/App.tsx".into(),
                "../escape.txt".into(),
                "README.md".into(),
            ],
            active_tab: Some("README.md".into()),
        })
        .expect("save session");
        save_persisted_session(&config, &second, &SessionState {
            open_tabs: vec!["Cargo.toml".into()],
            active_tab: Some("missing.txt".into()),
        })
        .expect("save second session");

        let first_session = load_persisted_session(&config, &first);
        assert_eq!(first_session.open_tabs, vec!["src/App.tsx", "README.md"]);
        assert_eq!(first_session.active_tab.as_deref(), Some("README.md"));
        let second_session = load_persisted_session(&config, &second);
        assert_eq!(second_session.open_tabs, vec!["Cargo.toml"]);
        assert_eq!(second_session.active_tab, None);

        // Clearing tabs removes the stored session without touching others.
        save_persisted_session(&config, &first, &SessionState::default())
            .expect("clear session");
        assert!(load_persisted_session(&config, &first).open_tabs.is_empty());
        assert_eq!(
            load_persisted_session(&config, &second).open_tabs,
            vec!["Cargo.toml"]
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn audit_history_persists_is_workspace_scoped_and_exports() {
        let dir = temp_dir("audit-history");
        let config = dir.join("config").join("settings.json");
        let first = dir.join("first");
        let second = dir.join("second");
        std::fs::create_dir_all(&first).expect("first workspace");
        std::fs::create_dir_all(&second).expect("second workspace");

        let entry = |index: usize| AuditHistoryEntry {
            time: format!("12:00:{index:02}"),
            path: format!("src/file-{index}.ts"),
            decision: if index % 2 == 0 { "allow" } else { "block" }.into(),
            rule_ids: vec!["AUDIT-001".into()],
            layer: "layer-2".into(),
            tone: if index % 2 == 0 { "ok" } else { "error" }.into(),
            timestamp: Some(index as u64),
            reason: Some("test".into()),
        };

        for index in 0..(MAX_AUDIT_HISTORY + 5) {
            append_audit_history(&config, &first, entry(index)).expect("append audit");
        }
        let history = load_audit_history(&config, &first);
        assert_eq!(history.len(), MAX_AUDIT_HISTORY);
        assert_eq!(history[0].path, format!("src/file-{}.ts", MAX_AUDIT_HISTORY + 4));
        assert!(load_audit_history(&config, &second).is_empty());

        let exported = export_audit_history(&config, &history).expect("export");
        let exported_path = PathBuf::from(&exported);
        assert!(exported_path.is_file());
        let body = std::fs::read_to_string(&exported_path).expect("read export");
        assert!(body.contains("\"count\": 500"));
        assert!(body.contains("src/file-5.ts"));
        assert!(body.contains("src/file-504.ts"));

        clear_audit_history(&config, &first).expect("clear audit");
        assert!(load_audit_history(&config, &first).is_empty());
        // A second workspace keeps an independent audit trail.
        append_audit_history(&config, &second, entry(1)).expect("append second");
        assert_eq!(load_audit_history(&config, &second).len(), 1);
        assert_eq!(load_audit_history(&config, &second)[0].path, "src/file-1.ts");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
