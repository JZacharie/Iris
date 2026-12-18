use std::collections::{BTreeMap, HashMap};
use std::time::Duration;

use chrono::{DateTime, Utc};
use iris_core::{
    AgentUpgradeReport, ArcRunnerPodSummary, GitHubPrSummary, IrisError, Result, RunnerJobSummary,
    RunnerLogSummary, RunnerOptimizationHint, RunnerRunItem, RunnerStepSummary,
    RunnerWorkflowMetric, RunnersOverview,
};
use serde::Deserialize;
use tracing::{debug, warn};

#[derive(Deserialize)]
struct GitHubPull {
    number: u64,
    title: String,
    html_url: String,
    user: Option<GitHubUser>,
    #[serde(default)]
    labels: Vec<GitHubLabel>,
}

#[derive(Deserialize)]
struct GitHubUser {
    login: String,
}

#[derive(Deserialize)]
struct GitHubLabel {
    name: String,
}

#[derive(Deserialize)]
struct GitHubWorkflowRunsResponse {
    #[serde(default)]
    workflow_runs: Vec<GitHubWorkflowRun>,
}

#[derive(Deserialize)]
struct GitHubWorkflowRun {
    id: u64,
    #[serde(default)]
    name: String,
    #[serde(default)]
    display_title: String,
    #[serde(default)]
    event: String,
    #[serde(default)]
    status: String,
    conclusion: Option<String>,
    #[serde(default)]
    head_branch: String,
    #[serde(default)]
    html_url: String,
    created_at: Option<String>,
    run_started_at: Option<String>,
    updated_at: Option<String>,
    actor: Option<GitHubUser>,
    triggering_actor: Option<GitHubUser>,
}

#[derive(Deserialize)]
struct GitHubJobsResponse {
    #[serde(default)]
    jobs: Vec<GitHubJob>,
}

#[derive(Deserialize)]
struct GitHubJob {
    id: u64,
    #[serde(default)]
    name: String,
    #[serde(default)]
    status: String,
    conclusion: Option<String>,
    runner_name: Option<String>,
    #[serde(default)]
    labels: Vec<String>,
    started_at: Option<String>,
    completed_at: Option<String>,
    #[serde(default)]
    steps: Vec<GitHubJobStep>,
}

#[derive(Deserialize)]
struct GitHubJobStep {
    number: u32,
    #[serde(default)]
    name: String,
    #[serde(default)]
    status: String,
    conclusion: Option<String>,
    started_at: Option<String>,
    completed_at: Option<String>,
}

pub struct GitHubClient {
    http: reqwest::Client,
    token: Option<String>,
}

impl GitHubClient {
    pub fn new() -> Self {
        let http = reqwest::Client::builder()
            .user_agent("iris-server/1.0")
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        let token = std::env::var("GITHUB_TOKEN")
            .or_else(|_| std::env::var("IRIS_GITHUB_TOKEN"))
            .or_else(|_| std::env::var("GH_TOKEN"))
            .ok()
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty());
        Self { http, token }
    }

    pub async fn fetch_open_prs(&self, repos: &[String]) -> Vec<GitHubPrSummary> {
        let mut all_prs = Vec::new();
        for repo in repos {
            let repo = repo.trim();
            if repo.is_empty() || !repo.contains('/') {
                continue;
            }
            match self.fetch_repo_prs(repo).await {
                Ok(mut prs) => all_prs.append(&mut prs),
                Err(err) => {
                    if self.token.is_none() && err.to_string().contains("404") {
                        debug!(%err, repo, "Skipping private GitHub repo (no GITHUB_TOKEN configured)");
                    } else {
                        warn!(%err, repo, "Failed to fetch GitHub open PRs");
                    }
                }
            }
        }
        all_prs
    }

    async fn fetch_repo_prs(&self, repo: &str) -> Result<Vec<GitHubPrSummary>> {
        let url = format!("https://api.github.com/repos/{repo}/pulls?state=open&per_page=10");
        let mut req = self
            .http
            .get(&url)
            .header("Accept", "application/vnd.github+json");
        if let Some(ref token) = self.token {
            req = req.bearer_auth(token);
        }

        let resp = req.send().await.map_err(|e| {
            IrisError::Persistence(format!("github request failed for {repo}: {e}"))
        })?;

        if !resp.status().is_success() {
            return Err(IrisError::Persistence(format!(
                "github API for {repo} returned status {}",
                resp.status()
            )));
        }

        let body = resp
            .text()
            .await
            .map_err(|e| IrisError::Persistence(format!("github body error for {repo}: {e}")))?;

        parse_prs_json(repo, &body)
    }

    pub fn has_token(&self) -> bool {
        self.token.is_some()
    }

    async fn get_github_text(&self, url: &str) -> Result<String> {
        let mut req = self
            .http
            .get(url)
            .header("Accept", "application/vnd.github+json");
        if let Some(ref token) = self.token {
            req = req.bearer_auth(token);
        }

        let resp = req
            .send()
            .await
            .map_err(|e| IrisError::Persistence(format!("github request failed ({url}): {e}")))?;

        if !resp.status().is_success() {
            return Err(IrisError::Persistence(format!(
                "github API ({url}) returned status {}",
                resp.status()
            )));
        }

        resp.text()
            .await
            .map_err(|e| IrisError::Persistence(format!("github body error ({url}): {e}")))
    }

    /// Fetches GitHub Actions workflow runs and jobs across the configured repositories,
    /// correlating ARC runner execution timings, triggering agents, and DevOps optimization hints.
    pub async fn fetch_runners_overview(
        &self,
        repos: &[String],
        agent_reports: &[AgentUpgradeReport],
        arc_pods: Vec<ArcRunnerPodSummary>,
    ) -> RunnersOverview {
        let now_rfc3339 = Utc::now().to_rfc3339();
        let mut target_repos: Vec<String> = repos
            .iter()
            .map(|r| r.trim().to_string())
            .filter(|r| !r.is_empty() && r.contains('/'))
            .collect();
        for extra in ["JZacharie/Amaraki", "JZacharie/helmscharts"] {
            if !target_repos.iter().any(|r| r.eq_ignore_ascii_case(extra)) {
                target_repos.push(extra.to_string());
            }
        }

        let mut all_runs: Vec<RunnerRunItem> = Vec::new();
        let mut errors: Vec<String> = Vec::new();

        for repo in &target_repos {
            let runs_url = format!("https://api.github.com/repos/{repo}/actions/runs?per_page=12");
            let body = match self.get_github_text(&runs_url).await {
                Ok(b) => b,
                Err(err) => {
                    let msg = err.to_string();
                    if self.token.is_none() && msg.contains("404") {
                        debug!(repo, "Skipping private repo without GITHUB_TOKEN");
                    } else {
                        warn!(%err, repo, "Failed to fetch workflow runs");
                        errors.push(format!("{repo}: {msg}"));
                    }
                    continue;
                }
            };

            let raw_runs = match parse_workflow_runs_json(&body) {
                Ok(r) => r,
                Err(err) => {
                    errors.push(format!("{repo}: {err}"));
                    continue;
                }
            };

            for raw_run in raw_runs.into_iter().take(8) {
                let jobs_url = format!(
                    "https://api.github.com/repos/{repo}/actions/runs/{}/jobs?per_page=20",
                    raw_run.id
                );
                let jobs = match self.get_github_text(&jobs_url).await {
                    Ok(jobs_body) => {
                        parse_jobs_json(&jobs_body, raw_run.run_started_at.as_deref(), &now_rfc3339)
                            .unwrap_or_default()
                    }
                    Err(err) => {
                        debug!(%err, repo, run_id = raw_run.id, "Failed to fetch run jobs");
                        Vec::new()
                    }
                };

                all_runs.push(build_runner_run_item(
                    repo,
                    raw_run,
                    jobs,
                    agent_reports,
                    &now_rfc3339,
                ));
            }
        }

        all_runs.sort_by(|a, b| b.created_at.cmp(&a.created_at));

        let total_runs = all_runs.len();
        let running_count = all_runs
            .iter()
            .filter(|r| r.status == "in_progress")
            .count();
        let queued_count = all_runs.iter().filter(|r| r.status == "queued").count();
        let success_count = all_runs
            .iter()
            .filter(|r| r.conclusion.as_deref() == Some("success"))
            .count();
        let failure_count = all_runs
            .iter()
            .filter(|r| r.conclusion.as_deref() == Some("failure"))
            .count();
        let self_hosted_count = all_runs.iter().filter(|r| r.is_self_hosted_jo3).count();
        let upgrade_bot_count = all_runs.iter().filter(|r| r.is_upgrade_or_bot).count();

        let queue_samples: Vec<u64> = all_runs.iter().filter_map(|r| r.queue_seconds).collect();
        let avg_queue_seconds = if queue_samples.is_empty() {
            0
        } else {
            queue_samples.iter().sum::<u64>() / queue_samples.len() as u64
        };

        let exec_samples: Vec<u64> = all_runs.iter().filter_map(|r| r.exec_seconds).collect();
        let total_exec_seconds: u64 = exec_samples.iter().sum();
        let avg_exec_seconds = if exec_samples.is_empty() {
            0
        } else {
            total_exec_seconds / exec_samples.len() as u64
        };

        let workflow_metrics = build_workflow_metrics(&all_runs);
        let optimizations = build_optimization_hints(
            &all_runs,
            &workflow_metrics,
            avg_queue_seconds,
            upgrade_bot_count,
            failure_count,
        );

        RunnersOverview {
            available: total_runs > 0 || errors.is_empty(),
            error: if errors.is_empty() {
                None
            } else {
                Some(errors.join(" | "))
            },
            token_configured: self.has_token(),
            repos_checked: target_repos,
            total_runs,
            running_count,
            queued_count,
            success_count,
            failure_count,
            self_hosted_count,
            upgrade_bot_count,
            avg_queue_seconds,
            avg_exec_seconds,
            total_exec_minutes: total_exec_seconds / 60,
            fetched_at: now_rfc3339,
            runs: all_runs,
            workflow_metrics,
            optimizations,
            arc_pods,
        }
    }

    /// Fetches and summarizes the log tail & error highlights for a specific job.
    pub async fn fetch_job_log_summary(&self, repo: &str, job_id: u64) -> RunnerLogSummary {
        let url = format!("https://api.github.com/repos/{repo}/actions/jobs/{job_id}/logs");
        match self.get_github_text(&url).await {
            Ok(raw) => {
                let (highlights, tail_lines) = extract_log_highlights(&raw);
                RunnerLogSummary {
                    repo: repo.to_string(),
                    job_id,
                    available: true,
                    error: None,
                    highlights,
                    tail_lines,
                }
            }
            Err(err) => {
                let msg = if !self.has_token() {
                    "GITHUB_TOKEN non configuré sur Iris (logs GitHub Actions protégés)".to_string()
                } else {
                    err.to_string()
                };
                RunnerLogSummary {
                    repo: repo.to_string(),
                    job_id,
                    available: false,
                    error: Some(msg),
                    highlights: Vec::new(),
                    tail_lines: Vec::new(),
                }
            }
        }
    }
}

impl Default for GitHubClient {
    fn default() -> Self {
        Self::new()
    }
}

pub fn parse_prs_json(repo: &str, body: &str) -> Result<Vec<GitHubPrSummary>> {
    let pulls: Vec<GitHubPull> = serde_json::from_str(body)
        .map_err(|e| IrisError::Persistence(format!("invalid github PRs JSON: {e}")))?;

    Ok(pulls
        .into_iter()
        .map(|pr| {
            let author = pr
                .user
                .map(|u| u.login)
                .unwrap_or_else(|| "unknown".to_string());
            let author_lower = author.to_ascii_lowercase();
            let title_lower = pr.title.to_ascii_lowercase();
            let has_dep_label = pr.labels.iter().any(|l| {
                let name = l.name.to_ascii_lowercase();
                name.contains("dependenc") || name.contains("renovate")
            });
            let is_dependency_update = author_lower.contains("renovate")
                || author_lower.contains("dependabot")
                || has_dep_label
                || title_lower.starts_with("chore(deps)")
                || title_lower.starts_with("build(deps)")
                || title_lower.starts_with("update dependency");

            GitHubPrSummary {
                repo: repo.to_string(),
                number: pr.number,
                title: pr.title,
                author,
                url: pr.html_url,
                is_dependency_update,
            }
        })
        .collect())
}

fn parse_workflow_runs_json(body: &str) -> Result<Vec<GitHubWorkflowRun>> {
    let parsed: GitHubWorkflowRunsResponse = serde_json::from_str(body)
        .map_err(|e| IrisError::Persistence(format!("invalid github runs JSON: {e}")))?;
    Ok(parsed.workflow_runs)
}

fn diff_seconds(start: Option<&str>, end: Option<&str>) -> Option<u64> {
    let s = DateTime::parse_from_rfc3339(start?).ok()?;
    let e = DateTime::parse_from_rfc3339(end?).ok()?;
    let secs = (e - s).num_seconds();
    Some(secs.max(0) as u64)
}

fn is_jo3_runner(runner_name: Option<&str>, labels: &[String]) -> bool {
    let label_match = labels.iter().any(|l| {
        let low = l.to_ascii_lowercase();
        low.contains("jo3-runner")
            || low.contains("amaraki-runner")
            || low.contains("pylos-runner")
            || low.contains("kusanagi-runner")
            || low.contains("helmscharts-runner")
            || low == "self-hosted"
    });
    let name_match = runner_name.is_some_and(|n| {
        let low = n.to_ascii_lowercase();
        low.contains("jo3-runner")
            || low.contains("amaraki-runner")
            || low.contains("pylos-runner")
            || low.contains("kusanagi-runner")
            || low.contains("helmscharts-runner")
    });
    label_match || name_match
}

fn parse_jobs_json(
    body: &str,
    run_started_at: Option<&str>,
    now_rfc3339: &str,
) -> Result<Vec<RunnerJobSummary>> {
    let parsed: GitHubJobsResponse = serde_json::from_str(body)
        .map_err(|e| IrisError::Persistence(format!("invalid github jobs JSON: {e}")))?;

    Ok(parsed
        .jobs
        .into_iter()
        .map(|job| {
            let is_self_hosted_jo3 = is_jo3_runner(job.runner_name.as_deref(), &job.labels);
            let queue_seconds = diff_seconds(run_started_at, job.started_at.as_deref());
            let end_ref = job
                .completed_at
                .as_deref()
                .or(if job.status == "in_progress" {
                    Some(now_rfc3339)
                } else {
                    None
                });
            let duration_seconds = diff_seconds(job.started_at.as_deref(), end_ref);

            let mut failed_step: Option<String> = None;
            let steps: Vec<RunnerStepSummary> = job
                .steps
                .into_iter()
                .map(|st| {
                    if failed_step.is_none() && st.conclusion.as_deref() == Some("failure") {
                        failed_step = Some(st.name.clone());
                    }
                    let st_dur = diff_seconds(st.started_at.as_deref(), st.completed_at.as_deref());
                    RunnerStepSummary {
                        number: st.number,
                        name: st.name,
                        status: st.status,
                        conclusion: st.conclusion,
                        duration_seconds: st_dur,
                    }
                })
                .collect();

            RunnerJobSummary {
                id: job.id,
                name: job.name,
                status: job.status,
                conclusion: job.conclusion,
                runner_name: job.runner_name,
                labels: job.labels,
                is_self_hosted_jo3,
                started_at: job.started_at,
                completed_at: job.completed_at,
                queue_seconds,
                duration_seconds,
                steps,
                failed_step,
            }
        })
        .collect())
}

fn resolve_trigger_agent(
    actor: &str,
    triggering_actor: Option<&str>,
    display_title: &str,
    head_branch: &str,
    event: &str,
    agent_reports: &[AgentUpgradeReport],
) -> (String, bool) {
    let actor_low = actor.to_ascii_lowercase();
    let trig_low = triggering_actor.unwrap_or_default().to_ascii_lowercase();
    let title_low = display_title.to_ascii_lowercase();
    let branch_low = head_branch.to_ascii_lowercase();

    if actor_low.contains("renovate") || trig_low.contains("renovate") {
        return ("renovate[bot]".to_string(), true);
    }
    if actor_low.contains("dependabot") || trig_low.contains("dependabot") {
        return ("dependabot[bot]".to_string(), true);
    }

    for rep in agent_reports {
        let prompt_match = !rep.prompt.is_empty()
            && title_low.contains(
                &rep.prompt
                    .to_ascii_lowercase()
                    .chars()
                    .take(18)
                    .collect::<String>(),
            );
        let summary_match = !rep.summary_note.is_empty()
            && title_low.contains(
                &rep.summary_note
                    .to_ascii_lowercase()
                    .chars()
                    .take(18)
                    .collect::<String>(),
            );
        if prompt_match || summary_match {
            return (rep.agent_name.clone(), true);
        }
    }

    if title_low.starts_with("chore(deps)")
        || title_low.starts_with("build(deps)")
        || title_low.starts_with("fix(deps)")
        || branch_low.starts_with("renovate/")
        || branch_low.starts_with("dependabot/")
    {
        return ("renovate / deps-bot".to_string(), true);
    }

    if actor_low.contains("[bot]") {
        return (actor.to_string(), true);
    }
    if event == "schedule" {
        return ("Cron / Schedule".to_string(), false);
    }
    if branch_low.starts_with("feat/") || branch_low.starts_with("fix/") {
        return (format!("{actor} (PR/Agent)"), false);
    }

    (actor.to_string(), false)
}

fn build_runner_run_item(
    repo: &str,
    run: GitHubWorkflowRun,
    jobs: Vec<RunnerJobSummary>,
    agent_reports: &[AgentUpgradeReport],
    now_rfc3339: &str,
) -> RunnerRunItem {
    let short_repo = repo.split('/').nth(1).unwrap_or(repo).to_string();
    let actor = run
        .actor
        .map(|u| u.login)
        .unwrap_or_else(|| "unknown".to_string());
    let triggering_actor = run.triggering_actor.map(|u| u.login);

    let (resolved_agent, is_upgrade_or_bot) = resolve_trigger_agent(
        &actor,
        triggering_actor.as_deref(),
        &run.display_title,
        &run.head_branch,
        &run.event,
        agent_reports,
    );

    let is_self_hosted_jo3 = jobs.iter().any(|j| j.is_self_hosted_jo3);
    let mut runner_names: Vec<String> = jobs.iter().filter_map(|j| j.runner_name.clone()).collect();
    runner_names.sort();
    runner_names.dedup();

    let queue_seconds = jobs.iter().filter_map(|j| j.queue_seconds).min();
    let exec_seconds = if jobs.is_empty() {
        diff_seconds(run.run_started_at.as_deref(), run.updated_at.as_deref())
    } else {
        Some(jobs.iter().filter_map(|j| j.duration_seconds).sum())
    };
    let end_ref = if run.status == "completed" {
        run.updated_at.as_deref()
    } else {
        Some(now_rfc3339)
    };
    let total_seconds = diff_seconds(
        run.created_at.as_deref().or(run.run_started_at.as_deref()),
        end_ref,
    );

    let log_summary = if let Some(failed_job) = jobs
        .iter()
        .find(|j| j.conclusion.as_deref() == Some("failure"))
    {
        if let Some(ref step) = failed_job.failed_step {
            format!("❌ Échec à l'étape « {step} » ({})", failed_job.name)
        } else {
            format!("❌ Échec sur {}", failed_job.name)
        }
    } else if run.conclusion.as_deref() == Some("failure") {
        "❌ Échec du workflow (voir logs GitHub)".to_string()
    } else if run.conclusion.as_deref() == Some("cancelled") {
        "⏹️ Annulé".to_string()
    } else if run.status == "in_progress" {
        let active_step = jobs
            .iter()
            .flat_map(|j| j.steps.iter())
            .find(|s| s.status == "in_progress")
            .map(|s| s.name.as_str())
            .unwrap_or("Exécution en cours");
        format!("🔄 En cours : {active_step}")
    } else if run.status == "queued" {
        "🕒 En file d'attente (démarrage pod ARC)".to_string()
    } else {
        let step_count: usize = jobs.iter().map(|j| j.steps.len()).sum();
        let exec_s = exec_seconds.unwrap_or(0);
        if step_count > 0 {
            format!("✅ OK ({step_count} étapes en {exec_s}s)")
        } else {
            format!("✅ OK ({exec_s}s)")
        }
    };

    RunnerRunItem {
        id: run.id,
        repo: short_repo,
        name_with_owner: repo.to_string(),
        workflow_name: if run.name.is_empty() {
            "Workflow".to_string()
        } else {
            run.name
        },
        display_title: run.display_title,
        event: run.event,
        status: run.status,
        conclusion: run.conclusion,
        head_branch: run.head_branch,
        actor,
        triggering_actor,
        resolved_agent,
        is_upgrade_or_bot,
        is_self_hosted_jo3,
        runner_names,
        created_at: run.created_at,
        run_started_at: run.run_started_at,
        updated_at: run.updated_at,
        queue_seconds,
        exec_seconds,
        total_seconds,
        html_url: run.html_url,
        log_summary,
        jobs,
    }
}

fn build_workflow_metrics(runs: &[RunnerRunItem]) -> Vec<RunnerWorkflowMetric> {
    let mut grouped: BTreeMap<(String, String), Vec<&RunnerRunItem>> = BTreeMap::new();
    for r in runs {
        grouped
            .entry((r.repo.clone(), r.workflow_name.clone()))
            .or_default()
            .push(r);
    }

    let mut metrics: Vec<RunnerWorkflowMetric> = grouped
        .into_iter()
        .map(|((repo, workflow_name), items)| {
            let total_runs = items.len();
            let success_count = items
                .iter()
                .filter(|r| r.conclusion.as_deref() == Some("success"))
                .count();
            let failure_count = items
                .iter()
                .filter(|r| r.conclusion.as_deref() == Some("failure"))
                .count();
            let upgrade_bot_runs = items.iter().filter(|r| r.is_upgrade_or_bot).count();
            let self_hosted_runs = items.iter().filter(|r| r.is_self_hosted_jo3).count();

            let q_vals: Vec<u64> = items.iter().filter_map(|r| r.queue_seconds).collect();
            let avg_queue_seconds = if q_vals.is_empty() {
                0
            } else {
                q_vals.iter().sum::<u64>() / q_vals.len() as u64
            };

            let e_vals: Vec<u64> = items.iter().filter_map(|r| r.exec_seconds).collect();
            let total_exec_seconds: u64 = e_vals.iter().sum();
            let avg_exec_seconds = if e_vals.is_empty() {
                0
            } else {
                total_exec_seconds / e_vals.len() as u64
            };

            let wf_low = workflow_name.to_ascii_lowercase();
            let is_audit_or_status = wf_low.contains("audit")
                || wf_low.contains("status")
                || wf_low.contains("sit")
                || wf_low.contains("label");
            let batch_candidate = upgrade_bot_runs >= 2 || (is_audit_or_status && total_runs >= 2);

            let recommendation = if avg_queue_seconds > avg_exec_seconds && avg_queue_seconds >= 30
            {
                "Cold-start > exec : pré-construire l'image runner ou regrouper en batch"
                    .to_string()
            } else if is_audit_or_status && upgrade_bot_runs >= 2 {
                "Passer en batch cron (schedule) + paths-ignore sur chore(deps)".to_string()
            } else if upgrade_bot_runs >= 2 {
                "Ajouter paths-ignore / bypass sur upgrades bots (Renovate)".to_string()
            } else if failure_count > 0 {
                "Vérifier les échecs récents avant automatisation".to_string()
            } else {
                "Conserver sur push/PR".to_string()
            };

            RunnerWorkflowMetric {
                repo,
                workflow_name,
                total_runs,
                success_count,
                failure_count,
                upgrade_bot_runs,
                avg_queue_seconds,
                avg_exec_seconds,
                total_exec_seconds,
                self_hosted_runs,
                batch_candidate,
                recommendation,
            }
        })
        .collect();

    metrics.sort_by_key(|a| std::cmp::Reverse(a.total_exec_seconds));
    metrics
}

fn build_optimization_hints(
    runs: &[RunnerRunItem],
    workflow_metrics: &[RunnerWorkflowMetric],
    avg_queue_seconds: u64,
    upgrade_bot_count: usize,
    failure_count: usize,
) -> Vec<RunnerOptimizationHint> {
    let mut hints = Vec::new();

    if avg_queue_seconds >= 25 {
        hints.push(RunnerOptimizationHint {
            id: "opt-cold-start".to_string(),
            severity: "warn".to_string(),
            category: "Runner ARC".to_string(),
            title: format!("Cold-start moyen élevé ({avg_queue_seconds}s par job)"),
            detail: "Les pods ARC éphémères (minRunners: 0) installent build-essential/cmake via apt-get à chaque job. Pré-builder une image custom GHCR ou passer minRunners: 1 sur jo3-runner.".to_string(),
            estimated_savings: format!("~{}s / job", avg_queue_seconds.saturating_sub(5)),
        });
    }

    if upgrade_bot_count > 0 && !runs.is_empty() {
        let pct = (upgrade_bot_count * 100) / runs.len();
        let batch_wfs = workflow_metrics
            .iter()
            .filter(|w| w.batch_candidate)
            .count();
        hints.push(RunnerOptimizationHint {
            id: "opt-batch-upgrades".to_string(),
            severity: if pct >= 40 { "warn" } else { "info" }.to_string(),
            category: "Batch & Bypass".to_string(),
            title: format!("{upgrade_bot_count}/{} runs ({pct}%) déclenchés par upgrades/bots", runs.len()),
            detail: format!("{batch_wfs} workflow(s) peuvent être basculés en mode batch (schedule cron nocturne) ou bypassés via paths-ignore / Renovate groupName + automerge."),
            estimated_savings: format!("-{pct}% d'exécutions à la volée"),
        });
    }

    // Check duplicate titles (multiple workflows triggered for the same commit/PR)
    let mut by_title: HashMap<&str, usize> = HashMap::new();
    for r in runs {
        if !r.display_title.is_empty() {
            *by_title.entry(r.display_title.as_str()).or_insert(0) += 1;
        }
    }
    let fanout_max = by_title.values().copied().max().unwrap_or(0);
    if fanout_max >= 3 {
        hints.push(RunnerOptimizationHint {
            id: "opt-fanout".to_string(),
            severity: "info".to_string(),
            category: "Concurrency".to_string(),
            title: format!("Jusqu'à {fanout_max} workflows lancés en parallèle par commit"),
            detail: "Ajouter `concurrency: { group: ..., cancel-in-progress: true }` et fusionner les audits légers dans un workflow unique évite la saturation des 3 runners max sur jo3.".to_string(),
            estimated_savings: "Évite la file d'attente ARC".to_string(),
        });
    }

    if failure_count > 0 {
        hints.push(RunnerOptimizationHint {
            id: "opt-failures".to_string(),
            severity: "crit".to_string(),
            category: "Fiabilité".to_string(),
            title: format!("{failure_count} exécution(s) en échec détectée(s)"),
            detail: "Inspecter le résumé d'étape et les logs ci-dessous pour corriger les échecs de setup ou désactiver les jobs redondants.".to_string(),
            estimated_savings: "0 faux positifs CI".to_string(),
        });
    }

    hints
}

fn extract_log_highlights(raw: &str) -> (Vec<String>, Vec<String>) {
    let lines: Vec<String> = raw
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .map(|l| {
            // Strip leading RFC3339 timestamp GitHub Actions adds (`2026-12-15T04:02:06.1234567Z `)
            if l.len() > 29
                && l.as_bytes().get(10) == Some(&b'T')
                && l.as_bytes().get(28) == Some(&b' ')
            {
                l[29..].trim().to_string()
            } else {
                l.to_string()
            }
        })
        .collect();

    let highlights: Vec<String> = lines
        .iter()
        .filter(|l| {
            let low = l.to_ascii_lowercase();
            low.contains("##[error]")
                || low.contains("error:")
                || low.contains("fatal:")
                || low.contains("failed")
                || low.contains("panic")
                || low.contains("exit code")
        })
        .take(8)
        .cloned()
        .collect();

    let tail_start = lines.len().saturating_sub(25);
    let tail_lines = lines[tail_start..].to_vec();

    (highlights, tail_lines)
}

#[cfg(test)]
mod tests {
    use super::{parse_jobs_json, parse_prs_json, parse_workflow_runs_json, resolve_trigger_agent};

    #[test]
    fn parses_prs_and_flags_dependency_updates() {
        let json = r#"[
            {
                "number": 42,
                "title": "chore(deps): update argocd helm chart to 7.8.0",
                "html_url": "https://github.com/JZacharie/jo3/pull/42",
                "user": { "login": "renovate[bot]" },
                "labels": [{ "name": "dependencies" }]
            },
            {
                "number": 43,
                "title": "feat: add new dashboard",
                "html_url": "https://github.com/JZacharie/jo3/pull/43",
                "user": { "login": "JZacharie" },
                "labels": []
            }
        ]"#;

        let prs = parse_prs_json("JZacharie/jo3", json).unwrap();
        assert_eq!(prs.len(), 2);
        assert!(prs[0].is_dependency_update);
        assert_eq!(prs[0].author, "renovate[bot]");
        assert!(!prs[1].is_dependency_update);
        assert_eq!(prs[1].number, 43);
    }

    #[test]
    fn parses_workflow_runs_and_jobs_timings() {
        let runs_json = r#"{
            "workflow_runs": [
                {
                    "id": 1001,
                    "name": "Audit Applications",
                    "display_title": "chore(deps): update vault (#226)",
                    "event": "push",
                    "status": "completed",
                    "conclusion": "success",
                    "head_branch": "main",
                    "html_url": "https://github.com/JZacharie/jo3/actions/runs/1001",
                    "created_at": "2026-12-15T04:00:00Z",
                    "run_started_at": "2026-12-15T04:00:10Z",
                    "updated_at": "2026-12-15T04:02:10Z",
                    "actor": { "login": "JZacharie" }
                }
            ]
        }"#;
        let jobs_json = r#"{
            "jobs": [
                {
                    "id": 2001,
                    "name": "Audit",
                    "status": "completed",
                    "conclusion": "success",
                    "runner_name": "jo3-runner-runner-abc",
                    "labels": ["jo3-runner"],
                    "started_at": "2026-12-15T04:01:00Z",
                    "completed_at": "2026-12-15T04:02:00Z",
                    "steps": [
                        { "number": 1, "name": "Checkout", "status": "completed", "conclusion": "success", "started_at": "2026-12-15T04:01:00Z", "completed_at": "2026-12-15T04:01:05Z" }
                    ]
                }
            ]
        }"#;

        let runs = parse_workflow_runs_json(runs_json).unwrap();
        assert_eq!(runs.len(), 1);
        let jobs = parse_jobs_json(
            jobs_json,
            runs[0].run_started_at.as_deref(),
            "2026-12-15T04:05:00Z",
        )
        .unwrap();
        assert_eq!(jobs.len(), 1);
        assert!(jobs[0].is_self_hosted_jo3);
        assert_eq!(jobs[0].queue_seconds, Some(50));
        assert_eq!(jobs[0].duration_seconds, Some(60));

        let (agent, is_bot) = resolve_trigger_agent(
            "JZacharie",
            None,
            "chore(deps): update vault (#226)",
            "main",
            "push",
            &[],
        );
        assert_eq!(agent, "renovate / deps-bot");
        assert!(is_bot);
    }
}
