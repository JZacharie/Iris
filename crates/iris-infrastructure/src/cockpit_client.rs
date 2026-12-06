use std::time::Duration;

use chrono::{DateTime, Utc};
use iris_core::{AgentUpgradeReport, IrisError, Result};
use serde::{Deserialize, Serialize};

use crate::amaraki_client::{AmarakiClient, AmarakiRunningJob};

pub const DEFAULT_JIRA_PR_VALIDATOR_URL: &str =
    "http://jira-pr-validator.jira-pr-validator.svc.cluster.local";
pub const PUBLIC_COCKPIT_URL: &str = "https://jira-prs.p.zacharie.org/";

const MAX_OVERVIEW_PRS: usize = 15;
const MAX_OVERVIEW_PIPELINES: usize = 12;
const MAX_OVERVIEW_EVENTS: usize = 12;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CockpitPrLabel {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub color: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CockpitPrItem {
    #[serde(default)]
    pub number: u64,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub repo: String,
    #[serde(default)]
    pub name_with_owner: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub author_avatar: String,
    #[serde(default)]
    pub is_bot: bool,
    #[serde(default)]
    pub is_draft: bool,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub labels: Vec<CockpitPrLabel>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CockpitPrsSection {
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub total: usize,
    pub human: usize,
    pub bot: usize,
    pub draft: usize,
    pub items: Vec<CockpitPrItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CockpitAgentIssue {
    pub repo: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub number: Option<u64>,
    pub title: String,
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub planned_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub planned_tokens_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub planned_time: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CockpitAgentTokens {
    pub available: bool,
    pub total_tokens: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CockpitAgentItem {
    pub job_id: String,
    pub agent_name: String,
    pub avatar_url: String,
    pub model: String,
    pub status: String,
    pub started_at: String,
    pub elapsed_secs: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub issue: Option<CockpitAgentIssue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tokens: Option<CockpitAgentTokens>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CockpitAgentsSection {
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub running_count: usize,
    pub items: Vec<CockpitAgentItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CockpitPipelineItem {
    #[serde(default)]
    pub id: u64,
    #[serde(default)]
    pub repo: String,
    #[serde(default)]
    pub name_with_owner: String,
    #[serde(default)]
    pub workflow_name: String,
    #[serde(default)]
    pub display_title: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub conclusion: Option<String>,
    #[serde(default)]
    pub head_branch: String,
    #[serde(default)]
    pub html_url: String,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub actor: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CockpitPipelinesSection {
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub repos_checked: usize,
    pub active_count: usize,
    pub running_count: usize,
    pub queued_count: usize,
    pub failed_recent_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checked_at: Option<String>,
    pub runs: Vec<CockpitPipelineItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CockpitEventItem {
    pub kind: String,
    pub icon: String,
    pub title: String,
    pub subtitle: String,
    pub status: String,
    pub timestamp: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CockpitOverview {
    pub read_only: bool,
    pub cockpit_url: String,
    pub fetched_at: String,
    pub prs: CockpitPrsSection,
    pub agents: CockpitAgentsSection,
    pub pipelines: CockpitPipelinesSection,
    pub recent_events: Vec<CockpitEventItem>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPrsResponse {
    #[serde(default)]
    total_count: Option<usize>,
    #[serde(default)]
    prs: Vec<CockpitPrItem>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPipelinesResponse {
    #[serde(default)]
    repos_checked: usize,
    #[serde(default)]
    active_count: usize,
    #[serde(default)]
    running_count: usize,
    #[serde(default)]
    queued_count: usize,
    #[serde(default)]
    failed_recent_count: usize,
    #[serde(default)]
    checked_at: Option<String>,
    #[serde(default)]
    runs: Vec<CockpitPipelineItem>,
}

pub struct JiraPrValidatorClient {
    base_url: String,
    http: reqwest::Client,
}

impl JiraPrValidatorClient {
    pub fn with_base_url(base_url: impl Into<String>) -> Self {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(6))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            base_url: base_url.into().trim().trim_end_matches('/').to_string(),
            http,
        }
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    async fn fetch_prs(&self) -> Result<RawPrsResponse> {
        let url = format!("{}/api/prs", self.base_url);
        let resp =
            self.http.get(&url).send().await.map_err(|e| {
                IrisError::Persistence(format!("jira-pr-validator {url} failed: {e}"))
            })?;

        if !resp.status().is_success() {
            return Err(IrisError::Persistence(format!(
                "jira-pr-validator {url} returned {}",
                resp.status()
            )));
        }

        resp.json::<RawPrsResponse>().await.map_err(|e| {
            IrisError::Persistence(format!("jira-pr-validator {url} invalid JSON: {e}"))
        })
    }

    async fn fetch_pipelines(&self) -> Result<RawPipelinesResponse> {
        let url = format!("{}/api/pipelines", self.base_url);
        let resp =
            self.http.get(&url).send().await.map_err(|e| {
                IrisError::Persistence(format!("jira-pr-validator {url} failed: {e}"))
            })?;

        if !resp.status().is_success() {
            return Err(IrisError::Persistence(format!(
                "jira-pr-validator {url} returned {}",
                resp.status()
            )));
        }

        resp.json::<RawPipelinesResponse>().await.map_err(|e| {
            IrisError::Persistence(format!("jira-pr-validator {url} invalid JSON: {e}"))
        })
    }

    /// Aggregates read-only Cockpit data from jira-pr-validator and Amaraki,
    /// degrading gracefully if any upstream service is unavailable.
    pub async fn fetch_overview(
        &self,
        amaraki: &AmarakiClient,
        recent_reports: &[AgentUpgradeReport],
    ) -> CockpitOverview {
        let (prs_res, pipelines_res, jobs_res) = tokio::join!(
            self.fetch_prs(),
            self.fetch_pipelines(),
            amaraki.fetch_running_jobs()
        );

        let prs = match prs_res {
            Ok(raw) => {
                let total = raw.total_count.unwrap_or(raw.prs.len());
                let human = raw.prs.iter().filter(|p| !p.is_bot).count();
                let bot = raw.prs.iter().filter(|p| p.is_bot).count();
                let draft = raw.prs.iter().filter(|p| p.is_draft).count();
                CockpitPrsSection {
                    available: true,
                    error: None,
                    total,
                    human,
                    bot,
                    draft,
                    items: raw.prs.into_iter().take(MAX_OVERVIEW_PRS).collect(),
                }
            }
            Err(err) => CockpitPrsSection {
                available: false,
                error: Some(err.to_string()),
                ..Default::default()
            },
        };

        let pipelines = match pipelines_res {
            Ok(raw) => CockpitPipelinesSection {
                available: true,
                error: None,
                repos_checked: raw.repos_checked,
                active_count: raw.active_count,
                running_count: raw.running_count,
                queued_count: raw.queued_count,
                failed_recent_count: raw.failed_recent_count,
                checked_at: raw.checked_at,
                runs: raw.runs.into_iter().take(MAX_OVERVIEW_PIPELINES).collect(),
            },
            Err(err) => CockpitPipelinesSection {
                available: false,
                error: Some(err.to_string()),
                ..Default::default()
            },
        };

        let now = Utc::now();
        let agents = match jobs_res {
            Ok(jobs) => {
                let items: Vec<CockpitAgentItem> = jobs
                    .into_iter()
                    .map(|job| map_running_job(job, now))
                    .collect();
                CockpitAgentsSection {
                    available: true,
                    error: None,
                    running_count: items.len(),
                    items,
                }
            }
            Err(err) => CockpitAgentsSection {
                available: false,
                error: Some(err.to_string()),
                ..Default::default()
            },
        };

        let recent_events = build_recent_events(recent_reports, &pipelines.runs);

        CockpitOverview {
            read_only: true,
            cockpit_url: PUBLIC_COCKPIT_URL.to_string(),
            fetched_at: now.to_rfc3339(),
            prs,
            agents,
            pipelines,
            recent_events,
        }
    }
}

fn sanitize_avatar_slug(agent_name: &str) -> String {
    let cleaned: String = agent_name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        .collect();
    if cleaned.is_empty() {
        "default".to_string()
    } else {
        cleaned
    }
}

fn map_running_job(job: AmarakiRunningJob, now: DateTime<Utc>) -> CockpitAgentItem {
    let elapsed_secs = DateTime::parse_from_rfc3339(&job.started_at)
        .map(|dt| (now - dt.with_timezone(&Utc)).num_seconds().max(0) as u64)
        .unwrap_or(0);

    let agent_name = if job.agent_name.trim().is_empty() {
        "agent".to_string()
    } else {
        job.agent_name
    };
    let avatar_url = format!(
        "/api/cockpit/agents/avatars/{}",
        sanitize_avatar_slug(&agent_name)
    );

    let issue = job.issue.map(|iss| CockpitAgentIssue {
        repo: iss.repo,
        number: iss.number,
        title: iss.title,
        url: iss.url,
        planned_tokens: iss.planned_tokens,
        planned_tokens_label: iss.planned_tokens_label,
        planned_time: iss.planned_time,
    });

    let tokens = job.token_usage.map(|tu| CockpitAgentTokens {
        available: tu.available,
        total_tokens: tu.total_tokens,
        input_tokens: tu.input_tokens,
        output_tokens: tu.output_tokens,
    });

    CockpitAgentItem {
        job_id: job.job_id,
        agent_name,
        avatar_url,
        model: job.model,
        status: if job.status.trim().is_empty() {
            "running".to_string()
        } else {
            job.status
        },
        started_at: job.started_at,
        elapsed_secs,
        issue,
        tokens,
    }
}

fn build_recent_events(
    reports: &[AgentUpgradeReport],
    runs: &[CockpitPipelineItem],
) -> Vec<CockpitEventItem> {
    let mut events = Vec::new();

    for r in reports.iter().take(8) {
        let (icon, status) = if r.status == "running" {
            ("⏳", "running")
        } else if r.status == "failed" || (r.status == "succeeded" && !r.is_real_success) {
            ("⚠️", "warning")
        } else {
            ("✅", "succeeded")
        };
        let ts = r
            .completed_at
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| r.started_at.clone());
        let subtitle = if !r.summary_note.is_empty() {
            r.summary_note.clone()
        } else {
            r.prompt.clone()
        };
        events.push(CockpitEventItem {
            kind: "agent".to_string(),
            icon: icon.to_string(),
            title: r.agent_name.clone(),
            subtitle: subtitle.chars().take(120).collect(),
            status: status.to_string(),
            timestamp: ts,
            url: None,
            agent_name: Some(r.agent_name.clone()),
        });
    }

    for run in runs.iter().take(6) {
        let (icon, status) = match (run.status.as_str(), run.conclusion.as_deref()) {
            ("in_progress", _) => ("🔄", "running"),
            ("queued" | "waiting" | "pending", _) => ("🕒", "queued"),
            ("completed", Some("success")) => ("✅", "success"),
            ("completed", Some("failure")) => ("❌", "failure"),
            ("completed", Some("cancelled")) => ("⚪", "cancelled"),
            _ => ("⚙️", run.status.as_str()),
        };
        events.push(CockpitEventItem {
            kind: "pipeline".to_string(),
            icon: icon.to_string(),
            title: format!("{} • {}", run.repo, run.workflow_name),
            subtitle: run.display_title.chars().take(120).collect(),
            status: status.to_string(),
            timestamp: run.updated_at.clone(),
            url: (!run.html_url.is_empty()).then(|| run.html_url.clone()),
            agent_name: None,
        });
    }

    events.sort_by(|a, b| b.timestamp.cmp(&a.timestamp));
    events.truncate(MAX_OVERVIEW_EVENTS);
    events
}
