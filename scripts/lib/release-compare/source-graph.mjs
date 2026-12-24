// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
//
// Which source declarations each tool can reach, for the release comparison.
//
// A `definitionHash` covers what a tool says about itself, not what it does, so
// a change inside a handler, a service or the shared factory moves no hash.
// This reads the source of one checkout, splits it into declarations (functions,
// constants, classes and each class member) and records which declaration refers
// to which, using the type checker rather than file imports: every tool imports
// the shared barrel, so "imports it" would say that every tool is affected by
// everything.
//
// WHERE IT GUESSES, IT GUESSES WIDE. A call through an interface is linked to
// every class or object member of that name in the package, a call to a base
// class member to every override, and one the checker cannot type to every
// member of that name. Reaching too much costs a reviewer a look; reaching too
// little hides a change. What it still cannot follow is counted in `blind`.
//
// A declaration is its tokens AND what its names point at: switching an import
// to another function changes what runs without changing a token of the caller.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";

const TOOL_DIR = /\/mcp-server\/tools\//;
/** Joins a declaration's tokens; cannot occur inside one. */
export const TOKEN_SEPARATOR = "\u0000";
/** Precedes every statement, so `return` and `x;` on two lines differ from `return x;`. */
const STATEMENT = "\u2023";
const CODE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const NOT_RUNTIME = /\/src\/testkit\/|\.test\.[a-z]+$|\.d\.[cm]?ts$/;
/** Members the language calls without naming them. */
const IMPLICIT = /^(toJSON|toString|valueOf|then|\[.*\])$/;

/** Every runtime source file under `packages/<pkg>/src`, as absolute paths. */
function sourceFiles(root) {
  const packages = join(root, "packages");
  return readdirSync(packages)
    .map((pkg) => join(packages, pkg, "src"))
    .filter((src) => existsSync(src))
    .flatMap((src) =>
      readdirSync(src, { recursive: true })
        .map((f) => join(src, f))
        .filter((f) => CODE.test(f) && !NOT_RUNTIME.test(f.split(sep).join("/")))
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
    if (n !== node && ts.isStatement(n) && !ts.isBlock(n)) tokens.push(STATEMENT);
    const children = n.getChildren(sourceFile);
    if (children.length === 0) {
      const text = n.getText(sourceFile);
      if (text === "") return;
      // Not in `[,]`, where the comma is an element.
      if (/^[)\]}]$/.test(text) && tokens.at(-1) === "," && !/^[[,]$/.test(tokens.at(-2)))
        tokens.pop();
      tokens.push(text);
    } else children.forEach(visit);
  };
  visit(node);
  return tokens;
}

const isTypeOnly = (node) => ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node);
const isFunctionLike = (n) => ts.isArrowFunction(n) || ts.isFunctionExpression(n);

const bindsNames = (st) =>
  Boolean(
    st.importClause?.name ||
      (st.importClause?.namedBindings &&
        (ts.isNamespaceImport(st.importClause.namedBindings) ||
          st.importClause.namedBindings.elements.length > 0))
  );

/** Does this import or export load the module it names, as far as its syntax says? */
function loads(st) {
  if (!st.moduleSpecifier || st.isTypeOnly || st.importClause?.isTypeOnly) return false;
  const named = st.importClause?.name ? null : (st.importClause?.namedBindings ?? st.exportClause);
  const elements = named?.elements ?? [];
  return elements.length === 0 || elements.some((e) => !e.isTypeOnly);
}

/** `read`, `"read"` and `["read"]` are one member; `[Symbol.iterator]` keeps its brackets. */
function memberName(name) {
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) return name.text;
  if (ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) return name.text;
  if (ts.isComputedPropertyName(name) && ts.isStringLiteralLike(name.expression))
    return name.expression.text;
  return name.getText();
}

/** The call an expression is the callee of, through parentheses, `!` and casts. */
function isCalled(node) {
  let n = node;
  while (
    ts.isParenthesizedExpression(n.parent) ||
    ts.isNonNullExpression(n.parent) ||
    ts.isAsExpression(n.parent)
  )
    n = n.parent;
  return ts.isCallExpression(n.parent) && n.parent.expression === n;
}

/**
 * @param {string} root A checkout with its dependencies installed (no build needed).
 * @returns {{
 *   decls: Array<{ key: string, file: string, name: string, typeOnly: boolean,
 *                  tokens: string, targets: string[], refs: string[], blind: number }>,
 *   roots: Record<string, string[]>,   tool name -> the declarations that define it
 *   files: Record<string, { links: string, exports: string[], order: string[] }>,
 *          each file read: its import/export statements, what each name it exports
 *          leads to, and the order of the modules it loads and of what it runs on load
 * }} plain JSON, so a child process can hand it over (one checkout takes about 3 GB)
 */
export function buildSourceGraph(root) {
  const program = ts.createProgram(sourceFiles(root), {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowJs: true,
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
  const sources = program
    .getSourceFiles()
    .filter((sf) => sf.fileName.startsWith(own) && !sf.fileName.includes("/node_modules/"))
    .filter((sf) => /\/src\//.test(sf.fileName) && !NOT_RUNTIME.test(sf.fileName));

  const ownFiles = new Set(sources);

  const decls = new Map();
  const nodeKey = new Map(); // AST declaration -> key
  const membersByName = new Map(); // member name -> [{ key, cls | null, literal | null }]
  const bodies = []; // { key, nodes }
  const files = {};

  const addMember = (name, key, cls, literal = null) => {
    if (!membersByName.has(name)) membersByName.set(name, []);
    membersByName.get(name).push({ key, cls, literal });
  };

  const add = (file, name, nodes, sourceFile, typeOnly = false) => {
    const key = `${file}#${name}`;
    // Overloads, get/set pairs and repeated statements share one entry.
    const existing = decls.get(key);
    const tokens = nodes.flatMap((n) => [STATEMENT, ...tokensOf(n, sourceFile)]);
    if (existing) {
      existing.tokens.push(...tokens);
      existing.typeOnly &&= typeOnly;
    } else {
      decls.set(key, {
        key,
        file,
        name,
        typeOnly,
        tokens,
        targets: new Set(),
        refs: new Set(),
        blind: 0,
      });
    }
    for (const n of nodes) nodeKey.set(n, key);
    bodies.push({ key, nodes });
    return key;
  };

  for (const sf of sources) {
    const file = relative(root, sf.fileName).split(sep).join("/");
    const links = [];
    const order = [];
    files[file] = { links: "", exports: [], order };
    for (const st of sf.statements) {
      if (ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) {
        const load = `load ${st.moduleSpecifier?.text}`;
        if (loads(st) && !order.includes(load)) order.push(load);
        // `import "./x.js"` runs x for its side effects; the others only bind names.
        if (ts.isExportDeclaration(st) || bindsNames(st)) {
          links.push(tokensOf(st, sf).join(" "));
          continue;
        }
      }
      if (ts.isClassDeclaration(st)) {
        const name = st.name?.text ?? "default";
        // The class itself: decorators, heritage, constructor, static blocks and
        // field initialisers. Methods and accessors are their own entries.
        const shell = [...(ts.getDecorators(st) ?? []), ...(st.heritageClauses ?? [])];
        const methods = [];
        for (const m of st.members) {
          if (ts.isMethodDeclaration(m) || ts.isAccessor(m)) methods.push(m);
          else shell.push(m);
        }
        const key = add(file, name, shell, sf);
        nodeKey.set(st, key);
        order.push(name);
        for (const m of methods) {
          const member = memberName(m.name);
          const mk = add(file, `${name}.${member}`, [m], sf);
          decls.get(mk).refs.add(key);
          if (IMPLICIT.test(member)) decls.get(key).refs.add(mk);
          addMember(member, mk, st);
        }
        for (const m of shell)
          if (m.name && ts.isPropertyDeclaration(m)) addMember(memberName(m.name), key, st);
      } else if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) {
          add(file, d.name.getText(sf), [d], sf);
          order.push(d.name.getText(sf));
        }
      } else if (st.name && ts.isIdentifier(st.name)) {
        add(file, st.name.text, [st], sf, isTypeOnly(st));
        if (ts.isEnumDeclaration(st)) order.push(st.name.text);
      } else {
        // Runs when the module loads: `register(...)`, `export default ...`.
        add(file, "<module>", [st], sf);
        order.push(`<module> ${tokensOf(st, sf).join(" ")}`);
      }
    }
    files[file].links = links.join("\n");
  }

  const enclosing = (declaration) => {
    for (let n = declaration; n; n = n.parent) {
      const key = nodeKey.get(n);
      if (key) return key;
    }
    return undefined;
  };
  const resolved = (symbol) =>
    symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;

  // Members of what is not a top-level class: object literals, class
  // expressions, classes inside functions. And what every class extends.
  const baseOf = new Map();
  for (const { key, nodes } of bodies) {
    const visit = (n) => {
      if (ts.isObjectLiteralExpression(n)) {
        for (const p of n.properties) {
          const fn =
            ts.isMethodDeclaration(p) ||
            ts.isAccessor(p) ||
            ts.isShorthandPropertyAssignment(p) ||
            (ts.isPropertyAssignment(p) &&
              (isFunctionLike(p.initializer) || ts.isIdentifier(p.initializer)));
          if (!fn) continue;
          const callable =
            !(ts.isShorthandPropertyAssignment(p) || ts.isPropertyAssignment(p)) ||
            checker.getTypeAtLocation(p.initializer ?? p.name).getCallSignatures().length > 0;
          if (callable) addMember(memberName(p.name), key, null, n);
        }
      } else if (ts.isClassLike(n)) {
        for (const m of n.members)
          if (m.name) addMember(memberName(m.name), enclosing(m) ?? key, n);
      }
      ts.forEachChild(n, visit);
    };
    nodes.forEach(visit);
  }
  const heritage = (n) => {
    if (ts.isClassLike(n)) {
      const bases = new Set();
      for (const h of n.heritageClauses ?? [])
        for (const t of h.types)
          for (const d of resolved(checker.getSymbolAtLocation(t.expression))?.declarations ?? [])
            bases.add(d);
      baseOf.set(n, bases);
    }
    ts.forEachChild(n, heritage);
  };
  sources.forEach(heritage);

  const descendsFrom = (cls, ancestor) => {
    const seen = new Set();
    const queue = [cls];
    while (queue.length) {
      for (const b of baseOf.get(queue.pop()) ?? []) {
        // `const Base = class {}` is declared by its variable, not by the class.
        if (b === ancestor || b.initializer === ancestor) return true;
        if (!seen.has(b)) {
          seen.add(b);
          queue.push(b.initializer && ts.isClassLike(b.initializer) ? b.initializer : b);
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
  /** Every member of that name this package could have put there. */
  const linkByName = (decl, name) => {
    const found = (membersByName.get(name) ?? []).filter((m) => visibleFrom(decl.file, m.key));
    for (const m of found) decl.refs.add(m.key);
    return found.length > 0;
  };

  /**
   * Could this object literal be what a caller of the interface holds? Its whole
   * declaration comes along (a server's setup, say), so the name is not enough.
   */
  const fits = new Map();
  const couldBe = (object, signature) => {
    const id = `${object.pos}${object.getSourceFile().fileName}|${signature.pos}${signature.getSourceFile().fileName}`;
    if (!fits.has(id)) {
      const expected = checker.getContextualType(object);
      const property = expected && checker.getPropertyOfType(expected, memberName(signature.name));
      fits.set(
        id,
        Boolean(property?.declarations?.includes(signature)) ||
          checker.isTypeAssignableTo(
            checker.getTypeAtLocation(object),
            checker.getTypeAtLocation(signature.parent)
          )
      );
    }
    return fits.get(id);
  };

  const linkSymbol = (decl, symbol, name) => {
    const sym = resolved(symbol);
    for (const d of sym?.declarations ?? []) {
      const key = enclosing(d);
      if (key) {
        decl.refs.add(key);
        if (key !== decl.key && !decls.get(key).typeOnly) decl.targets.add(`${name} -> ${key}`);
      }
      const owner = d.parent;
      if (owner && ts.isClassLike(owner)) {
        for (const m of membersByName.get(name) ?? [])
          if (m.cls && m.cls !== owner && descendsFrom(m.cls, owner)) decl.refs.add(m.key);
      } else if (ts.isMethodSignature(d) || ts.isPropertySignature(d)) {
        // Of this repository's interface or type literal: anything of that name.
        // Of a library's (`Map.get`, `Promise.then`): only a class that says it
        // implements it.
        if (enclosing(owner) !== undefined) {
          for (const m of membersByName.get(name) ?? [])
            if (visibleFrom(decl.file, m.key) && (!m.literal || couldBe(m.literal, d)))
              decl.refs.add(m.key);
        } else
          for (const m of membersByName.get(name) ?? [])
            if (m.cls && descendsFrom(m.cls, owner)) decl.refs.add(m.key);
      }
    }
  };
  /** The package, or the module an ambient `declare module "x"` names, a declaration is from. */
  const originOf = (d) => {
    for (let n = d; n; n = n.parent)
      if (ts.isModuleDeclaration(n) && ts.isStringLiteral(n.name)) return n.name.text;
    const inside = d.getSourceFile().fileName.split("/node_modules/").at(-1).split("/");
    return inside.slice(0, inside[0].startsWith("@") ? 2 : 1).join("/");
  };
  /**
   * Where a name from outside this repository's sources comes from, through every
   * re-export on the way: a barrel can switch it without its users changing.
   */
  const externalTarget = (symbol) => {
    const end = resolved(symbol)?.declarations ?? [];
    if (end.some((d) => enclosing(d) || ownFiles.has(d.getSourceFile()))) return undefined;
    let last;
    for (let s = symbol; s && s.flags & ts.SymbolFlags.Alias; ) {
      const d = s.declarations?.find((x) => ownFiles.has(x.getSourceFile()));
      let st = d;
      while (st && !ts.isImportDeclaration(st) && !ts.isExportDeclaration(st)) st = st.parent;
      if (!st || d.isTypeOnly || st.isTypeOnly || st.importClause?.isTypeOnly) break;
      const imported =
        ts.isImportSpecifier(d) || ts.isExportSpecifier(d)
          ? (d.propertyName ?? d.name).text
          : ts.isImportClause(d)
            ? "default"
            : "*";
      if (st.moduleSpecifier) last = `${st.moduleSpecifier.text}:${imported}`;
      s = checker.getImmediateAliasedSymbol(s);
    }
    return last && (end[0] ? `${last} (${originOf(end[0])})` : last);
  };
  /** What an import binds, for a target outside this repository's sources. */
  const linkImport = (decl, symbol, name) => {
    const target = externalTarget(symbol);
    if (target) decl.targets.add(`${name} -> ${target}`);
  };
  const isModule = (symbol) => Boolean(symbol && symbol.flags & ts.SymbolFlags.ValueModule);
  /** A module used as a value, `Object.values(ns)`: any of its exports may be read. */
  const linkModule = (decl, module) => {
    for (const e of checker.getExportsOfModule(module)) {
      if (!(resolved(e)?.flags & ts.SymbolFlags.Value)) continue;
      linkSymbol(decl, e, e.name);
      linkImport(decl, e, e.name);
    }
  };
  /** `ns.name`, `ns["name"]` and `{ name } = ns` say which export they read. */
  const namesItsExport = (n) => {
    const p = n.parent;
    return (
      (ts.isPropertyAccessExpression(p) && p.expression === n) ||
      ts.isQualifiedName(p) ||
      (ts.isElementAccessExpression(p) &&
        p.expression === n &&
        checker.getTypeAtLocation(p.argumentExpression).isStringLiteral()) ||
      (ts.isVariableDeclaration(p) && p.initializer === n && ts.isObjectBindingPattern(p.name)) ||
      ts.isTypeQueryNode(p)
    );
  };
  /** `value.name`, `value["name"]` or `{ name } = value`: the member, or an admission. */
  const linkMember = (decl, type, name, called) => {
    const symbol = checker.getPropertyOfType(checker.getApparentType(type), name);
    if (symbol) return linkSymbol(decl, symbol, name);
    const guessed = linkByName(decl, name);
    if (called || guessed) decl.blind += 1;
  };

  // The name in `interface Api { read(): X }` declares a member, it calls none:
  // naming the type must not count as calling everything behind it.
  const declaresMember = (n) =>
    (ts.isMethodSignature(n.parent) || ts.isPropertySignature(n.parent)) && n.parent.name === n;

  for (const { key, nodes } of bodies) {
    const decl = decls.get(key);
    const visit = (n) => {
      if (ts.isIdentifier(n) || ts.isPrivateIdentifier(n)) {
        if (declaresMember(n)) return;
        const parent = n.parent;
        const symbol = checker.getSymbolAtLocation(n);
        if (symbol) {
          linkSymbol(decl, symbol, n.text);
          if (symbol.flags & ts.SymbolFlags.Alias) linkImport(decl, symbol, n.text);
          if (isModule(resolved(symbol)) && !namesItsExport(n)) linkModule(decl, resolved(symbol));
        } else if (ts.isPropertyAccessExpression(parent) && parent.name === n) {
          if (linkByName(decl, n.text) || isCalled(parent)) decl.blind += 1;
        }
        // `{ helper }` names the property and the value it takes.
        if (ts.isShorthandPropertyAssignment(parent) && parent.name === n) {
          const value = checker.getShorthandAssignmentValueSymbol(parent);
          if (value) {
            linkSymbol(decl, value, n.text);
            if (value.flags & ts.SymbolFlags.Alias) linkImport(decl, value, n.text);
          }
        }
      } else if (ts.isObjectBindingPattern(n)) {
        const type = checker.getTypeAtLocation(n);
        for (const e of n.elements) {
          const from = e.propertyName ?? e.name;
          if (e.dotDotDotToken || ts.isObjectBindingPattern(from) || ts.isArrayBindingPattern(from))
            continue;
          if (ts.isComputedPropertyName(from) && !ts.isStringLiteralLike(from.expression))
            decl.blind += 1;
          else linkMember(decl, type, memberName(from), false);
        }
      } else if (ts.isElementAccessExpression(n)) {
        const argument = checker.getTypeAtLocation(n.argumentExpression);
        const type = checker.getTypeAtLocation(n.expression);
        if (argument.isStringLiteral()) linkMember(decl, type, argument.value, isCalled(n));
        // table[name](), or keeping it to call later: known only at run time.
        else if (isCalled(n) || checker.getTypeAtLocation(n).getCallSignatures().length > 0)
          decl.blind += 1;
      } else if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const module =
          n.arguments[0] &&
          ts.isStringLiteralLike(n.arguments[0]) &&
          checker.getSymbolAtLocation(n.arguments[0]);
        let value = n;
        while (ts.isAwaitExpression(value.parent) || ts.isParenthesizedExpression(value.parent))
          value = value.parent;
        if (!module) decl.blind += 1;
        else if (!namesItsExport(value)) linkModule(decl, module);
      }
      ts.forEachChild(n, visit);
    };
    nodes.forEach(visit);
    decl.refs.delete(key);
  }

  for (const sf of sources) {
    const module = checker.getSymbolAtLocation(sf);
    if (!module) continue;
    files[relative(root, sf.fileName).split(sep).join("/")].exports = checker
      .getExportsOfModule(module)
      .filter((e) => (resolved(e)?.flags ?? 0) & ts.SymbolFlags.Value || !resolved(e)?.declarations)
      .map((e) => {
        const key = (resolved(e)?.declarations ?? []).map(enclosing).find(Boolean);
        return `${e.name} -> ${key ?? externalTarget(e) ?? "unknown"}`;
      })
      .sort();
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
          const factory = resolved(checker.getSymbolAtLocation(n.parent.expression));
          for (const d of factory?.declarations ?? []) {
            const at = enclosing(d);
            if (prefix && at) addRoot(`${prefix}_search_tools`, at);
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
      targets: [...d.targets].sort(),
      refs: [...d.refs].sort(),
    })),
    roots: Object.fromEntries([...roots].sort(([a], [b]) => (a < b ? -1 : 1))),
    files,
  };
}
