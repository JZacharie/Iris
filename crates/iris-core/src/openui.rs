use crate::model::{GitHubPrSummary, InfraStatus};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

pub const MAX_OPENUI_BYTES: usize = 32 * 1024;
pub const MAX_OPENUI_LINES: usize = 200;
pub const MAX_OPENUI_DEPTH: usize = 12;

pub const ALLOWED_COMPONENTS: &[&str] = &[
    "Card",
    "Header",
    "StatusBadge",
    "MetricGrid",
    "MetricTile",
    "Table",
    "BarChart",
    "Series",
    "ActionBar",
    "ActionButton",
    "Alert",
    "Text",
    "List",
];

pub const ALLOWED_ACTIONS: &[&str] = &[
    "open_url",
    "cluster_diagnose",
    "refresh_cockpit",
    "copy_text",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenUiComponentSpec {
    pub name: &'static str,
    pub signature: &'static str,
    pub description: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenUiCatalogSpec {
    pub standard: &'static str,
    pub version: &'static str,
    pub components: Vec<OpenUiComponentSpec>,
    pub allowed_actions: Vec<&'static str>,
    pub system_prompt: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenUiValidationIssue {
    pub line: usize,
    pub severity: String,
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenUiValidationResult {
    pub valid: bool,
    pub line_count: usize,
    pub node_count: usize,
    pub has_root: bool,
    pub components_used: Vec<String>,
    pub issues: Vec<OpenUiValidationIssue>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenUiPocExample {
    pub id: String,
    pub title: String,
    pub description: String,
    pub code: String,
    pub validation: OpenUiValidationResult,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenUiPocBundle {
    pub standard: &'static str,
    pub generated_at_epoch_ms: i64,
    pub examples: Vec<OpenUiPocExample>,
}

pub fn openui_catalog_spec() -> OpenUiCatalogSpec {
    let components = vec![
        OpenUiComponentSpec {
            name: "Card",
            signature: "Card(children: Component[])",
            description: "Conteneur principal regroupant en-tête, métriques, tableaux et actions.",
        },
        OpenUiComponentSpec {
            name: "Header",
            signature: "Header(title: string, subtitle?: string)",
            description: "En-tête structuré avec titre et sous-titre.",
        },
        OpenUiComponentSpec {
            name: "StatusBadge",
            signature: "StatusBadge(label: string, tone: \"ok\"|\"warn\"|\"crit\"|\"info\")",
            description: "Pastille de statut colorée.",
        },
        OpenUiComponentSpec {
            name: "MetricGrid",
            signature: "MetricGrid(tiles: MetricTile[])",
            description: "Grille responsive de tuiles KPI.",
        },
        OpenUiComponentSpec {
            name: "MetricTile",
            signature: "MetricTile(label: string, value: string, sub?: string, tone?: string)",
            description: "Tuile KPI individuelle.",
        },
        OpenUiComponentSpec {
            name: "Table",
            signature: "Table(columns: string[], rows: string[][])",
            description: "Tableau structuré à colonnes et lignes.",
        },
        OpenUiComponentSpec {
            name: "BarChart",
            signature: "BarChart(labels: string[], series: Series[])",
            description: "Histogramme SVG/DOM léger sans dépendance externe.",
        },
        OpenUiComponentSpec {
            name: "Series",
            signature: "Series(name: string, values: number[])",
            description: "Série numérique pour BarChart.",
        },
        OpenUiComponentSpec {
            name: "ActionBar",
            signature: "ActionBar(buttons: ActionButton[])",
            description: "Barre d'actions HITL sécurisées.",
        },
        OpenUiComponentSpec {
            name: "ActionButton",
            signature:
                "ActionButton(label: string, action: string, target?: string, tone?: string)",
            description: "Bouton déclenchant uniquement une action autorisée.",
        },
        OpenUiComponentSpec {
            name: "Alert",
            signature:
                "Alert(title: string, message: string, tone: \"ok\"|\"warn\"|\"crit\"|\"info\")",
            description: "Bannière d'alerte ou de recommandation.",
        },
        OpenUiComponentSpec {
            name: "Text",
            signature: "Text(content: string)",
            description: "Paragraphe de texte brut (échappé automatiquement).",
        },
        OpenUiComponentSpec {
            name: "List",
            signature: "List(items: string[])",
            description: "Liste à puces sécurisée.",
        },
    ];

    let mut prompt = String::from(
        "Tu peux répondre avec un bloc ```openui en utilisant exclusivement OpenUI Lang.\n\
         Syntaxe : une assignation par ligne `identifiant = Composant(arg1, arg2, ...)` avec `root = ...` en point d'entrée.\n\
         Règles strictes : n'émets aucun HTML brut, aucun script, aucune URL javascript:/data:. Composants autorisés :\n",
    );
    for c in &components {
        prompt.push_str("- ");
        prompt.push_str(c.signature);
        prompt.push_str(" : ");
        prompt.push_str(c.description);
        prompt.push('\n');
    }
    prompt.push_str("Actions ActionButton autorisées : ");
    prompt.push_str(&ALLOWED_ACTIONS.join(", "));
    prompt.push('.');

    OpenUiCatalogSpec {
        standard: "thesysdev/openui (OpenUI Lang)",
        version: "0.1.0-iris-poc",
        components,
        allowed_actions: ALLOWED_ACTIONS.to_vec(),
        system_prompt: prompt,
    }
}

pub fn escape_openui_str(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 2);
    out.push('"');
    for ch in input.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => {}
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

pub fn is_safe_openui_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("javascript:")
        || lower.starts_with("data:")
        || lower.starts_with("vbscript:")
        || lower.starts_with("file:")
    {
        return false;
    }
    lower.starts_with("https://")
        || lower.starts_with("http://")
        || (trimmed.starts_with('/') && !trimmed.starts_with("//"))
}

fn is_valid_identifier(ident: &str) -> bool {
    if ident.is_empty() || ident.len() > 64 {
        return false;
    }
    if matches!(ident, "__proto__" | "constructor" | "prototype") {
        return false;
    }
    let mut chars = ident.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn split_top_level_args(input: &str) -> Result<Vec<String>, String> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut in_string = false;
    let mut escaped = false;
    let mut paren_depth: usize = 0;
    let mut bracket_depth: usize = 0;

    for ch in input.chars() {
        if in_string {
            current.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }
        match ch {
            '"' => {
                in_string = true;
                current.push(ch);
            }
            '(' => {
                paren_depth += 1;
                if paren_depth + bracket_depth > MAX_OPENUI_DEPTH {
                    return Err("Profondeur d'imbrication maximale dépassée".to_string());
                }
                current.push(ch);
            }
            ')' => {
                if paren_depth == 0 {
                    return Err("Parenthèse fermante inattendue".to_string());
                }
                paren_depth -= 1;
                current.push(ch);
            }
            '[' => {
                bracket_depth += 1;
                if paren_depth + bracket_depth > MAX_OPENUI_DEPTH {
                    return Err("Profondeur d'imbrication maximale dépassée".to_string());
                }
                current.push(ch);
            }
            ']' => {
                if bracket_depth == 0 {
                    return Err("Crochet fermant inattendu".to_string());
                }
                bracket_depth -= 1;
                current.push(ch);
            }
            ',' if paren_depth == 0 && bracket_depth == 0 => {
                let trimmed = current.trim().to_string();
                if !trimmed.is_empty() {
                    args.push(trimmed);
                }
                current.clear();
            }
            _ => current.push(ch),
        }
    }

    if in_string {
        return Err("Chaîne de caractères non fermée".to_string());
    }
    if paren_depth != 0 || bracket_depth != 0 {
        return Err("Délimiteurs non équilibrés".to_string());
    }
    let trimmed = current.trim().to_string();
    if !trimmed.is_empty() {
        args.push(trimmed);
    }
    Ok(args)
}

fn unquote_str(arg: &str) -> Option<String> {
    let trimmed = arg.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        Some(trimmed[1..trimmed.len() - 1].to_string())
    } else {
        None
    }
}

fn scan_xss_and_urls(
    line_num: usize,
    component: &str,
    args_str: &str,
    issues: &mut Vec<OpenUiValidationIssue>,
) {
    let lower = args_str.to_ascii_lowercase();
    if lower.contains("javascript:")
        || lower.contains("vbscript:")
        || lower.contains("data:text/html")
    {
        issues.push(OpenUiValidationIssue {
            line: line_num,
            severity: "error".to_string(),
            code: "DANGEROUS_URI".to_string(),
            message: "Schéma URI dangereux détecté (javascript:/vbscript:/data:text/html)."
                .to_string(),
        });
    }

    if component == "ActionButton" {
        if let Ok(args) = split_top_level_args(args_str) {
            if let Some(action_arg) = args.get(1).and_then(|a| unquote_str(a)) {
                if !ALLOWED_ACTIONS.contains(&action_arg.as_str()) {
                    issues.push(OpenUiValidationIssue {
                        line: line_num,
                        severity: "error".to_string(),
                        code: "DISALLOWED_ACTION".to_string(),
                        message: format!("ActionButton non autorisée : '{action_arg}'."),
                    });
                } else if action_arg == "open_url" {
                    if let Some(target_arg) = args.get(2).and_then(|a| unquote_str(a)) {
                        if !is_safe_openui_url(&target_arg) {
                            issues.push(OpenUiValidationIssue {
                                line: line_num,
                                severity: "error".to_string(),
                                code: "UNSAFE_URL".to_string(),
                                message: format!(
                                    "URL cible refusée pour open_url : '{target_arg}'."
                                ),
                            });
                        }
                    }
                }
            }
        }
    }
}

pub fn validate_openui_lang(source: &str) -> OpenUiValidationResult {
    let mut issues = Vec::new();
    let mut components_set = HashSet::new();
    let mut components_used = Vec::new();
    let mut nodes: HashMap<String, usize> = HashMap::new();
    let mut line_count = 0usize;

    if source.len() > MAX_OPENUI_BYTES {
        issues.push(OpenUiValidationIssue {
            line: 0,
            severity: "error".to_string(),
            code: "PAYLOAD_TOO_LARGE".to_string(),
            message: format!(
                "Payload trop volumineux ({} octets > {MAX_OPENUI_BYTES}).",
                source.len()
            ),
        });
        return OpenUiValidationResult {
            valid: false,
            line_count: 0,
            node_count: 0,
            has_root: false,
            components_used,
            issues,
        };
    }

    for (idx, raw_line) in source.lines().enumerate() {
        let line_num = idx + 1;
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with("//") {
            continue;
        }
        line_count += 1;
        if line_count > MAX_OPENUI_LINES {
            issues.push(OpenUiValidationIssue {
                line: line_num,
                severity: "error".to_string(),
                code: "TOO_MANY_LINES".to_string(),
                message: format!("Nombre maximal de lignes dépassé (> {MAX_OPENUI_LINES})."),
            });
            break;
        }

        let Some((lhs_raw, rhs_raw)) = line.split_once('=') else {
            issues.push(OpenUiValidationIssue {
                line: line_num,
                severity: "error".to_string(),
                code: "SYNTAX_ERROR".to_string(),
                message: "Assignation attendue au format `id = Composant(...)`.".to_string(),
            });
            continue;
        };

        let ident = lhs_raw.trim();
        if !is_valid_identifier(ident) {
            issues.push(OpenUiValidationIssue {
                line: line_num,
                severity: "error".to_string(),
                code: "INVALID_IDENTIFIER".to_string(),
                message: format!("Identifiant interdit ou invalide : '{ident}'."),
            });
            continue;
        }

        let rhs = rhs_raw.trim();
        if rhs.starts_with('[') && rhs.ends_with(']') {
            nodes.insert(ident.to_string(), line_num);
            continue;
        }

        let Some(open_paren) = rhs.find('(') else {
            issues.push(OpenUiValidationIssue {
                line: line_num,
                severity: "error".to_string(),
                code: "SYNTAX_ERROR".to_string(),
                message: "Expression attendue : `Composant(...)` ou `[...]`.".to_string(),
            });
            continue;
        };
        if !rhs.ends_with(')') {
            issues.push(OpenUiValidationIssue {
                line: line_num,
                severity: "error".to_string(),
                code: "SYNTAX_ERROR".to_string(),
                message: "Parenthèse fermante manquante en fin d'expression.".to_string(),
            });
            continue;
        }

        let comp_name = rhs[..open_paren].trim();
        if !ALLOWED_COMPONENTS.contains(&comp_name) {
            issues.push(OpenUiValidationIssue {
                line: line_num,
                severity: "error".to_string(),
                code: "DISALLOWED_COMPONENT".to_string(),
                message: format!("Composant non autorisé par le catalogue Iris : '{comp_name}'."),
            });
            continue;
        }

        let args_str = &rhs[open_paren + 1..rhs.len() - 1];
        if let Err(err) = split_top_level_args(args_str) {
            issues.push(OpenUiValidationIssue {
                line: line_num,
                severity: "error".to_string(),
                code: "INVALID_ARGS".to_string(),
                message: err,
            });
            continue;
        }

        scan_xss_and_urls(line_num, comp_name, args_str, &mut issues);

        if components_set.insert(comp_name.to_string()) {
            components_used.push(comp_name.to_string());
        }
        nodes.insert(ident.to_string(), line_num);
    }

    let has_root = nodes.contains_key("root");
    if !has_root {
        issues.push(OpenUiValidationIssue {
            line: 0,
            severity: "warning".to_string(),
            code: "MISSING_ROOT".to_string(),
            message: "Aucun nœud `root = ...` défini.".to_string(),
        });
    }

    let has_errors = issues.iter().any(|i| i.severity == "error");
    OpenUiValidationResult {
        valid: !has_errors && has_root,
        line_count,
        node_count: nodes.len(),
        has_root,
        components_used,
        issues,
    }
}

pub fn build_k8s_cluster_openui(infra: &InfraStatus) -> String {
    let (nodes_ready, nodes_total, pods_running, pods_total, services_total) =
        if let Some(c) = infra.kusanagi.as_ref().and_then(|k| k.cluster.as_ref()) {
            (
                c.nodes_ready,
                c.nodes_total,
                c.pods_running,
                c.pods_total,
                c.services_total,
            )
        } else if let Some(c) = &infra.cluster {
            (c.nodes_ready, c.nodes_total, 0, 0, 0)
        } else {
            (0, 0, 0, 0, 0)
        };

    let (argo_healthy, argo_total, argo_degraded, argo_out_of_sync) =
        if let Some(a) = infra.kusanagi.as_ref().and_then(|k| k.argocd.as_ref()) {
            (a.healthy, a.total, a.degraded, a.out_of_sync)
        } else {
            (0, 0, 0, 0)
        };

    let (crit_alerts, warn_alerts) =
        if let Some(al) = infra.kusanagi.as_ref().and_then(|k| k.alerts.as_ref()) {
            (al.critical_count, al.warning_count)
        } else {
            (0, 0)
        };

    let offline_count = infra
        .cluster
        .as_ref()
        .map(|c| c.offline_nodes.len())
        .unwrap_or(0);

    let (tone, badge_label) = if crit_alerts > 0 || argo_degraded > 0 || offline_count > 0 {
        ("crit", "Attention requise")
    } else if warn_alerts > 0 || argo_out_of_sync > 0 || nodes_total == 0 {
        ("warn", "Dégradation mineure / En attente")
    } else {
        ("ok", "Cluster nominal")
    };

    let mut lines = Vec::new();
    lines.push("root = Card([header, badge, metrics, chart, table, actions])".to_string());
    lines.push(
        "header = Header(\"Synthèse Cluster K8s jo3\", \"Rendu dynamique OpenUI Lang depuis l'état temps réel Iris\")"
            .to_string(),
    );
    lines.push(format!(
        "badge = StatusBadge({}, {})",
        escape_openui_str(badge_label),
        escape_openui_str(tone)
    ));
    lines.push("metrics = MetricGrid([m_nodes, m_pods, m_argo, m_alerts])".to_string());
    lines.push(format!(
        "m_nodes = MetricTile(\"Nœuds Ready\", {}, {}, {})",
        escape_openui_str(&format!("{nodes_ready}/{nodes_total}")),
        escape_openui_str(&format!("{offline_count} hors-ligne")),
        escape_openui_str(if offline_count > 0 { "crit" } else { "ok" })
    ));
    lines.push(format!(
        "m_pods = MetricTile(\"Pods Running\", {}, {}, \"info\")",
        escape_openui_str(&format!("{pods_running}/{pods_total}")),
        escape_openui_str(&format!("{services_total} services K8s"))
    ));
    lines.push(format!(
        "m_argo = MetricTile(\"ArgoCD Healthy\", {}, {}, {})",
        escape_openui_str(&format!("{argo_healthy}/{argo_total}")),
        escape_openui_str(&format!(
            "{argo_out_of_sync} OutOfSync • {argo_degraded} Degraded"
        )),
        escape_openui_str(if argo_degraded > 0 {
            "crit"
        } else if argo_out_of_sync > 0 {
            "warn"
        } else {
            "ok"
        })
    ));
    lines.push(format!(
        "m_alerts = MetricTile(\"Alertes\", {}, {}, {})",
        escape_openui_str(&format!("{crit_alerts} crit / {warn_alerts} warn")),
        escape_openui_str("Prometheus & OpenObserve"),
        escape_openui_str(if crit_alerts > 0 {
            "crit"
        } else if warn_alerts > 0 {
            "warn"
        } else {
            "ok"
        })
    ));
    lines.push(
        "chart = BarChart([\"Nœuds\", \"Argo Healthy\", \"OutOfSync\", \"Alertes\"], [s_cluster])"
            .to_string(),
    );
    lines.push(format!(
        "s_cluster = Series(\"jo3\", [{nodes_ready}, {argo_healthy}, {argo_out_of_sync}, {}])",
        crit_alerts + warn_alerts
    ));
    lines.push(format!(
        "table = Table([\"Composant\", \"État\", \"Détail\"], [[\"Kubernetes\", {}, {}], [\"ArgoCD\", {}, {}], [\"Alerting\", {}, {}]])",
        escape_openui_str(if offline_count == 0 && nodes_total > 0 { "OK" } else { "Vérifier" }),
        escape_openui_str(&format!("{nodes_ready}/{nodes_total} nœuds prêts")),
        escape_openui_str(if argo_degraded == 0 { "Synced" } else { "Degraded" }),
        escape_openui_str(&format!("{argo_healthy}/{argo_total} apps saines")),
        escape_openui_str(if crit_alerts == 0 { "Calme" } else { "Actif" }),
        escape_openui_str(&format!("{crit_alerts} critiques, {warn_alerts} warnings"))
    ));
    lines.push("actions = ActionBar([btn_diag, btn_grafana])".to_string());
    lines.push(
        "btn_diag = ActionButton(\"🩺 Diagnostiquer K8s\", \"cluster_diagnose\", \"\", \"primary\")"
            .to_string(),
    );
    lines.push(
        "btn_grafana = ActionButton(\"📊 Ouvrir Grafana\", \"open_url\", \"https://grafana.zacharie.org/\", \"info\")"
            .to_string(),
    );

    lines.join("\n")
}

pub fn build_pr_validation_openui(prs: &[GitHubPrSummary]) -> String {
    let mut lines = Vec::new();
    if let Some(pr) = prs.first() {
        let kind = if pr.is_dependency_update {
            "Bot / Dépendances"
        } else {
            "PR Humaine / Agent"
        };
        let safe_url = if is_safe_openui_url(&pr.url) {
            pr.url.as_str()
        } else {
            "https://github.com/JZacharie"
        };
        let total_prs = prs.len();

        lines.push("root = Card([header, badge, info_list, notice, actions])".to_string());
        lines.push(format!(
            "header = Header({}, {})",
            escape_openui_str(&format!("Validation PR {}#{}", pr.repo, pr.number)),
            escape_openui_str(&pr.title)
        ));
        lines.push("badge = StatusBadge(\"En attente de revue humaine\", \"warn\")".to_string());
        lines.push(format!(
            "info_list = List([{}, {}, {}])",
            escape_openui_str(&format!("Dépôt : {}", pr.repo)),
            escape_openui_str(&format!("Auteur : {} ({kind})", pr.author)),
            escape_openui_str(&format!(
                "File totale : {total_prs} PR(s) ouverte(s) suivie(s)"
            ))
        ));
        lines.push(
            "notice = Alert(\"Garde-fou HITL Section 9\", \"Aucun auto-merge : validation humaine requise avant passage en production.\", \"info\")"
                .to_string(),
        );
        lines.push("actions = ActionBar([btn_open, btn_cockpit])".to_string());
        lines.push(format!(
            "btn_open = ActionButton(\"🔗 Voir la PR sur GitHub\", \"open_url\", {}, \"primary\")",
            escape_openui_str(safe_url)
        ));
        lines.push(
            "btn_cockpit = ActionButton(\"🛰️ Actualiser Cockpit\", \"refresh_cockpit\", \"\", \"info\")"
                .to_string(),
        );
    } else {
        lines.push("root = Card([header, badge, notice, actions])".to_string());
        lines.push(
            "header = Header(\"Validation PRs Section 9\", \"Aucune PR en attente dans le snapshot courant\")"
                .to_string(),
        );
        lines.push("badge = StatusBadge(\"File vide\", \"ok\")".to_string());
        lines.push(
            "notice = Alert(\"Statut\", \"Toutes les PRs suivies ont été traitées ou synchronisées.\", \"ok\")"
                .to_string(),
        );
        lines.push("actions = ActionBar([btn_cockpit])".to_string());
        lines.push(
            "btn_cockpit = ActionButton(\"↻ Synchroniser\", \"refresh_cockpit\", \"\", \"primary\")"
                .to_string(),
        );
    }

    lines.join("\n")
}

pub fn build_openui_poc_bundle(infra: &InfraStatus, now_epoch_ms: i64) -> OpenUiPocBundle {
    let k8s_code = build_k8s_cluster_openui(infra);
    let k8s_validation = validate_openui_lang(&k8s_code);

    let pr_code = build_pr_validation_openui(&infra.open_prs);
    let pr_validation = validate_openui_lang(&pr_code);

    OpenUiPocBundle {
        standard: "thesysdev/openui (OpenUI Lang)",
        generated_at_epoch_ms: now_epoch_ms,
        examples: vec![
            OpenUiPocExample {
                id: "k8s-cluster-synthesis".to_string(),
                title: "Synthèse d'état Cluster K8s (jo3)".to_string(),
                description: "Composant Generative UI généré depuis les métriques réelles K8s/ArgoCD/Prometheus.".to_string(),
                code: k8s_code,
                validation: k8s_validation,
            },
            OpenUiPocExample {
                id: "pr-validation-card".to_string(),
                title: "Carte de validation PR (HITL)".to_string(),
                description: "Carte interactive de revue de PR avec actions HITL strictement bornées.".to_string(),
                code: pr_code,
                validation: pr_validation,
            },
        ],
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{
        ClusterStatus, KusanagiAlertsSummary, KusanagiArgoCdSummary, KusanagiClusterMetrics,
        KusanagiInfraData,
    };

    #[test]
    fn validates_valid_openui_lang_with_forward_references() {
        let src = r#"
root = Card([header, metrics])
header = Header("Cluster jo3", "Nominal")
metrics = MetricGrid([m1])
m1 = MetricTile("Nodes", "5/5", "0 offline", "ok")
"#;
        let res = validate_openui_lang(src);
        assert!(res.valid, "issues: {:?}", res.issues);
        assert!(res.has_root);
        assert_eq!(res.node_count, 4);
        assert!(res.components_used.contains(&"Card".to_string()));
        assert!(res.components_used.contains(&"MetricTile".to_string()));
    }

    #[test]
    fn rejects_disallowed_component_and_xss_uris() {
        let src = r#"
root = Card([bad, btn])
bad = ScriptTag("<script>alert(1)</script>")
btn = ActionButton("Click", "open_url", "javascript:alert(1)", "crit")
"#;
        let res = validate_openui_lang(src);
        assert!(!res.valid);
        assert!(res.issues.iter().any(|i| i.code == "DISALLOWED_COMPONENT"));
        assert!(res.issues.iter().any(|i| i.code == "DANGEROUS_URI"));
        assert!(res.issues.iter().any(|i| i.code == "UNSAFE_URL"));
    }

    #[test]
    fn rejects_prototype_pollution_identifiers() {
        let src = r#"
root = Card([__proto__])
__proto__ = Text("oops")
"#;
        let res = validate_openui_lang(src);
        assert!(!res.valid);
        assert!(res.issues.iter().any(|i| i.code == "INVALID_IDENTIFIER"));
    }

    #[test]
    fn builds_valid_k8s_and_pr_poc_examples() {
        let infra = InfraStatus {
            cluster: Some(ClusterStatus {
                nodes_total: 5,
                nodes_ready: 5,
                offline_nodes: vec![],
                checked_at_epoch_ms: 1_700_000_000_000,
            }),
            open_prs: vec![GitHubPrSummary {
                repo: "JZacharie/Iris".to_string(),
                number: 13,
                title: "POC OpenUI".to_string(),
                author: "JZacharie".to_string(),
                url: "https://github.com/JZacharie/Iris/pull/14".to_string(),
                is_dependency_update: false,
            }],
            kusanagi: Some(KusanagiInfraData {
                connected: true,
                updated_at_epoch_ms: 1_700_000_000_000,
                cluster: Some(KusanagiClusterMetrics {
                    nodes_ready: 5,
                    nodes_total: 5,
                    pods_running: 120,
                    pods_total: 122,
                    services_total: 42,
                }),
                proxmox_nodes: vec![],
                proxmox_vms: vec![],
                argocd: Some(KusanagiArgoCdSummary {
                    total: 30,
                    healthy: 30,
                    synced: 30,
                    degraded: 0,
                    out_of_sync: 0,
                    issues: vec![],
                }),
                alerts: Some(KusanagiAlertsSummary::default()),
                news: vec![],
                news_sources: vec![],
            }),
        };

        let bundle = build_openui_poc_bundle(&infra, 1_700_000_000_000);
        assert_eq!(bundle.examples.len(), 2);
        assert!(bundle.examples[0].validation.valid);
        assert!(bundle.examples[1].validation.valid);
    }
}
