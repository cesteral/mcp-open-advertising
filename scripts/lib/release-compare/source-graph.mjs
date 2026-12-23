// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// Which source declarations each tool can reach, for the release comparison.
//
// A `definitionHash` covers what a tool says about itself, not what it does, so
// a change inside a handler, a service or the shared factory moves no hash.
// This reads the TypeScript source of one checkout, splits it into declarations
// (functions, constants, classes and each class member) and records which
// declaration refers to which, using the type checker rather than file imports:
// every tool imports the shared barrel, so "imports it" would say that every
// tool is affected by everything.
//
// WHERE IT GUESSES, IT GUESSES WIDE. A call through an interface is linked to
// every class member that could be behind it, a call to a base class member to
// every override, and a call the checker cannot type to every member of that
// name. Reaching too much costs a reviewer a look; reaching too little hides a
// change. What it still cannot follow is counted per declaration in `blind`.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";

const TOOL_DIR = /\/mcp-server\/tools\//;
/** Joins a declaration's tokens; cannot occur inside one. */
export const TOKEN_SEPARATOR = "\u0000";
const NOT_RUNTIME = /\/src\/testkit\/|\.test\.ts$|\.d\.ts$/;

/** Every runtime `.ts` file under `packages/<pkg>/src`, as absolute paths. */
function sourceFiles(root) {
  const packages = join(root, "packages");
  return readdirSync(packages)
    .map((pkg) => join(packages, pkg, "src"))
    .filter((src) => existsSync(src))
    .flatMap((src) =>
      readdirSync(src, { recursive: true })
        .map((f) => join(src, f))
        .filter((f) => f.endsWith(".ts") && !NOT_RUNTIME.test(f.split(sep).join("/")))
    )
    .sort();
}

/** `@cesteral/x` resolved to its source, not to the built `.d.ts` the package exports. */
function workspacePaths(root) {
  const paths = {};
  for (const pkg of readdirSync(join(root, "packages"))) {
    const manifest = join(root, "packages", pkg, "package.json");
    if (!existsSync(manifest)) continue;
    const { name } = JSON.parse(readFileSync(manifest, "utf8"));
    paths[name] = [`packages/${pkg}/src/index.ts`];
    paths[`${name}/*`] = [`packages/${pkg}/src/*/index.ts`, `packages/${pkg}/src/*.ts`];
  }
  return paths;
}

/**
 * The code of a node as its tokens: comments, whitespace and a trailing comma
 * do not count, everything else does (a changed string or template is a change).
 */
export function tokensOf(node, sourceFile) {
  const tokens = [];
  const visit = (n) => {
    // Doc comments hang off a node as children.
    if (n.kind >= ts.SyntaxKind.FirstJSDocNode && n.kind <= ts.SyntaxKind.LastJSDocNode) return;
    const children = n.getChildren(sourceFile);
    if (children.length === 0) {
      const text = n.getText(sourceFile);
      if (text === "") return;
      if (/^[)\]}]$/.test(text) && tokens.at(-1) === ",") tokens.pop();
      tokens.push(text);
    } else children.forEach(visit);
  };
  visit(node);
  return tokens;
}

const isTypeOnly = (node) => ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node);

/**
 * @param {string} root A checkout with its dependencies installed (no build needed).
 * @returns {{
 *   decls: Array<{ key: string, file: string, name: string, typeOnly: boolean,
 *                  tokens: string, refs: string[], blind: number }>,
 *   roots: Record<string, string[]>,   tool name -> the declarations that define it
 * }} plain JSON, so a child process can hand it over (one checkout takes about 3 GB)
 */
export function buildSourceGraph(root) {
  const program = ts.createProgram(sourceFiles(root), {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    resolveJsonModule: true,
    strict: true,
    skipLibCheck: true,
    noEmit: true,
    esModuleInterop: true,
    baseUrl: root,
    paths: workspacePaths(root),
    types: [],
  });
  const checker = program.getTypeChecker();
  const own = join(root, "packages") + sep;
  const files = program
    .getSourceFiles()
    .filter((sf) => sf.fileName.startsWith(own) && !sf.fileName.includes("/node_modules/"))
    .filter((sf) => /\/src\//.test(sf.fileName) && !NOT_RUNTIME.test(sf.fileName));

  const decls = new Map();
  const nodeKey = new Map(); // AST declaration -> key
  const membersByName = new Map(); // member name -> [{ key, cls }]
  const classes = []; // { node, key }
  const bodies = []; // { key, nodes }

  const add = (file, name, nodes, sourceFile, typeOnly = false) => {
    let key = `${file}#${name}`;
    // Overloads, get/set pairs and repeated statements share one entry.
    const existing = decls.get(key);
    const tokens = nodes.flatMap((n) => tokensOf(n, sourceFile));
    if (existing) {
      existing.tokens.push(...tokens);
      existing.typeOnly &&= typeOnly;
    } else {
      decls.set(key, { key, file, name, typeOnly, tokens, refs: new Set(), blind: 0 });
    }
    for (const n of nodes) nodeKey.set(n, key);
    bodies.push({ key, nodes });
    return key;
  };

  for (const sf of files) {
    const file = relative(root, sf.fileName).split(sep).join("/");
    for (const st of sf.statements) {
      // `import "./x.js"` runs x for its side effects; the others only bind names.
      if (ts.isImportDeclaration(st) && st.importClause) continue;
      if (ts.isExportDeclaration(st)) continue; // re-exports are resolved through
      if (ts.isClassDeclaration(st)) {
        const name = st.name?.text ?? "default";
        // The class itself: heritage, decorators, constructor and field initialisers,
        // everything `new X()` runs. Methods and accessors are their own entries.
        const shell = [];
        for (const h of st.heritageClauses ?? []) shell.push(h);
        const methods = [];
        for (const m of st.members) {
          if (ts.isMethodDeclaration(m) || ts.isAccessor(m)) methods.push(m);
          else shell.push(m);
        }
        const key = add(file, name, shell, sf);
        nodeKey.set(st, key);
        classes.push({ node: st, key });
        for (const m of methods) {
          const member = m.name.getText(sf);
          const mk = add(file, `${name}.${member}`, [m], sf);
          decls.get(mk).refs.add(key);
          if (!membersByName.has(member)) membersByName.set(member, []);
          membersByName.get(member).push({ key: mk, cls: st });
        }
        for (const m of shell) {
          if (!m.name || !ts.isPropertyDeclaration(m)) continue;
          const member = m.name.getText(sf);
          if (!membersByName.has(member)) membersByName.set(member, []);
          membersByName.get(member).push({ key, cls: st });
        }
      } else if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) {
          const key = add(file, d.name.getText(sf), [d], sf);
          if (!ts.isIdentifier(d.name)) for (const e of d.name.elements) nodeKey.set(e, key);
        }
      } else if (st.name && ts.isIdentifier(st.name)) {
        add(file, st.name.text, [st], sf, isTypeOnly(st));
      } else {
        // Runs when the module loads: `register(...)`, `export default ...`.
        add(file, "<module>", [st], sf);
      }
    }
  }

  // Overrides: a call typed as the base class can run the subclass's member.
  const baseOf = new Map();
  for (const { node } of classes) {
    for (const h of node.heritageClauses ?? []) {
      for (const t of h.types) {
        let sym = checker.getSymbolAtLocation(t.expression);
        if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
        for (const d of sym?.declarations ?? []) {
          if (!baseOf.has(node)) baseOf.set(node, new Set());
          baseOf.get(node).add(d);
        }
      }
    }
  }
  const descendsFrom = (cls, ancestor) => {
    const seen = new Set();
    const queue = [cls];
    while (queue.length) {
      const c = queue.pop();
      for (const b of baseOf.get(c) ?? []) {
        if (b === ancestor) return true;
        if (!seen.has(b)) {
          seen.add(b);
          queue.push(b);
        }
      }
    }
    return false;
  };
  const packageOf = (file) => file.split("/")[1];
  const visibleFrom = (fromFile, toKey) => {
    const to = packageOf(toKey);
    const from = packageOf(fromFile);
    return to === from || !to.endsWith("-mcp") || !from.endsWith("-mcp");
  };
  const enclosing = (declaration) => {
    for (let n = declaration; n; n = n.parent) {
      const key = nodeKey.get(n);
      if (key) return key;
    }
    return undefined;
  };

  const link = (decl, name) => {
    let sym = checker.getSymbolAtLocation(name);
    if (!sym) return false;
    if (sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
    // `{ helper }` in an object literal refers to both the property and the value.
    if (ts.isShorthandPropertyAssignment(name.parent)) {
      const value = checker.getShorthandAssignmentValueSymbol(name.parent);
      const target =
        value && value.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(value) : value;
      for (const d of target?.declarations ?? []) {
        const key = enclosing(d);
        if (key) decl.refs.add(key);
      }
    }
    for (const d of sym.declarations ?? []) {
      const key = enclosing(d);
      if (key) decl.refs.add(key);
      const owner = d.parent;
      const member = name.text;
      if (owner && ts.isClassLike(owner)) {
        for (const m of membersByName.get(member) ?? [])
          if (m.cls !== owner && descendsFrom(m.cls, owner)) decl.refs.add(m.key);
      } else if (ts.isMethodSignature(d) || ts.isPropertySignature(d)) {
        // Behind an interface or type literal of this repository: every member of
        // that name that this package could have put there. Behind a library's
        // (`Map.get`, `Promise.then`): only a class declared to implement it.
        const ours = nodeKey.has(owner) || enclosing(owner) !== undefined;
        for (const m of membersByName.get(member) ?? [])
          if (ours ? visibleFrom(decl.file, m.key) : descendsFrom(m.cls, owner))
            decl.refs.add(m.key);
      }
    }
    return true;
  };

  // The name in `interface Api { read(): X }` declares a member, it calls none:
  // naming the type must not count as calling everything behind it.
  const declaresMember = (n) =>
    (ts.isMethodSignature(n.parent) || ts.isPropertySignature(n.parent)) && n.parent.name === n;

  for (const { key, nodes } of bodies) {
    const decl = decls.get(key);
    const visit = (n) => {
      if (ts.isIdentifier(n) && declaresMember(n)) return;
      if (ts.isIdentifier(n) || ts.isPrivateIdentifier(n)) {
        const known = link(decl, n);
        const access = n.parent;
        if (
          !known &&
          ts.isPropertyAccessExpression(access) &&
          access.name === n &&
          ts.isCallExpression(access.parent) &&
          access.parent.expression === access
        ) {
          decl.blind += 1;
          for (const m of membersByName.get(n.text) ?? [])
            if (visibleFrom(decl.file, m.key)) decl.refs.add(m.key);
        }
      } else if (
        ts.isElementAccessExpression(n) &&
        ts.isCallExpression(n.parent) &&
        n.parent.expression === n
      ) {
        decl.blind += 1; // table[name](): the target is only known at run time
      } else if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
        decl.blind += 1; // import(path)
      }
      ts.forEachChild(n, visit);
    };
    nodes.forEach(visit);
    decl.refs.delete(key);
  }

  // Tool name -> the declaration that defines it.
  const roots = new Map();
  const addRoot = (name, key) => {
    if (!roots.has(name)) roots.set(name, []);
    if (!roots.get(name).includes(key)) roots.get(name).push(key);
  };
  const literal = (expr) => {
    const type = checker.getTypeAtLocation(expr);
    return type.isStringLiteral() ? type.value : undefined;
  };
  for (const { key, nodes } of bodies) {
    if (!TOOL_DIR.test(key)) continue;
    const visit = (n) => {
      if (ts.isObjectLiteralExpression(n)) {
        const prop = (p) =>
          n.properties.find((x) => ts.isPropertyAssignment(x) && x.name.getText() === p);
        // A bare `name` also appears in read-partner and logging objects; a tool
        // describes itself as well. A shared factory takes the name as `toolName`.
        const isFactoryArgument = ts.isCallExpression(n.parent);
        const described = prop("inputSchema") ?? prop("description") ?? prop("title");
        const name = described ? prop("name") : undefined;
        const factoryName = isFactoryArgument ? prop("toolName") : undefined;
        for (const p of [name, factoryName]) {
          const value = p && literal(p.initializer);
          if (value) addRoot(value, key);
        }
        // The generated `<prefix>_search_tools`: its code is the factory's, and the
        // declaration around it is the list of every tool.
        if (isFactoryArgument && n.parent.expression.getText() === "createToolSearchTool") {
          const platform = prop("platform");
          const prefix = platform && literal(platform.initializer);
          let sym = checker.getSymbolAtLocation(n.parent.expression);
          if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
          for (const d of sym?.declarations ?? []) {
            const factory = enclosing(d);
            if (prefix && factory) addRoot(`${prefix}_search_tools`, factory);
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    nodes.forEach(visit);
  }

  return {
    decls: [...decls.values()].map((d) => ({
      ...d,
      tokens: d.tokens.join(TOKEN_SEPARATOR),
      refs: [...d.refs].sort(),
    })),
    roots: Object.fromEntries([...roots].sort(([a], [b]) => (a < b ? -1 : 1))),
  };
}
