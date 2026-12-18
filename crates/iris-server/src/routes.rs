use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Extension, Json, Router};
use chrono::Utc;
use futures_util::{SinkExt, StreamExt};
use iris_application::IrisController;
use iris_core::{
    ActiveAlert, ActivityReport, AgentUpgradeReport, AlertSeverity, AuditLogEntry, CommsStatus,
    DeckButton, DisplayScreen, DriveOrder, HitlDecision, HitlDecisionStatus, IrisSettings,
    IrisSnapshot, MoshiIssue, OrgEvent, OrgMail, PcTelemetry, RunnersOverview, ScreenType,
    ShoppingItem,
};
use iris_infrastructure::{
    now_unix_nanos, AmarakiClient, AuditLogger, DashboardRenderer, EnderClient, GitHubClient,
    JiraPrValidatorClient, K8sClient, OtlpExporter, RumqttcAdapter, SlackClient, TraceContext,
    VoiceIntentEngine,
};
use prometheus::{Encoder, TextEncoder};
use serde::Deserialize;
use serde_json::Value;
use tokio_tungstenite::tungstenite::Message as TungsteniteMessage;
use tracing::{debug, warn};
use uuid::Uuid;

use crate::auth::{
    auth_login, auth_logout, auth_status, decided_by_from_ext, require_auth, AuthConfig,
    AuthIdentity,
};

#[derive(Clone)]
pub struct AppState {
    pub controller: Arc<IrisController>,
    pub mqtt: Arc<RumqttcAdapter>,
    pub renderer: Arc<DashboardRenderer>,
    pub ender: Arc<EnderClient>,
    pub slack: Arc<SlackClient>,
    pub amaraki: Arc<AmarakiClient>,
    pub cockpit: Arc<JiraPrValidatorClient>,
    pub github: Arc<GitHubClient>,
    pub k8s: Arc<K8sClient>,
    pub runners_cache: Arc<tokio::sync::RwLock<Option<(Instant, RunnersOverview)>>>,
    pub otlp: Arc<OtlpExporter>,
    pub audit: Arc<AuditLogger>,
    pub auth: AuthConfig,
    pub moshi_ws_url: String,
}

fn extract_trace_context(headers: &HeaderMap) -> TraceContext {
    let raw = headers.get("traceparent").and_then(|v| v.to_str().ok());
    TraceContext::from_traceparent(raw)
}

fn with_traceparent(mut resp: Response, traceparent: &str) -> Response {
    if let Ok(val) = HeaderValue::from_str(traceparent) {
        resp.headers_mut().insert("traceparent", val);
    }
    resp
}

#[allow(clippy::too_many_arguments)]
fn record_audit_and_otlp(
    state: &AppState,
    ctx: &TraceContext,
    identity: Option<&Extension<AuthIdentity>>,
    source: &str,
    action: &str,
    target: Option<&str>,
    input_summary: &str,
    outcome: &str,
    job_id: Option<&str>,
    start_ns: u64,
    ok: bool,
) {
    let actor = decided_by_from_ext(identity);
    let traceparent = ctx.to_traceparent();
    let entry = AuditLogEntry {
        id: Uuid::new_v4().to_string(),
        timestamp: Utc::now().to_rfc3339(),
        traceparent: traceparent.clone(),
        trace_id: ctx.trace_id.clone(),
        actor: actor.clone(),
        source: source.to_string(),
        action: action.to_string(),
        target: target.map(ToOwned::to_owned),
        input_summary: input_summary.chars().take(240).collect(),
        outcome: outcome.to_string(),
        job_id: job_id.map(ToOwned::to_owned),
    };
    if let Err(err) = state.audit.record(&entry) {
        warn!(error = %err, action = %action, "Failed to persist audit log entry");
    }

    let mut attrs = vec![
        ("iris.source", source.to_string()),
        ("iris.action", action.to_string()),
        ("iris.actor", actor),
        ("iris.outcome", outcome.to_string()),
    ];
    if let Some(t) = target {
        attrs.push(("iris.target", t.to_string()));
    }
    if let Some(jid) = job_id {
        attrs.push(("iris.job_id", jid.to_string()));
    }
    state.otlp.emit_span_async(
        ctx.clone(),
        format!("iris.{action}"),
        start_ns,
        now_unix_nanos(),
        attrs,
        ok,
    );
}

pub fn api_router(state: AppState) -> Router {
    let public_routes = Router::new()
        .route("/api/health", get(health))
        .route("/metrics", get(metrics))
        .route("/api/auth/status", get(auth_status))
        .route("/api/auth/login", post(auth_login))
        .route("/api/auth/logout", post(auth_logout))
        .route("/api/renders/{id}", get(get_screen_render))
        .route("/api/renders/{id}/meta", get(get_render_meta))
        .route("/api/state", get(get_state))
        .route("/api/reports", get(get_reports))
        .route("/api/issues", get(get_moshi_issues))
        .route("/api/agents/reports", get(get_agent_reports))
        .route("/api/printer3d/status", get(get_printer3d_status))
        .route(
            "/api/printer3d/camera/snapshot",
            get(get_printer3d_camera_snapshot),
        )
        .route("/api/section9/actions", get(get_section9_actions))
        .route("/api/cockpit/overview", get(get_cockpit_overview))
        .route(
            "/api/cockpit/agents/avatars/{name}",
            get(get_cockpit_agent_avatar),
        )
        .route("/api/runners", get(get_runners_overview))
        .route("/api/runners/logs", get(get_runner_job_logs))
        .route("/api/openui/spec", get(get_openui_spec))
        .route("/api/openui/poc", get(get_openui_poc))
        .route("/api/openui/validate", post(validate_openui))
        .route("/api/hitl/decisions", get(get_hitl_decisions))
        .route("/api/audit", get(get_audit_log))
        .route("/ws", get(ws_handler))
        .route("/ws/pc", get(ws_pc_handler));

    let protected_routes = Router::new()
        .route("/api/renders/{id}/refresh", post(refresh_screen_render))
        .route("/api/screen/select", post(select_screen))
        .route("/api/screen/next", post(next_screen))
        .route("/api/screen/prev", post(prev_screen))
        .route("/api/screens", post(upsert_screen))
        .route("/api/screens/{id}", delete(delete_screen))
        .route("/api/alert/trigger", post(trigger_alert))
        .route("/api/alert/ack", post(ack_alert))
        .route("/api/alert/clear", post(clear_alert))
        .route("/api/webhooks/openobserve", post(webhook_openobserve))
        .route("/api/webhooks/grafana", post(webhook_grafana))
        .route("/api/notes", post(upsert_note))
        .route("/api/notes/{id}/toggle", post(toggle_note))
        .route("/api/notes/{id}", delete(delete_note))
        .route("/api/org/refresh", post(refresh_org))
        .route("/api/org/mails", post(upsert_mail))
        .route("/api/org/mails/{id}", delete(delete_mail))
        .route("/api/org/events", post(upsert_event))
        .route("/api/org/events/{id}", delete(delete_event))
        .route("/api/comms/status", post(update_comms_status))
        .route("/api/home/shopping", post(upsert_shopping_item))
        .route("/api/home/shopping/{id}/toggle", post(toggle_shopping_item))
        .route("/api/home/shopping/{id}", delete(delete_shopping_item))
        .route("/api/home/cleardrive", post(upsert_drive_order))
        .route("/api/home/cleardrive/{id}", delete(delete_drive_order))
        .route("/api/pc/telemetry", post(update_pc_telemetry))
        .route("/api/infra/proxmox/update", post(update_proxmox_vms))
        .route("/api/reports", post(post_report))
        .route("/api/issues", post(post_moshi_issue))
        .route("/api/agents/reports", post(post_agent_report))
        .route("/api/agents/trigger", post(trigger_amaraki_agent))
        .route("/api/voice/intent", post(post_voice_intent))
        .route("/api/printer3d/job", post(post_printer3d_job))
        .route(
            "/api/printer3d/files/select",
            post(post_printer3d_select_file),
        )
        .route("/api/printer3d/power/on", post(power_on_printer3d))
        .route("/api/printer3d/power/off", post(power_off_printer3d))
        .route("/api/printer3d/cooldown", post(cooldown_printer3d))
        .route(
            "/api/printer3d/wake-and-print",
            post(wake_and_print_printer3d),
        )
        .route("/api/cluster/diagnose", post(trigger_cluster_diagnose))
        .route("/api/cluster/remediate", post(trigger_cluster_remediate))
        .route("/api/deck/trigger", post(trigger_deck_button))
        .route("/api/deck/buttons", post(upsert_deck_button))
        .route("/api/deck/buttons/{id}", delete(delete_deck_button))
        .route("/api/settings", post(update_settings))
        .route("/api/reload", post(request_reload))
        .route("/api/agent/notify", post(post_agent_notify))
        .route("/api/hitl/decisions", post(create_hitl_decision))
        .route(
            "/api/hitl/decisions/{id}/approve",
            post(approve_hitl_decision),
        )
        .route(
            "/api/hitl/decisions/{id}/reject",
            post(reject_hitl_decision),
        )
        .route("/ws/moshi", get(ws_moshi_proxy_handler))
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            require_auth,
        ));

    public_routes.merge(protected_routes).with_state(state)
}

async fn health() -> impl IntoResponse {
    Json(serde_json::json!({ "status": "ok", "service": "iris" }))
}

async fn metrics() -> impl IntoResponse {
    let encoder = TextEncoder::new();
    let metric_families = prometheus::gather();
    let mut buffer = Vec::new();
    if encoder.encode(&metric_families, &mut buffer).is_err() {
        return (StatusCode::INTERNAL_SERVER_ERROR, "metrics error").into_response();
    }
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, encoder.format_type().to_string())],
        buffer,
    )
        .into_response()
}

async fn get_state(State(state): State<AppState>) -> Json<IrisSnapshot> {
    Json(state.controller.snapshot().await)
}

#[derive(Deserialize)]
struct SelectScreenReq {
    target: String,
}

async fn select_screen(
    State(state): State<AppState>,
    Json(req): Json<SelectScreenReq>,
) -> impl IntoResponse {
    match state.controller.select_screen(&req.target).await {
        Ok(snap) => (StatusCode::OK, Json(snap)).into_response(),
        Err(err) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn next_screen(State(state): State<AppState>) -> impl IntoResponse {
    match state.controller.next_screen().await {
        Ok(snap) => (StatusCode::OK, Json(snap)).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn prev_screen(State(state): State<AppState>) -> impl IntoResponse {
    match state.controller.previous_screen().await {
        Ok(snap) => (StatusCode::OK, Json(snap)).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn upsert_screen(
    State(state): State<AppState>,
    Json(screen): Json<DisplayScreen>,
) -> Json<IrisSnapshot> {
    let screen_type = screen.screen_type;
    let screen_id = screen.id.clone();
    let screen_url = screen.url.clone();
    let snap = state.controller.upsert_screen(screen).await;

    if matches!(screen_type, ScreenType::Grafana | ScreenType::OpenObserve) {
        let renderer = state.renderer.clone();
        tokio::spawn(async move {
            let _ = renderer
                .render_and_cache(&screen_id, screen_type, &screen_url)
                .await;
        });
    }

    Json(snap)
}

async fn delete_screen(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Json<IrisSnapshot> {
    Json(state.controller.delete_screen(&id).await)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TriggerAlertReq {
    title: String,
    #[serde(default)]
    message: String,
    #[serde(default = "default_critical")]
    severity: AlertSeverity,
    #[serde(default = "default_api_source")]
    source: String,
    #[serde(default)]
    dashboard_url: Option<String>,
    #[serde(default)]
    screen_id: Option<String>,
}

fn default_critical() -> AlertSeverity {
    AlertSeverity::Critical
}
fn default_api_source() -> String {
    "api".to_string()
}

async fn trigger_alert(
    State(state): State<AppState>,
    Json(req): Json<TriggerAlertReq>,
) -> Json<IrisSnapshot> {
    let alert = ActiveAlert {
        id: format!("alert-{}", Uuid::new_v4()),
        severity: req.severity,
        title: req.title,
        message: req.message,
        source: req.source,
        dashboard_url: req.dashboard_url,
        screen_id: req.screen_id,
        triggered_at_epoch_ms: Utc::now().timestamp_millis(),
        acknowledged: false,
    };
    Json(state.controller.trigger_alert(alert).await)
}

async fn ack_alert(State(state): State<AppState>) -> Json<IrisSnapshot> {
    Json(state.controller.acknowledge_alert().await)
}

async fn clear_alert(State(state): State<AppState>) -> Json<IrisSnapshot> {
    Json(state.controller.clear_alert().await)
}

async fn webhook_openobserve(
    State(state): State<AppState>,
    Json(payload): Json<Value>,
) -> Json<IrisSnapshot> {
    let status = payload
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("firing")
        .to_lowercase();
    if status == "resolved" || status == "ok" {
        return Json(state.controller.clear_alert().await);
    }

    let title = payload
        .get("alert_name")
        .or_else(|| payload.get("title"))
        .and_then(Value::as_str)
        .unwrap_or("Alerte OpenObserve")
        .to_string();
    let message = payload
        .get("message")
        .or_else(|| payload.get("alert_url"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let dashboard_url = payload
        .get("dashboard_url")
        .or_else(|| payload.get("alert_url"))
        .and_then(Value::as_str)
        .map(str::to_string);

    let alert = ActiveAlert {
        id: format!("o2-{}", Uuid::new_v4()),
        severity: AlertSeverity::Critical,
        title,
        message,
        source: "openobserve".to_string(),
        dashboard_url,
        screen_id: None,
        triggered_at_epoch_ms: Utc::now().timestamp_millis(),
        acknowledged: false,
    };
    Json(state.controller.trigger_alert(alert).await)
}

async fn webhook_grafana(
    State(state): State<AppState>,
    Json(payload): Json<Value>,
) -> Json<IrisSnapshot> {
    let status = payload
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("firing")
        .to_lowercase();
    if status == "resolved" {
        return Json(state.controller.clear_alert().await);
    }

    let title = payload
        .get("title")
        .or_else(|| payload.get("commonLabels").and_then(|l| l.get("alertname")))
        .and_then(Value::as_str)
        .unwrap_or("Alerte Grafana")
        .to_string();
    let message = payload
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let dashboard_url = payload
        .get("externalURL")
        .or_else(|| payload.get("dashboardURL"))
        .and_then(Value::as_str)
        .map(str::to_string);

    let alert = ActiveAlert {
        id: format!("grafana-{}", Uuid::new_v4()),
        severity: AlertSeverity::Critical,
        title,
        message,
        source: "grafana".to_string(),
        dashboard_url,
        screen_id: None,
        triggered_at_epoch_ms: Utc::now().timestamp_millis(),
        acknowledged: false,
    };
    Json(state.controller.trigger_alert(alert).await)
}

#[derive(Deserialize)]
struct UpsertNoteReq {
    id: Option<String>,
    text: String,
    #[serde(default = "default_cat")]
    category: String,
    #[serde(default)]
    done: bool,
    #[serde(default)]
    pinned: bool,
}

fn default_cat() -> String {
    "Organisation".to_string()
}

async fn upsert_note(
    State(state): State<AppState>,
    Json(req): Json<UpsertNoteReq>,
) -> Json<IrisSnapshot> {
    Json(
        state
            .controller
            .upsert_note(req.id, req.text, req.category, req.done, req.pinned)
            .await,
    )
}

async fn toggle_note(State(state): State<AppState>, Path(id): Path<String>) -> Json<IrisSnapshot> {
    Json(state.controller.toggle_note_done(&id).await)
}

async fn delete_note(State(state): State<AppState>, Path(id): Path<String>) -> Json<IrisSnapshot> {
    Json(state.controller.delete_note(&id).await)
}

async fn refresh_org(State(state): State<AppState>) -> Json<IrisSnapshot> {
    crate::org_sync::refresh_org_now(Arc::clone(&state.controller)).await;
    Json(state.controller.snapshot().await)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpsertMailReq {
    id: Option<String>,
    sender: String,
    subject: String,
    #[serde(default)]
    snippet: String,
    #[serde(default)]
    received_at: String,
    #[serde(default = "default_true")]
    unread: bool,
    #[serde(default)]
    important: bool,
}

fn default_true() -> bool {
    true
}

async fn upsert_mail(
    State(state): State<AppState>,
    Json(req): Json<UpsertMailReq>,
) -> Json<IrisSnapshot> {
    let mail = OrgMail {
        id: req.id.unwrap_or_else(|| format!("mail-{}", Uuid::new_v4())),
        sender: req.sender,
        subject: req.subject,
        snippet: req.snippet,
        received_at: if req.received_at.is_empty() {
            Utc::now().format("%H:%M").to_string()
        } else {
            req.received_at
        },
        unread: req.unread,
        important: req.important,
    };
    Json(state.controller.upsert_mail(mail).await)
}

async fn delete_mail(State(state): State<AppState>, Path(id): Path<String>) -> Json<IrisSnapshot> {
    Json(state.controller.delete_mail(&id).await)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpsertEventReq {
    id: Option<String>,
    title: String,
    date: String,
    #[serde(default)]
    start_time: String,
    #[serde(default)]
    end_time: String,
    #[serde(default)]
    location: String,
}

async fn upsert_event(
    State(state): State<AppState>,
    Json(req): Json<UpsertEventReq>,
) -> Json<IrisSnapshot> {
    let event = OrgEvent {
        id: req.id.unwrap_or_else(|| format!("evt-{}", Uuid::new_v4())),
        title: req.title,
        date: req.date,
        start_time: req.start_time,
        end_time: req.end_time,
        location: req.location,
        source: "manual".to_string(),
    };
    Json(state.controller.upsert_event(event).await)
}

async fn delete_event(State(state): State<AppState>, Path(id): Path<String>) -> Json<IrisSnapshot> {
    Json(state.controller.delete_event(&id).await)
}

async fn update_pc_telemetry(
    State(state): State<AppState>,
    Json(telemetry): Json<PcTelemetry>,
) -> Json<IrisSnapshot> {
    Json(state.controller.update_pc_telemetry(telemetry).await)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TriggerDeckReq {
    button_id: String,
}

async fn trigger_deck_button(
    State(state): State<AppState>,
    Json(req): Json<TriggerDeckReq>,
) -> impl IntoResponse {
    match state.controller.trigger_deck_button(&req.button_id).await {
        Ok(snap) => {
            if snap
                .last_deck_action
                .as_ref()
                .is_some_and(|a| a.kind == iris_core::DeckActionKind::UpdateProxmoxVms)
            {
                tokio::spawn(async {
                    let _ = iris_infrastructure::kusanagi_client::trigger_proxmox_updates().await;
                });
            }
            (StatusCode::OK, Json(snap)).into_response()
        }
        Err(err) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn update_proxmox_vms(State(state): State<AppState>) -> impl IntoResponse {
    match iris_infrastructure::kusanagi_client::trigger_proxmox_updates().await {
        Ok(count) => (
            StatusCode::OK,
            Json(serde_json::json!({
                "status": "ok",
                "updatedTargets": count,
                "snapshot": state.controller.snapshot().await
            })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
struct ReportsQuery {
    #[serde(default)]
    date: Option<String>,
    #[serde(default)]
    period: Option<String>,
    #[serde(default)]
    repo: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
}

#[derive(Debug, Default, Deserialize)]
struct IssuesQuery {
    source: Option<String>,
}

async fn get_moshi_issues(
    State(state): State<AppState>,
    Query(query): Query<IssuesQuery>,
) -> Json<Vec<MoshiIssue>> {
    let issues = state
        .controller
        .get_moshi_issues(query.source.as_deref())
        .await;
    Json(issues)
}

async fn post_moshi_issue(
    State(state): State<AppState>,
    headers: HeaderMap,
    identity: Option<Extension<AuthIdentity>>,
    Json(issue): Json<MoshiIssue>,
) -> impl IntoResponse {
    let start_ns = now_unix_nanos();
    let trace_ctx = extract_trace_context(&headers);
    let traceparent = trace_ctx.to_traceparent();

    if issue.repo.trim().is_empty() || issue.title.trim().is_empty() {
        record_audit_and_otlp(
            &state,
            &trace_ctx,
            identity.as_ref(),
            "api",
            "issues.upsert",
            None,
            "missing repo or title",
            "rejected_invalid_payload",
            None,
            start_ns,
            false,
        );
        return with_traceparent(
            (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "repo and title are required" })),
            )
                .into_response(),
            &traceparent,
        );
    }

    let (saved, _) = state.controller.upsert_moshi_issue(issue).await;
    record_audit_and_otlp(
        &state,
        &trace_ctx,
        identity.as_ref(),
        "api",
        "issues.upsert",
        Some(saved.id.as_str()),
        &format!("{} ({})", saved.title, saved.source),
        "accepted",
        None,
        start_ns,
        true,
    );
    with_traceparent(
        (StatusCode::CREATED, Json(saved)).into_response(),
        &traceparent,
    )
}

async fn get_reports(
    State(state): State<AppState>,
    Query(query): Query<ReportsQuery>,
) -> Json<Vec<ActivityReport>> {
    let mut reports = state.controller.snapshot().await.reports;
    if let Some(date) = query
        .date
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        reports.retain(|r| r.date == date || r.date.starts_with(date));
    }
    if let Some(period) = query
        .period
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        reports.retain(|r| r.period.eq_ignore_ascii_case(period));
    }
    if let Some(repo) = query
        .repo
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let needle = repo.to_lowercase();
        reports.retain(|r| {
            r.entries
                .iter()
                .any(|e| e.repo.to_lowercase().contains(&needle))
        });
    }
    if let Some(limit) = query.limit {
        reports.truncate(limit);
    }
    Json(reports)
}

async fn post_report(
    State(state): State<AppState>,
    headers: HeaderMap,
    identity: Option<Extension<AuthIdentity>>,
    Json(report): Json<ActivityReport>,
) -> impl IntoResponse {
    let start_ns = now_unix_nanos();
    let trace_ctx = extract_trace_context(&headers);
    let traceparent = trace_ctx.to_traceparent();

    if report.date.trim().is_empty() {
        record_audit_and_otlp(
            &state,
            &trace_ctx,
            identity.as_ref(),
            "api",
            "reports.upsert",
            None,
            "missing date",
            "rejected_invalid_payload",
            None,
            start_ns,
            false,
        );
        return with_traceparent(
            (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "Le champ 'date' est requis (YYYY-MM-DD)." })),
            )
                .into_response(),
            &traceparent,
        );
    }

    let summary_preview = format!(
        "date={} period={} entries={}",
        report.date,
        report.period,
        report.entries.len()
    );
    let snap = state.controller.upsert_report(report).await;
    let saved = snap.reports.first().cloned();
    let target_id = saved.as_ref().map(|r| r.id.clone());

    record_audit_and_otlp(
        &state,
        &trace_ctx,
        identity.as_ref(),
        "api",
        "reports.upsert",
        target_id.as_deref(),
        &summary_preview,
        "persisted",
        None,
        start_ns,
        true,
    );

    with_traceparent(
        (StatusCode::CREATED, Json(saved)).into_response(),
        &traceparent,
    )
}

async fn get_agent_reports(State(state): State<AppState>) -> Json<Vec<AgentUpgradeReport>> {
    Json(state.controller.snapshot().await.agent_reports)
}

async fn post_agent_report(
    State(state): State<AppState>,
    Json(mut report): Json<AgentUpgradeReport>,
) -> Json<IrisSnapshot> {
    if report.updated_at_epoch_ms == 0 {
        report.updated_at_epoch_ms = Utc::now().timestamp_millis();
    }
    Json(state.controller.upsert_agent_report(report).await)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TriggerAmarakiReq {
    #[serde(alias = "agent_name")]
    agent_name: String,
    prompt: String,
    #[serde(default)]
    channel: Option<String>,
}

async fn trigger_amaraki_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    identity: Option<Extension<AuthIdentity>>,
    Json(req): Json<TriggerAmarakiReq>,
) -> impl IntoResponse {
    let start_ns = now_unix_nanos();
    let trace_ctx = extract_trace_context(&headers);
    let traceparent = trace_ctx.to_traceparent();
    let agent_name = req.agent_name.trim();
    let prompt = req.prompt.trim();
    if agent_name.is_empty() || prompt.is_empty() {
        return with_traceparent(
            (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({
                    "error": "agentName et prompt sont requis"
                })),
            )
                .into_response(),
            &traceparent,
        );
    }

    match state
        .amaraki
        .trigger_agent_with_trace(
            agent_name,
            prompt,
            req.channel.as_deref(),
            Some(&traceparent),
        )
        .await
    {
        Ok(job_id) => {
            let now = Utc::now();
            let report = AgentUpgradeReport {
                id: job_id.clone(),
                agent_name: agent_name.to_string(),
                model: String::new(),
                channel: req.channel.unwrap_or_else(|| "#ai".to_string()),
                prompt: prompt.to_string(),
                status: "running".to_string(),
                is_real_success: true,
                summary_note: "Mission déclenchée depuis Iris (en cours...)".to_string(),
                report_output: String::new(),
                started_at: now.to_rfc3339(),
                completed_at: None,
                duration_secs: None,
                updated_at_epoch_ms: now.timestamp_millis(),
            };
            let snap = state.controller.upsert_agent_report(report).await;
            record_audit_and_otlp(
                &state,
                &trace_ctx,
                identity.as_ref(),
                "manual",
                "agent_trigger",
                Some(agent_name),
                prompt,
                "dispatched",
                Some(&job_id),
                start_ns,
                true,
            );
            with_traceparent(
                (
                    StatusCode::OK,
                    Json(serde_json::json!({
                        "status": "spawned",
                        "jobId": job_id,
                        "traceparent": traceparent,
                        "snapshot": snap
                    })),
                )
                    .into_response(),
                &traceparent,
            )
        }
        Err(err) => {
            record_audit_and_otlp(
                &state,
                &trace_ctx,
                identity.as_ref(),
                "manual",
                "agent_trigger",
                Some(agent_name),
                prompt,
                "error",
                None,
                start_ns,
                false,
            );
            with_traceparent(
                (
                    StatusCode::BAD_GATEWAY,
                    Json(
                        serde_json::json!({ "error": err.to_string(), "traceparent": traceparent }),
                    ),
                )
                    .into_response(),
                &traceparent,
            )
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VoiceIntentPayload {
    text: String,
    #[serde(default)]
    confirmed: bool,
    #[serde(default)]
    confirmation_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
}

async fn post_voice_intent(
    State(state): State<AppState>,
    headers: HeaderMap,
    identity: Option<Extension<AuthIdentity>>,
    Json(payload): Json<VoiceIntentPayload>,
) -> impl IntoResponse {
    let start_ns = now_unix_nanos();
    let trace_ctx = extract_trace_context(&headers);
    let traceparent = trace_ctx.to_traceparent();
    let text = payload.text.trim();

    if text.is_empty() {
        return with_traceparent(
            (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "text est requis" })),
            )
                .into_response(),
            &traceparent,
        );
    }

    if !payload.confirmed {
        let conf_id = payload
            .confirmation_id
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let result = VoiceIntentEngine::prepare_confirmation(text, &conf_id, &traceparent);

        let decision = HitlDecision {
            id: conf_id.clone(),
            source: "iris-voice".to_string(),
            title: format!("Commande vocale : {text}"),
            phase: "Operations".to_string(),
            agent_name: "amaraki-orchestrator".to_string(),
            proposed_plan: "Délégation dynamique à Amaraki (POST /api/v1/trigger) / Mnemosyne"
                .to_string(),
            impact: "Exécution d'une action ou d'un agent depuis commande vocale Iris".to_string(),
            diff_summary: text.to_string(),
            target_repo: None,
            status: HitlDecisionStatus::Pending,
            decided_by: None,
            decision_comment: None,
            created_at: Utc::now().to_rfc3339(),
            decided_at: None,
            callback_url: None,
        };
        let _ = state.controller.upsert_hitl_decision(decision).await;
        let _ = state.controller.record_voice_intent(result.clone()).await;

        record_audit_and_otlp(
            &state,
            &trace_ctx,
            identity.as_ref(),
            "voice",
            "voice_intent_confirmation_requested",
            Some("amaraki-orchestrator"),
            text,
            "pending_confirmation",
            None,
            start_ns,
            true,
        );

        return with_traceparent(Json(result).into_response(), &traceparent);
    }

    if let Some(conf_id) = payload
        .confirmation_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let actor = decided_by_from_ext(identity.as_ref());
        let _ = state
            .controller
            .decide_hitl(
                conf_id,
                true,
                &actor,
                Some("Confirmé depuis UI vocale".to_string()),
            )
            .await;
    }

    match VoiceIntentEngine::delegate_to_amaraki(
        &state.amaraki,
        text,
        &traceparent,
        payload.session_id.as_deref(),
    )
    .await
    {
        Ok(result) => {
            let _ = state.controller.select_screen("org-agents").await;
            if let Some(job_id) = result.job_id.clone() {
                let now = Utc::now();
                let report = AgentUpgradeReport {
                    id: job_id,
                    agent_name: result
                        .agent_selected
                        .clone()
                        .unwrap_or_else(|| "amaraki-orchestrator".to_string()),
                    model: String::new(),
                    channel: "#ai".to_string(),
                    prompt: text.to_string(),
                    status: "running".to_string(),
                    is_real_success: true,
                    summary_note: "Intention vocale déléguée à Amaraki/Mnemosyne".to_string(),
                    report_output: String::new(),
                    started_at: now.to_rfc3339(),
                    completed_at: None,
                    duration_secs: None,
                    updated_at_epoch_ms: now.timestamp_millis(),
                };
                let _ = state.controller.upsert_agent_report(report).await;
            }
            let _ = state.controller.record_voice_intent(result.clone()).await;

            record_audit_and_otlp(
                &state,
                &trace_ctx,
                identity.as_ref(),
                "voice",
                "voice_intent_delegated",
                result.agent_selected.as_deref(),
                text,
                "dispatched",
                result.job_id.as_deref(),
                start_ns,
                true,
            );

            let slack = Arc::clone(&state.slack);
            let slack_msg = format!(
                "🎙️ *Commande Vocale Iris -> Amaraki/Mnemosyne*\n• *Instruction* : {}\n• *Agent* : `{}`\n• *Job* : `{}`\n• *Trace* : `{}`",
                text,
                result.agent_selected.as_deref().unwrap_or("amaraki-orchestrator"),
                result.job_id.as_deref().unwrap_or("—"),
                traceparent
            );
            tokio::spawn(async move {
                let _ = slack.post_message(&slack_msg).await;
            });

            with_traceparent(Json(result).into_response(), &traceparent)
        }
        Err(err) => {
            record_audit_and_otlp(
                &state,
                &trace_ctx,
                identity.as_ref(),
                "voice",
                "voice_intent_delegated",
                Some("amaraki-orchestrator"),
                text,
                "error",
                None,
                start_ns,
                false,
            );
            with_traceparent(
                (
                    StatusCode::BAD_GATEWAY,
                    Json(serde_json::json!({
                        "error": err.to_string(),
                        "traceparent": traceparent
                    })),
                )
                    .into_response(),
                &traceparent,
            )
        }
    }
}

async fn get_printer3d_status(State(state): State<AppState>) -> impl IntoResponse {
    match state.ender.fetch_status().await {
        Ok(status) => {
            state
                .controller
                .apply_printer3d_telemetry(Some(status.clone()))
                .await;
            Json(serde_json::to_value(status).unwrap_or_default())
        }
        Err(e) => Json(serde_json::json!({
            "connected": false,
            "error": e.to_string(),
        })),
    }
}

async fn power_on_printer3d(State(state): State<AppState>) -> impl IntoResponse {
    let ok = state.ender.power_on().await.unwrap_or(false);
    if let Ok(st) = state.ender.fetch_status().await {
        state.controller.apply_printer3d_telemetry(Some(st)).await;
    }
    Json(serde_json::json!({ "success": ok }))
}

#[derive(Deserialize, Default)]
struct PowerOffQuery {
    #[serde(default)]
    force: bool,
}

async fn power_off_printer3d(
    State(state): State<AppState>,
    Json(payload): Json<Option<PowerOffQuery>>,
) -> impl IntoResponse {
    let force = payload.map(|p| p.force).unwrap_or(false);
    let ok = state.ender.power_off(force).await.unwrap_or(false);
    if let Ok(st) = state.ender.fetch_status().await {
        state.controller.apply_printer3d_telemetry(Some(st)).await;
    }
    Json(serde_json::json!({ "success": ok }))
}

async fn cooldown_printer3d(State(state): State<AppState>) -> impl IntoResponse {
    let ok = state.ender.cooldown_and_off().await.unwrap_or(false);
    if let Ok(st) = state.ender.fetch_status().await {
        state.controller.apply_printer3d_telemetry(Some(st)).await;
    }
    Json(serde_json::json!({ "success": ok }))
}

async fn wake_and_print_printer3d(State(state): State<AppState>) -> impl IntoResponse {
    let ok = state.ender.wake_and_print().await.unwrap_or(false);
    if let Ok(st) = state.ender.fetch_status().await {
        state.controller.apply_printer3d_telemetry(Some(st)).await;
    }
    Json(serde_json::json!({ "success": ok }))
}

async fn get_printer3d_camera_snapshot(State(state): State<AppState>) -> impl IntoResponse {
    match state.ender.fetch_webcam_snapshot().await {
        Ok((bytes, content_type)) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, content_type),
                (header::CACHE_CONTROL, "no-store, max-age=0".to_string()),
            ],
            bytes,
        )
            .into_response(),
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Printer3DJobReq {
    action: String,
}

async fn post_printer3d_job(
    State(state): State<AppState>,
    Json(req): Json<Printer3DJobReq>,
) -> impl IntoResponse {
    let ok = state.ender.job_command(&req.action).await.unwrap_or(false);
    if let Ok(st) = state.ender.fetch_status().await {
        state.controller.apply_printer3d_telemetry(Some(st)).await;
    }
    Json(serde_json::json!({ "success": ok }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Printer3DSelectFileReq {
    path: String,
    #[serde(default)]
    print: bool,
}

async fn post_printer3d_select_file(
    State(state): State<AppState>,
    Json(req): Json<Printer3DSelectFileReq>,
) -> impl IntoResponse {
    let ok = state
        .ender
        .select_file(&req.path, req.print)
        .await
        .unwrap_or(false);
    if let Ok(st) = state.ender.fetch_status().await {
        state.controller.apply_printer3d_telemetry(Some(st)).await;
    }
    Json(serde_json::json!({ "success": ok }))
}

async fn trigger_cluster_diagnose(
    State(state): State<AppState>,
    headers: HeaderMap,
    identity: Option<Extension<AuthIdentity>>,
) -> impl IntoResponse {
    let start_ns = now_unix_nanos();
    let trace_ctx = extract_trace_context(&headers);
    let traceparent = trace_ctx.to_traceparent();
    let _ = state.controller.select_screen("org-agents").await;
    let prompt = "Diagnostic approfondi des pods, anomalies et santé du cluster jo3.";
    let res = state
        .amaraki
        .trigger_agent_with_trace(
            "agent-k8s-diagnostician",
            prompt,
            Some("#ai"),
            Some(&traceparent),
        )
        .await;
    let slack = Arc::clone(&state.slack);
    tokio::spawn(async move {
        let _ = slack
            .post_message(
                "☸️ *Audit K8s jo3 déclenché depuis Iris* : Mission confiée à `agent-k8s-diagnostician`.",
            )
            .await;
    });
    match res {
        Ok(job_id) => {
            record_audit_and_otlp(
                &state,
                &trace_ctx,
                identity.as_ref(),
                "cluster",
                "cluster_diagnose",
                Some("agent-k8s-diagnostician"),
                prompt,
                "dispatched",
                Some(&job_id),
                start_ns,
                true,
            );
            with_traceparent(
                (
                    StatusCode::OK,
                    Json(serde_json::json!({ "success": true, "jobId": job_id, "traceparent": traceparent })),
                )
                    .into_response(),
                &traceparent,
            )
        }
        Err(e) => {
            record_audit_and_otlp(
                &state,
                &trace_ctx,
                identity.as_ref(),
                "cluster",
                "cluster_diagnose",
                Some("agent-k8s-diagnostician"),
                prompt,
                "error",
                None,
                start_ns,
                false,
            );
            with_traceparent(
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(serde_json::json!({ "error": e.to_string(), "traceparent": traceparent })),
                )
                    .into_response(),
                &traceparent,
            )
        }
    }
}

async fn trigger_cluster_remediate(
    State(state): State<AppState>,
    headers: HeaderMap,
    identity: Option<Extension<AuthIdentity>>,
) -> impl IntoResponse {
    let start_ns = now_unix_nanos();
    let trace_ctx = extract_trace_context(&headers);
    let traceparent = trace_ctx.to_traceparent();
    let _ = state.controller.select_screen("org-agents").await;
    let prompt = "Analyse les dérives GitOps et applications ArgoCD dégradées, puis applique les remédiations.";
    let res = state
        .amaraki
        .trigger_agent_with_trace(
            "opencode-cluster-remediator",
            prompt,
            Some("#ai"),
            Some(&traceparent),
        )
        .await;
    let slack = Arc::clone(&state.slack);
    tokio::spawn(async move {
        let _ = slack
            .post_message(
                "🛠️ *Remédiation GitOps jo3 déclenchée depuis Iris* : Mission confiée à `opencode-cluster-remediator`.",
            )
            .await;
    });
    match res {
        Ok(job_id) => {
            record_audit_and_otlp(
                &state,
                &trace_ctx,
                identity.as_ref(),
                "cluster",
                "cluster_remediate",
                Some("opencode-cluster-remediator"),
                prompt,
                "dispatched",
                Some(&job_id),
                start_ns,
                true,
            );
            with_traceparent(
                (
                    StatusCode::OK,
                    Json(serde_json::json!({ "success": true, "jobId": job_id, "traceparent": traceparent })),
                )
                    .into_response(),
                &traceparent,
            )
        }
        Err(e) => {
            record_audit_and_otlp(
                &state,
                &trace_ctx,
                identity.as_ref(),
                "cluster",
                "cluster_remediate",
                Some("opencode-cluster-remediator"),
                prompt,
                "error",
                None,
                start_ns,
                false,
            );
            with_traceparent(
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(serde_json::json!({ "error": e.to_string(), "traceparent": traceparent })),
                )
                    .into_response(),
                &traceparent,
            )
        }
    }
}

async fn upsert_deck_button(
    State(state): State<AppState>,
    Json(button): Json<DeckButton>,
) -> Json<IrisSnapshot> {
    Json(state.controller.upsert_deck_button(button).await)
}

async fn delete_deck_button(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Json<IrisSnapshot> {
    Json(state.controller.delete_deck_button(&id).await)
}

async fn ws_pc_handler(ws: WebSocketUpgrade, State(state): State<AppState>) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_ws_pc(socket, state))
}

async fn handle_ws_pc(mut socket: WebSocket, state: AppState) {
    let mut rx = state.controller.subscribe_deck_actions();
    loop {
        tokio::select! {
            msg = rx.recv() => {
                match msg {
                    Ok(action) => {
                        if let Ok(json) = serde_json::to_string(&action) {
                            if socket.send(Message::Text(json.into())).await.is_err() {
                                break;
                            }
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
            incoming = socket.recv() => {
                if incoming.is_none() || matches!(incoming, Some(Ok(Message::Close(_)))) {
                    break;
                }
            }
        }
    }
}

async fn update_settings(
    State(state): State<AppState>,
    Json(new_settings): Json<IrisSettings>,
) -> Json<IrisSnapshot> {
    let current = state.controller.snapshot().await.settings;
    let reconnect = current.mqtt != new_settings.mqtt;
    let refresh_org_needed = current.org != new_settings.org;
    let mqtt_cfg = new_settings.mqtt.clone();
    let snap = state
        .controller
        .update_settings(|s| *s = new_settings.clone())
        .await;
    if reconnect {
        state.mqtt.connect(mqtt_cfg).await;
    }
    if refresh_org_needed {
        let ctrl = Arc::clone(&state.controller);
        tokio::spawn(async move {
            crate::org_sync::refresh_org_now(ctrl).await;
        });
    }
    Json(snap)
}

async fn request_reload(State(state): State<AppState>) -> Json<IrisSnapshot> {
    Json(state.controller.request_reload().await)
}

async fn update_comms_status(
    State(state): State<AppState>,
    Json(mut comms): Json<CommsStatus>,
) -> Json<IrisSnapshot> {
    if comms.updated_at_epoch_ms == 0 {
        comms.updated_at_epoch_ms = Utc::now().timestamp_millis();
    }
    Json(state.controller.update_comms(comms).await)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpsertShoppingItemReq {
    id: Option<String>,
    name: String,
    #[serde(default)]
    completed: bool,
}

async fn upsert_shopping_item(
    State(state): State<AppState>,
    Json(req): Json<UpsertShoppingItemReq>,
) -> Json<IrisSnapshot> {
    let item = ShoppingItem {
        id: req.id.unwrap_or_else(|| format!("shop-{}", Uuid::new_v4())),
        name: req.name,
        completed: req.completed,
    };
    Json(state.controller.upsert_shopping_item(item).await)
}

async fn toggle_shopping_item(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Json<IrisSnapshot> {
    Json(state.controller.toggle_shopping_item(&id).await)
}

async fn delete_shopping_item(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Json<IrisSnapshot> {
    Json(state.controller.delete_shopping_item(&id).await)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpsertDriveOrderReq {
    id: Option<String>,
    #[serde(default = "default_drive_store")]
    store: String,
    status: String,
    #[serde(default)]
    pickup_slot: String,
    #[serde(default)]
    ready_for_pickup: bool,
}

fn default_drive_store() -> String {
    "ClearDrive".to_string()
}

async fn upsert_drive_order(
    State(state): State<AppState>,
    Json(req): Json<UpsertDriveOrderReq>,
) -> Json<IrisSnapshot> {
    let order = DriveOrder {
        id: req
            .id
            .unwrap_or_else(|| format!("drive-{}", Uuid::new_v4())),
        store: req.store,
        status: req.status,
        pickup_slot: req.pickup_slot,
        ready_for_pickup: req.ready_for_pickup,
    };
    Json(state.controller.upsert_drive_order(order).await)
}

async fn delete_drive_order(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Json<IrisSnapshot> {
    Json(state.controller.delete_drive_order(&id).await)
}

async fn ws_handler(ws: WebSocketUpgrade, State(state): State<AppState>) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_ws(socket, state))
}

async fn handle_ws(mut socket: WebSocket, state: AppState) {
    let initial = state.controller.snapshot().await;
    if let Ok(json) = serde_json::to_string(&initial) {
        if socket.send(Message::Text(json.into())).await.is_err() {
            return;
        }
    }

    let mut rx = state.controller.subscribe();
    loop {
        tokio::select! {
            msg = rx.recv() => {
                match msg {
                    Ok(snap) => {
                        if let Ok(json) = serde_json::to_string(&snap) {
                            if socket.send(Message::Text(json.into())).await.is_err() {
                                break;
                            }
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
            incoming = socket.recv() => {
                if incoming.is_none() || matches!(incoming, Some(Ok(Message::Close(_)))) {
                    break;
                }
            }
        }
    }
}

#[derive(Deserialize, Default)]
struct RenderQuery {
    #[serde(default)]
    force: bool,
    w: Option<u32>,
    h: Option<u32>,
}

async fn get_screen_render(
    State(state): State<AppState>,
    Path(id): Path<String>,
    axum::extract::Query(query): axum::extract::Query<RenderQuery>,
) -> impl IntoResponse {
    let snap = state.controller.snapshot().await;
    let screen = snap.screens.iter().find(|s| s.id == id).cloned().or_else(|| {
        if id == "grafana" || id.contains("grafana") {
            Some(DisplayScreen {
                id: id.clone(),
                name: "Grafana".to_string(),
                screen_type: ScreenType::Grafana,
                url: "https://grafana.zacharie.org/d/b9b5adf3-6cdb-409d-86ae-0482e25fc165/k8s-dashboard".to_string(),
                kiosk_mode: true,
                auto_refresh_seconds: 60,
                enabled: true,
                is_alert_target: false,
            })
        } else if id == "openobserve" || id.contains("openobserve") || id.contains("o2") {
            Some(DisplayScreen {
                id: id.clone(),
                name: "OpenObserve".to_string(),
                screen_type: ScreenType::OpenObserve,
                url: "7516898066293608448".to_string(),
                kiosk_mode: true,
                auto_refresh_seconds: 60,
                enabled: true,
                is_alert_target: false,
            })
        } else {
            None
        }
    });

    let screen = match screen {
        Some(s) => s,
        None => {
            let svg = DashboardRenderer::generate_fallback_svg(&id, "Écran introuvable");
            return (
                StatusCode::NOT_FOUND,
                [(header::CONTENT_TYPE, "image/svg+xml")],
                svg,
            )
                .into_response();
        }
    };

    let target_url = if screen.url.trim().is_empty() {
        &snap.formatted_url
    } else {
        &screen.url
    };

    if !query.force {
        if let Some(entry) = state
            .renderer
            .get_cached_for_screen(&id, screen.screen_type, target_url, query.w, query.h)
            .await
        {
            let rendered_at_str = entry.rendered_at.to_rfc3339();
            return (
                StatusCode::OK,
                [
                    (header::CONTENT_TYPE, "image/png"),
                    (header::CACHE_CONTROL, "public, max-age=15"),
                    (
                        header::HeaderName::from_static("x-iris-rendered-at"),
                        rendered_at_str.as_str(),
                    ),
                ],
                entry.image_png,
            )
                .into_response();
        }
    }

    match state
        .renderer
        .render_and_cache_sized(&screen.id, screen.screen_type, target_url, query.w, query.h)
        .await
    {
        Ok(entry) => {
            let rendered_at_str = entry.rendered_at.to_rfc3339();
            (
                StatusCode::OK,
                [
                    (header::CONTENT_TYPE, "image/png"),
                    (header::CACHE_CONTROL, "public, max-age=15"),
                    (
                        header::HeaderName::from_static("x-iris-rendered-at"),
                        rendered_at_str.as_str(),
                    ),
                ],
                entry.image_png,
            )
                .into_response()
        }
        Err(err) => {
            tracing::error!(screen = %screen.name, error = %err, "Failed to render screen");
            if let Some(stale) = state.renderer.get_cached(&screen.id).await {
                let rendered_at_str = stale.rendered_at.to_rfc3339();
                return (
                    StatusCode::OK,
                    [
                        (header::CONTENT_TYPE, "image/png"),
                        (header::CACHE_CONTROL, "no-store"),
                        (
                            header::HeaderName::from_static("x-iris-rendered-at"),
                            rendered_at_str.as_str(),
                        ),
                    ],
                    stale.image_png,
                )
                    .into_response();
            }
            let svg = DashboardRenderer::generate_fallback_svg(&screen.name, &err.to_string());
            (
                StatusCode::OK,
                [
                    (header::CONTENT_TYPE, "image/svg+xml"),
                    (header::CACHE_CONTROL, "no-store"),
                ],
                svg,
            )
                .into_response()
        }
    }
}

async fn refresh_screen_render(
    State(state): State<AppState>,
    Path(id): Path<String>,
    axum::extract::Query(query): axum::extract::Query<RenderQuery>,
) -> impl IntoResponse {
    let snap = state.controller.snapshot().await;
    let screen = snap.screens.iter().find(|s| s.id == id).cloned().or_else(|| {
        if id == "grafana" || id.contains("grafana") {
            Some(DisplayScreen {
                id: id.clone(),
                name: "Grafana".to_string(),
                screen_type: ScreenType::Grafana,
                url: "https://grafana.zacharie.org/d/b9b5adf3-6cdb-409d-86ae-0482e25fc165/k8s-dashboard".to_string(),
                kiosk_mode: true,
                auto_refresh_seconds: 60,
                enabled: true,
                is_alert_target: false,
            })
        } else if id == "openobserve" || id.contains("openobserve") || id.contains("o2") {
            Some(DisplayScreen {
                id: id.clone(),
                name: "OpenObserve".to_string(),
                screen_type: ScreenType::OpenObserve,
                url: "7516898066293608448".to_string(),
                kiosk_mode: true,
                auto_refresh_seconds: 60,
                enabled: true,
                is_alert_target: false,
            })
        } else {
            None
        }
    });

    let screen = match screen {
        Some(s) => s,
        None => {
            return (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": format!("screen '{id}' not found") })),
            )
                .into_response();
        }
    };

    let target_url = if screen.url.trim().is_empty() {
        &snap.formatted_url
    } else {
        &screen.url
    };

    match state
        .renderer
        .render_and_cache_sized(&screen.id, screen.screen_type, target_url, query.w, query.h)
        .await
    {
        Ok(entry) => (
            StatusCode::OK,
            Json(serde_json::json!({
                "status": "ok",
                "screen_id": screen.id,
                "width": entry.width,
                "height": entry.height,
                "rendered_at": entry.rendered_at.to_rfc3339(),
                "duration_ms": entry.duration_ms,
                "bytes": entry.image_png.len(),
            })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn get_render_meta(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    if let Some(entry) = state.renderer.get_cached(&id).await {
        (
            StatusCode::OK,
            Json(serde_json::json!({
                "screen_id": id,
                "cached": true,
                "rendered_at": entry.rendered_at.to_rfc3339(),
                "duration_ms": entry.duration_ms,
                "bytes": entry.image_png.len(),
            })),
        )
            .into_response()
    } else {
        (
            StatusCode::OK,
            Json(serde_json::json!({
                "screen_id": id,
                "cached": false,
            })),
        )
            .into_response()
    }
}

// ─── Wave 2 — Section 9 (#2 #3 #4) ──────────────────────────────────────────

/// GET /api/section9/actions — dernières missions Amaraki (Issue #2)
async fn get_section9_actions(State(state): State<AppState>) -> impl IntoResponse {
    match state.amaraki.fetch_reports().await {
        Ok(reports) => Json(serde_json::json!({
            "status": "ok",
            "count": reports.len(),
            "actions": reports,
        }))
        .into_response(),
        Err(e) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

const FALLBACK_AGENT_AVATAR_SVG: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64"><rect width="64" height="64" rx="16" fill="#0f172a"/><rect x="14" y="18" width="36" height="28" rx="8" fill="#1e293b" stroke="#38bdf8" stroke-width="2.5"/><circle cx="25" cy="31" r="4" fill="#38bdf8"/><circle cx="39" cy="31" r="4" fill="#38bdf8"/><path d="M24 40h16" stroke="#94a3b8" stroke-width="2.5" stroke-linecap="round"/><path d="M32 10v8" stroke="#38bdf8" stroke-width="2.5" stroke-linecap="round"/><circle cx="32" cy="9" r="3" fill="#38bdf8"/></svg>"##;

/// GET /api/cockpit/overview — vue Cockpit PRs/Agents simplifiée en lecture seule (Issue #11)
async fn get_cockpit_overview(State(state): State<AppState>) -> impl IntoResponse {
    let snap = state.controller.snapshot().await;
    let overview = state
        .cockpit
        .fetch_overview(&state.amaraki, &snap.agent_reports)
        .await;
    Json(overview).into_response()
}

#[derive(Deserialize)]
struct RunnersQuery {
    #[serde(default)]
    force: Option<bool>,
}

/// GET /api/runners — observabilité des runners GitHub Actions ARC sur jo3 + recommandations DevOps
async fn get_runners_overview(
    State(state): State<AppState>,
    Query(query): Query<RunnersQuery>,
) -> impl IntoResponse {
    let force = query.force.unwrap_or(false);
    if !force {
        let guard = state.runners_cache.read().await;
        if let Some((cached_at, ref overview)) = *guard {
            if cached_at.elapsed() < Duration::from_secs(30) {
                return Json(overview.clone()).into_response();
            }
        }
    }

    let snap = state.controller.snapshot().await;
    let arc_pods = state.k8s.fetch_arc_runner_pods().await.unwrap_or_default();
    let overview = state
        .github
        .fetch_runners_overview(
            &snap.settings.org.github_repos,
            &snap.agent_reports,
            arc_pods,
        )
        .await;

    {
        let mut guard = state.runners_cache.write().await;
        *guard = Some((Instant::now(), overview.clone()));
    }

    Json(overview).into_response()
}

#[derive(Deserialize)]
struct RunnerLogsQuery {
    repo: String,
    job_id: u64,
}

/// GET /api/runners/logs?repo=JZacharie/jo3&job_id=12345 — résumé et fin de log d'un job GitHub Actions
async fn get_runner_job_logs(
    State(state): State<AppState>,
    Query(query): Query<RunnerLogsQuery>,
) -> impl IntoResponse {
    let repo = query.repo.trim();
    if !repo.contains('/') || repo.contains("..") {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "Paramètre repo invalide" })),
        )
            .into_response();
    }
    let summary = state.github.fetch_job_log_summary(repo, query.job_id).await;
    Json(summary).into_response()
}

/// GET /api/cockpit/agents/avatars/{name} — proxy lecture seule des avatars Amaraki avec fallback SVG
async fn get_cockpit_agent_avatar(
    State(state): State<AppState>,
    Path(name): Path<String>,
) -> impl IntoResponse {
    match state.amaraki.fetch_avatar(&name).await {
        Ok((content_type, bytes)) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, content_type),
                (header::CACHE_CONTROL, "public, max-age=3600".to_string()),
            ],
            bytes,
        )
            .into_response(),
        Err(_) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "image/svg+xml".to_string()),
                (header::CACHE_CONTROL, "public, max-age=300".to_string()),
            ],
            FALLBACK_AGENT_AVATAR_SVG.as_bytes().to_vec(),
        )
            .into_response(),
    }
}

/// GET /api/openui/spec — catalogue contraint OpenUI Lang pour les agents Section 9 (Issue #13)
async fn get_openui_spec() -> impl IntoResponse {
    Json(iris_core::openui_catalog_spec())
}

/// GET /api/openui/poc — exemples OpenUI Lang générés depuis l'état réel Iris (Issue #13)
async fn get_openui_poc(State(state): State<AppState>) -> impl IntoResponse {
    let snap = state.controller.snapshot().await;
    let now_ms = chrono::Utc::now().timestamp_millis();
    Json(iris_core::build_openui_poc_bundle(&snap.infra, now_ms))
}

#[derive(serde::Deserialize)]
struct OpenUiValidatePayload {
    code: String,
}

/// POST /api/openui/validate — validation & assainissement XSS d'un payload OpenUI Lang (Issue #13)
async fn validate_openui(Json(payload): Json<OpenUiValidatePayload>) -> impl IntoResponse {
    let result = iris_core::validate_openui_lang(&payload.code);
    let status = if result.valid {
        StatusCode::OK
    } else {
        StatusCode::UNPROCESSABLE_ENTITY
    };
    (status, Json(result))
}

/// POST /api/agent/notify — push notification avec retry (Issue #3)
/// Body: { "title": "...", "message": "...", "severity": "CRITICAL|WARNING|INFO", "screen_id": "..." }
#[derive(serde::Deserialize)]
struct AgentNotifyPayload {
    title: String,
    #[serde(default)]
    message: String,
    #[serde(default = "default_notify_severity")]
    severity: String,
    #[serde(default)]
    screen_id: Option<String>,
    #[serde(default)]
    dashboard_url: Option<String>,
}
fn default_notify_severity() -> String {
    "INFO".to_string()
}

async fn post_agent_notify(
    State(state): State<AppState>,
    Json(payload): Json<AgentNotifyPayload>,
) -> impl IntoResponse {
    let severity = match payload.severity.to_ascii_uppercase().as_str() {
        "CRITICAL" => AlertSeverity::Critical,
        "WARNING" => AlertSeverity::Warning,
        _ => AlertSeverity::Info,
    };

    let alert = ActiveAlert {
        id: uuid::Uuid::new_v4().to_string(),
        severity,
        title: payload.title.clone(),
        message: payload.message.clone(),
        source: "section9-push".to_string(),
        dashboard_url: payload.dashboard_url,
        screen_id: payload.screen_id,
        triggered_at_epoch_ms: chrono::Utc::now().timestamp_millis(),
        acknowledged: false,
    };

    let alert_id = alert.id.clone();
    state.controller.trigger_alert(alert).await;

    Json(serde_json::json!({
        "status": "ok",
        "alert_id": alert_id,
        "title": payload.title,
        "severity": payload.severity,
    }))
    .into_response()
}

/// GET /ws/moshi — proxy WebSocket bidirectionnel vers Moshi
/// Le client Android/PWA se connecte ici ; Iris relaie les frames vers `state.moshi_ws_url`.
async fn ws_moshi_proxy_handler(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
) -> impl IntoResponse {
    let moshi_url = state.moshi_ws_url.clone();
    ws.on_upgrade(move |socket| handle_ws_moshi_proxy(socket, moshi_url))
}

async fn handle_ws_moshi_proxy(mut client_socket: WebSocket, moshi_url: String) {
    let upstream_connect = tokio::time::timeout(
        Duration::from_secs(10),
        tokio_tungstenite::connect_async(&moshi_url),
    )
    .await;

    let (upstream_ws, _) = match upstream_connect {
        Ok(Ok(pair)) => pair,
        Ok(Err(err)) => {
            warn!(%moshi_url, error = %err, "Failed to connect to Moshi upstream WebSocket");
            let _ = client_socket
                .send(Message::Text(
                    serde_json::json!({
                        "type": "error",
                        "error": "Moshi upstream unavailable"
                    })
                    .to_string()
                    .into(),
                ))
                .await;
            let _ = client_socket.close().await;
            return;
        }
        Err(_) => {
            warn!(%moshi_url, "Timed out connecting to Moshi upstream WebSocket");
            let _ = client_socket
                .send(Message::Text(
                    serde_json::json!({
                        "type": "error",
                        "error": "Moshi upstream connection timeout"
                    })
                    .to_string()
                    .into(),
                ))
                .await;
            let _ = client_socket.close().await;
            return;
        }
    };

    debug!(%moshi_url, "Connected to Moshi upstream WebSocket");

    let (mut client_tx, mut client_rx) = client_socket.split();
    let (mut upstream_tx, mut upstream_rx) = upstream_ws.split();

    let client_to_upstream = async {
        while let Some(Ok(msg)) = client_rx.next().await {
            let mapped = match msg {
                Message::Text(text) => Some(TungsteniteMessage::Text(text.to_string().into())),
                Message::Binary(bin) => Some(TungsteniteMessage::Binary(bin)),
                Message::Ping(ping) => Some(TungsteniteMessage::Ping(ping)),
                Message::Pong(pong) => Some(TungsteniteMessage::Pong(pong)),
                Message::Close(_) => {
                    let _ = upstream_tx.send(TungsteniteMessage::Close(None)).await;
                    break;
                }
            };
            if let Some(m) = mapped {
                if upstream_tx.send(m).await.is_err() {
                    break;
                }
            }
        }
    };

    let upstream_to_client = async {
        while let Some(Ok(msg)) = upstream_rx.next().await {
            let mapped = match msg {
                TungsteniteMessage::Text(text) => Some(Message::Text(text.to_string().into())),
                TungsteniteMessage::Binary(bin) => Some(Message::Binary(bin)),
                TungsteniteMessage::Ping(ping) => Some(Message::Ping(ping)),
                TungsteniteMessage::Pong(pong) => Some(Message::Pong(pong)),
                TungsteniteMessage::Close(_) => {
                    let _ = client_tx.send(Message::Close(None)).await;
                    break;
                }
                TungsteniteMessage::Frame(_) => None,
            };
            if let Some(m) = mapped {
                if client_tx.send(m).await.is_err() {
                    break;
                }
            }
        }
    };

    tokio::select! {
        _ = client_to_upstream => {},
        _ = upstream_to_client => {},
    }
}

// ─── AI-DLC HITL Approval Console ────────────────────────────────────────────

#[derive(Deserialize)]
struct HitlQuery {
    #[serde(default)]
    refresh: bool,
}

async fn get_hitl_decisions(
    State(state): State<AppState>,
    Query(query): Query<HitlQuery>,
) -> impl IntoResponse {
    let snap = if query.refresh {
        match state.amaraki.fetch_pending_decisions().await {
            Ok(upstream) if !upstream.is_empty() => {
                state.controller.merge_hitl_decisions(upstream).await
            }
            _ => state.controller.snapshot().await,
        }
    } else {
        state.controller.snapshot().await
    };

    let pending_count = snap
        .hitl_decisions
        .iter()
        .filter(|d| d.status == HitlDecisionStatus::Pending)
        .count();

    Json(serde_json::json!({
        "status": "ok",
        "pending_count": pending_count,
        "decisions": snap.hitl_decisions,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateHitlDecisionReq {
    #[serde(default)]
    id: String,
    #[serde(default = "default_hitl_source")]
    source: String,
    title: String,
    #[serde(default = "default_hitl_phase")]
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
    callback_url: Option<String>,
}

fn default_hitl_source() -> String {
    "amaraki".to_string()
}

fn default_hitl_phase() -> String {
    "Operations".to_string()
}

async fn create_hitl_decision(
    State(state): State<AppState>,
    Json(req): Json<CreateHitlDecisionReq>,
) -> impl IntoResponse {
    if req.title.trim().is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "title est requis" })),
        )
            .into_response();
    }

    let id = if req.id.trim().is_empty() {
        Uuid::new_v4().to_string()
    } else {
        req.id.trim().to_string()
    };

    let decision = HitlDecision {
        id: id.clone(),
        source: req.source,
        title: req.title,
        phase: req.phase,
        agent_name: req.agent_name,
        proposed_plan: req.proposed_plan,
        impact: req.impact,
        diff_summary: req.diff_summary,
        target_repo: req.target_repo,
        status: HitlDecisionStatus::Pending,
        decided_by: None,
        decision_comment: None,
        created_at: Utc::now().to_rfc3339(),
        decided_at: None,
        callback_url: req.callback_url,
    };

    let snap = state.controller.upsert_hitl_decision(decision).await;
    let created = snap.hitl_decisions.into_iter().find(|d| d.id == id);
    (
        StatusCode::CREATED,
        Json(serde_json::json!({
            "status": "pending",
            "decision": created,
        })),
    )
        .into_response()
}

#[derive(Deserialize, Default)]
struct HitlDecideReq {
    #[serde(default)]
    comment: Option<String>,
}

#[derive(Deserialize)]
struct AuditQuery {
    #[serde(default = "default_audit_limit")]
    limit: usize,
}

fn default_audit_limit() -> usize {
    50
}

async fn get_audit_log(
    State(state): State<AppState>,
    Query(query): Query<AuditQuery>,
) -> impl IntoResponse {
    let limit = query.limit.clamp(1, 200);
    match state.audit.read_recent(limit) {
        Ok(entries) => (
            StatusCode::OK,
            Json(serde_json::json!({
                "status": "ok",
                "count": entries.len(),
                "entries": entries,
            })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn approve_hitl_decision(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    identity: Option<Extension<AuthIdentity>>,
    req: Option<Json<HitlDecideReq>>,
) -> impl IntoResponse {
    handle_hitl_decision(state, headers, id, true, identity, req.map(|Json(r)| r)).await
}

async fn reject_hitl_decision(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    identity: Option<Extension<AuthIdentity>>,
    req: Option<Json<HitlDecideReq>>,
) -> impl IntoResponse {
    handle_hitl_decision(state, headers, id, false, identity, req.map(|Json(r)| r)).await
}

async fn handle_hitl_decision(
    state: AppState,
    headers: HeaderMap,
    id: String,
    approved: bool,
    identity: Option<Extension<AuthIdentity>>,
    req: Option<HitlDecideReq>,
) -> axum::response::Response {
    let start_ns = now_unix_nanos();
    let trace_ctx = extract_trace_context(&headers);
    let traceparent = trace_ctx.to_traceparent();
    let decided_by = decided_by_from_ext(identity.as_ref());
    let comment = req.and_then(|r| r.comment);

    match state
        .controller
        .decide_hitl(&id, approved, &decided_by, comment)
        .await
    {
        Ok(decision) => {
            let amaraki = Arc::clone(&state.amaraki);
            let decision_for_cb = decision.clone();
            let tp_for_cb = traceparent.clone();
            tokio::spawn(async move {
                if let Err(err) = amaraki
                    .submit_hitl_decision_with_trace(&decision_for_cb, Some(&tp_for_cb))
                    .await
                {
                    warn!(id = %decision_for_cb.id, error = %err, "HITL callback notification failed (local decision recorded)");
                }
            });
            record_audit_and_otlp(
                &state,
                &trace_ctx,
                identity.as_ref(),
                "hitl",
                if approved {
                    "hitl_approve"
                } else {
                    "hitl_reject"
                },
                Some(&decision.id),
                &decision.title,
                if approved { "approved" } else { "rejected" },
                None,
                start_ns,
                true,
            );
            with_traceparent(
                (
                    StatusCode::OK,
                    Json(serde_json::json!({
                        "status": if approved { "approved" } else { "rejected" },
                        "traceparent": traceparent,
                        "decision": decision,
                    })),
                )
                    .into_response(),
                &traceparent,
            )
        }
        Err(iris_core::IrisError::HitlDecisionNotFound(msg)) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": format!("Décision HITL introuvable: {msg}") })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use iris_application::StateRepository;
    use iris_core::{IrisPersistedState, Result as IrisResult};
    use iris_infrastructure::{JsonFileRepository, DEFAULT_JIRA_PR_VALIDATOR_URL};
    use tower::ServiceExt;

    struct InMemRepo;
    #[async_trait::async_trait]
    impl StateRepository for InMemRepo {
        async fn load(&self) -> IrisResult<IrisPersistedState> {
            Ok(JsonFileRepository::default_state())
        }
        async fn save(&self, _state: &IrisPersistedState) -> IrisResult<()> {
            Ok(())
        }
    }

    fn test_state(auth: AuthConfig, moshi_ws_url: String) -> AppState {
        test_state_with_endpoints(auth, moshi_ws_url, None, None)
    }

    fn test_state_with_endpoints(
        auth: AuthConfig,
        moshi_ws_url: String,
        amaraki_url: Option<String>,
        otlp_url: Option<String>,
    ) -> AppState {
        let controller =
            IrisController::new(JsonFileRepository::default_state(), Arc::new(InMemRepo));
        let mqtt = RumqttcAdapter::new(Arc::clone(&controller));
        let renderer = Arc::new(DashboardRenderer::from_env());
        let ender = Arc::new(EnderClient::from_env());
        let slack = Arc::new(SlackClient::from_env());
        let amaraki = Arc::new(match amaraki_url {
            Some(url) => AmarakiClient::with_base_url(url),
            None => AmarakiClient::from_env(),
        });
        let cockpit = Arc::new(JiraPrValidatorClient::with_base_url(
            DEFAULT_JIRA_PR_VALIDATOR_URL,
        ));
        let github = Arc::new(GitHubClient::new());
        let k8s = Arc::new(K8sClient::new());
        let runners_cache = Arc::new(tokio::sync::RwLock::new(None));
        let otlp = Arc::new(match otlp_url {
            Some(url) => OtlpExporter::with_endpoint(url, None),
            None => OtlpExporter::from_env(),
        });
        let audit = Arc::new(AuditLogger::new(
            std::env::temp_dir().join(format!("iris-route-audit-{}.jsonl", Uuid::new_v4())),
        ));
        AppState {
            controller,
            mqtt,
            renderer,
            ender,
            slack,
            amaraki,
            cockpit,
            github,
            k8s,
            runners_cache,
            otlp,
            audit,
            auth,
            moshi_ws_url,
        }
    }

    #[tokio::test]
    async fn mutant_routes_require_authentication() {
        let app = api_router(test_state(
            AuthConfig::for_tests(Some("secret-token"), Some("1234"), false),
            "ws://127.0.0.1:8998/ws".to_string(),
        ));

        for (path, body) in [
            ("/api/cluster/remediate", "{}"),
            ("/api/agents/trigger", r#"{"agentName":"a","prompt":"b"}"#),
            ("/api/printer3d/wake-and-print", "{}"),
            ("/api/voice/intent", r#"{"transcript":"hello"}"#),
            ("/api/hitl/decisions", r#"{"title":"Gate 1"}"#),
        ] {
            let req = Request::builder()
                .method("POST")
                .uri(path)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(body))
                .unwrap();
            let resp = app.clone().oneshot(req).await.unwrap();
            assert_eq!(
                resp.status(),
                StatusCode::UNAUTHORIZED,
                "route {path} must reject unauthenticated"
            );
        }

        // Public health check remains accessible
        let health_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/health")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(health_resp.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn kiosk_pin_login_sets_cookie_and_allows_hitl_approval() {
        let app = api_router(test_state(
            AuthConfig::for_tests(Some("secret-token"), Some("9876"), false),
            "ws://127.0.0.1:8998/ws".to_string(),
        ));

        // Login with kiosk PIN
        let login_req = Request::builder()
            .method("POST")
            .uri("/api/auth/login")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(r#"{"pin":"9876"}"#))
            .unwrap();
        let login_resp = app.clone().oneshot(login_req).await.unwrap();
        assert_eq!(login_resp.status(), StatusCode::OK);
        let set_cookie = login_resp
            .headers()
            .get(header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        assert!(set_cookie.contains("iris_session="));
        assert!(set_cookie.contains("HttpOnly"));
        let cookie_pair = set_cookie.split(';').next().unwrap().to_string();

        // Create HITL decision using session cookie
        let create_req = Request::builder()
            .method("POST")
            .uri("/api/hitl/decisions")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::COOKIE, &cookie_pair)
            .body(Body::from(
                r#"{"id":"gate-test-1","title":"Deploy v2","phase":"Operations","agentName":"amaraki","proposedPlan":"Upgrade","impact":"Zero downtime","diffSummary":"v1->v2"}"#,
            ))
            .unwrap();
        let create_resp = app.clone().oneshot(create_req).await.unwrap();
        assert_eq!(create_resp.status(), StatusCode::CREATED);

        // Approve using Bearer token
        let approve_req = Request::builder()
            .method("POST")
            .uri("/api/hitl/decisions/gate-test-1/approve")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::AUTHORIZATION, "Bearer secret-token")
            .body(Body::from(r#"{"comment":"Validé depuis Iris"}"#))
            .unwrap();
        let approve_resp = app.clone().oneshot(approve_req).await.unwrap();
        assert_eq!(approve_resp.status(), StatusCode::OK);

        // Verify GET /api/hitl/decisions shows 0 pending and 1 approved
        let list_resp = app
            .oneshot(
                Request::builder()
                    .uri("/api/hitl/decisions")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(list_resp.status(), StatusCode::OK);
        let body_bytes = axum::body::to_bytes(list_resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let json: Value = serde_json::from_slice(&body_bytes).unwrap();
        assert_eq!(json["pending_count"], 0);
        assert_eq!(json["decisions"][0]["status"], "approved");
    }

    #[tokio::test]
    async fn ws_moshi_proxy_relays_text_and_binary_bidirectionally() {
        // Spawn mock Moshi WebSocket server
        let mock_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mock_addr = mock_listener.local_addr().unwrap();
        tokio::spawn(async move {
            if let Ok((stream, _)) = mock_listener.accept().await {
                let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
                while let Some(Ok(msg)) = ws.next().await {
                    match msg {
                        TungsteniteMessage::Text(t) => {
                            let reply = format!("moshi-echo:{t}");
                            let _ = ws.send(TungsteniteMessage::Text(reply.into())).await;
                        }
                        TungsteniteMessage::Binary(b) => {
                            let _ = ws.send(TungsteniteMessage::Binary(b)).await;
                        }
                        TungsteniteMessage::Close(_) => break,
                        _ => {}
                    }
                }
            }
        });

        let app = api_router(test_state(
            AuthConfig::for_tests(Some("ws-secret"), None, false),
            format!("ws://{mock_addr}/ws"),
        ));

        let iris_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let iris_addr = iris_listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(iris_listener, app).await.unwrap();
        });

        let (mut client_ws, _) =
            tokio_tungstenite::connect_async(format!("ws://{iris_addr}/ws/moshi?token=ws-secret"))
                .await
                .unwrap();

        client_ws
            .send(TungsteniteMessage::Text("bonjour moshi".into()))
            .await
            .unwrap();
        let text_reply = client_ws.next().await.unwrap().unwrap();
        assert_eq!(
            text_reply,
            TungsteniteMessage::Text("moshi-echo:bonjour moshi".into())
        );

        let pcm_sample = vec![1u8, 2, 3, 4];
        client_ws
            .send(TungsteniteMessage::Binary(pcm_sample.clone().into()))
            .await
            .unwrap();
        let bin_reply = client_ws.next().await.unwrap().unwrap();
        assert_eq!(bin_reply, TungsteniteMessage::Binary(pcm_sample.into()));
    }

    #[tokio::test]
    async fn voice_intent_requires_confirmation_then_delegates_to_amaraki_with_otlp_and_audit() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let amaraki_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let amaraki_addr = amaraki_listener.local_addr().unwrap();
        let amaraki_req_log = Arc::new(tokio::sync::Mutex::new(Vec::<String>::new()));
        let amaraki_req_log_clone = Arc::clone(&amaraki_req_log);
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = amaraki_listener.accept().await {
                let mut buf = vec![0u8; 8192];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                amaraki_req_log_clone
                    .lock()
                    .await
                    .push(String::from_utf8_lossy(&buf[..n]).to_string());
                let body = r#"{"job_id":"job-v1-777","estimated_duration":30,"agent_selected":"mnemosyne-router"}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = socket.write_all(resp.as_bytes()).await;
            }
        });

        let otlp_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let otlp_addr = otlp_listener.local_addr().unwrap();
        let otlp_req_log = Arc::new(tokio::sync::Mutex::new(Vec::<String>::new()));
        let otlp_req_log_clone = Arc::clone(&otlp_req_log);
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = otlp_listener.accept().await {
                let mut buf = vec![0u8; 8192];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                otlp_req_log_clone
                    .lock()
                    .await
                    .push(String::from_utf8_lossy(&buf[..n]).to_string());
                let _ = socket
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}")
                    .await;
            }
        });

        let state = test_state_with_endpoints(
            AuthConfig::for_tests(Some("voice-token"), None, false),
            "ws://127.0.0.1:8998/ws".to_string(),
            Some(format!("http://{amaraki_addr}")),
            Some(format!("http://{otlp_addr}/v1/traces")),
        );
        let audit_path = state.audit.path().to_path_buf();
        let app = api_router(state);

        let incoming_tp = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
        let step1_req = Request::builder()
            .method("POST")
            .uri("/api/voice/intent")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::AUTHORIZATION, "Bearer voice-token")
            .header("traceparent", incoming_tp)
            .body(Body::from(r#"{"text":"Analyse le cluster jo3"}"#))
            .unwrap();
        let step1_resp = app.clone().oneshot(step1_req).await.unwrap();
        assert_eq!(step1_resp.status(), StatusCode::OK);
        let step1_tp = step1_resp
            .headers()
            .get("traceparent")
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        assert!(step1_tp.starts_with("00-4bf92f3577b34da6a3ce929d0e0e4736-"));

        let step1_body = axum::body::to_bytes(step1_resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let step1_json: Value = serde_json::from_slice(&step1_body).unwrap();
        assert_eq!(step1_json["requiresConfirmation"], true);
        let conf_id = step1_json["confirmationId"].as_str().unwrap().to_string();
        assert!(amaraki_req_log.lock().await.is_empty());

        let step2_req = Request::builder()
            .method("POST")
            .uri("/api/voice/intent")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::AUTHORIZATION, "Bearer voice-token")
            .header("traceparent", &step1_tp)
            .body(Body::from(format!(
                r#"{{"text":"Analyse le cluster jo3","confirmed":true,"confirmationId":"{conf_id}"}}"#
            )))
            .unwrap();
        let step2_resp = app.clone().oneshot(step2_req).await.unwrap();
        assert_eq!(step2_resp.status(), StatusCode::OK);

        let step2_body = axum::body::to_bytes(step2_resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let step2_json: Value = serde_json::from_slice(&step2_body).unwrap();
        assert_eq!(step2_json["requiresConfirmation"], false);
        assert_eq!(step2_json["jobId"], "job-v1-777");
        assert_eq!(step2_json["agentSelected"], "mnemosyne-router");

        let amaraki_reqs = amaraki_req_log.lock().await.clone();
        assert_eq!(amaraki_reqs.len(), 1);
        assert!(amaraki_reqs[0].contains("POST /api/v1/trigger"));
        assert!(amaraki_reqs[0].contains("4bf92f3577b34da6a3ce929d0e0e4736"));

        tokio::time::sleep(Duration::from_millis(80)).await;
        let otlp_reqs = otlp_req_log.lock().await.clone();
        assert!(!otlp_reqs.is_empty());
        assert!(otlp_reqs
            .iter()
            .any(|r| r.contains("4bf92f3577b34da6a3ce929d0e0e4736")
                && r.contains("iris.voice_intent_delegated")));

        let audit_resp = app
            .oneshot(
                Request::builder()
                    .uri("/api/audit?limit=10")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(audit_resp.status(), StatusCode::OK);
        let audit_bytes = axum::body::to_bytes(audit_resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let audit_json: Value = serde_json::from_slice(&audit_bytes).unwrap();
        assert_eq!(audit_json["count"], 2);
        assert_eq!(audit_json["entries"][0]["action"], "voice_intent_delegated");
        assert_eq!(audit_json["entries"][0]["jobId"], "job-v1-777");
        assert_eq!(
            audit_json["entries"][1]["action"],
            "voice_intent_confirmation_requested"
        );

        let _ = std::fs::remove_file(audit_path);
    }

    #[tokio::test]
    async fn cockpit_overview_aggregates_prs_agents_pipelines_and_gracefully_degrades() {
        let mock_app = Router::new()
            .route(
                "/api/prs",
                get(|| async {
                    Json(serde_json::json!({
                        "totalCount": 3,
                        "prs": [
                            {
                                "number": 11,
                                "title": "Feat: Cockpit Suiveur",
                                "url": "https://github.com/JZacharie/Iris/pull/11",
                                "repo": "Iris",
                                "nameWithOwner": "JZacharie/Iris",
                                "author": "JZacharie",
                                "isBot": false,
                                "isDraft": false,
                                "updatedAt": "2026-12-06T12:00:00Z",
                                "labels": [{"name": "status/in-review", "color": "0e8a16"}]
                            },
                            {
                                "number": 12,
                                "title": "chore(deps): update rust",
                                "url": "https://github.com/JZacharie/Iris/pull/12",
                                "repo": "Iris",
                                "nameWithOwner": "JZacharie/Iris",
                                "author": "renovate[bot]",
                                "isBot": true,
                                "isDraft": true,
                                "updatedAt": "2026-12-06T11:00:00Z",
                                "labels": []
                            }
                        ]
                    }))
                }),
            )
            .route(
                "/api/pipelines",
                get(|| async {
                    Json(serde_json::json!({
                        "reposChecked": 10,
                        "activeCount": 1,
                        "runningCount": 1,
                        "queuedCount": 0,
                        "failedRecentCount": 0,
                        "checkedAt": "2026-12-06T12:05:00Z",
                        "runs": [
                            {
                                "id": 9001,
                                "repo": "Iris",
                                "nameWithOwner": "JZacharie/Iris",
                                "workflowName": "CI",
                                "displayTitle": "cargo test",
                                "status": "in_progress",
                                "conclusion": null,
                                "headBranch": "feat/issue-11",
                                "htmlUrl": "https://github.com/JZacharie/Iris/actions/runs/9001",
                                "updatedAt": "2026-12-06T12:04:00Z",
                                "actor": "JZacharie"
                            }
                        ]
                    }))
                }),
            )
            .route(
                "/api/jobs/running",
                get(|| async {
                    Json(serde_json::json!({
                        "jobs": [
                            {
                                "job_id": "job-42",
                                "agent_name": "agent-issue-delivery",
                                "model": "Gemini 4 Hydrogen",
                                "status": "running",
                                "started_at": "2026-12-06T12:00:00Z",
                                "issue": {
                                    "repo": "JZacharie/Iris",
                                    "number": 11,
                                    "title": "Cockpit Suiveur",
                                    "url": "https://github.com/JZacharie/Iris/issues/11",
                                    "planned_tokens": 100000,
                                    "planned_tokens_label": "100k"
                                },
                                "token_usage": {
                                    "available": true,
                                    "total_tokens": 25000,
                                    "input_tokens": 20000,
                                    "output_tokens": 5000
                                }
                            }
                        ]
                    }))
                }),
            )
            .route(
                "/agents/avatars/agent-issue-delivery",
                get(|| async {
                    (
                        StatusCode::OK,
                        [(header::CONTENT_TYPE, "image/png")],
                        vec![137u8, 80, 78, 71],
                    )
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, mock_app).await;
        });

        let base_url = format!("http://{addr}");
        let mut state = test_state_with_endpoints(
            AuthConfig::for_tests(Some("secret"), None, false),
            "ws://127.0.0.1:8998/ws".to_string(),
            Some(base_url.clone()),
            None,
        );
        state.cockpit = Arc::new(JiraPrValidatorClient::with_base_url(&base_url));
        let app = api_router(state);

        // 1. Nominal aggregation without auth (public read-only route)
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/cockpit/overview")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let json: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["readOnly"], true);
        assert_eq!(json["cockpitUrl"], "https://jira-prs.p.zacharie.org/");
        assert_eq!(json["prs"]["available"], true);
        assert_eq!(json["prs"]["total"], 3);
        assert_eq!(json["prs"]["human"], 1);
        assert_eq!(json["prs"]["bot"], 1);
        assert_eq!(json["prs"]["draft"], 1);
        assert_eq!(json["agents"]["available"], true);
        assert_eq!(json["agents"]["runningCount"], 1);
        assert_eq!(
            json["agents"]["items"][0]["avatarUrl"],
            "/api/cockpit/agents/avatars/agent-issue-delivery"
        );
        assert_eq!(json["pipelines"]["available"], true);
        assert_eq!(json["pipelines"]["activeCount"], 1);

        // 2. Avatar proxy returns upstream PNG
        let avatar_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/cockpit/agents/avatars/agent-issue-delivery")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(avatar_resp.status(), StatusCode::OK);
        assert_eq!(
            avatar_resp.headers().get(header::CONTENT_TYPE).unwrap(),
            "image/png"
        );

        // 3. Graceful degradation when upstream services are unreachable
        let mut degraded_state = test_state_with_endpoints(
            AuthConfig::for_tests(None, None, false),
            "ws://127.0.0.1:8998/ws".to_string(),
            Some("http://127.0.0.1:9".to_string()),
            None,
        );
        degraded_state.cockpit =
            Arc::new(JiraPrValidatorClient::with_base_url("http://127.0.0.1:9"));
        let degraded_app = api_router(degraded_state);

        let degraded_resp = degraded_app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/cockpit/overview")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(degraded_resp.status(), StatusCode::OK);
        let degraded_body = axum::body::to_bytes(degraded_resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let degraded_json: Value = serde_json::from_slice(&degraded_body).unwrap();
        assert_eq!(degraded_json["readOnly"], true);
        assert_eq!(degraded_json["prs"]["available"], false);
        assert_eq!(degraded_json["agents"]["available"], false);
        assert_eq!(degraded_json["pipelines"]["available"], false);

        // Avatar fallback returns SVG 200 when Amaraki is unreachable
        let fallback_avatar = degraded_app
            .oneshot(
                Request::builder()
                    .uri("/api/cockpit/agents/avatars/unknown-agent")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(fallback_avatar.status(), StatusCode::OK);
        assert_eq!(
            fallback_avatar.headers().get(header::CONTENT_TYPE).unwrap(),
            "image/svg+xml"
        );
    }

    #[tokio::test]
    async fn openui_spec_poc_and_validate_routes_work() {
        let state = test_state(
            AuthConfig::for_tests(None, None, true),
            "ws://127.0.0.1:8998/ws".to_string(),
        );
        let app = api_router(state);

        let spec_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/openui/spec")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(spec_resp.status(), StatusCode::OK);
        let spec_body = axum::body::to_bytes(spec_resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let spec_json: Value = serde_json::from_slice(&spec_body).unwrap();
        assert_eq!(spec_json["standard"], "thesysdev/openui (OpenUI Lang)");

        let poc_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/openui/poc")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(poc_resp.status(), StatusCode::OK);
        let poc_body = axum::body::to_bytes(poc_resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let poc_json: Value = serde_json::from_slice(&poc_body).unwrap();
        assert_eq!(poc_json["examples"].as_array().unwrap().len(), 2);

        let bad_resp = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/openui/validate")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(r#"{"code":"root = ScriptTag(\"xss\")"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad_resp.status(), StatusCode::UNPROCESSABLE_ENTITY);
    }

    #[tokio::test]
    async fn reports_api_requires_auth_persists_atomically_and_filters_by_date() {
        let dir = std::env::temp_dir().join(format!("iris-reports-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let state_path = dir.join("iris_state.json");
        let repo = Arc::new(iris_infrastructure::JsonFileRepository::new(&state_path));
        let initial_state = repo.load().await.unwrap();
        let controller = IrisController::new(initial_state, repo.clone());
        let mut state = test_state(
            AuthConfig::for_tests(Some("test-token-123"), None, false),
            "ws://127.0.0.1:8998/ws".to_string(),
        );
        state.mqtt = RumqttcAdapter::new(Arc::clone(&controller));
        state.controller = controller;
        let app = api_router(state);

        // Unauthenticated POST must be rejected
        let unauth_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/reports")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        r#"{"date":"2026-12-15","executiveSummary":"Test"}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unauth_resp.status(), StatusCode::UNAUTHORIZED);

        // Authenticated POST with missing date must return 400
        let invalid_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/reports")
                    .header(header::AUTHORIZATION, "Bearer test-token-123")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(r#"{"date":"  ","executiveSummary":"Test"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(invalid_resp.status(), StatusCode::BAD_REQUEST);

        // Valid authenticated POST (supports snake_case & camelCase aliases)
        let payload = serde_json::json!({
            "date": "2026-12-15",
            "period": "daily",
            "title": "Synthèse quotidienne",
            "executive_summary": "Livraison de la page Rapports & Synthèses dans Iris.",
            "author": "amaraki",
            "metrics": {
                "active_repos": 3,
                "prs_merged": 5,
                "issues_resolved": 4,
                "key_gains": ["Visibilité quotidienne", "Persistance atomique"]
            },
            "entries": [
                {
                    "title": "Page ORG_REPORTS",
                    "what": "Ajout de GET/POST /api/reports et écran dédié",
                    "why": "Centraliser les synthèses Amaraki",
                    "gain": "Lecture claire Quoi/Pourquoi/Gain",
                    "repo": "JZacharie/Iris",
                    "links": [
                        { "label": "Issue #15", "url": "https://github.com/JZacharie/Iris/issues/15", "kind": "issue" }
                    ]
                }
            ]
        });

        let create_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/reports")
                    .header(header::AUTHORIZATION, "Bearer test-token-123")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(payload.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(create_resp.status(), StatusCode::CREATED);

        // Second report for another date
        let payload2 = serde_json::json!({
            "date": "2026-12-14",
            "period": "daily",
            "executiveSummary": "Maintenance cluster jo3.",
            "entries": [
                { "title": "Upgrade ArgoCD", "what": "Bump v2.13", "why": "Sécurité", "gain": "Stabilité", "repo": "JZacharie/jo3" }
            ]
        });
        let create_resp2 = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/reports")
                    .header(header::AUTHORIZATION, "Bearer test-token-123")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(payload2.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(create_resp2.status(), StatusCode::CREATED);

        // GET /api/reports?date=2026-12-15 returns only matching date
        let get_filtered = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/reports?date=2026-12-15")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(get_filtered.status(), StatusCode::OK);
        let body = axum::body::to_bytes(get_filtered.into_body(), usize::MAX)
            .await
            .unwrap();
        let list: Vec<ActivityReport> = serde_json::from_slice(&body).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].date, "2026-12-15");
        assert_eq!(list[0].metrics.prs_merged, 5);
        assert_eq!(list[0].entries[0].repo, "JZacharie/Iris");

        // Verify atomic persistence on disk by reloading a fresh repository
        let reloaded = iris_infrastructure::JsonFileRepository::new(&state_path)
            .load()
            .await
            .unwrap();
        assert_eq!(reloaded.reports.len(), 2);
        assert_eq!(reloaded.reports[0].date, "2026-12-15");
        assert_eq!(reloaded.reports[1].date, "2026-12-14");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn moshi_issues_post_and_source_filter_roundtrip() {
        let dir = std::env::temp_dir().join(format!("iris-issues-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let state_path = dir.join("iris_state.json");
        let repo = Arc::new(iris_infrastructure::JsonFileRepository::new(&state_path));
        let initial_state = repo.load().await.unwrap();
        let controller = IrisController::new(initial_state, repo);
        let mut state = test_state(
            AuthConfig::for_tests(Some("test-token-123"), None, false),
            "ws://127.0.0.1:8998/ws".to_string(),
        );
        state.mqtt = RumqttcAdapter::new(Arc::clone(&controller));
        state.controller = controller;
        let app = api_router(state);

        let unauth_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/issues")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(r#"{"repo":"JZacharie/Moshi","title":"Test"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unauth_resp.status(), StatusCode::UNAUTHORIZED);

        for (num, source) in [(11, "mobile"), (12, "desktop")] {
            let payload = serde_json::json!({
                "repo": "JZacharie/Moshi",
                "number": num,
                "title": format!("Issue #{num}"),
                "body": "Body",
                "html_url": format!("https://github.com/JZacharie/Moshi/issues/{num}"),
                "labels": ["bmad-ready"],
                "source": source
            });
            let resp = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/api/issues")
                        .header(header::AUTHORIZATION, "Bearer test-token-123")
                        .header(header::CONTENT_TYPE, "application/json")
                        .body(Body::from(payload.to_string()))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::CREATED);
        }

        let filtered = app
            .oneshot(
                Request::builder()
                    .uri("/api/issues?source=mobile")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(filtered.status(), StatusCode::OK);
        let body = axum::body::to_bytes(filtered.into_body(), usize::MAX)
            .await
            .unwrap();
        let list: Vec<MoshiIssue> = serde_json::from_slice(&body).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].source, "mobile");
        assert_eq!(list[0].number, Some(11));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
