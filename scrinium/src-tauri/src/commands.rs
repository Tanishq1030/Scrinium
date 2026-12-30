use crate::policy::{AuditSidecarConfig, Policy};
use crate::{AppState, WorkspaceInfo, WorkspaceRuntime};
use anyhow::Result;
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use std::fs;
use std::io::{BufRead, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;
use tauri::State;

/// Upper bound for a single in-memory media/binary preview.
const MAX_PREVIEW_BYTES: u64 = 256 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteVerdict {
    pub allowed: bool,
    pub layer: String, // "layer-1" | "layer-2" | "io"
    pub decision: String, // "allow" | "block" | "require_approval"
    pub rule_ids: Vec<String>,
    pub reason: Option<String>,
    pub warning: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteApproval {
    pub rel_path: String,
    pub acknowledge_rule_ids: Vec<String>,
    pub content_sha256: String,
}

fn infer_language(rel_path: &str) -> &'static str {
    let lower = rel_path.to_lowercase();
    if lower.ends_with(".rs") { "rust" }
    else if lower.ends_with(".ts") || lower.ends_with(".tsx") { "typescript" }
    else if lower.ends_with(".toml") { "toml" }
    else if lower.ends_with(".json") { "json" }
    else if lower.ends_with(".md") { "markdown" }
    else { "plaintext" }
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

/// Reject absolute paths, drive prefixes, and `..` traversal before touching disk.
///
/// Normalize separators first so Windows-style escapes are also rejected when
/// the workspace policy is evaluated on Unix hosts.
fn is_safe_relative_path(rel_path: &str) -> bool {
    let trimmed = rel_path.trim();
    if trimmed.is_empty() {
        return false;
    }
    let normalized = trimmed.replace('\\', "/");
    let bytes = normalized.as_bytes();
    if bytes.first() == Some(&b'/') {
        return false;
    }
    if bytes.len() >= 2 && bytes[1] == b':' && bytes[0].is_ascii_alphabetic() {
        return false;
    }
    let path = Path::new(&normalized);
    if path.is_absolute() {
        return false;
    }
    path.components()
        .all(|c| matches!(c, Component::Normal(_) | Component::CurDir))
}

/* ------------------------------------------------------------------ */
/* Workspace selection + persistence                                  */
/* ------------------------------------------------------------------ */

#[tauri::command]
pub async fn get_workspace_info(state: State<'_, AppState>) -> Result<WorkspaceInfo, String> {
    let workspace = state.snapshot_workspace()?;
    Ok(workspace.info())
}

#[tauri::command]
pub async fn open_workspace(
    state: State<'_, AppState>,
    path: String,
) -> Result<WorkspaceInfo, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("Workspace path is empty".into());
    }

    let candidate = PathBuf::from(trimmed);
    if !candidate.is_absolute() {
        return Err("Workspace path must be an absolute folder path".into());
    }
    if !candidate.is_dir() {
        return Err(format!("Workspace folder not found: {}", candidate.display()));
    }

    let root = crate::clean_canonical_path(
        candidate
            .canonicalize()
            .map_err(|e| format!("Failed to resolve workspace folder: {e}"))?,
    );
    let policy = Policy::load_or_default(&root.join("anchor.policy.toml"));

    // Do filesystem work before taking the state lock; the critical section
    // only swaps the in-memory workspace snapshot.
    crate::save_persisted_workspace(&state.config_path, &root)?;

    let next = {
        let mut workspace = state
            .workspace
            .lock()
            .map_err(|_| "Workspace state lock poisoned".to_string())?;
        workspace.root = root;
        workspace.policy = policy;
        workspace.clone()
    };

    Ok(next.info())
}

/// Return recent workspaces (newest first) that still exist on disk.
#[tauri::command]
pub async fn get_recent_workspaces(state: State<'_, AppState>) -> Result<Vec<String>, String> {
    Ok(crate::load_persisted_recent_workspaces(&state.config_path))
}

/// Load the saved open-tab session for the active workspace.
#[tauri::command]
pub async fn get_session_state(
    state: State<'_, AppState>,
) -> Result<crate::SessionState, String> {
    let root = state.snapshot_workspace()?.root;
    Ok(crate::load_persisted_session(&state.config_path, &root))
}

/// Persist the open-tab session for the active workspace (paths only).
#[tauri::command]
pub async fn save_session_state(
    state: State<'_, AppState>,
    open_tabs: Vec<String>,
    active_tab: Option<String>,
) -> Result<(), String> {
    let root = state.snapshot_workspace()?.root;
    crate::save_persisted_session(
        &state.config_path,
        &root,
        &crate::SessionState {
            open_tabs,
            active_tab,
        },
    )
}

/// Return the persisted governance audit trail for the active workspace.
#[tauri::command]
pub async fn get_audit_history(
    state: State<'_, AppState>,
) -> Result<Vec<crate::AuditHistoryEntry>, String> {
    let root = state.snapshot_workspace()?.root;
    Ok(crate::load_audit_history(&state.config_path, &root))
}

/// Append one governance event to the persisted audit trail.
#[tauri::command]
pub async fn append_audit_history(
    state: State<'_, AppState>,
    entry: crate::AuditHistoryEntry,
) -> Result<Vec<crate::AuditHistoryEntry>, String> {
    let root = state.snapshot_workspace()?.root;
    crate::append_audit_history(&state.config_path, &root, entry)
}

/// Clear the persisted audit trail for the active workspace.
#[tauri::command]
pub async fn clear_audit_history(state: State<'_, AppState>) -> Result<(), String> {
    let root = state.snapshot_workspace()?.root;
    crate::clear_audit_history(&state.config_path, &root)
}

/// Export the supplied audit entries to a JSON file and return its path.
#[tauri::command]
pub async fn export_audit_history(
    state: State<'_, AppState>,
    entries: Vec<crate::AuditHistoryEntry>,
) -> Result<String, String> {
    // Snapshot the workspace so switching mid-export cannot change config state.
    let _workspace = state.snapshot_workspace()?;
    crate::export_audit_history(&state.config_path, &entries)
}

/// Orchestrated write: Layer-1 policy → Layer-2 audit sidecar → disk write.
///
/// The workspace snapshot (root + policy + resource directory) is cloned under
/// a short lock; file IO and sidecar IPC happen entirely after it is released.
#[tauri::command]
pub async fn write_workspace_file(
    state: State<'_, AppState>,
    rel_path: String,
    content: String,
    approval: Option<WriteApproval>,
    create_only: Option<bool>,
) -> Result<WriteVerdict, String> {
    let workspace = state.snapshot_workspace()?;
    let verdict = write_workspace_file_impl(
        &workspace,
        &rel_path,
        &content,
        approval,
        create_only.unwrap_or(false),
    )?;

    // Editing the policy file takes effect immediately for subsequent checks.
    if verdict.allowed && is_policy_file_path(&rel_path) {
        reload_workspace_policy(&state, &workspace.root);
    }

    Ok(verdict)
}

fn is_policy_file_path(rel_path: &str) -> bool {
    let mut normalized = rel_path.trim().replace('\\', "/");
    while let Some(rest) = normalized.strip_prefix("./") {
        normalized = rest.to_string();
    }
    normalized == "anchor.policy.toml"
}

/// Reload `anchor.policy.toml` off-lock, then swap it into the active workspace
/// only if the user has not switched to a different root meanwhile.
fn reload_workspace_policy(state: &AppState, workspace_root: &Path) {
    let policy = Policy::load_or_default(&workspace_root.join("anchor.policy.toml"));
    if let Ok(mut active) = state.workspace.lock() {
        if active.root == workspace_root {
            active.policy = policy;
        }
    }
}

fn write_workspace_file_impl(
    workspace: &WorkspaceRuntime,
    rel_path: &str,
    content: &str,
    approval: Option<WriteApproval>,
    create_only: bool,
) -> Result<WriteVerdict, String> {
    let root = workspace.root.clone();
    let rel_path = rel_path.to_string();
    let content = content.to_string();

    // --- Layer-1: workspace containment ---
    if !is_safe_relative_path(&rel_path) {
        return Ok(WriteVerdict {
            allowed: false,
            layer: "layer-1".into(),
            decision: "block".into(),
            rule_ids: vec!["L1-PATH".into()],
            reason: Some(format!(
                "Layer-1 write guard blocked path outside workspace: {}",
                rel_path
            )),
            warning: None,
        });
    }

    // Creating a new file must never overwrite an existing entry (including
    // hidden/ignored files that are absent from the Explorer tree).
    if create_only && fs::symlink_metadata(root.join(&rel_path)).is_ok() {
        return Err(format!("File already exists: {rel_path}"));
    }

    // Read existing content BEFORE acquiring the policy lock (no IO under the lock).
    let target = root.join(&rel_path);
    let before_bytes = fs::read(&target).unwrap_or_default();
    let existing_content = std::str::from_utf8(&before_bytes).ok();

    // --- Layer-1: protected paths + delete ratio (pure in-memory) ---
    let policy = &workspace.policy;
    let audit_cfg = policy.audit_config();
    let layer1_allowed = policy
        .allow_write_with_existing(&rel_path, existing_content, &content)
        .map_err(|e| e.to_string())?;

    if !layer1_allowed.allowed {
        return Ok(WriteVerdict {
            allowed: false,
            layer: "layer-1".into(),
            decision: "block".into(),
            rule_ids: vec!["L1-POLICY".into()],
            reason: Some(layer1_allowed.reason.unwrap_or_default()),
            warning: None,
        });
    }

    // Compute SHA-256 of the new content for approval validation later.
    let after_sha256 = sha256_hex(content.as_bytes());

    // --- Layer-2: only if sidecar is enabled ---
    let should_run_sidecar = audit_cfg.enabled && !audit_cfg.executable.is_empty();

    if should_run_sidecar {
        let language = infer_language(&rel_path);
        let before_sha256 = sha256_hex(&before_bytes);

        // Call the stdio JSON-RPC sidecar directly.
        let outcome = call_sidecar_check_write(
            &audit_cfg,
            &root,
            workspace.resource_dir.as_deref(),
            &rel_path,
            language,
            &before_sha256,
            &content,
        );

        match outcome {
            SidecarVerdict::Allow => {
                // Proceed to disk write
                return commit_to_disk(&root, &rel_path, &content, None);
            }
            SidecarVerdict::Block { rule_ids, reason } => {
                return Ok(WriteVerdict {
                    allowed: false,
                    layer: "layer-2".into(),
                    decision: "block".into(),
                    rule_ids,
                    reason: Some(reason.unwrap_or_else(|| "Blocked by anchor-audit".into())),
                    warning: None,
                });
            }
            SidecarVerdict::RequireApproval { rule_ids, reason } => {
                // Check if an approval was provided and is valid.
                // Approval is scoped to (relPath, contentSha256, ruleIds).
                if let Some(appv) = approval {
                    if appv.rel_path.replace('\\', "/") != rel_path.replace('\\', "/") {
                        return Ok(WriteVerdict {
                            allowed: false,
                            layer: "layer-2".into(),
                            decision: "require_approval".into(),
                            rule_ids: rule_ids.clone(),
                            reason: Some("Approval is scoped to a different path".into()),
                            warning: None,
                        });
                    }
                    // Validate content SHA-256 matches
                    if appv.content_sha256 != after_sha256 {
                        return Ok(WriteVerdict {
                            allowed: false,
                            layer: "layer-2".into(),
                            decision: "require_approval".into(),
                            rule_ids: rule_ids.clone(),
                            reason: Some("Content modified since approval; recompute SHA-256".into()),
                            warning: None,
                        });
                    }
                    // Validate every requested rule_id is in the audited rule_ids
                    let ack_rule_ids: HashSet<&String> = appv
                        .acknowledge_rule_ids
                        .iter()
                        .collect();
                    let missing: Vec<String> = rule_ids
                        .iter()
                        .filter(|rid| !ack_rule_ids.contains(rid))
                        .map(|s| s.clone())
                        .collect();
                    if !missing.is_empty() {
                        return Ok(WriteVerdict {
                            allowed: false,
                            layer: "layer-2".into(),
                            decision: "require_approval".into(),
                            rule_ids,
                            reason: Some(format!(
                                "Missing rule IDs in approval: {}",
                                missing.join(", ")
                            )),
                            warning: None,
                        });
                    }
                    // Approved! Write to disk and return allow verdict
                    return commit_to_disk(&root, &rel_path, &content, None);
                }
                // No approval provided - return require_approval verdict
                return Ok(WriteVerdict {
                    allowed: false,
                    layer: "layer-2".into(),
                    decision: "require_approval".into(),
                    rule_ids,
                    reason: Some(
                        reason
                            .unwrap_or_else(|| "Requires approval by anchor-audit".into()),
                    ),
                    warning: None,
                });
            }
            SidecarVerdict::Unavailable(err_msg) => {
                if audit_cfg.fail_policy == "fail_closed" {
                    return Ok(WriteVerdict {
                        allowed: false,
                        layer: "layer-2".into(),
                        decision: "block".into(),
                        rule_ids: vec!["LAYER2_UNAVAILABLE".into()],
                        reason: Some("LAYER2_UNAVAILABLE".into()),
                        warning: Some(err_msg),
                    });
                }
                // fail_open: proceed to disk with a non-fatal warning
                return commit_to_disk(&root, &rel_path, &content, Some(err_msg));
            }
        }
    }

    // --- No sidecar: just commit to disk (Layer-1 already passed) ---
    commit_to_disk(&root, &rel_path, &content, None)
}

fn commit_to_disk(
    root: &Path,
    rel_path: &str,
    content: &str,
    warning: Option<String>,
) -> Result<WriteVerdict, String> {
    let target = root.join(rel_path);
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        // Defense in depth: ensure the resolved parent stays inside the workspace.
        let canonical_root = root.canonicalize().map_err(|e| e.to_string())?;
        let canonical_parent = parent.canonicalize().map_err(|e| e.to_string())?;
        if !canonical_parent.starts_with(&canonical_root) {
            return Err(format!("Path traversal attempt blocked: {rel_path}"));
        }
    }
    fs::write(target, content.as_bytes()).map_err(|e| e.to_string())?;

    Ok(WriteVerdict {
        allowed: true,
        layer: "layer-2".into(),
        decision: "allow".into(),
        rule_ids: Vec::new(),
        reason: None,
        warning,
    })
}

enum SidecarVerdict {
    Allow,
    Block { rule_ids: Vec<String>, reason: Option<String> },
    RequireApproval { rule_ids: Vec<String>, reason: Option<String> },
    Unavailable(String),
}

/// Resolve the sidecar executable for both packaged and dev runs.
///
/// Packaged builds ship the binary as a Tauri resource (`<resource>/sidecar/…`).
/// Relative paths in the workspace policy are still supported for development
/// and custom workspaces. The bundled resource is preferred when present.
fn resolve_sidecar_executable(
    cfg: &AuditSidecarConfig,
    root: &Path,
    resource_dir: Option<&Path>,
) -> PathBuf {
    let configured = Path::new(&cfg.executable);
    if configured.is_absolute() {
        return configured.to_path_buf();
    }

    // Shared `anchor.policy.toml` files may name the Windows `.exe`; on Unix
    // hosts also accept the extension-less binary produced by Cargo.
    #[allow(unused_mut)]
    let mut relative_executables: Vec<&Path> = vec![configured];
    #[cfg(not(windows))]
    if let Some(stripped) = cfg.executable.strip_suffix(".exe") {
        if !stripped.is_empty() {
            relative_executables.push(Path::new(stripped));
        }
    }

    let mut candidates: Vec<PathBuf> = Vec::new();
    for relative in &relative_executables {
        if let Some(resource_dir) = resource_dir {
            if let Some(name) = relative.file_name() {
                candidates.push(resource_dir.join("sidecar").join(name));
            }
            candidates.push(resource_dir.join(relative));
        }
        candidates.push(root.join(relative));

        // Under `tauri dev` (or `cargo test`) the release sidecar lives in the
        // repository even when the user opens a workspace outside this checkout.
        #[cfg(debug_assertions)]
        if let Some(project_root) = Path::new(env!("CARGO_MANIFEST_DIR")).parent() {
            candidates.push(project_root.join(relative));
        }
    }

    let fallback = if let (Some(resource_dir), Some(name)) =
        (resource_dir, configured.file_name())
    {
        resource_dir.join("sidecar").join(name)
    } else {
        root.join(configured)
    };

    candidates
        .into_iter()
        .find(|candidate| candidate.is_file())
        .unwrap_or(fallback)
}

fn call_sidecar_check_write(
    cfg: &AuditSidecarConfig,
    root: &Path,
    resource_dir: Option<&Path>,
    rel_path: &str,
    language: &str,
    before_sha256: &str,
    after_content: &str,
) -> SidecarVerdict {
    // Build the JSON-RPC 2.0 request line.
    let request = serde_json::json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "audit.check_write",
        "params": {
            "relPath": rel_path,
            "language": language,
            "beforeSha256": before_sha256,
            "afterContent": after_content,
            "policyRef": cfg.executable,
        }
    });

    let request_line = match serde_json::to_string(&request) {
        Ok(line) => line,
        Err(e) => {
            return SidecarVerdict::Unavailable(format!(
                "Failed to encode sidecar request: {e}"
            ));
        }
    };

    let executable = resolve_sidecar_executable(cfg, root, resource_dir);

    let mut child = match Command::new(&executable)
        .args(&cfg.args)
        .current_dir(root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(child) => child,
        Err(e) => {
            return SidecarVerdict::Unavailable(format!(
                "Failed to spawn sidecar `{}`: {e}",
                executable.display()
            ));
        }
    };

    // Send the single request line, then close stdin so the sidecar drains and exits.
    if let Some(mut stdin) = child.stdin.take() {
        let write_res = stdin
            .write_all(request_line.as_bytes())
            .and_then(|_| stdin.write_all(b"\n"))
            .and_then(|_| stdin.flush());
        if let Err(e) = write_res {
            let _ = child.kill();
            let _ = child.wait();
            return SidecarVerdict::Unavailable(format!(
                "Failed to write sidecar request: {e}"
            ));
        }
    }

    let stdout = match child.stdout.take() {
        Some(stdout) => stdout,
        None => {
            let _ = child.kill();
            let _ = child.wait();
            return SidecarVerdict::Unavailable("Sidecar stdout was not captured".into());
        }
    };

    // Read the response line on a worker thread so the per-call timeout is enforced.
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut line = String::new();
        let res = std::io::BufReader::new(stdout).read_line(&mut line);
        let _ = tx.send((res, line));
    });

    let timeout = Duration::from_millis(cfg.timeout_ms.max(1));
    let response_line = match rx.recv_timeout(timeout) {
        Ok((Ok(_), line)) => line,
        Ok((Err(e), _)) => {
            let _ = child.kill();
            let _ = child.wait();
            return SidecarVerdict::Unavailable(format!(
                "Failed to read sidecar response: {e}"
            ));
        }
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            return SidecarVerdict::Unavailable(format!(
                "Sidecar timed out after {}ms",
                timeout.as_millis()
            ));
        }
    };

    let _ = child.kill();
    let _ = child.wait();

    parse_sidecar_response(&response_line)
}

fn parse_sidecar_response(response_line: &str) -> SidecarVerdict {
    if response_line.trim().is_empty() {
        return SidecarVerdict::Unavailable("Sidecar returned an empty response".into());
    }

    let response: Value = match serde_json::from_str(response_line) {
        Ok(v) => v,
        Err(_) => {
            return SidecarVerdict::Unavailable("Failed to parse sidecar response".into());
        }
    };

    if let Some(err) = response.get("error") {
        let message = err
            .get("message")
            .and_then(|m| m.as_str())
            .unwrap_or("unknown error");
        return SidecarVerdict::Unavailable(format!("Sidecar RPC error: {message}"));
    }

    let result = match response.get("result") {
        Some(r) => r,
        None => return SidecarVerdict::Unavailable("Sidecar response missing `result`".into()),
    };

    let decision = match result.get("decision").and_then(|d| d.as_str()) {
        Some(d) => d,
        None => return SidecarVerdict::Unavailable("Sidecar response missing `decision`".into()),
    };

    let rule_ids = result
        .get("ruleIds")
        .and_then(|r| r.as_array())
        .map(|arr| arr.iter().filter_map(|v| v.as_str().map(String::from)).collect())
        .unwrap_or_default();

    let reason = result
        .get("reason")
        .and_then(|r| r.as_str())
        .map(String::from);

    match decision {
        "allow" => SidecarVerdict::Allow,
        "block" => SidecarVerdict::Block {
            rule_ids,
            reason,
        },
        "require_approval" => SidecarVerdict::RequireApproval {
            rule_ids,
            reason,
        },
        other => SidecarVerdict::Unavailable(format!("Unknown sidecar decision: {other}")),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileNode {
    pub name: String,
    pub path: String,
    #[serde(rename = "type")]
    pub node_type: String,
    pub children: Option<Vec<FileNode>>,
    pub expanded: Option<bool>,
}

const IGNORED_DIRS: &[&str] = &["node_modules", "target", ".git", "dist"];
const MAX_TREE_DEPTH: usize = 6;
const MAX_SEARCH_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_SEARCH_MATCHES: usize = 200;
const MAX_SEARCH_PREVIEW_CHARS: usize = 240;

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchOptions {
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub whole_word: bool,
    #[serde(default)]
    pub use_regex: bool,
    #[serde(default)]
    pub include_globs: Vec<String>,
    #[serde(default)]
    pub exclude_globs: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchMatch {
    /// 1-based line number in the matched file.
    pub line: usize,
    /// 1-based column within the line, measured in UTF-16 code units so it
    /// lines up with Monaco's cursor positions.
    pub column: usize,
    /// Trimmed line preview, truncated for display in the sidebar.
    pub preview: String,
    /// UTF-16 offsets of the matched text inside `preview` (for highlighting).
    pub highlight_start: Option<usize>,
    pub highlight_end: Option<usize>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchFileResult {
    pub path: String,
    pub matches: Vec<SearchMatch>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SearchResponse {
    pub results: Vec<SearchFileResult>,
    pub truncated: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceFileResult {
    pub path: String,
    pub replacements: usize,
    pub allowed: bool,
    pub layer: String,
    pub decision: String,
    pub rule_ids: Vec<String>,
    pub reason: Option<String>,
    pub warning: Option<String>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceResponse {
    pub files: Vec<ReplaceFileResult>,
    pub replaced_files: usize,
    pub total_replacements: usize,
    pub blocked_files: usize,
}

fn build_workspace_tree(root: &Path, dir: &Path, depth: usize) -> Vec<FileNode> {
    let mut entries: Vec<_> = match fs::read_dir(dir) {
        Ok(rd) => rd.filter_map(|e| e.ok()).collect(),
        Err(_) => return Vec::new(),
    };
    entries.sort_by(|a, b| {
        let a_is_dir = a.file_type().map(|t| t.is_dir()).unwrap_or(false);
        let b_is_dir = b.file_type().map(|t| t.is_dir()).unwrap_or(false);
        b_is_dir.cmp(&a_is_dir).then_with(|| {
            a.file_name()
                .to_string_lossy()
                .to_lowercase()
                .cmp(&b.file_name().to_string_lossy().to_lowercase())
        })
    });

    let mut nodes = Vec::new();
    for entry in entries {
        let file_type = match entry.file_type() {
            Ok(t) => t,
            Err(_) => continue,
        };
        // Never follow symlinks/junctions while listing.
        if file_type.is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        let full_path = entry.path();
        let rel_path = match full_path.strip_prefix(root) {
            Ok(rel) => rel.to_string_lossy().replace('\\', "/"),
            Err(_) => continue,
        };

        if file_type.is_dir() {
            if IGNORED_DIRS.contains(&name.as_str()) || name.starts_with('.') {
                continue;
            }
            // `None` means the folder has not been expanded yet and its
            // children must be fetched lazily through `list_workspace_folder`.
            let children = if depth >= MAX_TREE_DEPTH {
                None
            } else {
                Some(build_workspace_tree(root, &full_path, depth + 1))
            };
            nodes.push(FileNode {
                name,
                path: rel_path,
                node_type: "folder".into(),
                children,
                expanded: Some(false),
            });
        } else if file_type.is_file() {
            nodes.push(FileNode {
                name,
                path: rel_path,
                node_type: "file".into(),
                children: None,
                expanded: None,
            });
        }
    }
    nodes
}

#[tauri::command]
pub async fn list_workspace_files(state: State<'_, AppState>) -> Result<Vec<FileNode>, String> {
    let workspace = state.snapshot_workspace()?;
    let root = workspace.root;
    Ok(build_workspace_tree(&root, &root, 0))
}

/// List the direct children of one workspace folder that was not expanded by
/// the initial depth-limited tree scan. Folders returned here are always
/// unloaded (`children: None`) so arbitrarily deep trees expand on demand.
fn list_workspace_folder_impl(root: &Path, rel_path: &str) -> Result<Vec<FileNode>, String> {
    let normalized = rel_path.trim().replace('\\', "/");
    let normalized = normalized.trim_matches('/');
    if normalized.is_empty() || normalized == "." {
        return Ok(build_workspace_tree(root, root, 0));
    }
    if !is_safe_relative_path(normalized) {
        return Err(format!("Path traversal attempt blocked: {rel_path}"));
    }

    let canonical_root = root
        .canonicalize()
        .map_err(|e| format!("Failed to canonicalize workspace root: {e}"))?;
    let candidate = root.join(normalized);
    let metadata = fs::symlink_metadata(&candidate)
        .map_err(|_| format!("Folder not found: {normalized}"))?;
    if metadata.file_type().is_symlink() {
        return Err(format!("Symlinks are not managed by Scrinium: {normalized}"));
    }
    let canonical_dir = candidate
        .canonicalize()
        .map_err(|e| format!("Failed to resolve folder {normalized}: {e}"))?;
    if canonical_dir == canonical_root || !canonical_dir.starts_with(&canonical_root) {
        return Err(format!("Path traversal attempt blocked: {normalized}"));
    }
    if !canonical_dir.is_dir() {
        return Err(format!("Not a folder: {normalized}"));
    }

    // Read from the caller-rooted path so returned paths strip cleanly against
    // `root` (canonicalize may add a Windows verbatim prefix).
    let display_dir = root.join(normalized);
    let mut entries: Vec<_> = fs::read_dir(&display_dir)
        .map_err(|e| format!("Failed to read folder {normalized}: {e}"))?
        .filter_map(|entry| entry.ok())
        .collect();
    entries.sort_by(|a, b| {
        let a_is_dir = a.file_type().map(|t| t.is_dir()).unwrap_or(false);
        let b_is_dir = b.file_type().map(|t| t.is_dir()).unwrap_or(false);
        b_is_dir.cmp(&a_is_dir).then_with(|| {
            a.file_name()
                .to_string_lossy()
                .to_lowercase()
                .cmp(&b.file_name().to_string_lossy().to_lowercase())
        })
    });

    let mut nodes = Vec::new();
    for entry in entries {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        let full_path = entry.path();
        let Ok(rel) = full_path.strip_prefix(root) else {
            continue;
        };
        let rel_path = rel.to_string_lossy().replace('\\', "/");
        if file_type.is_dir() {
            if IGNORED_DIRS.contains(&name.as_str()) || name.starts_with('.') {
                continue;
            }
            nodes.push(FileNode {
                name,
                path: rel_path,
                node_type: "folder".into(),
                children: None,
                expanded: Some(false),
            });
        } else if file_type.is_file() {
            nodes.push(FileNode {
                name,
                path: rel_path,
                node_type: "file".into(),
                children: None,
                expanded: None,
            });
        }
    }
    Ok(nodes)
}

#[tauri::command]
pub async fn list_workspace_folder(
    state: State<'_, AppState>,
    rel_path: String,
) -> Result<Vec<FileNode>, String> {
    let workspace = state.snapshot_workspace()?;
    list_workspace_folder_impl(&workspace.root, &rel_path)
}

/* ------------------------------------------------------------------ */
/* Content search                                                     */
/* ------------------------------------------------------------------ */

fn preview_line(line: &str) -> String {
    let trimmed = line.trim();
    let mut chars = trimmed.chars();
    let preview: String = chars.by_ref().take(MAX_SEARCH_PREVIEW_CHARS).collect();
    if chars.next().is_some() {
        format!("{preview}…")
    } else {
        preview
    }
}

fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

fn is_whole_word_match(text: &str, start: usize, end: usize) -> bool {
    let before = text[..start].chars().next_back();
    let after = text[end..].chars().next();
    !before.is_some_and(is_word_char) && !after.is_some_and(is_word_char)
}

/// Split user-entered glob lists on commas, semicolons, or newlines while
/// leaving brace alternations such as `*.{ts,tsx}` intact.
fn split_glob_list(raw: &[String]) -> Vec<String> {
    let mut patterns = Vec::new();
    for entry in raw {
        let mut current = String::new();
        let mut depth = 0usize;
        for ch in entry.chars() {
            match ch {
                '{' => {
                    depth += 1;
                    current.push(ch);
                }
                '}' => {
                    depth = depth.saturating_sub(1);
                    current.push(ch);
                }
                ',' | ';' | '\n' | '\r' if depth == 0 => {
                    if !current.trim().is_empty() {
                        patterns.push(current.trim().to_string());
                    }
                    current.clear();
                }
                _ => current.push(ch),
            }
        }
        if !current.trim().is_empty() {
            patterns.push(current.trim().to_string());
        }
    }
    patterns
}

fn glob_to_regex_source(pattern: &str) -> String {
    let chars: Vec<char> = pattern.chars().collect();
    let mut out = String::from("^");
    let mut i = 0usize;
    while i < chars.len() {
        match chars[i] {
            '*' => {
                if i + 1 < chars.len() && chars[i + 1] == '*' {
                    i += 2;
                    if i < chars.len() && chars[i] == '/' {
                        out.push_str("(?:.*/)?");
                        i += 1;
                    } else {
                        out.push_str(".*");
                    }
                    continue;
                }
                out.push_str("[^/]*");
            }
            '?' => out.push_str("[^/]"),
            '{' => {
                if let Some(close) = chars[i + 1..].iter().position(|&c| c == '}') {
                    let close_index = i + 1 + close;
                    let inner: String = chars[i + 1..close_index].iter().collect();
                    out.push_str("(?:");
                    for (index, alternative) in inner.split(',').enumerate() {
                        if index > 0 {
                            out.push('|');
                        }
                        out.push_str(&regex::escape(alternative));
                    }
                    out.push(')');
                    i = close_index;
                } else {
                    out.push_str("\\{");
                }
            }
            other => out.push_str(&regex::escape(&other.to_string())),
        }
        i += 1;
    }
    out.push('$');
    out
}

struct GlobFilter {
    include: Vec<(Regex, bool)>,
    exclude: Vec<(Regex, bool)>,
}

impl GlobFilter {
    fn compile(
        raw_patterns: &[String],
    ) -> Result<Vec<(Regex, bool)>, String> {
        let mut compiled = Vec::new();
        for raw in split_glob_list(raw_patterns) {
            let normalized = raw.replace('\\', "/");
            let normalized = normalized.trim_start_matches('/');
            let normalized = normalized.strip_prefix("./").unwrap_or(normalized);
            if normalized.is_empty() {
                continue;
            }
            let match_basename = !normalized.contains('/');
            let source = glob_to_regex_source(normalized);
            let regex = RegexBuilder::new(&source)
                .case_insensitive(true)
                .build()
                .map_err(|e| format!("Invalid glob pattern `{normalized}`: {e}"))?;
            compiled.push((regex, match_basename));
        }
        Ok(compiled)
    }

    fn new(include: &[String], exclude: &[String]) -> Result<Self, String> {
        Ok(Self {
            include: Self::compile(include)?,
            exclude: Self::compile(exclude)?,
        })
    }

    fn matches(entries: &[(Regex, bool)], rel_path: &str) -> bool {
        let file_name = rel_path.rsplit('/').next().unwrap_or(rel_path);
        entries.iter().any(|(regex, match_basename)| {
            if *match_basename {
                regex.is_match(file_name)
            } else {
                regex.is_match(rel_path)
            }
        })
    }

    fn allows(&self, rel_path: &str) -> bool {
        if !self.include.is_empty() && !Self::matches(&self.include, rel_path) {
            return false;
        }
        !Self::matches(&self.exclude, rel_path)
    }
}

struct SearchMatcher {
    regex: Regex,
    whole_word: bool,
}

impl SearchMatcher {
    fn new(query: &str, options: &SearchOptions) -> Result<Self, String> {
        let source = if options.use_regex {
            query.to_string()
        } else {
            regex::escape(query)
        };
        let regex = RegexBuilder::new(&source)
            .case_insensitive(!options.case_sensitive)
            .build()
            .map_err(|e| format!("Invalid regular expression: {e}"))?;
        Ok(Self {
            regex,
            whole_word: options.whole_word,
        })
    }

    fn first_match<'a>(&self, line: &'a str) -> Option<regex::Match<'a>> {
        for matched in self.regex.find_iter(line) {
            // Zero-length regex matches cannot be revealed in the editor.
            if matched.start() == matched.end() {
                continue;
            }
            if self.whole_word
                && !is_whole_word_match(line, matched.start(), matched.end())
            {
                continue;
            }
            return Some(matched);
        }
        None
    }

    fn replace_all(&self, content: &str, replacement: &str) -> (String, usize) {
        let mut out = String::with_capacity(content.len());
        let mut last = 0usize;
        let mut count = 0usize;
        for captures in self.regex.captures_iter(content) {
            let Some(matched) = captures.get(0) else {
                continue;
            };
            if matched.start() == matched.end() {
                continue;
            }
            if self.whole_word
                && !is_whole_word_match(content, matched.start(), matched.end())
            {
                continue;
            }
            if matched.start() < last {
                continue;
            }
            out.push_str(&content[last..matched.start()]);
            captures.expand(replacement, &mut out);
            last = matched.end();
            count += 1;
        }
        out.push_str(&content[last..]);
        (out, count)
    }
}

fn preview_with_highlight(
    line: &str,
    matched: Option<(usize, usize)>,
) -> (String, Option<usize>, Option<usize>) {
    let preview = preview_line(line);
    let Some((match_start, match_end)) = matched else {
        return (preview, None, None);
    };
    let trimmed = line.trim();
    let trim_offset = line.len() - line.trim_start().len();
    if match_start < trim_offset || match_end > line.len() {
        return (preview, None, None);
    }
    let Some(matched_text) = trimmed.get(match_start - trim_offset..match_end - trim_offset)
    else {
        return (preview, None, None);
    };
    if matched_text.is_empty() {
        return (preview, None, None);
    }
    let Some(found_at) = preview.find(matched_text) else {
        return (preview, None, None);
    };
    let start = preview[..found_at].encode_utf16().count();
    let end = start + matched_text.encode_utf16().count();
    (preview, Some(start), Some(end))
}

/// Collect eligible text-file candidates (filters applied, sorted by path
/// traversal order). No depth cap: search follows the whole workspace.
fn collect_workspace_files(
    root: &Path,
    dir: &Path,
    globs: &GlobFilter,
    out: &mut Vec<(String, PathBuf)>,
) {
    let mut entries: Vec<_> = match fs::read_dir(dir) {
        Ok(rd) => rd.filter_map(|entry| entry.ok()).collect(),
        Err(_) => return,
    };
    entries.sort_by(|a, b| {
        a.file_name()
            .to_string_lossy()
            .to_lowercase()
            .cmp(&b.file_name().to_string_lossy().to_lowercase())
    });

    for entry in entries {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        // Never follow symlinks while searching, matching the Explorer tree.
        if file_type.is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        let path = entry.path();
        if file_type.is_dir() {
            if IGNORED_DIRS.contains(&name.as_str()) || name.starts_with('.') {
                continue;
            }
            collect_workspace_files(root, &path, globs, out);
            continue;
        }
        if !file_type.is_file() {
            continue;
        }
        let Ok(relative) = path.strip_prefix(root) else {
            continue;
        };
        let relative = relative.to_string_lossy().replace('\\', "/");
        if globs.allows(&relative) {
            out.push((relative, path));
        }
    }
}

fn search_workspace_files_impl(
    root: &Path,
    query: &str,
    options: &SearchOptions,
) -> Result<SearchResponse, String> {
    let mut response = SearchResponse::default();
    if query.is_empty() {
        return Ok(response);
    }
    let matcher = SearchMatcher::new(query, options)?;
    let globs = GlobFilter::new(&options.include_globs, &options.exclude_globs)?;
    let mut files = Vec::new();
    collect_workspace_files(root, root, &globs, &mut files);

    let mut total = 0usize;
    for (relative, path) in files {
        let Ok(metadata) = fs::metadata(&path) else {
            continue;
        };
        if metadata.len() > MAX_SEARCH_FILE_BYTES {
            continue;
        }
        let Ok(bytes) = fs::read(&path) else {
            continue;
        };
        // Text search is limited to UTF-8 files (same rule as the editor).
        let Ok(text) = std::str::from_utf8(&bytes) else {
            continue;
        };
        if text.contains('\0') {
            continue;
        }

        let mut matches = Vec::new();
        for (index, line) in text.lines().enumerate() {
            let Some(matched) = matcher.first_match(line) else {
                continue;
            };
            let (preview, highlight_start, highlight_end) =
                preview_with_highlight(line, Some((matched.start(), matched.end())));
            matches.push(SearchMatch {
                line: index + 1,
                column: line[..matched.start()].encode_utf16().count() + 1,
                preview,
                highlight_start,
                highlight_end,
            });
            total += 1;
            if total >= MAX_SEARCH_MATCHES {
                response.truncated = true;
                break;
            }
        }
        if !matches.is_empty() {
            response.results.push(SearchFileResult {
                path: relative,
                matches,
            });
        }
        if response.truncated {
            break;
        }
    }
    Ok(response)
}

fn replace_workspace_files_impl(
    workspace: &WorkspaceRuntime,
    query: &str,
    replacement: &str,
    options: &SearchOptions,
) -> Result<ReplaceResponse, String> {
    let mut response = ReplaceResponse::default();
    if query.is_empty() {
        return Ok(response);
    }
    let matcher = SearchMatcher::new(query, options)?;
    let globs = GlobFilter::new(&options.include_globs, &options.exclude_globs)?;
    let root = &workspace.root;
    let mut files = Vec::new();
    collect_workspace_files(root, root, &globs, &mut files);

    for (relative, path) in files {
        let Ok(metadata) = fs::metadata(&path) else {
            continue;
        };
        if metadata.len() > MAX_SEARCH_FILE_BYTES {
            continue;
        }
        let Ok(bytes) = fs::read(&path) else {
            continue;
        };
        let Ok(text) = std::str::from_utf8(&bytes) else {
            continue;
        };
        if text.contains('\0') {
            continue;
        }

        let (next_content, replacements) = matcher.replace_all(text, replacement);
        if replacements == 0 {
            continue;
        }
        let result = match write_workspace_file_impl(
            workspace,
            &relative,
            &next_content,
            None,
            false,
        ) {
            Ok(verdict) => ReplaceFileResult {
                path: relative,
                replacements,
                allowed: verdict.allowed,
                layer: verdict.layer,
                decision: verdict.decision,
                rule_ids: verdict.rule_ids,
                reason: verdict.reason,
                warning: verdict.warning,
            },
            Err(err) => ReplaceFileResult {
                path: relative,
                replacements,
                allowed: false,
                layer: "io".into(),
                decision: "block".into(),
                rule_ids: Vec::new(),
                reason: Some(err),
                warning: None,
            },
        };
        if result.allowed {
            response.replaced_files += 1;
            response.total_replacements += result.replacements;
        } else {
            response.blocked_files += 1;
        }
        response.files.push(result);
    }
    Ok(response)
}

#[tauri::command]
pub async fn search_workspace_files(
    state: State<'_, AppState>,
    query: String,
    options: Option<SearchOptions>,
) -> Result<SearchResponse, String> {
    // Only snapshot the workspace root; all filesystem IO happens after the
    // short state lock is released.
    let workspace = state.snapshot_workspace()?;
    search_workspace_files_impl(
        &workspace.root,
        &query,
        &options.unwrap_or_default(),
    )
}

#[tauri::command]
pub async fn replace_workspace_files(
    state: State<'_, AppState>,
    query: String,
    replacement: String,
    options: Option<SearchOptions>,
) -> Result<ReplaceResponse, String> {
    let workspace = state.snapshot_workspace()?;
    let response = replace_workspace_files_impl(
        &workspace,
        &query,
        &replacement,
        &options.unwrap_or_default(),
    )?;
    if response
        .files
        .iter()
        .any(|file| file.allowed && is_policy_file_path(&file.path))
    {
        reload_workspace_policy(&state, &workspace.root);
    }
    Ok(response)
}

/* ------------------------------------------------------------------ */
/* Workspace lifecycle: create folder / rename / delete               */
/* ------------------------------------------------------------------ */

fn allowed_verdict(layer: &str) -> WriteVerdict {
    WriteVerdict {
        allowed: true,
        layer: layer.into(),
        decision: "allow".into(),
        rule_ids: Vec::new(),
        reason: None,
        warning: None,
    }
}

fn blocked_verdict(layer: &str, rule_id: &str, reason: String) -> WriteVerdict {
    WriteVerdict {
        allowed: false,
        layer: layer.into(),
        decision: "block".into(),
        rule_ids: vec![rule_id.into()],
        reason: Some(reason),
        warning: None,
    }
}

/// Resolve an existing workspace entry, rejecting symlinks, the workspace
/// root itself, and anything whose canonical path escapes the root.
fn resolve_existing_entry(root: &Path, rel_path: &str) -> Result<(PathBuf, fs::FileType), String> {
    let canonical_root = root
        .canonicalize()
        .map_err(|e| format!("Failed to canonicalize workspace root: {e}"))?;
    let candidate = root.join(rel_path);
    let metadata = fs::symlink_metadata(&candidate)
        .map_err(|_| format!("Path not found: {rel_path}"))?;

    if metadata.file_type().is_symlink() {
        return Err(format!(
            "Symlinks are not managed by Scrinium: {rel_path}"
        ));
    }

    let canonical = candidate
        .canonicalize()
        .map_err(|e| format!("Failed to resolve {rel_path}: {e}"))?;
    if canonical == canonical_root {
        return Err("Refusing to modify the workspace root".into());
    }
    if !canonical.starts_with(&canonical_root) {
        return Err(format!("Path traversal attempt blocked: {rel_path}"));
    }

    Ok((canonical, metadata.file_type()))
}

/// Validate a not-yet-existing target path, ensuring its nearest existing
/// ancestor resolves inside the workspace before creating parent folders.
fn prepare_new_target(root: &Path, rel_path: &str) -> Result<PathBuf, String> {
    let canonical_root = root
        .canonicalize()
        .map_err(|e| format!("Failed to canonicalize workspace root: {e}"))?;
    let target = root.join(rel_path);

    if fs::symlink_metadata(&target).is_ok() {
        return Err(format!("Path already exists: {rel_path}"));
    }

    let parent = target
        .parent()
        .ok_or_else(|| format!("Invalid target path: {rel_path}"))?;

    let mut ancestor = parent;
    while fs::symlink_metadata(ancestor).is_err() {
        ancestor = ancestor
            .parent()
            .ok_or_else(|| format!("Invalid target path: {rel_path}"))?;
    }

    let canonical_ancestor = ancestor
        .canonicalize()
        .map_err(|e| format!("Failed to resolve parent of {rel_path}: {e}"))?;
    if !canonical_ancestor.starts_with(&canonical_root) {
        return Err(format!("Path traversal attempt blocked: {rel_path}"));
    }

    fs::create_dir_all(parent)
        .map_err(|e| format!("Failed to create parent directory for {rel_path}: {e}"))?;
    let canonical_parent = parent
        .canonicalize()
        .map_err(|e| format!("Failed to resolve parent of {rel_path}: {e}"))?;
    if !canonical_parent.starts_with(&canonical_root) {
        return Err(format!("Path traversal attempt blocked: {rel_path}"));
    }

    Ok(target)
}

fn first_protected_in_dir(
    policy: &Policy,
    dir: &Path,
    rel_dir: &str,
) -> Result<Option<String>, String> {
    let entries = fs::read_dir(dir)
        .map_err(|e| format!("Failed to read directory {rel_dir}: {e}"))?;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().to_string();
        let child_rel = format!("{rel_dir}/{name}");
        if policy.is_protected(&child_rel) {
            return Ok(Some(child_rel));
        }
        let file_type = entry.file_type().map_err(|e| e.to_string())?;
        if file_type.is_symlink() {
            continue;
        }
        if file_type.is_dir() {
            if let Some(found) = first_protected_in_dir(policy, &entry.path(), &child_rel)? {
                return Ok(Some(found));
            }
        }
    }
    Ok(None)
}

/// Apply Layer-1 write/delete policy to every file in a directory that is
/// about to be removed. Any protected file or excessive line deletion blocks
/// the whole delete, and this verdict is never overridable.
fn deletion_block_reason(
    policy: &Policy,
    dir: &Path,
    rel_dir: &str,
) -> Result<Option<String>, String> {
    let entries = fs::read_dir(dir)
        .map_err(|e| format!("Failed to read directory {rel_dir}: {e}"))?;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().to_string();
        let child_rel = format!("{rel_dir}/{name}");
        let file_type = entry.file_type().map_err(|e| e.to_string())?;

        if policy.is_protected(&child_rel) {
            return Ok(Some(format!(
                "Layer-1 write guard blocked protected path: {child_rel}"
            )));
        }
        if file_type.is_symlink() {
            continue;
        }
        if file_type.is_dir() {
            if let Some(reason) = deletion_block_reason(policy, &entry.path(), &child_rel)? {
                return Ok(Some(reason));
            }
        } else if file_type.is_file() {
            let bytes = fs::read(entry.path())
                .map_err(|e| format!("Failed to inspect {child_rel}: {e}"))?;
            let existing = std::str::from_utf8(&bytes).ok();
            let verdict = policy
                .allow_write_with_existing(&child_rel, existing, "")
                .map_err(|e| e.to_string())?;
            if !verdict.allowed {
                return Ok(Some(verdict.reason.unwrap_or_else(|| {
                    format!("Layer-1 delete guard blocked {child_rel}")
                })));
            }
        }
    }
    Ok(None)
}

fn create_workspace_folder_impl(
    root: &Path,
    policy: &Policy,
    rel_path: &str,
) -> Result<WriteVerdict, String> {
    if !is_safe_relative_path(rel_path) {
        return Ok(blocked_verdict(
            "layer-1",
            "L1-PATH",
            format!("Layer-1 write guard blocked path outside workspace: {rel_path}"),
        ));
    }

    let allowed = policy
        .allow_write_with_existing(rel_path, None, "")
        .map_err(|e| e.to_string())?;
    if !allowed.allowed {
        return Ok(blocked_verdict(
            "layer-1",
            "L1-POLICY",
            allowed
                .reason
                .unwrap_or_else(|| format!("Layer-1 policy blocked {rel_path}")),
        ));
    }

    let target = prepare_new_target(root, rel_path)?;
    fs::create_dir(&target).map_err(|e| format!("Failed to create folder {rel_path}: {e}"))?;
    Ok(allowed_verdict("layer-1"))
}

fn rename_workspace_entry_impl(
    root: &Path,
    policy: &Policy,
    old_path: &str,
    new_path: &str,
) -> Result<WriteVerdict, String> {
    if !is_safe_relative_path(old_path) || !is_safe_relative_path(new_path) {
        let blocked = if !is_safe_relative_path(old_path) {
            old_path
        } else {
            new_path
        };
        return Ok(blocked_verdict(
            "layer-1",
            "L1-PATH",
            format!("Layer-1 write guard blocked path outside workspace: {blocked}"),
        ));
    }

    if old_path.trim() == new_path.trim() {
        return Err("New path is the same as the current path".into());
    }
    if new_path.starts_with(&format!("{old_path}/")) {
        return Err("Cannot move a folder into itself".into());
    }

    let (source, file_type) = resolve_existing_entry(root, old_path)?;

    if policy.is_protected(old_path) || policy.is_protected(new_path) {
        let blocked = if policy.is_protected(old_path) {
            old_path
        } else {
            new_path
        };
        return Ok(blocked_verdict(
            "layer-1",
            "L1-POLICY",
            format!("Layer-1 write guard blocked protected path: {blocked}"),
        ));
    }

    if file_type.is_dir() {
        if let Some(protected) = first_protected_in_dir(&policy, &source, old_path)? {
            return Ok(blocked_verdict(
                "layer-1",
                "L1-POLICY",
                format!("Layer-1 write guard blocked protected path: {protected}"),
            ));
        }
    }

    let target = prepare_new_target(root, new_path)?;
    fs::rename(&source, &target)
        .map_err(|e| format!("Failed to rename {old_path} to {new_path}: {e}"))?;
    Ok(allowed_verdict("layer-1"))
}

fn delete_workspace_entry_impl(
    root: &Path,
    policy: &Policy,
    rel_path: &str,
) -> Result<WriteVerdict, String> {
    if !is_safe_relative_path(rel_path) {
        return Ok(blocked_verdict(
            "layer-1",
            "L1-PATH",
            format!("Layer-1 write guard blocked path outside workspace: {rel_path}"),
        ));
    }

    let (target, file_type) = resolve_existing_entry(root, rel_path)?;

    if file_type.is_dir() {
        if policy.is_protected(rel_path) {
            return Ok(blocked_verdict(
                "layer-1",
                "L1-POLICY",
                format!("Layer-1 write guard blocked protected path: {rel_path}"),
            ));
        }
        if let Some(reason) = deletion_block_reason(&policy, &target, rel_path)? {
            return Ok(blocked_verdict("layer-1", "L1-POLICY", reason));
        }
        fs::remove_dir_all(&target)
            .map_err(|e| format!("Failed to delete directory {rel_path}: {e}"))?;
    } else if file_type.is_file() {
        let bytes = fs::read(&target).map_err(|e| format!("Failed to inspect {rel_path}: {e}"))?;
        let existing = std::str::from_utf8(&bytes).ok();
        let verdict = policy
            .allow_write_with_existing(rel_path, existing, "")
            .map_err(|e| e.to_string())?;
        if !verdict.allowed {
            return Ok(blocked_verdict(
                "layer-1",
                "L1-POLICY",
                verdict
                    .reason
                    .unwrap_or_else(|| format!("Layer-1 delete guard blocked {rel_path}")),
            ));
        }
        fs::remove_file(&target).map_err(|e| format!("Failed to delete file {rel_path}: {e}"))?;
    } else {
        return Err(format!("Unsupported file type: {rel_path}"));
    }

    Ok(allowed_verdict("layer-1"))
}

#[tauri::command]
pub async fn create_workspace_folder(
    state: State<'_, AppState>,
    rel_path: String,
) -> Result<WriteVerdict, String> {
    let workspace = state.snapshot_workspace()?;
    create_workspace_folder_impl(&workspace.root, &workspace.policy, &rel_path)
}

#[tauri::command]
pub async fn rename_workspace_entry(
    state: State<'_, AppState>,
    old_path: String,
    new_path: String,
) -> Result<WriteVerdict, String> {
    let workspace = state.snapshot_workspace()?;
    rename_workspace_entry_impl(&workspace.root, &workspace.policy, &old_path, &new_path)
}

#[tauri::command]
pub async fn delete_workspace_entry(
    state: State<'_, AppState>,
    rel_path: String,
) -> Result<WriteVerdict, String> {
    let workspace = state.snapshot_workspace()?;
    delete_workspace_entry_impl(&workspace.root, &workspace.policy, &rel_path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relative_path_guard_rejects_escape_attempts() {
        assert!(is_safe_relative_path("src/lib.rs"));
        assert!(is_safe_relative_path("./src/lib.rs"));
        assert!(!is_safe_relative_path(""));
        assert!(!is_safe_relative_path("../outside.txt"));
        assert!(!is_safe_relative_path("..\\outside.txt"));
        assert!(!is_safe_relative_path("src/../../outside.txt"));
        assert!(!is_safe_relative_path("/etc/passwd"));
        assert!(!is_safe_relative_path("\\\\server\\share\\file.txt"));
        assert!(!is_safe_relative_path("C:/Windows/win.ini"));
        assert!(!is_safe_relative_path("C:\\Windows\\win.ini"));
        assert!(!is_safe_relative_path("c:relative.txt"));
    }

    #[test]
    fn sidecar_response_parsing_maps_all_decisions() {
        let allow = r#"{"jsonrpc":"2.0","id":1,"result":{"decision":"allow","ruleIds":[]}}"#;
        assert!(matches!(parse_sidecar_response(allow), SidecarVerdict::Allow));

        let block = r#"{"jsonrpc":"2.0","id":1,"result":{"decision":"block","ruleIds":["AUDIT-001"],"reason":"nope"}}"#;
        assert!(matches!(
            parse_sidecar_response(block),
            SidecarVerdict::Block { rule_ids, .. } if rule_ids == vec!["AUDIT-001".to_string()]
        ));

        let approval = r#"{"jsonrpc":"2.0","id":1,"result":{"decision":"require_approval","ruleIds":["AUDIT-021"]}}"#;
        assert!(matches!(
            parse_sidecar_response(approval),
            SidecarVerdict::RequireApproval { rule_ids, .. } if rule_ids == vec!["AUDIT-021".to_string()]
        ));

        // Errors and unknown decisions surface as Unavailable so fail_policy applies.
        let rpc_error = r#"{"jsonrpc":"2.0","id":1,"error":{"code":-32602,"message":"bad params"}}"#;
        assert!(matches!(parse_sidecar_response(rpc_error), SidecarVerdict::Unavailable(_)));
        let unknown = r#"{"jsonrpc":"2.0","id":1,"result":{"decision":"maybe"}}"#;
        assert!(matches!(parse_sidecar_response(unknown), SidecarVerdict::Unavailable(_)));
        assert!(matches!(parse_sidecar_response(""), SidecarVerdict::Unavailable(_)));
    }

    #[test]
    fn sidecar_roundtrip_resolves_relative_executable_against_root() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("workspace root");
        let rel_exe = "sidecar/anchor-audit/target/release/anchor-audit.exe";
        let rel_exe_unix = rel_exe.strip_suffix(".exe").unwrap_or(rel_exe);
        if !root.join(rel_exe).exists() && !root.join(rel_exe_unix).exists() {
            return; // release sidecar not built in this environment
        }
        let cfg = crate::policy::AuditSidecarConfig {
            executable: rel_exe.into(),
            args: vec!["--config".into(), "anchor.policy.toml".into()],
            timeout_ms: 5000,
            fail_policy: "fail_closed".into(),
            enabled: true,
        };

        let allow =
            call_sidecar_check_write(&cfg, root, None, "src/main.rs", "rust", "", "fn main() {}");
        assert!(matches!(allow, SidecarVerdict::Allow));

        let block = call_sidecar_check_write(
            &cfg,
            root,
            None,
            "src/main.rs",
            "rust",
            "",
            "// ANCHOR_BYPASS",
        );
        assert!(matches!(
            block,
            SidecarVerdict::Block { rule_ids, .. } if rule_ids == vec!["AUDIT-001".to_string()]
        ));

        let approval = call_sidecar_check_write(
            &cfg,
            root,
            None,
            "src/auth/mod.rs",
            "rust",
            "",
            "pub fn login() { todo!() }",
        );
        assert!(matches!(approval, SidecarVerdict::RequireApproval { .. }));

        // Spawn failure must return Unavailable so fail_closed/fail_open applies.
        let mut missing_cfg = cfg.clone();
        missing_cfg.executable = "does/not/exist/anchor-audit.exe".into();
        assert!(matches!(
            call_sidecar_check_write(
                &missing_cfg,
                root,
                None,
                "src/main.rs",
                "rust",
                "",
                "fn main() {}"
            ),
            SidecarVerdict::Unavailable(_)
        ));
    }

    #[test]
    fn sidecar_resolution_prefers_bundled_resource_over_workspace() {
        let ws = TempWorkspace::new("resource-sidecar", ALLOW_DELETE_POLICY);
        let resource_dir = ws.root.join("resources");
        let bundled = resource_dir.join("sidecar").join("anchor-audit.exe");
        let workspace_copy = ws
            .root
            .join("sidecar/anchor-audit/target/release/anchor-audit.exe");
        fs::create_dir_all(bundled.parent().expect("bundled parent")).expect("mkdir bundled");
        fs::create_dir_all(workspace_copy.parent().expect("workspace parent"))
            .expect("mkdir workspace sidecar");
        fs::write(&bundled, b"bundled").expect("write bundled sidecar");
        fs::write(&workspace_copy, b"workspace").expect("write workspace sidecar");

        let cfg = AuditSidecarConfig {
            executable: "sidecar/anchor-audit/target/release/anchor-audit.exe".into(),
            ..AuditSidecarConfig::default()
        };

        assert_eq!(
            resolve_sidecar_executable(&cfg, &ws.root, Some(&resource_dir)),
            bundled
        );

        fs::remove_file(&bundled).expect("remove bundled sidecar");
        assert_eq!(
            resolve_sidecar_executable(&cfg, &ws.root, Some(&resource_dir)),
            workspace_copy
        );

        // A custom absolute path is always respected verbatim.
        let absolute = ws.root.join("custom-sidecar.exe");
        let custom_cfg = AuditSidecarConfig {
            executable: absolute.to_string_lossy().into_owned(),
            ..AuditSidecarConfig::default()
        };
        assert_eq!(
            resolve_sidecar_executable(&custom_cfg, &ws.root, Some(&resource_dir)),
            absolute
        );
    }

    const ALLOW_DELETE_POLICY: &str = r#"
max_delete_ratio = 1.0
locked_patterns = [".env", "*.env", "*.pem"]

[audit]
sidecarEnabled = false
"#;

    const SIDECAR_ENABLED_POLICY: &str = r#"
max_delete_ratio = 1.0
locked_patterns = [".env", "*.env", "*.pem"]

[audit]
sidecarEnabled = true
"#;

    const STRICT_DELETE_POLICY: &str = r#"
max_delete_ratio = 0.5
locked_patterns = [".env", "*.env"]

[audit]
sidecarEnabled = false
"#;

    struct TempWorkspace {
        root: PathBuf,
    }

    impl TempWorkspace {
        fn new(tag: &str, policy: &str) -> Self {
            let unique = format!(
                "scrinium-{tag}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .expect("clock")
                    .as_nanos()
            );
            let root = std::env::temp_dir().join(unique);
            fs::create_dir_all(&root).expect("create temp workspace");
            fs::write(root.join("anchor.policy.toml"), policy).expect("write test policy");
            Self { root }
        }

        fn policy(&self) -> Policy {
            Policy::load_or_default(&self.root.join("anchor.policy.toml"))
        }

        fn runtime(&self) -> WorkspaceRuntime {
            WorkspaceRuntime {
                root: self.root.clone(),
                policy: self.policy(),
                resource_dir: None,
            }
        }
    }

    impl Drop for TempWorkspace {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn workspace_lifecycle_respects_layer1_paths_and_protected_files() {
        let ws = TempWorkspace::new("lifecycle", ALLOW_DELETE_POLICY);
        let policy = ws.policy();

        let created = create_workspace_folder_impl(&ws.root, &policy, "src").expect("create folder");
        assert!(created.allowed);
        assert!(ws.root.join("src").is_dir());

        assert!(create_workspace_folder_impl(&ws.root, &policy, "src").is_err());

        let protected_folder =
            create_workspace_folder_impl(&ws.root, &policy, ".env").expect("policy eval");
        assert!(!protected_folder.allowed);
        assert_eq!(protected_folder.rule_ids, vec!["L1-POLICY".to_string()]);
        assert!(!ws.root.join(".env").exists());

        let escaped = create_workspace_folder_impl(&ws.root, &policy, "../outside")
            .expect("policy eval");
        assert!(!escaped.allowed);
        assert_eq!(escaped.rule_ids, vec!["L1-PATH".to_string()]);

        fs::write(ws.root.join("src/main.rs"), "fn main() {}\n").expect("seed file");
        let renamed = rename_workspace_entry_impl(&ws.root, &policy, "src/main.rs", "src/app.rs")
            .expect("rename");
        assert!(renamed.allowed);
        assert!(!ws.root.join("src/main.rs").exists());
        assert!(ws.root.join("src/app.rs").is_file());

        let traversal = rename_workspace_entry_impl(&ws.root, &policy, "src/app.rs", "../app.rs")
            .expect("policy eval");
        assert!(!traversal.allowed);
        assert_eq!(traversal.rule_ids, vec!["L1-PATH".to_string()]);
        assert!(ws.root.join("src/app.rs").is_file());

        fs::write(ws.root.join(".env"), "SECRET=1\n").expect("seed protected");
        let protected_rename =
            rename_workspace_entry_impl(&ws.root, &policy, ".env", "env.backup")
                .expect("policy eval");
        assert!(!protected_rename.allowed);
        assert_eq!(protected_rename.rule_ids, vec!["L1-POLICY".to_string()]);
        assert!(ws.root.join(".env").is_file());

        let protected_delete = delete_workspace_entry_impl(&ws.root, &policy, ".env")
            .expect("policy eval");
        assert!(!protected_delete.allowed);
        assert_eq!(protected_delete.rule_ids, vec!["L1-POLICY".to_string()]);
        assert!(ws.root.join(".env").is_file());

        // A folder containing a protected file cannot be renamed or deleted.
        fs::write(ws.root.join("src/.env"), "TOKEN=1\n").expect("seed nested protected");
        let folder_rename =
            rename_workspace_entry_impl(&ws.root, &policy, "src", "lib").expect("policy eval");
        assert!(!folder_rename.allowed);
        assert!(ws.root.join("src").is_dir());

        let folder_delete =
            delete_workspace_entry_impl(&ws.root, &policy, "src").expect("policy eval");
        assert!(!folder_delete.allowed);
        assert!(ws.root.join("src").is_dir());

        fs::remove_file(ws.root.join("src/.env")).expect("remove nested protected");
        let folder_deleted = delete_workspace_entry_impl(&ws.root, &policy, "src")
            .expect("delete folder");
        assert!(folder_deleted.allowed);
        assert!(!ws.root.join("src").exists());
    }

    #[test]
    fn delete_respects_max_delete_ratio_and_is_not_overridable() {
        let ws = TempWorkspace::new("ratio", STRICT_DELETE_POLICY);
        let policy = ws.policy();

        fs::write(ws.root.join("notes.txt"), "one\ntwo\nthree\nfour\n").expect("seed notes");
        let blocked = delete_workspace_entry_impl(&ws.root, &policy, "notes.txt")
            .expect("policy eval");
        assert!(!blocked.allowed);
        assert_eq!(blocked.rule_ids, vec!["L1-POLICY".to_string()]);
        assert!(blocked.reason.unwrap_or_default().contains("delete ratio"));
        assert!(ws.root.join("notes.txt").is_file());

        fs::write(ws.root.join("empty.txt"), "").expect("seed empty");
        let removed = delete_workspace_entry_impl(&ws.root, &policy, "empty.txt")
            .expect("delete empty");
        assert!(removed.allowed);
        assert!(!ws.root.join("empty.txt").exists());
    }

    #[test]
    fn create_only_write_never_overwrites_existing_files() {
        let ws = TempWorkspace::new("create-only", ALLOW_DELETE_POLICY);
        let workspace = ws.runtime();

        let first = write_workspace_file_impl(&workspace, "new.txt", "hello", None, true)
            .expect("create new file");
        assert!(first.allowed);

        let second = write_workspace_file_impl(&workspace, "new.txt", "overwrite", None, true);
        assert!(second.is_err());
        assert_eq!(
            fs::read_to_string(ws.root.join("new.txt")).expect("read created file"),
            "hello"
        );

        let protected = write_workspace_file_impl(&workspace, ".env", "SECRET=1", None, true)
            .expect("policy eval");
        assert!(!protected.allowed);
        assert_eq!(protected.rule_ids, vec!["L1-POLICY".to_string()]);
        assert!(!ws.root.join(".env").exists());
    }

    #[test]
    fn search_workspace_files_matches_text_and_skips_ignored_or_binary_files() {
        let ws = TempWorkspace::new("search", ALLOW_DELETE_POLICY);
        fs::create_dir_all(ws.root.join("src/nested")).expect("create src tree");
        fs::write(
            ws.root.join("src/main.rs"),
            "fn main() {\n    let Needle = 1;\n    println!(\"needle\");\n}\n",
        )
        .expect("write main.rs");
        fs::write(
            ws.root.join("src/nested/notes.md"),
            "nothing here\nsecond Needle line\n",
        )
        .expect("write notes.md");

        // Ignored directories, hidden directories, binary data, NUL-bearing
        // text, and oversized files must never appear in search results.
        fs::create_dir_all(ws.root.join("node_modules/pkg")).expect("create node_modules");
        fs::write(ws.root.join("node_modules/pkg/index.js"), "needle\n").expect("write ignored");
        fs::create_dir_all(ws.root.join(".hidden")).expect("create hidden dir");
        fs::write(ws.root.join(".hidden/secret.txt"), "needle\n").expect("write hidden");
        fs::write(ws.root.join("binary.dat"), [0xff, 0xfe, b'n', b'e', b'e', b'd', b'l', b'e'])
            .expect("write binary");
        fs::write(ws.root.join("blob.txt"), b"needle\0hidden").expect("write nul text");
        fs::write(
            ws.root.join("big.txt"),
            "needle\n".repeat((MAX_SEARCH_FILE_BYTES as usize / 7) + 2),
        )
        .expect("write oversized file");

        assert!(search_workspace_files_impl(&ws.root, "", &SearchOptions::default())
            .expect("empty search")
            .results
            .is_empty());

        let insensitive = search_workspace_files_impl(&ws.root, "needle", &SearchOptions::default())
            .expect("search");
        assert!(!insensitive.truncated);
        assert_eq!(
            insensitive
                .results
                .iter()
                .map(|r| r.path.as_str())
                .collect::<Vec<_>>(),
            vec!["src/main.rs", "src/nested/notes.md"]
        );
        let main_matches = &insensitive.results[0].matches;
        assert_eq!(main_matches.len(), 2);
        assert_eq!(
            (main_matches[0].line, main_matches[0].column, main_matches[0].preview.as_str()),
            (2, 9, "let Needle = 1;")
        );
        assert_eq!(
            (main_matches[1].line, main_matches[1].column, main_matches[1].preview.as_str()),
            (3, 15, "println!(\"needle\");")
        );
        let note_matches = &insensitive.results[1].matches;
        assert_eq!(note_matches.len(), 1);
        assert_eq!(
            (note_matches[0].line, note_matches[0].column, note_matches[0].preview.as_str()),
            (2, 8, "second Needle line")
        );

        let sensitive = search_workspace_files_impl(
            &ws.root,
            "Needle",
            &SearchOptions {
                case_sensitive: true,
                ..Default::default()
            },
        )
        .expect("search");
        assert_eq!(sensitive.results.len(), 2);
        assert_eq!(sensitive.results[0].matches.len(), 1);
        assert_eq!(sensitive.results[0].matches[0].line, 2);
        assert_eq!(sensitive.results[1].matches.len(), 1);
        assert_eq!(sensitive.results[1].matches[0].line, 2);

        let case_sensitive = SearchOptions {
            case_sensitive: true,
            ..Default::default()
        };
        assert!(search_workspace_files_impl(&ws.root, "NEEDLE", &case_sensitive)
            .expect("search")
            .results
            .is_empty());
    }

    #[test]
    fn search_columns_use_utf16_code_units_for_monaco_positions() {
        let ws = TempWorkspace::new("search-utf16", ALLOW_DELETE_POLICY);
        fs::write(ws.root.join("emoji.txt"), "😀 Needle\né Needle\n")
            .expect("write emoji file");

        let response = search_workspace_files_impl(
            &ws.root,
            "Needle",
            &SearchOptions {
                case_sensitive: true,
                ..Default::default()
            },
        )
        .expect("search");
        assert_eq!(response.results.len(), 1);
        let matches = &response.results[0].matches;
        assert_eq!(matches.len(), 2);
        // "😀" is two UTF-16 code units plus a space, "é" is one plus a space.
        assert_eq!(matches[0].column, 4);
        assert_eq!(matches[0].highlight_start, Some(3));
        assert_eq!(matches[0].highlight_end, Some(9));
        assert_eq!(matches[1].column, 3);
    }

    #[test]
    fn search_workspace_files_caps_results_and_marks_truncated() {
        let ws = TempWorkspace::new("search-cap", ALLOW_DELETE_POLICY);
        let content = "needle\n".repeat(MAX_SEARCH_MATCHES + 25);
        fs::write(ws.root.join("many.txt"), content).expect("write many matches");

        let response = search_workspace_files_impl(&ws.root, "needle", &SearchOptions::default())
            .expect("search");
        assert!(response.truncated);
        assert_eq!(response.results.len(), 1);
        assert_eq!(response.results[0].matches.len(), MAX_SEARCH_MATCHES);
        assert_eq!(response.results[0].matches[0].line, 1);
        assert_eq!(
            response.results[0].matches[MAX_SEARCH_MATCHES - 1].line,
            MAX_SEARCH_MATCHES
        );
    }

    #[test]
    fn search_supports_whole_word_regex_and_include_exclude_globs() {
        let ws = TempWorkspace::new("search-options", ALLOW_DELETE_POLICY);
        fs::create_dir_all(ws.root.join("src/lib")).expect("create src tree");
        fs::create_dir_all(ws.root.join("tests")).expect("create tests");
        fs::write(
            ws.root.join("src/main.rs"),
            "let cats = 1;\nlet cat = 2;\nconcatenate\n",
        )
        .expect("write main.rs");
        fs::write(ws.root.join("src/lib/util.ts"), "const cat = 3;\n").expect("write util.ts");
        fs::write(ws.root.join("tests/cat_test.rs"), "assert_eq!(cat, 2);\n").expect("write test");
        fs::write(ws.root.join("README.md"), "cat documentation\n").expect("write readme");

        // Whole-word skips `cats` and `concatenate`, keeps standalone `cat`.
        let whole = SearchOptions {
            whole_word: true,
            ..Default::default()
        };
        let response = search_workspace_files_impl(&ws.root, "cat", &whole).expect("search");
        assert_eq!(
            response
                .results
                .iter()
                .map(|r| r.path.as_str())
                .collect::<Vec<_>>(),
            vec!["README.md", "src/lib/util.ts", "src/main.rs", "tests/cat_test.rs"]
        );
        assert_eq!(response.results[2].matches.len(), 1);
        assert_eq!(response.results[2].matches[0].line, 2);
        assert_eq!(response.results[2].matches[0].preview, "let cat = 2;");
        assert_eq!(response.results[2].matches[0].highlight_start, Some(4));
        assert_eq!(response.results[2].matches[0].highlight_end, Some(7));

        // Regex mode: `cat\d` matching digits.
        fs::write(ws.root.join("src/numbers.txt"), "cat1 cat22 dog3\n").expect("write numbers");
        let regex_opts = SearchOptions {
            use_regex: true,
            ..Default::default()
        };
        let regex = search_workspace_files_impl(&ws.root, r"cat\d+", &regex_opts).expect("regex");
        assert_eq!(regex.results.len(), 1);
        assert_eq!(regex.results[0].path, "src/numbers.txt");
        assert_eq!(regex.results[0].matches[0].column, 1);
        assert_eq!(regex.results[0].matches[0].preview, "cat1 cat22 dog3");
        assert_eq!(regex.results[0].matches[0].highlight_end, Some(4));

        let invalid = search_workspace_files_impl(&ws.root, "(", &regex_opts);
        assert!(invalid.is_err());

        // Include globs (brace alternation) and exclude globs.
        let filtered = SearchOptions {
            include_globs: vec!["src/**/*.{rs,ts}".into()],
            exclude_globs: vec!["tests/**, *.md".into()],
            ..Default::default()
        };
        let response = search_workspace_files_impl(&ws.root, "cat", &filtered).expect("filtered");
        assert_eq!(
            response
                .results
                .iter()
                .map(|r| r.path.as_str())
                .collect::<Vec<_>>(),
            vec!["src/lib/util.ts", "src/main.rs"]
        );

        let basename_include = SearchOptions {
            include_globs: vec!["*.md, *.ts".into()],
            ..Default::default()
        };
        let response =
            search_workspace_files_impl(&ws.root, "cat", &basename_include).expect("basename");
        assert_eq!(
            response
                .results
                .iter()
                .map(|r| r.path.as_str())
                .collect::<Vec<_>>(),
            vec!["README.md", "src/lib/util.ts"]
        );

        let only_exclude = SearchOptions {
            exclude_globs: vec!["tests/**".into()],
            ..Default::default()
        };
        let response = search_workspace_files_impl(&ws.root, "cat", &only_exclude).expect("exclude");
        assert!(!response.results.iter().any(|r| r.path.starts_with("tests/")));
    }

    #[test]
    fn search_and_folder_listing_follow_deep_trees_beyond_depth_six() {
        let ws = TempWorkspace::new("deep-tree", ALLOW_DELETE_POLICY);
        let mut deep = ws.root.clone();
        for level in 0..9 {
            deep = deep.join(format!("level{level}"));
        }
        fs::create_dir_all(&deep).expect("create deep tree");
        fs::write(deep.join("needle.txt"), "needle at the bottom\n").expect("write deep file");

        // Initial tree stops at the depth cap and marks the boundary folder
        // as unloaded (`children: None`) instead of an empty array.
        let tree = build_workspace_tree(&ws.root, &ws.root, 0);
        let mut node = &tree[0];
        let mut lazy_paths = Vec::new();
        for _ in 0..MAX_TREE_DEPTH {
            match &node.children {
                Some(children) => node = &children[0],
                None => unreachable!("depth below cap should be loaded"),
            }
        }
        assert!(node.children.is_none(), "boundary folder should be lazy");
        assert_eq!(node.path, (0..MAX_TREE_DEPTH + 1).map(|l| format!("level{l}")).collect::<Vec<_>>().join("/"));
        lazy_paths.push(node.path.clone());

        // Expanding lazily lists direct children; nested folders stay unloaded.
        let children = list_workspace_folder_impl(&ws.root, &lazy_paths[0]).expect("lazy folder");
        assert_eq!(children.len(), 1);
        assert_eq!(children[0].name, format!("level{}", MAX_TREE_DEPTH + 1));
        assert!(children[0].children.is_none());

        // Traversal and non-folder paths are rejected.
        assert!(list_workspace_folder_impl(&ws.root, "../outside").is_err());
        assert!(list_workspace_folder_impl(&ws.root, "level0/../../outside").is_err());

        // Search is not depth-capped and finds the file at level 8.
        let response = search_workspace_files_impl(
            &ws.root,
            "needle",
            &SearchOptions::default(),
        )
        .expect("deep search");
        assert_eq!(response.results.len(), 1);
        assert!(response.results[0].path.ends_with("level8/needle.txt"));
    }

    #[test]
    fn replace_workspace_files_runs_governance_and_leaves_blocked_files_untouched() {
        let ws = TempWorkspace::new("replace", ALLOW_DELETE_POLICY);
        let workspace = ws.runtime();
        fs::create_dir_all(ws.root.join("src")).expect("create src");
        fs::write(
            ws.root.join("src/app.ts"),
            "const cat = 1;\nconst cat = 2;\nconst cats = 3;\n",
        )
        .expect("write app.ts");

        // Whole-word replace skips `cats` inside app.ts and honors include globs.
        let options = SearchOptions {
            whole_word: true,
            include_globs: vec!["src/**".into()],
            ..Default::default()
        };
        let response = replace_workspace_files_impl(&workspace, "cat", "fox", &options)
            .expect("replace");
        assert_eq!(response.files.len(), 1);
        assert_eq!(response.replaced_files, 1);
        assert_eq!(response.total_replacements, 2);
        assert_eq!(response.blocked_files, 0);
        assert_eq!(
            fs::read_to_string(ws.root.join("src/app.ts")).expect("read app"),
            "const fox = 1;\nconst fox = 2;\nconst cats = 3;\n"
        );

        // Layer-2 hard block: a replacement that inserts ANCHOR_BYPASS must not
        // be written, and is reported with its verdict. The sidecar is built
        // separately, so only assert when the release binary is present.
        let sidecar_root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("workspace root")
            .join("sidecar/anchor-audit/target/release");
        let sidecar_exists = ["anchor-audit.exe", "anchor-audit"]
            .iter()
            .any(|name| sidecar_root.join(name).is_file());
        if sidecar_exists {
            let ws2 = TempWorkspace::new("replace-sidecar", SIDECAR_ENABLED_POLICY);
            let workspace2 = ws2.runtime();
            fs::write(ws2.root.join("bypass.rs"), "fn cat_main() {}\n").expect("seed bypass");
            let blocked = replace_workspace_files_impl(
                &workspace2,
                "cat",
                "ANCHOR_BYPASS",
                &SearchOptions::default(),
            )
            .expect("replace blocked");
            assert_eq!(blocked.files.len(), 1);
            assert_eq!(blocked.blocked_files, 1);
            assert_eq!(blocked.replaced_files, 0);
            let bypass_result = &blocked.files[0];
            assert_eq!(bypass_result.path, "bypass.rs");
            assert!(!bypass_result.allowed);
            assert_eq!(bypass_result.decision, "block");
            assert_eq!(bypass_result.layer, "layer-2");
            assert!(bypass_result.rule_ids.iter().any(|r| r == "AUDIT-001"));
            assert_eq!(
                fs::read_to_string(ws2.root.join("bypass.rs")).expect("read bypass"),
                "fn cat_main() {}\n"
            );
        }

        // Layer-1 protected path (.env) is never rewritten by replace-in-files.
        fs::write(ws.root.join("src/.env"), "cat=1\n").expect("seed env");
        let env_only = SearchOptions {
            include_globs: vec![".env".into()],
            ..Default::default()
        };
        let protected =
            replace_workspace_files_impl(&workspace, "cat", "fox", &env_only).expect("replace protected");
        assert_eq!(protected.files.len(), 1);
        let env_result = &protected.files[0];
        assert_eq!(env_result.path, "src/.env");
        assert!(!env_result.allowed);
        assert_eq!(env_result.layer, "layer-1");
        assert_eq!(env_result.rule_ids, vec!["L1-POLICY".to_string()]);
        assert_eq!(
            fs::read_to_string(ws.root.join("src/.env")).expect("read env"),
            "cat=1\n"
        );

        // Regex captures work in replacement text.
        fs::write(ws.root.join("src/numbers.txt"), "cat1 cat22\n").expect("write numbers");
        let regex_options = SearchOptions {
            use_regex: true,
            include_globs: vec!["src/numbers.txt".into()],
            ..Default::default()
        };
        let capture = replace_workspace_files_impl(
            &workspace,
            r"cat(\d+)",
            "fox$1",
            &regex_options,
        )
        .expect("regex replace");
        assert_eq!(capture.files.len(), 1);
        let numbers = &capture.files[0];
        assert!(numbers.allowed);
        assert_eq!(numbers.replacements, 2);
        assert_eq!(
            fs::read_to_string(ws.root.join("src/numbers.txt")).expect("read numbers"),
            "fox1 fox22\n"
        );
    }
}

/// Resolve an existing file inside the workspace. Rejects traversal, symlink
/// escapes, directories, and missing entries before any file bytes are read.
fn resolve_workspace_file(root: &Path, rel_path: &str) -> Result<PathBuf, String> {
    if !is_safe_relative_path(rel_path) {
        return Err("Path traversal attempt blocked".to_string());
    }
    let full_path = root.join(rel_path);
    let canonical_root = root
        .canonicalize()
        .map_err(|e| format!("Failed to canonicalize root: {e}"))?;
    let canonical_path = full_path
        .canonicalize()
        .map_err(|e| format!("File not found: {rel_path} ({e})"))?;

    if !canonical_path.starts_with(&canonical_root) {
        return Err("Path traversal attempt blocked".to_string());
    }
    if !canonical_path.is_file() {
        return Err(format!("Not a file: {rel_path}"));
    }
    Ok(canonical_path)
}

#[tauri::command]
pub async fn read_workspace_file(
    rel_path: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let workspace = state.snapshot_workspace()?;
    let canonical_path = resolve_workspace_file(&workspace.root, &rel_path)?;
    let bytes = fs::read(&canonical_path).map_err(|e| format!("Failed to read file: {e}"))?;
    if bytes.len() as u64 > MAX_PREVIEW_BYTES {
        return Err(format!(
            "File is too large to open in the editor (limit {} MB): {rel_path}",
            MAX_PREVIEW_BYTES / (1024 * 1024)
        ));
    }
    String::from_utf8(bytes).map_err(|_| format!("File is not UTF-8 text: {rel_path}"))
}

/// Raw bytes for media/binary previews (images, audio, video, PDF, etc.).
#[tauri::command]
pub async fn read_workspace_file_bytes(
    rel_path: String,
    state: State<'_, AppState>,
) -> Result<tauri::ipc::Response, String> {
    let workspace = state.snapshot_workspace()?;
    let canonical_path = resolve_workspace_file(&workspace.root, &rel_path)?;
    let metadata = fs::metadata(&canonical_path)
        .map_err(|e| format!("Failed to inspect file: {e}"))?;
    if metadata.len() > MAX_PREVIEW_BYTES {
        return Err(format!(
            "File is too large to preview (limit {} MB): {rel_path}",
            MAX_PREVIEW_BYTES / (1024 * 1024)
        ));
    }
    let bytes = fs::read(&canonical_path).map_err(|e| format!("Failed to read file: {e}"))?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn list_terminal_shells() -> Vec<crate::pty::TerminalShell> {
    crate::pty::available_shells()
}

#[tauri::command]
pub async fn pty_spawn(
    session_id: String,
    program: String,
    cols: u16,
    rows: u16,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let cwd = state.snapshot_workspace()?.root;
    let pty = state.pty.lock().map_err(|e| format!("PTY lock error: {}", e))?;
    pty.spawn(session_id, program, cols, rows, Some(cwd))
        .map_err(|e| format!("Failed to spawn PTY: {}", e))
}

#[tauri::command]
pub async fn pty_write(
    session_id: String,
    data: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let pty = state.pty.lock().map_err(|e| format!("PTY lock error: {}", e))?;
    pty.write(&session_id, data)
        .map_err(|e| format!("Failed to write to PTY: {}", e))
}

#[tauri::command]
pub async fn pty_resize(
    session_id: String,
    cols: u16,
    rows: u16,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let pty = state.pty.lock().map_err(|e| format!("PTY lock error: {}", e))?;
    pty.resize(&session_id, cols, rows)
        .map_err(|e| format!("Failed to resize PTY: {}", e))
}

#[tauri::command]
pub async fn pty_kill(
    session_id: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let pty = state.pty.lock().map_err(|e| format!("PTY lock error: {}", e))?;
    pty.kill(&session_id)
        .map_err(|e| format!("Failed to kill PTY: {}", e))
}