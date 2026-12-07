(function (rootScope) {
  "use strict";

  const MAX_BYTES = 32 * 1024;
  const MAX_LINES = 200;
  const MAX_DEPTH = 12;

  const ALLOWED_COMPONENTS = new Set([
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
  ]);

  const ALLOWED_ACTIONS = new Set([
    "open_url",
    "cluster_diagnose",
    "refresh_cockpit",
    "copy_text",
  ]);

  const FORBIDDEN_IDS = new Set(["__proto__", "constructor", "prototype"]);

  function isValidIdentifier(ident) {
    if (!ident || ident.length > 64 || FORBIDDEN_IDS.has(ident)) return false;
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(ident);
  }

  function isSafeUrl(raw) {
    if (typeof raw !== "string") return false;
    const trimmed = raw.trim();
    if (!trimmed) return false;
    const lower = trimmed.toLowerCase();
    if (
      lower.startsWith("javascript:") ||
      lower.startsWith("data:") ||
      lower.startsWith("vbscript:") ||
      lower.startsWith("file:")
    ) {
      return false;
    }
    return (
      lower.startsWith("https://") ||
      lower.startsWith("http://") ||
      (trimmed.startsWith("/") && !trimmed.startsWith("//"))
    );
  }

  function splitTopLevel(input) {
    const items = [];
    let current = "";
    let inString = false;
    let escaped = false;
    let parenDepth = 0;
    let bracketDepth = 0;

    for (let i = 0; i < input.length; i++) {
      const ch = input[i];
      if (inString) {
        current += ch;
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
        current += ch;
      } else if (ch === "(") {
        parenDepth++;
        if (parenDepth + bracketDepth > MAX_DEPTH) {
          throw new Error("Profondeur maximale dépassée");
        }
        current += ch;
      } else if (ch === ")") {
        if (parenDepth === 0) throw new Error("Parenthèse fermante inattendue");
        parenDepth--;
        current += ch;
      } else if (ch === "[") {
        bracketDepth++;
        if (parenDepth + bracketDepth > MAX_DEPTH) {
          throw new Error("Profondeur maximale dépassée");
        }
        current += ch;
      } else if (ch === "]") {
        if (bracketDepth === 0) throw new Error("Crochet fermant inattendu");
        bracketDepth--;
        current += ch;
      } else if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
        const trimmed = current.trim();
        if (trimmed) items.push(trimmed);
        current = "";
      } else {
        current += ch;
      }
    }

    if (inString) throw new Error("Chaîne non fermée");
    if (parenDepth !== 0 || bracketDepth !== 0) throw new Error("Délimiteurs non équilibrés");

    const trimmed = current.trim();
    if (trimmed) items.push(trimmed);
    return items;
  }

  function unescapeString(raw) {
    let out = "";
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (ch === "\\" && i + 1 < raw.length) {
        const next = raw[++i];
        if (next === "n") out += "\n";
        else if (next === "t") out += "\t";
        else if (next === "r") out += "";
        else out += next;
      } else {
        out += ch;
      }
    }
    return out;
  }

  function parseValue(token, depth) {
    if (depth > MAX_DEPTH) throw new Error("Profondeur d'expression dépassée");
    const t = token.trim();
    if (!t) return null;

    if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
      return { kind: "literal", value: unescapeString(t.slice(1, -1)) };
    }
    if (t === "true") return { kind: "literal", value: true };
    if (t === "false") return { kind: "literal", value: false };
    if (/^-?\d+(\.\d+)?$/.test(t)) {
      return { kind: "literal", value: Number(t) };
    }
    if (t.startsWith("[") && t.endsWith("]")) {
      const inner = t.slice(1, -1).trim();
      if (!inner) return { kind: "array", items: [] };
      const parts = splitTopLevel(inner);
      return { kind: "array", items: parts.map((p) => parseValue(p, depth + 1)) };
    }

    const openParen = t.indexOf("(");
    if (openParen > 0 && t.endsWith(")")) {
      const name = t.slice(0, openParen).trim();
      const argsStr = t.slice(openParen + 1, -1);
      const args = splitTopLevel(argsStr).map((a) => parseValue(a, depth + 1));
      return { kind: "component", name, args };
    }

    if (isValidIdentifier(t)) {
      return { kind: "ref", id: t };
    }

    return { kind: "literal", value: t };
  }

  function parseOpenUiLang(source, options) {
    const opts = options || {};
    const streaming = Boolean(opts.streaming);
    const warnings = [];
    const nodes = Object.create(null);

    if (typeof source !== "string") {
      return { nodes, warnings: ["Source OpenUI invalide"], hasRoot: false };
    }
    if (source.length > MAX_BYTES) {
      return {
        nodes,
        warnings: [`Payload trop volumineux (${source.length} > ${MAX_BYTES} octets)`],
        hasRoot: false,
      };
    }

    const lines = source.split(/\r?\n/);
    let parsedLines = 0;

    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx].trim();
      if (!line || line.startsWith("#") || line.startsWith("//")) continue;

      parsedLines++;
      if (parsedLines > MAX_LINES) {
        warnings.push(`Limite de ${MAX_LINES} lignes atteinte`);
        break;
      }

      const eqIdx = line.indexOf("=");
      if (eqIdx <= 0) {
        if (!streaming || idx < lines.length - 1) {
          warnings.push(`Ligne ${idx + 1}: assignation attendue`);
        }
        continue;
      }

      const ident = line.slice(0, eqIdx).trim();
      const rhs = line.slice(eqIdx + 1).trim();
      if (!isValidIdentifier(ident)) {
        warnings.push(`Ligne ${idx + 1}: identifiant interdit '${ident}'`);
        continue;
      }

      try {
        nodes[ident] = parseValue(rhs, 0);
      } catch (err) {
        if (!streaming || idx < lines.length - 1) {
          warnings.push(`Ligne ${idx + 1}: ${err.message}`);
        }
      }
    }

    return {
      nodes,
      warnings,
      hasRoot: Boolean(nodes.root),
    };
  }

  function resolveNode(val, nodes, visited, depth) {
    if (!val || depth > MAX_DEPTH) return null;
    if (val.kind === "ref") {
      if (visited.has(val.id)) return null;
      const target = nodes[val.id];
      if (!target) return null;
      const nextVisited = new Set(visited);
      nextVisited.add(val.id);
      return resolveNode(target, nodes, nextVisited, depth + 1);
    }
    if (val.kind === "array") {
      return val.items.map((item) => resolveNode(item, nodes, visited, depth + 1));
    }
    if (val.kind === "component") {
      return {
        kind: "component",
        name: val.name,
        args: val.args.map((a) => resolveNode(a, nodes, visited, depth + 1)),
      };
    }
    if (val.kind === "literal") {
      return val.value;
    }
    return null;
  }

  function asString(v, fallback) {
    if (v === null || v === undefined) return fallback || "";
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      return String(v);
    }
    return fallback || "";
  }

  function normalizeTone(tone) {
    const t = asString(tone, "info").toLowerCase();
    if (t === "ok" || t === "warn" || t === "crit" || t === "info" || t === "primary") {
      return t;
    }
    return "info";
  }

  function createEl(doc, tag, className, text) {
    const el = doc.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  }

  function renderComponent(doc, node, onAction, depth) {
    if (!node || depth > MAX_DEPTH) return null;

    if (typeof node === "string" || typeof node === "number") {
      return createEl(doc, "span", "openui-text", String(node));
    }

    if (node.kind !== "component") return null;

    if (!ALLOWED_COMPONENTS.has(node.name)) {
      return createEl(
        doc,
        "div",
        "openui-blocked",
        `🛡️ Composant bloqué par la politique OpenUI : ${node.name}`
      );
    }

    const args = node.args || [];

    switch (node.name) {
      case "Card": {
        const card = createEl(doc, "div", "openui-card");
        const children = Array.isArray(args[0]) ? args[0] : args;
        for (const child of children) {
          const el = renderComponent(doc, child, onAction, depth + 1);
          if (el) card.appendChild(el);
        }
        return card;
      }

      case "Header": {
        const wrap = createEl(doc, "div", "openui-header");
        wrap.appendChild(createEl(doc, "h4", "openui-title", asString(args[0], "Sans titre")));
        const sub = asString(args[1], "");
        if (sub) wrap.appendChild(createEl(doc, "div", "openui-subtitle", sub));
        return wrap;
      }

      case "StatusBadge": {
        const tone = normalizeTone(args[1]);
        return createEl(doc, "span", `openui-badge tone-${tone}`, asString(args[0], "Statut"));
      }

      case "MetricGrid": {
        const grid = createEl(doc, "div", "openui-metric-grid");
        const tiles = Array.isArray(args[0]) ? args[0] : args;
        for (const tile of tiles) {
          const el = renderComponent(doc, tile, onAction, depth + 1);
          if (el) grid.appendChild(el);
        }
        return grid;
      }

      case "MetricTile": {
        const tone = normalizeTone(args[3]);
        const tile = createEl(doc, "div", `openui-metric-tile tone-${tone}`);
        tile.appendChild(createEl(doc, "div", "openui-metric-label", asString(args[0], "")));
        tile.appendChild(createEl(doc, "div", "openui-metric-value", asString(args[1], "—")));
        const sub = asString(args[2], "");
        if (sub) tile.appendChild(createEl(doc, "div", "openui-metric-sub", sub));
        return tile;
      }

      case "Table": {
        const cols = Array.isArray(args[0]) ? args[0] : [];
        const rows = Array.isArray(args[1]) ? args[1] : [];
        const wrap = createEl(doc, "div", "openui-table-wrap");
        const table = createEl(doc, "table", "openui-table");
        if (cols.length) {
          const thead = doc.createElement("thead");
          const tr = doc.createElement("tr");
          for (const c of cols) {
            tr.appendChild(createEl(doc, "th", "", asString(c, "")));
          }
          thead.appendChild(tr);
          table.appendChild(thead);
        }
        const tbody = doc.createElement("tbody");
        for (const row of rows) {
          if (!Array.isArray(row)) continue;
          const tr = doc.createElement("tr");
          for (const cell of row) {
            tr.appendChild(createEl(doc, "td", "", asString(cell, "")));
          }
          tbody.appendChild(tr);
        }
        table.appendChild(tbody);
        wrap.appendChild(table);
        return wrap;
      }

      case "BarChart": {
        const labels = Array.isArray(args[0]) ? args[0].map((l) => asString(l, "")) : [];
        const seriesList = Array.isArray(args[1]) ? args[1] : [];
        const firstSeries = seriesList.find((s) => s && s.kind === "component" && s.name === "Series");
        const seriesName = firstSeries ? asString(firstSeries.args[0], "Série") : "Série";
        const values =
          firstSeries && Array.isArray(firstSeries.args[1])
            ? firstSeries.args[1].map((v) => (typeof v === "number" && Number.isFinite(v) ? v : 0))
            : [];
        const maxVal = Math.max(1, ...values);

        const wrap = createEl(doc, "div", "openui-chart");
        wrap.appendChild(createEl(doc, "div", "openui-chart-title", seriesName));
        const bars = createEl(doc, "div", "openui-chart-bars");
        const count = Math.max(labels.length, values.length);
        for (let i = 0; i < count; i++) {
          const val = values[i] ?? 0;
          const pct = Math.max(4, Math.round((val / maxVal) * 100));
          const row = createEl(doc, "div", "openui-chart-row");
          row.appendChild(createEl(doc, "span", "openui-chart-label", labels[i] || `#${i + 1}`));
          const track = createEl(doc, "div", "openui-chart-track");
          const fill = createEl(doc, "div", "openui-chart-fill");
          fill.style.width = `${pct}%`;
          track.appendChild(fill);
          row.appendChild(track);
          row.appendChild(createEl(doc, "span", "openui-chart-val", String(val)));
          bars.appendChild(row);
        }
        wrap.appendChild(bars);
        return wrap;
      }

      case "Series":
        return null;

      case "ActionBar": {
        const bar = createEl(doc, "div", "openui-action-bar");
        const btns = Array.isArray(args[0]) ? args[0] : args;
        for (const b of btns) {
          const el = renderComponent(doc, b, onAction, depth + 1);
          if (el) bar.appendChild(el);
        }
        return bar;
      }

      case "ActionButton": {
        const label = asString(args[0], "Action");
        const action = asString(args[1], "");
        const target = asString(args[2], "");
        const tone = normalizeTone(args[3]);

        if (!ALLOWED_ACTIONS.has(action)) {
          return createEl(
            doc,
            "span",
            "openui-blocked",
            `🛡️ Action refusée : ${action || "inconnue"}`
          );
        }
        if (action === "open_url" && !isSafeUrl(target)) {
          return createEl(doc, "span", "openui-blocked", "🛡️ URL bloquée (XSS)");
        }

        const btn = createEl(doc, "button", `btn openui-btn tone-${tone}`, label);
        btn.type = "button";
        btn.addEventListener("click", () => {
          if (typeof onAction === "function") {
            onAction({ action, target, label });
          }
        });
        return btn;
      }

      case "Alert": {
        const title = asString(args[0], "Information");
        const message = asString(args[1], "");
        const tone = normalizeTone(args[2]);
        const box = createEl(doc, "div", `openui-alert tone-${tone}`);
        box.appendChild(createEl(doc, "div", "openui-alert-title", title));
        if (message) box.appendChild(createEl(doc, "div", "openui-alert-msg", message));
        return box;
      }

      case "Text":
        return createEl(doc, "p", "openui-paragraph", asString(args[0], ""));

      case "List": {
        const ul = createEl(doc, "ul", "openui-list");
        const items = Array.isArray(args[0]) ? args[0] : args;
        for (const item of items) {
          ul.appendChild(createEl(doc, "li", "", asString(item, "")));
        }
        return ul;
      }

      default:
        return null;
    }
  }

  function renderInto(container, source, options) {
    if (!container) return { ok: false, warnings: ["Conteneur manquant"] };
    const doc = container.ownerDocument || document;
    const opts = options || {};
    while (container.firstChild) {
      container.removeChild(container.firstChild);
    }

    const parsed = parseOpenUiLang(source, { streaming: Boolean(opts.streaming) });
    const sandbox = createEl(doc, "div", "openui-sandbox");

    if (parsed.warnings.length && opts.showWarnings !== false) {
      const warnBox = createEl(
        doc,
        "div",
        "openui-alert tone-warn",
        `⚠️ Validation OpenUI : ${parsed.warnings.join(" • ")}`
      );
      sandbox.appendChild(warnBox);
    }

    if (parsed.hasRoot) {
      const resolved = resolveNode(parsed.nodes.root, parsed.nodes, new Set(["root"]), 0);
      const rendered = renderComponent(doc, resolved, opts.onAction, 0);
      if (rendered) {
        sandbox.appendChild(rendered);
      }
    } else if (!parsed.warnings.length) {
      sandbox.appendChild(
        createEl(doc, "div", "openui-alert tone-info", "En attente du nœud `root = ...`")
      );
    }

    container.appendChild(sandbox);
    return { ok: parsed.hasRoot && parsed.warnings.length === 0, warnings: parsed.warnings };
  }

  function extractOpenUiBlocks(text) {
    if (typeof text !== "string" || !text.includes("```openui")) return [];
    const blocks = [];
    const re = /```openui\s*\r?\n([\s\S]*?)```/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m[1] && m[1].trim()) {
        blocks.push(m[1].trim());
      }
    }
    return blocks;
  }

  const api = {
    ALLOWED_COMPONENTS,
    ALLOWED_ACTIONS,
    isSafeUrl,
    parseOpenUiLang,
    resolveNode,
    renderInto,
    extractOpenUiBlocks,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    rootScope.IrisOpenUI = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
