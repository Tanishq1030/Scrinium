use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::{BufRead, Write};
use std::process::{Child, Stdio};
use std::sync::mpsc::{channel, TryRecvError};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

/// JSON-RPC 2.0 request sent to the sidecar process.
///
/// The parent serializes this to a single line of JSON and writes it to the
/// child's stdin.  The child replies with a single-line JSON-RPC 2.0 response
/// on its stdout.
#[derive(Debug, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct JsonRpcRequest {
    pub jsonrpc: String,
    pub id: u64,
    pub method: String,
    pub params: Value,
}

/// JSON-RPC 2.0 response received from the sidecar process.
#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum JsonRpcResponse {
    /// Successful response with a result field.
    Success(JsonRpcSuccess),
    /// Error response (JSON-RPC error object).
    Error(JsonRpcError),
    /// Notification (one-way, no id field).
    #[allow(unused)]
    Notification(JsonRpcNotification),
}

/// Successful JSON-RPC 2.0 response.
#[derive(Debug, Deserialize)]
pub struct JsonRpcSuccess {
    pub result: Value,
}

/// JSON-RPC 2.0 error object.
#[derive(Debug, Deserialize)]
pub struct JsonRpcError {
    pub code: i32,
    pub message: String,
    #[serde(default, rename = "data")]
    pub data: Option<Value>,
}

/// JSON-RPC 2.0 notification (one-way, no id).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct JsonRpcNotification {
    pub jsonrpc: String,
    pub method: String,
    #[serde(default, rename = "params")]
    pub params: Option<Value>,
}

/// Configuration for the audit sidecar executable.
#[derive(Debug, Clone)]
pub struct AuditSidecarConfig {
    /// Path to the sidecar executable/script.
    pub executable: String,
    /// Optional command-line arguments.
    pub args: Vec<String>,
    /// Per-call timeout in milliseconds (default: 1500).
    pub timeout_ms: u64,
    /// Failure policy: "fail_closed" or "fail_open".
    pub fail_policy: String,
    /// Whether to enable the sidecar by default (true) or disable it (false).
    pub enabled: bool,
}

impl Default for AuditSidecarConfig {
    fn default() -> Self {
        Self {
            executable: "sidecar/anchor-audit/target/release/anchor-audit.exe".into(),
            args: Vec::new(),
            timeout_ms: 1500,
            fail_policy: "fail_closed".into(),
            enabled: true,
        }
    }
}

/// Outcome of a `audit.check_write` RPC call.
#[derive(Debug, Clone)]
pub enum CheckWriteOutcome {
    /// The sidecar returned a verdict.
    Verdict {
        /// The parsed JSON‑RPC result object.
        result: Value,
    },
    /// The sidecar is unavailable and `fail_closed` is set.
    Unavailable(String),
}

/// Decision values from a Layer‑2 check.
#[derive(Debug, Clone, PartialEq)]
pub enum AuditDecision {
    Allow,
    Block,
    RequireApproval,
}

/// Spawn the audit sidecar process and initialise I/O channels.
///
/// The sidecar is expected to implement JSON‑RPC 2.0 over stdio:
/// * Parent writes one JSON line (a `JsonRpcRequest`) to the child's stdin.
/// * Child replies with one JSON line (a `JsonRpcResponse`) on its stdout.
/// * Empty / non‑JSON lines are ignored (they can be debug output on stderr).
pub fn new(config: AuditSidecarConfig) -> Result<Self> {
    let (outgoing_tx, outgoing_rx) = std::sync::mpsc::channel::<JsonRpcRequest>(32);
    let (incoming_tx, incoming_rx) = std::sync::mpsc::channel::<JsonRpcResponse>(32);

    let running = Arc::new(Mutex::new(false));
    let restarts = Arc::new(Mutex::new(0));

    let config_clone = config.clone();
    let running_clone = running.clone();
    let restarts_clone = restarts.clone();

    thread::spawn(move || {
        let _ = Self::run_sidecar_process(&config_clone, outgoing_tx, incoming_tx, running_clone, restarts_clone);
    });

    Ok(AuditSidecar {
        child: None, // set inside run_sidecar_process
        running,
        outgoing: outgoing_tx,
        incoming: Arc::new(Mutex::new(incoming_rx)),
        config,
        restarts,
    })
}

/// Send an RPC request and wait for a response within the configured timeout.
pub fn check_write(
    sidecar: &AuditSidecar,
    rel_path: &str,
    language: &str,
    before_sha256: &str,
    after_content: &str,
    policy_ref: &str,
) -> Result<CheckWriteOutcome> {
    let params = serde_json::json!({
        "relPath": rel_path,
        "language": language,
        "beforeSha256": before_sha256,
        "afterContent": after_content,
        "policyRef": policy_ref,
    });

    let req = JsonRpcRequest {
        jsonrpc: "2.0".to_string(),
        id: 1,
        method: "audit.check_write".to_string(),
        params,
    };

    // Send the request
    sidecar
        .outgoing
        .send(req)
        .context("Failed to send RPC request")?;

    // Wait for a response with timeout
    let deadline = Instant::now() + Duration::from_millis(sidecar.config.timeout_ms);
    let response = loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.as_millis() == 0 {
            anyhow::bail!("RPC timeout for method: audit.check_write");
        }

        // Try to receive a response
        let resp = sidecar
            .incoming
            .lock()
            .unwrap()
            .try_recv();

        match resp {
            Ok(JsonRpcResponse::Success(success)) => {
                // Return the raw result Value so the caller can inspect decision, ruleIds, etc.
                break Ok(CheckWriteOutcome::Verdict(success.result));
            }
            Ok(JsonRpcResponse::Error(err)) => {
                anyhow::bail!(
                    "RPC error for audit.check_write: code {} - {}",
                    err.code,
                    err.message
                );
            }
            Ok(JsonRpcResponse::Notification(_)) => {
                // Notifications have no id – keep waiting
                if Instant::now() >= deadline {
                    anyhow::bail!("RPC timeout for audit.check_write – got notification only");
                }
                thread::sleep(Duration::from_millis(10));
            }
            Err(TryRecvError::Empty) => {
                if Instant::now() >= deadline {
                    anyhow::bail!("RPC timeout for audit.check_write");
                }
                thread::sleep(Duration::from_millis(10));
            }
            Err(TryRecvError::Disconnected) => {
                anyhow::bail!(
                    "RPC channel disconnected for audit.check_write"
                );
            }
        }
    };

    Ok(response)
}

/// Convenience: invoke audit.ping
pub fn ping(sidecar: &AuditSidecar) -> Result<Value> {
    let params = serde_json::json!({ "protocolVersion": "1.0" });
    // Use the same `check_write` path but with method "audit.ping"
    // For simplicity, directly invoke via the channel
    let params_notif = serde_json::json!({ "protocolVersion": "1.0" });
    let req = JsonRpcRequest {
        jsonrpc: "2.0".to_string(),
        id: 1,
        method: "audit.ping".to_string(),
        params: params_notif,
    };
    sidecar
        .outgoing
        .send(req)
        .context("Failed to send RPC ping request")?;

    let deadline = Instant::now() + Duration::from_millis(sidecar.config.timeout_ms);
    let response = loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.as_millis() == 0 {
            anyhow::bail!("RPC timeout for method: audit.ping");
        }
        let resp = sidecar.incoming.lock().unwrap().try_recv();
        match resp {
            Ok(JsonRpcResponse::Success(success)) => break Ok(success.result),
            Ok(JsonRpcResponse::Error(err)) => {
                anyhow::bail!("RPC error for audit.ping: code {} - {}", err.code, err.message);
            }
            Ok(JsonRpcResponse::Notification(_)) => {
                if Instant::now() >= deadline {
                    anyhow::bail!("RPC timeout for audit.ping – got notification only");
                }
                thread::sleep(Duration::from_millis(10));
            }
            Err(TryRecvError::Empty) => {
                if Instant::now() >= deadline {
                    anyhow::bail!("RPC timeout for audit.ping");
                }
                thread::sleep(Duration::from_millis(10));
            }
            Err(TryRecvError::Disconnected) => {
                anyhow::bail!("RPC channel disconnected for audit.ping");
            }
        }
    };

    Ok(response)
}

/// Run the sidecar event loop: read JSON‑RPC requests from stdin,
/// dispatch to the appropriate handler, and write JSON‑RPC responses to stdout.
pub fn run_sidecar_loop() -> Result<()> {
    use std::io::BufRead;

    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    let mut out = std::io::BufWriter::new(stdout.lock());

    for line_res in stdin.lock().lines() {
        let line = line_res.context("Failed to read line from stdin")?;

        if line.trim().is_empty() {
            continue;
        }

        // Parse as JSON‑RPC 2.0 request
        let request: JsonRpcRequest = match serde_json::from_str(&line) {
            Ok(r) => r,
            Err(err) => {
                // Send a parse error response
                let error_resp = serde_json::json!({
                    "jsonrpc": "2.0",
                    "error": {
                        "code": -32700,
                        "message": format!("Parse error: {err}")
                    },
                    "id": serde_json::Value::Null
                });
                writeln!(out, "{}", serde_json::to_string(&error_resp)?)
                    .context("Failed to write error response")?;
                out.flush().context("Failed to flush stdout")?;
                continue;
            }
        };

        // Dispatch based on method
        let response = match request.method.as_str() {
            "audit.ping" => {
                serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": request.id,
                    "result": {
                        "ok": true,
                        "name": "anchor-audit",
                        "protocolVersion": "1.0",
                        "capabilities": ["check_write", "workspace_scan"],
                        "serverInfo": {
                            "name": "anchor-audit",
                            "version": "1.0.0"
                        }
                    }
                })
            }
            "audit.check_write" => {
                let params = request.params;
                let rel_path = params.get("relPath")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let language = params.get("language")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let before_sha256 = params.get("beforeSha256")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let after_content = params.get("afterContent")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let policy_ref = params.get("policyRef")
                    .and_then(|v| v.as_str())
                    .unwrap_or("anchor.policy.toml");

                // TODO: Insert real Layer‑2 analysis here.
                // For now, allow everything.
                serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": request.id,
                    "result": {
                        "decision": "allow",
                        "layer": "layer-2",
                        "ruleIds": [],
                        "reason": None,
                        "findings": [],
                        "durationMs": 0
                    }
                })
            }
            "audit.workspace_scan" => {
                serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": request.id,
                    "result": {
                        "status": "ok",
                        "findings": [],
                    }
                })
            }
            _ => {
                serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": request.id,
                    "error": {
                        "code": -32601,
                        "message": format!("Method not found: {}", request.method)
                    }
                })
            }
        };

        writeln!(out, "{}", serde_json::to_string(&response)?)
            .context("Failed to write JSON-RPC response")?;
        out.flush().context("Failed to flush stdout")?;
    }

    Ok(())
}

impl Drop for AuditSidecar {
    fn drop(&mut self) {
        let mut running = self.running.lock().unwrap();
        *running = false;
        if let Some(child) = self.child.take() {
            let _ = child.kill();
        }
    }
}

/// Internal: start the sidecar process and wire its stdin/stdout.
fn run_sidecar_process(
    config: &AuditSidecarConfig,
    outgoing_tx: std::sync::mpsc::SyncSender<JsonRpcRequest>,
    incoming_tx: std::sync::mpsc::SyncSender<JsonRpcResponse>,
    running: Arc<Mutex<bool>>,
    restarts: Arc<Mutex<u32>>,
) {
    use std::io::BufRead;

    let mut child = std::process::Command::new(&config.executable)
        .args(&config.args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .context(format!(
            "Failed to spawn audit sidecar: {}",
            config.executable
        ))
        .unwrap();

    *running.lock().unwrap() = true;
    *restarts.lock().unwrap() = 0;
    // Store the child handle so Drop can kill it.
    // (In a real app we'd expose this via a setter, here we just keep it alive.)

    let mut child_stdout = child.stdout.take().unwrap();
    let outgoing_tx_clone = outgoing_tx.clone();

    // Reader thread: read newline‑delimited JSON responses from the child's stdout
    thread::spawn(move || {
        let reader = std::io::BufReader::new(&mut child_stdout);
        for line in reader.lines() {
            let line = match line {
                Ok(l) => l,
                Err(_) => break,
            };

            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }

            // Try to parse as JSON‑RPC 2.0 response
            if let Ok(resp) = serde_json::from_str::<JsonRpcResponse>(&trimmed) {
                let _ = incoming_tx.send(resp);
            } else {
                eprintln!("audit_sidecar: non-JSON line on stdout: {}", trimmed);
            }
        }
    });

    // Writer thread: take requests from the outgoing channel and write them
    // on consecutive lines to the child's stdin.
    thread::spawn(move || {
        while let Ok(req) = outgoing_tx.recv() {
            // Serialize as a single JSON line and push to stdin
            if let Ok(encoded) = serde_json::to_string(&req) {
                if let Some(mut stdin) = child.stdin.take() {
                    let _ = stdin.write_all(encoded.as_bytes());
                    let _ = stdin.write_all(b"\n");
                    // Re‑wrap stdin for subsequent writes
                    let _ = child.stdin.replace(stdin);
                }
            }
        }
        // Close stdin so the sidecar knows there will be no more requests.
        let _ = child.stdin.take().and_then(|s| s.close());
    });
}