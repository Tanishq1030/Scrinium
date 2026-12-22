use crate::AppState;
use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use std::fs;
use std::io::{BufRead, Write};
use std::path::{Component, Path};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;
use tauri::State;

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
fn is_safe_relative_path(rel_path: &str) -> bool {
    let trimmed = rel_path.trim();
    if trimmed.is_empty() {
        return false;
    }
    let path = Path::new(trimmed);
    if path.is_absolute() {
        return false;
    }
    path.components()
        .all(|c| matches!(c, Component::Normal(_) | Component::CurDir))
}

/// Orchestrated write: Layer-1 policy → Layer-2 audit sidecar → disk write.
///
/// The policy lock is only held for the in-memory Layer-1 evaluation; file IO
/// and the sidecar IPC happen outside the lock.
#[tauri::command]
pub async fn write_workspace_file(
    state: State<'_, AppState>,
    rel_path: String,
    content: String,
    approval: Option<WriteApproval>,
) -> Result<WriteVerdict, String> {
    let root = state.root.clone();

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

    // Read existing content BEFORE acquiring the policy lock (no IO under the lock).
    let target = root.join(&rel_path);
    let before_bytes = fs::read(&target).unwrap_or_default();
    let existing_content = std::str::from_utf8(&before_bytes).ok();

    // --- Layer-1: protected paths + delete ratio ---
    // Check protected paths and delete ratio, then snapshot the sidecar config.
    // The guard is dropped at the end of this block.
    let (layer1_allowed, audit_cfg) = {
        let policy = state.policy.lock().map_err(|e| e.to_string())?;
        let verdict = policy
            .allow_write_with_existing(&rel_path, existing_content, &content)
            .map_err(|e| e.to_string())?;
        (verdict, policy.audit_config())
    };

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

fn call_sidecar_check_write(
    cfg: &crate::policy::AuditSidecarConfig,
    root: &Path,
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

    // Relative executables are resolved against the workspace root, not the
    // process cwd (which differs under `tauri dev`).
    let executable = {
        let p = Path::new(&cfg.executable);
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            root.join(p)
        }
    };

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
            let children = if depth >= MAX_TREE_DEPTH {
                Vec::new()
            } else {
                build_workspace_tree(root, &full_path, depth + 1)
            };
            nodes.push(FileNode {
                name,
                path: rel_path,
                node_type: "folder".into(),
                children: Some(children),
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
    let root = state.root.clone();
    Ok(build_workspace_tree(&root, &root, 0))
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
        assert!(!is_safe_relative_path("src/../../outside.txt"));
        assert!(!is_safe_relative_path("/etc/passwd"));
        assert!(!is_safe_relative_path("C:/Windows/win.ini"));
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
        if !root.join(rel_exe).exists() {
            return; // release sidecar not built in this environment
        }
        let cfg = crate::policy::AuditSidecarConfig {
            executable: rel_exe.into(),
            args: vec!["--config".into(), "anchor.policy.toml".into()],
            timeout_ms: 5000,
            fail_policy: "fail_closed".into(),
            enabled: true,
        };

        let allow = call_sidecar_check_write(&cfg, root, "src/main.rs", "rust", "", "fn main() {}");
        assert!(matches!(allow, SidecarVerdict::Allow));

        let block = call_sidecar_check_write(&cfg, root, "src/main.rs", "rust", "", "// ANCHOR_BYPASS");
        assert!(matches!(
            block,
            SidecarVerdict::Block { rule_ids, .. } if rule_ids == vec!["AUDIT-001".to_string()]
        ));

        let approval = call_sidecar_check_write(
            &cfg,
            root,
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
            call_sidecar_check_write(&missing_cfg, root, "src/main.rs", "rust", "", "fn main() {}"),
            SidecarVerdict::Unavailable(_)
        ));
    }
}

#[tauri::command]
pub async fn read_workspace_file(
    rel_path: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let root = &state.root;
    let full_path = root.join(&rel_path);

    // Security: ensure the resolved path is within the workspace root
    let canonical_root = root.canonicalize()
        .map_err(|e| format!("Failed to canonicalize root: {}", e))?;
    let canonical_path = full_path.canonicalize()
        .map_err(|e| format!("Failed to canonicalize path: {}", e))?;

    if !canonical_path.starts_with(&canonical_root) {
        return Err("Path traversal attempt blocked".to_string());
    }

    if !canonical_path.exists() {
        return Err(format!("File not found: {}", rel_path));
    }

    if !canonical_path.is_file() {
        return Err(format!("Not a file: {}", rel_path));
    }

    std::fs::read_to_string(&canonical_path)
        .map_err(|e| format!("Failed to read file: {}", e))
}

#[tauri::command]
pub async fn pty_spawn(
    session_id: String,
    program: String,
    cols: u16,
    rows: u16,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let pty = state.pty.lock().map_err(|e| format!("PTY lock error: {}", e))?;
    pty.spawn(session_id, program, cols, rows)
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