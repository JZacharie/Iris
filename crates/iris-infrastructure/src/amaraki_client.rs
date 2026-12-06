use std::env;
use std::time::Duration;

use chrono::{DateTime, Utc};
use iris_core::{AgentUpgradeReport, HitlDecision, HitlDecisionStatus, IrisError, Result};
use serde::{Deserialize, Serialize};
use tracing::warn;

const DEFAULT_AMARAKI_URL: &str = "http://amaraki.amaraki.svc.cluster.local";

#[derive(Deserialize)]
struct RawReportsEnvelope {
    #[serde(default)]
    reports: Vec<RawAmarakiExecution>,
    #[serde(default)]
    recent_executions: Vec<RawAmarakiExecution>,
}

#[derive(Deserialize)]
struct RawAmarakiExecution {
    id: String,
    agent_name: String,
    #[serde(default)]
    model: String,
    #[serde(default)]
    channel: String,
    #[serde(default)]
    prompt_preview: String,
    #[serde(default)]
    prompt: String,
    #[serde(default)]
    status: String,
    #[serde(default)]
    started_at: String,
    #[serde(default)]
    completed_at: Option<String>,
    #[serde(default)]
    duration_secs: Option<f64>,
    #[serde(default)]
    is_real_success: Option<bool>,
    #[serde(default)]
    summary_note: Option<String>,
    #[serde(default)]
    report_output: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AmarakiTriggerV1Request {
    pub instruction: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub callback_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AmarakiTriggerV1Response {
    pub job_id: String,
    #[serde(default)]
    pub estimated_duration: u64,
    #[serde(default)]
    pub agent_selected: String,
}

#[derive(Deserialize)]
struct TriggerResponse {
    #[serde(default)]
    job_id: Option<String>,
    #[serde(default)]
    error: Option<String>,
}

pub struct AmarakiClient {
    base_url: String,
    mnemosyne_url: Option<String>,
    user: Option<String>,
    password: Option<String>,
    http: reqwest::Client,
}

impl AmarakiClient {
    pub fn from_env() -> Self {
        let base_url = env::var("IRIS_AMARAKI_URL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_AMARAKI_URL.to_string());
        let mnemosyne_url = env::var("IRIS_MNEMOSYNE_URL")
            .ok()
            .map(|s| s.trim().trim_end_matches('/').to_string())
            .filter(|s| !s.is_empty());
        let user = env::var("IRIS_AMARAKI_USER")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let password = env::var("IRIS_AMARAKI_PASSWORD")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(8))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        Self {
            base_url: base_url.trim_end_matches('/').to_string(),
            mnemosyne_url,
            user,
            password,
            http,
        }
    }

    pub fn with_base_url(base_url: impl Into<String>) -> Self {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(8))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        Self {
            base_url: base_url.into().trim_end_matches('/').to_string(),
            mnemosyne_url: None,
            user: None,
            password: None,
            http,
        }
    }

    fn apply_auth(&self, req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        match (&self.user, &self.password) {
            (Some(user), Some(password)) => req.basic_auth(user, Some(password)),
            _ => req,
        }
    }

    fn apply_trace(
        req: reqwest::RequestBuilder,
        traceparent: Option<&str>,
    ) -> reqwest::RequestBuilder {
        match traceparent.map(str::trim).filter(|s| !s.is_empty()) {
            Some(tp) => req.header("traceparent", tp),
            None => req,
        }
    }

    async fn try_fetch_public_reports(&self) -> Option<Vec<AgentUpgradeReport>> {
        let reports_url = format!("{}/api/reports", self.base_url);
        let resp = self.http.get(&reports_url).send().await.ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let body = resp.text().await.ok()?;
        parse_amaraki_reports_json(&body).ok()
    }

    pub async fn fetch_reports(&self) -> Result<Vec<AgentUpgradeReport>> {
        if let Some(reports) = self.try_fetch_public_reports().await {
            return Ok(reports);
        }

        let stats_url = format!("{}/api/dashboard/stats", self.base_url);
        let resp = self
            .apply_auth(self.http.get(&stats_url))
            .send()
            .await
            .map_err(|e| IrisError::Persistence(format!("Amaraki GET {stats_url} failed: {e}")))?;

        if !resp.status().is_success() {
            return Err(IrisError::Persistence(format!(
                "Amaraki GET {stats_url} returned {}",
                resp.status()
            )));
        }

        let body = resp
            .text()
            .await
            .map_err(|e| IrisError::Persistence(format!("Amaraki body error: {e}")))?;

        parse_amaraki_reports_json(&body)
    }

    pub async fn trigger_v1(
        &self,
        req: &AmarakiTriggerV1Request,
        traceparent: Option<&str>,
    ) -> Result<AmarakiTriggerV1Response> {
        let url = format!("{}/api/v1/trigger", self.base_url);
        let builder = Self::apply_trace(self.apply_auth(self.http.post(&url)), traceparent);

        let resp = builder.json(req).send().await.map_err(|e| {
            IrisError::Persistence(format!("Amaraki POST /api/v1/trigger failed: {e}"))
        })?;

        let status = resp.status();
        let body = resp.text().await.map_err(|e| {
            IrisError::Persistence(format!("Amaraki /api/v1/trigger body error: {e}"))
        })?;

        if !status.is_success() {
            return Err(IrisError::Persistence(format!(
                "Amaraki /api/v1/trigger HTTP {status}: {body}"
            )));
        }

        serde_json::from_str::<AmarakiTriggerV1Response>(&body).map_err(|e| {
            IrisError::Persistence(format!("Invalid Amaraki /api/v1/trigger JSON: {e}"))
        })
    }

    pub async fn trigger_agent(
        &self,
        agent_name: &str,
        prompt: &str,
        channel: Option<&str>,
    ) -> Result<String> {
        self.trigger_agent_with_trace(agent_name, prompt, channel, None)
            .await
    }

    pub async fn trigger_agent_with_trace(
        &self,
        agent_name: &str,
        prompt: &str,
        channel: Option<&str>,
        traceparent: Option<&str>,
    ) -> Result<String> {
        let url = format!("{}/api/agents/test-trigger", self.base_url);
        let payload = serde_json::json!({
            "agent_name": agent_name,
            "prompt": prompt,
            "channel": channel.unwrap_or("#ai"),
        });

        let resp = Self::apply_trace(self.apply_auth(self.http.post(&url)), traceparent)
            .json(&payload)
            .send()
            .await
            .map_err(|e| IrisError::Persistence(format!("Amaraki trigger failed: {e}")))?;

        let status = resp.status();
        let body = resp
            .text()
            .await
            .map_err(|e| IrisError::Persistence(format!("Amaraki trigger body error: {e}")))?;

        if !status.is_success() {
            return Err(IrisError::Persistence(format!(
                "Amaraki trigger HTTP {status}: {body}"
            )));
        }

        let parsed: TriggerResponse = serde_json::from_str(&body)
            .map_err(|e| IrisError::Persistence(format!("Invalid Amaraki trigger JSON: {e}")))?;
        if let Some(err) = parsed.error {
            return Err(IrisError::Persistence(err));
        }

        Ok(parsed.job_id.unwrap_or_else(|| "spawned".to_string()))
    }

    pub async fn fetch_pending_decisions(&self) -> Result<Vec<HitlDecision>> {
        let mut all = Vec::new();
        let mut sources = vec![("amaraki", format!("{}/api/hitl/pending", self.base_url))];
        if let Some(mnemosyne) = &self.mnemosyne_url {
            sources.push(("mnemosyne", format!("{mnemosyne}/api/hitl/pending")));
        }

        for (source_name, url) in sources {
            let Ok(resp) = self.apply_auth(self.http.get(&url)).send().await else {
                continue;
            };
            if !resp.status().is_success() {
                continue;
            }
            let Ok(body) = resp.text().await else {
                continue;
            };
            match parse_hitl_decisions_json(&body, source_name) {
                Ok(items) => all.extend(items),
                Err(err) => warn!(%url, error = %err, "Failed to parse HITL decisions"),
            }
        }
        Ok(all)
    }

    pub async fn submit_hitl_decision(&self, decision: &HitlDecision) -> Result<()> {
        self.submit_hitl_decision_with_trace(decision, None).await
    }

    pub async fn submit_hitl_decision_with_trace(
        &self,
        decision: &HitlDecision,
        traceparent: Option<&str>,
    ) -> Result<()> {
        let url = decision
            .callback_url
            .clone()
            .unwrap_or_else(|| format!("{}/api/hitl/{}/decide", self.base_url, decision.id));

        let payload = serde_json::json!({
            "id": decision.id,
            "status": decision.status,
            "decided_by": decision.decided_by,
            "comment": decision.decision_comment,
            "decided_at": decision.decided_at,
        });

        let resp = Self::apply_trace(self.apply_auth(self.http.post(&url)), traceparent)
            .json(&payload)
            .send()
            .await
            .map_err(|e| IrisError::Persistence(format!("HITL callback {url} failed: {e}")))?;

        if !resp.status().is_success() {
            return Err(IrisError::Persistence(format!(
                "HITL callback {url} returned {}",
                resp.status()
            )));
        }
        Ok(())
    }

    /// Fetches currently running Amaraki jobs (`GET /api/jobs/running`).
    pub async fn fetch_running_jobs(&self) -> Result<Vec<AmarakiRunningJob>> {
        let url = format!("{}/api/jobs/running", self.base_url);
        let resp = self
            .apply_auth(self.http.get(&url))
            .send()
            .await
            .map_err(|e| IrisError::Persistence(format!("Amaraki {url} failed: {e}")))?;

        if !resp.status().is_success() {
            return Err(IrisError::Persistence(format!(
                "Amaraki {url} returned {}",
                resp.status()
            )));
        }

        let envelope: RawRunningJobsEnvelope = resp
            .json()
            .await
            .map_err(|e| IrisError::Persistence(format!("Amaraki {url} invalid JSON: {e}")))?;
        Ok(envelope.jobs)
    }

    /// Fetches an agent avatar image (`GET /agents/avatars/{name}`) from Amaraki.
    pub async fn fetch_avatar(&self, agent_name: &str) -> Result<(String, Vec<u8>)> {
        let safe_name: String = agent_name
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
            .collect();
        let target = if safe_name.is_empty() {
            "default"
        } else {
            &safe_name
        };
        let url = format!("{}/agents/avatars/{target}", self.base_url);
        let resp = self
            .apply_auth(self.http.get(&url))
            .send()
            .await
            .map_err(|e| IrisError::Persistence(format!("Amaraki avatar {url} failed: {e}")))?;

        if !resp.status().is_success() {
            return Err(IrisError::Persistence(format!(
                "Amaraki avatar {url} returned {}",
                resp.status()
            )));
        }

        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .filter(|ct| ct.starts_with("image/"))
            .unwrap_or("image/png")
            .to_string();

        let bytes = resp.bytes().await.map_err(|e| {
            IrisError::Persistence(format!("Amaraki avatar {url} read failed: {e}"))
        })?;
        if bytes.is_empty() {
            return Err(IrisError::Persistence(format!(
                "Amaraki avatar {url} returned empty body"
            )));
        }
        Ok((content_type, bytes.to_vec()))
    }
}

fn deserialize_null_default<'de, D, T>(deserializer: D) -> std::result::Result<T, D::Error>
where
    T: Default + Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    let opt = Option::deserialize(deserializer)?;
    Ok(opt.unwrap_or_default())
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AmarakiJobIssue {
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub repo: String,
    #[serde(default)]
    pub number: Option<u64>,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub title: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub url: String,
    #[serde(default)]
    pub planned_tokens: Option<u64>,
    #[serde(default)]
    pub planned_tokens_label: Option<String>,
    #[serde(default)]
    pub planned_time: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AmarakiTokenUsage {
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub available: bool,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub total_tokens: u64,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub input_tokens: u64,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub output_tokens: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AmarakiRunningJob {
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub job_id: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub agent_name: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub model: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub channel: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub status: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub started_at: String,
    #[serde(default)]
    pub pod_name: Option<String>,
    #[serde(default)]
    pub issue: Option<AmarakiJobIssue>,
    #[serde(default)]
    pub token_usage: Option<AmarakiTokenUsage>,
}

#[derive(Deserialize)]
struct RawRunningJobsEnvelope {
    #[serde(default)]
    jobs: Vec<AmarakiRunningJob>,
}

#[derive(Deserialize)]
struct RawHitlEnvelope {
    #[serde(default)]
    decisions: Vec<RawHitlDecision>,
    #[serde(default)]
    pending: Vec<RawHitlDecision>,
}

#[derive(Deserialize)]
struct RawHitlDecision {
    id: String,
    #[serde(default)]
    source: String,
    title: String,
    #[serde(default)]
    phase: String,
    #[serde(default)]
    agent_name: String,
    #[serde(default)]
    proposed_plan: String,
    #[serde(default)]
    impact: String,
    #[serde(default)]
    diff_summary: String,
    #[serde(default)]
    target_repo: Option<String>,
    #[serde(default)]
    status: Option<HitlDecisionStatus>,
    #[serde(default)]
    created_at: String,
    #[serde(default)]
    callback_url: Option<String>,
}

pub fn parse_hitl_decisions_json(body: &str, default_source: &str) -> Result<Vec<HitlDecision>> {
    let raw_items: Vec<RawHitlDecision> = if let Ok(list) = serde_json::from_str(body) {
        list
    } else {
        let env: RawHitlEnvelope = serde_json::from_str(body)
            .map_err(|e| IrisError::Persistence(format!("Invalid HITL JSON: {e}")))?;
        if !env.decisions.is_empty() {
            env.decisions
        } else {
            env.pending
        }
    };

    Ok(raw_items
        .into_iter()
        .map(|item| HitlDecision {
            id: item.id,
            source: if item.source.trim().is_empty() {
                default_source.to_string()
            } else {
                item.source
            },
            title: item.title,
            phase: if item.phase.trim().is_empty() {
                "Operations".to_string()
            } else {
                item.phase
            },
            agent_name: item.agent_name,
            proposed_plan: item.proposed_plan,
            impact: item.impact,
            diff_summary: item.diff_summary,
            target_repo: item.target_repo,
            status: item.status.unwrap_or(HitlDecisionStatus::Pending),
            decided_by: None,
            decision_comment: None,
            created_at: if item.created_at.trim().is_empty() {
                Utc::now().to_rfc3339()
            } else {
                item.created_at
            },
            decided_at: None,
            callback_url: item.callback_url,
        })
        .collect())
}

impl Default for AmarakiClient {
    fn default() -> Self {
        Self::from_env()
    }
}

pub fn parse_amaraki_reports_json(body: &str) -> Result<Vec<AgentUpgradeReport>> {
    let env: RawReportsEnvelope = serde_json::from_str(body)
        .map_err(|e| IrisError::Persistence(format!("Invalid Amaraki reports JSON: {e}")))?;

    let raw_items = if !env.reports.is_empty() {
        env.reports
    } else {
        env.recent_executions
    };

    let reports = raw_items
        .into_iter()
        .map(|item| {
            let timestamp_str = item.completed_at.as_deref().unwrap_or(&item.started_at);
            let updated_at_epoch_ms = DateTime::parse_from_rfc3339(timestamp_str)
                .map(|dt| dt.timestamp_millis())
                .unwrap_or_else(|_| Utc::now().timestamp_millis());

            let status = if item.status.trim().is_empty() {
                "running".to_string()
            } else {
                item.status.to_ascii_lowercase()
            };
            let is_real_success = item.is_real_success.unwrap_or_else(|| status != "failed");
            let prompt = if item.prompt.trim().is_empty() {
                item.prompt_preview
            } else {
                item.prompt
            };
            let duration_secs = item.duration_secs.map(|d| d.round().max(0.0) as u64);

            AgentUpgradeReport {
                id: item.id,
                agent_name: item.agent_name,
                model: item.model,
                channel: item.channel,
                prompt,
                status,
                is_real_success,
                summary_note: item.summary_note.unwrap_or_default(),
                report_output: item.report_output.unwrap_or_default(),
                started_at: item.started_at,
                completed_at: item.completed_at,
                duration_secs,
                updated_at_epoch_ms,
            }
        })
        .collect();

    Ok(reports)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_amaraki_reports_envelope() {
        let json = r#"{
            "status": "ok",
            "reports": [
                {
                    "id": "antigravity-pr-updater-1234",
                    "agent_name": "antigravity-pr-updater",
                    "model": "gemini-3.1-pro",
                    "channel": "C0AC8NGNESY",
                    "prompt_preview": "Mets à jour les PR...",
                    "prompt": "Mets à jour les PR des projets JZacharie",
                    "status": "succeeded",
                    "started_at": "2026-11-15T10:00:00Z",
                    "completed_at": "2026-11-15T10:02:30Z",
                    "duration_secs": 150.4,
                    "is_real_success": true,
                    "summary_note": "Mission accomplie avec succès",
                    "report_output": "PR #42 rebasée sur jo3"
                }
            ]
        }"#;

        let reports = parse_amaraki_reports_json(json).unwrap();
        assert_eq!(reports.len(), 1);
        assert_eq!(reports[0].agent_name, "antigravity-pr-updater");
        assert_eq!(reports[0].duration_secs, Some(150));
        assert!(reports[0].is_real_success);
        assert_eq!(reports[0].report_output, "PR #42 rebasée sur jo3");
    }

    #[test]
    fn parses_amaraki_dashboard_stats_fallback() {
        let json = r##"{
            "recent_executions": [
                {
                    "id": "antigravity-dev-99",
                    "agent_name": "antigravity-dev",
                    "model": "gemini-3.1-pro",
                    "channel": "#ai",
                    "prompt_preview": "Dev feature X",
                    "status": "failed",
                    "started_at": "2026-11-15T11:00:00Z"
                }
            ]
        }"##;

        let reports = parse_amaraki_reports_json(json).unwrap();
        assert_eq!(reports.len(), 1);
        assert_eq!(reports[0].id, "antigravity-dev-99");
        assert!(!reports[0].is_real_success);
        assert_eq!(reports[0].prompt, "Dev feature X");
    }

    #[test]
    fn from_env_has_no_hardcoded_default_credentials() {
        let client = AmarakiClient::from_env();
        assert_ne!(client.user.as_deref(), Some("admin"));
        assert_ne!(client.password.as_deref(), Some("section9"));
    }

    #[test]
    fn parses_hitl_decisions_envelope() {
        let json = r#"{
            "decisions": [
                {
                    "id": "hitl-42",
                    "title": "Scale worker pool",
                    "phase": "Inception",
                    "agent_name": "agent-k8s-diagnostician",
                    "proposed_plan": "Increase replicas from 2 to 4",
                    "impact": "+512Mi RAM",
                    "diff_summary": "replicas: 2 -> 4",
                    "target_repo": "JZacharie/Kusanagi"
                }
            ]
        }"#;
        let items = parse_hitl_decisions_json(json, "amaraki").unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].id, "hitl-42");
        assert_eq!(items[0].source, "amaraki");
        assert_eq!(items[0].status, HitlDecisionStatus::Pending);
    }
}
