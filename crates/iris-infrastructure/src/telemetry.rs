use std::env;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use iris_core::{AuditLogEntry, IrisError, Result};
use serde_json::json;
use tracing::{info, warn};
use uuid::Uuid;

/// W3C Trace Context (`traceparent`) helper for end-to-end correlation across Iris, Amaraki, and OpenObserve.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TraceContext {
    pub trace_id: String,
    pub span_id: String,
    pub parent_span_id: Option<String>,
    pub trace_flags: String,
}

impl TraceContext {
    /// Parses an incoming W3C `traceparent` header (`00-<32hex>-<16hex>-<2hex>`) and creates
    /// a child span under the same `trace_id`, or generates a fresh trace context if absent/invalid.
    pub fn from_traceparent(header: Option<&str>) -> Self {
        if let Some(raw) = header {
            if let Some((trace_id, parent_span_id, trace_flags)) = parse_traceparent(raw.trim()) {
                return Self {
                    trace_id,
                    span_id: generate_span_id(),
                    parent_span_id: Some(parent_span_id),
                    trace_flags,
                };
            }
        }
        Self::new_root()
    }

    pub fn new_root() -> Self {
        Self {
            trace_id: generate_trace_id(),
            span_id: generate_span_id(),
            parent_span_id: None,
            trace_flags: "01".to_string(),
        }
    }

    pub fn child(&self) -> Self {
        Self {
            trace_id: self.trace_id.clone(),
            span_id: generate_span_id(),
            parent_span_id: Some(self.span_id.clone()),
            trace_flags: self.trace_flags.clone(),
        }
    }

    pub fn to_traceparent(&self) -> String {
        format!("00-{}-{}-{}", self.trace_id, self.span_id, self.trace_flags)
    }
}

fn parse_traceparent(raw: &str) -> Option<(String, String, String)> {
    let parts: Vec<&str> = raw.split('-').collect();
    if parts.len() != 4 {
        return None;
    }
    let (version, trace_id, parent_id, flags) = (parts[0], parts[1], parts[2], parts[3]);
    if version.len() != 2 || !is_lower_hex(version) || version == "ff" {
        return None;
    }
    if trace_id.len() != 32 || !is_hex(trace_id) || trace_id.bytes().all(|b| b == b'0') {
        return None;
    }
    if parent_id.len() != 16 || !is_hex(parent_id) || parent_id.bytes().all(|b| b == b'0') {
        return None;
    }
    if flags.len() != 2 || !is_hex(flags) {
        return None;
    }
    Some((
        trace_id.to_ascii_lowercase(),
        parent_id.to_ascii_lowercase(),
        flags.to_ascii_lowercase(),
    ))
}

fn is_hex(s: &str) -> bool {
    s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_lower_hex(s: &str) -> bool {
    s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn generate_trace_id() -> String {
    Uuid::new_v4().simple().to_string()
}

fn generate_span_id() -> String {
    let full = Uuid::new_v4().simple().to_string();
    full.chars().take(16).collect()
}

pub fn now_unix_nanos() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0)
}

/// Lightweight OTLP/HTTP JSON trace exporter targeting OpenObserve (`/v1/traces`).
#[derive(Clone)]
pub struct OtlpExporter {
    endpoint: Option<String>,
    auth_header: Option<String>,
    service_name: String,
    http: reqwest::Client,
}

impl OtlpExporter {
    pub fn from_env() -> Self {
        let endpoint = env::var("IRIS_OTLP_ENDPOINT")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                env::var("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
            })
            .or_else(|| {
                env::var("OTEL_EXPORTER_OTLP_ENDPOINT")
                    .ok()
                    .map(|s| s.trim().trim_end_matches('/').to_string())
                    .filter(|s| !s.is_empty())
                    .map(|base| format!("{base}/v1/traces"))
            });

        let auth_header = env::var("IRIS_OTLP_AUTH_HEADER")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let service_name = env::var("OTEL_SERVICE_NAME")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "iris".to_string());

        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        Self {
            endpoint,
            auth_header,
            service_name,
            http,
        }
    }

    pub fn with_endpoint(endpoint: impl Into<String>, auth_header: Option<String>) -> Self {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            endpoint: Some(endpoint.into()),
            auth_header,
            service_name: "iris".to_string(),
            http,
        }
    }

    pub fn endpoint(&self) -> Option<&str> {
        self.endpoint.as_deref()
    }

    pub fn build_payload(
        &self,
        ctx: &TraceContext,
        span_name: &str,
        start_time_ns: u64,
        end_time_ns: u64,
        attributes: &[(&str, String)],
        ok: bool,
    ) -> serde_json::Value {
        let attrs: Vec<serde_json::Value> = attributes
            .iter()
            .map(|(k, v)| {
                json!({
                    "key": k,
                    "value": { "stringValue": v }
                })
            })
            .collect();

        let mut span_obj = json!({
            "traceId": ctx.trace_id,
            "spanId": ctx.span_id,
            "name": span_name,
            "kind": 2,
            "startTimeUnixNano": start_time_ns.to_string(),
            "endTimeUnixNano": end_time_ns.max(start_time_ns).to_string(),
            "attributes": attrs,
            "status": {
                "code": if ok { 1 } else { 2 }
            }
        });

        if let Some(parent_id) = &ctx.parent_span_id {
            if let Some(obj) = span_obj.as_object_mut() {
                obj.insert("parentSpanId".to_string(), json!(parent_id));
            }
        }

        json!({
            "resourceSpans": [{
                "resource": {
                    "attributes": [{
                        "key": "service.name",
                        "value": { "stringValue": self.service_name }
                    }]
                },
                "scopeSpans": [{
                    "scope": {
                        "name": "iris-server",
                        "version": env!("CARGO_PKG_VERSION")
                    },
                    "spans": [span_obj]
                }]
            }]
        })
    }

    pub async fn send_span(
        &self,
        ctx: &TraceContext,
        span_name: &str,
        start_time_ns: u64,
        end_time_ns: u64,
        attributes: Vec<(&str, String)>,
        ok: bool,
    ) {
        let traceparent = ctx.to_traceparent();
        info!(
            event = "otlp_span",
            span_name = %span_name,
            trace_id = %ctx.trace_id,
            span_id = %ctx.span_id,
            traceparent = %traceparent,
            ok = ok,
            "Iris traced action"
        );

        let Some(endpoint) = &self.endpoint else {
            return;
        };

        let payload =
            self.build_payload(ctx, span_name, start_time_ns, end_time_ns, &attributes, ok);

        let mut req = self
            .http
            .post(endpoint)
            .header("Content-Type", "application/json")
            .header("traceparent", &traceparent)
            .json(&payload);

        if let Some(auth) = &self.auth_header {
            req = req.header("Authorization", auth);
        }

        match req.send().await {
            Ok(resp) if !resp.status().is_success() => {
                warn!(
                    status = %resp.status(),
                    endpoint = %endpoint,
                    traceparent = %traceparent,
                    "OTLP export returned non-success status"
                );
            }
            Err(err) => {
                warn!(
                    error = %err,
                    endpoint = %endpoint,
                    traceparent = %traceparent,
                    "OTLP export failed"
                );
            }
            Ok(_) => {}
        }
    }

    pub fn emit_span_async(
        &self,
        ctx: TraceContext,
        span_name: impl Into<String>,
        start_time_ns: u64,
        end_time_ns: u64,
        attributes: Vec<(&'static str, String)>,
        ok: bool,
    ) {
        let exporter = self.clone();
        let name = span_name.into();
        tokio::spawn(async move {
            exporter
                .send_span(&ctx, &name, start_time_ns, end_time_ns, attributes, ok)
                .await;
        });
    }
}

/// Append-only JSONL audit logger for manual, voice, and HITL actions triggered from Iris.
#[derive(Clone)]
pub struct AuditLogger {
    path: PathBuf,
}

impl AuditLogger {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    pub fn from_env_or_state_dir(state_file: &Path) -> Self {
        let path = env::var("IRIS_AUDIT_LOG_FILE")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                state_file
                    .parent()
                    .filter(|p| !p.as_os_str().is_empty())
                    .unwrap_or_else(|| Path::new("data"))
                    .join("iris_audit.jsonl")
            });
        Self::new(path)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn record(&self, entry: &AuditLogEntry) -> Result<()> {
        if let Some(parent) = self.path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent).map_err(|e| {
                    IrisError::Persistence(format!("Failed to create audit log directory: {e}"))
                })?;
            }
        }
        let mut line = serde_json::to_string(entry)
            .map_err(|e| IrisError::Persistence(format!("Failed to serialize audit entry: {e}")))?;
        line.push('\n');

        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)
            .map_err(|e| IrisError::Persistence(format!("Failed to open audit log file: {e}")))?;
        file.write_all(line.as_bytes()).map_err(|e| {
            IrisError::Persistence(format!("Failed to append to audit log file: {e}"))
        })?;
        Ok(())
    }

    pub fn read_recent(&self, limit: usize) -> Result<Vec<AuditLogEntry>> {
        if !self.path.exists() {
            return Ok(Vec::new());
        }
        let file = fs::File::open(&self.path)
            .map_err(|e| IrisError::Persistence(format!("Failed to read audit log file: {e}")))?;
        let reader = BufReader::new(file);
        let mut entries = Vec::new();
        for line in reader.lines().map_while(|l| l.ok()) {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(entry) = serde_json::from_str::<AuditLogEntry>(trimmed) {
                entries.push(entry);
            }
        }
        entries.reverse();
        entries.truncate(limit);
        Ok(entries)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio::sync::Mutex;

    use super::*;

    #[test]
    fn parses_valid_traceparent_and_creates_child_span() {
        let incoming = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
        let ctx = TraceContext::from_traceparent(Some(incoming));
        assert_eq!(ctx.trace_id, "4bf92f3577b34da6a3ce929d0e0e4736");
        assert_eq!(ctx.parent_span_id.as_deref(), Some("00f067aa0ba902b7"));
        assert_ne!(ctx.span_id, "00f067aa0ba902b7");
        assert_eq!(ctx.span_id.len(), 16);
        assert!(ctx
            .to_traceparent()
            .starts_with("00-4bf92f3577b34da6a3ce929d0e0e4736-"));
    }

    #[test]
    fn generates_fresh_traceparent_when_missing_or_invalid() {
        let ctx = TraceContext::from_traceparent(Some("invalid-header"));
        assert_eq!(ctx.trace_id.len(), 32);
        assert_eq!(ctx.span_id.len(), 16);
        assert!(ctx.parent_span_id.is_none());
    }

    #[tokio::test]
    async fn otlp_exporter_sends_traceparent_and_otlp_json() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let captured = Arc::new(Mutex::new(String::new()));
        let captured_clone = Arc::clone(&captured);

        tokio::spawn(async move {
            if let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = vec![0u8; 8192];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                *captured_clone.lock().await = String::from_utf8_lossy(&buf[..n]).to_string();
                let _ = socket
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}")
                    .await;
            }
        });

        let exporter = OtlpExporter::with_endpoint(format!("http://{addr}/v1/traces"), None);
        let ctx = TraceContext::from_traceparent(Some(
            "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
        ));
        exporter
            .send_span(
                &ctx,
                "iris.voice.intent",
                1000,
                2000,
                vec![("iris.action", "delegate".to_string())],
                true,
            )
            .await;

        let req = captured.lock().await.clone();
        assert!(req.contains("4bf92f3577b34da6a3ce929d0e0e4736"));
        assert!(req.contains("iris.voice.intent"));
        assert!(req.contains("resourceSpans"));
    }

    #[test]
    fn audit_logger_appends_and_reads_recent_in_reverse_order() {
        let dir = env::temp_dir().join(format!("iris-audit-test-{}", Uuid::new_v4()));
        let logger = AuditLogger::new(dir.join("audit.jsonl"));

        for i in 1..=3 {
            logger
                .record(&AuditLogEntry {
                    id: format!("id-{i}"),
                    timestamp: "2026-12-05T12:00:00Z".to_string(),
                    traceparent: format!(
                        "00-4bf92f3577b34da6a3ce929d0e0e4736-000000000000000{i}-01"
                    ),
                    trace_id: "4bf92f3577b34da6a3ce929d0e0e4736".to_string(),
                    actor: "kiosk".to_string(),
                    source: "voice".to_string(),
                    action: "voice_intent_delegated".to_string(),
                    target: Some("amaraki".to_string()),
                    input_summary: format!("cmd {i}"),
                    outcome: "dispatched".to_string(),
                    job_id: Some(format!("job-{i}")),
                })
                .unwrap();
        }

        let recent = logger.read_recent(2).unwrap();
        assert_eq!(recent.len(), 2);
        assert_eq!(recent[0].id, "id-3");
        assert_eq!(recent[1].id, "id-2");

        let _ = fs::remove_dir_all(dir);
    }
}
