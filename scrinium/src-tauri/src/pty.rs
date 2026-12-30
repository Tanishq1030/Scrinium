use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use anyhow::{Context, Result};
use portable_pty::{
    native_pty_system, Child, CommandBuilder, MasterPty, PtySize, PtySystem,
};
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tokio::sync::mpsc;

type BoxedMasterPty = Box<dyn MasterPty + Send>;
type BoxedChild = Box<dyn Child + Send + Sync>;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct PtyOutputPayload {
    session_id: String,
    data: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct PtyExitPayload {
    session_id: String,
    code: Option<i32>,
}

/// A terminal shell profile offered by the host. `id` is the opaque value
/// passed back to `pty_spawn`; the host resolves it to a concrete executable
/// (including Git Bash lookup on Windows and PATH lookup on Unix).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalShell {
    pub id: String,
    pub label: String,
    pub is_default: bool,
}

struct ResolvedShell {
    program: PathBuf,
    args: Vec<String>,
}

#[cfg(windows)]
const WINDOWS_SHELLS: &[(&str, &str)] = &[
    ("powershell.exe", "PowerShell"),
    ("cmd.exe", "Command Prompt"),
    ("git-bash", "Git Bash"),
];

#[cfg(not(windows))]
const UNIX_SHELLS: &[(&str, &str)] = &[
    ("bash", "bash"),
    ("zsh", "zsh"),
    ("sh", "sh"),
];

#[cfg(windows)]
fn find_on_path(name: &str) -> Option<PathBuf> {
    if name.contains('/') || name.contains('\\') {
        let path = PathBuf::from(name);
        return path.is_file().then_some(path);
    }
    let path_var = std::env::var_os("PATH")?;
    let pathext =
        std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_string());
    let mut names = vec![name.to_string()];
    if !name.contains('.') {
        for ext in pathext.split(';').map(str::trim).filter(|ext| !ext.is_empty()) {
            let ext = if ext.starts_with('.') {
                ext.to_string()
            } else {
                format!(".{ext}")
            };
            names.push(format!("{name}{ext}"));
        }
    }
    for dir in std::env::split_paths(&path_var) {
        for candidate in &names {
            let path = dir.join(candidate);
            if path.is_file() {
                return Some(path);
            }
        }
    }
    None
}

#[cfg(not(windows))]
fn find_on_path(name: &str) -> Option<PathBuf> {
    let path = PathBuf::from(name);
    if path.is_absolute() || name.contains('/') {
        return path.is_file().then_some(path);
    }
    let path_var = std::env::var_os("PATH")?;
    std::env::split_paths(&path_var)
        .map(|dir| dir.join(name))
        .find(|candidate| candidate.is_file())
}

#[cfg(windows)]
fn windows_path(var: &str) -> Option<PathBuf> {
    std::env::var_os(var)
        .map(PathBuf::from)
        .filter(|path| !path.as_os_str().is_empty())
}

#[cfg(windows)]
fn find_windows_powershell() -> Option<PathBuf> {
    if let Some(path) = find_on_path("powershell.exe") {
        return Some(path);
    }
    windows_path("SystemRoot")
        .map(|root| {
            root.join("System32")
                .join("WindowsPowerShell")
                .join("v1.0")
                .join("powershell.exe")
        })
        .filter(|path| path.is_file())
}

#[cfg(windows)]
fn find_windows_cmd() -> Option<PathBuf> {
    if let Some(path) = find_on_path("cmd.exe") {
        return Some(path);
    }
    if let Some(path) = windows_path("ComSpec").filter(|path| path.is_file()) {
        return Some(path);
    }
    windows_path("SystemRoot")
        .map(|root| root.join("System32").join("cmd.exe"))
        .filter(|path| path.is_file())
}

#[cfg(windows)]
fn find_git_bash() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    for var in ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"] {
        if let Some(base) = windows_path(var) {
            let git = base.join("Git");
            candidates.push(git.join("bin").join("bash.exe"));
            candidates.push(git.join("usr").join("bin").join("bash.exe"));
        }
    }
    if let Some(local) = windows_path("LOCALAPPDATA") {
        let git = local.join("Programs").join("Git");
        candidates.push(git.join("bin").join("bash.exe"));
        candidates.push(git.join("usr").join("bin").join("bash.exe"));
    }
    if let Some(git) = find_on_path("git.exe") {
        for ancestor in git.ancestors().skip(1).take(3) {
            candidates.push(ancestor.join("bin").join("bash.exe"));
            candidates.push(ancestor.join("usr").join("bin").join("bash.exe"));
        }
    }
    candidates.into_iter().find(|path| path.is_file())
}

#[cfg(not(windows))]
fn find_unix_shell(id: &str) -> Option<PathBuf> {
    if let Some(path) = find_on_path(id) {
        return Some(path);
    }
    for dir in ["/bin", "/usr/bin", "/usr/local/bin"] {
        let path = std::path::Path::new(dir).join(id);
        if path.is_file() {
            return Some(path);
        }
    }
    None
}

fn resolve_shell(id: &str) -> Option<ResolvedShell> {
    #[cfg(windows)]
    {
        match id {
            "powershell.exe" => find_windows_powershell().map(|program| ResolvedShell {
                program,
                args: vec!["-NoLogo".to_string()],
            }),
            "cmd.exe" => find_windows_cmd().map(|program| ResolvedShell {
                program,
                args: Vec::new(),
            }),
            "git-bash" => find_git_bash().map(|program| ResolvedShell {
                program,
                args: vec!["--login".to_string(), "-i".to_string()],
            }),
            _ => None,
        }
    }
    #[cfg(not(windows))]
    {
        match id {
            "bash" | "zsh" | "sh" => find_unix_shell(id).map(|program| ResolvedShell {
                program,
                args: vec!["-i".to_string()],
            }),
            _ => None,
        }
    }
}

#[cfg(windows)]
fn candidate_shells() -> Vec<(&'static str, &'static str)> {
    WINDOWS_SHELLS.to_vec()
}

#[cfg(not(windows))]
fn candidate_shells() -> Vec<(&'static str, &'static str)> {
    let default_id = default_shell_id();
    let mut ordered = Vec::with_capacity(UNIX_SHELLS.len());
    for (id, label) in UNIX_SHELLS {
        if *id == default_id {
            ordered.push((*id, *label));
        }
    }
    for (id, label) in UNIX_SHELLS {
        if *id != default_id {
            ordered.push((*id, *label));
        }
    }
    ordered
}

fn default_shell_id() -> String {
    #[cfg(windows)]
    {
        for (id, _) in WINDOWS_SHELLS {
            if resolve_shell(id).is_some() {
                return (*id).to_string();
            }
        }
        "cmd.exe".to_string()
    }
    #[cfg(not(windows))]
    {
        let env_shell = std::env::var("SHELL").ok().and_then(|shell| {
            std::path::Path::new(&shell)
                .file_name()
                .and_then(|name| name.to_str())
                .map(str::to_string)
        });
        if let Some(env_shell) = env_shell.as_deref() {
            if UNIX_SHELLS.iter().any(|(id, _)| *id == env_shell)
                && resolve_shell(env_shell).is_some()
            {
                return env_shell.to_string();
            }
        }
        for (id, _) in UNIX_SHELLS {
            if resolve_shell(id).is_some() {
                return (*id).to_string();
            }
        }
        "sh".to_string()
    }
}

#[cfg(windows)]
fn fallback_shell() -> (&'static str, &'static str) {
    ("cmd.exe", "Command Prompt")
}

#[cfg(not(windows))]
fn fallback_shell() -> (&'static str, &'static str) {
    ("sh", "sh")
}

/// Shells the host can actually launch, with the platform default first.
pub fn available_shells() -> Vec<TerminalShell> {
    let default_id = default_shell_id();
    let mut shells: Vec<TerminalShell> = Vec::new();
    for (id, label) in candidate_shells() {
        if shells.iter().any(|shell| shell.id == id) || resolve_shell(id).is_none() {
            continue;
        }
        shells.push(TerminalShell {
            id: id.to_string(),
            label: label.to_string(),
            is_default: id == default_id,
        });
    }
    if shells.is_empty() {
        let (id, label) = fallback_shell();
        shells.push(TerminalShell {
            id: id.to_string(),
            label: label.to_string(),
            is_default: true,
        });
    } else if !shells.iter().any(|shell| shell.is_default) {
        if let Some(first) = shells.first_mut() {
            first.is_default = true;
        }
    }
    shells
}

struct PtySession {
    master: BoxedMasterPty,
    child: BoxedChild,
    writer: mpsc::UnboundedSender<Vec<u8>>,
    _reader_handle: tokio::task::JoinHandle<()>,
    _writer_handle: tokio::task::JoinHandle<()>,
}

impl PtySession {
    fn new(
        master: BoxedMasterPty,
        child: BoxedChild,
        writer: mpsc::UnboundedSender<Vec<u8>>,
        reader_handle: tokio::task::JoinHandle<()>,
        writer_handle: tokio::task::JoinHandle<()>,
    ) -> Self {
        Self {
            master,
            child,
            writer,
            _reader_handle: reader_handle,
            _writer_handle: writer_handle,
        }
    }
}

pub struct PtyManager {
    sessions: Arc<Mutex<HashMap<String, PtySession>>>,
    pty_system: Box<dyn PtySystem + Send>,
    app_handle: Option<AppHandle>,
}

impl Default for PtyManager {
    fn default() -> Self {
        let pty_system = native_pty_system();
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
            pty_system,
            app_handle: None,
        }
    }
}

impl PtyManager {
    pub fn set_app_handle(&mut self, app_handle: AppHandle) {
        self.app_handle = Some(app_handle);
    }

    fn emit_exit(&self, session_id: &str, code: Option<i32>) {
        if let Some(app) = &self.app_handle {
            let payload = PtyExitPayload {
                session_id: session_id.to_string(),
                code,
            };
            let _ = app.emit("pty:exit", payload);
        }
    }

    pub fn spawn(
        &self,
        session_id: String,
        program: String,
        cols: u16,
        rows: u16,
        cwd: Option<PathBuf>,
    ) -> Result<()> {
        let resolved = resolve_shell(&program).ok_or_else(|| {
            anyhow::anyhow!(
                "Terminal shell '{}' is not available on this system",
                program
            )
        })?;
        let mut sessions = self
            .sessions
            .lock()
            .map_err(|_| anyhow::anyhow!("PTY session lock poisoned"))?;

        if sessions.contains_key(&session_id) {
            anyhow::bail!("Session {} already exists", session_id);
        }

        let pair = self
            .pty_system
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .context("Failed to open PTY")?;

        let mut cmd = CommandBuilder::new(resolved.program);
        for arg in &resolved.args {
            cmd.arg(arg);
        }
        if let Some(cwd) = cwd.filter(|path| path.is_dir()) {
            cmd.cwd(cwd);
        }
        cmd.env("TERM", "xterm-256color");

        let child = pair
            .slave
            .spawn_command(cmd)
            .with_context(|| format!("Failed to spawn shell '{program}'"))?;

        let master = pair.master;
        let (tx, mut rx) = mpsc::unbounded_channel::<Vec<u8>>();

        let reader = master
            .try_clone_reader()
            .context("Failed to clone reader")?;
        let writer = master.take_writer().context("Failed to take writer")?;

        let reader = Arc::new(Mutex::new(reader));
        let writer = Arc::new(Mutex::new(writer));

        let session_id_clone = session_id.clone();
        let sessions_clone = self.sessions.clone();
        let reader_clone = reader.clone();
        let app_handle = self.app_handle.clone();

        // Reader task - reads from PTY and emits events
        let reader_handle = tokio::spawn(async move {
            loop {
                let reader = reader_clone.clone();
                let session_id = session_id_clone.clone();

                let read_result = tokio::task::spawn_blocking(move || {
                    let mut reader = match reader.lock() {
                        Ok(reader) => reader,
                        Err(_) => return (Err(std::io::Error::other("PTY reader lock poisoned")), Vec::new()),
                    };
                    let mut buf = vec![0u8; 8192];
                    let n = reader.read(&mut buf);
                    (n, buf)
                })
                .await;

                match read_result {
                    Ok((Ok(0), _)) => break, // EOF
                    Ok((Ok(n), buf)) => {
                        if let Some(app) = &app_handle {
                            let data = String::from_utf8_lossy(&buf[..n]).into_owned();
                            let payload = PtyOutputPayload {
                                session_id: session_id.clone(),
                                data,
                            };
                            let _ = app.emit("pty:output", payload);
                        }
                    }
                    Ok((Err(e), _)) => {
                        log::error!("PTY read error for session {}: {}", session_id_clone, e);
                        break;
                    }
                    Err(e) => {
                        log::error!("PTY read task error for session {}: {}", session_id_clone, e);
                        break;
                    }
                }
            }

            if let Some(app) = &app_handle {
                let _ = app.emit(
                    "pty:exit",
                    PtyExitPayload {
                        session_id: session_id_clone.clone(),
                        code: None,
                    },
                );
            }

            if let Ok(mut sessions) = sessions_clone.lock() {
                sessions.remove(&session_id_clone);
            }
        });

        let writer_clone = writer;
        let writer_handle = tokio::spawn(async move {
            while let Some(data) = rx.recv().await {
                let writer = writer_clone.clone();
                let data_clone = data.clone();
                let write_result = tokio::task::spawn_blocking(move || {
                    let mut writer = match writer.lock() {
                        Ok(writer) => writer,
                        Err(_) => {
                            return Err(std::io::Error::other("PTY writer lock poisoned"))
                        }
                    };
                    writer.write_all(&data_clone)
                })
                .await;

                match write_result {
                    Ok(Ok(())) => {
                        let writer = writer_clone.clone();
                        let flush_result = tokio::task::spawn_blocking(move || {
                            let mut writer = match writer.lock() {
                                Ok(writer) => writer,
                                Err(_) => {
                                    return Err(std::io::Error::other(
                                        "PTY writer lock poisoned",
                                    ))
                                }
                            };
                            writer.flush()
                        })
                        .await;

                        match flush_result {
                            Ok(Ok(())) => {}
                            Ok(Err(e)) => {
                                log::error!("PTY flush error: {}", e);
                                break;
                            }
                            Err(e) => {
                                log::error!("PTY flush task error: {}", e);
                                break;
                            }
                        }
                    }
                    Ok(Err(e)) => {
                        log::error!("PTY write error: {}", e);
                        break;
                    }
                    Err(e) => {
                        log::error!("PTY write task error: {}", e);
                        break;
                    }
                }
            }
        });

        let session = PtySession::new(master, child, tx, reader_handle, writer_handle);
        sessions.insert(session_id, session);

        Ok(())
    }

    pub fn write(&self, session_id: &str, data: String) -> Result<()> {
        let sessions = self
            .sessions
            .lock()
            .map_err(|_| anyhow::anyhow!("PTY session lock poisoned"))?;
        let session = sessions
            .get(session_id)
            .ok_or_else(|| anyhow::anyhow!("Session {session_id} not found"))?;

        session
            .writer
            .send(data.into_bytes())
            .map_err(|_| anyhow::anyhow!("Failed to send data to PTY writer"))?;

        Ok(())
    }

    pub fn resize(&self, session_id: &str, cols: u16, rows: u16) -> Result<()> {
        let sessions = self
            .sessions
            .lock()
            .map_err(|_| anyhow::anyhow!("PTY session lock poisoned"))?;
        let session = sessions
            .get(session_id)
            .ok_or_else(|| anyhow::anyhow!("Session {session_id} not found"))?;

        session
            .master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .context("Failed to resize PTY")?;

        Ok(())
    }

    pub fn kill(&self, session_id: &str) -> Result<()> {
        let mut sessions = self
            .sessions
            .lock()
            .map_err(|_| anyhow::anyhow!("PTY session lock poisoned"))?;
        if let Some(mut session) = sessions.remove(session_id) {
            let _ = session.child.kill();
            self.emit_exit(session_id, None);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shell_catalog_has_exactly_one_default() {
        let shells = available_shells();
        assert!(!shells.is_empty());
        assert_eq!(
            shells.iter().filter(|shell| shell.is_default).count(),
            1,
            "shells: {shells:?}"
        );
        assert!(shells.iter().all(|shell| !shell.id.is_empty()));
        assert!(shells.iter().all(|shell| !shell.label.is_empty()));
    }

    #[test]
    fn unknown_shell_profile_is_rejected() {
        assert!(resolve_shell("definitely-not-a-shell").is_none());
    }

    #[test]
    fn catalog_excludes_unavailable_profiles() {
        for shell in available_shells() {
            assert!(
                resolve_shell(&shell.id).is_some(),
                "listed shell {} must resolve",
                shell.id
            );
        }
    }
}
