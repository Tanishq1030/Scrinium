use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::{self, BufRead, Write};
use std::time::Instant;

use syn::visit::{self, Visit};
use syn::{ExprMacro, ExprUnsafe, ItemFn};

const PROTOCOL_VERSION: &str = "1.0";

#[derive(Deserialize)]
struct RpcRequest {
    jsonrpc: Option<String>,
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Serialize)]
struct RpcResponse {
    jsonrpc: &'static str,
    id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<RpcError>,
}

#[derive(Serialize)]
struct RpcError {
    code: i64,
    message: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckWriteParams {
    rel_path: String,
    #[serde(default)]
    language: String,
    #[serde(default)]
    before_sha256: String,
    after_content: String,
    #[serde(default)]
    policy_ref: String,
}

/// Visitor that walks the Rust AST looking for problematic patterns.
struct RustAuditVisitor {
    is_auth_path: bool,
    rule_ids: Vec<String>,
    reasons: Vec<String>,
    decision: String,
}

impl RustAuditVisitor {
    fn new(is_auth_path: bool) -> Self {
        Self {
            is_auth_path,
            rule_ids: Vec::new(),
            reasons: Vec::new(),
            decision: "allow".to_string(),
        }
    }

    /// Escalate to a stronger decision if needed.
    /// Precedence: block > require_approval > allow
    fn escalate(&mut self, next_decision: &str, rule_id: &str, msg: String) {
        // Only add the rule_id if we haven't seen it yet
        if !self.rule_ids.contains(&rule_id.to_string()) {
            self.rule_ids.push(rule_id.to_string());
            self.reasons.push(msg);
        }
        // Update decision: block overrides everything, require_approval overrides allow
        self.decision = match (&*self.decision, next_decision) {
            ("block", _) | (_, "block") => "block".to_string(),
            ("require_approval", _) | (_, "require_approval") => "require_approval".to_string(),
            _ => "allow".to_string(),
        }
    }
}

impl<'ast> Visit<'ast> for RustAuditVisitor {
    /// Catch `todo!()` and `unimplemented!()` macro calls — only in auth paths.
    fn visit_expr_macro(&mut self, node: &'ast ExprMacro) {
        if self.is_auth_path {
            if let Some(ident) = node.mac.path.get_ident() {
                let name = ident.to_string();
                if name == "todo" || name == "unimplemented" {
                    self.escalate(
                        "require_approval",
                        "AUDIT-014",
                        format!("Unfinished `{name}!()` macro in auth path"),
                    );
                }
            }
        }
        // Continue visiting children so we don't miss nested patterns
        visit::visit_expr_macro(self, node);
    }

    /// Catch `unsafe` expressions.
    fn visit_expr_unsafe(&mut self, node: &'ast ExprUnsafe) {
        self.escalate(
            "require_approval",
            "AUDIT-020",
            "Unsafe block requires explicit approval".to_string(),
        );
        // Continue visiting children
        visit::visit_expr_unsafe(self, node);
    }

    /// Catch `unsafe fn` declarations.
    fn visit_item_fn(&mut self, node: &'ast ItemFn) {
        if node.sig.unsafety.is_some() {
            self.escalate(
                "require_approval",
                "AUDIT-020",
                format!("Unsafe function `{}` requires explicit approval", node.sig.ident),
            );
        }
        // Continue visiting children
        visit::visit_item_fn(self, node);
    }

    /// Catch `.unwrap()` and `.expect(...)` calls in production code.
    fn visit_expr_method_call(&mut self, node: &'ast syn::ExprMethodCall) {
        let method = node.method.to_string();
        if method == "unwrap" || method == "expect" {
            self.escalate(
                "require_approval",
                "AUDIT-021",
                format!(
                    ".{}() call detected; prefer explicit error handling",
                    method
                ),
            );
        }
        // Continue visiting children
        visit::visit_expr_method_call(self, node);
    }
}

/// Parse the after_content as Rust source and run the AST visitor.
/// Returns a JSON value compatible with the JSON-RPC 2.0 `audit.check_write` result.
fn evaluate_rust_check(content: &str, rel_path: &str) -> Value {
    let is_auth_path = rel_path.contains("auth") || rel_path.contains("Auth");

    // Parse the file as Rust source
    let parse_result = syn::parse_file(content);

    let mut visitor = RustAuditVisitor::new(is_auth_path);

    match parse_result {
        Ok(ast) => {
            // Walk the AST
            visitor.visit_file(&ast);

            json!({
                "decision": visitor.decision,
                "layer": "layer-2",
                "ruleIds": visitor.rule_ids,
                "reason": visitor.reasons.first().cloned(),
                "findings": visitor
                    .rule_ids
                    .iter()
                    .map(|rid| format!("Pattern {} detected", rid))
                    .collect::<Vec<String>>(),
                "meta": {
                    "relPath": rel_path,
                    "language": "rust",
                    "sourceFile": rel_path,
                },
            })
        }
        Err(_) => {
            // Parse error: escalate to require_approval so the write isn't blocked
            json!({
                "decision": "require_approval",
                "layer": "layer-2",
                "ruleIds": ["AUDIT-PARSE"],
                "reason": Some("Failed to parse Rust source; approval required".to_string()),
                "findings": [],
                "meta": {
                    "relPath": rel_path,
                    "language": "rust",
                    "parseError": true,
                },
            })
        }
    }
}

/// Core evaluation logic.
fn evaluate_check_write(params: CheckWriteParams) -> Value {
    let started = Instant::now();

    // --- Layer-1 style deterministic rules still run first (ANCHOR_BYPASS) ---
    let mut decision = "allow".to_string();
    let mut rule_ids: Vec<String> = Vec::new();
    let mut reason: Option<String> = None;

    // AUDIT-001: ANCHOR_BYPASS marker — hard block, always
    if params.after_content.contains("ANCHOR_BYPASS") {
        decision = "block".to_string();
        rule_ids.push("AUDIT-001".to_string());
        reason = Some("Explicit ANCHOR_BYPASS marker disallowed".to_string());
    }

    // Compute SHA-256 early so we can pass it to the AST path
    let _after_sha256 = sha256_hex(&params.after_content);
    // hash-unchanged check available if needed; not used in this build

    // --- Layer-2: AST-aware checks for Rust files ---
    let rust_check = params.language == "rust" || params.rel_path.to_lowercase().ends_with(".rs");

    if rust_check && decision != "block" {
        let rust_value = evaluate_rust_check(&params.after_content, &params.rel_path);

        // Merge the AST verdict: block > require_approval > allow
        let ast_decision = rust_value
            .get("decision")
            .and_then(|v| v.as_str())
            .unwrap_or("allow")
            .to_string();

        let ast_rule_ids = rust_value
            .get("ruleIds")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(String::from))
                    .collect::<Vec<String>>()
            })
            .unwrap_or_default();

        let ast_reason = rust_value.get("reason").and_then(|v| v.as_str().map(String::from));

        // If we don't already have a block from ANCHOR_BYPASS, use the AST decision
        if decision != "block" {
            decision = ast_decision;
        }
        // Merge rule IDs (dedup)
        let mut merged_rule_ids: Vec<String> = rule_ids
            .iter()
            .cloned()
            .chain(ast_rule_ids.iter().cloned())
            .collect();
        merged_rule_ids.sort();
        merged_rule_ids.dedup();

        // Merge reasons: prefer the more specific one
        let merged_reason = if let Some(ref r) = reason {
            if let Some(ar) = ast_reason {
                // Prefer the AST reason if it's not the default parse error reason
                if ar != "Failed to parse Rust source; approval required" {
                    Some(ar.clone())
                } else {
                    Some(r.clone())
                }
            } else {
                None
            }
        } else {
            ast_reason.clone()
        };

        rule_ids = merged_rule_ids;
        // If we have a reason from AST, use it
        if let Some(r) = merged_reason {
            reason = Some(r);
        }
    }

    let after_sha256_val = sha256_hex(&params.after_content);
    let unchanged_hash = !params.before_sha256.is_empty() && params.before_sha256 == after_sha256_val;

    json!({
        "decision": decision,
        "layer": "layer-2",
        "protocolVersion": PROTOCOL_VERSION,
        "ruleIds": rule_ids,
        "reason": reason,
        "findings": [],
        "meta": {
            "relPath": params.rel_path,
            "language": params.language,
            "policyRef": params.policy_ref,
            "afterSha256": after_sha256_val,
            "unchangedFromBefore": unchanged_hash,
        },
        "durationMs": started.elapsed().as_millis() as u64,
    })
}

fn handle_request(req: RpcRequest) -> Option<RpcResponse> {
    let id = req.id?; // Notifications (no id) never get a response frame.

    if req.jsonrpc.as_deref() != Some("2.0") {
        return Some(RpcResponse {
            jsonrpc: "2.0",
            id,
            result: None,
            error: Some(RpcError {
                code: -32600,
                message: "Invalid Request: expected jsonrpc 2.0".into(),
            }),
        });
    }

    match req.method.as_str() {
        "audit.ping" => Some(RpcResponse {
            jsonrpc: "2.0",
            id,
            result: Some(json!({
                "ok": true,
                "name": "anchor-audit",
                "protocolVersion": PROTOCOL_VERSION,
            })),
            error: None,
        }),
        "audit.check_write" => match serde_json::from_value::<CheckWriteParams>(req.params) {
            Ok(params) => Some(RpcResponse {
                jsonrpc: "2.0",
                id,
                result: Some(evaluate_check_write(params)),
                error: None,
            }),
            Err(err) => Some(RpcResponse {
                jsonrpc: "2.0",
                id,
                result: None,
                error: Some(RpcError {
                    code: -32602,
                    message: format!("Invalid params for audit.check_write: {err}"),
                }),
            }),
        },
        "audit.workspace_scan" => Some(RpcResponse {
            jsonrpc: "2.0",
            id,
            result: Some(json!({
                "status": "ok",
                "findings": [],
            })),
            error: None,
        }),
        _ => Some(RpcResponse {
            jsonrpc: "2.0",
            id,
            result: None,
            error: Some(RpcError {
                code: -32601,
                message: format!("Method not found: {}", req.method),
            }),
        }),
    }
}

fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    format!("{:x}", hasher.finalize())
}

fn main() {
    eprintln!("[anchor-audit] starting stdio JSON-RPC 2.0 loop");

    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());

    for line_res in stdin.lock().lines() {
        let line = match line_res {
            Ok(l) => l,
            Err(err) => {
                eprintln!("[anchor-audit] stdin read error: {err}");
                break;
            }
        };

        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let response = match serde_json::from_str::<RpcRequest>(trimmed) {
            Ok(req) => handle_request(req),
            Err(err) => Some(RpcResponse {
                jsonrpc: "2.0",
                id: Value::Null,
                result: None,
                error: Some(RpcError {
                    code: -32700,
                    message: format!("Parse error: {err}"),
                }),
            }),
        };

        if let Some(resp) = response {
            match serde_json::to_string(&resp) {
                Ok(encoded) => {
                    if writeln!(out, "{encoded}").is_err() || out.flush().is_err() {
                        break;
                    }
                }
                Err(err) => {
                    eprintln!("[anchor-audit] response serialize error: {err}");
                }
            }
        }
    }

    eprintln!("[anchor-audit] stdin closed, exiting");
}