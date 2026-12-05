use chrono::Utc;
use iris_core::{Result, VoiceIntentResult};

use crate::amaraki_client::{AmarakiClient, AmarakiTriggerV1Request};

/// Voice intent engine delegating dynamic resolution to Amaraki (`POST /api/v1/trigger`)
/// backed by Mnemosyne, with explicit UI HITL confirmation before mutating execution.
pub struct VoiceIntentEngine;

impl VoiceIntentEngine {
    /// Builds a pending confirmation response before delegating a mutating voice instruction
    /// to Amaraki/Mnemosyne.
    pub fn prepare_confirmation(
        text: &str,
        confirmation_id: &str,
        traceparent: &str,
    ) -> VoiceIntentResult {
        let trimmed = text.trim();
        VoiceIntentResult {
            raw_text: trimmed.to_string(),
            intent_type: "CONFIRMATION_REQUIRED".to_string(),
            spoken_reply: format!(
                "Confirmation requise avant exécution via Amaraki : « {trimmed} »."
            ),
            target_screen_id: None,
            action_executed: None,
            requires_confirmation: true,
            confirmation_id: Some(confirmation_id.to_string()),
            traceparent: Some(traceparent.to_string()),
            job_id: None,
            agent_selected: None,
            timestamp_epoch_ms: Utc::now().timestamp_millis(),
        }
    }

    /// Builds the `POST /api/v1/trigger` payload for Amaraki + Mnemosyne dynamic orchestration.
    pub fn build_trigger_request(
        text: &str,
        traceparent: &str,
        session_id: Option<&str>,
    ) -> AmarakiTriggerV1Request {
        AmarakiTriggerV1Request {
            instruction: text.trim().to_string(),
            context: Some(serde_json::json!({
                "source": "iris-voice",
                "traceparent": traceparent,
            })),
            session_id: session_id
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned),
            callback_url: None,
            agent: None,
        }
    }

    /// Delegates confirmed voice intent resolution and execution to Amaraki (`POST /api/v1/trigger`),
    /// propagating `traceparent` for OpenObserve correlation.
    pub async fn delegate_to_amaraki(
        amaraki: &AmarakiClient,
        text: &str,
        traceparent: &str,
        session_id: Option<&str>,
    ) -> Result<VoiceIntentResult> {
        let req = Self::build_trigger_request(text, traceparent, session_id);
        let resp = amaraki.trigger_v1(&req, Some(traceparent)).await?;
        let agent = if resp.agent_selected.trim().is_empty() {
            "amaraki-orchestrator".to_string()
        } else {
            resp.agent_selected.clone()
        };

        Ok(VoiceIntentResult {
            raw_text: text.trim().to_string(),
            intent_type: "AMARAKI_DELEGATED".to_string(),
            spoken_reply: format!(
                "Instruction transmise à Amaraki ({agent}, job {}).",
                resp.job_id
            ),
            target_screen_id: Some("org-agents".to_string()),
            action_executed: Some(format!("amaraki_v1:{agent}:{}", resp.job_id)),
            requires_confirmation: false,
            confirmation_id: None,
            traceparent: Some(traceparent.to_string()),
            job_id: Some(resp.job_id),
            agent_selected: Some(agent),
            timestamp_epoch_ms: Utc::now().timestamp_millis(),
        })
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
    fn prepare_confirmation_requires_hitl_and_carries_traceparent() {
        let tp = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
        let res = VoiceIntentEngine::prepare_confirmation("Lance un diagnostic", "conf-1", tp);
        assert_eq!(res.intent_type, "CONFIRMATION_REQUIRED");
        assert!(res.requires_confirmation);
        assert_eq!(res.confirmation_id.as_deref(), Some("conf-1"));
        assert_eq!(res.traceparent.as_deref(), Some(tp));
        assert!(res.action_executed.is_none());
    }

    #[tokio::test]
    async fn delegates_voice_intent_to_amaraki_v1_trigger_with_traceparent() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let captured = Arc::new(Mutex::new(String::new()));
        let captured_clone = Arc::clone(&captured);

        tokio::spawn(async move {
            if let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = vec![0u8; 8192];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                *captured_clone.lock().await = String::from_utf8_lossy(&buf[..n]).to_string();
                let body = r#"{"job_id":"job-mnemo-42","estimated_duration":45,"agent_selected":"agent-k8s-diagnostician"}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = socket.write_all(resp.as_bytes()).await;
            }
        });

        let amaraki = AmarakiClient::with_base_url(format!("http://{addr}"));
        let tp = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
        let res = VoiceIntentEngine::delegate_to_amaraki(
            &amaraki,
            "Vérifie la santé du cluster",
            tp,
            Some("sess-9"),
        )
        .await
        .unwrap();

        assert_eq!(res.intent_type, "AMARAKI_DELEGATED");
        assert!(!res.requires_confirmation);
        assert_eq!(res.job_id.as_deref(), Some("job-mnemo-42"));
        assert_eq!(
            res.agent_selected.as_deref(),
            Some("agent-k8s-diagnostician")
        );
        assert_eq!(res.traceparent.as_deref(), Some(tp));

        let raw_req = captured.lock().await.clone();
        assert!(raw_req.contains("POST /api/v1/trigger"));
        assert!(raw_req
            .to_ascii_lowercase()
            .contains(&format!("traceparent: {tp}")));
        assert!(raw_req.contains("Vérifie la santé du cluster"));
        assert!(raw_req.contains("sess-9"));
    }
}
