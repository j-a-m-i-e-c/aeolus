// Offline checks for the local link forms and Express registrations used by Aeolus.
// Run from the repository root. Never execute Markdown or import the server.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix as path } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

function prose(source) {
  let fence;
  const visible = source.replace(/<!--[\s\S]*?-->/g, text => text.replace(/[^\n]/g, ""));
  return visible.split(/\r?\n/).map(line => {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && !line.trim().slice(marker.length)) fence = undefined;
      return "";
    }
    if (marker) { fence = marker; return ""; }
    return line;
  });
}

// Build an anchor from heading text. Angle brackets inside inline code are
// part of a type such as Record<string, T>. Outside code, skip formatting tags.
function headingSlug(title) {
  const label = title.trim().toLowerCase().replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  const parts = [];
  for (const [, code, text] of label.matchAll(/`([^`]+)`|<\/?[a-z][^<>]*>|&amp;|([\p{L}\p{N}\p{M}_ -]+)/gu)) {
    if (code) parts.push((code.match(/[\p{L}\p{N}\p{M}_ -]+/gu) ?? []).join(""));
    if (text) parts.push(text);
  }
  return parts.join("").replaceAll(" ", "-");
}

function anchors(lines) {
  const names = new Set();
  for (const line of lines) {
    for (const match of line.matchAll(/<(?:a|h[1-6])\b[^>]*?\b(?:id|name)=["']([^"']+)["']/gi)) names.add(match[1]);
    const title = /^#{1,6}\s+(.+)$/.exec(line)?.[1];
    if (!title) continue;
    const slug = headingSlug(title);
    let unique = slug;
    for (let i = 1; names.has(unique); ++i) unique = slug + "-" + i;
    names.add(unique);
  }
  return names;
}

export function checkLinks(files, read) {
  const targets = new Set(files);
  const docs = new Map();
  for (const file of files) {
    for (let dir = path.dirname(file); !targets.has(dir); dir = path.dirname(dir)) targets.add(dir);
    if (/\.mdx?$/i.test(file)) {
      const lines = prose(read(file));
      docs.set(file, { lines, ids: anchors(lines) });
    }
  }
  const errors = [];
  let count = 0;
  for (const [file, { lines }] of docs) {
    lines.forEach((line, i) => {
      const urls = /\]\(<?([^\s)>]+)>?(?:\s+"[^"]*")?\)|<(?:a|img)\b[^>]*?\b(?:href|src)=["']([^"']+)["']|^\[[^\]]+\]:\s*<?([^\s>]+)/gi;
      for (const match of line.matchAll(urls)) {
        const url = match[1] ?? match[2] ?? match[3];
        if (/^(?:[a-z][\w+.-]*:|\/\/)/i.test(url)) continue;
        ++count;
        const where = file + ":" + (i + 1) + " — " + url;
        try {
          const [base, fragment] = url.split("#", 2);
          const raw = decodeURIComponent(base.split("?")[0]);
          const target = raw ? path.join(path.dirname(file), raw).replace(/\/$/, "") : file;
          const doc = docs.get(target) ?? docs.get(path.join(target, "README.md"));
          if (!targets.has(target)) errors.push(where + " (missing tracked path)");
          else if (fragment && doc && !doc.ids.has(decodeURIComponent(fragment))) errors.push(where + " (missing anchor)");
        } catch (error) {
          if (!(error instanceof URIError)) throw error;
          errors.push(where + " (invalid URL encoding)");
        }
      }
    });
  }
  return { errors, count, documents: docs.size };
}

const methods = new Set(["get", "head", "post", "put", "delete", "patch", "options"]);
const reference = "docs/reference/api.md";

// These requests use an implicit HEAD or a dynamic manifest, not router.method().
const special = ["HEAD /api/health", "GET /api/exposed/v1/:slug/*", "HEAD /api/exposed/v1/:slug/*"];

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, child => walk(child, visit));
}

export function registeredRoutes(files, read) {
  const parse = file => ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
  const mounts = new Map();
  const routes = new Map();
  const where = node => {
    const file = node.getSourceFile();
    return file.fileName + ":" + (1 + file.getLineAndCharacterOfPosition(node.getStart()).line);
  };

  walk(parse("src/index.ts"), node => {
    if (!ts.isCallExpression(node) || node.expression.getText() !== "app.use") return;
    const [first, second] = node.arguments;
    const handler = second ?? first;
    if (!handler || !ts.isCallExpression(handler)) return;
    const name = handler.expression.getText();
    if (!/^create\w+Routes?$/.test(name)) return;
    if (second && !ts.isStringLiteralLike(first)) throw Error(where(node) + " dynamic mount for " + name);
    mounts.set(name, second ? first.text : "");
  });

  for (const file of files.filter(name => /^src\/api\/routes\/[^/]+\.routes\.ts$/.test(name))) {
    const source = parse(file);
    // Some factories hand the same router to file-local mount helpers.
    const local = new Map(mounts);
    for (const fn of source.statements) {
      if (!ts.isFunctionDeclaration(fn) || !fn.body || !local.has(fn.name?.text)) continue;
      walk(fn.body, node => {
        if (ts.isCallExpression(node) && node.arguments[0]?.getText() === "router" && ts.isIdentifier(node.expression)) {
          local.set(node.expression.text, local.get(fn.name.text));
        }
      });
    }
    for (const fn of source.statements) {
      if (!ts.isFunctionDeclaration(fn) || !fn.body) continue;
      const constants = new Map();
      walk(fn.body, node => {
        if (ts.isVariableDeclaration(node) && node.initializer && ts.isStringLiteralLike(node.initializer)) {
          constants.set(node.name.getText(), node.initializer.text);
        }
        if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
        const { expression, name } = node.expression;
        if (expression.getText() !== "router" || name.text === "use") return;
        const first = node.arguments[0];
        const suffix = first && (ts.isStringLiteralLike(first) ? first.text : constants.get(first.getText()));
        const mount = local.get(fn.name?.text);
        if (!methods.has(name.text) || mount == null || suffix == null) {
          throw Error(where(node) + " unrecognised router registration, update scripts/docs/check.mjs");
        }
        const key = name.text.toUpperCase() + " " + (mount + suffix).replace(/\/$/, "");
        routes.set(key, where(node));
      });
    }
  }
  return routes;
}

export function checkRoutes(files, read) {
  const registered = registeredRoutes(files, read);
  const described = new Map();
  for (const file of files.filter(file => file === reference || /^docs\/security\/[^/]+\.md$/.test(file))) {
    for (const [i, line] of prose(read(file)).entries()) {
      if (!line.startsWith("|")) continue;
      const [, method, endpoint] = line.split("|");
      const url = /`(\/[^` ]+)`/.exec(endpoint)?.[1];
      if (!url) continue;
      for (const verb of method.match(/\b[A-Z]+\b/g) ?? []) {
        if (methods.has(verb.toLowerCase())) described.set(verb + " " + url, file + ":" + (i + 1));
      }
    }
  }
  const errors = [];
  const required = new Map(registered);
  for (const entry of special) required.set(entry, reference);
  for (const [key, source] of required) {
    if (!described.has(key)) errors.push(source + " — missing from API or security tables: " + key);
  }
  for (const [key, source] of described) {
    if (!required.has(key)) errors.push(source + " — no registration for " + key);
  }
  return { errors, count: registered.size };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
  const read = file => readFileSync(file, "utf8");
  const links = checkLinks(files, read);
  const routes = checkRoutes(files, read);
  console.log("Checked %d documents, %d local links and %d explicit route pairs.", links.documents, links.count, routes.count);
  for (const error of [...links.errors, ...routes.errors]) {
    console.error(error);
    process.exitCode = 1;
  }
}
