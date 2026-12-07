import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const IrisOpenUI = require("../static/openui.js");

function createFakeDocument() {
  function makeNode(tag) {
    return {
      tagName: tag.toUpperCase(),
      className: "",
      style: {},
      children: [],
      listeners: {},
      _text: "",
      get textContent() {
        return this._text;
      },
      set textContent(v) {
        this._text = String(v);
      },
      get firstChild() {
        return this.children[0] || null;
      },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      removeChild(child) {
        this.children = this.children.filter((c) => c !== child);
      },
      addEventListener(evt, fn) {
        this.listeners[evt] = fn;
      },
    };
  }
  const doc = {
    createElement(tag) {
      const n = makeNode(tag);
      n.ownerDocument = doc;
      return n;
    },
  };
  return doc;
}

function collectText(node) {
  let out = node._text || "";
  for (const child of node.children || []) {
    out += " " + collectText(child);
  }
  return out;
}

test("parses forward references and renders Card + MetricGrid safely", () => {
  const doc = createFakeDocument();
  const container = doc.createElement("div");
  const code = `
root = Card([header, metrics])
header = Header("Cluster jo3", "Nominal")
metrics = MetricGrid([m1])
m1 = MetricTile("Nodes", "5/5", "0 offline", "ok")
`;
  const res = IrisOpenUI.renderInto(container, code);
  assert.equal(res.ok, true);
  const txt = collectText(container);
  assert.match(txt, /Cluster jo3/);
  assert.match(txt, /5\/5/);
});

test("neutralizes XSS payloads, disallowed components, and javascript: URIs", () => {
  const doc = createFakeDocument();
  const container = doc.createElement("div");
  const xssCode = `
root = Card([hdr, bad, btn1, btn2])
hdr = Header("<script>alert(1)</script>", "<img src=x onerror=alert(1)>")
bad = ScriptTag("alert(1)")
btn1 = ActionButton("Evil", "open_url", "javascript:alert(1)", "crit")
btn2 = ActionButton("Eval", "eval_js", "alert(1)", "crit")
`;
  const res = IrisOpenUI.renderInto(container, xssCode);
  assert.equal(res.ok, true); // parsed cleanly, rendered with safe blocks
  const txt = collectText(container);
  // ScriptTag must be blocked
  assert.match(txt, /Composant bloqué par la politique OpenUI : ScriptTag/);
  // Disallowed action & javascript: URI must be blocked
  assert.match(txt, /URL bloquée \(XSS\)/);
  assert.match(txt, /Action refusée : eval_js/);
  // Header text must remain literal textContent (no <script> element created)
  const serializedTags = JSON.stringify(container);
  assert.equal(serializedTags.includes('"tagName":"SCRIPT"'), false);
  assert.equal(serializedTags.includes('"tagName":"IMG"'), false);
});

test("blocks prototype pollution identifiers", () => {
  const parsed = IrisOpenUI.parseOpenUiLang('__proto__ = Text("hack")\nroot = Card([__proto__])');
  assert.ok(parsed.warnings.some((w) => w.includes("identifiant interdit")));
});

test("extracts openui fenced blocks from agent reports", () => {
  const report = "Rapport ok.\n```openui\nroot = Header(\"Test\", \"OK\")\n```\nFin.";
  const blocks = IrisOpenUI.extractOpenUiBlocks(report);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0], 'root = Header("Test", "OK")');
});
