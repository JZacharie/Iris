# ADR-0003 : Évaluation et POC de `thesysdev/openui` (Open Standard for Generative UI) dans Iris

- **Statut** : POC Implémenté (Issue [#13](https://github.com/JZacharie/Iris/issues/13))
- **Date** : 2026-12-07
- **Décideurs** : Équipe Section 9 / Iris

## Contexte

Iris est le cockpit temps réel Section 9 affichant les synthèses, métriques et résultats des agents Amaraki et Kusanagi. Actuellement, les rapports d'agents dans `ORG_AGENTS` sont restitués sous forme de texte brut (`<pre class="report-pre">`), ce qui limite la lisibilité des synthèses structurées (état cluster K8s, cartes de validation de PR, actions HITL).

L'issue `#13` demande d'évaluer **[thesysdev/openui](https://github.com/thesysdev/openui)** (*The Open Standard for Generative UI*) pour :
1. Étudier la spécification et le SDK léger d'OpenUI pour un rendu côté frontend Iris.
2. Prototyper un composant Generative UI sur une vue existante (synthèse d'état cluster K8s + carte de validation de PR).
3. Vérifier la sécurité XSS / sandboxing des composants générés par LLM.

## Analyse de `thesysdev/openui`

### Architecture OpenUI
- **OpenUI Lang** (`@openuidev/lang-core`) : DSL déclaratif orienté ligne (`identifiant = Composant(arg1, arg2, ...)`) avec références avant (*forward references*), conçu pour le streaming LLM et consommant jusqu'à ~67 % de tokens en moins que du JSON équivalent.
- **Bibliothèque de composants contrainte** (*Constrained Component Library*) : le LLM ne génère jamais de HTML/CSS/JS arbitraire ; il est contraint à un catalogue typé de composants dont la spécification est injectée dans le *system prompt*.
- **Runtimes officiels** : `@openuidev/react-lang`, `@openuidev/react-ui`, ainsi que des adaptateurs Vue/Svelte/Angular.

### Adéquation avec l'architecture d'Iris (ADR-0001)
- Le frontend d'Iris repose sur **HTML/JS vanilla sans bundler** embarqué dans le binaire Rust via `rust-embed` (`crates/iris-server/static/`), sans pipeline Node/React/Vite dans le `Dockerfile` multi-stage.
- Introduire `@openuidev/react-lang` + React + Vite alourdirait inutilement le build Docker et la surface de dépendances JS.
- En revanche, **adopter le standard OpenUI Lang** avec :
  1. Un **catalogue contraint + validateur/générateur Rust** dans `iris-core` (`crates/iris-core/src/openui.rs`),
  2. Un **parseur et moteur de rendu DOM vanilla zéro-dépendance** dans `crates/iris-server/static/openui.js` (compatible streaming ligne par ligne),
  permet de bénéficier immédiatement du standard OpenUI Lang tout en conservant le binaire Rust autonome et léger.

## Décision & Prototypage (POC)

1. **Catalogue contraint Section 9 (`iris-core/src/openui.rs`)** :
   - Composants autorisés (`13`) : `Card`, `Header`, `StatusBadge`, `MetricGrid`, `MetricTile`, `Table`, `BarChart`, `Series`, `ActionBar`, `ActionButton`, `Alert`, `Text`, `List`.
   - Générateur de spécification système (`openui_system_prompt_spec()`) à destination des agents Amaraki / Kusanagi.
   - Générateurs live depuis l'`InfraStatus` d'Iris :
     - **Synthèse d'état Cluster K8s (`jo3`)** : nœuds Ready, pods Running, ArgoCD Healthy/OutOfSync, alertes Prometheus, graphe `BarChart`, actions `Diagnostic K8s` / `Actualiser`.
     - **Carte de validation de PR** : statut PR, auteur, type (Humain / Bot Dépendances), actions HITL sécurisées.

2. **Endpoints API (`crates/iris-server/src/routes.rs`)** :
   - `GET /api/openui/spec` : expose le catalogue contraint et le *system prompt* OpenUI Lang.
   - `GET /api/openui/poc` : retourne les payloads OpenUI Lang générés à partir de l'état réel du cluster et des PRs ouvertes.
   - `POST /api/openui/validate` : valide et assainit côté serveur tout payload OpenUI Lang soumis par un agent ou le bac à sable.

3. **Frontend & Bac à sable (`crates/iris-server/static/openui.js`, `app.js`)** :
   - Intégration dans la vue **🤖 Rapports Agents & Upgrades (`ORG_AGENTS`)** d'un panneau dépliable **✨ OpenUI Generative UI (POC)** affichant la synthèse K8s, la carte PR, et un bac à sable interactif incluant un test de payload XSS.
   - Détection automatique des blocs ```` ```openui ```` dans les rapports d'agents pour un rendu dynamique sécurisé.

## Analyse Sécurité (XSS & Sandboxing)

| Vecteur de menace | Mesure de protection implémentée |
| :--- | :--- |
| Injection HTML / `<script>` / `<img onerror=...>` | **Zéro `innerHTML`** dans `openui.js` : construction exclusive via `document.createElement` et `textContent`. |
| Composants non autorisés (`ScriptTag`, `Iframe`, `Html`) | **Allowlist stricte** côté Rust et côté JS : tout composant inconnu est rejeté par le validateur et rendu comme badge d'avertissement échappé. |
| URLs malveillantes (`javascript:`, `data:`, `vbscript:`) | **Validation stricte des schémas** : seuls `https://`, `http://` et chemins relatifs `/...` sûrs sont acceptés ; les liens externes utilisent `rel="noopener noreferrer"`. |
| Exécution de code via boutons d'action | **Catalogue d'actions fermé** (`open_url`, `cluster_diagnose`, `refresh_cockpit`, `copy_text`) sans `eval` ni `onclick` inline. |
| DoS / Récursion / Prototype Pollution | Limites strictes sur la taille (32 Ko), le nombre de lignes (200), la profondeur d'imbrication (12) et filtrage des identifiants `__proto__`, `constructor`, `prototype`. |
| Isolation CSS / Layout | Conteneur `.openui-sandbox` avec `contain: layout style;` et détection de cycles dans les références entre nœuds. |

## Conclusion & Suite

Le POC démontre qu'**OpenUI Lang** s'intègre naturellement dans Iris sans dépendance React/Node, réduit drastiquement la verbosité des réponses structurées d'agents et garantit une isolation XSS stricte par construction.
**Prochaine étape (hors POC)** : permettre aux agents Amaraki (`agent-k8s-diagnostician`, `agent-daily-digest`) d'émettre optionnellement des blocs ```` ```openui ```` validés par `/api/openui/validate`.
