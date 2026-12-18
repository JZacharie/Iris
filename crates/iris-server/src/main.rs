mod assets;
mod auth;
mod config;
mod org_sync;
mod routes;

use std::sync::Arc;

use axum::http::{header, HeaderName, HeaderValue, Method};
use iris_application::{IrisController, StateRepository};
use iris_infrastructure::{DashboardRenderer, JsonFileRepository, RumqttcAdapter};
use tower_http::cors::{AllowOrigin, CorsLayer};
use tower_http::trace::TraceLayer;
use tracing::info;
use tracing_subscriber::EnvFilter;

use crate::assets::serve_static;
use crate::auth::{security_headers, AuthConfig};
use crate::config::ServerConfig;
use crate::routes::{api_router, AppState};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("iris=info,info")),
        )
        .init();

    let cfg = ServerConfig::from_env();
    let repo = Arc::new(JsonFileRepository::new(&cfg.state_file));
    let mut initial = repo.load().await?;

    if let Some(host) = cfg.mqtt_host_override {
        initial.settings.mqtt.broker_host = host;
    }
    if let Some(port) = cfg.mqtt_port_override {
        initial.settings.mqtt.broker_port = port;
    }

    let controller = IrisController::new(initial.clone(), repo);
    controller.spawn_rotation_loop();
    org_sync::spawn_org_sync_loop(Arc::clone(&controller));

    let mqtt = RumqttcAdapter::new(Arc::clone(&controller));
    controller
        .set_mqtt_publisher(Arc::clone(&mqtt) as Arc<dyn iris_application::MqttPublisher>)
        .await;
    mqtt.connect(initial.settings.mqtt).await;

    let renderer = Arc::new(DashboardRenderer::from_env());
    DashboardRenderer::spawn_background_refresher(
        Arc::clone(&renderer),
        Arc::clone(&controller),
        std::time::Duration::from_secs(60),
    );

    let ender = Arc::new(iris_infrastructure::EnderClient::from_env());
    let slack = Arc::new(iris_infrastructure::SlackClient::from_env());
    let amaraki = Arc::new(iris_infrastructure::AmarakiClient::from_env());
    let cockpit = Arc::new(iris_infrastructure::JiraPrValidatorClient::with_base_url(
        &cfg.jira_pr_validator_url,
    ));
    let github = Arc::new(iris_infrastructure::GitHubClient::new());
    let k8s = Arc::new(iris_infrastructure::K8sClient::new());
    let runners_cache = Arc::new(tokio::sync::RwLock::new(None));
    let otlp = Arc::new(iris_infrastructure::OtlpExporter::from_env());
    let audit = Arc::new(iris_infrastructure::AuditLogger::from_env_or_state_dir(
        &cfg.state_file,
    ));
    let auth = AuthConfig::from_env();
    let moshi_ws_url = std::env::var("IRIS_MOSHI_WS_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "ws://moshi.moshi.svc.cluster.local:8998/ws".to_string());

    let app_state = AppState {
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
    };

    let cors = build_cors_layer();

    let app = api_router(app_state)
        .fallback(serve_static)
        .layer(cors)
        .layer(axum::middleware::from_fn(security_headers))
        .layer(TraceLayer::new_for_http());

    let listener = tokio::net::TcpListener::bind(&cfg.listen_addr).await?;
    info!(addr = %cfg.listen_addr, "Iris Rust server listening");
    axum::serve(listener, app).await?;
    Ok(())
}

fn build_cors_layer() -> CorsLayer {
    let raw_origins = std::env::var("IRIS_ALLOWED_ORIGINS").unwrap_or_else(|_| {
        "https://iris.zacharie.org,http://localhost:8080,http://127.0.0.1:8080".to_string()
    });
    let origins: Vec<HeaderValue> = raw_origins
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .filter_map(|s| HeaderValue::from_str(s).ok())
        .collect();

    CorsLayer::new()
        .allow_origin(AllowOrigin::list(origins))
        .allow_methods([Method::GET, Method::POST, Method::DELETE, Method::OPTIONS])
        .allow_headers([
            header::AUTHORIZATION,
            header::CONTENT_TYPE,
            HeaderName::from_static("x-iris-pin"),
        ])
        .allow_credentials(true)
}
