/**
 * Compiles catalog/tools.kdl → catalog/tools.json (cliToolsCatalog schema).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const kdlPath = process.argv[2] ?? join(root, "catalog", "tools.kdl");
const outPath = process.argv[3] ?? join(root, "catalog", "tools.json");

const NON_IDENT = new Set([
  " ", "\t", "\r", "\n", "\u000b", "\u000c", "\u0085", "\u00a0",
  "(", ")", "{", "}", "[", "]", "/", "\\", "\"", "#", ";", "=",
]);

function isIdentChar(ch) {
  return ch != null && !NON_IDENT.has(ch) && !/\s/.test(ch);
}

function skipCommentBlock(src, i) {
  let depth = 1;
  i += 2;
  while (i < src.length && depth > 0) {
    if (src[i] === "/" && src[i + 1] === "*") { depth++; i += 2; }
    else if (src[i] === "*" && src[i + 1] === "/") { depth--; i += 2; }
    else i++;
  }
  return i;
}

function skipWs(src, i, allowNewlines) {
  while (i < src.length) {
    const ch = src[i];
    if (ch === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i = skipCommentBlock(src, i);
      continue;
    }
    if (ch === "\\" && !allowNewlines) {
      let j = i + 1;
      while (j < src.length && (src[j] === " " || src[j] === "\t" || src[j] === "\r")) j++;
      if (src[j] === "/" && src[j + 1] === "/") {
        while (j < src.length && src[j] !== "\n") j++;
      }
      if (src[j] === "\n") { i = j + 1; continue; }
      break;
    }
    if (ch === "\n" || ch === "\r") {
      if (!allowNewlines) break;
      i++;
      continue;
    }
    if (/\s/.test(ch)) { i++; continue; }
    break;
  }
  return i;
}

function parseQuotedString(src, i) {
  if (src.startsWith('"""', i)) {
    i += 3;
    if (src[i] === "\r" && src[i + 1] === "\n") i += 2;
    else if (src[i] === "\n") i += 1;
    const start = i;
    while (i < src.length && !src.startsWith('"""', i)) {
      if (src[i] === "\\") i += 2;
      else i++;
    }
    const raw = src.slice(start, i).replace(/\r\n/g, "\n");
    const lines = raw.split("\n");
    const last = lines[lines.length - 1];
    const indent = /^[ \t]*$/.test(last) ? last : "";
    const body = (indent ? lines.slice(0, -1) : lines)
      .map((l) => (indent && l.startsWith(indent) ? l.slice(indent.length) : l))
      .join("\n")
      .trim();
    return { value: body, end: i + 3 };
  }
  i++;
  let out = "";
  while (i < src.length && src[i] !== "\"") {
    if (src[i] === "\\") {
      i++;
      const esc = src[i];
      if (esc === "n") out += "\n";
      else if (esc === "r") out += "\r";
      else if (esc === "t") out += "\t";
      else out += esc ?? "";
      i++;
      continue;
    }
    out += src[i++];
  }
  if (src[i] !== "\"") throw new Error(`Unterminated string at ${i}`);
  return { value: out, end: i + 1 };
}

function parseAtom(src, i) {
  if (src[i] === "(") {
    const close = src.indexOf(")", i + 1);
    if (close < 0) throw new Error(`Unterminated type annotation at ${i}`);
    i = skipWs(src, close + 1, false);
  }
  if (src[i] === "\"") {
    const s = parseQuotedString(src, i);
    return { kind: "string", value: s.value, end: s.end };
  }
  if (src[i] === "#") {
    let hashes = 0;
    let j = i;
    while (src[j] === "#") { hashes++; j++; }
    if (src[j] === "\"") {
      const closing = "\"" + "#".repeat(hashes);
      j++;
      const end = src.indexOf(closing, j);
      if (end < 0) throw new Error(`Unterminated raw string at ${i}`);
      return { kind: "string", value: src.slice(j, end), end: end + closing.length };
    }
    const start = i + 1;
    j = start;
    while (j < src.length && isIdentChar(src[j])) j++;
    const kw = src.slice(start, j);
    if (kw === "true") return { kind: "bool", value: true, end: j };
    if (kw === "false") return { kind: "bool", value: false, end: j };
    if (kw === "null") return { kind: "null", value: null, end: j };
    throw new Error(`Unknown KDL keyword #${kw} at ${i}`);
  }
  const start = i;
  while (i < src.length && isIdentChar(src[i])) i++;
  if (i === start) return null;
  const tok = src.slice(start, i);
  if (tok === "true") return { kind: "bool", value: true, end: i };
  if (tok === "false") return { kind: "bool", value: false, end: i };
  if (tok === "null") return { kind: "null", value: null, end: i };
  if (/^[+-]?[0-9][0-9_]*(\.[0-9_]+)?([eE][+-]?[0-9_]+)?$/.test(tok)) {
    const n = Number(tok.replace(/_/g, ""));
    if (Number.isFinite(n)) return { kind: "number", value: n, end: i };
  }
  return { kind: "ident", value: tok, end: i };
}

function parseNode(src, i) {
  i = skipWs(src, i, true);
  let slashdashed = false;
  if (src[i] === "/" && src[i + 1] === "-") {
    slashdashed = true;
    i = skipWs(src, i + 2, true);
  }
  const head = parseAtom(src, i);
  if (!head || (head.kind !== "ident" && head.kind !== "string")) {
    throw new Error(`Expected node name at ${i}: ${src.slice(i, i + 40)}`);
  }
  const name = String(head.value);
  i = head.end;
  const args = [];
  const props = {};
  const children = [];

  while (true) {
    i = skipWs(src, i, false);
    if (i >= src.length) break;
    const ch = src[i];
    if (ch === "\n" || ch === "\r" || ch === ";") {
      if (ch === ";") i++;
      break;
    }
    if (ch === "}") break;
    if (ch === "{") {
      i++;
      while (true) {
        i = skipWs(src, i, true);
        if (i >= src.length) throw new Error(`Unclosed { in ${name}`);
        if (src[i] === "}") { i++; break; }
        if (src[i] === ";") { i++; continue; }
        const child = parseNode(src, i);
        if (child.node) children.push(child.node);
        i = child.end;
      }
      i = skipWs(src, i, false);
      if (src[i] === ";") i++;
      break;
    }
    const atom = parseAtom(src, i);
    if (!atom) throw new Error(`Unexpected token in ${name} at ${i}`);
    i = atom.end;
    const after = skipWs(src, i, false);
    if (src[after] === "=") {
      i = skipWs(src, after + 1, false);
      const val = parseAtom(src, i);
      if (!val) throw new Error(`Missing value after ${atom.value}=`);
      props[String(atom.value)] = val.value;
      i = val.end;
    } else {
      args.push(atom.value);
    }
  }
  return { node: slashdashed ? null : { name, args, props, children }, end: i };
}

function parseKdlDocument(text) {
  const src = String(text);
  let i = 0;
  const nodes = [];
  while (true) {
    i = skipWs(src, i, true);
    if (i >= src.length) break;
    if (src[i] === ";") { i++; continue; }
    const n = parseNode(src, i);
    if (n.node) nodes.push(n.node);
    i = n.end;
  }
  return nodes;
}

function childNodes(node, name) {
  return node.children.filter((c) => c.name === name);
}

function blockToObject(node) {
  const obj = {};
  for (const t of node.children) {
    if (t.children.length > 0) continue;
    if (t.args.length === 1) obj[t.name] = t.args[0];
    else if (t.args.length > 1) obj[t.name] = t.args;
  }
  return obj;
}

function parseMethod(node) {
  return blockToObject(node);
}

function parseTool(node) {
  const tool = blockToObject(node);
  tool.install = [];
  const installWrap = childNodes(node, "install")[0];
  if (installWrap) {
    for (const m of childNodes(installWrap, "method")) {
      tool.install.push(parseMethod(m));
    }
  }
  return tool;
}

function parseCatalogKdl(text) {
  const nodes = parseKdlDocument(text);
  const catalogRoot = nodes.find((n) => n.name === "cliToolsCatalog");
  if (!catalogRoot) throw new Error("Missing cliToolsCatalog root node");

  const versionVal = catalogRoot.children.find((c) => c.name === "version")?.args[0];
  const catalog = {
    version: versionVal != null ? Number(versionVal) : 1,
    meta: {},
    contexts: [],
    tools: [],
  };

  const metaBlock = childNodes(catalogRoot, "meta")[0];
  if (metaBlock) catalog.meta = blockToObject(metaBlock);

  const contextsWrap = childNodes(catalogRoot, "contexts")[0];
  if (contextsWrap) {
    for (const ctx of childNodes(contextsWrap, "context")) {
      catalog.contexts.push(blockToObject(ctx));
    }
  }

  const toolsWrap = childNodes(catalogRoot, "tools")[0];
  if (toolsWrap) {
    for (const tool of childNodes(toolsWrap, "tool")) {
      catalog.tools.push(parseTool(tool));
    }
  }

  return catalog;
}

const catalog = parseCatalogKdl(readFileSync(kdlPath, "utf8"));
writeFileSync(outPath, JSON.stringify(catalog, null, 2) + "\n");
console.log(`Wrote ${outPath} (${catalog.tools.length} tools, ${catalog.contexts.length} contexts)`);
