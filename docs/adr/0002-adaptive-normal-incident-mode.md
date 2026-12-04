# ADR 0002 — Mode adaptatif « Normal / Incident » de l'interface

- **Statut** : Accepté
- **Date** : 2026-12-04

## Contexte

Iris est un écran kiosque permanent sur tablette Android destiné à la veille organisationnelle et à l'observabilité du cluster `jo3`. En fonctionnement nominal, l'interface alterne des écrans de pilotage (organisation, domotique, actualités, dashboards Grafana/OpenObserve). Lorsqu'un incident critique survient, l'opérateur doit être alerté immédiatement sans intervention manuelle sur la tablette, puis retrouver son écran d'origine une fois l'incident résolu.

## Décision

Modéliser la bascule adaptative « normal / incident » dans le cœur applicatif (`iris-application::IrisController`) et la refléter en temps réel dans la PWA via WebSocket (`/ws`) :

1. **Mode normal (états `DegreZero`, `Studium`, `Connotation`, `Presence`)** :
   - `compute_barthes_state` évalue en continu l'état sémiotique à partir de l'écran affiché (`Studium` pour les écrans `Org*`, sinon `DegreZero`), de la télémétrie PC (`Presence` si réunion Teams/Zoom active, `Connotation` si CPU/RAM ≥ 85 % ou quota Antigravity ≥ 85 %) et des signaux faibles Kusanagi (`Connotation` si alertes critiques ou applications ArgoCD dégradées).
   - La rotation automatique ou la sélection manuelle pilote `active_screen` sans interruption.

2. **Bascule automatique en mode incident (`trigger_alert`)** :
   - Déclenchée par les webhooks (`/api/webhooks/openobserve`, `/api/webhooks/grafana`), l'API REST ou une commande MQTT.
   - Sauvegarde l'identifiant de l'écran courant dans `previous_screen_id_before_alert` (lors du passage initial en incident).
   - Sélectionne l'écran d'incident selon l'ordre de priorité :
     1. `alert.screen_id` explicite s'il correspond à un écran configuré ;
     2. un écran transitoire (`alert-transient`) si `alert.dashboard_url` est renseigné ;
     3. l'écran configuré avec `is_alert_target = true` ;
     4. le premier écran web disponible (`screen_type.is_web_based()`).
   - Passe `BarthesState` à `Punctum` tant que l'alerte n'est pas acquittée (`!alert.acknowledged`), puis diffuse un `IrisSnapshot` sur `/ws` pour afficher la bannière `#alert-banner` et la pastille `#barthes-pill`.

3. **Acquittement et retour au mode normal (`acknowledge_alert` / `clear_alert`)** :
   - `acknowledge_alert` passe `alert.acknowledged = true`, ce qui retire l'état `Punctum` tout en maintenant la bannière d'incident visible jusqu'à résolution.
   - `clear_alert` supprime `active_alert` et `transient_screen`, restaure `previous_screen_id_before_alert`, persiste l'état sur disque et diffuse le snapshot de retour au mode normal.

## Conséquences

- **Positives** : bascule déterministe et testable unitairement dans `iris-application`, reprise automatique du contexte d'affichage précédent après incident, et séparation claire entre machine à états serveur et rendu réactif côté PWA (`app.js`).
- **Négatives / Compromis** : un seul `active_alert` courant est conservé en mémoire ; en cas d'alertes simultanées, la dernière alerte reçue remplace l'alerte active tout en préservant `previous_screen_id_before_alert`.
