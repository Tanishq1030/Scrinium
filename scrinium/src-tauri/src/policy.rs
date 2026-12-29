use std::path::{Path, PathBuf};
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use toml;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PolicyConfig {
    pub max_delete_ratio: Option<f64>,
    pub locked_patterns: Option<Vec<String>>,
    /// Layer-2 sidecar configuration
    #[serde(default)]
    pub audit: AuditSidecarConfig,
}

impl Default for PolicyConfig {
    fn default() -> Self {
        Self {
            max_delete_ratio: Some(0.5),
            locked_patterns: Some(vec![
                ".env".to_string(),
                "*.env".to_string(),
                ".env.*".to_string(),
                "secrets.local.env".to_string(),
            ]),
            audit: AuditSidecarConfig::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditSidecarConfig {
    /// Path to the audit sidecar executable (relative to project root or absolute)
    #[serde(default = "default_audit_executable", alias = "sidecarExecutable")]
    pub executable: String,
    /// Optional command-line arguments
    #[serde(default, alias = "sidecarArgs")]
    pub args: Vec<String>,
    /// Per-call timeout in milliseconds (default: 1500)
    #[serde(default = "default_audit_timeout_ms", alias = "sidecarTimeoutMs")]
    pub timeout_ms: u64,
    /// Failure policy: "fail_closed" or "fail_open"
    #[serde(default = "default_audit_fail_policy", alias = "sidecarFailPolicy")]
    pub fail_policy: String,
    /// Whether to enable the sidecar by default (true) or disable it (false)
    #[serde(default = "default_audit_enabled", alias = "sidecarEnabled")]
    pub enabled: bool,
}

fn default_audit_executable() -> String {
    if cfg!(windows) {
        "sidecar/anchor-audit/target/release/anchor-audit.exe".into()
    } else {
        "sidecar/anchor-audit/target/release/anchor-audit".into()
    }
}

fn default_audit_timeout_ms() -> u64 {
    1500
}

fn default_audit_fail_policy() -> String {
    "fail_closed".into()
}

fn default_audit_enabled() -> bool {
    true
}

impl Default for AuditSidecarConfig {
    fn default() -> Self {
        Self {
            executable: default_audit_executable(),
            args: Vec::new(),
            timeout_ms: default_audit_timeout_ms(),
            fail_policy: default_audit_fail_policy(),
            enabled: default_audit_enabled(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct Policy {
    config: PolicyConfig,
    path: PathBuf,
}

impl Policy {
    pub fn load_or_default(policy_path: &Path) -> Self {
        let config = if policy_path.exists() {
            let content = std::fs::read_to_string(policy_path)
                .context("Failed to read policy file")
                .unwrap_or_default();
            toml::from_str(&content).unwrap_or_default()
        } else {
            PolicyConfig::default()
        };

        Self {
            config,
            path: policy_path.to_path_buf(),
        }
    }

    /// Returns the Layer-2 sidecar config (cloned so the lock can be released before IPC)
    pub fn audit_config(&self) -> AuditSidecarConfig {
        self.config.audit.clone()
    }

    pub fn is_protected(&self, rel_path: &str) -> bool {
        let normalized = rel_path.replace('\\', "/");
        let file_name = Path::new(&normalized)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("");

        if let Some(patterns) = &self.config.locked_patterns {
            for pattern in patterns {
                if Self::matches_pattern(file_name, pattern) {
                    return true;
                }
            }
        }
        false
    }

    fn matches_pattern(name: &str, pattern: &str) -> bool {
        if pattern == name {
            return true;
        }
        if pattern.starts_with("*.") {
            let ext = &pattern[1..];
            return name.ends_with(ext);
        }
        if pattern.starts_with(".") && pattern.ends_with(".*") {
            let prefix = &pattern[..pattern.len() - 2];
            return name.starts_with(prefix);
        }
        if pattern.contains('*') {
            let regex_pattern = pattern
                .replace(".", r"\.")
                .replace("*", ".*");
            if let Ok(re) = regex::Regex::new(&format!("^{}$", regex_pattern)) {
                return re.is_match(name);
            }
        }
        false
    }

    fn is_within_delete_ratio(&self, old_content: &str, new_content: &str) -> bool {
        let max_ratio = self.config.max_delete_ratio.unwrap_or(0.5);
        if max_ratio >= 1.0 || old_content.is_empty() {
            return true;
        }

        let old_line_count = old_content.lines().count();
        if old_line_count == 0 {
            return true;
        }
        let new_line_count = new_content.lines().count();
        let deleted = old_line_count.saturating_sub(new_line_count);
        let ratio = deleted as f64 / old_line_count as f64;

        ratio <= max_ratio
    }

    /// Pure Layer-1 evaluation using caller-supplied existing content.
    /// Performs no filesystem IO, so it is safe to call while holding the policy lock.
    pub fn allow_write_with_existing(
        &self,
        rel_path: &str,
        existing_content: Option<&str>,
        new_content: &str,
    ) -> Result<WriteVerdict> {
        if self.is_protected(rel_path) {
            return Ok(WriteVerdict {
                allowed: false,
                reason: Some(format!(
                    "Layer-1 write guard blocked protected path: {}",
                    rel_path
                )),
            });
        }

        if let Some(old_content) = existing_content {
            if !self.is_within_delete_ratio(old_content, new_content) {
                return Ok(WriteVerdict {
                    allowed: false,
                    reason: Some(format!(
                        "Layer-1 write guard blocked {}: delete ratio exceeds maximum",
                        rel_path
                    )),
                });
            }
        }

        Ok(WriteVerdict { allowed: true, reason: None })
    }

    pub fn allow_write(&self, rel_path: &str, new_content: &str) -> Result<WriteVerdict> {
        let full_path = self.path.parent().unwrap_or(Path::new(".")).join(rel_path);
        let existing = if full_path.exists() {
            Some(std::fs::read_to_string(&full_path).context("Failed to read existing file")?)
        } else {
            None
        };
        self.allow_write_with_existing(rel_path, existing.as_deref(), new_content)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WriteVerdict {
    pub allowed: bool,
    pub reason: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_audit_section_from_anchor_policy_toml() {
        let raw = r#"
max_delete_ratio = 0.5
locked_patterns = [".env", "*.env"]

[audit]
sidecarExecutable = "custom/sidecar.exe"
sidecarArgs = ["--config", "anchor.policy.toml"]
sidecarTimeoutMs = 2500
sidecarFailPolicy = "fail_open"
sidecarEnabled = false
"#;
        let cfg: PolicyConfig = toml::from_str(raw).expect("policy should parse");
        assert_eq!(cfg.audit.executable, "custom/sidecar.exe");
        assert_eq!(cfg.audit.args, vec!["--config", "anchor.policy.toml"]);
        assert_eq!(cfg.audit.timeout_ms, 2500);
        assert_eq!(cfg.audit.fail_policy, "fail_open");
        assert!(!cfg.audit.enabled);
    }

    #[test]
    fn layer1_blocks_protected_and_excessive_delete_ratio() {
        let policy = Policy::load_or_default(Path::new("nonexistent/anchor.policy.toml"));

        let protected = policy
            .allow_write_with_existing(".env", None, "SECRET=1")
            .expect("policy eval");
        assert!(!protected.allowed);

        let old = "a\nb\nc\nd\n";
        let ratio = policy
            .allow_write_with_existing("src/lib.rs", Some(old), "a\n")
            .expect("policy eval");
        assert!(!ratio.allowed);

        let ok = policy
            .allow_write_with_existing("src/lib.rs", Some(old), "a\nb\nc\nd\ne\n")
            .expect("policy eval");
        assert!(ok.allowed);
    }
}