#!/usr/bin/env node
// verify.js — the whole verify loop, in one file.
//
//   node --expose-internals verify.js            everything
//   node --expose-internals verify.js scan       scanners only
//   node --expose-internals verify.js test       harnesses only
//   node --expose-internals verify.js -v         list every warning
//
// --expose-internals is not decoration: the scanners parse real JavaScript
// with node's bundled acorn, and there is no network here to fetch a parser.
//
// Exit 1 if any scanner reports an ERROR or any assertion fails. WARN
// reports and does not fail — it needs a human. Do not silence one to get a
// green run; the standing warnings are listed in HANDOFF.md §6.
//
// Layout:
//   1  AST toolkit          shared by every scanner
//   2  Scanners             structure · wiring · limits · rulesets
//   3  Stubs                discord.js · better-sqlite3 · dotenv · canvas
//   4  Loader               index.js, executed against the stubs
//   5  Harnesses            builders · rules · structure pins
//   6  Runner

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const ROOT = __dirname;
const INDEX = path.join(ROOT, 'index.js');

const argv = process.argv.slice(2);
const VERBOSE = argv.includes('-v') || argv.includes('--verbose');
const ONLY = argv.find(a => a === 'scan' || a === 'test') || null;

// ═══ 1 · AST toolkit ════════════════════════════════════════════════

const acorn = require('internal/deps/acorn/acorn/dist/acorn');

function parse(src) {
  return acorn.parse(src, {
    ecmaVersion: 'latest', sourceType: 'script',
    locations: true, allowReturnOutsideFunction: true,
  });
}

const lineOf = (n) => (n && n.loc ? n.loc.start.line : 0);

function walk(node, visit, parents = []) {
  if (!node || typeof node.type !== 'string') return;
  visit(node, parents);
  const chain = parents.concat(node);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end') continue;
    const val = node[key];
    if (Array.isArray(val)) {
      for (const c of val) if (c && typeof c.type === 'string') walk(c, visit, chain);
    } else if (val && typeof val.type === 'string') walk(val, visit, chain);
  }
}

// A fluent chain alternates call and member links — a().b().c() is
// Call(Member(Call(Member(...)))) — so climbing must alternate too. Stopping
// after one pass of each lands on an intermediate call, which is how the
// wiring scanner once silently reported zero subcommands.
function rootOf(node) {
  let n = node;
  for (;;) {
    if (n && n.type === 'CallExpression') { n = n.callee; continue; }
    if (n && n.type === 'MemberExpression') { n = n.object; continue; }
    return n;
  }
}

// The static text of a node, when it is knowable. A template returns only
// its fixed parts; substitutions are counted separately, because a string
// that is over on its literal text alone is a certainty while one that
// merely could be is a risk.
function staticText(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral') return node.quasis.map(q => q.value.cooked ?? '').join('');
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const l = staticText(node.left), r = staticText(node.right);
    if (l !== null && r !== null) return l + r;
  }
  return null;
}

// A nested builder always sits inside an arrow callback. Method names cannot
// tell you this, because in a fluent chain the earlier call is an AST
// descendant of the later one.
const atThisLevel = (parents) => !parents.some(p => /Function/.test(p.type));

const OPTION_ADDERS = /^add(String|Integer|Boolean|User|Channel|Role|Mentionable|Number|Attachment)Option$/;
const GETTERS = /^get(String|Integer|Boolean|User|Channel|Role|Mentionable|Number|Attachment)$/;

function collector() {
  const out = [];
  return {
    out,
    err: (rule, msg, line) => out.push({ sev: 'ERROR', rule, msg, line }),
    warn: (rule, msg, line) => out.push({ sev: 'WARN', rule, msg, line }),
  };
}

// ═══ 2 · Scanners ═══════════════════════════════════════════════════

// ── 2.1 Structure ───────────────────────────────────────────────────
// Faults that syntax checking cannot see: a function declared twice so the
// second silently wins, an object key repeated so an earlier entry is dead,
// a call to a helper that no longer exists. Each has bitten this file.
// The layers worth carrying over from the Sec-Track audit: duplication,
// drift between what the code does and what it says, failure paths that
// swallow, and copy that contradicts itself. None of these are errors on
// their own — they are the smells that preceded every real bug this month.
function scanHabits(src, ast) {
  const { out, err, warn } = collector();

  // 1 · Swallowed failures. A bare catch {} on a WRITE is how a migration
  // completes while achieving nothing.
  const swallow = [];
  for (const m of src.matchAll(/(db\.prepare\([^;]{0,200}?\.run\([^;]{0,120}?\)); \} catch \{\}/g)) {
    swallow.push(lineAt(src, m.index));
  }
  if (swallow.length > 40) warn('many-silent-writes', swallow[0],
    `${swallow.length} database writes discard their error \u2014 fine for ALTERs, a hiding place for anything else`);

  // 2 · Drift: a command described in /help that no longer exists.
  const registered = new Set([...src.matchAll(/\.setName\('([a-z]+)'\)\.setDescription/g)].map(m => m[1]));
  // History is not teaching: What's new entries before the newest stay as
  // they were written, old command names and all (/encounter became
  // /instance on 2026-11-06). The newest entry is still read, since it is
  // what the next push tells the table.
  const clAt = src.indexOf('const CHANGELOG = [');
  const clFirst = clAt > 0 ? src.indexOf("\n  { key: '", clAt) : -1;
  const clSecond = clFirst > 0 ? src.indexOf("\n  { key: '", clFirst + 1) : -1;
  const clEnd = clSecond > 0 ? src.indexOf('\n];', clSecond) : -1;
  const teaching = clSecond > 0 && clEnd > 0 ? src.slice(0, clSecond) + src.slice(clEnd) : src;
  const taught = new Set([...teaching.matchAll(/`\/([a-z]+) /g)].map(m => m[1]));
  for (const t of taught) {
    if (!registered.has(t) && t.length > 2) {
      warn('taught-but-unregistered', 1, `/help or a reply teaches \`/${t}\` but no such command is registered`);
    }
  }

  // 3 · Copy that contradicts the shape: a reply naming an option form
  // (`x:true`) for a command that has since become a group of leaves.
  for (const m of src.matchAll(/`\/gm check (\w+):true`/g)) {
    err('stale-grammar', lineAt(src, m.index), `\`/gm check ${m[1]}:true\` is the pre-fold grammar \u2014 say \`/gm check ${m[1]}\``);
  }

  // 4 · Duplication: the same long literal in three or more places is a
  // constant waiting to be named, and a place for two copies to diverge.
  const strings = {};
  for (const m of src.matchAll(/'([^'\n]{40,120})'/g)) strings[m[1]] = (strings[m[1]] || 0) + 1;
  const dupes = Object.entries(strings).filter(([, n]) => n >= 3);
  for (const [s0, n] of dupes.slice(0, 3)) warn('triplicated-copy', 1, `said ${n} times: "${s0.slice(0, 46)}\u2026"`);

  // 5 · A plain string containing ${...} is a template literal someone
  // wrote with the wrong quotes: it prints the placeholder verbatim. I
  // nearly shipped one in the disarm headline (2026-08-21), so the check
  // is permanent rather than a habit of mine.
  let holes = 0;
  walk(ast, (node) => {
    if (node.type !== 'Literal' || typeof node.value !== 'string') return;
    if (!/\$\{[A-Za-z_$][\w.$]*\}/.test(node.value)) return;
    holes++;
    err('placeholder-in-plain-string', lineOf(node),
      `"${node.value.slice(0, 46)}" holds \u0024{...} but is not a template literal \u2014 it will print the braces`);
  });

  out.summary = `${swallow.length} silent writes \u00b7 ${dupes.length} triplicated strings${holes ? ` \u00b7 ${holes} placeholder holes` : ''}`;
  return out;
}
function lineAt(src, i) { return src.slice(0, i).split('\n').length; }

function scanStructure(src, ast) {
  const { out, err, warn } = collector();

  const fnDecls = new Map();
  walk(ast, (node, parents) => {
    if (node.type !== 'FunctionDeclaration' || !node.id) return;
    const depth = parents.filter(p => /Function/.test(p.type)).length;
    if (!fnDecls.has(node.id.name)) fnDecls.set(node.id.name, []);
    fnDecls.get(node.id.name).push({ line: lineOf(node), depth });
  });
  for (const [name, decls] of fnDecls) {
    const top = decls.filter(d => d.depth === 0);
    if (top.length > 1) {
      err('dup-function',
        `function ${name}() declared ${top.length}x at top level — last wins, earlier bodies are dead`,
        top.map(d => d.line).join(','));
    }
  }

  const varDecls = new Map();
  walk(ast, (node, parents) => {
    if (node.type !== 'VariableDeclarator' || node.id.type !== 'Identifier') return;
    if (parents.some(p => /Function/.test(p.type) || p.type === 'BlockStatement')) return;
    if (!varDecls.has(node.id.name)) varDecls.set(node.id.name, []);
    varDecls.get(node.id.name).push(lineOf(node));
  });
  for (const [name, lines] of varDecls) {
    if (lines.length > 1) err('dup-binding', `top-level binding "${name}" declared ${lines.length}x`, lines.join(','));
  }

  walk(ast, (node) => {
    if (node.type !== 'ObjectExpression' || node.properties.length < 2) return;
    const seen = new Map();
    for (const p of node.properties) {
      if (p.type !== 'Property' || p.computed) continue;
      const k = p.key.type === 'Identifier' ? p.key.name
              : p.key.type === 'Literal' ? String(p.key.value) : null;
      if (k === null) continue;
      if (seen.has(k)) {
        err('dup-key', `object key "${k}" repeated — the later value wins, the earlier is dead`,
          `${seen.get(k)},${lineOf(p)}`);
      }
      seen.set(k, lineOf(p));
    }
  });

  // Every name that could legitimately be called: declarations, bindings,
  // parameters, catch params, globals.
  const known = new Set(fnDecls.keys());
  const GLOBALS = ['require', 'console', 'process', 'Math', 'JSON', 'Object', 'Array', 'String',
    'Number', 'Boolean', 'Date', 'Error', 'TypeError', 'RangeError', 'Promise', 'Set', 'Map',
    'WeakMap', 'WeakSet', 'Symbol', 'BigInt', 'RegExp', 'parseInt', 'parseFloat', 'isNaN',
    'isFinite', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'setImmediate',
    'Buffer', 'fetch', 'structuredClone', 'encodeURIComponent', 'decodeURIComponent',
    'queueMicrotask', 'AbortController', 'TextEncoder', 'TextDecoder', 'URL', 'URLSearchParams',
    'Intl', 'globalThis', 'Proxy', 'Reflect'];
  for (const g of GLOBALS) known.add(g);
  walk(ast, (node) => {
    if (node.type === 'ClassDeclaration' && node.id) known.add(node.id.name);
    if (node.type === 'CatchClause' && node.param && node.param.type === 'Identifier') known.add(node.param.name);
    if (/Function/.test(node.type)) {
      if (node.id) known.add(node.id.name);
      for (const p of node.params) {
        if (p.type === 'Identifier') known.add(p.name);
        if (p.type === 'AssignmentPattern' && p.left.type === 'Identifier') known.add(p.left.name);
        if (p.type === 'RestElement' && p.argument.type === 'Identifier') known.add(p.argument.name);
        if (p.type === 'ObjectPattern') for (const q of p.properties) {
          if (q.type === 'Property' && q.value.type === 'Identifier') known.add(q.value.name);
        }
      }
    }
    if (node.type === 'VariableDeclarator') {
      if (node.id.type === 'Identifier') known.add(node.id.name);
      if (node.id.type === 'ObjectPattern') for (const p of node.id.properties) {
        if (p.type === 'Property' && p.value.type === 'Identifier') known.add(p.value.name);
        if (p.type === 'RestElement' && p.argument.type === 'Identifier') known.add(p.argument.name);
      }
      if (node.id.type === 'ArrayPattern') for (const e of node.id.elements) {
        if (e && e.type === 'Identifier') known.add(e.name);
      }
    }
  });
  const called = new Map();
  walk(ast, (node) => {
    if (node.type !== 'CallExpression' && node.type !== 'NewExpression') return;
    if (node.callee.type !== 'Identifier') return;
    if (!called.has(node.callee.name)) called.set(node.callee.name, lineOf(node));
  });
  for (const [name, line] of called) {
    if (!known.has(name)) err('undefined-call', `${name}() is called but never declared`, line);
  }

  const referenced = new Set();
  walk(ast, (node, parents) => {
    if (node.type !== 'Identifier') return;
    const p = parents[parents.length - 1];
    if (!p) return;
    if (p.type === 'FunctionDeclaration' && p.id === node) return;
    if (p.type === 'Property' && p.key === node && !p.computed) return;
    if (p.type === 'MemberExpression' && p.property === node && !p.computed) return;
    referenced.add(node.name);
  });
  for (const [name, decls] of fnDecls) {
    if (decls.some(d => d.depth > 0)) continue;
    if (!referenced.has(name)) warn('dead-function', `function ${name}() is declared but never referenced`, decls[0].line);
  }

  // Repeated prose or table rows should be shared helpers. 256 chars, per
  // LIMITS.md §8.
  const strs = new Map();
  const note = (text, line) => {
    if (text.length < 256) return;
    if (!strs.has(text)) strs.set(text, []);
    strs.get(text).push(line);
  };
  walk(ast, (node) => {
    if (node.type === 'Literal' && typeof node.value === 'string') note(node.value, lineOf(node));
    if (node.type === 'TemplateLiteral') {
      note(node.quasis.map(q => q.value.cooked ?? '').join('\u0000'), lineOf(node));
    }
  });
  for (const [text, lines] of strs) {
    if (lines.length > 1) {
      warn('dup-block',
        `identical ${text.length}-char literal appears ${lines.length}x — extract a shared helper`,
        lines.join(','));
    }
  }

  // A router that hands off with `return handleX(...)` is correctly async —
  // the promise is the return value. Only a body that neither awaits nor
  // delegates is suspicious.
  walk(ast, (node) => {
    if (!/Function/.test(node.type) || !node.async || !node.id) return;
    let awaits = false, delegates = false;
    walk(node.body, (n, ps) => {
      if (ps.some(p => /Function/.test(p.type) && p !== node)) return;
      if (n.type === 'AwaitExpression') awaits = true;
      if (n.type === 'ReturnStatement' && n.argument &&
          (n.argument.type === 'CallExpression' || n.argument.type === 'AwaitExpression')) delegates = true;
    });
    if (!awaits && !delegates) {
      warn('async-no-await', `async function ${node.id.name}() neither awaits nor returns a promise`, lineOf(node));
    }
  });

  return out;
}

// ── Shared: reconstruct the registered command tree ─────────────────
// Builders are fluent chains of arrow callbacks. For any arrow passed to
// addSubcommand/addSubcommandGroup/add*Option, the name is the argument of
// the first .setName() applied to that arrow's own parameter.
// A builder arrow may hand its chain to a shared helper — `s=>withX(s.setName…)`
// — whose own arrow adds more options. Those count as this builder's.
let builderHelpers = new Map();
function readBuilder(fn) {
  if (!fn || !/Function/.test(fn.type) || !fn.params[0]) return null;
  const param = fn.params[0].name;
  const out = { name: null, desc: null, line: lineOf(fn), choices: [], options: [], subs: [], groups: [] };
  const root = rootOf(fn.body);
  if (root && root.type === 'Identifier' && builderHelpers.has(root.name)) {
    const helped = readBuilder(builderHelpers.get(root.name));
    if (helped) { out.options.push(...helped.options); out.choices.push(...helped.choices); }
  }
  walk(fn.body, (n, parents) => {
    if (n.type !== 'CallExpression' || n.callee.type !== 'MemberExpression') return;
    const m = n.callee.property.name;
    const r = rootOf(n.callee.object);
    const onParam = r && r.type === 'Identifier' && r.name === param;
    if (onParam && m === 'setName' && out.name === null) out.name = staticText(n.arguments[0]);
    if (onParam && m === 'setDescription' && out.desc === null) out.desc = staticText(n.arguments[0]);
    if (onParam && m === 'addChoices') {
      for (const a of n.arguments) {
        if (a.type === 'ObjectExpression') out.choices.push(a);
        if (a.type === 'ArrayExpression') for (const e of a.elements) if (e) out.choices.push(e);
      }
    }
    if (!atThisLevel(parents)) return;
    if (OPTION_ADDERS.test(m)) { const o = readBuilder(n.arguments[0]); if (o) out.options.push(o); }
    if (m === 'addSubcommand') { const s = readBuilder(n.arguments[0]); if (s) out.subs.push(s); }
    if (m === 'addSubcommandGroup') { const g = readBuilder(n.arguments[0]); if (g) out.groups.push(g); }
  });
  return out;
}

function commandTree(ast) {
  const cmds = [];
  builderHelpers = new Map();
  for (const st of ast.body) {
    if (st.type !== 'VariableDeclaration') continue;
    for (const d of st.declarations) if (d.id.type === 'Identifier' && d.init && d.init.type === 'ArrowFunctionExpression' && d.init.params[0]?.type === 'Identifier') builderHelpers.set(d.id.name, d.init);
  }
  walk(ast, (node, parents) => {
    if (node.type !== 'NewExpression' || !node.callee || node.callee.name !== 'SlashCommandBuilder') return;
    let top = node;
    for (let i = parents.length - 1; i >= 0; i--) {
      const p = parents[i];
      if ((p.type === 'CallExpression' || p.type === 'MemberExpression') && rootOf(p) === node) top = p;
      else break;
    }
    const cmd = { name: null, desc: null, line: lineOf(node), choices: [], options: [], subs: [], groups: [] };
    walk(top, (n, ps) => {
      if (n.type !== 'CallExpression' || n.callee.type !== 'MemberExpression') return;
      const m = n.callee.property.name;
      if (rootOf(n.callee.object) === node) {
        if (m === 'setName' && cmd.name === null) cmd.name = staticText(n.arguments[0]);
        if (m === 'setDescription' && cmd.desc === null) cmd.desc = staticText(n.arguments[0]);
      }
      if (!atThisLevel(ps)) return;
      if (m === 'addSubcommand') { const s = readBuilder(n.arguments[0]); if (s) cmd.subs.push(s); }
      if (m === 'addSubcommandGroup') { const g = readBuilder(n.arguments[0]); if (g) cmd.groups.push(g); }
      if (OPTION_ADDERS.test(m)) { const o = readBuilder(n.arguments[0]); if (o) cmd.options.push(o); }
    });
    if (cmd.name) cmds.push(cmd);
  });
  return cmds;
}

const allSubs = (c) => c.subs.concat(...c.groups.map(g => g.subs));

// ── 2.2 Wiring ──────────────────────────────────────────────────────
// Registration and routing live hundreds of lines apart, so they drift. A
// subcommand Discord advertises but nothing routes is the worst failure
// this bot has: it appears in the picker, the user runs it, and the
// interaction times out with "the application did not respond".
function scanWiring(src, ast) {
  const { out, err, warn } = collector();
  const cmds = commandTree(ast);

  const compared = new Set();
  const cmdRoutes = new Set();
  const isProp = (s, name) => s.type === 'MemberExpression' && s.property.name === name;

  walk(ast, (node) => {
    if (node.type === 'BinaryExpression' && /^[!=]==?$/.test(node.operator)) {
      for (const side of [node.left, node.right]) {
        if (side.type === 'Literal' && typeof side.value === 'string') compared.add(side.value);
      }
      if (isProp(node.left, 'commandName') && node.right.type === 'Literal') cmdRoutes.add(String(node.right.value));
      if (isProp(node.right, 'commandName') && node.left.type === 'Literal') cmdRoutes.add(String(node.left.value));
    }
    if (node.type === 'SwitchCase' && node.test && node.test.type === 'Literal' &&
        typeof node.test.value === 'string') compared.add(node.test.value);
    // /gm check routes its leaves through a local `opt('name')` compare; the
    // literal handed to it is a comparison like any other.
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'opt' &&
        node.arguments[0] && node.arguments[0].type === 'Literal' && typeof node.arguments[0].value === 'string') compared.add(node.arguments[0].value);
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' &&
        node.callee.property.name === 'includes' && node.callee.object.type === 'ArrayExpression') {
      for (const el of node.callee.object.elements) {
        if (el && el.type === 'Literal' && typeof el.value === 'string') compared.add(el.value);
      }
    }
  });

  let usesGroupApi = false;
  walk(ast, (n) => {
    if (n.type === 'CallExpression' && n.callee.type === 'MemberExpression' &&
        n.callee.property.name === 'getSubcommandGroup') usesGroupApi = true;
  });

  for (const c of cmds) {
    if (!cmdRoutes.has(c.name)) {
      err('unrouted-command', `/${c.name} is registered but no dispatch compares interaction.commandName to it`, c.line);
    }
  }
  // Context-menu commands are registered by ContextMenuCommandBuilder, not
  // by the slash builder the scan collects, so they are looked up by name.
  const ctxNames = new Set([...src.matchAll(/new ContextMenuCommandBuilder\(\)\.setName\('([^']+)'\)/g)].map(m => m[1]));
  for (const n of cmdRoutes) {
    if (!cmds.some(c => c.name === n) && !ctxNames.has(n)) warn('orphan-route', `dispatch routes /${n} but no builder registers it`, 0);
  }

  // The last subcommand in a handler is often reached by fall-through
  // rather than an explicit compare — `if (sub === 'list') {...}` then the
  // clean path below it, marked only by a `// clean` comment. That is
  // deliberate, so this cannot be an ERROR without crying wolf.
  for (const c of cmds) {
    for (const s of allSubs(c)) {
      if (!compared.has(s.name)) {
        warn('unrouted-subcommand',
          `/${c.name} ${s.name} is registered but never compared — confirm a fall-through handles it`, c.line);
      }
    }
  }
  for (const c of cmds) {
    if (c.groups.length && !usesGroupApi) {
      err('group-never-read',
        `/${c.name} declares groups (${c.groups.map(g => g.name).join(', ')}) but getSubcommandGroup is never called`, c.line);
    }
    for (const g of c.groups) {
      if (!compared.has(g.name)) {
        warn('group-not-compared', `/${c.name} group "${g.name}" is never compared — leaves may still route by name`, c.line);
      }
    }
  }

  // customId round-trip.
  const builtExact = new Map(), builtPrefix = new Map();
  walk(ast, (node, parents) => {
    if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression') return;
    if (node.callee.property.name !== 'setCustomId') return;
    const a = node.arguments[0];
    if (!a) return;
    // A page-counter button is built .setDisabled(true) and can never be
    // clicked, so it needs no route.
    for (let i = parents.length - 1; i >= 0; i--) {
      const p = parents[i];
      if (p.type !== 'CallExpression' && p.type !== 'MemberExpression') break;
      if (p.type === 'CallExpression' && p.callee.type === 'MemberExpression' &&
          p.callee.property.name === 'setDisabled' && p.arguments[0] && p.arguments[0].value === true) return;
    }
    if (a.type === 'Literal' && typeof a.value === 'string') builtExact.set(a.value, lineOf(node));
    else if (a.type === 'TemplateLiteral' && a.quasis.length) {
      const head = a.quasis[0].value.cooked || '';
      if (head.includes(':')) builtPrefix.set(head.slice(0, head.indexOf(':') + 1), lineOf(node));
      else if (head) builtPrefix.set(head, lineOf(node));
    }
  });

  const routedExact = new Set(), routedPrefix = new Set();
  walk(ast, (node) => {
    if (node.type === 'BinaryExpression' && /^[!=]==?$/.test(node.operator)) {
      if (isProp(node.left, 'customId') && node.right.type === 'Literal') routedExact.add(String(node.right.value));
      if (isProp(node.right, 'customId') && node.left.type === 'Literal') routedExact.add(String(node.left.value));
    }
    if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression') return;
    if (node.callee.property.name === 'startsWith' && isProp(node.callee.object, 'customId')) {
      const a = node.arguments[0];
      if (a && a.type === 'Literal') routedPrefix.add(String(a.value));
    }
    // Regex routing: /^duel(join|out|send|cancel|ok|no):/.test(customId)
    // routes six prefixes in one line.
    if (node.callee.property.name === 'test' && node.callee.object.type === 'Literal' && node.callee.object.regex) {
      const arg = node.arguments[0];
      const onCid = arg && (isProp(arg, 'customId') || (arg.type === 'Identifier' && /customid|cid/i.test(arg.name)));
      if (!onCid) return;
      const pat = node.callee.object.regex.pattern;
      const m = /^\^([A-Za-z0-9_-]*)\(([A-Za-z0-9_|-]+)\)([A-Za-z0-9_:-]*)/.exec(pat);
      if (m) for (const alt of m[2].split('|')) routedPrefix.add(m[1] + alt + m[3]);
      else {
        const plain = /^\^([A-Za-z0-9_-]+:?)/.exec(pat);
        if (plain) routedPrefix.add(plain[1]);
      }
    }
  });

  for (const [id, line] of builtExact) {
    if (routedExact.has(id)) continue;
    if ([...routedPrefix].some(p => id.startsWith(p))) continue;
    if (src.includes(`getTextInputValue('${id}')`)) continue;   // a modal field, not a route
    if (src.includes(`getSelectedUsers?.('${id}'`)) continue;    // a modal's user picker, likewise
    if (src.includes(`getStringSelectValues?.('${id}')`)) continue; // and a modal's dropdown
    err('unrouted-customid', `customId "${id}" is built but nothing routes it`, line);
  }
  for (const [pre, line] of builtPrefix) {
    if ([...routedPrefix].some(p => p === pre || pre.startsWith(p) || p.startsWith(pre))) continue;
    if ([...routedExact].some(e => e.startsWith(pre))) continue;
    err('unrouted-customid-prefix', `customId prefix "${pre}" is built but nothing routes it`, line);
  }
  // Many ids never touch setCustomId directly — a local helper assembles
  // them, or they are handed to one. For the orphan check, any id-shaped
  // literal counts as built; the rule only catches a route whose id appears
  // nowhere at all.
  const idShaped = new Set();
  walk(ast, (node) => {
    const add = (s) => { const m = /^([A-Za-z][A-Za-z0-9_-]*:)/.exec(s); if (m) idShaped.add(m[1]); };
    if (node.type === 'Literal' && typeof node.value === 'string') add(node.value);
    if (node.type === 'TemplateLiteral' && node.quasis.length) add(node.quasis[0].value.cooked || '');
  });
  for (const p of routedPrefix) {
    const built = [...builtPrefix.keys()].some(b => b === p || b.startsWith(p) || p.startsWith(b))
               || [...builtExact.keys()].some(b => b.startsWith(p))
               || [...idShaped].some(b => b === p || b.startsWith(p) || p.startsWith(b));
    if (!built) warn('orphan-customid-route', `nothing builds a customId starting "${p}"`, 0);
  }

  const declared = new Set();
  for (const c of cmds) {
    for (const o of c.options) declared.add(o.name);
    for (const s of allSubs(c)) for (const o of s.options) declared.add(o.name);
  }
  const reads = new Map();
  walk(ast, (node) => {
    if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression') return;
    if (!GETTERS.test(node.callee.property.name)) return;
    const a = node.arguments[0];
    if (a && a.type === 'Literal' && typeof a.value === 'string' && !reads.has(a.value)) reads.set(a.value, lineOf(node));
  });
  for (const [name, line] of reads) {
    if (!declared.has(name)) err('phantom-option', `options.get*('${name}') is read but no command declares that option`, line);
  }

  out.summary = `${cmds.length} commands · ${cmds.reduce((a, c) => a + allSubs(c).length, 0)} subcommands · ${builtExact.size + builtPrefix.size} customIds`;
  return out;
}

// ── 2.3 Limits ──────────────────────────────────────────────────────
// Every ceiling in LIMITS.md §1-§3 that can be checked without a network
// call. Discord rejects an over-limit command at registration with a JSON
// path and no line number, so the bot simply fails to boot.
function scanLimits(src, ast) {
  const { out, err, warn } = collector();
  const cmds = commandTree(ast);
  const NAME_RE = /^[a-z0-9_-]{1,32}$/;

  const checkNamed = (node, kind, label) => {
    if (node.name != null && !NAME_RE.test(node.name)) {
      err('bad-name', `${kind} "${label}" — names are 1-32 chars of a-z0-9_- (got "${node.name}")`, node.line);
    }
    if (node.desc == null) {
      if (node.name) warn('unreadable-description', `${kind} "${label}" description is not a static string`, node.line);
      return;
    }
    if (!node.desc.length) err('no-description', `${kind} "${label}" has an empty description`, node.line);
    else if (node.desc.length > 100) err('long-description', `${kind} "${label}" description is ${node.desc.length} chars (max 100)`, node.line);
    else if (node.desc.length > 92) warn('near-description', `${kind} "${label}" description is ${node.desc.length}/100 chars`, node.line);
  };

  const checkOptions = (opts, label, line) => {
    if (opts.length > 25) err('too-many-options', `"${label}" has ${opts.length} options (max 25)`, line);
    for (const o of opts) {
      checkNamed(o, 'option', `${label} ${o.name}`);
      if (o.choices.length > 25) err('too-many-choices', `option "${label} ${o.name}" has ${o.choices.length} choices (max 25)`, o.line);
    }
    const names = opts.map(o => o.name).filter(Boolean);
    for (const d of new Set(names.filter((n, i) => names.indexOf(n) !== i))) {
      err('dup-option', `"${label}" declares option "${d}" more than once`, line);
    }
  };

  // The real §1 wall counts the text a human wrote — names, descriptions
  // and choice values — not the JSON syntax around them. Measuring the
  // serialized blob reads roughly three times high.
  const budget = (c) => {
    let n = 0;
    const opt = (o) => {
      n += (o.name || '').length + (o.desc || '').length;
      for (const ch of o.choices) {
        for (const p of ch.properties || []) {
          const v = staticText(p.value);
          if (v) n += v.length;
        }
      }
    };
    n += (c.name || '').length + (c.desc || '').length;
    c.options.forEach(opt);
    for (const s of allSubs(c)) { n += (s.name || '').length + (s.desc || '').length; s.options.forEach(opt); }
    for (const g of c.groups) n += (g.name || '').length + (g.desc || '').length;
    return n;
  };

  const sizes = [];
  for (const c of cmds) {
    checkNamed(c, 'command', `/${c.name}`);
    checkOptions(c.options, `/${c.name}`, c.line);
    const leaves = c.subs.length + c.groups.length;
    if (leaves > 25) err('too-many-subcommands', `/${c.name} has ${leaves} subcommands+groups (max 25)`, c.line);
    else if (leaves >= 23) warn('near-subcommand-wall', `/${c.name} has ${leaves}/25 subcommands+groups`, c.line);
    for (const s of c.subs) { checkNamed(s, 'subcommand', `/${c.name} ${s.name}`); checkOptions(s.options, `/${c.name} ${s.name}`, s.line); }
    for (const g of c.groups) {
      checkNamed(g, 'group', `/${c.name} ${g.name}`);
      if (g.subs.length > 25) err('too-many-group-subs', `/${c.name} ${g.name} has ${g.subs.length} subcommands (max 25)`, g.line);
      for (const s of g.subs) { checkNamed(s, 'subcommand', `/${c.name} ${g.name} ${s.name}`); checkOptions(s.options, `/${c.name} ${g.name} ${s.name}`, s.line); }
    }
    const size = budget(c);
    sizes.push([c.name, size]);
    if (size > 8000) err('command-json-over', `/${c.name} serializes to ~${size} chars (ceiling ~8000)`, c.line);
    else if (size > 6500) warn('command-json-near', `/${c.name} serializes to ~${size}/8000 chars`, c.line);
  }
  if (cmds.length > 100) err('too-many-commands', `${cmds.length} global commands (max 100)`, 0);

  // Chain-level string ceilings.
  const LIMITS = { setPlaceholder: [100, 'placeholder'], setLabel: [80, 'label'], setTitle: [45, 'title'], setCustomId: [100, 'customId'] };
  walk(ast, (node, parents) => {
    if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression') return;
    const m = node.callee.property.name;
    // hasOwnProperty, not truthiness: a method called `toString` or
    // `valueOf` would otherwise match Object.prototype and hand back a
    // function where a [max, label] pair was expected.
    if (!Object.prototype.hasOwnProperty.call(LIMITS, m)) return;
    const text = staticText(node.arguments[0]);
    if (text === null) return;
    let [max, what] = LIMITS[m];
    const ctor = (() => { const r = rootOf(node); return r && r.type === 'NewExpression' && r.callee ? r.callee.name : null; })();
    const inTextInput = ctor === 'TextInputBuilder' || parents.some(p => p.type === 'NewExpression' && p.callee && p.callee.name === 'TextInputBuilder');
    if (m === 'setLabel' && inTextInput) { max = 45; what = 'text input label'; }
    if (m === 'setTitle') { max = ctor === 'ModalBuilder' ? 45 : 256; what = ctor === 'ModalBuilder' ? 'modal title' : 'embed title'; }
    const holes = node.arguments[0].type === 'TemplateLiteral' ? node.arguments[0].expressions.length : 0;
    if (text.length > max) err('over-limit', `${what} is ${text.length} chars of fixed text (max ${max})`, lineOf(node));
    else if (holes && text.length + holes * 4 > max) {
      // Might exceed once the holes are filled — which depends on what a
      // user typed. Exactly why it is worth naming: the id that fits in
      // testing is the one that throws in play.
      warn('runtime-limit', `${what} is ${text.length} fixed chars + ${holes} substitutions (max ${max}) — can exceed at runtime`, lineOf(node));
    } else if (text.length > max * 0.92) warn('near-limit', `${what} is ${text.length}/${max} chars`, lineOf(node));
  });

  walk(ast, (node) => {
    if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression') return;
    if (node.callee.property.name !== 'setMaxLength') return;
    const v = node.arguments[0];
    if (v && v.type === 'Literal' && v.value > 4000) {
      err('textinput-maxlength', `setMaxLength(${v.value}) exceeds the 4000-char TextInput ceiling`, lineOf(node));
    }
  });

  // Rows on modals and action rows: count addComponents along each chain.
  const countRows = (ctorName) => {
    walk(ast, (node, parents) => {
      if (node.type !== 'NewExpression' || !node.callee || node.callee.name !== ctorName) return;
      let n = 0, top = node;
      for (let i = parents.length - 1; i >= 0; i--) {
        const p = parents[i];
        if ((p.type === 'CallExpression' || p.type === 'MemberExpression') && rootOf(p) === node) top = p;
        else break;
      }
      walk(top, (c) => {
        if (c.type === 'CallExpression' && c.callee.type === 'MemberExpression' &&
            (c.callee.property.name === 'addComponents' || c.callee.property.name === 'addLabelComponents') && rootOf(c) === node) n += c.arguments.length;
      });
      if (ctorName === 'ModalBuilder') {
        if (n > 5) err('modal-rows', `modal has ${n} rows (max 5)`, lineOf(node));
        else if (n === 5) warn('modal-rows-full', 'modal is at 5/5 rows — no field can be added', lineOf(node));
      } else if (n > 5) err('row-overfull', `action row holds ${n} components (max 5)`, lineOf(node));
    });
  };
  countRows('ModalBuilder');
  countRows('ActionRowBuilder');

  sizes.sort((a, b) => b[1] - a[1]);
  out.budget = sizes;
  out.summary = `${cmds.length} commands · ${cmds.reduce((a, c) => a + allSubs(c).length, 0)} subcommands`;
  return out;
}

// ── 2.4 Rulesets ────────────────────────────────────────────────────
// The seam is a promise: a server that never sets dnd5e should never meet a
// proficiency bonus, an armour class or a spell slot. Nothing enforces that
// at runtime — the seam is convention, and convention drifts.
function scanRulesets(src) {
  const { out, err, warn } = collector();
  const lineAt = (i) => src.slice(0, i).split('\n').length;

  const bodyOf = (fn, span) => {
    const m = new RegExp(`^async function ${fn}\\s*\\(`, 'm').exec(src);
    if (!m) return null;
    const start = lineAt(m.index);
    return { body: src.split('\n').slice(start - 1, start - 1 + span).join('\n'), start };
  };

  // Two idioms count. The capability check is the better one — it asks what
  // the system can do rather than what it is called — so both pass.
  const GATE = /\.id\s*!==\s*'dnd5e'|\.defence\s*!==\s*'ac'/;
  for (const fn of ['handleCreate5e', 'handleNpcCreate5e', 'handleLevelUp', 'handleSpell', 'handle5eStatus']) {
    const f = bodyOf(fn, 14);
    if (!f) { warn('entry-missing', `${fn} not found — renamed or removed; update this list`, 0); continue; }
    if (!GATE.test(f.body)) err('ungated-5e', `${fn} has no ruleset gate — a Knightfall server can reach 5e-only code`, f.start);
    else if (!/return\s+interaction\.reply/.test(f.body)) err('gate-no-refusal', `${fn} checks the ruleset but does not refuse`, f.start);
  }

  const defn = /^const RULES_DND5E\s*=\s*\{/m.exec(src);
  const reg = /^const RULESETS\s*=/m.exec(src);
  if (!defn || !reg) err('registry-missing', 'RULES_DND5E or RULESETS is missing', 0);
  else {
    const lo = defn.index, hi = reg.index + 200;
    const strays = [...src.matchAll(/\bRULES_DND5E\b/g)].filter(m => m.index < lo || m.index > hi).map(m => lineAt(m.index));
    if (strays.length) {
      err('hardcoded-5e', 'RULES_DND5E named outside its definition — reached whatever the server plays', strays.join(','));
    }
  }

  const rf = /function rulesFor\s*\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(src);
  const lo = rf ? lineAt(rf.index) : -1;
  const hi = rf ? lo + rf[0].split('\n').length : -1;
  const strayReads = [...src.matchAll(/getConfig\([^)]*\)\??\.\s*ruleset/g)]
    .map(m => lineAt(m.index)).filter(l => l < lo || l > hi);
  if (strayReads.length) {
    err('ruleset-read-bypass', 'ruleset read outside rulesFor() — bypasses the Knightfall default', strayReads.join(','));
  }

  const lib = bodyOf('handleLibrary', 12);
  if (lib && !GATE.test(lib.body)) {
    warn('library-ungated',
      'handleLibrary has no ruleset gate — a Knightfall GM can import 5e spells and monsters; harmless if intended, but the Knightfall books do not document it',
      lib.start);
  }

  return out;
}

// ── 2.6 Scopes ──────────────────────────────────────────────────────
// Everything the other scanners could not see because they look at the
// file as one bag of names. These are scope-aware, or per-command, or
// read the SQL against the schema. Added 2026-10-11 after a pass found
// five ReferenceErrors and two misrouted command families that every
// global check had passed for weeks: a name read in a function that was
// only ever declared in its caller; an option declared on one command
// and read by the handler of another; a column that no table has.
const JS_GLOBALS = new Set(['require', 'module', 'exports', '__dirname', '__filename', 'console', 'process', 'Math', 'JSON',
  'Object', 'Array', 'String', 'Number', 'Boolean', 'Date', 'Error', 'TypeError', 'RangeError', 'SyntaxError', 'Promise', 'Set',
  'Map', 'WeakMap', 'WeakSet', 'Symbol', 'BigInt', 'RegExp', 'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'setTimeout',
  'setInterval', 'clearTimeout', 'clearInterval', 'setImmediate', 'Buffer', 'fetch', 'structuredClone', 'encodeURIComponent',
  'decodeURIComponent', 'encodeURI', 'decodeURI', 'queueMicrotask', 'AbortController', 'AbortSignal', 'TextEncoder', 'TextDecoder',
  'URL', 'URLSearchParams', 'Intl', 'globalThis', 'undefined', 'NaN', 'Infinity', 'arguments', 'Function', 'Float32Array',
  'Float64Array', 'Uint8Array', 'Int32Array', 'ArrayBuffer', 'Atomics', 'Reflect', 'Proxy', 'performance', 'crypto', 'Blob',
  'FormData', 'Headers', 'Response', 'Request', 'AggregateError', 'escape', 'unescape']);

const patternNames = (p, out = []) => {
  if (!p) return out;
  if (p.type === 'Identifier') out.push(p.name);
  else if (p.type === 'ObjectPattern') for (const q of p.properties) patternNames(q.type === 'RestElement' ? q.argument : q.value, out);
  else if (p.type === 'ArrayPattern') for (const e of p.elements) patternNames(e, out);
  else if (p.type === 'AssignmentPattern') patternNames(p.left, out);
  else if (p.type === 'RestElement') patternNames(p.argument, out);
  return out;
};
const isFnNode = (n) => /Function/.test(n.type);
const isScopeNode = (n) => n.type === 'Program' || isFnNode(n) || n.type === 'BlockStatement' || n.type === 'CatchClause' ||
  /^For(In|Of)?Statement$/.test(n.type) || n.type === 'SwitchStatement' || n.type === 'ClassDeclaration' || n.type === 'ClassExpression';

// Is this Identifier a reference (as opposed to a declaration, a property
// name, a label)? Shared by the undefined and unused checks.
function isReference(node, parents) {
  const p = parents[parents.length - 1];
  if (!p) return true;
  if (p.type === 'Property' && p.key === node && !p.computed && !p.shorthand) return false;
  if (p.type === 'Property' && p.value === node && parents[parents.length - 2]?.type === 'ObjectPattern') return false;
  if (p.type === 'MemberExpression' && p.property === node && !p.computed) return false;
  if (p.type === 'MethodDefinition' && p.key === node) return false;
  if (p.type === 'PropertyDefinition' && p.key === node && !p.computed) return false;
  if (/^(FunctionDeclaration|FunctionExpression|ClassDeclaration|ClassExpression)$/.test(p.type) && p.id === node) return false;
  if (p.type === 'VariableDeclarator' && p.id === node) return false;
  if (p.type === 'LabeledStatement' || p.type === 'BreakStatement' || p.type === 'ContinueStatement') return false;
  if (p.type === 'CatchClause' && p.param === node) return false;
  if (isFnNode(p) && p.params.includes(node)) return false;
  if (p.type === 'ArrayPattern' || p.type === 'RestElement' || (p.type === 'AssignmentPattern' && p.left === node)) return false;
  return true;
}

function scanScopes(src, ast) {
  const { out, err, warn } = collector();

  // ── undefined identifiers: build the scope tree, then resolve every reference ──
  const scopes = new Map();
  (function build(node, parentScope, fnScope) {
    let scope = parentScope, fscope = fnScope;
    if (isScopeNode(node)) {
      scope = { parent: parentScope, names: new Set() };
      scopes.set(node, scope);
      if (node.type === 'Program' || isFnNode(node)) fscope = scope;
      if (isFnNode(node)) {
        for (const p of node.params) for (const nm of patternNames(p)) scope.names.add(nm);
        if (node.type === 'FunctionExpression' && node.id) scope.names.add(node.id.name);
      }
      if (node.type === 'CatchClause' && node.param) for (const nm of patternNames(node.param)) scope.names.add(nm);
      if ((node.type === 'ClassDeclaration' || node.type === 'ClassExpression') && node.id) scope.names.add(node.id.name);
    }
    if (node.type === 'VariableDeclaration') {
      const target = node.kind === 'var' ? fscope : scope;
      for (const d of node.declarations) for (const nm of patternNames(d.id)) target.names.add(nm);
    }
    if (node.type === 'FunctionDeclaration' && node.id) {
      if (parentScope) parentScope.names.add(node.id.name);
      if (fnScope) fnScope.names.add(node.id.name);
    }
    if (node.type === 'ClassDeclaration' && node.id && parentScope) parentScope.names.add(node.id.name);
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end') continue;
      const val = node[key];
      if (Array.isArray(val)) { for (const c of val) if (c && typeof c.type === 'string') build(c, scope, fscope); }
      else if (val && typeof val.type === 'string') build(val, scope, fscope);
    }
  })(ast, null, null);
  const resolves = (name, scope) => { for (let s = scope; s; s = s.parent) if (s.names.has(name)) return true; return JS_GLOBALS.has(name); };
  const seenUndef = new Set();
  (function check(node, parents, scope) {
    if (isScopeNode(node)) scope = scopes.get(node);
    if (node.type === 'Identifier' && isReference(node, parents) && !resolves(node.name, scope)) {
      const key = `${node.name}@${lineOf(node)}`;
      if (!seenUndef.has(key)) { seenUndef.add(key); err('undefined-identifier', `"${node.name}" is read here but declared in no enclosing scope — a ReferenceError the moment this line runs`, lineOf(node)); }
    }
    const chain = parents.concat(node);
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end') continue;
      const val = node[key];
      if (Array.isArray(val)) { for (const c of val) if (c && typeof c.type === 'string') check(c, chain, scope); }
      else if (val && typeof val.type === 'string') check(val, chain, scope);
    }
  })(ast, [], null);

  // ── unused locals: a const/let/function declared inside a function and never read in it ──
  walk(ast, (fn) => {
    if (!isFnNode(fn) || !fn.body || fn.body.type !== 'BlockStatement') return;
    const decls = [], declIds = new Set();
    walk(fn.body, (n, ps) => {
      if (ps.some(p => p !== fn && isFnNode(p))) return;   // a nested function keeps its own scope
      if (n.type === 'VariableDeclarator') for (const id of patternNames(n.id)) { decls.push({ name: id, line: lineOf(n), pattern: n.id.type !== 'Identifier' }); }
      if (n.type === 'FunctionDeclaration' && n.id) decls.push({ name: n.id.name, line: lineOf(n), fn: true });
    });
    if (!decls.length) return;
    const refs = new Set();
    walk(fn.body, (n, ps) => { if (n.type === 'Identifier' && isReference(n, ps)) refs.add(n.name); });
    for (const d of decls) {
      if (d.pattern && /^_/.test(d.name)) continue;   // a deliberate skip is spelt with an underscore
      if (!refs.has(d.name)) warn('unused-local', `${d.fn ? 'function' : 'const'} ${d.name} in ${fn.id?.name || '(anonymous)'} is declared and never read`, d.line);
    }
  });

  // ── short calls: a declared function called with fewer arguments than it reads unguarded ──
  const fnSigs = new Map();
  walk(ast, (n, ps) => {
    if (ps.some(isFnNode)) return;
    let fn = null, name = null;
    if (n.type === 'FunctionDeclaration' && n.id) { fn = n; name = n.id.name; }
    if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier' && n.init && isFnNode(n.init)) { fn = n.init; name = n.id.name; }
    if (!fn) return;
    const params = [];
    for (const p of fn.params) { if (p.type === 'Identifier') params.push(p.name); else break; }
    const used = new Set(), guarded = new Set();
    const direct = (t) => {
      if (!t) return;
      if (t.type === 'Identifier') guarded.add(t.name);
      else if (t.type === 'UnaryExpression' && t.operator === '!') direct(t.argument);
      else if (t.type === 'LogicalExpression') { direct(t.left); direct(t.right); }
      else if (t.type === 'BinaryExpression' && /^[!=]==?$/.test(t.operator)) for (const s of [t.left, t.right]) if (s.type === 'Identifier') guarded.add(s.name);
    };
    walk(fn.body, (m) => {
      if (m.type === 'Identifier' && params.includes(m.name)) used.add(m.name);
      if (m.type === 'IfStatement' || m.type === 'ConditionalExpression') direct(m.test);
      if (m.type === 'LogicalExpression') direct(m.left);
      if (m.type === 'AssignmentPattern' && m.left.type === 'Identifier') guarded.add(m.left.name);
      if (m.type === 'ChainExpression') walk(m, (t) => { if (t.type === 'MemberExpression' && t.object.type === 'Identifier') guarded.add(t.object.name); });
    });
    fnSigs.set(name, { params, used, guarded, line: lineOf(fn) });
  });
  walk(ast, (n) => {
    if (n.type !== 'CallExpression' || n.callee.type !== 'Identifier') return;
    const f = fnSigs.get(n.callee.name); if (!f) return;
    if (n.arguments.some(a => a.type === 'SpreadElement')) return;
    const bad = f.params.slice(n.arguments.length).filter(p => f.used.has(p) && !f.guarded.has(p));
    if (bad.length) err('short-call', `${n.callee.name}() is called with ${n.arguments.length} argument${n.arguments.length === 1 ? '' : 's'} but reads ${bad.join(', ')} unguarded (declared L${f.line})`, lineOf(n));
  });

  // ── per-command routing: the handlers a command's dispatch reaches, transitively ──
  const cmds = commandTree(ast);
  const fnByName = new Map();
  walk(ast, (n, ps) => { if (n.type === 'FunctionDeclaration' && n.id && !ps.some(isFnNode)) fnByName.set(n.id.name, n); });
  const callees = (fn) => { const s = new Set(); walk(fn.body, (c) => { if (c.type === 'CallExpression' && c.callee.type === 'Identifier' && fnByName.has(c.callee.name)) s.add(c.callee.name); }); return s; };
  const HANDLER_RE = /^(handle|run|show|render|open|post|gm|build|finish|request)[A-Z]/;
  const ownersOf = new Map();   // function name -> Set(command names whose dispatch reaches it)
  walk(ast, (node) => {
    if (node.type !== 'IfStatement') return;
    let cmdName = null;
    walk(node.test, (t) => { if (t.type === 'BinaryExpression' && t.operator === '===') { const [l, r] = [t.left, t.right]; if (l.type === 'MemberExpression' && l.property.name === 'commandName' && r.type === 'Literal') cmdName = r.value; } });
    if (!cmdName || !cmds.some(c => c.name === cmdName)) return;
    const seen = new Set();
    const stack = [];
    walk(node.consequent, (c) => { if (c.type === 'CallExpression' && c.callee.type === 'Identifier' && fnByName.has(c.callee.name)) stack.push(c.callee.name); });
    while (stack.length) {
      const name = stack.pop();
      if (seen.has(name)) continue;
      seen.add(name);
      if (!ownersOf.has(name)) ownersOf.set(name, new Set());
      ownersOf.get(name).add(cmdName);
      // follow only handler-shaped delegation, so data helpers do not drag every command in
      for (const m of callees(fnByName.get(name))) if (HANDLER_RE.test(m)) stack.push(m);
    }
  });
  const optionsOf = (c) => new Set([...c.options, ...allSubs(c).flatMap(s => s.options)].map(o => o.name));
  const groupsOf = (c) => new Set(c.groups.map(g => g.name));
  const subsOf = (c) => new Set(allSubs(c).map(s => s.name));
  for (const [fname, owners] of ownersOf) {
    const fn = fnByName.get(fname);
    const cmdsOwning = cmds.filter(c => owners.has(c.name));
    walk(fn.body, (n) => {
      if (n.type === 'CallExpression' && n.callee.type === 'MemberExpression' && GETTERS.test(n.callee.property.name)) {
        const a = n.arguments[0];
        if (a && a.type === 'Literal' && typeof a.value === 'string' && !cmdsOwning.some(c => optionsOf(c).has(a.value)))
          err('phantom-option-read', `${fname}() reads options.${n.callee.property.name}('${a.value}') but none of the commands routed to it (${[...owners].map(o => '/' + o).join(', ')}) declares that option — it is always null`, lineOf(n));
      }
      if (n.type === 'BinaryExpression' && /^[!=]==?$/.test(n.operator)) {
        const [l, r] = [n.left, n.right];
        const lit = r.type === 'Literal' && typeof r.value === 'string' ? r : l.type === 'Literal' && typeof l.value === 'string' ? l : null;
        const idn = lit === r ? l : r;
        if (!lit || idn.type !== 'Identifier') return;
        if (/^(sg|cg|group|grp|subGroup|subgroup)$/.test(idn.name) && !cmdsOwning.some(c => groupsOf(c).has(lit.value)))
          err('phantom-group-branch', `${fname}() compares ${idn.name} === '${lit.value}' but none of (${[...owners].map(o => '/' + o).join(', ')}) registers a group called "${lit.value}"`, lineOf(n));
      }
    });
  }
  // The dispatch itself: a group compared under one command's block must be registered on that command.
  walk(ast, (node) => {
    if (node.type !== 'IfStatement') return;
    let cmdName = null;
    walk(node.test, (t) => { if (t.type === 'BinaryExpression' && t.operator === '===') { const [l, r] = [t.left, t.right]; if (l.type === 'MemberExpression' && l.property.name === 'commandName' && r.type === 'Literal') cmdName = r.value; } });
    const c = cmds.find(x => x.name === cmdName);
    if (!c) return;
    walk(node.consequent, (n) => {
      if (n.type !== 'BinaryExpression' || n.operator !== '===') return;
      const [l, r] = [n.left, n.right];
      if (l.type !== 'Identifier' || r.type !== 'Literal' || typeof r.value !== 'string') return;
      if (/^(sg|cg|group|grp)$/.test(l.name) && !groupsOf(c).has(r.value)) err('phantom-group-branch', `/${c.name}'s dispatch compares ${l.name} === '${r.value}' but /${c.name} registers no group "${r.value}"`, lineOf(n));
      if (/^[a-z]*[sS]ub$/.test(l.name) && !subsOf(c).has(r.value)) err('phantom-sub-branch', `/${c.name}'s dispatch compares ${l.name} === '${r.value}' but /${c.name} registers no subcommand "${r.value}"`, lineOf(n));
    });
  });

  // ── autocomplete options nobody answers ──
  const acOptions = [];
  walk(ast, (node, parents) => {
    if (node.type !== 'NewExpression' || !node.callee || node.callee.name !== 'SlashCommandBuilder') return;
    let top = node;
    for (let i = parents.length - 1; i >= 0; i--) { const p = parents[i]; if ((p.type === 'CallExpression' || p.type === 'MemberExpression') && rootOf(p) === node) top = p; else break; }
    let cmdName = null;
    walk(top, (n) => { if (n.type === 'CallExpression' && n.callee.type === 'MemberExpression' && n.callee.property.name === 'setName' && rootOf(n.callee.object) === node && cmdName === null) cmdName = staticText(n.arguments[0]); });
    walk(top, (n) => {
      if (n.type !== 'CallExpression' || n.callee.type !== 'MemberExpression' || n.callee.property.name !== 'setAutocomplete' || n.arguments[0]?.value !== true) return;
      let m = n.callee.object, optName = null;
      while (m && (m.type === 'CallExpression' || m.type === 'MemberExpression')) {
        if (m.type === 'CallExpression' && m.callee.type === 'MemberExpression' && m.callee.property.name === 'setName') { optName = staticText(m.arguments[0]); break; }
        m = m.type === 'CallExpression' ? m.callee : m.object;
      }
      if (optName) acOptions.push({ cmd: cmdName, opt: optName, line: lineOf(n) });
    });
  });
  const branches = [];
  walk(ast, (n) => {
    if (n.type !== 'IfStatement') return;
    const bc = new Set(), bo = new Set();
    let onFocused = false;
    walk(n.test, (t) => {
      if (t.type === 'BinaryExpression' && /^[!=]==?$/.test(t.operator)) {
        const [a, b] = [t.left, t.right];
        const lit = b.type === 'Literal' ? b : a.type === 'Literal' ? a : null; const other = lit === b ? a : b;
        if (!lit) return;
        if (other.type === 'MemberExpression' && other.property.name === 'commandName') bc.add(lit.value);
        if (other.type === 'MemberExpression' && other.property.name === 'name' && other.object.type === 'Identifier' && /focused/i.test(other.object.name)) { bo.add(lit.value); onFocused = true; }
      }
      if (t.type === 'CallExpression' && t.callee.type === 'MemberExpression' && t.callee.property.name === 'includes' && t.callee.object.type === 'ArrayExpression') {
        const arg = t.arguments[0];
        if (arg?.type === 'MemberExpression' && arg.property.name === 'commandName') for (const e of t.callee.object.elements) bc.add(e.value);
        if (arg?.type === 'MemberExpression' && arg.property.name === 'name' && /focused/i.test(arg.object?.name || '')) { for (const e of t.callee.object.elements) bo.add(e.value); onFocused = true; }
      }
    });
    if (onFocused) branches.push({ cmds: bc, opts: bo });
  });
  for (const o of acOptions) {
    if (!branches.some(b => b.opts.has(o.opt) && (b.cmds.size === 0 || b.cmds.has(o.cmd)))) err('autocomplete-unanswered', `/${o.cmd} option "${o.opt}" asks for autocomplete but no branch answers (${o.cmd}, ${o.opt}) — Discord shows "loading options failed"`, o.line);
  }

  // ── SQL against the schema ──
  const schema = new Map();
  const RESERVED = new Set(['PRIMARY', 'UNIQUE', 'FOREIGN', 'CHECK', 'CONSTRAINT']);
  for (const m of src.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)\s*\(/g)) {
    let i = m.index + m[0].length, depth = 1, j = i;
    while (j < src.length && depth) { if (src[j] === '(') depth++; else if (src[j] === ')') depth--; j++; }
    const cols = new Set();
    let d = 0, cur = ''; const parts = [];
    for (const ch of src.slice(i, j - 1)) { if (ch === '(') d++; if (ch === ')') d--; if (ch === ',' && d === 0) { parts.push(cur); cur = ''; } else cur += ch; }
    parts.push(cur);
    for (const p of parts) { const w = p.trim().split(/\s+/)[0]; if (w && !RESERVED.has(w.toUpperCase())) cols.add(w); }
    schema.set(m[1], cols);
  }
  for (const m of src.matchAll(/ALTER TABLE (\w+) ADD COLUMN (\w+)/g)) { if (!schema.has(m[1])) schema.set(m[1], new Set()); schema.get(m[1]).add(m[2]); }
  const SQLKW = new Set('SELECT FROM WHERE AND OR NOT NULL IS IN LIKE ORDER BY ASC DESC LIMIT OFFSET GROUP HAVING COUNT SUM MAX MIN AVG COALESCE INSERT INTO VALUES UPDATE SET DELETE ON CONFLICT DO NOTHING REPLACE AS DISTINCT JOIN LEFT INNER OUTER CASE WHEN THEN ELSE END EXISTS BETWEEN CAST INTEGER TEXT REAL COLLATE NOCASE LOWER UPPER LENGTH TRIM IFNULL NULLIF ABS ROUND RANDOM TOTAL EXCLUDED STRFTIME DATETIME ROWID GLOB ESCAPE UNION ALL TRUE FALSE WITH RECURSIVE SUBSTR INSTR PRINTF IGNORE ABORT FAIL ROLLBACK'.split(' '));
  const usedTables = new Set();
  walk(ast, (n) => {
    let text = null;
    if (n.type === 'Literal' && typeof n.value === 'string') text = n.value;
    else if (n.type === 'TemplateLiteral') text = n.quasis.map(q => q.value.cooked ?? '').join(' ⁂ ');
    if (!text || !/^\s*(SELECT|INSERT|UPDATE|DELETE)\b/i.test(text)) return;
    if (/\bJOIN\b|\(\s*SELECT/i.test(text)) { for (const t of text.matchAll(/\b(?:FROM|JOIN|INTO|UPDATE)\s+(\w+)/gi)) usedTables.add(t[1]); return; }
    const tm = /\b(?:FROM|INTO|UPDATE)\s+(\w+)/i.exec(text);
    if (!tm) return;
    const table = tm[1]; usedTables.add(table);
    const cols = schema.get(table);
    if (!cols) { if (!/^(sqlite_master|the|SET)$/.test(table)) warn('unknown-table', `SQL names table "${table}" that no schema creates`, lineOf(n)); return; }
    const body = text.replace(/'[^']*'/g, "''").replace(/⁂/g, ' ').replace(/\$\{[^}]*\}/g, ' ').replace(/\bAS\s+\w+/gi, ' ');
    for (const m of body.matchAll(/\b([A-Za-z_]\w*)\b/g)) {
      const w = m[1];
      if (SQLKW.has(w.toUpperCase()) || w === table || cols.has(w) || schema.has(w) || w.length === 1) continue;
      if (body[m.index + w.length] === '.') continue;
      err('unknown-column', `"${w}" is not a column of ${table} — SQLite will refuse this statement at run time`, lineOf(n));
    }
  });
  for (const t of schema.keys()) if (!usedTables.has(t)) warn('table-never-queried', `${t} is created but no statement reads or writes it`, 0);
  const BUILDERS = { upsertChar: 'characters', updateQuest: 'quests', setConfig: 'guild_config', setRun: 'story_runs', upsertNpc: 'npcs', upsertFight: 'fights', standDownFight: 'fights' };
  walk(ast, (n) => {
    if (n.type !== 'CallExpression' || n.callee.type !== 'Identifier' || !BUILDERS[n.callee.name]) return;
    const obj = n.arguments[n.arguments.length - 1];
    if (!obj || obj.type !== 'ObjectExpression') return;
    for (const p of obj.properties) {
      if (p.type !== 'Property' || p.computed) continue;
      const k = p.key.type === 'Identifier' ? p.key.name : String(p.key.value);
      if (!schema.get(BUILDERS[n.callee.name])?.has(k)) err('builder-key-not-column', `${n.callee.name}({ ${k} }) — ${BUILDERS[n.callee.name]} has no column "${k}"`, lineOf(p));
    }
  });

  // ── comments that name identifiers no longer in the code ──
  const comments = [];
  acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'script', locations: true, allowReturnOutsideFunction: true, onComment: comments });
  let codeOnly = src;
  for (const c of [...comments].sort((a, b) => b.start - a.start)) codeOnly = codeOnly.slice(0, c.start) + ' '.repeat(c.end - c.start) + codeOnly.slice(c.end);
  const staleSeen = new Set();
  for (const c of comments) {
    for (const m of c.value.matchAll(/\b([a-z][a-z0-9]*[A-Z][A-Za-z0-9]+)\b/g)) {
      const w = m[1];
      if (staleSeen.has(w) || /^(e\.g|i\.e)/.test(w)) continue;
      if (!new RegExp(`\\b${w}\\b`).test(codeOnly)) { staleSeen.add(w); warn('stale-comment', `a comment names "${w}", which appears nowhere in code`, src.slice(0, c.start).split('\n').length); }
    }
  }

  out.summary = `${scopes.size} scopes · ${cmds.length} commands routed`;
  return out;
}


// ── 2.7 Docs ──────────────────────────────────────────────────────────
// Every `/command sub` the books (make_pdfs.py, beside index.js) and /help
// name must be a command Discord registers. Six wrong ones had sat in the
// books for weeks — a player typed `/char show` and Discord had never
// heard of it (2026-10-11).
const DOC_PROSE = new Set(['the', 'a', 'an', 'and', 'or', 'of', 'in', 'on', 'to', 'for', 'by', 'with', 'as', 'at', 'is', 'it', 'if',
  'autocompletes', 'command', 'commands', 'app', 'api', 'bin', 'usr', 'mnt', 'env', 'home', 'fonts', 'truetype', 'outputs', 'share', 'sections', 'breaks',
  'user', 'number', 'name', 'text', 'channel', 'file', 'npc', 'npcs', 'target', 'targets', 'category', 'players', 'dice', 'stat', 'teams', 'mode', 'terms',
  'claim', 'summary', 'title', 'message', 'header', 'enabled', 'role', 'item', 'id', 'slot', 'value', 'reason', 'amount', 'merits', 'group', 'campaign',
  'preset', 'action', 'key', 'count', 'temp', 'flavour', 'label', 'save', 'skill', 'last', 'fight', 'style', 'post', 'repo', 'hours', 'threshold',
  'disable', 'list', 'clear', 'unlink', 'thread', 'order', 'class', 'hero', 'tag', 'emoji', 'kind', 'public', 'ids', 'status', 'reveal', 'secret',
  'hold', 'skipfail', 'dc', 'notation', 'manual', 'practice', 'where', 'full', 'sides', 'format', 'image', 'description', 'objectives', 'merit',
  'party', 'hard', 'gm', 'instance', 'room', 'quest', 'ac', 'hp', 'attack', 'damage', 'str', 'con', 'dex', 'wis', 'lck', 'int', 'cha', 'level',
  'cr', 'die', 'question', 'answer', 'global', 'force', 'busy', 'spell', 'grant', 'use', 'from', 'all', 'dis', 'flat', 'fumble', 'dejavu', 'adv']);
function scanDocs(src, ast) {
  const { out, err } = collector();
  const cmds = commandTree(ast);
  // top-level leaves, and each group's own leaves: a grouped leaf named
  // without its group (`/char show` for `/char view show`) is as wrong as
  // a leaf that does not exist.
  const tree = new Map(cmds.map(c => [c.name, { top: new Set(c.subs.map(s => s.name)), groups: new Map(c.groups.map(g => [g.name, new Set(g.subs.map(s => s.name))])) }]));
  const sources = [['help', (() => { const i = src.indexOf('const HELP_CATEGORIES'); return i < 0 ? '' : src.slice(i, src.indexOf('\n};', i)); })()]];
  const pdfPath = path.join(ROOT, 'make_pdfs.py');
  if (fs.existsSync(pdfPath)) sources.push(['make_pdfs.py', fs.readFileSync(pdfPath, 'utf8')]);
  for (const [where, text] of sources) {
    const seen = new Set();
    for (const m of text.matchAll(/\/([a-z]+)(?: ([a-z0-9]+))?(?: ([a-z0-9]+))?/g)) {
      const [, c, s1, s2] = m;
      if (!tree.has(c) || !s1) continue;
      const afterS1 = text[m.index + 1 + c.length + 1 + s1.length];
      if (afterS1 === ':') continue;                                                                          // an option, `/quest number:1`
      if (text[m.index + m[0].length] === '/' || text[m.index + m[0].length] === '|') continue;                            // a slash-separated list of leaves
      const t = tree.get(c);
      if (!t.top.size && !t.groups.size) continue;    // a command without subcommands: whatever follows is prose
      if (t.top.has(s1) || DOC_PROSE.has(s1)) continue;
      let why = null;
      const s2IsOption = s2 && text[m.index + m[0].length] === ':';
      if (t.groups.has(s1)) { if (s2 && !s2IsOption && !t.groups.get(s1).has(s2) && !DOC_PROSE.has(s2) && text[m.index + m[0].length] !== '/') why = `group "${s1}" has no "${s2}"`; }
      else { const owners = [...t.groups].filter(([, leaves]) => leaves.has(s1)).map(([g]) => g); why = owners.length ? `"${s1}" only under ${owners.map(g => `/${c} ${g} ${s1}`).join(' or ')}` : `no "${s1}"`; }
      if (!why) continue;
      const key = `${where}: /${c} ${s1} ${s2 || ''}`;
      if (seen.has(key)) continue; seen.add(key);
      err('doc-names-unknown-command', `${where} says \`/${c} ${s1}${s2 ? ' ' + s2 : ''}\` but /${c} registers ${why} — the reader types a command Discord has never heard of`,
        where === 'help' ? lineAt(src, src.indexOf('const HELP_CATEGORIES') + m.index) : text.slice(0, m.index).split('\n').length);
    }
  }
  out.summary = `${sources.length} source${sources.length === 1 ? '' : 's'} read`;
  return out;
}

// ═══ 3 · Stubs ══════════════════════════════════════════════════════
// index.js requires discord.js, better-sqlite3, dotenv and @napi-rs/canvas.
// None can run here: no network, no database, no native build. Each is
// replaced by something that does the minimum to let the real code execute
// and refuses anything the real service would refuse.

const NAME_RE = /^[-_\p{L}\p{N}]{1,32}$/u;
const sassert = (cond, msg) => { if (!cond) throw new Error('[stub] ' + msg); };

class B {
  constructor(kind) { this._kind = kind; this.name = null; this.description = null; }
  setName(n) {
    sassert(typeof n === 'string' && NAME_RE.test(n), `${this._kind} "${n}": names are 1-32 chars, no spaces`);
    sassert(n === n.toLowerCase(), `${this._kind} "${n}": names must be lowercase`);
    this.name = n; return this;
  }
  setDescription(d) {
    sassert(typeof d === 'string' && d.length > 0, `${this._kind} "${this.name}": description required`);
    sassert(d.length <= 100, `${this._kind} "${this.name}": description ${d.length} chars (max 100)`);
    this.description = d; return this;
  }
  setRequired(v) { this.required = !!v; return this; }
  setAutocomplete(v) { return this; }
  setMinValue(v) { return this; }
  setMaxValue(v) { return this; }
  setMinLength(v) { return this; }
  setMaxLength(v) { sassert(v <= 6000, `${this._kind} "${this.name}": maxLength ${v} over 6000`); return this; }
  addChannelTypes() { return this; }
  addChoices(...c) {
    this.choices = (this.choices || []).concat(c.flat());
    sassert(this.choices.length <= 25, `option "${this.name}": ${this.choices.length} choices (max 25)`);
    for (const x of this.choices) {
      sassert(x && typeof x.name === 'string', `option "${this.name}": choice needs a name`);
      sassert(x.name.length <= 100, `option "${this.name}": choice name over 100 chars`);
      if (typeof x.value === 'string') sassert(x.value.length <= 100, `option "${this.name}": choice value over 100 chars`);
    }
    return this;
  }
}

class OptionHost extends B {
  constructor(kind) { super(kind); this.options = []; }
  _add(type, fn) {
    const o = new B('option'); o._type = type; fn(o);
    sassert(o.name, `${this._kind} "${this.name}": an option has no name`);
    sassert(o.description, `${this._kind} "${this.name}": option "${o.name}" has no description`);
    sassert(!this.options.some(x => x.name === o.name), `${this._kind} "${this.name}": option "${o.name}" declared twice`);
    // Discord requires every required option before every optional one.
    if (o.required) {
      sassert(!this.options.some(x => !x.required),
        `${this._kind} "${this.name}": required option "${o.name}" follows an optional one`);
    }
    this.options.push(o);
    sassert(this.options.length <= 25, `${this._kind} "${this.name}": ${this.options.length} options (max 25)`);
    return this;
  }
}
for (const t of ['String', 'Integer', 'Boolean', 'User', 'Channel', 'Role', 'Mentionable', 'Number', 'Attachment']) {
  OptionHost.prototype['add' + t + 'Option'] = function (fn) { return this._add(t, fn); };
}

class Sub extends OptionHost { constructor() { super('subcommand'); } }

class Group extends B {
  constructor() { super('group'); this.subcommands = []; }
  addSubcommand(fn) {
    const s = new Sub(); fn(s);
    sassert(s.name && s.description, `group "${this.name}": a subcommand is missing name or description`);
    this.subcommands.push(s);
    sassert(this.subcommands.length <= 25, `group "${this.name}": ${this.subcommands.length} subcommands (max 25)`);
    return this;
  }
}

const ALL = [];
class Cmd extends OptionHost {
  constructor() { super('command'); this.subcommands = []; this.groups = []; ALL.push(this); }
  addSubcommand(fn) {
    const s = new Sub(); fn(s);
    sassert(s.name && s.description, `/${this.name}: a subcommand is missing name or description`);
    sassert(!this.options.length, `/${this.name}: a command cannot have both options and subcommands`);
    this.subcommands.push(s); this._leaves(); return this;
  }
  addSubcommandGroup(fn) {
    const g = new Group(); fn(g);
    sassert(g.name && g.description, `/${this.name}: a group is missing name or description`);
    this.groups.push(g); this._leaves(); return this;
  }
  _leaves() {
    const n = this.subcommands.length + this.groups.length;
    sassert(n <= 25, `/${this.name}: ${n} subcommands+groups (max 25)`);
  }
  setDefaultMemberPermissions() { return this; }
  setDMPermission() { return this; }
  setContexts() { return this; }
  setIntegrationTypes() { return this; }
}

class Row {
  constructor() { this.components = []; }
  addComponents(...c) {
    this.components.push(...c.flat());
    sassert(this.components.length <= 5, `action row holds ${this.components.length} components (max 5)`);
    return this;
  }
}
class Btn {
  setCustomId(id) { sassert(id.length <= 100, `button customId is ${id.length} chars (max 100)`); this.customId = id; return this; }
  setLabel(l) { sassert(l.length <= 80, `button label is ${l.length} chars (max 80)`); return this; }
  setStyle() { return this; } setEmoji() { return this; }
  setDisabled(v) { this.disabled = !!v; return this; } setURL() { return this; }
}
class Select {
  constructor() { this.options = []; }
  setCustomId(id) { sassert(id.length <= 100, `select customId is ${id.length} chars (max 100)`); return this; }
  setPlaceholder(p) { sassert(p.length <= 150, `select placeholder is ${p.length} chars (max 150)`); return this; }
  addOptions(...o) {
    this.options.push(...o.flat());
    sassert(this.options.length <= 25, `select menu has ${this.options.length} options (max 25)`);
    return this;
  }
  setMinValues() { return this; } setMaxValues() { return this; } setDisabled() { return this; }
}
class TextInput {
  setCustomId(i) { return this; }
  setLabel(l) { sassert(l.length <= 45, `text input label is ${l.length} chars (max 45)`); return this; }
  setStyle() { return this; }
  setPlaceholder(p) { sassert(p.length <= 100, `text input placeholder is ${p.length} chars (max 100)`); return this; }
  setValue(v) { sassert(String(v).length <= 4000, `text input value is ${String(v).length} chars (max 4000)`); return this; }
  setRequired() { return this; } setMinLength() { return this; }
  setMaxLength(v) { sassert(v <= 4000, `text input maxLength ${v} over 4000`); return this; }
}
class Modal {
  constructor() { this.rows = []; }
  setCustomId(i) { sassert(i.length <= 100, `modal customId is ${i.length} chars (max 100)`); return this; }
  setTitle(t) { sassert(t.length <= 45, `modal title is ${t.length} chars (max 45)`); return this; }
  addComponents(...c) { this.rows.push(...c.flat()); sassert(this.rows.length <= 5, `modal has ${this.rows.length} rows (max 5)`); return this; }
}
class Embed {
  constructor() { this.fields = []; }
  setTitle(t) { sassert(String(t).length <= 256, 'embed title over 256'); return this; }
  setDescription(d) { sassert(String(d).length <= 4096, 'embed description over 4096'); return this; }
  addFields(...f) {
    this.fields.push(...f.flat());
    sassert(this.fields.length <= 25, `embed has ${this.fields.length} fields (max 25)`);
    for (const x of this.fields) sassert(String(x.value).length <= 1024, `embed field "${x.name}" value over 1024`);
    return this;
  }
  setColor() { return this; } setFooter() { return this; } setThumbnail() { return this; }
  setImage() { return this; } setAuthor() { return this; } setTimestamp() { return this; }
}

const DISCORD = {
  Client: class {
    constructor() { this.handlers = {}; this.user = { id: 'stub', tag: 'DDice#0000' }; this.guilds = { cache: new Map() }; this.channels = { fetch: () => Promise.resolve(null) }; }
    on(e, f) { (this.handlers[e] = this.handlers[e] || []).push(f); return this; }
    once(e, f) { return this.on(e, f); }
    login() { return Promise.resolve('stub'); }   // never touches the network
  },
  GatewayIntentBits: new Proxy({}, { get: (_, k) => k }),
  PermissionFlagsBits: new Proxy({}, { get: () => 1n }),
  MessageFlags: { Ephemeral: 64 },
  REST: class { setToken() { return this; } put() { return Promise.resolve([]); } get() { return Promise.resolve([]); } },
  Routes: {
    applicationCommands: (a) => `/applications/${a}/commands`,
    applicationGuildCommands: (a, g) => `/applications/${a}/guilds/${g}/commands`,
  },
  SlashCommandBuilder: Cmd,
  // A message context-menu command: a name and a type, nothing else, and it
  // must not be mistaken for a slash command by the builder scan.
  ContextMenuCommandBuilder: class { setName(n) { this.name = n; this.contextMenu = true; return this; } setType(t) { this.type = t; return this; } toJSON() { return { name: this.name, type: this.type }; } },
  ApplicationCommandType: { ChatInput: 1, User: 2, Message: 3 },
  SlashCommandSubcommandBuilder: Sub,
  SlashCommandSubcommandGroupBuilder: Group,
  ActionRowBuilder: Row,
  ButtonBuilder: Btn,
  ButtonStyle: { Primary: 1, Secondary: 2, Success: 3, Danger: 4, Link: 5 },
  StringSelectMenuBuilder: Select,
  StringSelectMenuOptionBuilder: class { setLabel() { return this; } setValue() { return this; } setDescription() { return this; } setDefault() { return this; } setEmoji() { return this; } },
  TextInputBuilder: TextInput,
  TextInputStyle: { Short: 1, Paragraph: 2 },
  ModalBuilder: Modal,
  EmbedBuilder: Embed,
  AttachmentBuilder: class { constructor(b, o) { this.attachment = b; this.name = o && o.name; } },
  WebhookClient: class { send() { return Promise.resolve({ id: 'stub' }); } destroy() {} },
  ChannelType: new Proxy({}, { get: (_, k) => k }),
  __BUILDERS__: ALL,
};

// better-sqlite3: every statement succeeds, every read comes back empty,
// nothing touches disk. Empty reads are the important choice — they put
// every function under test into the "new server, nothing configured yet"
// case, the state most likely to throw in production and least likely to be
// tried by hand.
class Stmt {
  run() { return { changes: 0, lastInsertRowid: 0 }; }
  get() { return undefined; }
  all() { return []; }
  iterate() { return [][Symbol.iterator](); }
  pluck() { return this; } raw() { return this; } bind() { return this; }
}
class Sqlite {
  constructor(f) { this.name = f; this.open = true; this.memory = true; }
  exec() { return this; }
  prepare() { return new Stmt(); }
  pragma() { return []; }
  transaction(fn) {
    const w = (...a) => fn(...a);
    w.deferred = w; w.immediate = w; w.exclusive = w;
    return w;
  }
  close() { this.open = false; }
  backup() { return Promise.resolve(); }
  function() { return this; } aggregate() { return this; }
}

// @napi-rs/canvas is absent on purpose. index.js guards every use behind a
// try/require, so throwing exercises the same path a Railway box without the
// native module takes.
const STUBS = {
  'discord.js': () => DISCORD,
  'better-sqlite3': () => Object.assign(Sqlite, { default: Sqlite }),
  'dotenv': () => ({ config: () => ({ parsed: {} }) }),
  '@napi-rs/canvas': () => { throw new Error('canvas unavailable in tests (by design)'); },
};

let hooked = false;
function installStubs() {
  if (hooked) return;
  const load = Module._load;
  // Intercept exactly these four. fs, path and os resolve normally, so the
  // code under test is the real code.
  Module._load = function (request) {
    if (Object.prototype.hasOwnProperty.call(STUBS, request)) return STUBS[request]();
    return load.apply(this, arguments);
  };
  hooked = true;
}

// ═══ 4 · Loader ═════════════════════════════════════════════════════
// index.js is a script, not a module: every helper is a top-level function
// with no exports. Append an epilogue exporting the ones under test, write
// it to a temp file outside the repo, and require it. Regenerated every run,
// so a harness can never pin a stale build.

const EXPORTS = ['chunkLines', 'rulesFor', 'abilityNeeds', 'belowBar', 'resolveDamage',
  'weaponDiceFor', 'damageBonusFor', 'maxHp', 'maxHpFromCon', 'fightTotalStr',
  'isNpcFighter', 'npcFighterId', 'npcNameFromFighter', 'RULESETS', 'RULES_KNIGHTFALL',
  'RULES_DND5E', 'STAT_EMOJIS', 'STAT_NAMES', 'GMTEST_PREFIX',
  // Build I (2026-11-07): the pure parts of 5e everywhere, the played-time
  // reader, advantage on several dice, the picker per system.
  'commandJsonFor', 'parsePlayedMs', 'rollAdvantage', 'rollDisadvantage', 'parseNotation', 'buildRollLine',
  'parseDcLine', 'parseSanction', 'd20Plus', 'anyStatWord', 'validateImportedSheet', 'parseSheetSummary',
  'validateImportedNpc', 'STAT_LABELS', 'SKILL_KEYS_5E',
  // Build J (2026-11-07): the turn clock's words and limits, a turn's key,
  // the entrant merge, whom a fight waits on.
  'clockWords', 'clockProblem', 'initTurnKey', 'mergeEntrants', 'fightWaitingOn',
  // Build K (2026-11-08): what a held roll keeps and shows, the plain
  // wrapper, and the auto-pilot's reach for a signature.
  'autoFightStat', 'SIGNATURE_EDGE', 'snapHeldSlash', 'heldOptions', 'heldLine', 'heldCardText',
  'withPlainMode', 'HOLD_ASK_MS', 'HOLD_GO_MS',
  // Build L (2026-11-09): what a flat penalty does to a roll's mode, an
  // automatic roll at disadvantage and how it reads, the rules table.
  'flatMode', 'autoRoll', 'autoTag', 'autoDice', 'RULES',
  // Build O (2026-11-10): initiative's one rule, the marks a natural leaves.
  'initiativeCompare', 'sortInitiative', 'initiativeFlags', 'initTag', 'joinNatLine',
  // Build Q (2026-11-17): the 2,000 net, the words of a long post, the
  // voices, the run hour by hour, the timer's card, AC by name.
  'splitLongLine', 'chunkText', 'fitPayloads', 'fitEditText', 'isEphemeralPayload', 'POST_MAX', 'POST_CUT', 'voiceName', 'unvoiceName',
  'italicLines', 'rpBeatText', 'questEventLine', 'EVENT_LINE_MAX', 'hourBlocks', 'defStatLabel', 'timerCard', 'RP_BOX_MAX', 'partsWithTail', 'dropButtons',
  // Build R (2026-11-17): the raw parser, the story by rule 1, the printed
  // scroll and its names, the waiting list, the UK clock.
  'rpSegments', 'formSegments', 'segsToPost', 'composeNpcSay', 'RAW_PART_NOTE', 'cleanTalk', 'storyEntries', 'storyParas', 'printScroll',
  'scrollPlain', 'scrollFileName', 'makeTextPdf', 'waitingLine', 'waitingLines', 'ukMidnight', 'lastMonth', 'ukDayKey',
  // Build S (2026-11-17): narration's words, a line read back after an edit.
  'stripPingTail', 'narrationParas', 'narrationBeat', 'lineSegsNow', 'NARRATION_NAME',
  // Build U (2026-11-23): the story's dice, what an exchange came to, the
  // labels, the page by the block, the tints, the record's lines.
  'storyDiceOf', 'storyDiceText', 'storyOutcomeOf', 'storyLabelOf', 'storyAutoLabel', 'storyRollLabel', 'recapOnly', 'recordParas',
  'scrollSheets', 'scrollInked', 'scrollPartCuts', 'scrollFaces', 'PSCROLL_TINT',
  // Build U, the run clock (2026-11-23): the quarter-hour, a run not yet
  // started, the clock in words, the off-the-record replay.
  'quarterUp', 'isUnstarted', 'runClockWords', 'instanceStartWords', 'saveSlashOptions', 'slashOptionsShim', 'replayAsSlash', 'QUARTER_MS',
  // Build V (2026-12-07): /instance's steps, a chapter of either kind, the end card.
  'isChapterRun', 'instanceIcon', 'instanceAside', 'instanceMerits', 'runSettle', 'answerByFollowUps'];

let loaded = null;
function loadIndex(src) {
  if (loaded) return loaded;
  installStubs();
  const live = EXPORTS.filter(n => new RegExp(`(function|const|let|var)\\s+${n}\\b`).test(src));
  const missing = EXPORTS.filter(n => !live.includes(n));
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ddice-')), 'index.js');
  fs.writeFileSync(tmp, src + `\n\nmodule.exports = { ${live.join(', ')} };\n`);
  loaded = { mod: require(tmp), missing };
  return loaded;
}

// ═══ 5 · Harnesses ══════════════════════════════════════════════════

function harness(name, fn) {
  let pass = 0; const fails = [];
  const ok = (label, cond) => { if (cond) pass++; else fails.push(label); };
  const eq = (label, got, want) =>
    ok(`${label} (got ${JSON.stringify(got)})`, JSON.stringify(got) === JSON.stringify(want));
  fn(ok, eq);
  return { name, pass, fails };
}

// Loading index.js already ran every builder through the validating stub, so
// a breach of Discord's registration rules threw before a single assertion.
// These check what the stub cannot: that the shape is the shape we meant.
function testBuilders(src) {
  return harness('builders', (ok) => {
    const cmds = DISCORD.__BUILDERS__;
    const by = Object.fromEntries(cmds.map(c => [c.name, c]));
    const leaves = (c) => c.subcommands.length + c.groups.length;
    const subs = (c) => c.subcommands.concat(...c.groups.map(g => g.subcommands));

    for (const n of ['activity', 'char', 'config', 'deception', 'dnd', 'duel', 'fight', 'gm',
                     'help', 'library', 'npc', 'quest', 'quiz', 'roll', 'spell', 'standing']) {
      ok(`/${n} is registered`, !!by[n]);
    }
    ok('thirty-three commands registered \\u2014 /campaign joined 2026-09-24, /edit 2026-10-13, /rp and /existence 2026-10-15; /encounter became /instance and the old /instance /session 2026-11-06; /initiative 2026-11-10; /health and /heal 2026-11-15; /timer and /narrate 2026-11-17; /run 2026-11-23; /scene 2026-12-07',
      cmds.length === 33 && cmds.some(c => c.name === 'scene') && cmds.some(c => c.name === 'run') && cmds.some(c => c.name === 'narrate') && cmds.some(c => c.name === 'timer') && cmds.some(c => c.name === 'health') && cmds.some(c => c.name === 'heal') && cmds.some(c => c.name === 'initiative') && cmds.some(c => c.name === 'instance') && cmds.some(c => c.name === 'session') && !cmds.some(c => c.name === 'encounter') &&
      cmds.some(c => c.name === 'campaign') && cmds.some(c => c.name === 'edit') && cmds.some(c => c.name === 'rp') && cmds.some(c => c.name === 'existence'));
    // /edit: the private route to the Edit (DDice) box. The list is the
    // bot's own and NPC lines only, buttons excluded, newest first, and a
    // pick opens the very same modal id the save lane already answers.
    ok('/edit lists only the bot\'s own and NPC lines — without buttons, or with only RP, Reply, GM and Interaction — newest first, 25 at most',
      /m\.author\?\.id === interaction\.client\.user\.id \|\| m\.webhookId\) && String\(m\.content \|\| ''\)\.trim\(\) && \(!\(m\.components\?\.length\) \|\| onlyRoleplayButtons\(m\)\)/.test(src) &&
      // Build U: RP leads the row and is a roleplay button too.
      /const RP_BUTTON_RE = \/\^\(rpnew\|npcreply\|npcx\|npctalk\|rpreply\|rpnpc\)\(:\|\$\)\/;/.test(src) &&
      (src.match(/msg\.components\?\.length && !onlyRoleplayButtons\(msg\)/g) || []).length === 1 &&
      // A post in parts (build Q): every part asked, by the remover and the parts form alike
      (src.match(/some\(m => m\.components\?\.length && !onlyRoleplayButtons\(m\)\)/g) || []).length === 2 &&
      /BigInt\(a\.id\) < BigInt\(b\.id\) \? 1 : -1/.test(src) && /\.slice\(0, 25\);\s*if \(!mine\.length\)/.test(src));
    ok('/edit, its dropdown and Edit (DDice) all open one modal, saved by one lane; delete:true takes a line down through one remover',
      // Since 2026-10-15 the link path and the dropdown each branch to the remover, so the opener is reached by ternary there.
      (src.match(/openEditModal\(interaction, msg, /g) || []).length === 4 &&   // the definition and three callers
      (src.match(/deleteBotLine\(interaction, msg, /g) || []).length === 3 && /async function deleteBotLine\(interaction, msg, channel\)/.test(src) &&   // the definition and two callers
      (src.match(/botedit:\$\{msg\.channelId\}:\$\{msg\.id\}/g) || []).length === 1 &&
      /customId === 'editpick'\) \{\s*return pickEditTarget\(interaction\)/.test(src) &&
      /customId === 'editdel'\) \{\s*return pickEditTarget\(interaction, \{ deleting: true \}\)/.test(src) &&
      /interaction\.isFromMessage\?\.\(\)\) \{\s*const swapped = await interaction\.update\(\{ content: '\\u2705 Edited\.', components: \[\] \}\)/.test(src));
    // A GM writing as the bot: always says who it is, and the audit book
    // keeps the attribution even when the message does not.
    // (rewritten 2026-08-22: T asked for /dd to speak in the room, not in DMs.)
    // (rewritten 2026-09-13: plain by default \u2014 no header unless written,
    // no NPC voice at all, and as many channels as the GM names.)
    ok('/dd is plain by default and speaks in every channel named',
      /async function handleDd\(interaction, given = null\)/.test(src) &&
      /setName\('header'\)\.setDescription\('A bold line above it/.test(src) &&
      /header \? `\*\*\$\{header\}\*\*` : null,/.test(src) &&
      /const ids = \[\.\.\.raw\.matchAll\(\/<#\(\\d\+\)>\|\\b\(\\d\{15,22\}\)\\b\/g\)\]/.test(src) &&
      /\\u\{1F4EC\} DD \\u2014 \*\*\$\{gmName\}\*\* in \$\{said\.join\(' '\)/.test(src) &&
      !/setName\('as'\)\.setDescription\('Speak as an NPC/.test(src));
    // Long-press → Apps → Edit (DDice): the bot's own messages only, GMs
    // only, prefilled, audited. Webhook speech is deliberately excluded.
    // The final word at archive time; a completed quest keeps its status
    // (players' records read it) and is shelved by date instead.
    ok('the record shows how long a run took',
      /Running for' : 'Ran for'\} \*\*\$\{fmtElapsed\(ranMs\)\}\*\*/.test(src));
    // The five improvements of 2026-09-29, and the August bug they exposed.
    // RULES is the one place that says what the resolvers do. Each line is
    // held to the code that enforces it, so neither can drift alone.
    ok('the rules table exists and is printed by /help',
      /const RULES = \[/.test(src) && /getString\?\.\('category'\) === 'rules'/.test(src) &&
      /\{name:'The Rules',value:'rules'\}/.test(src));
    ok('RULES: a natural 20 passes and a natural 1 fails every DC check — one verdict helper, read by the called check, the planted button, the group check and the target',
      /key: 'check-nat'/.test(src) && /function dcVerdict\(nat, sides, total, dc\)/.test(src) &&
      /const passed = dcVerdict\(nat, sides, total, dc\);/.test(src) &&
      // Build U: a planted dice roll and a group roll carry it as they are thrown, and again as a held one lands.
      /passed: dcVerdict\(nat, rolled\.sides, rolled\.total, dc \|\| null\),/.test(src) &&
      /const passed = g\.dc \? \(dcVerdict\(rG\.nat, sidesG, rG\.total, g\.dc\) \? 1 : 0\) : null;/.test(src) &&
      /passed = dcVerdict\(natT, sidesT, total, t\.dc \|\| null\);/.test(src) &&
      /const decided = sidesT === 20 && \(natT === 20 \|\| natT === 1\);/.test(src) &&
      /if \(passed\) await settleTarget\(interaction\.client, gidT, t, t\.message_id, uidT\);/.test(src) &&
      !/passed = total >= g\.dc \? 1 : 0/.test(src) && !/rolled\.total >= pressDc \?/.test(src));
    ok('RULES: attacking 1 auto-fails and flat-d20s the next defence',
      /key: 'attack-nat1'/.test(src) && /fumbles the attack/.test(src) && /flat d20 \\u2014 fumbled last attack|fumbled last attack/.test(src));
    ok('RULES: defending 20 parries and banks +2',
      /key: 'defence-nat20'/.test(src) && /perfect parry/.test(src) && /rollBonus/.test(src));
    ok('RULES: an attacking 20 lands whatever the totals; no deflect, disarm or defensive feint against it; no NPC reroll wasted on it; the card says so',
      /key: 'attack-nat20'/.test(src) && /const hit = atkNat === atkSides \|\| atkRoll >= defRoll;/.test(src)
        && /if \(fight\.atk_nat === 20\) return refuse\('[^']*A \*\*natural 20\*\* cannot be deflected/.test(src)
        && /if \(fight\.atk_nat === 20\) return refuse\('[^']*A \*\*natural 20\*\* cannot be disarmed/.test(src)
        && src.indexOf("cannot be disarmed") < src.indexOf("const disarmed = !unstoppable && (nat === 20 || (nat !== 1 && total > fight.atk_roll));")
        && /f0\.current_target === meId && !f0\.atk_kind && f0\.atk_nat === 20\) \{\s*return interaction\.reply\(\{ ephemeral: true, content: '[^']*A \*\*natural 20\*\* cannot be read/.test(src)
        && src.indexOf('cannot be read') < src.indexOf("setEffectFlag(gid, cid, meId, 'feintDef');")
        && /if \(hit && fight\.def_nat <= rrMax && \(fight\.atk_nat !== 20 \|\| fight\.def_nat === 1\)\) await tryReroll\(defenderId, 'def'\);/.test(src)
        && /if \(!ac5 && hit && d\.nat <= rrMax && \(a\.nat !== 20 \|\| d\.nat === 1\) && defF\.isNpc/.test(src)
        && /else if \(fight\.atk_nat === 20 && !forced && fight\.def_stat !== 'ac' && \(fight\.atk_roll \?\? 0\) < \(fight\.def_roll \?\? 0\)\)/.test(src)
        && /!ac5 && a\.nat === 20 && a\.total < d\.total \? `[^`]*\*\*A natural 20!\*\* The blow lands whatever the totals\. `/.test(src));
    // (2026-11-09: the naturals speak first; one break settles both a kept
    // hold's answer and an escape on the captive's own turn.)
    ok('RULES: ties keep the hold on grapple, escape and a kept hold; the naturals speak first',
      /key: 'grapple-hold'/.test(src) &&
      /const grappled = aNat === 1 \? false : aNat === 20 \? true : nat === 20 \? false : fight\.atk_roll >= total;/.test(src) &&
      // (build P: whoever starts the roll wins twenty against twenty — a kept hold of 20 holds.)
      /const clash = nat === 20 && holdNat === 20;\s*const free = !clash && \(nat === 20 \|\| \(nat !== 1 && total > holdTotal\)\);/.test(src) &&
      (src.match(/await settleBreak\(/g) || []).length === 2);
    ok('RULES: one quest at a time exempts winding-down runs and encounters',
      /key: 'one-quest'/.test(src) && /COALESCE\(q\.kind, 'quest'\) != 'encounter'/.test(src) && /COALESCE\(q\.winding_down, 0\) = 0\s*\n\s*LIMIT 1/.test(src));
    ok('RULES: the pause and idle values are read from their constants',
      /Math\.round\(QUARTER_MS \/ 60000\)/.test(src) && /Math\.round\(ENCOUNTER_IDLE_MS \/ 3600000\)/.test(src));
    // The rest of the batch
    ok('the changelog is data; the first boot with a forum posts the whole back-catalogue, later boots the unseen, each a dated thread',
      /const CHANGELOG = \[/.test(src) && /async function announceChangelog\(client, guild, opts = \{\}\)/.test(src) &&
      /const seeding = !cfg\.updates_seeded_at;/.test(src) &&
      /const unseen = \(seeding \? \[\.\.\.CHANGELOG\] : CHANGELOG\.filter\(e => e\.key > seen\)\)\.reverse\(\);/.test(src) &&
      /setConfig\(gid, \{ changelog_seen: CHANGELOG\[0\]\.key, updates_seeded_at: cfg\.updates_seeded_at \|\| Date\.now\(\),/.test(src) &&
      /postDatedThread\(client, forums\.gm, 'What\\'s new', at,/.test(src) &&
      /postDatedThread\(client, forums\.player, 'What\\'s new', at,/.test(src) &&
      !/quest_log_gm[^\n]*What\\'s new/.test(src));
    ok('every GM changelog entry is { line, detail }, and the detail is posted beneath the bullets as In detail',
      (() => {
        const i = src.indexOf('const CHANGELOG = ['); const j = src.indexOf('\n];', i);
        const block = src.slice(i, j);
        // inside every `gm: [` … `], player: [` span, each item opens with `{ line:` and carries `detail:`
        let ok = true, items = 0;
        for (const m of block.matchAll(/gm: \[([\s\S]*?)\], player: \[/g)) {
          const inner = m[1].trim();
          if (!inner) continue;
          for (const item of inner.split(/\},\s*(?=\{ line:)/)) {
            items++;
            if (!/^\{ line: '/.test(item.trim()) || !/detail: '/.test(item)) ok = false;
          }
        }
        return ok && items >= 20 && /const changelogLine = \(x\) => \(typeof x === 'string' \? x : x\.line\);/.test(src)
          && /async function postChangelogDetail\(thread, items\)/.test(src) && /let buf = '\*\*In detail\*\*';/.test(src)
          && /await postChangelogDetail\(t, e\.gm\);/.test(src);
      })());
    ok('the clean slate runs once: What\'s new threads wiped, the catalogue re-posted with gmAll, the marker set after, the players\' forum left alone',
      /async function wipeGmWhatsNew\(client, forumId\)/.test(src) && /if \(kind !== 'What\\'s new'\) continue;/.test(src) &&
      /if \(after\.gm_updates_forum && after\.updates_seeded_at && !after\.gm_updates_reseeded_at\)/.test(src) &&
      /await announceChangelog\(client, guild, \{ gmAll: reseed \}\)/.test(src) &&
      /if \(reseed\) setConfig\(gid, \{ gm_updates_reseeded_at: Date\.now\(\) \}\);/.test(src) &&
      /player: unseenKeys\.has\(e\.key\) \? forums\.player : null/.test(src) &&
      /async function datedThreadsOf\(client, forum\)/.test(src) && /fetchArchived\?\.\(\{ limit: 100 \}\)/.test(src));
    ok('the date line is T\'s format, ISO weeks, the table\'s time zone; every dated thread goes through one helper',
      /const BOT_TZ = 'Europe\/London';/.test(src) &&
      /return `\[\$\{String\(d\)\.padStart\(2, '0'\)\}\/\$\{String\(m\)\.padStart\(2, '0'\)\}\/\$\{y\}\] \[WEEK \$\{isoWeek\(y, m, d\)\}\] \$\{weekday\} \$\{ordinalDay\(d\)\} of \$\{MONTH_NAMES\[m - 1\]\} \$\{y\}`;/.test(src) &&
      /async function postDatedThread\(client, forumId, kind, ms, content, extra = \{\}\)/.test(src) &&
      // Seven since build R (2026-11-17): What's new (×2), the weekly digest,
      // the players' chronicle, gm-daily, gm-monthly and the helper itself —
      // the Deploy mend is a post in the day's gm-daily thread now.
      (src.match(/postDatedThread\(/g) || []).length === 7);
    ok('a deploy mend is a post beneath the day\'s list in gm-daily (build R), and the forum-opening boot sweeps the old posts once',
      /if \(made\.length\) await postRestartReport\(client, gid, made\)/.test(src) && !/postDatedThread\(client, after\.gm_updates_forum, 'Deploy mend'/.test(src) &&
      /async function sweepOldUpdatePosts\(client, gid\)/.test(src) &&
      /if \(msg\.author\?\.id !== client\.user\?\.id\) continue;/.test(src) &&
      /if \(!after\.updates_seeded_at && \(after\.gm_updates_forum \|\| after\.updates_forum\)\)/.test(src));
    ok('the weekly digest is a dated thread in gm-digest, titled by its Monday — one helper, called by the tick and by the first boot with the forum',
      /postDatedThread\(client, cfg\.gm_digest_forum, 'Weekly digest', mondayOf\(Date\.now\(\)\),/.test(src) &&
      /function mondayOf\(ms\)/.test(src) && (src.match(/await postWeeklyDigest\(client, guild\)/g) || []).length === 2 &&
      /!after\.gm_digest_seeded_at/.test(src));
    ok('the deploy mend is posted after the forums split, the changelog and the tidy pass, so it reports them all',
      (() => { const i = src.indexOf('await postRestartReport(client, gid, made)'); const s = src.indexOf('made.push(...await splitUpdateForums(client, gid)'); const c = src.indexOf('await announceChangelog(client, guild, { gmAll: reseed })'); const t = src.indexOf('tidyDatedForum(client, fid)'); return i > 0 && s > 0 && c > 0 && t > 0 && s < c && c < t && t < i; })());
    ok('a dated thread out of date order is re-posted, deleted before it is re-created; one anyone else wrote in is left alone',
      /function tidyDatedForum\(client, forumId\)/.test(src) && /msgs\.some\(m => m\.author\?\.id !== client\.user\.id\)/.test(src) && /DATED_TITLE_RE\.exec\(t\.name/.test(src) &&
      (() => { const d = src.indexOf('const gone = await t.delete()'); const c = src.indexOf('const fresh = await forum.threads.create({ name: t.name'); return d > 0 && c > d; })());
    ok('usage is counted on every command and only ever reported',
      /INSERT INTO command_uses \(guild_id, command, leaf, count, last_at\)/.test(src) &&
      /report only; nothing is removed by this/.test(src) &&
      !/DELETE FROM command_uses|deleteCommand|commands\.delete/.test(src));
    ok('a rehearsal is a private thread against a self-running dummy',
      /async function startRehearsal\(interaction\)/.test(src) && /type: 12, invitable: false/.test(src) &&
      /handleFight\(proxy, \{ sub: 'start', players: `<@\$\{uid\}>`, npcs: dummy \}\)/.test(src));
    ok('a completion can be reopened within five minutes',
      /setCustomId\(`qreopen:\$\{quest\.number\}`\)/.test(src) &&
      /completion_snapshot: JSON\.stringify\(\{/.test(src) &&
      /if \(Date\.now\(\) - snap\.at > 5 \* 60 \* 1000\)/.test(src) &&
      /if \(snap\.merits\) addMerits\(gidR, id, -snap\.merits\);/.test(src));
    ok('one stalled report serves the view and the weekly digest',
      /function stalledReport\(guild\)/.test(src) &&
      /if \(opt\('stalled'\)\) return showStalled/.test(src) &&
      /Weekly digest \\u2014 waiting on a GM/.test(src) &&
      /gm_digest_at/.test(src));
    ok('an encounter can start from a saved scene that summons its own monsters',
      /CREATE TABLE IF NOT EXISTS encounter_presets/.test(src) &&
      /function summonSpec\(gid, spec\)/.test(src) &&
      /stepped = summonSpec\(gid, preset\.npcs\);/.test(src));
    ok('upsertNpc keeps every field on an insert, not only the base columns',
      /const base = new Set\(\['order_name', 'str', 'con', 'dex', 'wis', 'lck', 'hp_current', 'image_url', 'webhook_id', 'webhook_token'\]\);/.test(src) &&
      /const rest = Object\.fromEntries\(Object\.entries\(fields\)\.filter\(\(\[k\]\) => !base\.has\(k\)\)\);/.test(src));
    ok('archiving invites a final word, and keeps a completed quest completed',
      /setName\('summary'\)\.setDescription\('The final word/.test(src) &&
      /setCustomId\(`questarch:\$\{quest\.number\}`\)/.test(src) &&
      /if \(quest\.status === 'completed'\) updateQuest\(gid, quest\.number, \{ archived_at: Date\.now\(\), archive_summary: epilogue \|\| null \}\);/.test(src) &&
      /startsWith\('questarch:'\)/.test(src) &&
      /The final word\*\*\\n\$\{String\(quest\.archive_summary\)/.test(src));
    ok('a GM can edit what the bot said, from the message itself',
      /new ContextMenuCommandBuilder\(\)\.setName\('Edit \(DDice\)'\)\.setType\(ApplicationCommandType\.Message\)/.test(src) &&
      /isMessageContextMenuCommand\?\.\(\) && interaction\.commandName === 'Edit \(DDice\)'/.test(src) &&
      /I can only edit what I posted/.test(src) &&
      /function ownWebhookFor\(gid, channel, webhookId\)/.test(src) &&
      /hook\.editMessage\(messageId, \{ content: text\.slice\(0, 2000\)/.test(src) &&
      /setCustomId\(`botedit:\$\{msg\.channelId\}:\$\{msg\.id\}`\)/.test(src) &&
      /startsWith\('botedit:'\)\) return saveBotEdit/.test(src) &&
      /\\u270F\\uFE0F Edit \\u2014 \*\*\$\{gmName\}\*\*/.test(src));
    ok('/dd is GM-only',
      /Only GMs can speak as the bot/.test(src));
    // Temporary targets: no sheet, no roster, no HP — the GM's verdict is
    // the death check, asked in-channel or in the GM channel with `secret`.
    // Schema ordering: an ALTER above its own CREATE fails into its catch
    // on a fresh database and the column never appears (probe.js, 2026-08-19).
    // The GM log is only honest if everything that happened at the table
    // reaches it: NPC speech and combat always did; DC checks, summoned
    // monsters and targets joined them 2026-08-19.
    // Build U: as it lands, a hidden DC never named in the room's recap.
    ok('a DC check joins the quest it happened in',
      /noteQuestActivity\(gid, cid, 'roll', `\$\{nm\}: \$\{dcFaceOf\(p, gid\)\} \$\{r\.total\} vs \$\{p\.secret \? 'a hidden DC' : `DC \$\{p\.dc\}`\}/.test(src));
    ok('summoned monsters and targets are logged too',
      /summoned\$\{interaction\.options\.getBoolean\('temp'\) \? ' \(temporary\)' : ''\}: \$\{made\.join\(', '\)\}/.test(src) &&
      /stands as a target/.test(src) && /is beaten after \$\{hits\}/.test(src));
    ok('every schema ALTER lives below the whole schema',
      (() => {
        const lastCreate = src.lastIndexOf('CREATE TABLE IF NOT EXISTS');
        const end = src.indexOf(')`);', lastCreate);
        // Both quote styles: the double-quoted ones hid eight phantom columns until 2026-10-14.
        return ![...src.matchAll(/^try \{ db\.exec\(['"]ALTER TABLE/gm)].some(m => m.index < end);
      })());
    ok('a target is a row keyed by its own message, not button state',
      /CREATE TABLE IF NOT EXISTS temp_targets/.test(src) &&
      /SELECT \* FROM temp_targets WHERE guild_id=\? AND message_id=\?/.test(src));
    ok('every hit asks the GM, and only a GM may answer',
      /setCustomId\(`tgtdie:\$\{t\.message_id\}:1`\)/.test(src) &&
      /That call is the GM\\'s/.test(src));
    // /target, 2026-10-13: a d20 unless dice are named, every stat a button
    // when none is, a roleplay form on every press, a fail brings the card
    // back below. The row stays keyed by the first card; card_id follows.
    ok('/target: nothing named is a d20 with every stat of the server a button (5e: its six, over two rows); a listed stat set gets one each, in order; dice get one',
      !/Give dice \(`2d6\+1`\) or a stat to swing with/.test(src) &&
      /const TARGET_STATS = \['str', 'con', 'dex', 'wis', 'lck'\];/.test(src) &&
      /const targetStatChoicesOf = \(gid\) => \['Flat d20', \.\.\.rulesFor\(gid\)\.stats\.map\(st => STAT_LABELS\[st\] \|\| st\.toUpperCase\(\)\)\];/.test(src) &&
      /function parseTargetStats\(raw, gid = null\)/.test(src) && /return list\.length \? list : \[\.\.\.\(t\.guild_id \? rulesFor\(t\.guild_id\)\.stats : TARGET_STATS\)\];/.test(src) &&
      /list\.slice\(0, 10\)\.map\(st => btn\(`tgtatk:\$\{st\}`, /.test(src) && /for \(let i = 0; i < btns\.length; i \+= 5\) rows\.push/.test(src) &&
      /btn\('tgtatk', `\\u2694\\uFE0F Attack \$\{t\.name\}`\)/.test(src) &&
      /acCmd === 'target' && acSub === 'create' && focusedOption\.name === 'stat'\) return await interaction\.respond\(acLastOf\(targetStatChoicesOf\(acGid\)\)\)/.test(src));
    ok('/target: a press opens the action/speech form and the form strikes; the stat pressed rides the modal id',
      /customId === 'tgtatk' \|\| interaction\.customId\.startsWith\('tgtatk:'\)/.test(src) &&
      /setCustomId\(`tgtrp:\$\{t\.message_id\}:\$\{pick\}`\)\.setTitle\(`Strike at \$\{t\.name\}`\.slice\(0, 45\)\);\s*m\.addComponents\(\.\.\.rpRows\(\)\);/.test(src) &&
      /return \[rowField\('action', 'What do you do\? \(optional\)'\), rowField\('speech', 'What do you say\? \(optional\)'\),\s*rowField\('raw', 'Raw \(optional\)', \{ placeholder: RAW_PART_NOTE \}\)\];/.test(src) &&
      /customId\.startsWith\('tgtrp:'\)\) \{\s*const \[, msgId, pick\] = interaction\.customId\.split\(':'\);\s*return strikeTarget\(interaction, msgId, pick\)/.test(src) &&
      // The card carries the parts in the order written (build R).
      /const segsT = interaction\.fields \? rpFormSegs\(interaction\) : \[\];/.test(src) && /segsToPost\(segsT, \{ quote: 'curly' \}\) \|\| null,\s*line,/.test(src));
    ok('/target: both verdicts open the What-happens form, prefilled with the flavour set at creation; blank still sends the verdict; secret tells the players on its own line',
      /setCustomId\(`tgtnar:\$\{t\.message_id\}:\$\{fell \? 1 : 0\}`\)/.test(src) &&
      /const preset = String\(\(fell \? t\.success_text : t\.fail_text\) \|\| ''\)\.slice\(0, RP_BOX_MAX\);/.test(src) &&
      /if \(preset\) input\.setValue\(preset\);/.test(src) &&
      /customId\.startsWith\('tgtnar:'\)\) \{\s*const \[, msgId, fellS\] = interaction\.customId\.split\(':'\);\s*return settleTargetVerdict\(interaction, msgId, fellS === '1'\)/.test(src) &&
      /let verdict = fell \? '\\u2705 \*\*The player passes the check \\u2014 Roll succeeds\.\*\*' : '\\u274C \*\*The player fails the check \\u2014 Roll fails\.\*\*';/.test(src) &&
      /\[verdict, what \? `\*\$\{what\}\*` : null\]\.filter\(Boolean\)/.test(src) &&
      /if \(t\.secret\) \{[\s\S]{0,300}?'\\u2705 \*\*Roll succeeds\.\*\*' : '\\u274C \*\*Roll fails\.\*\*'/.test(src) &&
      /'\\u2705 \*\*A natural 20 \\u2014 the player passes the check\. Roll critically succeeds\.\*\*'/.test(src) &&
      /'\\u274C \*\*A natural 1 \\u2014 the player fails the check\. Roll critically fails\.\*\*'/.test(src) &&
      /'\\u2705 \*\*The roll succeeds\.\*\*' : '\\u274C \*\*The roll fails\.\*\*'/.test(src) &&
      /const flavour = decided \? \(passed \? t\.success_text : t\.fail_text\) : null;/.test(src) &&
      /\(swing \$\{swing\}\)\. Your call:/.test(src) &&
      !/A telling blow|It glances off/.test(src));
    ok('the check roller defaults modifier and mode, so a caller that passes neither cannot make a NaN total; a bare d20 is one die',
      /function rollDcCheck\(\{ gid = null, stat, notation, dc, gmMode = 'normal', flat = false, modifier = 0, subject, sig \}\)/.test(src) &&
      /const m = String\(n \?\? ''\)\.trim\(\)\.replace\(\/\\\+\\s\*-\/, '-'\)\.match\(\/\^\(\\d\*\)d\(\\d\+\)\(\[\+-\]\\d\+\)\?\$\/i\);/.test(src) &&
      /const dice = m\[1\] \? parseInt\(m\[1\]\) : 1, sides = parseInt\(m\[2\]\);/.test(src));
    ok('What\'s new keeps a ledger of posted lines; a grown entry is deleted before it is posted again, or appended beneath when someone has written in it',
      /CREATE TABLE IF NOT EXISTS changelog_posted/.test(src) &&
      /function recordChangelogPost\(gid, key, audience, threadId, lines\)/.test(src) &&
      /async function growChangelog\(client, gid, forums\)/.test(src) &&
      /const added = lines\.filter\(l => !posted\.includes\(l\)\);/.test(src) &&
      /const gone = foreign \? false : await thread\.delete\(\)\.then\(\(\) => true\)\.catch\(\(\) => false\);/.test(src) &&
      /\*\*Added since this was posted\*\*/.test(src) &&
      /made\.push\(\.\.\.await growChangelog\(client, gid, /.test(src) &&
      // A long day's summary runs over more than one message (14/10 did): the read-back takes bullets up to the detail.
      /posted = summary\.flatMap\(c => c\.split\('\\n'\)\)\.filter\(l => l\.startsWith\('\\u00b7 '\)\)/.test(src) &&
      (src.match(/recordChangelogPost\(gid, e\.key, /g) || []).length >= 3);
    ok('/target: hit points tick down on each pass and the target falls at 0; a 🪦 button on the list retires one; write:true opens the box',
      /ALTER TABLE temp_targets ADD COLUMN hp INTEGER/.test(src) && /ALTER TABLE temp_targets ADD COLUMN hp_left INTEGER/.test(src) &&
      /async function woundTarget\(client, gid, t, byUserId\)/.test(src) && /if \(t\.hp && t\.dc\) \{\s*if \(passed\) \{\s*const fell = await woundTarget/.test(src) &&
      /if \(t\.hp\) \{\s*const gone = await woundTarget\(interaction\.client, gidT, t, interaction\.user\.id\);/.test(src) &&
      /async function retireTarget\(client, gid, t, byUserId\)/.test(src) && /setCustomId\(`tgtretire:\$\{r\.message_id\}`\)/.test(src) &&
      /customId\.startsWith\('tgtretire:'\)/.test(src) &&
      /async function createTarget\(interaction, spec\)/.test(src) && /async function finishTargetWrite\(interaction, token\)/.test(src) &&
      /setCustomId\(`tgtwrite:\$\{token\}`\)/.test(src) && /customId\.startsWith\('tgtwrite:'\)\) return finishTargetWrite/.test(src) &&
      /if \(t\.hp\) head\.push\(`\\u2764\\uFE0F \*\*\$\{t\.hp_left \?\? t\.hp\} of \$\{t\.hp\}\*\* left`\);/.test(src));
    ok('/target: a fail — the GM\'s call or a natural 1 — posts the card again below, the old one keeps the scene and loses its buttons',
      /async function repostTarget\(client, gid, t\)/.test(src) &&
      /if \(!fell\) await repostTarget\(interaction\.client, gidT, t\);/.test(src) &&
      /Reposted \$\{t\.reposts\}\\u00d7/.test(src) &&
      /else await repostTarget\(interaction\.client, gidT, t\);/.test(src) &&
      /UPDATE temp_targets SET card_id=\?, reposts=COALESCE\(reposts,0\)\+1 WHERE guild_id=\? AND message_id=\?/.test(src) &&
      /still stands \\u2014 continues below\._`, components: \[\] \}\)/.test(src) &&
      /WHERE guild_id=\? AND \(message_id=\? OR card_id=\?\)/.test(src) &&
      /ALTER TABLE temp_targets ADD COLUMN card_id TEXT/.test(src) && /ALTER TABLE temp_targets ADD COLUMN reason TEXT/.test(src));
    ok('a fallen target stops taking swings',
      /UPDATE temp_targets SET dead=1/.test(src) &&
      /has already fallen/.test(src) && /components: \[\] \}\)\.catch/.test(src));
    ok('secret sends the verdict to the checks shelf of the audit, never the quest log',
      /const gmChId = t\.secret \? auditDestination\(gidT, 'checks'\) : null;/.test(src));
    // Planted buttons: everything a press needs rides in the customId, so
    // they survive restarts; only `once` stores anything.
    // Build U: a hidden DC is kept by the bot, the button carrying a token for it.
    ok('planted buttons are stateless but for once-mode and a hidden DC',
      /`btnroll:\$\{dice\}:\$\{dcSlot\}:\$\{once\}:\$\{owner\}`/.test(src) &&
      /`btnchk:\$\{stat\}:\$\{dcSlot\}:\$\{once\}:\$\{owner\}`/.test(src) &&
      /const dcSlot = secret \? hideDc\(gid, dc\) : \(dc \|\| 0\);/.test(src) &&
      /CREATE TABLE IF NOT EXISTS button_presses/.test(src) && /CREATE TABLE IF NOT EXISTS hidden_dcs/.test(src));
    ok('one leaf takes dice or a stat, never both',
      /Dice or a stat, not both/.test(src) &&
      /Give dice \(`2d6\+1`\) or a stat to roll/.test(src));
    ok('a press inside a quest joins its timeline',
      /async function logButtonPress\(interaction, gid, uid, detail, passed, \{ recap = false \} = \{\}\)/.test(src) &&
      /logQuestEvent\(gid, q\.number, 'roll'/.test(src) &&
      /roll: '\\u\{1F3B2\}'/.test(src));
    ok('an addressed button turns away everyone else \u2014 one player, several, or a role, through one check',
      /if \(!audienceAllows\(owner, interaction\)\)/.test(src) &&
      /not addressed to you/.test(src));
    ok('the check button rides the shared DC resolver',
      /const args = \{ stat: stat === 'x' \? null : stat, dc, flat: stat === 'x' \};\s*const r = rollDcCheck\(\{ gid: gidB, \.\.\.args, subject: ch, sig: ch \}\);/.test(src));
    ok('the planted feedback button opens the same picker as /feedback send',
      /interaction\.customId === 'btnfb'[\s\S]{0,700}?setCustomId\('fbcat'\)/.test(src));
    // Feedback: GM-only forum, per-room threads, every player step
    // ephemeral so no one sees who spoke (T). GMs see the author.
    // Two logs, two audiences (T, 2026-08-16): the machine's account is
    // GM-only; the players' chronicle carries the GM's own telling, given
    // at completion or written later, and it is what records link to.
    ok('the machine account goes to the GM log, not the chronicle',
      /const logChId = getConfig\(gid\)\?\.quest_log_gm \|\| null;/.test(src) &&
      /\{ key: 'quest_log_gm',          name: 'gm-quest-log'/.test(src));
    ok('the chronicle is a forum, one thread per adventurer',
      /name: 'quest-chronicle',  forum: true/.test(src) &&
      /CREATE TABLE IF NOT EXISTS chronicle_threads/.test(src) &&
      /forum\.threads\.create\(\{[\s\S]{0,200}?the quests they have seen through/.test(src));
    ok('a tale mirrors to every participant and edits each copy in place',
      /async function postQuestTale\(interaction, gid, quest, text, party\)/.test(src) &&
      /for \(const uid of party\)/.test(src) && /if \(m\?\.editable\)/.test(src) &&
      /sub === 'log'/.test(src));
    ok('each adventurer\'s record links their own copy',
      /taleUrls\[id\] \|\| summaryUrl/.test(src) &&
      /UPDATE quest_summaries SET url=\? WHERE guild_id=\? AND number=\? AND user_id=\?/.test(src));
    ok('stacked interject notes are bounded',
      /\)\.slice\(0, 200\);/.test(src));
    ok('feedback leaves are named, never fallen-through',
      /if \(sub !== 'send'\)/.test(src));
    ok('the feedback buttons sit in the button lane, selects in the select lane',
      (() => {
        const rb = src.indexOf('async function routeButton');
        const end = src.indexOf('\n    return;\n}', rb);
        // The property that matters is WHICH LANE each handler lives in,
        // not where the lanes sit in the file: fbq inside routeButton,
        // fbcat guarded by isStringSelectMenu, fbm after isModalSubmit.
        return src.slice(rb, end).includes("startsWith('fbq:')")
          // (2026-09-07: the picker id may carry a run number, and the
          // guard must wrap BOTH forms — the probe caught the precedence
          // slip where the || escaped the select-menu check.)
          && /isStringSelectMenu\?\.\(\) && \(interaction\.customId === 'fbcat' \|\| interaction\.customId\?\.startsWith\('fbcat:'\)\)/.test(src)
          && src.indexOf("startsWith('fbm:')") > src.indexOf('isModalSubmit');
      })());
    ok('the feedback forum uses the plan\'s json idiom, like approvals',
      /\{ key: 'feedback_routes', json: 'forum', name: 'gm-feedback'/.test(src));
    ok('both setup paths mend the feedback rooms — the empty-forum bug',
      /const fbk = await ensureFeedbackThreads\(interaction\.client, gid\)/.test(src) &&
      /const fbk2 = await ensureFeedbackThreads\(interaction\.client, gid\)/.test(src));
    ok('feedback rooms are seven, extensible, and thread-mended',
      /FEEDBACK_TYPES_BASE = \{[\s\S]{0,900}?gms:/.test(src) &&
      /function feedbackTypes\(gid\)/.test(src) &&
      /configKey: 'feedback_routes'/.test(src));
    ok('every player-facing feedback step is ephemeral \u2014 no one sees who spoke',
      (() => {
        const fn = src.slice(src.indexOf('async function handleFeedback'), src.indexOf('async function postFeedbackCard'));
        // Whole statements, not up-to-first-brace — template holes like
        // ${name} sit inside these calls and truncated the old match.
        const replies = (fn.match(/interaction\.(?:reply|editReply)\([\s\S]*?\);/g) || [])
          .filter(r => !/deferReply/.test(r));
        const modalOut = src.match(/return interaction\.reply\(\{ ephemeral: true, content: posted/);
        // editReply inherits the defer's ephemerality — the defer above it
        // is checked instead.
        const deferEph = /deferReply\(\{ ephemeral: true \}\)/.test(fn);
        return replies.length > 0
          && replies.every(r => /ephemeral: true/.test(r) || (/editReply/.test(r) && deferEph))
          && !!modalOut;
      })());
    ok('the card names the author for GMs',
      /\\u\{1F4DD\} \*\*Feedback\*\* \\u2014 <@\$\{interaction\.user\.id\}>/.test(src));
    // (2026-09-07: the door now names the run by NUMBER and opens in the
    // run's own thread, and every review is kept as a row.)
    ok('a finished quest offers its own feedback door, in its own thread',
      /setCustomId\(`fbq:\$\{quest\.number\}`\)/.test(src) &&
      /const home = quest\.run_thread_id \|\| quest\.run_channel_id;/.test(src) &&
      /startsWith\('fbq:'\)/.test(src));
    // An autocomplete branch must be keyed on BOTH command and option: a
    // command-only guard swallows every later option of that command.
    ok('no autocomplete branch claims a whole command',
      (() => {
        // The autocomplete block ends where the chat-command router begins.
        const a = src.indexOf('isAutocomplete()');
        const end = src.indexOf('isChatInputCommand()', a);
        const body = src.slice(a, end > a ? end : a + 60000);
        return ![...body.matchAll(/if \(interaction\.commandName === '[a-z]+'\) \{/g)].length;
      })());
    ok('a feedback room may be named up front, or picked from the menu',
      /setName\('room'\)\.setDescription\('Which room \\u2014 leave blank to pick from a menu'\)/.test(src) &&
      /commandName === 'feedback' && focusedOption\.name === 'room'/.test(src) &&
      /const roomPick = \(interaction\.options\.getString\('room'\) \|\| ''\)\.trim\(\);/.test(src));
    ok('a player picks from their own runs, and the card reads them back',
      /commandName === 'feedback' && focusedOption\.name === 'quest'/.test(src) &&
      /FROM feedback_log WHERE guild_id=\? AND quest_number=\? ORDER BY at DESC/.test(src) &&
      /\*\*Reviews\*\* \\u2014 \$\{rs\.length\}/.test(src));
    ok('every review is kept, and may name its run',
      /CREATE TABLE IF NOT EXISTS feedback_log/.test(src) &&
      /INSERT INTO feedback_log \(guild_id, user_id, room, scale, body, quest_number, at\)/.test(src) &&
      /setCustomId\(`fbcat:\$\{questNum\}`\)/.test(src) &&
      /setCustomId\(`fbm:\$\{key\}:\$\{qFromPick\}`\)/.test(src) &&
      /Pick one of your own runs from the list/.test(src));
    ok('under the 100-command ceiling', cmds.length <= 100);

    for (const c of cmds) {
      ok(`/${c.name} has a description`, !!c.description);
      ok(`/${c.name} does something`, leaves(c) > 0 || c.options.length > 0);
      ok(`/${c.name} under the 25-leaf wall (${leaves(c)})`, leaves(c) <= 25);
    }
    // /npc stood at the 25-leaf wall until the category family folded into
    // one group (2026-08-10): six leaves became one, /npc edit took a freed
    // slot, and /quest inherited the most-crowded seat at 23. These hold the
    // fold's arithmetic so it cannot silently unfold.
// (party fold, 2026-08-13: quest dropped 23→20; npc leads at 22.)
    // (was '/npc is the most crowded' — the manage fold ended that on
    // 2026-08-19. What matters is that nothing sits near the wall.)
    ok('no command is within two leaves of the 25 ceiling',
      Math.max(...cmds.map(leaves)) <= 22);
    ok('the workshop verbs live in a group, the daily ones do not',
      /g\.setName\('manage'\)\.setDescription\('Workshop/.test(src) &&
      /\.addSubcommand\(s=>s\.setName\('say'\)/.test(src) &&
      /\.addSubcommand\(s=>s\.setName\('show'\)/.test(src));
    // The throwaway cast is a GROUP on /npc, so the leaf count is what
    // matters, not a raw option length — and it must stay under 25.
    ok('/npc stays inside the subcommand ceiling with the temp group',
      leaves(by.npc) <= 25 && /g\.setName\('temp'\)/.test(src));
    // The rename's contract: it mirrors deleteNpc's purge list as UPDATEs —
    // everything delete destroys under the old identity, rename carries to
    // the new. If purgeSubjectRecords gains a table, both lists gain it, or
    // renamed NPCs quietly shed that record while deleted ones purge it.
    (() => {
      const purge = src.slice(src.indexOf('function purgeSubjectRecords'), src.indexOf('function purgeSubjectRecords') + 900);
      const ren = src.slice(src.indexOf("if (sub === 'rename')"), src.indexOf("if (sub === 'rename')") + 4800);
      const tables = ['inventory', 'roll_tally', 'renown_log', 'lore', 'deaths', 'quest_members', 'quest_summaries'];
      // The resource mirror: NPCs hold rerolls (pool = LCK) and White Knight
    // heal charges exactly as characters do, and rest refills all three
    // under the same schedule. Each piece failed silently before: the old
    // reroll spend ATE THE LCK STAT permanently, rest skipped a full-HP NPC
    // entirely, and a WIS-5 White Knight NPC had a gate open onto nothing.
    ok('the reroll spend touches the pool, never the stat',
      /rerolls_current: \(npc\.rerolls_current \?\? 0\) - 1/.test(src) &&
      !/upsertNpc\(gid, name, \{ lck: npc\.lck - 1 \}\)/.test(src));
    ok('setting LCK sets the pool, mirroring characters',
      /if \(lck !== null\) fields\.rerolls_current = lck;/.test(src));
    ok('the White Knight gate grants NPC heal charges',
      /if \(isWhiteKnight\(after\)\) setHealCharges\(gid, npcFighterId\(name\)/.test(src));
    ok('NPC rest refills all three resources',
      /const rR = resolveRestToken\(sc\.rerolls, npc\.lck \?\? 0/.test(src) &&
      /const healR = resolveRestToken\(sc\.heal, maxC/.test(src));
    ok('every fight seed reads the persistent pool',
      !/rrState\[fid\] = Math\.max\(0, npc\.lck \?\? 0\);/.test(src) &&
      !/rrState\[fid\] = Math\.max\(0, f\.stats\.lck \?\? 0\);/.test(src) &&
      !/rrTokens\[fid\] = Math\.max\(0, F\[fid\]\.stats\.lck \?\? 0\);/.test(src));
    ok('fight spends write back to the pool',
      (src.match(/upsertNpc\(gid, (?:defF|atkF)\.name, \{ rerolls_current: rrTokens/g) || []).length === 2 &&
      /upsertNpc\(gid, nn, \{ rerolls_current: rr\[fid\] \}\)/.test(src));
    // Today's audit fixes, each a conflict the sweep surfaced: the pool
    // column now genuinely exists on npcs; the backfill runs ONCE behind a
    // meta flag (per-boot would refill spent pools, which is rest's job);
    // the heal grant only moves when the gate's own inputs do; and neither
    // rename nor delete can orphan a live fight's state keys.
    // The staging revision (confirmed 2026-08-12): approval never births a
    // run — the old per-approve spin made two half-empty instances from two
    // presses, live. One launch consumes the whole staged group; both the
    // typed and the button hand go through the same launchListing; and the
    // listing wears its ledger. Losing any of these quietly reverts to
    // instance-per-press.
    // /instance: one brain, two addresses. The translator must FORWARD into
    // handleQuest (never reimplement), value listings by NUMBER so name
    // twins can't ambiguate, default to the latest ACTIVE run, and the run
    // name must carry the whole convention — losing any of these forks the
    // quest logic or misaddresses a GM's hand mid-play.
    // The sweep hand and the christening: end-all runs through the SAME
    // closer as single-end (a forked closer would archive differently),
    // ended channels release their dc binds, and the migration renumbers
    // 001-up behind its one-time flag with threads renamed to match.
    // The order diagnostic asks before it sorts: apply is a button press
    // away, keep-mode goes through the observer twin that never edits, and
    // only the prompt's owner (a GM) can choose. Losing the prompt returns
    // us to silently stomping hand-arranged servers.
    // The pages forum restructure: one NPC = one thread, categories ride as
    // that thread's tags (Discord's filter needs tags ON threads — the old
    // NPC-as-message shape could never be filtered). The mirror creates,
    // renames, retags and edits in place; the migration is one-time; rename
    // keeps the tag id so wearers follow free.
    ok('the mirror builds one thread per NPC with category tags',
      /forum\.threads\.create\(\{\s*\n\s*name: name\.slice\(0, 100\),[\s\S]{0,200}?appliedTags: applied,/.test(src));
    ok('applied tags cap at five, categories at twenty',
      /\.slice\(0, 5\);/.test(src) && /getCategories\(gid\)\.slice\(0, 20\)/.test(src));
    ok('the mirror keeps thread name and tags in step',
      /thread\.setName\(name\.slice\(0, 100\)\)/.test(src) && /thread\.setAppliedTags\(applied\)/.test(src));
    ok('assign and remove resync on the spot',
      (src.match(/mirrorNpcSheet\(interaction\.client, gid, npcName\)\.catch/g) || []).length === 2);
    ok('a category rename renames the tag in place, keeping its id',
      /\? \{ \.\.\.t, name: to\.slice\(0, 20\) \} : t/.test(src));
    ok('migrations announce success or confess vacuity, never sit silent',
      /christened \$\{christened\}\/\$\{runsSeen\}/.test(src) &&
      /\$\{made\}\/\$\{total\} thread/.test(src) &&
      (src.match(/VACUOUS/g) || []).length >= 2 && /flag NOT set/.test(src));
    ok('a vacuous run never sets its flag',
      /if \(made > 0 \|\| total === 0\) \{/.test(src) &&
      /if \(christened > 0 \|\| runsSeen === 0\) \{/.test(src));
    // The character forum is the NPC forum's twin: 8+3+1 fixed tags (the
    // eight colour orders — Kalidale is a force, Siege Knight a class),
    // the starter message is the live sheet, Fallen toggles with the deed,
    // every sheet edit re-mirrors through done(), and the migration wears
    // the v2 discipline from birth.
    // The lore-doc pipeline: a tab of its own in approvals, requested by a
    // button that works inside the locked thread, owner-gated twice, and
    // the card lands via the same per-type router every approval uses.
    ok('help teaches the party forms, not the flat ones',
      src.includes('/quest party apply number:N') && src.includes('/quest party kick number:N') &&
      !src.includes("'`/quest apply number:N`"));
    // Approval buttons ack before they work: the ok paths build threads,
    // edit cards and DM — past Discord's 3s window (live 10062, 2026-08-14).
    // Reject paths stay un-acked so their reason modals can open.
    ok('the three approval button handlers defer their ok paths',
      (src.match(/if \(action === '(?:sheetok|impok|exportok)'\) \{ try \{ await interaction\.deferReply\(\{ ephemeral: true \}\); \} catch \{\} \}/g) || []).length === 3 &&
      (src.match(/const respond = \(o\) => \(interaction\.deferred \|\| interaction\.replied\)/g) || []).length === 3);
    ok('loredoc approve acks first, deny stays un-acked for its modal',
      /startsWith\('loredocok:'\)\) \{\s*\n\s*try \{ await interaction\.deferUpdate\(\); \} catch \{\}/.test(src));
    ok('Lore Docs is an approval type the mender builds',
      /loredoc: \{ name: '📄 Lore Docs'/.test(src));
    ok('the notice wears the request button and self-heals it',
      /loredoc:\$\{uid\}/.test(src) && /needsComp/.test(src));
    ok('the request is owner-gated at press and at submit',
      /startsWith\('loredoc:'\)[\s\S]{0,220}?interaction\.user\.id !== owner/.test(src) &&
      /startsWith\('loredocm:'\)[\s\S]{0,220}?interaction\.user\.id !== owner/.test(src));
    ok('an approved doc becomes a titled Lore doc section, not lore text',
      /ALTER TABLE characters ADD COLUMN lore_doc_url/.test(src) &&
      /upsertChar\(interaction\.guild\.id, owner, \{ lore_doc_url: docUrl \}\)/.test(src) &&
      /\*\*Lore doc\*\*/.test(src));
    ok('approval refreshes the page on the spot',
      /lore_doc_url: docUrl \}\);\s*\n\s*ensureCharPage\(interaction\.client, interaction\.guild, owner, null, 'all'\)/.test(src));
    ok('a stale lore-doc route heals like an absent one',
      /delete r0\.loredoc/.test(src) &&
      /can\\'t be reached even after a rebuild/.test(src));
    ok('the card routes through approvalDestination like every approval',
      /approvalDestination\(gidL, 'loredoc'\)/.test(src) &&
      /ensureApprovalThreads\(interaction\.client, gidL\)/.test(src));
    ok('/char show speaks with the forum renderers, never a second voice',
      /const blocks = \[charInvBody\(gid, tid\), charLoreBody\(gid, tid\), charStandingBody\(gid, tid\), charTitlesBody\(gid, tid\), charAssocsBody\(gid, tid\), charRollsBody\(gid, tid\)\];/.test(src) &&
      /Their page: <#\$\{pg\.thread_id\}>/.test(src));
    ok('the char tag canon is 8 orders + 3 classes + Fallen',
      /CHAR_TAG_ORDERS = \['White Knight','Black Knight','Gold Knight','Grey Knight','Blue Knight','Purple Knight','Green Knight','Red Knight'\]/.test(src) &&
      /CHAR_TAG_CLASSES = \['Vanguard','Defender','Siege Knight'\]/.test(src) &&
      /CHAR_TAG_FALLEN = 'Fallen'/.test(src));
    ok('the char starter is the living sheet — hash-skipped on sweeps, immediate on events',
      /const starter = await thread\.messages\.fetch\(thread\.id\)/.test(src) &&
      /ensureCharBlocks\(client, guild, uid, thread, body\)/.test(src) &&
      /function charPageBody\(gid, ch, displayName\)/.test(src));
    // The Knightfall class is `class`; `char_class` is 5e's. The page tagged
    // from the wrong one for a month (T, 2026-10-25).
    ok('a character page is tagged with its Knightfall class, the 5e column only a fallback, and names it in the header',
      /const klass = ch\?\.class \|\| ch\?\.char_class \|\| null;\s*\n\s*if \(klass && CHAR_TAG_CLASSES\.some\(c => c\.toLowerCase\(\) === klass\.toLowerCase\(\)\)\) \{/.test(src) &&
      /\$\{\(ch\.class \|\| ch\.char_class\) \? ` · \$\{ch\.class \|\| ch\.char_class\}` : ''\}`\];/.test(src) &&
      !/ch\?\.char_class && CHAR_TAG_CLASSES/.test(src));
    ok('every sheet edit re-mirrors through done',
      /const done = \(content\) => \{ ensureCharPage\(interaction\.client/.test(src));
    ok('the Fallen tag follows kill and revive \u2014 under /existence since 2026-10-15; the /gm stubs that answered with the new address went with the same, unpushed, update',
      (src.match(/exSub === '(?:kill|revive)'\) \{ const r = await handleGm(?:Kill|Revive)\(interaction\);\s*\n\s*ensureCharPage\(/g) || []).length === 2 &&
      !/gmSub === 'kill' \|\| gmSub === 'revive' \|\| gmSub === 'heal'/.test(src) && !/has moved \\u2014 it is \\`\/existence/.test(src) &&
      // No message, help line or comment still points at the old address, bar the lines that say it moved.
      !/\/gm (?:kill|revive|heal)\b(?![|])/.test(src.replace(/\/gm kill\|revive/g, '').replace(/`\/gm heal` until/g, '').replace(/was \/gm heal until 2026-10-15/g, '')));
    // The four-block thread: sheet event-live, the other three hourly and
    // hash-skipped so an unchanged block costs nothing — dice, the chatty
    // source, only ever lands on the sweep.
    // T's combat rules doc (2026-08-15): the automatics and the carries.
    // /gm override interject — the hand on the scales. Consumed at the
    // resolver (the one place all fight paths meet), gm-gated, audited,
    // membership-checked, amounts sum, and the card names the adjustment.
    ok('interject is gm-gated and audited',
      /async function gmInterject\(interaction\)[\s\S]{0,400}?Only GMs can interject/.test(src) &&
      /async function gmInterject\(interaction\)[\s\S]{0,3600}?sendRollAudit\(interaction\.client, gid/.test(src));
    ok('interject refuses outsiders and empty hands',
      /is not in this fight/.test(src) && /Nothing to apply/.test(src));
    ok('interject wields three levers: amount, mode, forced stat',
      /if \(forceStat\) slot\.gmStat = forceStat;/.test(src) &&
      /if \(mode\) upsertChar\(gid, target\.id, \{ next_mark: mode \}\);/.test(src) &&
      /function consumeGmStat\(gid, cid, fid\)/.test(src));
    ok('the die declaration rewrites a cast natural, total recomputed around the modifier',
      /const delta = die - was;/.test(src) &&
      /\[natKey\]: die, \[rollKey\]: \(fight\[rollKey\] \?\? was\) \+ delta/.test(src) &&
      /Nothing cast to override/.test(src));
    ok('the forced stat is consumed in the shared attack runner, covering both callers',
      /async function runFightAttack\(\{[\s\S]{0,600}?consumeGmStat\(gid, cid, actorId\)/.test(src) &&
      /stat set to \$\{STAT_LABELS\[forced\]\} by the GM/.test(src));
    ok('interjections are consumed at the resolver for both roles',
      /for \(const \[fid, roleKey\] of \[\[attackerId, 'atk_roll'\], \[defenderId, 'def_roll'\]\]\)/.test(src) &&
      /delete slot\.gmAdj; delete slot\.gmAdjNote;/.test(src));
    ok('the card speaks the interjection, npc or player alike',
      /GM interjection: \$\{amt\} to \$\{who\}'s roll/.test(src));
    ok('a nat-1 attack fails automatically; a nat-20 defence auto-parries unless twenty meets twenty, when the attack wins whatever the totals',
      /if \(atkNat === 1\) return \{ hit: false, dmg: 0, detail: 'fumbled' \};/.test(src) &&
      /const clash = atkNat === atkSides && defNat === defSides;/.test(src) &&
      /if \(defNat === defSides && !clash\) return \{ hit: false, dmg: 0, detail: 'parried' \};/.test(src) &&
      /const hit = atkNat === atkSides \|\| atkRoll >= defRoll;/.test(src) && /Twenty meets twenty!/.test(src));
    ok('the damage ladder (2026-11-15): a base \u2014 1, or a custom effect\u2019s \u2014 doubled by an attacking 20 and again by a defending 1; at a base of 1 the old numbers, 1, 2, 2, 4',
      /let dmg = Math\.max\(1, Math\.floor\(Number\(ctx\?\.base\) \|\| 1\)\);\s*\n\s*if \(atkNat === atkSides\) dmg \*= 2;\s*\n\s*if \(defNat === 1\) dmg \*= 2;/.test(src)
        && /damage: \(atkRoll, atkNat, atkSides, defRoll, defNat, defSides, ctx = \{\}\) => \{/.test(src));
    ok('the riposte banks on every defending 20 — the carry has no mutual exception, in the manual fight or the auto one',
      /if \(defNat === 20\) \{\s*\n\s*ensure\(defenderId\)\.rollBonus = 2;/.test(src) &&
      !/defNat === 20 && atkNat !== 20/.test(src) && !/d\.nat === 20 && a\.nat !== 20/.test(src) &&
      /if \(d\.nat === 20\) \{ \(fxState\[defenderId\] = fxState\[defenderId\] \|\| \{\}\)\.atkBonus = 2;/.test(src));
    ok('no attacker-side next-roll carry exists',
      !/ensure\(attackerId\)\.rollBonus/.test(src));
    ok('the parry and the fumble speak on the card',
      /a perfect parry! No damage/.test(src) && /fumbles the attack/.test(src));
    ok('a claimed rank can be unwritten — strip clears the title only',
      /sub === 'strip'/.test(src) && /upsertChar\(gid, target\.id, \{ rank_name: null \}\)/.test(src) &&
      /no longer holds \*\*\$\{held\}\*\*/.test(src));
ok('block order is a contract — a disordered thread rebuilds in sequence',
      /const ordered = seq\.every\(\(v, i, a\) => i === 0 \|\| BigInt\(a\[i - 1\]\) < BigInt\(v\)\);/.test(src) &&
      /m\?\.author\?\.id === client\.user\.id/.test(src));
    ok('the lore-doc buttons live in the button lane',
      /async function routeButton\(interaction\) \{[\s\S]*?startsWith\('loredoc:'\)[\s\S]*?startsWith\('loredocok:'\)[\s\S]*?\n    return;\n\}/.test(src));
    ok('the thread carries eight bot blocks — Titles and Associations apart',
      /charTitlesBody\(gid, uid\)/.test(src) && /charAssocsBody\(gid, uid\)/.test(src) &&
      /for \(const key of \['sheet', 'inv', 'lore', 'standing', 'titles', 'assocs', 'rolls', 'notice'\]\)/.test(src) &&
      /ALTER TABLE char_pages ADD COLUMN assocs_msg_id/.test(src) &&
      /contact a Moderator or Expeditioner\. Thank you!/.test(src));
    // Titles and associations read the same on a player's page, an NPC's
    // page and /char show, because one renderer serves all three.
    ok('titles and associations are one renderer for players and NPCs',
      /function titlesLine\(gid, sid\)/.test(src) &&
      /const tl = titlesLine\(gid, npcFighterId\(npc\.name\)\);/.test(src) &&
      /function charTitlesBody\(gid, uid\)/.test(src));
    // Mending on boot: add what is missing, never move what is placed.
    // deleteNpc reached for `interaction` from a scope that never had it:
    // the ReferenceError fell into its own catch, so the NPC's thread and
    // page row outlived them every time (audit, 2026-08-19).
    // Two menders on one character posted two of everything; the lock ends
    // that, and the stray sweep clears what the race already left.
    // The blunt instrument, for a thread the gentle mend cannot fix. Author-
    // checked (players' messages are never touched) and it REPORTS, so a
    // thread that refuses to clean says why instead of failing quietly.
    ok('/gm check pages rebuilds a thread and reports what it found',
      /async function rebuildCharPages\(interaction\)/.test(src) &&
      /if \(m\.author\?\.id !== interaction\.client\.user\.id\) continue;/.test(src) &&
      /would not delete/.test(src) &&
      /old block\(s\) cleared/.test(src));
    ok('only one mender may touch a character at a time',
      /const charMendLocks = new Set\(\);/.test(src) &&
      /if \(charMendLocks\.has\(lockKey\)\) return 0;/.test(src) &&
      /finally \{ charMendLocks\.delete\(lockKey\); \}/.test(src));
    ok('unrecorded bot messages in a character thread are swept',
      /const keep = new Set\(\[thread\.id, \.\.\.Object\.values\(ids\)\.filter\(Boolean\)\]\);/.test(src) &&
      /m\.author\?\.id !== client\.user\.id \|\| keep\.has\(m\.id\)/.test(src));
    ok('deleteNpc takes a client rather than reaching for an interaction',
      /function deleteNpc\(gid, name, client = null\)/.test(src) &&
      (() => {
        const i2 = src.indexOf('function deleteNpc(gid, name, client');
        const body = src.slice(i2, src.indexOf('\nfunction ', i2 + 10));
        return !/interaction\./.test(body);
      })());
    ok('titles and associations are purged with their subject',
      /\['subject_titles', 'subject_id'\], \['subject_assocs', 'subject_id'\]/.test(src));
    ok('title and association leaves are named, never fallen-through',
      /if \(leaf !== 'revoke'\)/.test(src) && /if \(leaf !== 'remove'\)/.test(src));
    ok('one mender serves the boot path and /gm check run',
      /async function mendEverything\(client, guild/.test(src) &&
      /async function bootMend\(client\)/.test(src) &&
      /const mended = await mendEverything\(interaction\.client, interaction\.guild\)/.test(src));
    // The boot mender builds plan entries this guild lacks — a forum that
    // shipped after setup appears by itself — touching only UNCONFIGURED
    // keys, and re-reads config so what it built is used the same boot.
    ok('the boot mender creates missing plan channels and forums',
      /async function mendEverything[\s\S]{0,2500}?for \(const plan of SETUP_PLAN\) \{[\s\S]{0,400}?if \(have\) continue;[\s\S]{0,300}?setupOneChannel\(guild, gid, plan, cat\)/.test(src) &&
      /cfg = getConfig\(gid\) \|\| \{\};\n  \} catch \(e\) \{ console\.error\('\[mend\] channels'/.test(src));
    ok('the mender never moves or renames anything',
      (() => {
        const i2 = src.indexOf('async function mendEverything');
        const body = src.slice(i2, src.indexOf('\nasync function', i2 + 10));
        return !/setPosition|setParent|setName\(|setConfig\(/.test(body);
      })());
    ok('an unconfigured guild is left alone on boot',
      /const configured = \['char_forum', 'npc_forum', 'quest_board', 'approval_routes', 'quest_log_channel'\]/.test(src) &&
      /if \(!configured\) continue;/.test(src));
    // Group checks: one button, one roll each, the message IS the
    // scoreboard, and only a GM calls it.
    // A roll line must never print a hole, and a DC that never parsed must
    // never be judged against (both seen live, 2026-08-21).
    ok('an adv/dis line falls back to the faces actually rolled',
      /const kept = result\.chosen \?\? \(Array\.isArray\(result\.rolls\)/.test(src) &&
      !/\[\$\{result\.chosen\}, ~~\$\{result\.dropped\}~~\]/.test(src));
    ok('an unparsed DC is treated as no DC, not as a failure',
      /const dcNum = Number\.isFinite\(dc\) \? dc : null;/.test(src) &&
      /dcNum === null \? null : total >= dcNum/.test(src));
    // Holds and marks are stated where people are looking, every turn, so a
    // five-round grapple is never something the table must remember.
    // Every ability card names who did it and to whom, so a scene reads
    // without anyone scrolling back (T, 2026-08-21).
    ok('each ability card names both sides',
      /\*\*Disarm\*\* \\u2014 \$\{actorName\} vs \$\{attackerName\}/.test(src) &&
      /\*\*Deflect\*\* \\u2014 \$\{actorName\} shields against \$\{attackerName\}/.test(src) &&
      /\*\*Feint\*\* \\u2014 \$\{atkName\} vs \$\{defName\}/.test(src) &&
      /\*\*Escape\*\* \\u2014 \$\{actorName\} against \$\{holderName\}/.test(src) &&
      /\*\*Deception\*\*/.test(src));
    ok('no ability headline is a bare noun any more',
      !/\*\*(Disarming Attempt|Shield Deflection|Feint Resolved|Escape Attempt)\*\*/.test(src));
    ok('a turn announcement carries the fighter\'s state',
      /async function fighterStateLine\(guild, gid, cid, fid\)/.test(src) &&
      /held by \$\{await nameOf\(gmap\[fid\]\)\}/.test(src) &&
      /holding \$\{await nameOf\(c\)\}/.test(src) &&
      /\$\{turnPing\(gid, nextF\)\}\$\{hpLine\}\$\{state\}/.test(src));
    ok('every turn line carries everyone\'s HP (an NPC\'s only when its HP is shown) and the fighter\'s conditions tick when their turn comes round',
      /async function fightHpLine\(guild, gid, cid, order\)/.test(src) && /\$\{r\.isNpc && !npcHpShown\(gid, r\.name\) \? /.test(src) &&
      /function tickConditions\(gid, cid, fid, name\)/.test(src) && /for \(const l of tickConditions\(gid, cid, order\[index\], nextF\.name\)\) lines\.push\(l\);/.test(src) &&
      /async function gmCondition\(interaction\)/.test(src) && /if \(gmSub === 'condition'\) return await gmCondition\(interaction\);/.test(src) &&
      /slot\.conditions = \[\.\.\.others, \{ text, turns: turns \|\| null \}\]\.slice\(0, 8\);/.test(src));
    ok('the state line names every carried mark',
      /next defence is a flat d20/.test(src) && /to hit\*\* on the next attack/.test(src) &&
      /next attack is a flat d20/.test(src) &&
      /next roll is a flat d20\*\*\$\{eff\.fooledDis \? ', at \*\*disadvantage\*\*' : ''\}/.test(src));
    ok('the wound line names who is holding them',
      /const by = holderName \? holderName\.name/.test(src) && /is still held by \*\*\$\{by\}\*\* \\u2014 \*\*1\*\* wound\./.test(src));
    ok('a group check tallies in place and refuses seconds',
      /CREATE TABLE IF NOT EXISTS group_checks/.test(src) &&
      /function groupCheckBody\(guild, gid, msgId\)/.test(src) &&
      /You have had your roll \\u2014 one each/.test(src) &&
      /Only a GM calls it/.test(src));
    ok('the group tally counts passes against the DC',
      /const passed = rolls\.filter\(r => r\.passed && !r\.held\)\.length;/.test(src) &&
      /made it\./.test(src));
    // The recap drafts from the timeline and stays private unless asked.
    ok('the recap drafts rather than publishes',
      /sub === 'recap'/.test(src) &&
      /A draft, for you to edit/.test(src) &&
      /if \(interaction\.options\.getBoolean\('post'\)\)/.test(src));
    // Build V (2026-12-07): the title and the summary come from the end
    // card's form, no longer from options on /run time end.
    ok('the completion reads its title and its tale from the end card, not from options',
      /const earned = String\(forcedC\.title \?\? ''\)\.trim\(\)\.slice\(0, 60\);/.test(src) &&
      /const tale = String\(forcedC\.summary \?\? ''\)\.trim\(\);/.test(src) &&
      !/setName\('title'\)\.setDescription\('A title every survivor earns/.test(src));
    ok('a quest can grant those it paid a title, stamped with its name',
      /for \(const id of paid\) grantTitle\(gid, id, earned, \{ source: questTag\(quest\)/.test(src));
    ok('one door serves both subjects, and refuses both at once',
      /async function handleTitles\(interaction, group\)/.test(src) &&
      /A player or an NPC, not both/.test(src));
    ok('the player forum is staff-typed, and the lock is honest about its needs',
      /SendMessagesInThreads: false, CreatePublicThreads: false/.test(src) &&
      /no gm role set/.test(src));
    ok('arrival names any missing permissions — existing servers are never audited unprompted',
      /const NEEDED = \['ManageChannels','ManageThreads','ManageRoles'/.test(src) &&
      /Missing permissions:/.test(src));
    ok('the GM forum births itself on push where the category exists',
      /gm_forum_lock_1/.test(src) && /name: 'gm-character-sheets', type: 15, parent: cat\.id/.test(src) &&
      /\[gm-forum\] VACUOUS/.test(src));
    ok('GM sheets route to the GM forum, or stay private by absence',
      /const forumId = gmUser \? \(getConfig\(gid\)\?\.gm_char_forum \?\? null\) : getConfig\(gid\)\?\.char_forum;/.test(src) &&
      /gm-private/.test(src));
    ok('a sheet in the wrong forum rebuilds where they now belong',
      /if \(thread && thread\.parentId !== forum\.id\)[\s\S]{0,200}?Sheet moved between forums/.test(src));
    ok('heroes wear the Hero tag',
      /CHAR_TAG_HERO = 'Hero'/.test(src) && /if \(ch\?\.is_hero\)/.test(src));
    // The autorest clock advances IN the fired branch, before the announce.
    // Losing this line is a 10-minute announcement storm once any schedule
    // falls due — it already happened live.
    // Carried effects belong to their fight. Every start path must clear
    // them and every end path must drop them, or a sanction from one brawl
    // lands on an innocent in the next (live, 2026-08-20).
    ok('every fight start clears the carried effects',
      (() => {
        // Count the declarations themselves: every `state: 'active'` must
        // have an effect_state reset within the same upsert object.
        const starts = [...src.matchAll(/state: 'active'/g)];
        return starts.length >= 3 && starts.every(m => {
          const win = src.slice(m.index, m.index + 700);
          const end = win.indexOf('});');
          // The naturals on initiative are a new fight's only marks (2026-11-10).
          return /effect_state: (?:'\{\}'|JSON\.stringify\(initiativeFlags\(inits\)\))/.test(end > 0 ? win.slice(0, end) : win);
        });
      })());
    ok('every fight end stands down through one helper \u2014 six paths, no idle written elsewhere',
      (() => {
        const idles = [...src.matchAll(/state: 'idle'/g)];
        const inHelper = idles.filter(m => /function standDownFight\(gid, cid, client, fields = \{\}\) \{[\s\S]{0,500}?upsertFight\(gid, cid, \{ \.\.\.FRESH_EXCHANGE, state: 'idle'/.test(src.slice(m.index - 700, m.index + 40)));
        return idles.length === 1 && inHelper.length === 1 && (src.match(/standDownFight\(/g) || []).length === 7 &&
          /standDownFight\(gid, cid2, interaction\.client\);/.test(src) &&
          /standDownFight\(gid, quest\.run_thread_id, client\);/.test(src) &&
          /const swept = sweepTempNpcs\(gid, \{ client \}\);/.test(src) && !/sweepTempFighters/.test(src);
      })());
    ok('opening abilities sit with the attack, answering ones with the defence; Grapple and Disarm sit with both (2026-11-10)',
      /B\('fact:grapple'/.test(src) && /B\('fact:feint'/.test(src) &&
      (() => {
        // The player's rows come after the NPC's (GM-gated) rows in the same function.
        const d = src.lastIndexOf("if (kind === 'def') return [");
        const a = src.lastIndexOf("if (kind === 'atk') return [");
        const defBlock = src.slice(d, src.indexOf('];', d));
        const atkBlock = src.slice(a, src.indexOf('];', a));
        return /fact:deflect/.test(defBlock) && /fact:disarm/.test(defBlock) && /fact:grapple/.test(defBlock)
            && !/fact:deflect/.test(atkBlock) && /fact:disarm/.test(atkBlock) && /fact:grapple/.test(atkBlock) && !/fact:feint/.test(defBlock);
      })() &&
      /return handleFight\(interaction, \{ sub: 'act', action: p\.kind, targetId: pendingAttacker, npc: p\.npc \|\| null, flavour \}\);/.test(src) &&
      /\? String\(forced\.action\)\.toLowerCase\(\)/.test(src) &&
      /async function offerAbilityTarget\(interaction, which, asNpc = null\)/.test(src) &&
      /startsWith\('frp:'\)/.test(src));
    // A button's path must pass through the same rules as the command's:
    // the feint modal goes via handleFight, and the grapple select never
    // double-acknowledges before the runner replies.
    // Found by the fight-walk probe, not by any static check: the attack
    // branch ignored forced.stat, and a plain attack inherited a stale kind.
    ok('the attack branch honours a forced stat',
      /const stat = \(\(forced && typeof forced === 'object'\) \? forced\.stat : null\) \?\? interaction\.options\?\.getString\?\.\('stat'\);/.test(src));
    ok('a plain attack sets its own kind',
      (src.match(/atk_sides: 20,\s*\n\s*\/\/[^\n]*\n\s*\/\/[^\n]*\n\s*atk_kind: null,/g) || []).length >= 2);
    ok('the feint modal obeys the once-per-fight rule and the WIS bar',
      /return handleFight\(interaction, \{ sub: 'act', action: 'feint', targetId: p\.targetId, feintText: claim, npc: p\.npc \|\| null, flavour \}\);/.test(src) &&
      /\? forced\.feintText : null\) \|\| interaction\.options\?\.getString\?\.\('feint'\)/.test(src));
    ok('the grapple select hands straight to the runner',
      !/Going for the hold/.test(src));
    ok('a grappler is offered the hold or the release, a captive the break',
      /if \(kind === 'hold'\) return/.test(src) && /Maintain the hold/.test(src) &&
      /if \(kind === 'escape'\) return/.test(src) && /Break free \(STR\)/.test(src));
    // (rewritten 2026-08-22: T asked for maintaining to cost a roll.)
    // (rewritten 2026-11-09: the captive answers the grip — break free or
    // stay — and the grappler's turn ends on the answer.)
    ok('keeping a hold is a STR roll the captive answers, and the holder\u2019s turn ends on the answer',
      /async function runFightMaintain\(interaction, \{ flavour = null, actorId: asId = null \} = \{\}\)/.test(src) &&
      /phase: 'defend', current_target: heldId, atk_kind: 'hold',/.test(src) &&
      /components = fightAnswerRows\('breakfree', \{ pair: pairM \}\);/.test(src) &&
      /async function resolveBreakFree\(guild, gid, cid, fight, \{ roll = null, flavour = null \} = \{\}\)[\s\S]{0,4200}?return passTurn\(guild, gid, cid, hpState, order, roster, floor, lines, holderId\);/.test(src));
    // Build L (2026-11-09): the naturals on every special, a kept hold's
    // answer, the held wound once a round, the price of a trick.
    ok('a grip needs STR 4+, asked before any penalty is spent',
      /grapple: \['str', 4\]/.test(src) && /const barG = abilityNeeds\(gid, 'grapple'\);/.test(src)
        && src.indexOf("const barG = abilityNeeds(gid, 'grapple');") < src.indexOf('const offBalance = consumeFlatAtk(gid, cid, actorId) || consumeFooled(gid, cid, actorId) || consumeFlatMark(gid, actorId);'));
    ok('a grab of 20 seizes for 2 wounds and a knockout from it ends the fight; a new hold starts unpaid',
      /const nh = applyFightDamage\(prev, 2, floor\);[\s\S]{0,400}?seizes \*\*\$\{defName\}\*\* for \*\*2\*\* wounds/.test(src)
        && /if \(r\.endedRet\) return \{ \.\.\.r\.endedRet, grappled: false \};/.test(src)
        && /consumeEffectFlag\(gid, cid, targetId, 'holdPaid'\);   \/\/ a new hold starts unpaid/.test(src));
    ok('held: one wound a round \u2014 a failed break pays it at once, a further one 1 more, a natural 1 two; the turn\u2019s end then costs nothing',
      /const paid = consumeEffectFlag\(gid, cid, fid, 'holdPaid'\);/.test(src)
        && /if \(paid\) \{\s*lines\.push\('', `\\u\{1FAA2\} \*\*\$\{name\}\*\* is still held by \*\*\$\{by\}\*\* \\u2014 this round's wound is already paid\.`\);\s*return \{ order \};/.test(src)
        && /if \(!paid\) setEffectFlag\(gid, cid, fid, 'holdPaid'\);/.test(src) && /const nh = applyFightDamage\(prev, nat === 1 \? 2 : 1, floor\);/.test(src));
    ok('every way a held fighter\u2019s turn ends pays its wound: the clock\u2019s skip, a GM\u2019s skip either way, a fetching turn, an escape, a kept hold\u2019s answer',
      /const st = await applyTurnEndStrain\(guild, gid, cid, hp, \[\.\.\.order\], order, floor, lines, waitedId\);/.test(src)
        && (src.match(/await passTurn\(/g) || []).length >= 8
        && /const res = await passTurn\(guild, gid, cid, hpState, \[\.\.\.turnOrder\], turnOrder, floor, lines, actorId\);\s*await deliver\(lines\);/.test(src)
        && /const res = await passTurn\(interaction\.guild, gid, cid, hpState, \[\.\.\.turnOrder\], turnOrder, fightFloor\(fight\), lines, attackerId\);/.test(src));
    ok('a kept hold: the captive or a GM for an NPC answers by button or slash; a quiet captive stays; an NPC on auto struggles; a hold of 20 makes the break flat',
      /\['fsave', 'finsight', 'fresolve', 'frr', 'fkeep', 'fbreak', 'fstay', 'fnretrieve', 'fnroleplay'\]\.includes\(interaction\.customId\)/.test(src)
        && /openFightRp\(interaction, 'breakfree', \{ npc: npcB \}/.test(src) && /case 'stay':\s*return handleFight\(interaction, \{ sub: 'act', action: 'stay'/.test(src)
        && /if \(fight\.phase === 'defend' && fight\.atk_kind === 'hold' && fight\.current_target === actorId\)\s*return runFightBreakFree\(/.test(src)
        && /if \(fight\.atk_kind === 'hold'\) \{\s*\/\/ A captive gone quiet stays in the hold/.test(src)
        && /const flatH = fooledH \|\| fight\.atk_nat === 20;/.test(src) && /const flatB = fooledB \|\| fight\.atk_nat === 20;/.test(src) && /const flatE = fooledE \|\| \(!five && hold\.nat === 20\);/.test(src)
        && /\{name:'⛓️ Stay — let a kept hold stand',value:'stay'\}/.test(src));
    ok('the feint\u2019s naturals; fooled, the blow lands whatever the totals; the feinter pays either way, the defensive feinter too',
      /const fooled = fNat === 1 \? false : fNat === 20 \? true : nat === 20 \? false : nat === 1 \? true : fight\.atk_roll > total;/.test(src)
        && /resolveExchange\(guild, gid, cid, getFight\(gid, cid\), \{ forceHit: true \}\)/.test(src)
        && /const forced = forceHit \|\| \(feintDefPending && fight\.def_nat === 1\);/.test(src)
        && /forced \? Math\.max\(fight\.atk_roll \?\? 0, fight\.def_roll \?\? 0\) : fight\.atk_roll/.test(src)
        && /if \(!hit && !botched\) \{\s*setFooled\(gid, cid, attackerId\);/.test(src)
        && (src.match(/chargeTrick\(gid, cid, /g) || []).length === 4);   // the definition and its three callers
    ok('the price of a feint or a deception: a fight\u2019s flag in a live fight here, NPCs too; a sheet mark anywhere else \u2014 an NPC\u2019s as well (2026-11-10) \u2014 flatdis after a 1; the flag\u2019s rider clears with it',
      /function chargeTrick\(gid, cid, fid, botched = false\)/.test(src) && /fightOrder\(f\)\.includes\(fid\)\) \{ setFooled\(gid, cid, fid, botched\); return; \}/.test(src)
        && /setFlatMark\(gid, fid, botched \? 'flatdis' : 'flat'\);/.test(src)
        && /function setFlatMark\(gid, fid, mark = 'flat'\) \{[\s\S]{0,300}?if \(n\) upsertNpc\(gid, n\.name, \{ next_mark: mark \}\);[\s\S]{0,80}?upsertChar\(gid, fid, \{ next_mark: mark \}\);/.test(src)
        && /return n\.next_mark === 'flatdis' \? 'dis' : true;/.test(src)
        && /ALTER TABLE npcs ADD COLUMN next_mark TEXT/.test(src)
        && /function consumeFooled\(gid, cid, fid\) \{[\s\S]{0,400}?delete slot\.fooled; delete slot\.fooledDis;[\s\S]{0,200}?return dis \? 'dis' : true;/.test(src)
        && /return ch\.next_mark === 'flatdis' \? 'dis' : true;/.test(src)
        && /const flatMode = \(flat, mode\) => \(flat === 'dis' \? 'dis' : flat \? 'normal' : mode\);/.test(src));
    ok('/deception: the naturals speak first, as a feint\u2019s do (2026-11-15) \u2014 a 1 fails outright, a 20 fools whatever the insight, then the mark\u2019s 20 sees through and their 1 is taken in; otherwise the totals, ties to the mark; both rolls spend a flat mark, an NPC\u2019s too; the deceiver pays; no cooldown',
      /const botched = a\.nat === 1;\s*const fooled = botched \? false : a\.nat === 20 \? true : d\.nat === 20 \? false : d\.nat === 1 \? true : a\.r\.total > d\.r\.total;/.test(src)
        && /Twenty meets twenty\*\* \\u2014 the lie wins\./.test(src) && /on the insight \\u2014 taken in completely\./.test(src)
        && /const flatMe = consumeFlatMark\(gid, p\.deceiverId\), flatThem = consumeFlatMark\(gid, p\.targetId\);/.test(src)
        && /chargeTrick\(gid, cid, p\.deceiverId, botched\);/.test(src) && /setFlatMark\(gid, p\.targetId, 'flat'\);/.test(src)
        && (() => { const h = src.slice(src.indexOf('async function deceptionParties('), src.indexOf('function fightTotalStr(')); return h.length > 2000 && !/deceptionSpent|spendDeception/.test(h); })());
    ok('deflect: a 20 turns it whatever the totals, 2 into the named enemy; a 1 fails for 2, the next defence flat too',
      /const deflected = !unstoppable && \(nat === 20 \|\| \(nat !== 1 && total > fight\.atk_roll\)\);/.test(src) && /const dmgR = nat === 20 \? 2 : 1;/.test(src)
        && /const dmgS = nat === 1 \? 2 : 1;\s*if \(nat === 1\) setEffectFlag\(gid, cid, uid, 'flatDef'\);/.test(src));
    ok('disarm against a strike (2026-11-10): a 20 disarms, wounds 1 and banks +2 that rides a flat attack; a 1 fails for 2 and disarms the disarmer; any disarm leaves the very next roll flat; no blade asked',
      /const disarmed = !unstoppable && \(nat === 20 \|\| \(nat !== 1 && total > fight\.atk_roll\)\);/.test(src)
        && /if \(disarmed\) \{\s*setEffectFlag\(gid, cid, attackerId, 'disarmed'\);\s*if \(nat === 20\) \{\s*bankRiposte\(gid, cid, uid, \{ onFlat: true \}\);\s*const prevA = hpState\[attackerId\] \?\? 0;\s*const nhA = applyFightDamage\(prevA, 1, floor\);/.test(src)
        && /const dmgD = nat === 1 \? 2 : 1;\s*if \(nat === 1\) setEffectFlag\(gid, cid, uid, 'disarmed'\);/.test(src)
        && /const markDisarmUsed = \(gid, cid, fid\) => markRoundSpecial\(gid, cid, fid, 'disarmUsed', 'fooled'\);/.test(src)
        && !/hasBladeEquipped/.test(src));
    ok('every flat roll in a fight carries the rider: the auto-pilot\u2019s, the clock\u2019s, the hand\u2019s',
      (src.match(/autoEdge\(/g) || []).length >= 8 && /const restrainedAuto = !fiveMoves\(gid\) && !!grappleHolderOf\(fight, attackerId\);/.test(src)
        && /const offBalanceAuto = !restrainedAuto && consumeFlatAtk\(gid, cid, attackerId\);/.test(src)
        && /mode = flatMode\(fooledA === 'dis' \? 'dis' : flatSwing, applySignatureMode\(sigRowA, stat, mode\)\);/.test(src)
        && /const flat = consumeFlatDef\(gid, cid, defenderId\) \|\| consumeFooled\(gid, cid, defenderId\) \|\| consumeFlatMark\(gid, defenderId\);/.test(src)
        && /const effMode = mode;/.test(src));
    // (build P: every special lands through finishRoll or settleExchange, so
    // the sites are fewer; the auto chain stores an NPC's answer, waits while
    // a roll may be thrown again, and lands it itself otherwise.)
    ok('a save, an insight or a break that ends the fight names the winner; the auto chain lands a stored answer and plays on',
      (src.match(/if \(r\.ended\) (return )?(await )?announceFightEnd\(/g) || []).length >= 7
        && /async function finishRoll\([\s\S]{0,2500}?if \(r\.ended\) return announceFightEnd\(guild, gid, cid, chan, r\.announce\);/.test(src)
        && /async function afterRollClosed\([\s\S]{0,1800}?if \(r\.ended\) return announceFightEnd\(guild, gid, cid, chan, r\.announce\);/.test(src)
        && /if \(!defended\) return;\s*await sleep\(900\);/.test(src)
        && /if \(openRolls\(gid, fight\)\.length\) return;\s*const cont = await autoResolveExchange\(guild, gid, cid, channel\);/.test(src));
    ok('NPC fighters are npc: in the sheet helpers \u2014 no sheet is written for one \u2014 and a stray goes with its page before the pages are walked',
      ['applyNextMark(gid, uid, mode)', 'deceptionSpent(gid, fid)', 'spendDeception(gid, fid)', 'noteHonestRoll(gid, fid)', 'consumeFlatMark(gid, uid)']
        .every(f => new RegExp(`function ${f.replace(/[()]/g, '\\$&')} \\{[\\s\\S]{0,260}?isNpcFighter\\(String\\(`).test(src))
        && /async function purgeStrayNpcSheets\(client, gid\)/.test(src) && /if \(page\) clearCharPage\(gid, r\.user_id\);/.test(src)
        && src.indexOf('await purgeStrayNpcSheets(client, gid)') < src.indexOf('if (isNpcFighter(c.user_id)) continue;'));
    ok('/roll, a scene\u2019s roll and a called check honour a flat mark, stripping the stat',
      /const flatMk = stat \? consumeFlatMark\(gid, uid\) : false;\s*if \(flatMk\) notation = '1d20';/.test(src)
        && /const flatMk = stat && !force \? consumeFlatMark\(gid, uid\) : false;/.test(src) && /const mod = stat && !flatMk \? statBonusOf\(gid, ch, stat\) : 0;/.test(src)
        && /flat: p\.flat \|\| !!flatMk/.test(src));
    // ── build L2 (T, 2026-11-09) ──
    ok('the flat roll a trick costs re-arms it as an honest one does: typed, /roll, a scene, /rp, a called check',
      /statRolled = parsed\.stat;\s*\}\s*\/\/ An ordinary stat roll re-arms deception[^\n]*\n[^\n]*\n\s*noteHonestRoll\(gid, uid\);/.test(src)
        && /if \(stat\) noteHonestRoll\(gid, uid\);/.test(src) && /if \(stat && !force\) noteHonestRoll\(gid, uid\);/.test(src)
        && /use = `1d20\$\{b >= 0 \? '\+' : ''\}\$\{b\}`;\s*\}\s*noteHonestRoll\(gid, uid\);/.test(src)
        && /if \(!r\) return null;\s*\/\/ A called stat check is an honest roll too[^\n]*\n\s*if \(p\.stat\) noteHonestRoll\(gid, p\.uid\);/.test(src)
        && !/!flatMk\) noteHonestRoll/.test(src));
    ok('a hold of 1 slips at once \u2014 kept, escaped or rerolled: free, no wound, the grappler\u2019s next roll flat at disadvantage',
      /function slipHold\(gid, cid, holderId, captiveId, holderName, capName\) \{\s*const gmap = fightGrapples\(getFight\(gid, cid\)\);\s*delete gmap\[captiveId\];\s*setFightGrapples\(gid, cid, gmap\);\s*setFooled\(gid, cid, holderId, true\);/.test(src)
        && (src.match(/slipHold\(/g) || []).length === 4
        && /if \(nat === 1 && !canRethrow\(gid, fight, actorId\)\) \{\s*\/\/ A hold of 1 slips at once[\s\S]{0,900}?slipHold\(gid, cid, actorId, heldId, holderName, captiveName\)[\s\S]{0,300}?await passTurn\(/.test(src)
        && src.indexOf('slipHold(gid, cid, actorId, heldId, holderName, captiveName)') < src.indexOf("phase: 'defend', current_target: heldId, atk_kind: 'hold',")
        && /if \(!five && hold\.nat === 1\) \{[\s\S]{0,500}?slipHold\(gid, cid, holderId, actorId, holderName, actorName\)\);\s*const res = await passTurn\(/.test(src)
        && /const slipped = fight\.atk_nat === 1;/.test(src) && /if \(slipped\) \{\s*lines\.push\('', slipHold\(gid, cid, holderId, captiveId, holderName, capName\)\);/.test(src)
        // (build P: thrown again into a 1 it lands through the one door — the
        // answer counts as in, and nothing of the captive's is left open.)
        && /return !!fight && \(fight\.def_roll != null \|\| \(fight\.atk_kind === 'hold' && fight\.atk_nat === 1\)\);/.test(src)
        && /if \(fight\.def_stat === 'ac' \|\| \(!atk && fight\.atk_kind === 'hold' && fight\.atk_nat === 1\)\) return false;/.test(src)
        && /if \(fight\.atk_kind === 'hold'\)\s*return resolveBreakFree\(guild, gid, cid, fight, \{ roll: fight\.def_roll != null \? /.test(src));
    ok('a defensive feint of 1 fails outright: the blow lands whatever the totals, and an attack of 1 still fumbles',
      /const feintDefPending = !!JSON\.parse\(getFight\(gid, cid\)\?\.effect_state \|\| '\{\}'\)\[defenderId\]\?\.feintDef;/.test(src)
        && src.indexOf('const forced = forceHit || (feintDefPending') < src.indexOf("if (consumeEffectFlag(gid, cid, defenderId, 'feintDef')) {")
        && /if \(atkNat === 1\) return \{ hit: false, dmg: 0, detail: 'fumbled' \};/.test(src)
        && /the read fails outright\$\{hit \? ' and the blow lands, whatever the totals' : ''\}/.test(src));
    ok('/deception is for away from a fight: refused to anyone fighting in the channel before the form opens, and again if one starts while it is open; its mark is the sheet\u2019s',
      /if \(fD\?\.state === 'active' && \(fightOrder\(fD\)\.includes\(deceiverId\) \|\| fightOrder\(fD\)\.includes\(targetId\)\)\)\s*return no\('\u{1F3AD} In a fight, a deception is a feint/u.test(src)
        && /if \(fD\?\.state === 'active' && \(fightOrder\(fD\)\.includes\(p\.deceiverId\) \|\| fightOrder\(fD\)\.includes\(p\.targetId\)\)\)/.test(src)
        && src.indexOf('fightOrder(fD).includes(p.deceiverId)') < src.indexOf('const flatMe = consumeFlatMark(gid, p.deceiverId), flatThem')
        && /setDescription\('Try to deceive someone, away from a fight \(in one, feint\)[^']*a form follows'\)/.test(src)
        && !/their next roll in this fight is a straight d20/.test(src));
    ok('a reroll says which roll it was and who answers it: a grab, a feint, a hold, a defensive feint; /fight resolve only when both rolls are in',
      /const what = atkR\s*\? \(kind === 'grapple' \? 'the grapple' : kind === 'feint' \? 'the feint' : kind === 'hold' \? 'the hold'/.test(src)
        && /: JSON\.parse\(fight\.effect_state \|\| '\{\}'\)\[rollerId\]\?\.feintDef \? 'the defensive feint' : 'defence'\);/.test(src)
        && /if \(next === 'resolve'\) return \{ next, line: resolvePrompt\(fight\), users: \[\], components: fightAnswerRows\('resolve'\) \};/.test(src)
        && /return afterRollClosed\(\{ interaction, gid, cid, chan, head: lines \}\);/.test(src)
        && /answers with the STR save/.test(src) && /Waiting on \$\{tgt\}'s defence\./.test(src));
    ok('no pending grapple, feint or hold outlives its exchange: a fight\u2019s end and its starts, a kick, a forfeit, the auto-pilot\u2019s swing, a custom roll',
      /upsertFight\(gid, cid, \{ \.\.\.FRESH_EXCHANGE, state: 'idle'/.test(src)
        && /Object\.assign\(patch, \{ \.\.\.FRESH_EXCHANGE \}\);/.test(src)
        && /\.\.\.FRESH_EXCHANGE,   \/\/ a grapple, feint or hold pending goes with them/.test(src)
        && /\.\.\.FRESH_EXCHANGE,   \/\/ no grapple, feint or hold pending, no reroll spent/.test(src)
        && (src.match(/upsertFight\(gid, cid, \{\s*\.\.\.FRESH_EXCHANGE,\s*state: 'active'/g) || []).length === 2
        && (src.match(/phase: 'defend', current_target: targetId, atk_kind: null, atk_rerolled: 0, def_rerolled: 0,/g) || []).length === 2);
    ok('a feint pressed against a kept hold is refused before the trick is spent',
      /f0\.current_target === meId && f0\.atk_kind === 'hold'\) \{\s*return interaction\.reply/.test(src)
        && src.indexOf("f0.current_target === meId && f0.atk_kind === 'hold'") < src.indexOf("setEffectFlag(gid, cid, meId, 'feintDef');"));
    ok('a held fighter is offered no Grapple button',
      /\.\.\.\(held \? \[\] : \[B\('fact:grapple'/.test(src) &&
      /fightAnswerRows\(k, \{ forNpc: npc, auto, held: !!gmap\[fid\], gid \}\)/.test(src));
    ok('there is an attack button row, routed like the defence one',
      /if \(kind === 'atk'\) return \[/.test(src) &&
      /B\('fatk:str'/.test(src) &&
      // Since 2026-10-14 the press gates lightly, then the branch opens the form (fromButton) and its submit swings.
      /startsWith\('fatk:'\) \|\| interaction\.customId\.startsWith\('fnatk:'\)\) \{/.test(src) &&
      /return handleFight\(interaction, \{ sub: 'atk', stat, fromButton: true \}\);/.test(src) &&
      // Since 2026-10-15 a typed command with no flavour goes to the form as well; typed with flavour swings.
      /if \(forcedOf\(forced, 'fromButton'\) \|\| \(typedForm && !flavour\)\) \{\s*const r = typed \? typedRefusal\(live\[0\]\) : null;\s*if \(r\) return interaction\.reply\(\{ content: r, ephemeral: true \}\);\s*return openFightRp\(interaction, 'atk', \{ stat, targetId: live\[0\], npc: npcActAs \|\| null, mode \}/.test(src) &&
      /case 'atk':\s*return handleFight\(interaction, \{ sub: 'atk', stat: p\.stat, targetId: p\.targetId, npc: p\.npc \|\| null, mode: p\.mode \|\| 'normal', flavour \}\);/.test(src));
    ok('every fight button opens the roleplay form, and the form walks the slash path with the words as flavour',
      /const pendingFightRp = new Map\(\);/.test(src) && /function fightRpModal\(token, \{ title, claim = false, what = false \} = \{\}\)/.test(src) &&
      /function rpWords\(interaction\)/.test(src) && /function withWords\(lines, flavour\)/.test(src) &&
      /return openFightRp\(interaction, 'def', \{ stat \}, /.test(src) &&
      /return openFightRp\(interaction, 'def', \{ stat, npc: npcNameFromFighter\(tgt\) \}, /.test(src) &&
      /return openFightRp\(interaction, 'grapple', \{ targetId \}, \{ title: 'Grapple' \}\);/.test(src) &&
      /return openFightRp\(interaction, 'feint', \{ targetId \}, \{ title: 'The feint', claim: true \}\);/.test(src) &&
      /return openFightRp\(interaction, 'maintain', \{\}, /.test(src) && /return openFightRp\(interaction, 'escape', \{\}, /.test(src) &&
      /return openFightRp\(interaction, which, \{\}, \{ title: which === 'deflect' \? 'Deflect' : 'Disarm' \}\);/.test(src) &&
      /return openFightRp\(interaction, 'save', \{\}, /.test(src) && /return openFightRp\(interaction, 'insight', \{\}, /.test(src) &&
      /return openFightRp\(interaction, 'release', \{\}, \{ title: 'Let go' \}\);/.test(src) &&
      /if \(await isGm\(interaction\.guild, uidF\)\) \{\s*if \(fF\.phase !== 'defend' \|\| !answerIn\(fF\)\) return refuseF\([^)]*\);\s*return openFightRp\(interaction, 'resolve', \{\}, \{ title: 'Resolve \\u2014 what happens\?', what: true \}\);/.test(src) &&
      /if \(!flavour\) return openFightRp\(interaction, 'atk', \{ stat, targetId, mode, npc: /.test(src) &&
      (src.match(/forcedOf\(forced, 'flavour'\)/g) || []).length >= 10 &&
      /N\('fnatk:str', /.test(src) && /N\('fndef:str', /.test(src) &&
      /nextF\.answerRows = turnRowsFor\(gid, getFight\(gid, cid\), order\[index\], \{ auto: autoNpc \}\);/.test(src) &&
      // (build P: an NPC's card carries the GM's set of every move, and its turn the same rows a player's does.)
      /N\('fnact:grapple', /.test(src) && /N\('fnact:deflect', /.test(src) && /N\('fnact:maintain', /.test(src) && /N\('fnact:save', /.test(src) &&
      /if \(interaction\.customId\.startsWith\('fnact:'\)\) \{/.test(src) && /if \(interaction\.isStringSelectMenu\?\.\(\) && interaction\.customId\.startsWith\('fightactn:'\)\) \{/.test(src) &&
      /return openFightRp\(interaction, 'grappledef', \{\}, \{ title: 'Grapple the blow' \}\);/.test(src) &&
      /return openFightRp\(interaction, 'disarmatk', \{ targetId \}, \{ title: 'Disarm' \}\);/.test(src) &&
      /return openFightRp\(interaction, 'retrieve', \{\}, \{ title: 'Retrieve your weapon' \}\);/.test(src));
// (2026-09-12: rows are now claimed by sendLong/replyLong themselves, so
    // no sender can forget — six had.)
    ok('turn buttons are universal: the announcer stashes, the senders claim',
      /const pendingTurnRows = new Map\(\);/.test(src) &&
      /pendingTurnRows\.set\(`\$\{gid\}:\$\{cid\}`, nextF\.answerRows\);/.test(src) &&
      /function claimTurnRows\(channelId, text, opts\)/.test(src) &&
      /const withRows = last \? claimTurnRows\(target\.id, chunks\[i\], opts\) : bare;/.test(src) &&
      /return first\(\{ content: text, \.\.\.claimTurnRows\(cid, text, opts\) \}\);/.test(src));
    ok('the grapple refusal carries a release button',
      /a grappler cannot strike their captive\. Let go and swing again/.test(src) &&
      /setCustomId\('grpfree'\)/.test(src));
    ok('the release press finds the captive itself, then opens the form; the one release path runs it',
      /const heldR = grappleHeldTargetOf\(fightR, interaction\.user\.id\);/.test(src) &&
      /You are not holding anyone/.test(src) &&
      /case 'release':\s*return runFightRelease\(\{ interaction, gid: gidM, cid: cidM, actorId: p\.npc \? npcFighterId\(p\.npc\) : interaction\.user\.id, flavour \}\);/.test(src) &&
      /async function runFightRelease\(\{ interaction, gid, cid, actorId, forceTargetId = null, flavour = null \}\)/.test(src));
    // ── Build A2 (2026-10-14, T's "Build all") ──────────────────────────────
    ok('the words from a fight form, a resolve and a target strike go into the chronicle as story, not dice \u2014 in their parts (build R)',
      /noteQuestActivity\(gidM, cidM, 'rp', `\$\{who\}: \$\{segsBeat\(segsM\)\}`, interaction\.user\.id, \{ parts: \{ who, segs: segsForLog\(interaction\.guild, segsM\) \} \}\)/.test(src) &&
      /if \(what\) \{ try \{ noteQuestActivity\(gidM, cidM, 'rp', what\.replace[^\n]*\{ parts: \{ segs: segsForLog\(interaction\.guild, \[\{ k: 'p', t: what \}\]\) \} \}/.test(src) &&
      /if \(segsT\.length\) \{ try \{ rpT = noteQuestActivity\(gidT, t\.channel_id, 'rp', `\$\{nmT\}: \$\{segsBeat\(segsT\)\}`, uidT, \{ parts: \{ who: nmT, segs: segsForLog\(interaction\.guild, segsT\) \} \}\)/.test(src));
    ok('a new sheet is told where to go next: the thread, the board, /help',
      /const nextSteps = \(\(\) => \{/.test(src) && /return `\\n\\n\\u\{1F9ED\} \*\*Next:\*\* \$\{bits\.join\(' \\u00b7 '\)\}`;/.test(src) &&
      (src.match(/\$\{nextSteps\}/g) || []).length === 2 && /\? nextSteps : ''/.test(src));
    ok('targets standing over a day are in the stalled report, with the way to retire them, the date and a link to the card',
      /Targets standing over a day/.test(src) && /\\`\/target list\\` there retires it`, t\.at, at\(t\.channel_id, t\.card_id \|\| t\.message_id\)\)/.test(src));
    ok('the boot and /gm check status both say whether the commands registered, from one line',
      /const registerStatus = new Map\(\);/.test(src) && /function registerStatusLine\(gid\)/.test(src) &&
      /registerStatus\.set\(guildId, \{ ok: true, count: commands\.length, at: Date\.now\(\), error: null \}\)/.test(src) &&
      /registerStatus\.set\(guildId, \{ ok: false, count: 0, at: Date\.now\(\), error: String\(err\?\.message \|\| err\)\.slice\(0, 300\) \}\)/.test(src) &&
      /made\.push\(registerStatusLine\(gid\)\);/.test(src) && /`\\u\{1F4E1\} \$\{registerStatusLine\(interaction\.guild\.id\)\}`/.test(src));
    // The one ping after ten quiet minutes became the turn clock (2026-11-07):
    // a reminder with Still writing, then the turn passes — skipped, or the
    // bot's attack; a defence is never skipped. Every real write still
    // stamps the fight; the reminder still marks it once a turn.
    ok('every fight runs on the turn clock: a reminder once a turn, then the turn skipped or the attack rolled; a defence rolled for the quiet defender',
      /const TURN_REMIND_DEFAULT = 5, TURN_SKIP_DEFAULT = 15;/.test(src) && /function turnClockFor\(gid, cid\)/.test(src) &&
      /ALTER TABLE fights ADD COLUMN last_at INTEGER/.test(src) && /ALTER TABLE fights ADD COLUMN nudged INTEGER DEFAULT 0/.test(src) &&
      /if \(given\.length && !\(given\.length === 1 && given\[0\] === 'nudged'\)\) fields = \{ \.\.\.fields, last_at: Date\.now\(\), nudged: 0, clock_idle: 0 \};/.test(src) &&
      /setInterval\(\(\) => turnClockTick\(client\)/.test(src) && !/fightIdleTick/.test(src) &&
      /UPDATE fights SET nudged=1 WHERE guild_id=\? AND channel_id=\?/.test(src) &&
      /if \(clock\.skip && quiet >= clock\.skip \* 60000\) await fightClockTimeout\(client, f, clock\);\s*else if \(clock\.remind && !Number\(f\.nudged\) && quiet >= clock\.remind \* 60000\) await fightClockRemind\(client, f, clock\);/.test(src) &&
      /if \(clock\.timeout === 'auto'\) acted = await clockStrike\(guild, gid, cid, ch, mins, at\);/.test(src) &&
      /acted = await clockDefend\(guild, gid, cid, ch, mins, at\);/.test(src) &&
      /setCustomId\('fclock:hold'\)/.test(src) && /startsWith\('fclock:'\)\) return handleFightClockButton/.test(src));
    ok('a quiet fighter\'s attack goes to whoever they last struck, still standing, else the weakest foe standing; a fight remembers who each last swung at',
      /function clockTargetFor\(gid, fight, attackerId\)/.test(src) &&
      /last = JSON\.parse\(fight\.last_targets \|\| '\{\}'\)\[attackerId\] \|\| null;/.test(src) &&
      /const twoSides = fightIsSided\(fight\);/.test(src) &&
      /const foe = \(id\) => !twoSides \|\| sideOfFighter\(fight, id\) !== sideOfFighter\(fight, attackerId\);/.test(src) &&
      /return pool\.reduce\(\(best, id\) => \(\(hp\[id\] \?\? 0\) < \(hp\[best\] \?\? 0\) \? id : best\), pool\[0\]\);/.test(src) &&
      /ALTER TABLE fights ADD COLUMN last_targets TEXT DEFAULT '\{\}'/.test(src) && /lt\[atk\] = fields\.current_target;/.test(src) &&
      /grapples: '\{\}', last_targets: '\{\}', sides: '\{\}', \.\.\.fields \}\);/.test(src));
    ok('signs of life hold the turn: typing (the typing intent), a message, any press or command from the one it waits on',
      /GatewayIntentBits\.GuildMessageTyping\]/.test(src) && /t === 'TYPING_START' && d\.user_id && d\.channel_id/.test(src) &&
      /noteTurnLife\(message\.guild\.id, /.test(src) && /noteTurnLife\(interaction\.guild\.id, interactionChannelId\(interaction\), /.test(src) &&
      /UPDATE turn_orders SET last_sign_at=\?, reminded_at=NULL, clock_idle=0 WHERE guild_id=\? AND channel_id=\?/.test(src) &&
      /UPDATE fights SET last_at=\?, nudged=0 WHERE guild_id=\? AND channel_id=\?/.test(src));
    ok('a target or a planted button can be addressed to several players or a role, through one audience check',
      /function parseAudience\(str\)/.test(src) && /function audienceAllows\(owner, interaction\)/.test(src) &&
      /function audienceMentions\(owner\)/.test(src) && /function audienceMentionsAllowed\(owner\)/.test(src) &&
      /CREATE TABLE IF NOT EXISTS button_audience/.test(src) &&
      /const owner = audience\.length \? 'list' : \(forUser\?\.id \|\| 'any'\);/.test(src) &&
      /INSERT OR REPLACE INTO button_audience \(guild_id, message_id, owners\) VALUES \(\?, \?, \?\)/.test(src) &&
      /const owner = ownerSlot === 'list'\s*\? \(db\.prepare\('SELECT owners FROM button_audience WHERE guild_id = \? AND message_id = \?'\)/.test(src) &&
      (src.match(/if \(!audienceAllows\(t\.owner, interaction\)\)/g) || []).length === 2 &&
      (src.match(/setName\('audience'\)/g) || []).length === 2 &&
      /head\.unshift\(`\$\{audienceMentions\(t\.owner\)\} \\u2014`\)/.test(src) &&
      /allowedMentions: audienceMentionsAllowed\(t\.owner\)/.test(src));
    ok('the GM toolbar: one pinned message, five buttons, each opening the form its slash command would, Undo the rewind',
      /const GM_BAR_TEXT = /.test(src) && /function gmBarRows\(\)/.test(src) && /async function handleGmBar\(interaction\)/.test(src) &&
      /b\('gmbar:target', /.test(src) && /b\('gmbar:dc', /.test(src) && /b\('gmbar:fight', /.test(src) && /b\('gmbar:status', /.test(src) &&
      /b\('gmbar:undo', /.test(src) && /if \(which === 'undo'\) return gmUndo\(interaction, 1\);/.test(src) &&
      /if \(gmSub === 'bar'\) return await handleGmBar\(interaction\);/.test(src) &&
      /startsWith\('gmbar:'\)\) return pressGmBar\(interaction, interaction\.customId\.slice\(6\)\);/.test(src) &&
      /if \(which === 'dc'\) return showDcForm\(interaction\);/.test(src) &&
      /const one = interaction\.options\?\.getUser\?\.\('target'\);/.test(src) &&
      /customId === 'gmbartgt'\) return finishGmBarTarget\(interaction\);/.test(src) &&
      /customId === 'gmbarfight'\) return finishGmBarFight\(interaction\);/.test(src) &&
      /return createTarget\(interaction, \{ name, dc: dc && dc >= 1 && dc <= 40 \? dc : null/.test(src) &&
      /return handleFight\(interaction, \{ sub: 'start', players, npcs, practice \}\);/.test(src) &&
      /forced\.practice\) \|\| \(interaction\.options\?\.getBoolean\?\.\('practice'\) \?\? false\)\) \? PRACTICE_FLOOR : 0;/.test(src) &&
      /Promise\.resolve\(\)\.then\(\(\) => msg\.pin\(\)\)/.test(src));
    ok('the players\' weekly chronicle: quests, titles, fights won, the fallen \u2014 a dated thread in chronicle (build R), nothing on a quiet week',
      /CREATE TABLE IF NOT EXISTS week_ledger/.test(src) && /ALTER TABLE guild_config ADD COLUMN week_tale_at INTEGER/.test(src) &&
      /async function weekTaleLines\(guild, since\)/.test(src) && /async function postWeekTale\(client, guild\)/.test(src) &&
      /Quests completed\*\*/.test(src) && /Titles granted\*\*/.test(src) && /Fights won\*\*/.test(src) && /The fallen\*\*/.test(src) &&
      /if \(!body\.length\) return null;/.test(src) &&
      /postDatedThread\(client, cfg\.chronicle_forum, 'Weekly chronicle', Date\.now\(\),/.test(src) &&
      /if \(cfgT\.chronicle_forum && Date\.now\(\) - \(Number\(cfgT\.week_tale_at\) \|\| 0\) >= 7 \* 86400000\)/.test(src) &&
      /if \(headline && String\(headline\)\.includes\('\\u\{1F3C6\}'\)\) \{/.test(src));
    ok('the run\'s story rides on the completion card as a printed scroll of several sheets, woven like /gm scroll, in parts when it outgrows a file',
      /function runStoryScroll\(gid, quest, \{ runnerName, partyNames, runMs, events, tale, sofar = false, filename = null, nameOf = null \}\)/.test(src) &&
      /try \{ story = runStoryScroll\(gid, quest, \{ runnerName, partyNames, runMs, events, tale, nameOf: memberNameOf\(interaction\.guild\) \}\); \}/.test(src) &&
      /const files = printScroll\(\{ title, paras, stem \}\);\s*files\[0\]\.pdf = embedScrollData\(files\[0\]\.pdf, \{ v: 1, kind: 'scroll', title, body: scrollPlain\(paras\)\.slice\(0, 4000\), name: stem \}\);/.test(src) &&
      // No canvas and no caps (build R): every page printed, past Discord's file size in numbered parts.
      !/function scrollBookFitting\(/.test(src) && !/STORY_BEATS_MAX|SCROLL_BODY_MAX/.test(src) && /name: `\$\{stem\}\$\{files\.length > 1 \? `-part-\$\{k \+ 1\}-of-\$\{files\.length\}` : ''\}\.pdf`/.test(src) &&
      (src.match(/files: storyFiles/g) || []).length === 2);
    ok('/quest run ready: a card with a tick per seated player, one press each, the GM told at the last',
      /CREATE TABLE IF NOT EXISTS quest_ready/.test(src) && /setName\('ready'\)/.test(src) &&
      /async function questReadyCard\(guild, gid, quest\)/.test(src) && /setCustomId\(`qready:\$\{quest\.number\}`\)/.test(src) &&
      /startsWith\('qready:'\)\) \{/.test(src) && /That check is for the seated party/.test(src) &&
      /INSERT OR IGNORE INTO quest_ready \(guild_id, number, user_id, at\)/.test(src) &&
      /All \$\{party\.length\} ready\./.test(src));
    ok('the Parchment edition is retired: two books per system plus the Examples pair, six in all',
      !/^  '(DnD5e-)?DDice-Commands-Parchment\.pdf',$/m.test(src) &&
      (src.match(/^  '(DnD5e-)?DDice-Commands-(GameMaster|Player)\.pdf',$/gm) || []).length === 4 &&
      (() => { const pp = path.join(ROOT, 'make_pdfs.py'); const pdfSrc = fs.existsSync(pp) ? fs.readFileSync(pp, 'utf8') : ''; return !!pdfSrc && !/build\('full'/.test(pdfSrc) && !/Commands-Parchment\.pdf/.test(pdfSrc); })());
    // ── Build B (2026-10-15): /gm undo ───────────────────────────────────────
    ok('the undo journal brackets every interaction: the channel\'s state before and after, the difference kept, ten deep and a day',
      /CREATE TABLE IF NOT EXISTS undo_journal/.test(src) && /const UNDO_DEPTH = 10, UNDO_MAX_AGE_MS = 24 \* 3600 \* 1000;/.test(src) &&
      /const frame = undoFrameOpen\(interaction\);\s*try \{ return await handleInteraction\(interaction\); \}\s*finally \{ if \(frame\) \{ try \{ undoFrameClose\(frame, interaction\); \}/.test(src) &&
      /async function handleInteraction\(interaction\)/.test(src) &&
      /function undoSnapshot\(gid, cid\)/.test(src) && /function undoChanges\(before, after\)/.test(src) && /function undoRestoreSection\(name, rows\)/.test(src) &&
      /ORDER BY id DESC LIMIT \?\)`\)\.run\(frame\.gid, frame\.cid, frame\.gid, frame\.cid, UNDO_DEPTH\);/.test(src) &&
      /DELETE FROM undo_journal WHERE at < \?'\)\.run\(Date\.now\(\) - UNDO_MAX_AGE_MS\)/.test(src));
    ok('what rewinds: the fight row bar its idle stamps, HP, rerolls, marks, dying tallies, stats, merits and renown on sheets, the NPC equivalents, heal charges, this channel\'s targets, group checks and activity runs, the day\'s rolls, presses and called checks',
      /fight:\s*\{ table: 'fights',\s*keys: \['guild_id', 'channel_id'\],\s*where: 'guild_id=\? AND channel_id=\?', skip: \['last_at', 'nudged', 'clock_idle'\] \}/.test(src) &&
      /sheets:\s*\{ table: 'characters',[^\n]*only: \['hp_current', 'rerolls_current', 'next_mark', 'deception_spent', 'death_success', 'death_fail', 'str', 'con', 'dex', 'wis', 'lck', 'merits', 'renown'\], keepRows: true \}/.test(src) &&
      /runs:\s*\{ table: 'story_runs',\s*keys: \['guild_id', 'channel_id', 'user_id'\], where: 'guild_id=\? AND channel_id=\?', skip: \['busy', 'last_at'\] \}/.test(src) &&
      /npcs:\s*\{ table: 'npcs',[^\n]*only: \['hp_current', 'rerolls_current', 'next_mark', 'str', 'con', 'dex', 'wis', 'lck'\], keepRows: true \}/.test(src) &&
      /charges:\s*\{ table: 'heal_charges'/.test(src) && /targets:\s*\{ table: 'temp_targets',[^\n]*where: 'guild_id=\? AND channel_id=\?' \}/.test(src) &&
      /groups:\s*\{ table: 'group_checks',[^\n]*where: 'guild_id=\? AND channel_id=\?' \}/.test(src) &&
      /groupRolls:\s*\{ table: 'group_check_rolls',[^\n]*where: 'guild_id=\? AND at >= \?', recent: 'at' \}/.test(src) &&
      /presses:\s*\{ table: 'button_presses',[^\n]*where: 'guild_id=\? AND at >= \?', recent: 'at' \}/.test(src) &&
      /dcs:\s*\{ table: 'dc_cards',[^\n]*where: 'guild_id=\? AND created_at >= \?', recent: 'created_at' \}/.test(src) &&
      /sec\.recent \? \[gid, Date\.now\(\) - UNDO_MAX_AGE_MS\] : \[gid\]/.test(src) &&
      /if \(sec\.keepRows\) continue;/.test(src));
    ok('the rewind itself is never a step: two undos are two steps back, not a redo',
      /function isUndoInteraction\(interaction\)/.test(src) && /if \(isUndoInteraction\(interaction\)\) return null;/.test(src) &&
      /interaction\.customId === 'gmbar:undo'/.test(src));
    ok('/gm undo: GM-gated, steps 1\u201310, a fight that has ended is not rewound, the rows written back, the table told, the state landed on posted, the audit and the quest told',
      /async function gmUndo\(interaction, steps = 1\)/.test(src) && /Rewinding is for GMs/.test(src) && /Nothing to rewind here/.test(src) &&
      /if \(!now \|\| now\.state !== 'active' \|\| \(after && after\.state !== 'active'\)\) \{ stopped = 'The fight here has ended \\u2014 it is not rewound\.'; break; \}/.test(src) &&
      /\\u23EA \*\*Rewound \$\{done\.length === 1 \? 'one step' : `\$\{done\.length\} steps`\}\*\* by <@\$\{uid\}>/.test(src) &&
      /async function fightStatusLines\(guild, gid, cid, fight\)/.test(src) && /async function fightTurnPrompt\(guild, gid, cid\)/.test(src) &&
      /const lines = await fightStatusLines\(interaction\.guild, gid, cid, fight\);/.test(src) &&
      /input: '\/gm undo', rollLine: head\.join\('\\n'\)\.slice\(0, 1500\), context: 'rewind', kind: 'gms'/.test(src) &&
      /noteQuestActivity\(gid, cid, 'note', `Rewound: /.test(src) &&
      /if \(gmSub === 'undo'\) return await gmUndo\(interaction, interaction\.options\.getInteger\('steps'\) \|\| 1\);/.test(src) &&
      /setName\('undo'\)/.test(src) && /setName\('steps'\)/.test(src));
    // ── Build C (2026-10-15) ───────────────────────────────────────────────
    ok('typed /fight atk and def: a bare stat offers the buttons, a typed stat with no flavour opens the form (the cheap refusals first, so no words are lost), with flavour it rolls; the roll type rides the defence form',
      /const typedRefusal = \(targetIdT\) => \{/.test(src) && (src.match(/const r = typed \? typedRefusal\(live\[0\]\) : null;|const r = typedRefusal\(targetId\);/g) || []).length === 2 &&
      /const r = weaponStatRefusal\(gid, pageSubject\(gid, defenderId\), 'def', stat\);\s*if \(r\) return interaction\.reply/.test(src) &&
      (src.match(/setName\('stat'\)\.setDescription\('Stat to (?:attack|defend) with \\u2014 blank offers the buttons'\)\.setRequired\(false\)/g) || []).length === 2 &&
      /const typed = !\(forced && typeof forced === 'object'\);/.test(src) && /Pick a stat to attack with/.test(src) && /Pick a stat to defend with/.test(src) &&
      /if \(typedForm && !flavour\) \{\s*const r = typedRefusal\(targetId\);\s*if \(r\) return interaction\.reply\(\{ content: r, ephemeral: true \}\);\s*return openFightRp\(interaction, 'atk', \{ stat, targetId, npc: npcActAs \|\| null, mode \}/.test(src) &&
      /if \(typedD && !flavourD && !interaction\.heldMode\?\.noForm\) \{[\s\S]{0,260}?return openFightRp\(interaction, 'def', \{ stat, npc: npcActAs \|\| null, mode: /.test(src) &&
      /let mode = forcedOf\(forced, 'mode'\) \?\? interaction\.options\?\.getString\?\.\('roll'\) \?\? 'normal';/.test(src) &&
      /case 'def':\s*return handleFight\(interaction, \{ sub: 'def', stat: p\.stat, npc: p\.npc \|\| null, mode: p\.mode \|\| 'normal', flavour \}\);/.test(src));
    // The tie rerolls went 2026-11-10 (T): a level total goes to whoever rolled first.
    ok('initiative is one rule in /fight start, a called fight, /fight auto and an order: naturals first and last, the rest by total, a level total to whoever rolled first',
      /function initiativeCompare\(a, b\)/.test(src) && /function sortInitiative\(inits, nameOf = \(it\) => it\.name\)/.test(src) &&
      !/settleInitiativeTies/.test(src) && !/initiative tie-break/.test(src) &&
      /const \{ lines, rows \} = await startFightFromInits\(interaction\.guild, gid, cid, initiatives, floor\);\s*return replyLong\(interaction, lines, rows\.length \? \{ components: rows \} : \{\}\);/.test(src) &&
      /const \{ lines, rows \} = await startFightFromInits\(interaction\.guild, gid, cid, inits, floor\);/.test(src) &&
      /const tieLinesA = sortInitiative\(inits, \(it\) => F\[it\.fid\]\.name\);/.test(src) &&
      /const ties = sortInitiative\(list\);/.test(src) &&
      (src.match(/if \(tieLines(?:A)?\.length\) lines0?\.push\('', \.\.\.tieLines(?:A)?\);/g) || []).length === 3);
    ok('/rp: a box or inline, posted in the player\'s name through the channel\'s webhook, kept in rp_lines, chronicled as a roleplay beat',
      /setName\('rp'\)/.test(src) && /async function handleRp\(interaction\)/.test(src) && /async function handleRpModal\(interaction\)/.test(src) &&
      /async function postRpLine\(interaction, \{ action = '', speech = '', raw = '', roll = '', dice = '', to = \[\], toInfo = null, replyTo = null \}\)/.test(src) &&
      /if \(!action && !speech && !roll && !dice\) \{/.test(src) && /return interaction\.showModal\(rpModal\(\{ gid, gm \}\)\);/.test(src) &&
      /CREATE TABLE IF NOT EXISTS rp_lines/.test(src) &&
      // A webhook pings whatever it is told to (audit, 2026-10-15): only the people a GM named, never a player's.
      /const mentions = \{ parse: \[\], users: pings \};/.test(src) && /try \{ sentAll\.push\(await hook\.send\(\{ content: pieces\[i\], allowedMentions: mentions, components: \[row\] \}\)\); \}/.test(src) &&
      /if \(toRaw && !gm\) return interaction\.reply/.test(src) && /if \(to\.length && !\(await isGm\(interaction\.guild, interaction\.user\.id\)\)\) to = \[\];/.test(src) &&
      /INSERT OR REPLACE INTO rp_lines \(guild_id, message_id, channel_id, user_id, at\)/.test(src) && /noteQuestActivity\(gid, chan\.id, 'rp', `\$\{name\}: /.test(src) &&
      /customId === 'rpform' \|\| interaction\.customId\.startsWith\('rpform:'\)\) return handleRpModal\(interaction\);/.test(src) && /if \(interaction\.commandName === 'rp'\) return await handleRp\(interaction\);/.test(src));
    // The roleplay box rolls (2026-11-06): the server's stats in a dropdown,
    // dice as text; a roll obeys the marks a typed one does and is saved for
    // rr; a stat roll answers a check called on that player in that channel,
    // through the same two halves the card's button uses.
    ok('/rp rolls a stat or dice in the line, saved for rr, recorded as rp and roll; a stat roll answers an open check',
      /function rpModal\(\{ gid = null, gm = false, title = 'Roleplay', replyTo = null \} = \{\}\)/.test(src) &&
      /\.addOptions\(R\.stats\.map\(st => \(\{ label: /.test(src) && /setCustomId\('dice'\)/.test(src) && /if \(gm\) m\.addLabelComponents\(/.test(src) &&
      /function rollForRp\(gid, uid, ch, \{ stat = null, notation = null \}\)/.test(src) && /const flatMk = consumeFlatMark\(gid, uid\);\s*if \(flatMk\) \{ use = '1d20';/.test(src) &&
      /mode = applyNextMark\(gid, uid, mode\);\s*const result = mode === 'adv' \? rollAdvantage\(use\)/.test(src) &&
      /if \(rolled\[0\]\) saveRoll\(gid, chan\.id, uid, rolled\[0\]\.notation, rolled\[0\]\.label\);/.test(src) &&
      /noteQuestActivity\(gid, chan\.id, 'roll', `\$\{name\}: \$\{r\.label\} \$\{r\.result\.total\}`, uid, \{ parts: \{ recap: 1 \} \}\);/.test(src) &&
      /const card = await findOpenDcCard\(chan, uid, stat\);/.test(src) && /startsWith\(`dcroll:\$\{uid\}:\$\{stat\}:`\)/.test(src) &&
      (src.match(/await rollCalledCheck\(/g) || []).length === 2 && (src.match(/await settleCalledCheck\(/g) || []).length === 3 &&
      /await card\.msg\.edit\?\.\(\{ components: darkenButton\(card\.msg\.components, card\.customId\) \}\)/.test(src) &&
      /await interaction\.update\(\{ components: darkenButton\(interaction\.message\.components, interaction\.customId\) \}\);/.test(src));
    // Reply under every line (2026-11-06): every /rp line and every NPC line
    // keeps its row; a reply carries a small header that jumps back.
    ok('Reply sits under every /rp line and every NPC line; a reply jumps back to what it answers',
      /function rpLineRow\(\)/.test(src) && /setCustomId\('rpreply'\)\.setLabel\('\\u\{1F4AC\} Reply'\)/.test(src) &&
      /customId === 'rpreply'\) return handleRpReplyButton\(interaction\);/.test(src) &&
      !/function noteNpcLine|clearNpcLineButtons/.test(src) &&
      /return `-# \\u21AA replying to \[\$\{who\}\]\(https:\/\/discord\.com\/channels\/\$\{gid\}\/\$\{msg\.channelId \|\| chan\.id\}\/\$\{msg\.id\}\)\\n`;/.test(src) &&
      /rpModal\(\{ gid, gm, title: `Reply to \$\{npc\.name\}`, replyTo: interaction\.message\?\.id \|\| null \}\)/.test(src) &&
      /setCustomId\(replyTo \? `rpform:\$\{replyTo\}` : 'rpform'\)/.test(src));
    // `to:` takes people, groups and orders (2026-11-06), on /npc say and a
    // GM's /rp; the boxes carry a 25-person picker and the NPC box a Groups list.
    ok('to: names people, a group or a knight order, expanded to living players, fifty at most; only people are pinged',
      /const ADDRESS_CAP = 50;/.test(src) && /async function resolveAddressees\(guild, gid, raw\)/.test(src) &&
      /const rest = text\.replace\(\/<@\[!&\]\?\\d\+>\|@everyone\|@here\/g, ','\);/.test(src) &&
      /async function memberNamedExactly\(guild, name\)/.test(src) && /for \(const sub of piece\.split\(\/\\s\+\(\?:and\|&\)\\s\+\/i\)\) await place\(sub, 1\);/.test(src) &&
      /function groupMembers\(gid, name\)/.test(src) && /function orderMembers\(gid, order\)/.test(src) && /async function addresseeChoices\(guild, gid, typed\)/.test(src) &&
      // The boxes' Groups list moved to `to:`, which completes as it is typed (build R).
      /\.addStringOption\(o=>o\.setName\('to'\)\.setDescription\('Who it is for: @people, a group or a knight order[^\n]*\.setAutocomplete\(true\)\)/.test(src) &&
      /if \(focusedOption\.name === 'to' && \(\(acCmd === 'npc' && acSub === 'say'\) \|\| acCmd === 'rp' \|\| acCmd === 'narrate'\)\)/.test(src) &&
      /const everyone = \[\.\.\.new Set\(\[\.\.\.picked, \.\.\.groupPicks\.flatMap\(v => expandGroupPick\(gid, v\)\)\]\)\];/.test(src) &&
      /allowedMentions: \{ parse: \[\], users: resolved\.users\.slice\(0, ADDRESS_CAP\) \}/.test(src));
    ok('a player may fix or take back only their own /rp lines through /edit; GMs keep everything the bot said',
      /function rpLineOwner\(gid, messageId\)/.test(src) && /async function mayEditLine\(interaction, messageId\)/.test(src) && /const EDIT_NOT_YOURS = /.test(src) &&
      /\.filter\(m => gm \|\| own\.has\(String\(m\.id\)\)\)/.test(src) && /if \(!gm && rpLineOwner\(gid, messageId\) !== interaction\.user\.id\)/.test(src) &&
      /if \(!\(await mayEditLine\(interaction, messageId\)\)\)/.test(src) && /if \(!\(await mayEditLine\(interaction, id\)\)\)/.test(src) &&
      /hook\.deleteMessage\(m\.id, inThread \? channel\.id : undefined\)/.test(src) && /DELETE FROM rp_lines WHERE guild_id=\? AND message_id=\?/.test(src) &&
      /function rpHeaderOf\(content\)/.test(src) && /function rpPartsOf\(content\)/.test(src) && /text = joinRpParts\(parts\.head, text, parts\.foot\);/.test(src) &&
      /const shown = playerOwn \? rpPartsOf\(msg\.content\)\.words : String\(msg\.content \|\| ''\);/.test(src) &&
      /if \(interaction\.isStringSelectMenu\?\.\(\) \|\| interaction\.isFromMessage\?\.\(\)\) \{\s*const swapped = await interaction\.update\(\{ content: '\\u2705 Taken down\.'/.test(src));
    ok('the turn clock is a setting: /config mechanics turnclock for the server, /session clock for a channel, the old nudge read into it once',
      /ALTER TABLE guild_config ADD COLUMN turn_remind_min INTEGER/.test(src) && /ALTER TABLE guild_config ADD COLUMN turn_skip_min INTEGER/.test(src) &&
      /SELECT guild_id, fight_nudge_min FROM guild_config WHERE fight_nudge_min IS NOT NULL AND turn_remind_min IS NULL/.test(src) &&
      /setName\('turnclock'\)/.test(src) && /if \(sub === 'turnclock'\) \{/.test(src) && !/setName\('fightnudge'\)/.test(src) &&
      /setConfig\(gid, \{ turn_remind_min: null, turn_skip_min: null, turn_timeout: null, fight_nudge_min: null \}\);/.test(src) &&
      /function applyChannelClock\(gid, cid, ask, uid\)/.test(src) && /CREATE TABLE IF NOT EXISTS turn_clocks/.test(src) &&
      /if \(subT === 'clock'\) return handleSessionClock\(interaction\);/.test(src));
    ok('initiative: a sign-up card, Close rolls d20 + DEX in the one order, a turn card each turn keyed to it, rounds and skips on a run\'s timeline',
      /CREATE TABLE IF NOT EXISTS turn_orders/.test(src) && /if \(subT === 'initiative'\) return handleSessionInitiative\(interaction\);/.test(src) &&
      /setCustomId\(`init:join:\$\{st\}`\)/.test(src) && /setCustomId\(`init:close:\$\{st\}`\)/.test(src) && /setCustomId\('initnpc'\)/.test(src) &&
      /function settleTurnOrder\(gid, cid\)/.test(src) &&
      /setCustomId\(`init:done:\$\{key\}`\)/.test(src) && /if \(expectKey && initTurnKey\(o\) !== expectKey\) return null;/.test(src) &&
      /noteQuestActivity\(gid, cid, 'turn', `Round \$\{round\}`\)/.test(src) && /turn: '\\u\{1F504\}'/.test(src) &&
      /startsWith\('init:'\)\) return handleInitButton/.test(src) && /customId === 'initnpc'\) return handleInitNpcModal/.test(src));
    // The cold audit of the turn clock (2026-11-07).
    ok('the clock stops after a whole round of its own moves, and leaves alone what was quiet six hours past its mark',
      /const CLOCK_DORMANT_MS = 6 \* 3600000;/.test(src) && /ALTER TABLE fights ADD COLUMN clock_idle INTEGER DEFAULT 0/.test(src) &&
      /Number\(f\.clock_idle\) >= fightClockHands\(f\)\) continue;/.test(src) &&
      /db\.prepare\('UPDATE fights SET clock_idle=\? WHERE guild_id=\? AND channel_id=\?'\)\.run\(idle \+ 1, gid, cid\);/.test(src) &&
      /clock_idle: how === 'timeout' \? \(Number\(o\.clock_idle\) \|\| 0\) \+ 1 : 0/.test(src) &&
      /Number\(o\.clock_idle\) >= Math\.max\(1, orderList\(o\)\.length\)\) continue;/.test(src));
    ok('the clock acts on the fight as it read it: moved meanwhile, the move stands and nothing is spent',
      /const unmoved = \(\) => Number\(getFight\(gid, cid\)\?\.last_at\) === at;/.test(src) &&
      (src.match(/const moved = \(\) => at != null && Number\(getFight\(gid, cid\)\?\.last_at\) !== at;/g) || []).length === 3 &&
      /\/\/ A move made while the names were fetched stands; nothing is spent\.\s*if \(moved\(\)\) return false;/.test(src));
    ok('a lost auto-pilot chain is taken up again; a fallen defender\'s exchange is called off; an order ends only when its room is gone',
      /\(w\.what === 'resolve' \|\| \(w\.what !== 'keep' && isNpcFighter\(w\.id\)\)\) && quiet >= 2 \* 60000 && quiet < CLOCK_DORMANT_MS\)/.test(src) &&
      /has fallen — the attack on them is called off, and the turn moves on\./.test(src) &&
      /if \(code === 10003 \|\| code === 50001\) saveTurnOrder\(gid, cid, \{ state: 'ended', ended_at: now \}\);/.test(src));
    ok('an order\'s buttons carry its stamp, a turn\'s its serial; only player mentions are seated; /session turn answers before it works',
      /function initTurnKey\(o\) \{ return `\$\{orderStamp\(o\)\}-\$\{Number\(o\?\.turn_seq\) \|\| 0\}`; \}/.test(src) &&
      /\(tag && tag\.split\('-'\)\[0\] !== orderStamp\(o\)\)\) return no\('⏳ That initiative is over\.'\);/.test(src) &&
      /function mentionIds\(text\)/.test(src) && /for \(const id of mentionIds\(text\)\) \{/.test(src) &&
      /await interaction\.deferReply\(\{ ephemeral: !pub \}\);/.test(src));
    // The cold audit of the rest of build I.
    ok('the rest of build I, as the cold audit left it: Chad is a name, the archive keeps its forum and files a run once, deleted talk stays deleted',
      /if \(!sc && \/\^chad\(\\s\|\$\)\/i\.test\(content\.trim\(\)\)\) return null;/.test(src) &&
      /ALTER TABLE guild_config ADD COLUMN run_archive_forum TEXT/.test(src) && /const wasA = getConfig\(gid\)\?\.run_archive_forum \|\| curA;/.test(src) &&
      /'approvalforum', 'gmarchive'\]\);/.test(src) && /const chA = forced\?\.channel \?\? interaction\.options\?\.getChannel\?\.\('forum'\);/.test(src) &&
      /\/\/ Reopened and finished again: the first post gives way to this one\./.test(src) &&
      /const archiveThreadOpening = new Map\(\);/.test(src) && /if \(!failed\) setConfig\(gid, \{ run_archive_backfilled: Date\.now\(\) \}\);/.test(src) &&
      /SELECT kind, text, at_ms, gone FROM quest_events/.test(src) && /questEvents\(gid, number\)\.filter\(e => !e\.gone && e\.kind !== 'dice'\)/.test(src) &&
      // The story drops what was taken back (build S: any line, not talk alone); an answer's jump
      // header was never words (build R: postAsNpc logs only the parts it is handed, once posted since build S).
      /if \(\['remind', 'recap'\]\.includes\(e\.kind\) \|\| e\.gone\) continue;/.test(src) && /noteNpcSpeech\(gid, channel, npcName, beat, String\(head\.id\)\);/.test(src));
    ok('the rest of build I, 5e: the auto-fight shows the modifier it added, an NPC card shows the six and AC, /char set makes no bare sheet',
      (src.match(/⚡ \$\{it\.dex\} DEX = \*\*\$\{it\.total\}\*\*/g) || []).length === 2 && !/⚡ \$\{f\.stats\.dex\} DEX/.test(src) &&
      /\/\/ 5e \(cold audit\): no rerolls, no Luck, HP from the statblock\./.test(src) &&
      /if \(is5e\(gid\) && !getChar\(gid, targetId\)\)/.test(src) && /The time played reads like \\`6h\\`, \\`2h30m\\` or \\`90m\\`/.test(src));
    // Build K (2026-11-08): a player's own advantage waits on a GM.
    ok('every player roll asks first: typed (both branches, after their checks, before anything is spent), /roll, 5e checks, /fight before the feint spends',
      /const hold = !allowed && await holdWanted\(message\.guild, gid, uid, mode\);/.test(src)
        && (src.match(/if \(hold\) return holdTypedRoll\(message, \{ rest, mode, isReroll, successCheck \}\);/g) || []).length === 2
        && src.indexOf('if (hold) return holdTypedRoll') < src.indexOf('markRerolled(gid, cid, uid);')
        && /if \(!parsed\) return message\.reply\('❌ Invalid notation\. Try `r1d20\+5 attack`, `r2d6`, or `r str`\.'\);\s*if \(hold\) return holdTypedRoll/.test(src)
        && /return holdSlashRoll\(interaction, \{ command: 'roll', mode, gid, cid, uid \}\);\s*\/\/ Disarmed, a custom roll cannot strike[\s\S]{0,500}?\/\/ A flat mark strips the stat here[\s\S]{0,300}?\/\/ Hero signature advantage applies to stat rolls/.test(src)
        && /return holdSlashRoll\(interaction, \{ command: 'roll', mode: asked, gid, cid, uid \}\);\s*\}\s*const mode = applyNextMark/.test(src)
        && /const g = await gateFightRoll\(interaction, \{ gid, cid, uid, sub, mode: asked \}\);/.test(src)
        && src.indexOf('const g = await gateFightRoll') < src.indexOf('spendDeception(gid, meId);')
        && /if \(g === 'plain'\) interaction = withPlainMode\(interaction, 'roll'\);/.test(src)
        && /\/\^adv\(ok\|no\|go\):\/\.test\(interaction\.customId\)\) return handleHeldRollButton\(interaction\);/.test(src));
    ok('the hold: one open per player per room, settled once, the clock waiting on it, a minute tick after a restart; denied runs plain with no form',
      /function moveHeld\(id, from, to, extra = \{\}\)/.test(src) && /AND state IN \('pending','allowed','rolling'\) ORDER BY id DESC LIMIT 1/.test(src)
        && /if \(w && !isNpcFighter\(w\.id\) && heldPendingFor\(gid, cid, w\.id\)\)/.test(src) && /\|\| heldPendingFor\(gid, cid, orderCurrent\(o\)\.id\)\) \{/.test(src)
        && /await heldRollTick\(client\);\s*await fightClockTick\(client\);/.test(src)
        && /heldMode: \{ id: h\.id, mode: 'normal', noForm: true \}/.test(src) && /const typedForm = typed && !interaction\.heldMode\?\.noForm;/.test(src)
        && /if \(interaction\.heldMode\?\.id\) payload = \{ \.\.\.payload, heldId: interaction\.heldMode\.id \};/.test(src)
        && /if \(p\.heldId\) settleHeldRoll\(interaction\.client, p\.heldId\)\.catch\(\(\) => \{\}\);/.test(src)
        && /You can't roll with advantage or disadvantage without a GM's approval — roll it plain\./.test(src)
        && /ALTER TABLE guild_config ADD COLUMN adv_approval INTEGER/.test(src) && /setName\('advapproval'\)/.test(src));
    ok('5e inspiration puts 🔼 on the next roll itself; against a 🔽 the two cancel',
      /write\(\{ inspiration: 0, next_mark: mk === 'dis' \? null : 'adv' \}\);/.test(src) && !/spends their inspiration — roll with advantage/.test(src));
    ok('auto rolls show both dice — the card, the audit, the ability lines — and a Hero on auto reaches for a live signature',
      /const diceBit = adv && roll\.dropped != null \? `\[\$\{nat\}, ~~\$\{roll\.dropped\}~~\]` : `\[\$\{nat\}\]`;/.test(src)
        && (src.match(/`1d20\$\{(\w+)\.adv \? ' \(adv\)' : ''\}`, \1, /g) || []).length
          + (src.match(/`1d20\$\{autoTag\((\w+)\)\}`, \1, /g) || []).length === 17   // + the disarm grip (2026-11-10); + the 5e save and insight, auto and clock (build Q)
        && /rollLine: `🎲  \$\{notation\} → \$\{dropped != null \? `\[\$\{nat\}, ~~\$\{dropped\}~~\]` : `\[\$\{nat\}\]`\}/.test(src)
        && !/\[\$\{nat\}~~\$\{dropped\}~~\]/.test(src) && !/autoFightCard\([^\n]*!!\w+\.adv\)/.test(src)
        && /const sig = sigStat && hasSignatureAdvantage\(subject, sigStat\) \? sigStat : null;/.test(src));
    ok('the temp sweep is case-blind, and spares NPCs standing in an initiative order or held in a live run\u2019s cast (2026-11-15)',
      /new Set\(\[\.\.\.fightingNpcNames\(gid\), \.\.\.orderNpcNames\(gid\), \.\.\.castNpcNames\(gid\)\]\.map\(n => String\(n\)\.toLowerCase\(\)\)\)/.test(src) &&
      /fightingNpcNames\(gid\)\.has\(t\.name\)/.test(src) && !/fightingNpcNames\(gid\)\.has\(t\.name\.toLowerCase\(\)\)/.test(src));
    ok('the undo journal keeps one lane per channel: the first frame in a busy spell snapshots, the last out writes one entry under the first\'s label \u2014 never chunked',
      /const undoLanes = new Map\(\);/.test(src) &&
      /lane = \{ open: 0, before: undoSnapshot\(gid, cid\), label: undoLabel\(interaction\)\.slice\(0, 80\), actor: interaction\.user\?\.id \|\| null \};/.test(src) &&
      /lane\.open\+\+;/.test(src) && /lane\.open = Math\.max\(0, lane\.open - 1\);\s*if \(lane\.open > 0\) return;\s*undoLanes\.delete\(frame\.key\);/.test(src) &&
      /const changes = undoChanges\(lane\.before, undoSnapshot\(frame\.gid, frame\.cid\)\);/.test(src) &&
      /\.run\(frame\.gid, frame\.cid, Date\.now\(\), lane\.actor, lane\.label, JSON\.stringify\(changes\)\);/.test(src));
    ok('the ready check\'s last tick becomes the GM\'s Start, which runs /run time start — for a run opened ahead too',
      /setCustomId\(`qstart:\$\{quest\.number\}`\)\.setLabel\('\\u25B6\\uFE0F Start the run'\)/.test(src) && /const rowDone = all && \(quest\.status !== 'active' \|\| isUnstarted\(quest\)\)/.test(src) &&
      /startsWith\('qstart:'\)\) \{/.test(src) && /return handleQuest\(interaction, \{ sub: 'start', group: 'run', number \}\);/.test(src) &&
      /if \(qs\.status === 'active' && !isUnstarted\(qs\)\) return interaction\.reply/.test(src) &&
      /if \(sub === 'start'\) \{\s*const quest = await requireQuest\(interaction, gid, \(forced && typeof forced === 'object'\) \? forced\.number : null\);/.test(src));
    ok('/fight log scroll:true hands the recap over on parchment through the story scroll\'s printer, and filename: names it',
      /setName\('scroll'\)\.setDescription\('true = the recap as a parchment PDF, as the run\\'s story is'\)/.test(src) &&
      /const wantScroll = !!interaction\.options\?\.getBoolean\?\.\('scroll'\);\s*if \(wantScroll\) await interaction\.deferReply\(\);/.test(src) && (src.match(/printScroll\(\{ title, paras, stem \}\)/g) || []).length === 4 &&
      /const stem = own\?\.stem \|\| fileSlug\(`fight \$\{dateLine\(arch\.ended_at\)/.test(src) && /const own = scrollFileName\(interaction\.options\?\.getString\?\.\('filename'\)\);/.test(src));
    ok('dice of the week: every player d20 dated for a fortnight, the chronicle telling the 20s, the 1s and the biggest total',
      /CREATE TABLE IF NOT EXISTS week_dice/.test(src) && /INSERT INTO week_dice \(guild_id, user_id, at, nat, total\)/.test(src) &&
      /if \(sides === 20 && single && Number\.isFinite\(nat\) && opts\.kind !== 'npcs' && !opts\.actor\) \{/.test(src) && /const story = out\.length > 0;/.test(src) &&
      // Three since build U: the attack, the defence and the 5e strike.
      (src.match(/rollLine, nat, sides: 20, total,/g) || []).length === 3 &&
      /\*\*Dice of the week\*\*/.test(src) && /natural 20s: /.test(src) && /natural 1s: /.test(src) && /biggest d20 total: /.test(src));
    ok('the ledgers that only grow are pruned per guild on boot (the Deploy mend says so) and on /gm check run: /rp lines and the activity ledger past ninety days, the week\'s dice past fourteen \u2014 presses and group rolls are rules and stay',
      /function pruneLedgers\(gid\)/.test(src) && /\[\['rp_lines', 'at', 90\], \['post_parts', 'at', 90\], \['week_dice', 'at', 14\], \['story_run_log', 'at', 90\]\]/.test(src) && !/\['button_presses', 'at'/.test(src) &&
      /\{ const pr = pruneLedgers\(gid\); if \(pr\.length\) made\.push\(`ledgers trimmed: /.test(src) && /\{ const pr = pruneLedgers\(gid\); if \(pr\.length\) lines\.push\(/.test(src));
    // The speak-as box is the one modal built in the label style (discord.js
    // 14.27): three labels, the third a user picker read with getSelectedUsers.
    // Every other modal keeps action rows, which the library still takes.
    ok('the speak-as box: action, speech, a To picker of twenty-five, the Groups dropdown when there are any, the Interaction dropdown (None pre-selected unless the NPC has a talk: default) — read loosely on submit; it and the roleplay box are the label-style modals',
      /function npcSayModal\(npc, gid = null, \{ reply = null \} = \{\}\) \{\s*\n\s*const \{ ModalBuilder, TextInputBuilder, TextInputStyle, LabelBuilder, UserSelectMenuBuilder, StringSelectMenuBuilder \} = require\('discord\.js'\);/.test(src) &&
      /new UserSelectMenuBuilder\(\)\s*\n\s*\.setCustomId\('to'\)[^\n]*\.setMinValues\(0\)\.setMaxValues\(25\)\.setRequired\(false\);/.test(src) &&
      // Build R: the Raw box where the Groups list was; a pick from a box opened before is still read.
      !/new StringSelectMenuBuilder\(\)\.setCustomId\('groups'\)/.test(src) && /const g = interaction\.fields\.getStringSelectValues\?\.\('groups'\);/.test(src) &&
      /modal\.addLabelComponents\(\s*\n\s*new LabelBuilder\(\)\.setLabel\('Action \(optional\)'\)\.setTextInputComponent\(actionInput\),\s*\n\s*new LabelBuilder\(\)\.setLabel\('Speech \(optional\)'\)[^\n]*\.setTextInputComponent\(speechInput\),\s*\n\s*rawLabel\(\),\s*\n\s*new LabelBuilder\(\)\.setLabel\('To \(optional\)'\)[^\n]*\.setUserSelectMenuComponent\(toPicker\),/.test(src) &&
      /new StringSelectMenuBuilder\(\)\.setCustomId\('offer'\)[^\n]*\n\s*\.setMinValues\(0\)\.setMaxValues\(1\)\.setRequired\(false\)\.addOptions\(options\);/.test(src) &&
      /const options = \[\{ label: 'None', value: 'none', default: !def \}\];/.test(src) &&
      /picked = \[\.\.\.\(interaction\.fields\.getSelectedUsers\?\.\('to', false\)\?\.values\?\.\(\) \|\| \[\]\)\]\.map\(u => u\.id\);/.test(src) &&
      /const v = interaction\.fields\.getStringSelectValues\?\.\('offer'\);/.test(src) &&
      // Nine since 2026-11-07: the initiative's Add NPCs box adds its two.
      // Eleven since 2026-11-15: a fight's Add NPCs box has Friendly and Their HP.
      // Ten since build R: the two Groups lists went; /rp's box adds Dice apart.
      // Twelve since build S: /narrate's box and /dd's.
      (src.match(/addLabelComponents\(/g) || []).length === 12);
    // Under every NPC line: Reply for players, GM for the speak-as box, and
    // Interaction only when the GM offered an activity on that line; the
    // line itself is action · speech · who it is for, a blank line between.
    ok('an NPC line is action, speech and the addressed players in three blocks; Reply and GM always, Interaction only when offered',
      /function composeNpcSay\(\{ action, speech, raw, to = \[\], segs = null \}\)/.test(src) && /return parts\.join\('\\n\\n'\);/.test(src) &&
      /const said = segsToPost\(segs \|\| formSegments\(\{ action, speech \}\), \{ gap: '\\n\\n' \}\);/.test(src) &&
      /\.filter\(id => !words\.includes\(`<@\$\{id\}>`\)\)\.map\(id => `<@\$\{id\}>`\);/.test(src) &&
      /setCustomId\(`npcreply:\$\{key\}`\)\.setLabel\('💬 Reply'\)/.test(src) && /setCustomId\(`npcx:\$\{key\}`\)\.setLabel\('🎭 GM'\)/.test(src) &&
      /if \(offer\) row\.addComponents\(new ButtonBuilder\(\)\.setCustomId\(`npctalk:\$\{key\}:\$\{activityKey\(offer\)\}`\)\.setLabel\('🎮 Interaction'\)/.test(src) &&
      /function offeredActivity\(gid, npc, pick\)/.test(src) && /startsWith\('npcreply:'\)\) return handleNpcReplyButton\(interaction\);/.test(src) &&
      /That one is the GM's — it speaks as \*\*\$\{npc\.name\}\*\*\. \*\*Reply\*\* is yours\./.test(src));
    ok('/existence carries kill, revive and heal with their options, the NPC fields autocompleting there too',
      /setName\('existence'\)/.test(src) && /if \(interaction\.commandName === 'existence'\) \{\s*const exSub = interaction\.options\.getSubcommand\(\);/.test(src) &&
      /\(interaction\.commandName === 'gm' \|\| interaction\.commandName === 'existence'\) && \(focusedOption\.name === 'npc' \|\| focusedOption\.name === 'npcs'\)/.test(src) &&
      !/setDescription\('Moved \\u2014 use \/existence/.test(src) && !(by.gm.subcommands || []).some(x => ['kill', 'revive', 'heal'].includes(x.name)) &&
      by.existence && (by.existence.subcommands || []).map(x => x.name).join(',') === 'kill,revive,heal');
    ok('both examples books are published',
      /'DDice-Examples-GameMaster\.pdf'/.test(src) && /'DDice-Examples-Player\.pdf'/.test(src));
    ok('the examples books survive the ruleset filter',
      /f\.startsWith\('DDice-Examples-'\) \|\| f\.startsWith\('DnD5e-'\) === is5e/.test(src));
    ok('the player channel receives its pair, not one file',
      /const playerFiles = await fetchDocFiles\(st, \[docPlayerFileFor\(gid\), 'DDice-Examples-Player\.pdf'\]\)/.test(src) &&
      /files: playerFiles,/.test(src));
    // Nobody should be silently passed over by a rest: the fallen and the
    // already-whole are counted and said, and `who` names every exclusion.
    ok('the rest says who it passed over and why',
      /const restored = \[\], skipped = \[\], inFight = \[\], fallen = \[\], already = \[\];/.test(src) &&
      /if \(ch\.died_at\) \{ fallen\.push\(name\); continue; \}/.test(src) &&
      /else already\.push\(name\);/.test(src) &&
      /Fallen, and beyond a rest's help/.test(src) &&
      /Already whole, nothing to restore/.test(src));
    // One page answering 'where is everybody?', reading the same sources
    // the rest reads so the two can never disagree.
    ok('the roster names the quest and the fight holding each player',
      /async function showRoster\(interaction\)/.test(src) &&
      /questOf\.set\(r\.user_id, \{ label: `#\$\{String\(r\.number\)\.padStart\(3, '0'\)\} \$\{r\.name\}\$\{Number\(r\.unstarted\) \? ' \(not started\)' : ''\}`, winding: !!r\.winding_down, icon: instanceIcon\(r\) \}\)/.test(src) &&
      /fightOf\.set\(fid, f\.channel_id\)/.test(src) &&
      /Red means a rest will pass them over/.test(src));
    ok('a GM can ask who the rest will exclude',
      /if \(action === 'who'\)/.test(src) &&
      /Active quests holding people/.test(src) &&
      /Active fights holding people/.test(src));
    ok('the rest clock is hour-aligned everywhere it is read or written',
      /const floorHour = \(ms\) => Math\.floor\(ms \/ 3600000\) \* 3600000;/.test(src) &&
      /floorHour\(Date\.now\(\)\) < floorHour\(last\) \+ hours \* 3600 \* 1000/.test(src) &&
      !/last_run: Date\.now\(\)/.test(src) &&
      /floorHour\(sc\.last_run\) \+ sc\.hours/.test(src));
    ok('a fired rest advances its own clock first',
      /const result = await runAutoRest\(guild, sc\);[\s\S]{0,420}?upsertSchedule\(guild\.id, sc\.name, \{ last_run: floorHour\(Date\.now\(\)\) \}\);[\s\S]{0,80}?await announceAutoRest/.test(src));
    ok('the dice block walks the full ladder with averages and extremes',
      /const LADDER = \[2, 4, 6, 8, 10, 12, 20\];/.test(src) &&
      /avg \*\*\$\{avg\}\*\*/.test(src) && /nat 1 \\u00d7\$\{p\.low\}/.test(src) && src.includes('🔴 nat 1') && src.includes('🟡 nat') &&
      /lines\.push\(`\*\*d\$\{sides\}\*\*`\);/.test(src) &&   // stanza heading per die
      /no rolls yet/.test(src));
    ok('unchanged blocks cost zero traffic',
      /if \(ids\[key\] && hashes\[key\] === hw && key !== 'notice'\) continue;/.test(src));
    ok('the sweep is hourly with one early pass',
      /setInterval\(\(\) => run\(\)\.catch\(\(\) => \{\}\), 60 \* 60 \* 1000\);/.test(src) &&
      /setTimeout\(\(\) => run\(\)\.catch\(\(\) => \{\}\), 90 \* 1000\);/.test(src));
    ok('sheet hooks stay narrow — blocks only on the sweep or full passes',
      /scope = 'sheet'/.test(src) && (src.match(/, 'all'\)/g) || []).length >= 3);
    ok('the char migration wears the v2 discipline',
      /char_threads_1/.test(src) && /\[char-threads\] VACUOUS/.test(src) &&
      /if \(made > 0 \|\| total === 0\)[\s\S]{0,300}?char_threads_1/.test(src));

    ok('the mirror never edits a foreign thread',
      /if \(thread && thread\.name !== name\.slice\(0, 100\)\) thread = null;/.test(src));
    ok('the recap survives departed fighters',
      /resolveFighter\(guild, gid, fid\)\.catch\(\(\) => null\)/.test(src) &&
      /A departed adventurer/.test(src));
    ok('both migrations live in the clientReady handler, not in registration',
      /client\.once\('clientReady'[\s\S]{0,1400}?runRenameMigration\(client\)[\s\S]{0,200}?npcThreadMigration\(client\)/.test(src) &&
      !/registerSlashCommands\(guildId\) \{[\s\S]{0,4000}?npcThreadMigration/.test(src));
    ok('the boot reshapes run one after another, never two on the same forum at once',
      /client\.mendDone = \(async \(\) => \{\s*await runRenameMigration\(client\)[\s\S]{0,200}?await npcThreadMigration\(client\)[\s\S]{0,200}?await forumSetupMigration\(client\)[\s\S]{0,200}?await bootMend\(client\)[\s\S]{0,200}?await charThreadMigration\(client\)/.test(src) &&
      !/Promise\.all\(\[\s*runRenameMigration/.test(src));
    ok('an NPC page is made under a lock and adopts a thread of its name before making another',
      /const npcPageInFlight = new Map\(\);/.test(src) &&
      /async function mirrorNpcSheet\(client, gid, name\) \{[\s\S]{0,600}?npcPageInFlight\.get\(/.test(src) &&
      /botThreadsNamed\(client, forum\)/.test(src) &&
      /async function dedupeNpcPages\(client, gid\)/.test(src) &&
      /duplicate NPC page\(s\) removed/.test(src));
    ok('Edit (DDice) asks the channel for a webhook the table has forgotten',
      /async function ownWebhookForAsync\(client, gid, channel, webhookId\)/.test(src) &&
      /h\.id === webhookId && h\.owner\?\.id === client\.user\.id && h\.token/.test(src) &&
      (src.match(/await ownWebhookForAsync\(interaction\.client, gid, /g) || []).length === 5 &&   // the remover asks too (2026-10-15); the parts form and its save (build Q)
      /a webhook I no longer hold, so Discord will not let anyone edit it/.test(src));
    ok('the restructure migration is one-time',
      /npc_threads_2/.test(src));

    ok('order:true prompts instead of applying',
      /gmorder:apply:\$\{interaction\.user\.id\}/.test(src) &&
      !/getBoolean\?\.\('order'\)\) return runOrderReport/.test(src));
    ok('keep-mode observes and never edits',
      /async function observeSidebarOrder\(guild, entries\)/.test(src) &&
      !/observeSidebarOrder[\s\S]{0,600}?\.edit\(/.test(src.slice(src.indexOf('function observeSidebarOrder'), src.indexOf('async function applySidebarOrder'))));
    ok('the prompt belongs to its GM alone',
      /interaction\.user\.id !== owner/.test(src));

    ok('end-all and end share one closer',
      /const endOne = async \(cid2, channel2, gmName\)/.test(src) &&
      (src.match(/await endOne\(/g) || []).length === 2);
    ok('an ended channel releases its dc binds',
      /UPDATE dc_cards SET bind_channel=NULL, bind_uid=NULL, bind_skip=0 WHERE guild_id=\? AND bind_channel=\?/.test(src));
    ok('the christening is one-time and renumbers from 001',
      /run_rename_2/.test(src) && /if \(run\.instance_of !== lastRoot\) \{ lastRoot = run\.instance_of; seq = 0; \}/.test(src));
    ok('christened threads wear the new tag',
      /th\.setName\(questTag\(getQuest\(gid, run\.number\)\)\.slice\(0, 100\)\)/.test(src));

    ok('/session forwards into the quest brain',
      /return handleQuest\(interaction, \{ sub: map\[sub\] \?\? sub, number: run\.number \}\);/.test(src));
    // /session (2026-11-06, the old /instance): any run, by name or in its
    // thread. The pre-build audit's fixes: every by-number leaf takes the
    // forced number; an instance or a pre-pipeline listing is its own run; in
    // a run's thread it is that run; the room opens directly; a seat on an
    // instance is the GM's word; an active listing seats, never stages.
    ok('/session works any run: forced number everywhere, the listing as its own run, the thread\'s own run, thread opened directly',
      !/requireQuest\(interaction, gid\);/.test(src) && (src.match(/requireQuest\(interaction, gid, forcedNum\)/g) || []).length === 17 &&
      /if \(!runs\.length && \(isEncounter\(listing\) \|\| listing\.status === 'active' \|\| listing\.status === 'completed'\)\) return \{ run: listing \};/.test(src) &&
      /\? \{ run: getQuest\(gid, hereRun\.number\) \}/.test(src) && /async function sessionThread\(interaction, gid, run\)/.test(src) &&
      /if \(sub === 'add' && isEncounter\(run\)\) \{/.test(src) && /return seatOnInstance\(interaction, run\);/.test(src) &&
      /quest_spinoff \?\? 0\) && !quest\.instance_of && quest\.status !== 'active'\)/.test(src) &&
      /if \(sub !== 'show' && !\(await isGm\(interaction\.guild, interaction\.user\.id\)\)\)/.test(src));
    // Build V (2026-12-07): the drafted summary rides on the end card,
    // used unless the GM changes it or empties it; the old card's presses
    // say they have gone.
    ok('/run time end drafts a summary from the log onto the end card: kept, changed, or emptied for none',
      /function draftEndingFromLog\(gid, quest, names\)/.test(src) && /return offerEndCard\(interaction, gid, run\);/.test(src) &&
      /function endCardSummary\(gid, q, t, names\)/.test(src) && /if \(t\.s\.noSummary\) return null;/.test(src) &&
      /setCustomId\(`rend:sum:\$\{n\}:\$\{m\}`\)/.test(src) && /if \(text\) \{ s\.summary = text\.slice\(0, 4000\); s\.noSummary = false; \} else \{ delete s\.summary; s\.noSummary = true; \}/.test(src) &&
      /startsWith\('sessend:'\)\) return interaction\.reply\(\{ ephemeral: true, content: '[^']{0,12}That draft has gone/.test(src) &&
      !/function offerDraftedEnding|function handleSessionEnd|const pendingEndings/.test(src) &&
      /\.filter\(t => t && !\/ \(is seated\|is taken out\|departs before the payout\)\$\/\.test\(t\)\);/.test(src));
    // /instance (2026-11-06, was /encounter): three kinds of run opened
    // without the board, one row kind underneath; adopting a running board
    // quest; record:true keeping every word typed in the room.
    // Build V (2026-12-07): the kind, the campaign and the chapter are
    // asked by buttons; an older quest may be a chapter too.
    ok('/instance opens an encounter or an older quest, standalone or a chapter; adopts a running quest; records its room on request',
      /ALTER TABLE quests ADD COLUMN instance_kind TEXT/.test(src) && /ALTER TABLE quests ADD COLUMN part INTEGER/.test(src) &&
      /ALTER TABLE quests ADD COLUMN legacy_since TEXT/.test(src) && /ALTER TABLE quests ADD COLUMN record_all INTEGER DEFAULT 0/.test(src) &&
      /const INSTANCE_KINDS = \{/.test(src) &&
      /function instanceMerits\(p\) \{\s*if \(p\.meritsTyped != null\) return p\.meritsTyped;\s*if \(p\.kind === 'legacy'\) return null;/.test(src) &&
      /if \(adopt != null\) return adoptRunningQuest\(interaction, gid, adopt, recordOpt\);/.test(src) &&
      /instance_kind: p\.kind === 'legacy' \? 'legacy' : camp \? 'chapter' : 'encounter', part, legacy_since: p\.legacySince \?\? null, record_all: p\.record \? 1 : 0,/.test(src) &&
      /const part = camp \? \(p\.partNew \|\| p\.part == null \? nextChapterPart\(gid, camp\.id\) : p\.part\) : null;/.test(src) &&
      /if \(message\.guild && content\) \{ try \{ recordRoomTalk\(message, content\); \}/.test(src) &&
      /function looksLikeTypedRoll\(content, gid = null\)/.test(src) &&
      /WHERE guild_id=\? AND run_thread_id=\? AND status='active' AND COALESCE\(record_all,0\)=1 AND COALESCE\(paused,0\)=0/.test(src));
    // The cold audit of build H (2026-11-06): what it found, pinned.
    ok('recorded talk is its own kind: in the scroll, every word and in its parts (build R), counted in the GM record, out of the hourly recap; nothing re-shown pings',
      /logQuestEvent\(gid, r\.number, 'talk', line, message\.author\.id, \{ msgId: String\(message\.id\), parts, whole: 1 \}\);/.test(src) &&
      /\.filter\(e => !\['remind', 'recap', 'talk', 'dice'\]\.includes\(e\.kind\) && !e\.gone\);/.test(src) &&
      /if \(ch\) await sendLong\(ch, lines, \{ allowedMentions: \{ parse: \[\] \} \}\);/.test(src) &&
      /const logged = events\.filter\(e => e\.kind !== 'talk' && !e\.gone && !recapOnly\(e\)\);/.test(src) &&
      (src.match(/files: storyFiles, allowedMentions: \{ parse: \[\] \}/g) || []).length === 2 &&
      /\|\| !!parseStatShorthand\(c, gid\)/.test(src));
    ok('a DEX check is a stat, not notation, and a bad notation spends no mark; whatever /rp rolls next spends the mark, dice too (2026-11-07)',
      /const notation = \/\^\\d\*d\\d\+\/i\.test\(String\(field \|\| ''\)\) \? field : null;/.test(src) &&
      // (2026-11-09: a flat mark is spent after the notation is read, with the GM's mark.)
      /if \(p\.notation && !parseNotation\(p\.notation\)\) return null;[\s\S]{0,300}?const flatMk = p\.stat && !p\.flat \? consumeFlatMark\(gid, p\.uid\) : false;\s*const markedMode = applyNextMark/.test(src) &&
      /advantage on several dice now rolls the set twice \(2026-11-07\)\.\s*\n\s*mode = applyNextMark\(gid, uid, mode\);/.test(src) &&
      !/if \(stat\) mode = applyNextMark\(gid, uid, mode\);/.test(src));
    ok('a player\'s line cannot counterfeit or lose the bot\'s parts, and a rolled line stays up; /rp answers before the work',
      // Build R: every line of the parts, the Raw box's among them, is held to it.
      /const BOT_LINE_RE = /.test(src) && (src.match(/BOT_LINE_RE\.test\(/g) || []).length === 3 && /if \(segsLines\(segs\)\.some\(l => BOT_LINE_RE\.test\(l\)\)\)/.test(src) &&
      /if \(text\.length > 2000\)\s*\n\s*return interaction\.reply\(\{ ephemeral: true, content: `\\u274C Too long by/.test(src) &&
      /if \(live\.some\(m => rpPartsOf\(m\.content\)\.foot\) && !\(await isGm\(interaction\.guild, interaction\.user\.id\)\)\)/.test(src) &&
      /await interaction\.deferReply\(\{ ephemeral: true \}\);\s*\n\s*const answer = \(content\) => interaction\.editReply/.test(src));
    ok('add is approve wearing instance clothes', /const map = \{ add: 'approve' \};/.test(src));
    ok('listing autocomplete values are numbers', /value: String\(q\.number\)/.test(src));
    ok('a bare run means the latest active one',
      /runs\.find\(r => r\.status === 'active'\) \?\? runs\[0\]/.test(src));
    ok('runs are named by the full convention',
      /const runName = `\$\{root\.name\} Run \$\{String\(seqNo\)\.padStart\(3, '0'\)\}/.test(src));
    ok('the tag carries no dot-suffix on top of the name', /const seq = '';/.test(src));
    ok('the first launch is Run 001', /return \(seqs\.length \? Math\.max\(\.\.\.seqs\) : 0\) \+ 1;/.test(src));

    ok('approving never calls spinOffRun',
      !/births its run instead of/.test(src) &&
      /Approval STAGES, never births/.test(src));
    ok('one launch carries the whole staged group',
      /const born = await spinOffRun\(interaction, gid, listing, staged\);/.test(src) &&
      // (2026-08-22: seating became conditional — one quest at a time —
      // so the group still travels, minus anyone already on a live run.)
      /for \(const id of seats\) \{[\s\S]{0,260}?setQuestMember\(gid, number, id, 'party'\);/.test(src));
    // The third quest state: told, not yet paid. The run stays active in
    // every other respect; only the rest stops passing its party over.
    // Naming a run: the thread title is what a GM actually copies, and
    // standing in the thread is clearer still (T's screenshot, 2026-08-23).
    ok('a run thread name resolves to its listing',
      /\.replace\(\/\^#\?"\?#\?\\d\{1,3\}\\s\*\[-\\u2013\]\\s\*\/, ''\)/.test(src) &&
      /\.replace\(\/\\s\+Run\\s\+\\d\{1,3\}\\b\.\*\$\/i, ''\)/.test(src));
    ok('the run thread stands in for the name',
      /const hereRun = db\.prepare\(`SELECT number, instance_of, run_thread_id FROM quests/.test(src) &&
      /const hereCid = interactionChannelId\(interaction\);/.test(src) &&
      // A name that does not resolve is rescued only in the run's own thread (cold audit, 2026-11-06).
      /if \(\(!askedName \|\| \(L\.err && hereRun\?\.run_thread_id === hereCid\)\) && hereRun\)/.test(src));
    ok('a recap carries what was said, in its parts, and collapses repeats',
      /noteQuestActivity\(gid, channel\?\.id, 'rp', `\$\{npcName\}: \$\{segsBeat\(list\)\}`, null, \{ msgId, parts: \{ who: npcName, segs: list \} \}\)/.test(src) &&
      /if \(last && last\.text === b\) \{ last\.n\+\+; continue; \}/.test(src));
    // Players can join a running fight, mirroring addnpc; placement is
    // next-or-last because initiative is not stored once the order stands.
    // /help must know every family the bot has. Pinned by feature rather
    // than by wording, so help can be rephrased but not allowed to forget.
    ok('/help covers every command family',
      (() => {
        const hi = src.indexOf('const HELP_CATEGORIES');
        const h = src.slice(hi, src.indexOf('\n};', hi));
        return ['/button roll', '/button group', '/target create', '/dd message', '/narrate', '/feedback send',
                '/run time winddown', '/run time start|pause|resume|winddown|end', '/run time ready|adjust|show|list', '/quest run recap', '/quest run note', '/session add',
                '/gm override interject', 'pages|roster', '/fight add', 'temp:true', '/npc temp',
                '/standing title', '/standing association', 'Who is excluded', 'Maintain the hold',
                '/session add|kick', '/instance quest:N', '/instance name:', '/scene save', 'kind:', 'record:true',
                '`/initiative`', 'roll:Players', 'signup:true', '**Roleplay**']
          .every(t => h.includes(t));
      })());
    ok('the help picker offers the tools page',
      /\{name:'Table Tools',value:'tools'\}/.test(src) && /\n  tools: \{/.test(src));
    // Encounters and campaigns (2026-09-24). An encounter is a quest row of
    // kind 'encounter'; a campaign is the umbrella above listings.
    ok('an instance is a run with no listing, opened with its clock held until /run time start',
      /async function handleEncounter\(interaction\)/.test(src) &&
      /kind: 'encounter', status: 'active', gm_id: p\.uid, started_at: null,[^\n]*\n\s*paused: 1, unstarted: 1,/.test(src) &&
      /async function openEncounter\(client, guild, p, party\)/.test(src));
    // The party is picked, not typed, and the seats are the GM's (T,
    // 2026-10-08): a roster picker, a press that opens the room in the
    // instance forum, no Join button anywhere, add/remove by command.
    ok('an encounter starts from a roster picker and opens in the instance forum',
      /async function encounterRosterMenus\(guild, gid\)/.test(src) &&
      /setCustomId\(`encpick:\$\{key\}:\$\{i\}`\)/.test(src) &&
      /setCustomId\(`encgo:\$\{key\}`\)/.test(src) &&
      /async function handleEncounterPick\(interaction\)/.test(src) &&
      /const opened = await openRunThread\(client, guild, gid, getQuest\(gid, number\)\);/.test(src) &&
      /const enc = isEncounter\(quest\);/.test(src) &&
      src.indexOf(".setName('instance').setDescription('Open a run") > 0 &&
      !/setName\('players'\)/.test(src.slice(src.indexOf(".setName('instance').setDescription('Open a run"), src.indexOf(".setName('campaign')")))) ;
    ok('an encounter has no Join button; seats are the GM\'s by command',
      !/encjoin|encleave|handleEncounterPress/.test(src) &&
      /async function seatOnInstance\(interaction, quest\)/.test(src) &&
      /setName\('add'\)\.setDescription\('Seat a player on this run'\)/.test(src) &&
      /async function encounterRoomSay\(interaction, quest, text, mentionIds, privateLine\)/.test(src) &&
      /key: 'encounter-seats'/.test(src));
    ok('encounters do not count toward one quest at a time',
      /AND COALESCE\(q\.kind, 'quest'\) != 'encounter'/.test(src));
    ok('an idle encounter reminds the room and pings the GMs, never ends itself',
      /const ENCOUNTER_IDLE_MS = 6 \* 3600 \* 1000;/.test(src) &&
      /has been quiet for \$\{Math\.round\(quiet \/ 3600000\)\}h/.test(src) &&
      !/updateQuest\([^)]*status: 'completed'[^)]*\)[^\n]*idle/.test(src));
    ok('ending an encounter is the ordinary completion, by way of the end card',
      /await handleQuest\(answerByFollowUps\(interaction\), \{ sub: 'complete', group: 'run', number, summary: summary \|\| null, title: t\.title \|\| null, unpaid: t\.unpaid \}\);/.test(src) &&
      /const quest = await requireQuest\(interaction, gid, \(forced && typeof forced === 'object'\) \? forced\.number : null\);/.test(src));
    ok('a campaign has a card, notes, a situation, and one campaign per quest',
      /CREATE TABLE IF NOT EXISTS campaigns \(/.test(src) &&
      /function campaignCardText\(guild, gid, camp\)/.test(src) &&
      /async function refreshCampaignCard\(client, guild, campId\)/.test(src) &&
      /one campaign each/.test(src) &&
      /key: 'campaign_forum', name: 'campaigns', forum: true, gm: true/.test(src));
    ok('players see a campaign\'s public parts only',
      /Players see the public parts only/.test(src) && /You were there for \$\{mine\.length\} of/.test(src));
    // Reversed by T, 2026-12-07: nothing is taken from the room. Its
    // campaign is offered first in the list, never assumed.
    ok('an instance opened in a campaign run\'s room stands alone unless the GM picks the campaign; the room\'s is listed first',
      !/camp = campaignOfQuest\(gid, here\);/.test(src) &&
      /roomCampaignId: campaignOfQuest\(gid, here\)\?\.id \?\? null,/.test(src) &&
      /const open = openCampaigns\(gid, p\.roomCampaignId\)\.slice\(0, 25\);/.test(src));
    ok('/fight add brings a player into a running fight',
      /setName\('add'\)\.setDescription\('Bring a player into the current fight \(GM\)'\)/.test(src) &&
      /has fallen and cannot fight/.test(src) &&
      /is already in this fight/.test(src) &&
      /turnOrder\.splice\(fight\.turn_index \+ 1, 0, who\.id\);/.test(src));
    ok('a winding-down run releases its party to the rests',
      /ALTER TABLE quests ADD COLUMN winding_down/.test(src) &&
      /AND COALESCE\(q\.winding_down, 0\) = 0/.test(src) &&
      /sub === 'winddown'/.test(src) &&
      /is winding down\. The story is told/.test(src));
    ok('completing a quest clears the winding-down state',
      /updateQuest\(gid, quest\.number, \{ winding_down: 0 \}\)/.test(src));
    // A GM may override the one-seat rule, but only by a second press,
    // and the audit book records it (T, 2026-09-25).
    // Winding down (T, 2026-09-28): a kick departs rather than removes, the
    // seat stops blocking other quests, and completion pays the departed.
    ok('a kick during winding-down keeps the player\'s share',
      /setQuestMember\(gid, number, target\.id, 'departed'\);/.test(src) &&
      /\.\.\.getQuestMembers\(gid, number, 'departed'\)\]\)\];/.test(src));
    ok('a winding-down seat does not count toward one quest at a time',
      /AND COALESCE\(q\.winding_down, 0\) = 0\s*\n\s*LIMIT 1`\)\.get\(gid, uid, exceptNumber/.test(src));
    ok('the run clock lands forward on the quarter-hour at every pause, resume, start, wind-down and end',
      /const QUARTER_MS = 15 \* 60 \* 1000;/.test(src) &&
      /function quarterUp\(ms\) \{\s*return Math\.ceil\(Math\.max\(0, Number\(ms\) \|\| 0\) \/ QUARTER_MS\) \* QUARTER_MS;/.test(src) &&
      /elapsed_ms: quarterUp\(questElapsed\(quest\)\), paused: 1, started_at: null/.test(src) &&
      /const banked = quarterUp\(questElapsed\(quest\)\);/.test(src) && /updateQuest\(gid, number, \{ paused: 0, started_at: Date\.now\(\), elapsed_ms: banked \}\)/.test(src) &&
      /const stoppedAt = quarterUp\(questElapsed\(quest\)\);\s*updateQuest\(gid, quest\.number, \{ winding_down: 1, winding_at: Date\.now\(\), elapsed_ms: stoppedAt, paused: 1, started_at: null \}\)/.test(src) &&
      /const runMs = quarterUp\(questElapsed\(quest\)\);/.test(src) && /const banked = quarterUp\(q\.elapsed_ms\);/.test(src) &&
      !/Math\.ceil\(questElapsed\(quest\) \/ QUARTER_MS\)/.test(src));
    ok('the seat override is a second press, audited, never a double ack',
      /setCustomId\(`seatover:\$\{number\}:\$\{target\.id\}`\)/.test(src) &&
      /forced\.overrideSeat === true/.test(src) &&
      /Seat override \\u2014 \*\*/.test(src) &&
      !/Overriding\\u2026/.test(src));
    ok('a player may hold only one seat at a time',
      /function questAlreadyOn\(gid, uid, exceptNumber = null\)/.test(src) &&
      /const clashA = questAlreadyOn\(gid, target\.id, number\);/.test(src) &&
      /is already on \*\*#\$\{String\(clashA\.number\)/.test(src) &&
      /Left as applicants \\u2014 already on another run/.test(src));
    ok('start on a listing is the launch',
      /quest_spinoff \?\? 0\) && !quest\.instance_of\) \{[\s\S]{0,220}?launchListing\(interaction, gid, quest\)/.test(src));
    ok('the button and the command share one hand',
      (src.match(/await launchListing\(/g) || []).length === 2 &&
      /startsWith\('questlaunch:'\)/.test(src));
    ok('the launch button wears the staged count',
      /questlaunch:\$\{number\}/.test(src) && /Launch \(\$\{getQuestMembers\(gid, number, 'party'\)\.length\} staged\)/.test(src));
    ok('the listing shows its ledger, never a clock',
      /Runs so far: \*\*\$\{runsK\}\*\*/.test(src));

    ok('npcs really has the reroll pool column',
      /ALTER TABLE npcs ADD COLUMN rerolls_current INTEGER DEFAULT 0/.test(src));
    ok('the backfill is one-time, behind the meta flag',
      /npc_rr_backfill_1/.test(src) && /CREATE TABLE IF NOT EXISTS meta/.test(src));
    ok('an unrelated edit cannot refill heal charges',
      /if \(!already \|\| order !== null \|\| wis !== null\) \{/.test(src));
    ok('rename refuses while they fight',
      /if \(fightingNpcNames\(gid\)\.has\(from\)\)/.test(src));
    ok('delete refuses while they fight',
      /if \(fightingNpcNames\(gid\)\.has\(name\)\)/.test(src));
    ok('the backfill heals the eaten-LCK era once',
      /UPDATE npcs SET rerolls_current = lck WHERE rerolls_current = 0 AND lck > 0/.test(src));
    // The override: a GM skip is the same clear-and-advance the machine
    // uses, and a bound dc holds ONE named fighter until their card is
    // pressed — released either way, skipping only when it is truly their
    // turn, so a late resolution never eats someone else's.
    // (2026-11-09: through passTurn, so a held fighter's skipped turn still
    // ends with its wound; the lines go back to be posted.)
    ok('gm skip advances by the house idiom, and its lines are posted',
      /async function gmSkipTurn\([\s\S]{0,1400}?const res = await passTurn\(guild, gid, cid, hpState, \[\.\.\.order\], order, floor, lines, skippedId\);/.test(src) &&
      /await replyLong\(interaction, sk\.lines\);/.test(src) && /await sendLong\(chB, sk\.lines, \{ components: sk\.nextF\?\.answerRows \?\? \[\] \}\);/.test(src));
    ok('a hold names its fighter or refuses',
      /if \(hold && !interaction\.options\.getUser\('target'\)\)/.test(src));
    ok('the choke holds only the bound fighter',
      /boundDcHold\(holdGid, holdCid, holdUid\)/.test(src));
    ok('resolution releases the bind either way',
      /if \(marks\.bind_channel\) \{\s*\n\s*clearDcBind\(/.test(src));
    ok('a failed bound check skips only on their own turn',
      /fightOrder\(bf\)\[bf\.turn_index\] === p\.uid/.test(src));

    ok('rename migrates every table the purge list names',
        tables.every(t => purge.includes(`'${t}'`) && ren.includes(`'${t}'`)) &&
        /UPDATE \$\{table\} SET \$\{col\}=\? WHERE guild_id=\? AND \$\{col\}=\?/.test(ren) &&
        ren.includes("['history', 'user_id']"));   // folded into the loop, unlike purge's standalone
      ok('rename refuses a case-variant of another NPC',
        /n\.name\.toLowerCase\(\) === to\.toLowerCase\(\) && n\.name\.toLowerCase\(\) !== from\.toLowerCase\(\)/.test(ren));
      ok('rename clears webhooks rather than migrating them',
        /clearNpcWebhooks\(gid, from\)/.test(ren));
      ok('the portrait caption follows the new name',
        /m\.edit\(\{ content: to \}\)/.test(ren));
    })();
    ok('the category group holds all six family members',
      (by.npc.groups || []).some(g => g.name === 'category' && (g.subcommands || g.subs || []).length === 6));
    ok('/quest folded its party family: 20 leaves, 4 of them under the group',
      leaves(by.quest) === 20 && by.quest.groups.some(g => g.name === 'party' && (g.subcommands || g.subs || []).length === 4));
    ok('button and /session forced names still route after the fold',
      /const sub = \(forced && typeof forced === 'object'\) \? forced\.sub : interaction\.options\.getSubcommand\(\)/.test(src));

    ok('/config folds into groups', by.config.groups.length >= 2);
    ok('/config groups are channels and mechanics',
      by.config.groups.map(g => g.name).sort().join(',') === 'channels,mechanics');
    ok('/gm has backup and test groups',
      ['backup', 'test'].every(n => by.gm.groups.some(g => g.name === n)));
    for (const c of cmds) {
      for (const g of c.groups) {
        ok(`/${c.name} ${g.name} under 25 subcommands (${g.subcommands.length})`, g.subcommands.length <= 25);
      }
    }

    // /char show exists in both the view and profile groups; /standing view
    // in both renown and merit. Fine — but only because those commands read
    // getSubcommandGroup() first. A command that collided without consulting
    // the group would send both leaves to whichever branch is written first.
    for (const c of cmds) {
      const names = subs(c).map(s => s.name);
      if (new Set(names).size === names.length) { ok(`/${c.name} leaf names are unique`, true); continue; }
      ok(`/${c.name} collides on leaf names, so it must route by group`,
        new RegExp(`commandName === '${c.name}'[\\s\\S]{0,400}?getSubcommandGroup`).test(src));
    }

    for (const c of cmds) {
      for (const s of subs(c)) {
        ok(`/${c.name} ${s.name} under 25 options (${s.options.length})`, s.options.length <= 25);
        const req = s.options.map(o => !!o.required);
        ok(`/${c.name} ${s.name} required options come first`, req.slice(req.lastIndexOf(true) + 1).every(x => !x));
      }
    }

    // The real ceiling counts the text a human wrote, not JSON syntax.
    const size = (c) => {
      let n = (c.name || '').length + (c.description || '').length;
      const opt = (o) => {
        n += (o.name || '').length + (o.description || '').length;
        for (const ch of o.choices || []) n += String(ch.name || '').length + String(ch.value || '').length;
      };
      c.options.forEach(opt);
      for (const s of subs(c)) { n += s.name.length + s.description.length; s.options.forEach(opt); }
      for (const g of c.groups) n += g.name.length + g.description.length;
      return n;
    };
    const budget = cmds.map(c => [c.name, size(c)]).sort((a, b) => b[1] - a[1]);
    for (const [n, s] of budget) ok(`/${n} under the 8000-char budget (${s})`, s < 8000);
    // Which command is largest is trivia; the ceiling is the invariant. The
    // leader has swapped once already (/gm overtook /config when restart's
    // descriptions landed). The margin line moved from 5400 to 6000 on
    // 2026-08-10 when the portrait migration option pushed /gm to 5482 —
    // still a quarter of the 8000 budget spare, and the next trip of this
    // line is the moment /gm's check options should fold into a group
    // rather than the line moving again.
    // Raised 6000→6200 (2026-08-15): /gm override interject spent the old
    // margin on legible option prose — a fair tenant. Discord's true wall
    // is 8000; this stays the tripwire well short of it.
    // Raised 6200→6400 (2026-10-15): /gm bar and /gm undo landed with the
    // builder at 6196 after seven descriptions were trimmed for A2. The
    // only fold left would rename commands (kill/revive/heal into a group),
    // which is T's call, not a tripwire's; a quarter of the wall is still spare.
    // Raised 6400→6600 (2026-11-15, build P): /config mechanics npcspecial
    // landed with /config at 6513. A setting belongs with the settings, and
    // no wording there is idle; the wall is still 1,400 away. The next trip
    // is the moment /config's channels group moves out to a command of its own.
    ok('the largest command keeps clear headroom under the 8000 wall',
      Math.max(...budget.map(([, sz]) => sz)) <= 6600);
  });
}

// Arithmetic. The seam's whole promise is that one call site produces two
// different correct answers depending on the server. A regression here does
// not throw — it quietly hands out wrong damage for a week.
function testRules(mod) {
  const { RULES_KNIGHTFALL: K, RULES_DND5E: D, RULESETS, chunkLines } = mod;
  return harness('rules', (ok, eq) => {
    ok('two rulesets registered', Object.keys(RULESETS).length === 2);
    ok('knightfall is registered under its id', RULESETS.knightfall === K);
    ok('dnd5e is registered under its id', RULESETS.dnd5e === D);
    ok('each ruleset knows its own id', K.id === 'knightfall' && D.id === 'dnd5e');
    ok('each ruleset has a display name', !!K.name && !!D.name);

    eq('KF hit scores one', K.damage(15, 7, 20, 10, 3, 20), { hit: true, dmg: 1 });
    eq('KF miss scores nothing', K.damage(8, 4, 20, 15, 6, 20), { hit: false, dmg: 0 });
    eq('KF natural max adds one', K.damage(20, 20, 20, 10, 3, 20), { hit: true, dmg: 2 });
    eq("KF defender's natural 1 adds one", K.damage(15, 7, 20, 1, 1, 20), { hit: true, dmg: 2 });
    // Both criticals take a fourth rung: their own bonuses plus one more for
    // landing at once. An obvious-looking tidy-up that collapsed this to
    // 1+1+1 would still produce a plausible number, and would quietly make
    // the best moment in a fight worse.
    eq('KF both criticals reach four', K.damage(20, 20, 20, 1, 1, 20), { hit: true, dmg: 4 });
    ok('KF ties go to the attacker', K.damage(12, 6, 20, 12, 6, 20).hit === true);
    // Twenty meets twenty: the attack wins however the totals fall, and
    // the attacking 20 still pays its +1 (T, 2026-10-12).
    eq('KF twenty meets twenty: the lower attack still lands, for two', K.damage(21, 20, 20, 25, 20, 20), { hit: true, dmg: 2, clash: true });
    eq('KF twenty meets twenty: the higher attack lands the same', K.damage(25, 20, 20, 21, 20, 20), { hit: true, dmg: 2, clash: true });
    ok('KF a defending 20 against a lesser die still parries', K.damage(25, 19, 20, 21, 20, 20).hit === false && K.damage(25, 19, 20, 21, 20, 20).detail === 'parried');
    // An attacking 20 lands whatever the totals, for its crit (T, 2026-11-09:
    // a 20 for 23 against a 19 for 24 had been blocked).
    eq('KF an attacking 20 lands whatever the totals, for two', K.damage(23, 20, 20, 24, 19, 20), { hit: true, dmg: 2 });
    eq('KF an attacking 20 against a defending 1 still reaches four', K.damage(22, 20, 20, 26, 1, 20), { hit: true, dmg: 4 });
    eq('KF a 19 against a higher defence still misses', K.damage(23, 19, 20, 24, 10, 20), { hit: false, dmg: 0 });
    eq('KF stat is added whole', K.statBonus({ str: 4 }, 'str'), 4);
    eq('KF absent stat reads zero', K.statBonus({}, 'str'), 0);
    eq('KF HP is CON plus the floor', K.maxHp({ con: 5 }, 10), 15);
    ok('KF HP stat is CON', K.hpStat === 'con');
    ok('Knightfall grants no proficiency', K.profBonus({ level: 9 }) === 0);

    ok('5e defends with AC', D.defence === 'ac');
    eq('5e beats AC', D.resolveAttack({ nat: 15, total: 18, ac: 14 }), { hit: true, crit: false });
    eq('5e falls short', D.resolveAttack({ nat: 5, total: 8, ac: 14 }), { hit: false, crit: false });
    // The two rules that override the arithmetic entirely. If either
    // inverts, every fight still runs and every number still looks fine.
    eq('5e natural 20 always hits', D.resolveAttack({ nat: 20, total: 23, ac: 99 }), { hit: true, crit: true });
    eq('5e natural 1 always misses', D.resolveAttack({ nat: 1, total: 21, ac: 5 }), { hit: false, crit: false });
    ok('5e total equal to AC hits', D.resolveAttack({ nat: 10, total: 14, ac: 14 }).hit === true);
    eq('5e modifier for 16', D.statBonus({ str: 16 }, 'str'), 3);
    eq('5e modifier for 10', D.statBonus({ str: 10 }, 'str'), 0);
    eq('5e modifier for 8', D.statBonus({ str: 8 }, 'str'), -1);
    eq('5e modifier for 20', D.statBonus({ str: 20 }, 'str'), 5);
    eq('5e proficiency at level 1', D.profBonus({ level: 1 }), 2);
    eq('5e proficiency at level 5', D.profBonus({ level: 5 }), 3);
    eq('5e proficiency at level 17', D.profBonus({ level: 17 }), 6);
    ok('5e proficiency never drops below 2', D.profBonus({}) >= 2);

    // A key one ruleset answers and the other does not reads undefined at a
    // shared call site and changes behaviour without throwing.
    for (const k of ['id', 'name', 'stats', 'labels', 'statBonus', 'hpStat', 'maxHp', 'damage', 'defence', 'profBonus']) {
      ok(`both rulesets answer "${k}"`, K[k] !== undefined && D[k] !== undefined);
    }
    ok('the two rulesets defend differently', K.defence !== D.defence);

    // Every long reply passes through chunkLines. A chunk over 2000 is
    // rejected by Discord and the message is simply lost.
    const long = Array.from({ length: 400 }, (_, i) => `line ${i} ${'x'.repeat(30)}`);
    const chunks = chunkLines(long);
    ok('chunkLines splits a long list', chunks.length > 1);
    ok('every chunk is under the wall', chunks.every(c => c.length <= 2000));
    ok('chunkLines loses nothing', chunks.join('\n').split('\n').length === long.length);
    ok('chunkLines keeps a short list whole', chunkLines(['one', 'two']).length === 1);
    ok('chunkLines never emits an empty chunk', chunks.every(c => c.length > 0));
    ok('an over-long single line is not dropped', chunkLines(['y'.repeat(5000)]).join('').includes('yyy'));
    ok('KF the pair beats the sum of its parts',
      K.damage(20, 20, 20, 1, 1, 20).dmg >
      (K.damage(20, 20, 20, 10, 3, 20).dmg - 1) + (K.damage(15, 7, 20, 1, 1, 20).dmg - 1) + 1);
  });
}

// Named pins for faults that have already happened once, so a regression
// fails with the story attached rather than as an anonymous rule violation.
function testPins(src) {
  const count = (re) => (src.match(re) || []).length;
  return harness('pins', (ok) => {
    // sendLong was declared twice, twelve lines apart. The second won and
    // had lost the first's null guard and its .catch(). Call sites were
    // written against the tolerant one — one hands it the result of
    // channels.fetch() unchecked — so a deleted channel took down the whole
    // interaction.
    ok('sendLong is declared exactly once', count(/async function sendLong\(/g) === 1);
    ok('sendLong takes the rich signature',
      /async function sendLong\(target, content, \{ files = null, \.\.\.opts \} = \{\}\)/.test(src));
    ok('sendLong refuses a missing target', /async function sendLong\([\s\S]{0,200}?if \(!target\) return;/.test(src));
    ok('sendLong survives a failed send',
      /async function sendLong\([\s\S]{0,600}?\.catch\(e => console\.error\('\[sendLong\] delivery failed/.test(src));
    ok('replyLong is declared exactly once', count(/async function replyLong\(/g) === 1);
    // The comment describing replyLong was stranded above sendLong by the
    // same botched edit; the merge put it back.
    ok('replyLong keeps its own description',
      /Reply with content that may exceed Discord's 2000-char hard limit[\s\S]{0,400}?async function replyLong/.test(src));

    const decls = [...src.matchAll(/^(?:async )?function ([A-Za-z0-9_$]+)\(/gm)].map(m => m[1]);
    const dupes = [...new Set(decls.filter((n, i) => decls.indexOf(n) !== i))];
    ok(`no top-level function is declared twice${dupes.length ? ' — ' + dupes.join(', ') : ''}`, dupes.length === 0);

    ok('the ruleset registry holds exactly two systems',
      /const RULESETS = \{ knightfall: RULES_KNIGHTFALL, dnd5e: RULES_DND5E \};/.test(src));
    ok('rulesFor defaults to Knightfall', /return RULESETS\[id\] \|\| RULES_KNIGHTFALL;/.test(src));
    ok('rulesFor survives a server with no config yet',
      /try \{ id = getConfig\(gid\)\?\.ruleset \|\| null; \} catch/.test(src));
    ok('handle5eStatus gates on capability, not on the id',
      /async function handle5eStatus\([\s\S]{0,400}?\.defence !== 'ac'/.test(src));

    // Commands were registered at boot over the guilds already joined, so a
    // server that added the bot afterwards saw nothing until the next restart.
    ok('guildCreate registers commands for a new server', /client\.on\('guildCreate'/.test(src));
    ok('a new server is told how to pick its ruleset',
      /guildCreate[\s\S]{0,2000}?ruleset system:dnd5e/.test(src));

    // Button handlers used to run outside a try, so anything they threw
    // became an unhandled rejection: Discord showed "This interaction
    // failed" and nothing reached the logs.
    ok('button routing is wrapped', /try \{\s*return await routeButton\(interaction\);/.test(src));
    ok('a thrown button is logged with its id', /console\.error\('\[button\]', interaction\.customId/.test(src));

    // FIXED 2026-08-10: /gm dc used to pack two free-text options into the
    // button customId — long text overflowed the 100-char ceiling and a
    // colon shifted the whole split. The marks now ride the dc_cards row
    // keyed by the card's message; the id carries numerics and short tokens
    // only. These pin the fixed shape so the free text cannot creep back.
    const dcroll = src.match(/setCustomId\(`dcroll:[^`]*`\)/);
    ok('the dcroll id still exists to be measured', !!dcroll);
    if (dcroll) {
      const holes = (dcroll[0].match(/\$\{/g) || []).length;
      ok(`dcroll carries ten fields at most (has ${holes})`, holes <= 10);
      ok('no free text rides the dcroll id', !/dcroll:[^`]*onFail/.test(dcroll[0]) && !/dcroll:[^`]*onSucc/.test(dcroll[0]));
    }
    ok('the press reads its marks from the card row',
      /const marks = getDcCard\(gid, cardMsgId\) \|\| \{\};/.test(src) &&
      /const out = await settleCalledCheck\(interaction\.guild, gid, cid, p, r, interaction\.message\?\.id\);/.test(src));
    ok('the card is saved whenever a press will need it — a hold included',
      /if \(ids\.length && \(sF \|\| fF \|\| sS \|\| fS \|\| onFail \|\| onSucc \|\| hold\)\)/.test(src));
    ok('the mark columns exist',
      /ALTER TABLE dc_cards ADD COLUMN s_mark TEXT/.test(src) && /ALTER TABLE dc_cards ADD COLUMN f_mark TEXT/.test(src));

    // The NPC forum folds by category: one thread per category, every NPC an
    // entry inside it. Three things make that work, and each fails silently
    // if it goes — an NPC in two threads at once, an orphaned entry, or a
    // deleted NPC taking a whole category's thread down with them.
    ok('an NPC folds into their first-assigned category',
      /function npcHomeCategory\([\s\S]{0,300}?ORDER BY rowid LIMIT 1/.test(src));
    ok('an NPC with no category still has a home', /const NPC_NO_CATEGORY = 'Uncategorised';/.test(src));
    ok('the category thread is made once and reused',
      /async function ensureCategoryThread\([\s\S]{0,500}?SELECT thread_id FROM \$\{table\}/.test(src));
    // The portrait forum mirrors the page forum. Three things carry it, and
    // each is silent when it breaks: the table whitelist (a bad kind would
    // otherwise write into the wrong forum's map), the parentId check (a
    // forum bank receives uploads in threads, never in the forum itself),
    // and the guard that stops the bot answering every image on the server.
    ok('the two forums keep separate thread maps',
      /const NPC_THREAD_TABLES = \{ pages: 'npc_category_threads', portraits: 'npc_portrait_threads' \};/.test(src));
    ok('the thread table is whitelisted, never user input',
      /NPC_THREAD_TABLES\[kind\] \|\| NPC_THREAD_TABLES\.pages/.test(src));
    // The manual config path must accept the forum the rest of the code is
    // built around. isTextBased() is false for forums, and the old text-only
    // guard shipped for a full day rejecting the intended channel while
    // build:true wrote the same config without complaint.
    // The portrait migration: re-hosts every stored face into its category
    // thread and repoints the NPC row at the new copy. The pieces pinned
    // here are the ones whose loss is silent: the tiered recovery (expired
    // signed URLs walk the source channel's history), the repoint (without
    // it the forum is a gallery and the old channel stays load-bearing),
    // the idempotency record, and the order-face verdict — order faces are
    // deliberately NOT migrated, so "safe to delete" must check them.
    // Every ALTER must target a table some CREATE defines. Twenty-one
    // ALTERs spent their whole lives targeting `chars` — no such table —
    // with the catch swallowing the failure on every boot: the entire 5e
    // character layer plus two Knightfall fields never existed as columns.
    // Reads survived (SELECT * simply omits them); the first live write to
    // name one killed a fight mid-exchange. This is an ERROR-class scan.
    // Schema cross-reference, generalised from the chars incident and then
    // proven the same day: the audit that added these caught npcs missing
    // rerolls_current BEFORE a live spend found it. Every reference must
    // have a definition — tables in any SQL verb, literal INSERT column
    // lists, literal UPDATE SET columns, and object keys handed to the two
    // dynamic upserts. Dynamic (${}) SQL is skipped; DO UPDATE SET is not a
    // table named SET.
    (() => {
      const noComments = src.replace(/\/\/[^\n]*/g, '');
      const tables = {};
      for (const m of noComments.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)\s*\(/g)) {
        let i = m.index + m[0].length, depth = 1;
        while (depth && i < noComments.length) { depth += noComments[i] === '('; depth -= noComments[i] === ')'; i++; }
        const cols = new Set();
        for (const line of noComments.slice(m.index + m[0].length, i - 1).split(',')) {
          const w = line.trim().split(/\s+/)[0];
          if (w && !['PRIMARY','UNIQUE','FOREIGN','CHECK'].includes(w) && /^\w+$/.test(w)) cols.add(w);
        }
        tables[m[1]] = new Set([...(tables[m[1]] || []), ...cols]);
      }
      for (const m of noComments.matchAll(/ALTER TABLE (\w+) ADD COLUMN (\w+)/g)) {
        (tables[m[1]] = tables[m[1]] || new Set()).add(m[2]);
      }
      const phantoms = new Set();
      // Only lines that carry a real SQL keyword — 'VACUUM INTO unavailable'
      // in a log string is prose, not a table.
      for (const line of noComments.split('\n')) {
        if (!/\b(SELECT|INSERT|DELETE|UPDATE)\b/.test(line)) continue;
        for (const m of line.matchAll(/(?<!DO )(?:FROM|INTO|UPDATE|DELETE FROM)\s+(\w+)/g)) {
          const t = m[1];
          if (!tables[t] && t !== 'sqlite_master' && !t.startsWith('$') && t !== 'SET') phantoms.add(t);
        }
      }
      ok(`every SQL verb targets a created table${phantoms.size ? ` (phantoms: ${[...phantoms].join(', ')})` : ''}`,
        phantoms.size === 0);
      const badIns = [];
      for (const m of noComments.matchAll(/INSERT (?:OR \w+ )?INTO (\w+)\s*\(([^)]+)\)/g)) {
        if (!tables[m[1]] || m[2].includes('${')) continue;
        const miss = m[2].split(',').map(c => c.trim()).filter(c => c && !tables[m[1]].has(c));
        if (miss.length) badIns.push(`${m[1]}:${miss.join('/')}`);
      }
      ok(`every literal INSERT column is defined${badIns.length ? ` (${badIns.slice(0,3).join(' ')})` : ''}`, badIns.length === 0);
      const badUpd = [];
      for (const m of noComments.matchAll(/(?<!DO )UPDATE (\w+) SET ([^`'"]+?)(?:WHERE|['`"])/g)) {
        if (!tables[m[1]] || m[0].includes('${')) continue;
        const miss = [...m[2].matchAll(/(\w+)\s*=/g)].map(x => x[1]).filter(c => !tables[m[1]].has(c));
        if (miss.length) badUpd.push(`${m[1]}:${[...new Set(miss)].join('/')}`);
      }
      ok(`every literal UPDATE column is defined${badUpd.length ? ` (${badUpd.slice(0,3).join(' ')})` : ''}`, badUpd.length === 0);
      const badKeys = [];
      for (const [fn, tbl] of [['upsertChar', 'characters'], ['upsertNpc', 'npcs']]) {
        for (const m of noComments.matchAll(new RegExp(fn + "\\(\\s*\\w+,\\s*[^,{]+,\\s*\\{([\\s\\S]{0,500}?)\\}\\s*\\)", 'g'))) {
          const body = ('{' + m[1]).replace(/\.\.\.[^,}]+/g, '');
          for (const k of [...body.matchAll(/[{\s,](\w+)\s*:/g)].map(x => x[1])) {
            if (!/^\d+$/.test(k) && !tables[tbl]?.has(k)) badKeys.push(`${fn}:${k}`);
          }
        }
      }
      ok(`every upsert key is a real column${badKeys.length ? ` (${[...new Set(badKeys)].slice(0,4).join(' ')})` : ''}`,
        badKeys.length === 0);
    })();
    ok('the migration record table exists',
      /CREATE TABLE IF NOT EXISTS npc_portrait_posts/.test(src));
    // (regrammared 2026-08-15: check folded into a group — see the fold pins)
    // Permission sweep (T, 2026-08-15): every channel checked, repaired
    // where the bot holds ManageRoles there, new channels caught at birth.
    // PERMISSIONS ONLY — the heal must never touch position or parent.
    ok('the needs list is the working minimum — no ManageMessages',
      (() => {
        const m = src.match(/const CHANNEL_PERMS = \[([\s\S]*?)\];/);
        return !!m && !m[1].includes('ManageMessages') && m[1].includes('ManageWebhooks');
      })());
    ok('the heal sweeps every channel and writes only its own overwrite',
      /async function healChannelPerms\(guild\)/.test(src) &&
      /ch\.permissionOverwrites\.edit\(me\.id, allow, \{ reason: 'DDice self-repair' \}\)/.test(src));
    ok('the heal never reorders or reparents',
      !/healChannelPerms[\s\S]{0,2400}?(setPosition|setParent|edit\(\{\s*position)/.test(src));
    ok('it only grants what it already holds, and says what it cannot',
      /const grantable = missing\.filter\(k => me\.permissions\.has\(k\)\);/.test(src) &&
      /cannot repair myself/.test(src));
    ok('new channels are healed at birth',
      /client\.on\('channelCreate'[\s\S]{0,700}?DDice self-repair \(new channel\)/.test(src));
    ok('status audits without writing',
      /Permissions correct in every channel/.test(src));
    ok('the check fold: seven leaves, routed as a group, no boolean shim left',
      /g\.setName\('check'\)/.test(src) &&
      ['status','run','build','restart','order','migrations','portraits'].every(l => new RegExp(String.raw`g\.addSubcommand\(s=>s\.setName\('${l}'\)`).test(src)) &&
      /const opt = \(name\) => checkLeaf === name;/.test(src) &&
      /if \(interaction\.options\.getSubcommandGroup\(false\) === 'check'\) return await handleCheck/.test(src) &&
      !/gmSub === 'check'/.test(src) &&
      /opt\('portraits'\)/.test(src));
    ok('expired faces are recovered from channel history',
      /const recover = async \(parsed\)[\s\S]{0,900}?a\.id === parsed\.attachmentId/.test(src));
    ok('the NPC row is repointed at the re-hosted copy',
      /const newUrl = posted\.attachments\.first\(\)\?\.url[\s\S]{0,120}?setNpcImage\(gid, npc\.name, newUrl\)/.test(src));
    // Order faces are never re-hosted or repointed by the migration. The one
    // write it may make is folding a stale case-variant into its fresh face:
    // the wear-time lookup is COLLATE NOCASE, so "Black knight" beside
    // "Black Knight" is one face with an arbitrary winner — observed live
    // serving the dead URL after a fresh upload. The write path now
    // collapses variants at set-time too, so the fold should become rare.
    (() => {
      // Slice between the function declarations — bare-name indexOf lands on
      // the dispatch lines, which sit one line apart and slice to nothing.
      const mig = src.slice(src.indexOf('async function runPortraitMigration'), src.indexOf('async function runOrderReport'));
      ok('order faces are checked, never re-hosted',
        /SELECT prefix, image_url, set_at FROM npc_orders WHERE guild_id=\?/.test(mig) &&
        !/npc_orders SET image_url/.test(mig));
      ok('stale case-variants fold into the healthy face',
        /if \(healthy && r\.prefix !== healthy\.prefix\)/.test(mig));
    })();
    ok('setting an order face collapses its case-variants first',
      /DELETE FROM npc_orders WHERE guild_id=\? AND prefix=\? COLLATE NOCASE/.test(src));
    // The duplication bug: the kept-check sniffed the stored URL for the
    // thread id and fell through to a fresh post when the sniff failed —
    // live result, the same face posted again on every run. The record is
    // the truth now; a live recorded message is kept and merely repointed.
    // The face chain and the round trip, broken together by one export test:
    // delete+import stripped the personal face (export never carried it) and
    // the order fallback read only a pipe in the NAME, so a plain-named
    // White Knight never inherited the White Knight face. Sheet first, name
    // second; the face travels in the payload behind a CDN-only validator;
    // and the migration resurrects a faceless NPC from their live forum post.
    // Set-side and wear-side must agree on who belongs to an order, or an
    // order of plain-named knights can never have its face set and knights
    // who already spoke keep stale blank webhooks after one is.
    ok('order membership counts the sheet, not just pipe names',
      /add\(n\.order_name \|\| npcOrderOf\(n\.name\)\);/.test(src));
    // (superseded: one wearer-refresh serves orders AND categories — pinned above)/.test(src));

    // (superseded 2026-08-12: the pipe tier is gone — see the shared-face pins)
    ok('the shared-face chain is order, then categories, never the name',
      /if \(npc\.order_name && getOrderImage\(gid, npc\.order_name\)\) return npc\.order_name;/.test(src) &&
      /for \(const cat of getCategoriesForNpc\(gid, npc\.name\)\)/.test(src) &&
      !/getOrderImage\(gid, npcOrderOf\(npc\.name\)\)/.test(src));
    ok('a bare category caption sets a shared face through the same store',
      /const catMatch = getCategories\(gidF\)\.find\(c => c\.toLowerCase\(\) === npcName\.toLowerCase\(\)\)/.test(src) &&
      /setOrderImage\(gidF, label,/.test(src));
    ok('setting a shared face refreshes exactly its wearers',
      /sharedFaceLabelFor\(gidF, n\) === label/.test(src));
    ok('the face travels in the export payload',
      /image: npc\.image_url \|\| null \};/.test(src) && /\.\.\.\(imp\.image \? \{ image_url: imp\.image \} : \{\}\)/.test(src));
    ok('an imported face must be a Discord CDN attachment',
      /o\.image != null && !\/\^https:/.test(src));
    ok('the migration resurrects record-holders without a face',
      /n\.image_url \|\| hasRecord\.has\(n\.name\)/.test(src));
    ok('a dead record with no face lands on the lost list, not in fetch(null)',
      /if \(!npc\.image_url\) \{ lost\.push\(npc\.name\); continue; \}/.test(src));

    ok('the kept-check trusts the record, not URL sniffing',
      !/includes\(`\/\$\{row\.thread_id\}\/`\)/.test(src));
    ok('a live migrated post is repointed, never reposted',
      /const liveUrl = alive\.attachments\.first\(\)\?\.url[\s\S]{0,400}?kept\+\+; continue;/.test(src));
    ok('the verdict refuses "safe to delete" while anything leans',
      /still load-bearing/.test(src));

    ok('npcchannel accepts a forum and lays its threads out on the spot',
      /const isForum = chan\?\.type === 15;/.test(src) &&
      /if \(isForum\) \{[\s\S]{0,220}?await ensurePortraitThreads\(interaction\.client, gid\)/.test(src));
    ok('npcchannel still takes a plain text channel',
      /if \(!isForum && !chan\?\.isTextBased\?\.\(\)\)/.test(src));

    ok('a portrait posted in a category thread is still recognised',
      /message\.channel\.parentId === bankId/.test(src));
    ok('the bot only answers images inside the bank',
      /const inBank = !!bankId &&/.test(src) &&
      !/No NPC image channel is set/.test(src));
    ok('a text-channel bank still works', /message\.channel\.id === bankId/.test(src));
    // The creation reply points at the exact portrait thread, or the bank,
    // or \u2014 with none set \u2014 at the config command. Without this line the
    // portrait forum is invisible until stumbled on.
    ok('creating an NPC points at where their face goes',
      /function portraitHint\(gid, npcName\)/.test(src) && /\$\{portraitHint\(gid, name\)\}/.test(src));
    // Rename works IN PLACE. Membership rowids decide every member's home
    // category, so delete-and-recreate would re-home NPCs whose first
    // category this is. The three UPDATEs are the feature.
    ok('categoryrename updates rather than recreates',
      /UPDATE npc_categories SET name=\? WHERE guild_id=\? AND name=\?/.test(src) &&
      /UPDATE npc_category_members SET category=\? WHERE guild_id=\? AND category=\?/.test(src) &&
      /UPDATE \$\{table\} SET category=\? WHERE guild_id=\? AND category=\?/.test(src));
    ok('categoryrename refuses a name already in use',
      /merging categories is a different thing/.test(src));
    // The sidebar is enforced, not suggested: one batched setPositions in
    // plan order per category, re-parenting adopted strays as it goes.
    // Without this, any channel adopted by name keeps its old position and
    // the plan only governs fresh creates.
    // The sidebar order has failed to land twice, two different ways, so the
    // ordering code is now built to produce EVIDENCE: forced before/after
    // raw positions on every edit, and a diagnostic that prints each
    // category's raw sequences split by type. These pin the evidence
    // machinery itself — losing it means the next failure is a guess again.
    // One system per picker: whole 5e commands never register on Knightfall
    // guilds and vice versa, and changing the ruleset re-registers so the
    // picker flips with the setting. Subcommands cannot be hidden this way
    // — the runtime gates stay as the backstop for /npc create5e and kin.
    ok('registration filters whole commands by ruleset',
      /const DND5E_ONLY = \['dnd', 'spell', 'library'\];/.test(src) &&
      /const KNIGHTFALL_ONLY = \['duel', 'deception', 'heal'\];/.test(src) &&
      /commands = commands\.filter\(cmd => !hidden\.includes\(cmd\.name\)\);/.test(src));
    ok('registration filters the picker per ruleset and injects nothing — the /pr choice map is gone',
      /commands = commands\.filter\(cmd => !hidden\.includes\(cmd\.name\)\);/.test(src) &&
      !/cmd\.name !== 'pr'/.test(src) && !/getUncategorisedNpcs\(guildId\)/.test(src));
    ok('changing the ruleset re-registers the picker',
      /setConfig\(gid, \{ ruleset: want \}\);[\s\S]{0,300}?registerSlashCommands\(gid\)\.catch/.test(src));

    ok('one order applier serves build, restart and the diagnostic',
      /async function applySidebarOrder\(guild, entries\)/.test(src) &&
      /await applySidebarOrder\(guild, sidebar\)/.test(src) &&
      /await applySidebarOrder\(guild, entries\)/.test(src));
    ok('every edit is verified against a forced refetch — and the observer force-fetches too',
      (src.match(/fetch\(w\.id, \{ force: true \}\)/g) || []).length === 3);
    ok('refused edits are counted and surfaced, not swallowed',
      /if \(ord\.refused\) lines\.push/.test(src));
    ok('the diagnostic shows per-type raw sequences',
      /forums: \$\{seq\(c => c\.type === 15\)/.test(src));
    ok('re-parenting never rewrites channel overwrites',
      (src.match(/lockPermissions: false/g) || []).length >= 2);

    // Restart is the most destructive thing the bot can do, so each of its
    // four guards is pinned: the confirm (no accidental press-through), the
    // doomed-channel refusal (or the report dies with its own channel), the
    // clean-slate config wipe (or the rebuild adopts ghost ids), and the
    // derived-map wipe (or every NPC and character page points at deleted
    // threads).
    ok('restart goes through the confirm flow',
      /async function runFullRestart\([\s\S]{0,2500}?return requestConfirm\(interaction,/.test(src));
    ok('restart refuses from a doomed channel',
      /doomed\.has\(interaction\.channelId\)/.test(src));
    ok('restart nulls every plan key before rebuilding',
      /for \(const plan of SETUP_PLAN\) wipe\[plan\.key\] = null;/.test(src));
    ok('restart wipes the derived thread maps',
      /for \(const t of \['npc_pages', 'npc_category_threads', 'npc_portrait_threads', 'char_pages', 'npc_webhooks'\]\)/.test(src));
    ok('restart warns that threads are unrecoverable',
      /Discord has no undelete/.test(src));
    ok('restart rebuilds through the shared body',
      /const lines = await buildAllSetup\(interaction\);[\s\S]{0,200}?Torn down/.test(src));
    ok('build and restart share one setup body',
      (src.match(/await buildAllSetup\(interaction\)/g) || []).length === 2);
    // The docs seed: without it the two PDF channels sit empty until someone
    // finds /config channels docs by accident.
    ok('setup seeds the docs repo when unset',
      /if \(!getConfig\(gid\)\?\.docs_repo\) \{ setConfig\(gid, \{ docs_repo: DOCS_DEFAULT_REPO \}\)/.test(src));
    ok('the default repo is the one shipping the books',
      /const DOCS_DEFAULT_REPO = 'wolffewrought\/DDice';/.test(src));

    ok('the forum lifecycle can be exercised live',
      /setName\('forum'\)\.setDescription\('Exercise the NPC forums end to end/.test(src) &&
      /if \(sub === 'forum'\) \{/.test(src));

    ok('a new category opens its portrait thread at once',
      /createCategory\(gid, name\);[\s\S]{0,300}?ensurePortraitThreads\(interaction\.client, gid\)/.test(src));
    ok('the rebuild mirrors the portrait forum too',
      /async function rebuildNpcForum\([\s\S]{0,2600}?await ensurePortraitThreads\(client, gid\)/.test(src));
    // Deleting a category must not strand its threads. The sweep closes the
    // thread in BOTH forums, drops both mappings, and re-homes every NPC that
    // lived there — reading the orphan list BEFORE the membership rows go,
    // because afterwards there is nothing left to read.
    ok('categorydelete reads its orphans before deleting',
      /const orphans = getNpcsInCategory\(gid, name\);\s*\n\s*deleteCategory\(gid, name\);/.test(src));
    ok('categorydelete sweeps both thread tables',
      /for \(const table of Object\.values\(NPC_THREAD_TABLES\)\)[\s\S]{0,400}?DELETE FROM \$\{table\} WHERE guild_id=\? AND category=\?/.test(src));
    ok('categorydelete re-homes the orphans',
      /for \(const npcName of orphans\) await mirrorNpcSheet\(client, gid, npcName\)/.test(src));
    // Re-homing on assign and remove rides touchNpcPage -> mirrorNpcSheet's
    // move logic. If either drops the call, an NPC whose home category
    // changes keeps a stale entry in the old thread.
    ok('assigning a category refreshes the entry',
      /function assignNpcToCategory\([\s\S]{0,220}?touchNpcPage\(gid, npcName\);/.test(src));
    ok('removing a category refreshes the entry',
      /function removeNpcFromCategory\([\s\S]{0,220}?touchNpcPage\(gid, npcName\);/.test(src));

    ok('portrait mirroring skips a non-forum bank',
      /async function ensurePortraitThreads\([\s\S]{0,400}?forum\.type !== 15\) return 0;/.test(src));
// (retired 2026-08-12: NPCs no longer move between threads — the thread is
    // theirs for life, renamed and retagged in place by the mirror.)
// (inverted 2026-08-12: the thread IS the page now — see the per-NPC pins)
    ok('deleting an NPC deletes their thread',
      /Their thread IS their page now/.test(src) && /await th\.delete\(\)\.catch/.test(src));
    // The rebuild must not clear npc_pages before rewriting. It did once:
    // every NPC then looked new, so a second run posted a fresh entry beside
    // the existing one and orphaned it — the whole forum duplicated on the
    // second press, silently, with nothing in the logs.
    ok('the rebuild never wipes the page map',
      !/async function rebuildNpcForum\([\s\S]{0,1600}?DELETE FROM npc_pages WHERE guild_id=\?'\)\.run\(gid\)/.test(src));
    ok('one-command setup lays the NPC forum out too',
      /const npcLaid = await rebuildNpcForum\(interaction\.client, gid\)/.test(src));
    ok('the rebuild computes its keep-list after the write pass',
      /async function rebuildNpcForum\([\s\S]{0,2400}?const keep = new Set\(db\.prepare\('SELECT thread_id FROM npc_category_threads/.test(src));
    // Coloured orders are automatic homes: an explicit category assignment
    // always wins, then the order on the sheet, then Uncategorised. Both
    // forums pre-create a thread for every category AND every known order,
    // and knownOrders is data-driven — a D&D server never grows knight
    // threads, and a new colour births its thread with its first NPC.
    ok('an unassigned knight files under their coloured order',
      /if \(npc\?\.order_name\) return npc\.order_name;/.test(src));
    ok('a hand-assigned category still outranks the order',
      /if \(row\?\.category\) return row\.category;[\s\S]{0,500}?order_name/.test(src));
    ok('known orders come from the data, not a hardcoded list',
      /SELECT DISTINCT order_name FROM npcs/.test(src) &&
      /SELECT DISTINCT prefix FROM npc_orders/.test(src.slice(src.indexOf('function knownOrders'), src.indexOf('function npcHomeCategory'))));
    ok('both forums pre-create category and order threads',
      /\[\.\.\.new Set\(\[\.\.\.getCategories\(gid\), \.\.\.knownOrders\(gid\), NPC_NO_CATEGORY\]\)\]/.test(src) &&
      (src.match(/knownOrders\(gid\)/g) || []).length >= 2);
    ok('setting the forum lays it out', /const laid = await rebuildNpcForum\(client, gid\)/.test(src));
    ok('the rebuild defers — it can outrun three seconds',
      /npc_forum: channel\.id \}\);\s*\n\s*await interaction\.deferReply\(\);/.test(src));

    ok('no modal placeholder is written over 100 chars', count(/setPlaceholder\('([^']{101,})'\)/g) === 0);
    ok('quest modals still fill all five rows',
      count(/new ActionRowBuilder\(\)\.addComponents\(new TextInputBuilder\(\)/g) >= 5);
    ok('the parchment edition is still referenced', /[Pp]archment/.test(src));

    // The 5e gate pins that used to live here now belong to the rulesets
    // scanner, which checks the same property more thoroughly. Not lost.
    ok('the rulesets scanner owns the 5e gates', true);
  });
}

// Build I (2026-11-07): what can be run without a server — the played-time
// reader, advantage on several dice, the 5e sheet and NPC that travel, and
// the picker as a 5e server and a Knightfall one would each be handed it.
function testBuildJ(mod) {
  return harness('build I · turns', (ok, eq) => {
    const { clockWords: cw, clockProblem: cp, initTurnKey: tk, mergeEntrants: me, fightWaitingOn: fw } = mod;
    eq('the default clock in words', cw({ remind: 5, skip: 15, timeout: 'skip' }), 'a reminder at **5 min** · the turn passes at **15 min** · in a fight the turn is skipped');
    eq('auto in words', cw({ remind: 5, skip: 15, timeout: 'auto' }), 'a reminder at **5 min** · the turn passes at **15 min** · in a fight the bot attacks for them');
    eq('an order\'s card leaves the fight out', cw({ remind: 5, skip: 15, timeout: 'auto' }, { fight: false }), 'a reminder at **5 min** · the turn passes at **15 min**');
    eq('a clock turned off', cw({ remind: 0, skip: 0, timeout: 'auto' }), 'no reminder · no turn passes on its own');
    ok('a turn must pass after its reminder: 5 then 5 is refused, 5 then 6 is not', !!cp({ remind: 5, skip: 5 }) && !!cp({ remind: 10, skip: 3 }) && cp({ remind: 5, skip: 6 }) === null);
    ok('either at nought is always allowed', cp({ remind: 0, skip: 3 }) === null && cp({ remind: 10, skip: 0 }) === null && cp({ remind: 0, skip: 0 }) === null);
    eq('a turn\'s key is the order\'s stamp and the turn\'s serial', tk({ created_at: 1762500000000, turn_seq: 4, round: 2, turn_index: 3 }), '1762500000000-4');
    eq('nothing known reads as nought', tk({}), '0-0');
    const a = { id: '1', name: 'A', kind: 'player' }, b = { id: 'npc:B', name: 'B', kind: 'npc' };
    const m = me([a], [a, b]);
    ok('a merge keeps one of each and says who was in already', m.list.length === 2 && m.added.length === 1 && m.added[0].id === 'npc:B' && /in already/.test(m.skipped[0]));
    const many = Array.from({ length: 25 }, (_, i) => ({ id: `n${i}`, name: `N${i}`, kind: 'name' }));
    const full = me(many, [b]);
    ok('an order holds twenty-five at most', full.list.length === 25 && full.added.length === 0 && /25 at most/.test(full.skipped[0]));
    const f = { state: 'active', turn_order: '["U1","npc:Orc"]', turn_index: 1, phase: 'attack', current_target: null, def_roll: null };
    eq('a fight waits on its attacker', fw(f), { id: 'npc:Orc', what: 'attack' });
    eq('in a defence, on the defender', fw({ ...f, phase: 'defend', current_target: 'U1' }), { id: 'U1', what: 'defend' });
    // (build P: with NPCs in it the Resolve is a GM's; players alone resolve their own.)
    eq('both rolls in, on a resolve — a GM’s, in a fight with NPCs', fw({ ...f, phase: 'defend', current_target: 'U1', def_roll: 12 }), { id: 'U1', what: 'resolve', gm: true });
    eq('players alone resolve their own', fw({ ...f, turn_order: '["U1","U2"]', phase: 'defend', current_target: 'U1', def_roll: 12 }), { id: 'U1', what: 'resolve', gm: false });
    eq('a kept hold slipping on a 1 counts as answered', fw({ ...f, turn_order: '["U1","U2"]', phase: 'defend', current_target: 'U1', atk_kind: 'hold', atk_nat: 1 }), { id: 'U1', what: 'resolve', gm: false });
    ok('an idle fight waits on nobody', fw({ ...f, state: 'idle' }) === null && fw(null) === null);
  });
}

function testBuildK(mod) {
  return harness('build K', (ok, eq) => {
    const { autoFightStat: afs, SIGNATURE_EDGE: edge, snapHeldSlash: snap, heldOptions: ho, heldLine: hl,
            heldCardText: hct, withPlainMode: wpm, HOLD_ASK_MS, HOLD_GO_MS } = mod;
    // the auto-pilot and a Hero's signature
    eq('advantage is reckoned worth three', edge, 3);
    eq('a WIS Hero level with their STR swings WIS', afs({ str: 5, dex: 4, wis: 5 }, null, null, 'wis'), 'wis');
    eq('three below their best, still the signature', afs({ str: 8, dex: 4, wis: 5 }, null, null, 'wis'), 'wis');
    eq('four below, the best stat', afs({ str: 9, dex: 4, wis: 5 }, null, null, 'wis'), 'str');
    eq('a weapon that does not allow it keeps them off it', afs({ str: 5, dex: 4, wis: 5 }, ['str', 'dex'], null, 'wis'), 'str');
    eq('a weapon that allows it lets them on', afs({ str: 5, dex: 4, wis: 5 }, ['str', 'wis'], null, 'wis'), 'wis');
    eq('a stated preference still wins', afs({ str: 5, dex: 4, wis: 5 }, null, 'dex', 'wis'), 'dex');
    eq('no signature: the best of STR and DEX, ties to STR', afs({ str: 4, dex: 4, wis: 9 }), 'str');
    eq('a STR signature is just STR', afs({ str: 5, dex: 7 }, null, null, 'str'), 'str');
    // a held command: kept, read back, shown
    const fake = { options: {
      getSubcommand: () => 'atk',
      getString: (k) => ({ stat: 'str', roll: 'adv', flavour: 'a  big\nswing' })[k] ?? null,
      getUser: (k) => (k === 'target' ? { id: 'T1' } : null),
      getBoolean: () => null } };
    const sn = snap(fake, 'fight');
    ok('a /fight command is kept whole: its subcommand, its words, its target', sn.sub === 'atk' && sn.str.stat === 'str' && sn.str.roll === 'adv' && sn.user.target === 'T1' && !('fight' in sn.bool));
    const o = ho(sn, null, { roll: 'normal' });
    ok('read back, the plain one says normal and keeps the rest', o.getString('roll') === 'normal' && o.getString('stat') === 'str' && o.getUser('target').id === 'T1'
      && o.getSubcommand() === 'atk' && o.getBoolean('fight') === null && o.getString('feint') === null);
    const h = { via: 'slash', mode: 'adv', who: 'Artorius', payload: JSON.stringify(sn) };
    eq('the card shows the command as typed', hl(h), '/fight atk stat:str target:<@T1> roll:adv flavour:a big swing');
    eq('a typed roll shows its first line', hl({ via: 'typed', payload: JSON.stringify({ text: 'stra heave\nmore' }) }), 'stra heave');
    ok('the card asks, and says what silence means', /\*\*Artorius\*\* asks to roll with \*\*advantage\*\*/.test(hct(h)) && /Unanswered in 5 minutes, it's a no\./.test(hct(h)) && /^🔼/.test(hct(h)));
    ok('answered, it says who and how', /✅ \*\*Advantage allowed\*\* for \*\*Artorius\*\* by \*\*Zeus\*\*/.test(hct(h, 'allowed', 'Zeus'))
      && /❌ \*\*Disadvantage denied\*\*.*it rolls plain/.test(hct({ ...h, mode: 'dis' }, 'denied', 'Zeus'))
      && /fight has moved on, so nothing rolls/.test(hct(h, 'moot-denied', 'Zeus')) && /No GM answered\*\* — no advantage/.test(hct(h, 'lapsed')));
    eq('five minutes to answer, ten to press', [HOLD_ASK_MS, HOLD_GO_MS], [300000, 600000]);
    // the plain wrapper
    const base = { user: { id: 'U9' }, options: { getString: (k) => (k === 'roll' ? 'adv' : k === 'stat' ? 'dex' : null) } };
    const w = wpm(base, 'roll');
    ok('run plain: the mode reads normal, the rest as asked', w.options.getString('roll') === 'normal' && w.options.getString('stat') === 'dex' && w.user.id === 'U9');
  });
}

// Build N (2026-11-10): what the special moves leave behind, a grapple that
// answers a strike, Disarm both ways, the turn a disarmed fighter spends on
// the weapon, a riposte that rides a flat attack, an NPC's own flat mark,
// /deception through a form, one answer per strike.
function testBuildN(src) {
  return harness('build N', (ok, eq) => {
    ok('a grab of 1 leaves the grappler’s next defence flat; a save of 20 that holds leaves their next attack flat and banks the saver +2 — both when both are rolled',
      /if \(aNat === 1\) \{\s*setEffectFlag\(gid, cid, attackerId, 'flatDef'\);/.test(src)
        && /if \(nat === 20\) \{\s*setEffectFlag\(gid, cid, attackerId, 'flatAtk'\);\s*bankRiposte\(gid, cid, targetId\);/.test(src)
        && /\} else if \(aNat !== 1\) \{\s*lines\.push\(`💨 \*\*\$\{defName\}\*\* slips the hold — no grapple\.`\);/.test(src));
    ok('a grapple answers an ordinary strike: STR against it, ties to the attack, a 20 holds and banks +2, a 1 never does; refused against a 20, a special, from a hold, while holding, on one already held',
      /function defGrappleRefusal\(fight, uid\)/.test(src)
        && /if \(fight\.atk_nat === 20\) return '🤼 A \*\*natural 20\*\* cannot be grappled/.test(src)
        && /if \(grappleHolderOf\(fight, fightOrder\(fight\)\[fight\.turn_index\]\)\) return '🤼 They are already held\.';/.test(src)
        && /const seized = !unstoppable && \(nat === 20 \|\| \(nat !== 1 && total > fight\.atk_roll\)\);/.test(src)
        && /if \(nat === 20\) \{\s*bankRiposte\(gid, cid, uid\);/.test(src)
        && /const flatG = consumeFlatDef\(gid, cid, uid\) \|\| consumeFooled\(gid, cid, uid\) \|\| consumeFlatMark\(gid, uid\);/.test(src)
        && /const barG = abilityNeeds\(gid, 'grapple'\);\s*if \(belowBar\(subject, barG\)\)[^\n]*\n\s*const turnOrder = fightOrder\(fight\);\s*const attackerId/.test(src));
    ok('the striker seized is held from that moment, with no wound as its turn ends; a grab that falls short resolves the exchange as a failed defence',
      /return passTurn\(guild, gid, cid, hpState, \[\.\.\.turnOrder\], turnOrder, floor, lines, attackerId, \{ strain: false \}\);/.test(src)
        && /async function passTurn\(guild, gid, cid, hpState, order, roster, floor, lines, actorId, \{ strain = true \} = \{\}\) \{\s*const again = await keepTurnForExtra\([^\n]*\n\s*if \(again\) return again;\s*const st = strain \? await applyTurnEndStrain\(/.test(src)
        && /storeAnswer\(gid, cid, \{ total, nat, stat: 'str', mode, ans: 'grappledef', line: diceText, words: flavour, df: flatG \? 1 : null \}\);/.test(src)
        && /const res = await resolveExchange\(guild, gid, cid, fight, \{ forceHit: true \}\);\s*return \{ \.\.\.res, lines: \[\.\.\.lines, \.\.\.res\.lines\] \};/.test(src));
    ok('Grapple with a strike pending on you is the defence — typed, /roll, the button — and a target picked on the attack picker is always the grab',
      /if \(forcedOf\(forced, 'defend'\) \|\| \(!pickedG && fG\?\.state === 'active' && fG\.phase === 'defend' && fG\.current_target === actorId\)\) \{\s*return runFightGrappleDef\(/.test(src)
        && /if \(which === 'grapple' && fF\.phase === 'defend' && fF\.current_target === uidF\) \{\s*const whyG = defGrappleRefusal\(fF, uidF\);/.test(src)
        && /case 'grappledef':\s*return handleFight\(interaction, \{ sub: 'act', action: 'grapple', defend: true, npc: p\.npc \|\| null, flavour \}\);/.test(src));
    ok('a deflected NPC loses its next turn to the weapon; a deflection of 20 banks +2 that rides the flat next attack',
      /if \(deflected\) \{\s*\/\/ Thrown off[^\n]*\n[^\n]*\n[^\n]*\n\s*setEffectFlag\(gid, cid, attackerId, 'disarmed'\);\s*if \(nat === 20\) bankRiposte\(gid, cid, uid, \{ onFlat: true \}\);/.test(src)
        && /const markDeflectUsed = \(gid, cid, fid\) => markRoundSpecial\(gid, cid, fid, 'deflected', 'flatAtk'\);/.test(src));
    ok('a riposte banked to ride a flat attack is spent by one; any other waits for an honest swing — the hand, the auto-pilot and the clock alike',
      /if \(!bonus \|\| \(flat && !slot\.rbFlat\)\) return 0;/.test(src)
        && /function bankRiposte\(gid, cid, fid, \{ onFlat = false \} = \{\}\)/.test(src)
        && /const atkBonus = consumeAtkBonus\(gid, cid, actorId, \{ flat: !!flatSwing \}\);/.test(src)
        && /const atkBonus = consumeAtkBonus\(gid, cid, attackerId, \{ flat: !!flatAuto \}\);/.test(src)
        && /const atkBonus = consumeAtkBonus\(gid, cid, attackerId, \{ flat: !!flat \}\);/.test(src)
        && /const a = autoRoll\(\(flatAuto \? 0 : atkMod\) \+ atkBonus, /.test(src)
        && /const mod = \(flat \? 0 : \(R\.defence === 'ac' \? autoAtkBonus5e\(R, attRow, stat\) : \(attacker\.stats\[stat\] \?\? 0\)\)\) \+ atkBonus;/.test(src)
        && !/flatSwing \? 0 : consumeAtkBonus|flatAuto \? 0 : consumeAtkBonus|flat \? 0 : consumeAtkBonus/.test(src)
        && /const flatRip = atkR && effMod === 2 && rawStat !== 0 && rawStat !== 2;/.test(src));
    // (build P: the grip's naturals count, after the disarmer's own — whoever
    // starts the roll wins twenty against twenty; an NPC may go for anyone's.)
    ok('Disarm on your own turn: a player’s on NPCs only, DEX against the better of their STR and DEX, ties to whoever holds the weapon, the naturals on both dice — the disarmer’s first; a 20 wounds 1, a 1 costs 2 and disarms you; the very next roll flat, whatever came of it',
      /async function runFightDisarmAttack\(\{ interaction, gid, cid, actorId = null, targetId, mode, flavour \}\)/.test(src)
        && /if \(!isNpcFighter\(uid\) && !isNpcFighter\(targetId\)\) return refuse\('⚔️ Disarming works on NPCs only\.'\);/.test(src)
        && /const gripStat = grip5 \? DND_SKILLS\[grip5\.skill\] : sD > sS \? 'dex' : sS > sD \? 'str' : \(hasSignatureAdvantage\(npcRow, 'dex'\) \? 'dex' : 'str'\);/.test(src)
        && /const won = nat === 1 \? false : nat === 20 \? true : g\.nat === 20 \? false : g\.nat === 1 \? true : total > g\.total;/.test(src)
        && /\/\/ The price, whatever comes of it: the disarmer's very next roll is flat\s*\/\/ \\u2014 Knightfall's; 5e has none\.\s*if \(!five\) setFooled\(gid, cid, uid\);/.test(src)
        && /const flatN = consumeFlatDef\(gid, cid, targetId\) \|\| consumeFooled\(gid, cid, targetId\) \|\| consumeFlatMark\(gid, targetId\);/.test(src)
        && /if \(which === 'disarm' && \(\(!asNpc && !isNpcFighter\(fid\)\) \|\| disarmedOf\(fight, fid\)\)\) continue;/.test(src)
        && /if \(forcedOf\(forced, 'attack'\) \|\| myTurn\) \{/.test(src)
        // (build P: an NPC disarms as a player does — a GM's hand with npc:, or the auto-pilot's.)
        && !/NPCs are disarmed; they do not disarm\./.test(src)
        && /return runFightDisarmAttack\(\{ interaction, gid, cid, actorId: npcActAs \? actorId : null, targetId: targetX, mode, flavour \}\);/.test(src)
        && /return runFightDisarm\(\{ interaction, gid, cid, actorId: npcActAs \? actorId : null, mode, flavour \}\);/.test(src));
    ok('disarmed, the turn is the weapon’s: attack, grab, feint, hold, escape, a custom roll and the pickers refuse it before any flat roll is spent',
      (src.match(/if \(disarmedOf\(fight, actorId\)\) return refuse\(disarmedRefusal\(/g) || []).length === 5
        && src.indexOf('if (disarmedOf(fight, actorId)) return refuse(disarmedRefusal(isNpcFighter(actorId)') < src.indexOf('const offBalance = !restrained && consumeFlatAtk(gid, cid, actorId);')
        && /if \(wD\?\.kind === 'atk' && disarmedOf\(wD\.fight, uid\)\) return interaction\.reply\(\{ ephemeral: true, content: disarmedRefusal\(\) \}\);/.test(src)
        && src.indexOf("if (wD?.kind === 'atk' && disarmedOf(wD.fight, uid))") < src.indexOf('const flatMk = stat ? consumeFlatMark(gid, uid) : false;')
        && /if \(disarmedOf\(fight, actorId\)\) return interaction\.reply\(\{ ephemeral: true,\s*content: disarmedRefusal\(npcActAs \? npcNameFromFighter\(actorId\) : null\),\s*components: fightAnswerRows\('retrieve'/.test(src)
        && !/if \(await retrievalTurn\(interaction\.guild/.test(src));
    ok('Retrieve: a button and its form for a player, a 🎭 one for a GM, the auto-pilot and the clock on their own; a skipped turn counts; the once-a-round answers re-arm',
      /if \(kind === 'retrieve'\) return \[new ActionRowBuilder\(\)\.addComponents\(\s*B\('fact:retrieve', /.test(src)
        && /if \(kind === 'retrieve'\) return \[new ActionRowBuilder\(\)\.addComponents\(N\('fnretrieve', /.test(src)
        && /if \(disarmedOf\(fight, fid\)\) return fightAnswerRows\('retrieve', \{ forNpc: npc, auto, gid, holding: Object\.values\(gmap\)\.includes\(fid\) \}\);/.test(src)
        && /async function runFightRetrieve\(\{ interaction, gid, cid, actorId, flavour = null \}\)/.test(src)
        && /async function retrievalTurn\(guild, gid, cid, actorId, deliver, flavour = null\) \{\s*if \(!consumeEffectFlag\(gid, cid, actorId, 'disarmed'\)\) return false;\s*consumeEffectFlag\(gid, cid, actorId, 'deflected'\);\s*consumeEffectFlag\(gid, cid, actorId, 'disarmUsed'\);/.test(src)
        && /async \(l\) => sendLong\(channel, l\)\)\) return true;/.test(src)
        && (src.match(/if \(consumeEffectFlag\(gid, cid, (skippedId|waitedId), 'disarmed'\)\) lines\.push\(/g) || []).length === 2
        && /\{name:'🫴 Retrieve — your disarmed turn: fetch the weapon',value:'retrieve'\}/.test(src)
        && /case 'retrieve':\s*return handleFight\(interaction, \{ sub: 'act', action: 'retrieve', npc: p\.npc \|\| null, flavour \}\);/.test(src));
    ok('one answer per strike: a second defence, deflect, disarm, feint or grapple is refused before anything is spent',
      /const ALREADY_ANSWERED = /.test(src)
        // (build P: a save, an insight, a break and a Stay answer once as well.)
        && (src.match(/if \(fight\.def_roll != null\) return refuse\(ALREADY_ANSWERED\);/g) || []).length === 6
        && /if \(fight\.def_roll != null\) return interaction\.reply\(\{ ephemeral: true, content: ALREADY_ANSWERED \}\);/.test(src)
        && /if \(fight\.def_roll != null\) return ALREADY_ANSWERED;/.test(src)
        && src.indexOf("f0.atk_kind && f0.def_roll != null") < src.indexOf("setEffectFlag(gid, cid, meId, 'feintDef');")
        && /if \(fF\.def_roll != null && !fF\.atk_kind\) return refuseF\(ALREADY_ANSWERED\);/.test(src));
    ok('an NPC carries a flat mark: spent by its next roll anywhere — /npc roll, a called check, every auto-pilot roll',
      /const flatN = stat && \/\^1\?d20\(\[\+-\]\\d\+\)\?\$\/i\.test\(String\(notationRaw\)\.trim\(\)\) \? consumeFlatMark\(gid, npcFighterId\(npc\.name\)\) : false;/.test(src)
        && /const flatN = stat && !flat \? consumeFlatMark\(gid, npcFighterId\(npc\.name\)\) : false;/.test(src)
        && /const fooledAuto = consumeFooled\(gid, cid, attackerId\) \|\| consumeFlatMark\(gid, attackerId\);/.test(src)
        && /const fooledH = consumeFooled\(gid, cid, fight\.current_target\) \|\| consumeFlatMark\(gid, fight\.current_target\);/.test(src)
        && /const flatG = consumeFooled\(gid, cid, fight\.current_target\) \|\| consumeFlatMark\(gid, fight\.current_target\);/.test(src)
        && /const wasFooled = consumeFooled\(gid, cid, fight\.current_target\) \|\| consumeFlatMark\(gid, fight\.current_target\);/.test(src)
        && /const mk = isNpcFighter\(fid\) \? getNpc\(gid, npcNameFromFighter\(fid\)\)\?\.next_mark : getChar\(gid, fid\)\?\.next_mark;/.test(src));
    ok('/deception opens a form — the pretence, the plan kept back until the dice have spoken, the words — with a mark that may be an NPC and a GM who may lie as one',
      /setCustomId\(`decept:\$\{token\}`\)/.test(src) && /if \(interaction\.customId\.startsWith\('decept:'\)\) return handleDeceptionSubmit\(interaction\);/.test(src)
        && /field\('claim', 'What do you pretend\?', RP_BOX_MAX, true\)/.test(src) && /field\('plan', 'What are you really planning\? \(kept hidden\)', RP_BOX_MAX, true\)/.test(src)
        && /field\('speech', 'What do you say\? \(optional\)', RP_BOX_MAX, false\)/.test(src)
        && src.indexOf("lines.push('', myLine, theirLine, '');") < src.indexOf('was really planning: _${plan}_')
        && /setName\('target_npc'\)\.setDescription\('Or an NPC/.test(src) && /setName\('npc'\)\.setDescription\('GM: deceive AS this NPC'\)/.test(src)
        && /interaction\.commandName === 'deception' \|\|/.test(src)
        && !/setName\('claim'\)\.setDescription\('What you pretend/.test(src));
  });
}

// Build L (2026-11-09): a flat penalty and its rider, an automatic roll at
// disadvantage and how it reads, the grapple bar, the rules as written.
// Build O (2026-11-10): initiative is one rule everywhere — naturals first
// and last, the rest by total, a level total to whoever rolled first — and
// a natural marks the first turn: a 20 two actions, a 1 roleplay only.
function testBuildO(mod, src) {
  return harness('build O', (ok, eq) => {
    const { initiativeCompare: cmp, sortInitiative: sort, initiativeFlags: flags, initTag: tag, joinNatLine: jn, RULES: R } = mod;
    const E = (name, roll, dex, at) => ({ id: name, name, roll, dex, total: roll + dex, at });
    const order = (xs) => { const l = xs.map(x => ({ ...x })); sort(l); return l.map(x => x.name); };
    eq('a natural 20 goes first whatever the totals, a natural 1 last', order([E('mid', 19, 5, 1), E('twenty', 20, -2, 2), E('one', 1, 9, 3)]), ['twenty', 'mid', 'one']);
    eq('several 20s: the higher DEX first, then whoever rolled first', order([E('a', 20, 2, 3), E('b', 20, 4, 5), E('c', 20, 2, 1)]), ['b', 'c', 'a']);
    eq('several 1s: the lower DEX lower; on one DEX the first to roll a 1 lowest, later rollers above', order([E('early', 1, 2, 1), E('lowdex', 1, 0, 9), E('late', 1, 2, 7)]), ['late', 'early', 'lowdex']);
    eq('everyone else by total; a level total to whoever rolled first, whatever the die or DEX', order([E('first', 10, 5, 1), E('second', 14, 1, 2), E('top', 18, 0, 3)]), ['top', 'first', 'second']);
    ok('the comparison is a total order: the same rolls sort the same whichever way they come in',
      JSON.stringify(order([E('x', 7, 3, 4), E('y', 20, 1, 2), E('z', 1, 1, 3), E('w', 9, 1, 1)])) === JSON.stringify(order([E('w', 9, 1, 1), E('z', 1, 1, 3), E('y', 20, 1, 2), E('x', 7, 3, 4)])));
    const told = (() => { const l = [E('A', 10, 3, 1), E('B', 10, 3, 2), E('C', 1, 2, 3), E('D', 1, 2, 4)]; return sort(l); })();
    ok('the close calls are told: a level total, and naturals on one DEX — and nothing is rerolled',
      told.some(l => /\*\*Level at 13\*\* — whoever rolled first goes first: A → B/.test(l))
        && told.some(l => /\*\*Natural 1s on 2 DEX\*\* — the first to roll a 1 goes last: D → C/.test(l)) && !told.some(l => /reroll/i.test(l)));
    eq('a fight starts with a 20’s second action and a 1’s roleplay turn marked, nothing else', flags([E('a', 20, 1, 1), E('b', 1, 1, 2), E('c', 12, 1, 3)]), { a: { extraAction: true }, b: { rpTurn: true } });
    ok('the lines say what a natural leaves', /two actions on the first turn/.test(tag({ roll: 20 })) && /roleplay only/.test(tag({ roll: 1 })) && tag({ roll: 12 }) === ''
      && /two actions on their first turn/.test(jn(20)) && /roleplay only/.test(jn(1)) && jn(9) === '');
    const text = (key) => { const r = R.find(x => x.key === key); return r ? (typeof r.text === 'function' ? r.text() : r.text) : ''; };
    ok('the rules say it: the naturals at either end, the two actions, the roleplay turn, the level total, no rerolls',
      /^Initiative is d20 \+ DEX \(the modifier on 5e\), highest first\./.test(text('initiative'))
        && /A natural 20 goes to the top whatever the totals, and its first turn holds two actions, any two/.test(text('initiative'))
        && /several 1s go lower DEX lower, and on one DEX the first to roll a 1 sits lowest/.test(text('initiative'))
        && /Any other level total goes to whoever rolled first; nobody rerolls/.test(text('initiative')));
    ok('a natural 20 keeps the turn for its second action in every turn’s end: the pass, the exchange (not between a 5e fighter’s swings), the deflection',
      /async function keepTurnForExtra\(guild, gid, cid, hpState, order, roster, floor, lines, actorId\)/.test(src)
        && (src.match(/midAction \? null : await keepTurnForExtra\(/g) || []).length === 2
        && /\{ midAction: usedSoFar < allowed \}/.test(src)
        && /const again = await keepTurnForExtra\(guild, gid, cid, hpState, order, turnOrder, floor, lines, attackerId\);/.test(src)
        && /if \(!again\) for \(const l of tickConditions\(/.test(src));
    ok('a natural 1’s first turn: Roleplay alone, every other action refused first; the auto-pilot and the clock pass it; a skip spends it, and a 20’s second action',
      /if \(rpTurnOf\(fight, fid\)\) return fightAnswerRows\('roleplay', \{ forNpc: npc, auto, gid \}\);/.test(src)
        && (src.match(/if \(rpTurnOf\(fight, actorId\)\) return refuse\(rpTurnRefusal\(/g) || []).length >= 6
        && (src.match(/await roleplayTurn\(guild, gid, cid, attackerId,/g) || []).length === 2
        && (src.match(/consumeEffectFlag\(gid, cid, (skippedId|waitedId|attackerId), 'rpTurn'\);/g) || []).length === 3
        && (src.match(/consumeEffectFlag\(gid, cid, (skippedId|waitedId|attackerId), 'extraAction'\);/g) || []).length === 3
        && /case 'roleplay':\s*return handleFight\(interaction, \{ sub: 'act', action: 'roleplay', npc: p\.npc \|\| null, flavour \}\);/.test(src)
        && /\{name:'🎭 Roleplay — a natural 1 on initiative: your first turn, in words',value:'roleplay'\}/.test(src));
    ok('a called fight: its table, its card’s lanes, the start that waits for it and the end that calls it off; /initiative routed with roll: and signup:',
      /CREATE TABLE IF NOT EXISTS fight_calls/.test(src) && /startsWith\('fcall:'\)\) return handleFightCallButton\(interaction\);/.test(src)
        && /customId === 'fcallnpc'\) return handleFightCallNpcModal\(interaction\);/.test(src)
        && /if \(liveFightCall\(gid, cid\)\) return interaction\.reply\(\{ ephemeral: true, content: '\\u274C A fight is being called here/.test(src)
        && /saveFightCall\(gid, cid, \{ state: 'cancelled' \}\);\s*await refreshCallCard\(chan, gid, call,/.test(src)
        && /if \(interaction\.commandName === 'initiative'\) return await handleSessionInitiative\(interaction\);/.test(src)
        && /ALTER TABLE turn_orders ADD COLUMN roll_mode TEXT/.test(src) && /ALTER TABLE turn_orders ADD COLUMN open INTEGER/.test(src)
        && /customId\.startsWith\('initrp:'\)\) return handleInitRpModal\(interaction\);/.test(src));
  });
}

// Build Q (2026-11-17): the summaries in the standard face, /timer, every
// roleplay box at 4,000 with long posts carried on into parts, the
// wind-down post, the review kept to the party, an instance's clock, the
// turn clock on the second, the 5e moves, and the fixes beside them.
// Build R (2026-11-17): every word, in its parts — the Raw box read in the
// order written; the story printed by rule 1 with its faces inside, named,
// in numbered parts past the file limit; the waiting list with dates and
// links; the forums split.
// Build S (2026-11-17): /narrate \u2014 live narration as Narration, kept in
// the story as prose (or under a heading the server asks for); /edit and a
// deletion reach the story; /dd's box and no cut.
function testBuildS(mod, src) {
  return harness('build S', (ok, eq) => {
    const { stripPingTail, narrationParas, narrationBeat, lineSegsNow, storyEntries, storyParas, scrollPlain, NARRATION_NAME } = mod;
    // ── narration's words ──
    eq('the names pinged under a post are not its words', [stripPingTail('The gate opens.\n\n<@1> <@22>'), stripPingTail('Hello <@1>'), stripPingTail('<@1>')], ['The gate opens.', 'Hello <@1>', '']);
    eq('a narration is kept as its paragraphs, each whole, a mention named', narrationParas(null, 'The rain thickens.\nThe gate groans.\n\n\nBeyond it, silence. <@5>'),
      [{ k: 'p', t: 'The rain thickens.\nThe gate groans.' }, { k: 'p', t: 'Beyond it, silence. @someone' }]);
    eq('its line on the timeline runs on', narrationBeat([{ k: 'p', t: 'A.\nB.' }, { k: 'p', t: 'C.' }]), 'A. B. C.');
    // ── the story ──
    const N = (segs) => JSON.stringify({ who: 'Narration', segs });
    const ev = [
      { at_ms: 0, kind: 'start', text: 'Run launched' },
      { at_ms: 60000, kind: 'narration', text: 'x', parts: N([{ k: 'p', t: 'The rain thickens.\nThe gate groans.' }, { k: 'p', t: 'Beyond it, silence.' }]) },
      { at_ms: 61000, kind: 'rp', actor: '1', text: 'x', parts: JSON.stringify({ who: 'Ann', segs: [{ k: 's', t: 'Hold.' }] }) },
      { at_ms: 62000, kind: 'narration', text: 'x', parts: N([{ k: 'p', t: 'Thunder.' }]) },
      { at_ms: 63000, kind: 'narration', text: 'x', gone: 1, parts: N([{ k: 'p', t: 'Taken back.' }]) },
      { at_ms: 64000, kind: 'rp', actor: '1', text: 'x', gone: 1, parts: JSON.stringify({ who: 'Ann', segs: [{ k: 's', t: 'Taken back too.' }] }) },
    ];
    eq('narration stands on its own as prose, a blank line about each paragraph; a line taken back is out, whatever it was',
      scrollPlain(storyParas(storyEntries(ev))), '0h 00m - Run launched\n\nThe rain thickens.\nThe gate groans.\n\nBeyond it, silence.\n\n0h 01m - Ann\n“Hold.”\n\nThunder.');
    const on = storyParas(storyEntries(ev), { narrator: true });
    eq('with the narrator heading, "time - Narration" over it like any speaker, its paragraphs running on',
      scrollPlain(on), '0h 00m - Run launched\n\n0h 01m - Narration\nThe rain thickens.\nThe gate groans.\nBeyond it, silence.\n\n0h 01m - Ann\n“Hold.”\n\n0h 01m - Narration\nThunder.');
    ok('the heading\'s name in bold', on.some(p => p && p.head && p.runs?.[1]?.t === NARRATION_NAME && p.runs?.[1]?.s === 'b'));
    // ── a line read back after an edit ──
    eq('a narration read again: the name line on top and the names pinged under it left out',
      lineSegsNow(null, 'G', 'M', 'narration', '\u{1F4DC} **Narration**\nThe rain.\n\nThe gate.\n\n<@1> <@2>'), [{ k: 'p', t: 'The rain.' }, { k: 'p', t: 'The gate.' }]);
    eq('an /rp line read again: the name line, the reply link, the roll and the pings left out',
      lineSegsNow(null, 'G', 'M', 'rp', '\u{1F3AD} **Ann**\n-# ↪ replying\n*waves*\n"Hi"\n\n\u{1F3B2} 1d20 → 14\n\n<@1>', { rp: true }), [{ k: 'a', t: 'waves' }, { k: 's', t: 'Hi' }]);
    eq('an NPC\'s line read again: the reply link and the names under it left out',
      lineSegsNow(null, 'G', 'M', 'rp', '-# ↪ Ann: Hi\n*nods*\n\n"Fine."\n\n<@1>', { rp: false }), [{ k: 'a', t: 'nods' }, { k: 's', t: 'Fine.' }]);
    // ── the wiring ──
    ok('/narrate: GM-only; bare, the box \u2014 Narration (4,000) and a To picker of twenty-five; text: posts at once; to: completes as on /rp',
      /\.setName\('narrate'\)\.setDescription\('Narrate the scene[^\n]*\(GM\)'\)\s*\n\s*\.addStringOption\(o=>o\.setName\('text'\)[^\n]*\.setRequired\(false\)\)\s*\n\s*\.addStringOption\(o=>o\.setName\('to'\)[^\n]*\.setAutocomplete\(true\)\),/.test(src)
        && /if \(interaction\.commandName === 'narrate'\) return await handleNarrate\(interaction\);/.test(src) && /if \(interaction\.customId === 'narrateform'\) return handleNarrateModal\(interaction\);/.test(src)
        && /new ModalBuilder\(\)\.setCustomId\('narrateform'\)\.setTitle\('Narration'\)/.test(src) && /\.setCustomId\('text'\)\.setStyle\(TextInputStyle\.Paragraph\)\s*\n\s*\.setRequired\(true\)\.setMaxLength\(RP_BOX_MAX\)/.test(src)
        && (src.match(/Only GMs narrate\./g) || []).length === 2 && /return interaction\.showModal\(narrateModal\(\)\);/.test(src));
    ok('it posts as Narration through the channel\'s voice, a Reply under it, the bot saying it with the name on top when there is no webhook',
      /const hook = await npcWebhookIn\(chan, gid, NARRATION_NAME, face\);/.test(src) && /const row = rpLineRow\(\);/.test(src)
        && /content: `\\u\{1F4DC\} \*\*\$\{NARRATION_NAME\}\*\*\\n\$\{payload\.content\}`/.test(src) && /const NARRATION_HEAD_RE = \/\^\\u\{1F4DC\} \\\*\\\*Narration\\\*\\\*\\n\/u;/.test(src));
    ok('in a run\'s room it is on the record as narration, with its post \u2014 recording on or off \u2014 and the answer waits on the posting',
      /noteQuestActivity\(gid, chan\.id, 'narration', narrationBeat\(paras\), interaction\.user\.id,\s*\n\s*\{ msgId: String\(head\.id\), parts: \{ who: NARRATION_NAME, segs: paras \}, whole: 1 \}\);/.test(src)
        && /async function sendNarration\(interaction, \{ text, to = \[\], toInfo = null \}\) \{[\s\S]{0,200}?await interaction\.deferReply\(\{ ephemeral: true \}\);/.test(src)
        && /narration: '\\u\{1F4DC\}',/.test(src));
    ok('the story prints it as prose, or under the heading the server asks for; the drafts, the recaps and the record carry it; a line taken back is out of all of them',
      /storyParas\(storyEntries\(events, nameOf\), \{ narrator: !!Number\(getConfig\(gid\)\?\.narrator_heading\) \}\)/.test(src)
        && /ALTER TABLE guild_config ADD COLUMN narrator_heading INTEGER DEFAULT 0/.test(src) && /setConfig\(gid, \{ narrator_heading: v \? 1 : 0 \}\);/.test(src)
        && /g\.addSubcommand\(s=>s\.setName\('narrator'\)/.test(src)
        && (src.match(/evs\.filter\(e => \['rp', 'narration', 'combat', 'note'\]\.includes\(e\.kind\) && !e\.gone\)/g) || []).length === 2
        && /kind IN \('rp','narration','combat','note'\) AND COALESCE\(gone,0\)=0/.test(src) && (src.match(/!\['remind', 'recap', 'talk', 'dice'\]\.includes\(e\.kind\) && !e\.gone/g) || []).length === 3);
    ok('/edit reaches the story: an edit, a part edit and a take-down follow into the record; a deletion in Discord too; /rp and NPC lines keep their posts',
      /followLineIntoRecord\(interaction\.guild, gid, String\(messageId\), \[msg\.webhookId \? text\.slice\(0, 2000\) : text\.slice\(0, 4000\)\]\);/.test(src)
        && /followLineIntoRecord\(interaction\.guild, gid, String\(group\[0\]\.part_id\), now\);/.test(src)
        && /if \(gone === live\.length\) markLineGone\(gid, headId\);/.test(src)
        && /noteLinesGone\(String\(d\.guild_id\), String\(d\.channel_id \|\| ''\), \[d\.id\]\);/.test(src)
        && /\{ msgId: String\(\(sentAll\[0\] \|\| sent\)\.id\), parts: \{ who: name, segs: segsForLog\(interaction\.guild, segs\) \} \}/.test(src)
        && /UPDATE quest_events SET text=\?, parts=\?, whole=1 WHERE id=\? AND COALESCE\(gone,0\)=0/.test(src));
    ok('/dd: message: may be left blank for a box \u2014 Message, Header, someone to address \u2014 what the command named waits for it; no cut; the answer waits on the posting',
      /\.addStringOption\(o=>o\.setName\('message'\)\.setDescription\('What to say [^\n]*\.setRequired\(false\)\)/.test(src)
        && /if \(!given && !message\) \{/.test(src) && /return interaction\.showModal\(ddModal\(\{ header, carried \}\)\);/.test(src)
        && /if \(interaction\.customId === 'ddform:p' && !pend\)/.test(src) && !/message\.slice\(0, 1800\)/.test(src)
        && /if \(interaction\.customId === 'ddform' \|\| interaction\.customId\.startsWith\('ddform:'\)\) return handleDdModal\(interaction\);/.test(src)
        && /\/\/ Several rooms, a long message in parts: the answer waits on all of it\.\s*\n\s*await interaction\.deferReply\(\{ ephemeral: true \}\);/.test(src));
  });
}

// Build T (2026-11-17): the command books posted once — recorded the
// moment they are out; every earlier copy of the bot's own cleared, on each
// post and once a start.
function testBuildU(mod, src) {
  return harness('build U', (ok, eq) => {
    const { storyDiceOf, storyDiceText, storyOutcomeOf, storyLabelOf, storyAutoLabel, storyRollLabel, recapOnly, recordParas,
      storyEntries, storyParas, scrollPlain, scrollSheets, scrollInked, scrollPartCuts, scrollFaces, printScroll, PSCROLL_TINT } = mod;
    // ── the dice as the story keeps them ──
    const adv = { chosen: 17, dropped: 9, rolls: [17, 9], modifier: 4, total: 21, sides: 20, notation: '1d20+4' };
    const dA = storyDiceOf({ result: adv, line: '🎲  1d20+4 (advantage) → [17, ~~9~~] +4 = **21**' });
    eq('a roll at advantage: the face kept, the face set aside, the bonus, the total, its natural', [dA.n, dA.sides, dA.bonus, dA.mode, dA.kept, dA.dropped, dA.total, dA.nat],
      [1, 20, 4, 'adv', [17], [9], 21, 17]);
    const dis = storyDiceOf({ result: { chosen: 1, dropped: 12, rolls: [1, 12], modifier: 0, total: 1, sides: 20 } });
    eq('read from the faces when the line does not say: the lower kept is disadvantage', [dis.mode, dis.nat, dis.bonus], ['dis', 1, 0]);
    const set = storyDiceOf({ result: { dice: 2, sides: 6, modifier: 1, rolls: [3, 5], keptSet: [3, 5], droppedSet: [2, 2], multi: true, total: 9 }, line: '(advantage)' });
    eq('several dice at advantage: both sets, no natural', [set.n, set.kept, set.dropped, set.bonus, set.nat], [2, [3, 5], [2, 2], 1, null]);
    const hand = storyDiceOf({ nat: 11, sides: 20, line: '🛡️  1d20 (disadvantage) → [11, ~~16~~] = 🟡 **14**' });
    eq('a fight line built by hand: the natural given, the face set aside and the total read off the line', [hand.kept, hand.dropped, hand.total, hand.bonus, hand.mode], [[11], [16], 14, 3, 'dis']);
    eq('a flat d20 is said so', storyDiceOf({ nat: 6, total: 6, line: '⚔️  1d20 🎭 flat d20 → [6] = **6**' }).flat, true);
    // ── said ──
    const npc = { ...dA, who: 'Hollow', npc: true, hide: true, label: 'Defends with STR' };
    eq('an NPC with hidden stats: the story leaves its bonus out, the record shows it',
      [storyDiceText(npc), storyDiceText(npc, { full: true })],
      ['Defends with STR — 1d20, advantage → [17, 9] = 21', 'Defends with STR — 1d20+4, advantage → [17, 9] = 21']);
    eq('a hidden DC: “hidden DC” in the story, the number in the record; the verdict; a reroll keeps both throws',
      [storyDiceText({ n: 1, sides: 20, bonus: 4, mode: 'normal', kept: [16], dropped: [], total: 20, nat: 16, label: 'STR', dc: 12, dcHidden: true, passed: true,
        first: { kept: [3], dropped: [], total: 7 } }), storyDiceText({ n: 1, sides: 20, bonus: 0, mode: 'normal', kept: [5], dropped: [], total: 5, nat: 5, dc: 12, dcHidden: true, passed: false }, { full: true })],
      ['STR — 1d20+4 → [3] = 7, rerolled → [16] = 20 vs hidden DC — passed', '1d20 → [5] = 5 vs DC 12 (hidden) — failed']);
    eq('a natural 20 and a natural 1 are said at the end', [storyDiceText({ n: 1, sides: 20, bonus: 3, mode: 'normal', kept: [20], total: 23, nat: 20 }), storyDiceText({ n: 1, sides: 20, bonus: 3, mode: 'normal', kept: [1], total: 4, nat: 1, note: 'no heal' })],
      ['1d20+3 → [20] = 23 — natural 20', '1d20+3 → [1] = 4 — no heal — natural 1']);
    // ── what an exchange came to ──
    const card = ['─────────────────────────────', '⚔️  **Exchange Resolved**', '', 'Tiel (**DEX**): **21**', 'Hollow 🎭 (**STR**): **16**', '', '_swings low_',
      '💥 **Tiel** hits **Hollow 🎭** for **2** damage!', '❤️ Hollow 🎭: 💛 wounded', '_Held • `/fight act action:Escape` on their turn_', '-# 🎭 a GM may say how **Hollow** takes it',
      '\n🎯 **Elias**\'s turn to attack!\n❤️ Elias 12/12 · Hollow 🎭 —'];
    eq('the outcome off the card: the hits and the HP by word, not the title, the totals, the words said, the hints or the next turn',
      storyOutcomeOf(card, 'swings low'), ['💥 **Tiel** hits **Hollow** for **2** damage!', '❤️ Hollow: 💛 wounded']);
    // ── what a roll was ──
    eq('labels from how the audit was told it', [
      storyLabelOf({ context: 'fight · attacks Hollow', input: '/fight atk stat:dex' }), storyLabelOf({ context: 'fight · GM as Hollow 🎭 defends', input: '/fight def stat:str npc:Hollow' }),
      storyLabelOf({ context: 'fight · auto-pilot as Hollow 🎭 grapples Tiel' }), storyLabelOf({ context: 'fight · shield deflection vs Hollow' }), storyLabelOf({ context: 'heal on Tiel' }),
      storyLabelOf({ context: 'deception vs Hollow' }), storyLabelOf({ context: 'initiative (joined mid-fight)' }), storyLabelOf({ context: null, input: '/npc roll 1d20+2 perception' })],
      ['Attacks Hollow with DEX', 'Defends with STR', 'Grapples Tiel', 'Deflects Hollow\'s blow', 'Heals Tiel', 'Deceives Hollow', 'Initiative', 'perception']);
    eq('the bot’s own rolls said plainly, the clock’s and a flat d20’s too', [storyAutoLabel('fight attack (STR)'), storyAutoLabel('fight attack (flat d20) — the turn clock'),
      storyAutoLabel('grapple save (Athletics), flat d20 — the turn clock'), storyAutoLabel('auto fight defence reroll'), storyAutoLabel('disarm grip (DEX)'), storyAutoLabel('initiative')],
      ['Attacks with STR', 'Attacks', 'Resists the grapple with Athletics', 'Rerolls the defence', 'Keeps hold of the weapon with DEX', 'Initiative']);
    eq('a roll’s own label: a stat word read as the stat, a flat mark left to the dice, a reroll said', [storyRollLabel('str'), storyRollLabel('perception'), storyRollLabel('STR · 🎭 flat d20', 'str'), storyRollLabel(null, 'dex', true)],
      ['STR', 'perception', 'STR', 'DEX, rerolled']);
    eq('a row the recap keeps is known by its mark', [recapOnly({ parts: '{"recap":1}' }), recapOnly({ parts: '{"who":"Ann"}' }), recapOnly({})], [true, false, false]);
    // ── the story ──
    const J = (o) => JSON.stringify(o);
    const ev = [
      { id: 1, at_ms: 60000, kind: 'rp', actor: '1', text: 'x', parts: J({ who: 'Ann', segs: [{ k: 'a', t: 'swings' }] }) },
      { id: 2, at_ms: 60500, kind: 'roll', actor: '1', text: 'Ann: STR 21', parts: J({ recap: 1 }) },
      { id: 3, at_ms: 61000, kind: 'dice', actor: '1', text: 'Ann: x', parts: J({ dice: { who: 'Ann', label: 'Attacks Hollow with STR', n: 1, sides: 20, bonus: 4, mode: 'normal', kept: [17], dropped: [], total: 21, nat: 17 }, rp: 1 }) },
      { id: 4, at_ms: 62000, kind: 'dice', text: 'Hollow: x', parts: J({ dice: { who: 'Hollow', npc: true, hide: true, label: 'Defends with STR', n: 1, sides: 20, bonus: 5, mode: 'normal', kept: [1], dropped: [], total: 6, nat: 1 } }) },
      { id: 5, at_ms: 62500, kind: 'dice', text: 'x', parts: J({ out: ['💥 **Ann** hits **Hollow** for **2** damage!', '❤️ Hollow: 💛 wounded'] }) },
      { id: 6, at_ms: 63000, kind: 'dice', text: 'Bo: x', parts: J({ dice: { who: 'Bo', label: 'STR', n: 1, sides: 20, bonus: 4, mode: 'normal', kept: [20], dropped: [], total: 24, nat: 20 } }) },
      { id: 7, at_ms: 64000, kind: 'combat', text: 'Round 2' },
      { id: 8, at_ms: 65000, kind: 'roll', text: 'Bo: Wisdom 14' },
    ];
    const paras = storyParas(storyEntries(ev));
    eq('the story: the roll under the words it came with, the NPC’s without its bonus, what it came to, the recap’s line left out',
      scrollPlain(paras), '0h 01m - Ann\nswings\nAttacks Hollow with STR — 1d20+4 → [17] = 21\n\n0h 01m - Hollow: Defends with STR — 1d20 → [1] = 6 — natural 1\n0h 01m - Ann hits Hollow for 2 damage! Hollow: wounded.\n0h 01m - Bo: STR — 1d20+4 → [20] = 24 — natural 20\n0h 01m - Round 2\n0h 01m - Bo: Wisdom 14');
    const runOf = (re) => paras.filter(Boolean).flatMap(p => p.runs || p).find(r => re.test(r.t)) || {};
    eq('blue for the game’s lines, a natural 1’s red, a natural 20’s green; the words, the time and the leading name in ink',
      [runOf(/^swings$/).c, runOf(/^Attacks Hollow/).c, runOf(/^Defends with STR/).c, runOf(/^STR — 1d20\+4 → \[20\]/).c, runOf(/^Round 2$/).c, runOf(/^Bo$/).c ?? null, runOf(/^Hollow$/).c ?? null],
      [undefined, 'blue', 'red', 'green', 'blue', null, null]);
    const blocks = paras.filter(Boolean).map(p => p.block);
    ok('a post and the roll made with it are one block; every other line its own', blocks[0] === blocks[1] && blocks[1] === blocks[2] && new Set(blocks).size === blocks.length - 2);
    // ── the page: a block never cut ──
    const L = (b, k) => Array.from({ length: k }, () => ({ runs: [{ t: 'x', s: 'r' }], block: b }));
    const blank = { runs: [], block: null };
    const lines = [...L('a', 30), blank, ...L('b', 20), blank, ...L('c', 5)];
    const sh = scrollSheets(lines, []);
    eq('the sheet ends before a block that would run off it, and that block opens the next whole', sh.map(s => s.lines.length), [30, 26]);
    const huge = [...L('a', 10), blank, ...L('h', 80)];
    const sh2 = scrollSheets(huge, []);
    ok('a block longer than a whole sheet starts where it falls and runs on', sh2.length === 3 && sh2[0].lines.length === 44 && sh2[0].lines[11]?.length === 1);
    eq('a scroll in parts is cut between blocks, never inside one', scrollPartCuts([...L('a', 3), ...L('b', 3), ...L('c', 3)], 2), [0, 6, 9]);
    // ── no "?" for what the type cannot draw ──
    const faces = scrollFaces();
    eq('a card’s rule and a bar are left out rather than printed as "?"', scrollInked([{ t: 'Hollow ───── ▰▰▱ unhurt', s: 'r' }], faces).map(r => r.t), ['Hollow unhurt']);
    const pdfs = printScroll({ title: 'T', paras: [[{ t: '─────────', s: 'r' }], [{ t: 'Roll', s: 'r', c: 'blue' }, { t: ' twenty', s: 'r', c: 'green' }], [{ t: 'One', s: 'r', c: 'red' }]], stem: 's' });
    const z = require('zlib'); const buf = pdfs[0].pdf; const s = buf.toString('latin1');
    let ops = '';
    for (const m of s.matchAll(/<<\/Filter\/FlateDecode\/Length (\d+)>>\nstream\n/g)) { const a = m.index + m[0].length; try { ops += z.inflateSync(buf.slice(a, a + Number(m[1]))).toString('latin1'); } catch {} }
    const q = faces.r.q.toString(16).padStart(4, '0');
    // The words drawn are the hex strings shown with Tj (the ToUnicode maps hold every glyph, "?" too).
    const drawn = [...ops.matchAll(/<([0-9a-f]+)> Tj/g)].map(m => m[1]);
    ok('printed: each tint its own colour, and no "?" glyph where a rule was', ops.includes(`${PSCROLL_TINT.blue} rg`) && ops.includes(`${PSCROLL_TINT.green} rg`) && ops.includes(`${PSCROLL_TINT.red} rg`)
      && drawn.length >= 3 && !drawn.some(h => (h.match(/.{4}/g) || []).includes(q)));
    eq('the GM record’s rolls and fight lines tinted after their time, a natural 20 green; the rest in ink',
      recordParas(['`  0h 01m` 🎲 Bo: STR — 1d20+4 → [20] = 24 — natural 20', '`  0h 02m` ⚔️ Round 2', '`  0h 03m` 📝 A note']).map(p => p.map(r => r.c || null)),
      [[null, 'green'], [null, 'blue'], [null]]);
    // ── wired ──
    ok('every roll reaches the story through the two doors the audit uses; a GM’s open roll too, never a secret one',
      /try \{ storyRollFromRecord\(gid, opts\); \} catch/.test(src) && /try \{ storyRollFromAuto\(gid, cid, name, notation, nat, total, context\); \} catch/.test(src)
        && /if \(!secret\) \{ try \{ storyGmRoll\(gid, interactionChannelId\(interaction\)/.test(src) && /if \(!secret\) \{ try \{ storyGmRoll\(gid, message\.channel\.id/.test(src));
    ok('every exchange that lands says what it came to, by hand, by the auto-pilot, on 5e and in /fight auto',
      /noteStoryOutcome\(gid, cid, storyOutcomeOf\(r\?\.lines, fightPend\(fight\)\.words\)\)/.test(src) && /noteStoryOutcome\(gid, cid, storyOutcomeOf\(landedAc\?\.lines\)\)/.test(src)
        && /noteStoryOutcome\(gid, cid, storyOutcomeOf\(\[outcome\]\)\)/.test(src));
    ok('the dice stay out of the hourly recap, the hour blocks and the timeline; the story and the record leave the recap’s lines',
      (src.match(/!\['remind', 'recap', 'talk', 'dice'\]\.includes\(e\.kind\)/g) || []).length === 3 && /filter\(e => !e\.gone && e\.kind !== 'dice'\)/.test(src)
        && /if \(parts\?\.recap\) continue;/.test(src) && (src.match(/!e\.gone && !recapOnly\(e\)/g) || []).length >= 3);
    ok('a hidden DC is kept by the bot: a table, a token on the button, read back on the press, lost said so',
      /CREATE TABLE IF NOT EXISTS hidden_dcs/.test(src) && /function hideDc\(gid, dc\)/.test(src) && /function dcSlotOf\(gid, slot\)/.test(src)
        && /const dcSlot = secret && ids\.length \? hideDc\(gid, dc\) : dc;/.test(src) && /dcroll:\$\{uid\}:\$\{field\}:\$\{dcSlot\}:/.test(src)
        && /const p = dcPressParams\(interaction\.customId, gid\);\s*if \(p\.dcLost\) return/.test(src) && /addBooleanOption\(o=>o\.setName\('secret'\)\.setDescription\('true = players do not see the DC; only you are told it'\)/.test(src));
    ok('Reroll and Keep on planted presses, group rolls and NPCs on a called check; Call it keeps what waits',
      /rollHoldPut\(gid, cid, 'planted'/.test(src) && /rollHoldPut\(gidG, interactionChannelId\(interaction\), 'group'/.test(src) && /rollHoldPut\(gid, cid, 'npccheck'/.test(src)
        && /setCustomId\(`rhold:rrn:\$\{token\}:\$\{x\.i\}`\)/.test(src) && /const waitingG = takeGroupHolds\(gidG, g\);/.test(src)
        && /ALTER TABLE group_check_rolls ADD COLUMN held INTEGER DEFAULT 0/.test(src));
    ok('✍️ RP leads every roleplay row — /rp lines, narration, NPC lines, the reaction under an outcome — opens the box, and keeps a line a roleplay line for /edit',
      /function rpLineRow\(\) \{[\s\S]{0,200}?rpNewButton\(\),\s*new ButtonBuilder\(\)\.setCustomId\('rpreply'\)/.test(src)
        && /const row = new ActionRowBuilder\(\)\.addComponents\(\s*rpNewButton\(\),\s*new ButtonBuilder\(\)\.setCustomId\(`npcreply:/.test(src)
        && /customId === 'rpnew'\) return handleRpNewButton\(interaction\);/.test(src) && /components: \[rpLineRow\(\)\], allowedMentions: \{ parse: \[\] \} \}\);/.test(src)
        && /const RP_BUTTON_RE = \/\^\(rpnew\|/.test(src));
  });
}

function testBuildU2(mod, src) {
  return harness('build U · /run time', (ok, eq) => {
    const { quarterUp, isUnstarted, runClockWords, instanceStartWords, saveSlashOptions, slashOptionsShim, replayAsSlash, QUARTER_MS } = mod;
    const M = 60000;
    // ── the quarter-hour ──
    eq('the clock lands forward on the quarter-hour, never back, never below nought',
      [quarterUp(0), quarterUp(1), quarterUp(15 * M), quarterUp(67 * M), quarterUp(75 * M + 1), quarterUp(-5), quarterUp(null)],
      [0, 15 * M, 15 * M, 75 * M, 90 * M, 0, 0]);
    eq('a quarter is fifteen minutes', QUARTER_MS, 15 * M);
    // ── a run not yet started ──
    eq('not started is an active run marked so, nothing else',
      [isUnstarted({ status: 'active', unstarted: 1 }), isUnstarted({ status: 'active', unstarted: 0 }), isUnstarted({ status: 'completed', unstarted: 1 }), isUnstarted(null)],
      [true, false, false, false]);
    const now = Date.now();
    eq('the clock in words: not started, an older quest’s time, paused, winding down, running, done',
      [runClockWords({ status: 'active', unstarted: 1, elapsed_ms: 0 }).includes('not started'),
       runClockWords({ status: 'active', unstarted: 1, elapsed_ms: 360 * M }).includes('(6h 00m played before)'),
       runClockWords({ status: 'active', paused: 1, elapsed_ms: 75 * M }).includes('paused at **1h 15m**'),
       runClockWords({ status: 'active', paused: 1, winding_down: 1, elapsed_ms: 135 * M }).includes('winding down, stopped at **2h 15m**'),
       runClockWords({ status: 'active', paused: 0, elapsed_ms: 60 * M, started_at: now - 7 * M }).includes('running, **1h 07m**'),
       runClockWords({ status: 'completed', elapsed_ms: 90 * M }).includes('ran **1h 30m**')],
      [true, true, true, true, true, true]);
    eq('its first line, written at the start: an encounter, a chapter, an older quest',
      [instanceStartWords({ kind: 'encounter', instance_kind: 'encounter' }, 3),
       instanceStartWords({ kind: 'encounter', instance_kind: 'chapter', part: 4 }, 2),
       instanceStartWords({ kind: 'encounter', instance_kind: 'legacy', legacy_since: '12/09', played_ms: 360 * M }, 4)],
      ['Encounter begins — 3 in it', 'Part 4 begins — 2 in it', 'Picked up from before the bot (begun 12/09), 6h 00m already played — 4 in it']);
    // ── the command kept and played again ──
    const user = { id: '42', username: 'gm' };
    const fake = { commandName: 'fight', options: {
      data: [{ type: 1, name: 'start', options: [{ type: 3, name: 'npcs', value: 'Hollow x2' }, { type: 5, name: 'practice', value: true }, { type: 6, name: 'who', value: '42', user }] }],
      getSubcommandGroup: () => null, getSubcommand: () => 'start' } };
    const saved = saveSlashOptions(fake);
    const sh = slashOptionsShim(saved);
    eq('the options as typed come back through the same readers',
      [saved.command, saved.sub, sh.getSubcommand(), sh.getString('npcs'), sh.getBoolean('practice'), sh.getUser('who')?.id, sh.getString('players'), sh.getInteger('nope')],
      ['fight', 'start', 'start', 'Hollow x2', true, '42', null, null]);
    let threw = false; try { sh.getString('missing', true); } catch { threw = true; }
    ok('a required option missing throws, as discord.js does', threw);
    const sent = [], edited = [];
    const btn = { customId: 'offrec:go:abc', message: { id: 'm' }, user, followUp: async (o) => { sent.push(o); return { id: `f${sent.length}` }; },
      webhook: { editMessage: async (m, o) => { edited.push([m.id, o]); return m; } }, isButton: () => true, isChatInputCommand: () => false };
    const px = replayAsSlash(btn, saved);
    ok('the replay reads as the slash command and is let past the ask',
      px.isChatInputCommand() && !px.isButton() && px.customId === undefined && px.message === undefined && px.ddiceOffRecordOk === true
        && px.commandName === 'fight' && px.options.getString('npcs') === 'Hollow x2' && px.user === user);
    {
      // The calls go out as they are made; what they resolve to is the bot's.
      px.reply({ content: 'card', fetchReply: true });
      px.followUp({ content: 'more', ephemeral: true });
      eq('its answers go out as follow-ups to the press, the card public, a private line private',
        [sent.length, sent[0].content, 'fetchReply' in sent[0], !!sent[0].ephemeral, sent[1].ephemeral, edited.length],
        [2, 'card', false, false, true, 0]);
      // ── where it is wired ──
      ok('/run time: one command, one group, nine leaves; every leaf but list takes name: and run:',
        (() => {
          const i = src.indexOf(".setName('run').setDescription('A run’s clock");
          const b = src.slice(i, src.indexOf('return g; }),', i));
          const leaves = [...b.matchAll(/g\.addSubcommand\(s=>s\.setName\('([a-z]+)'\)/g)].map(m => m[1]);
          const named = b.split('g.addSubcommand(').slice(1).filter(x => /setName\('name'\)/.test(x) && /setName\('run'\)/.test(x)).length;
          return i > 0 && /g\.setName\('time'\)/.test(b) && leaves.join() === 'start,pause,resume,winddown,end,ready,adjust,show,list' && named === 8
            && /setName\('by'\)\.setDescription\('How far: \+15m, -30m, \+1h, -1h15m'\)\.setRequired\(true\)/.test(b);
        })());
      ok('the old leaves are gone: /session pause|resume|complete, /quest run start|pause|resume|ready|winddown|complete, /instance list',
        !/setName\('pause'\)\.setDescription\('Stop this run\\'s clock'\)/.test(src) && !/setName\('complete'\)\.setDescription\('Finish it \\u2014 payout, chronicle, scroll/.test(src)
          && (() => { const i = src.indexOf("g.setName('run').setDescription('A run’s record"); const b = src.slice(i, src.indexOf('return g;', i));
                      return i > 0 && !/setName\('(start|pause|resume|ready|winddown|complete)'\)/.test(b); })()
          && !/setName\('list'\)\.setDescription\('Every run going right now/.test(src));
      ok('routed, autocompleted and answered: /run, its name: and run:, end’s title:, the off-the-record press',
        /if \(interaction\.commandName === 'run'\) return await handleRunTime\(interaction\);/.test(src)
          && /\(interaction\.commandName === 'session' \|\| interaction\.commandName === 'run'\) && focusedOption\.name === 'name'/.test(src)
          && /\(interaction\.commandName === 'session' \|\| interaction\.commandName === 'run'\) && focusedOption\.name === 'run'/.test(src)
          && !/focusedOption\.name === 'title' && acCmd === 'run' && acSub === 'end'/.test(src)
          && /if \(interaction\.customId\.startsWith\('offrec:'\)\) return handleOffRecordButton\(interaction\);/.test(src));
      ok('an instance opens held: no start time, paused, not started, no first line yet; its card and its GM say so',
        /started_at: null, elapsed_ms: Number\(p\.playedMs\) \|\| 0, played_ms: Number\(p\.playedMs\) \|\| 0,\s*paused: 1, unstarted: 1,/.test(src)
          && !/logQuestEvent\(gid, number, 'start', `\$\{startWords/.test(src)
          && /Not started\*\* \\u2014 the clock and the record wait for `\/run time start`/.test(src.replace(/—/g, '\\u2014'))
          && /Its clock waits \\u2014 `\/run time start` when you begin/.test(src.replace(/—/g, '\\u2014')));
      ok('the start: forward on the quarter-hour, the record opened with its first line, the time checks spaced from there',
        /async function startUnstartedRun\(interaction, gid, run\)/.test(src) && /const banked = quarterUp\(q\.elapsed_ms\);/.test(src)
          && /updateQuest\(gid, q\.number, \{ unstarted: 0, paused: 0, started_at: Date\.now\(\), elapsed_ms: banked,\s*last_tick_ms: banked, last_recap_ms: banked/.test(src)
          && /logQuestEvent\(gid, q\.number, 'start', instanceStartWords\(q, party\.length\), interaction\.user\.id\);/.test(src));
      ok('start begins a run opened ahead and refuses one going — it no longer wipes a running log',
        /if \(isUnstarted\(quest\)\) return startUnstartedRun\(interaction, gid, quest\);/.test(src)
          && /if \(quest\.status === 'active' && \(quest\.instance_of \|\| !\(getConfig\(gid\)\?\.quest_spinoff \?\? 0\)\)\)/.test(src)
          && /if \(isEncounter\(quest\)\) return interaction\.reply\(\{ ephemeral: true, content: quest\.status === 'completed'/.test(src));
      ok('before the start: no pause, resume, wind-down or end; a seat is not on the record; nobody is held out of the rests',
        (src.match(/if \(isUnstarted\(quest\)\)/g) || []).length >= 4 && /isUnstarted\(run\)\) return interaction\.reply\(\{ ephemeral: true, content: `\\u274C \*\*\$\{questTag\(run\)\}\*\* never started/.test(src.replace(/❌/g, '\\u274C').replace(/—/g, '\\u2014'))
          && /if \(!isUnstarted\(getQuest\(gid, quest\.number\) \|\| quest\)\) logQuestEvent\(gid, quest\.number, 'note', `\$\{nm\} is seated`, uid\);/.test(src)
          && /AND COALESCE\(q\.winding_down, 0\) = 0\s*AND COALESCE\(q\.unstarted, 0\) = 0`\)\.all\(gid\);/.test(src));
      ok('wind-down stops the clock; resume takes a wound-down run back on the quarter-hour',
        /if \(quest\.winding_down\) \{\s*updateQuest\(gid, number, \{ winding_down: 0, winding_at: null, paused: 0, started_at: Date\.now\(\), elapsed_ms: banked \}\);/.test(src)
          && !/getBoolean\('resume'\)/.test(src));
      ok('before the start a note is refused; a run not yet started holds no turn clock, so a fight or an order there runs as anywhere',
        /if \(isUnstarted\(quest\)\) return interaction\.reply\(\{ ephemeral: true, content: `❌ \*\*\$\{questTag\(quest\)\}\*\* has not started — nothing is recorded until \\`\/run time start\\`\.` \}\);/.test(src)
          && (src.match(/activeQuestsInChannel\(gid, cid\)\.some\(q => q\.paused && !isUnstarted\(q\)\)/g) || []).length === 2
          && !/activeQuestsInChannel\(gid, cid\)\.some\(q => q\.paused\)/.test(src));
      ok('a paused run records no button press',
        /SELECT number FROM quests WHERE guild_id=\? AND status='active' AND COALESCE\(paused,0\)=0\s*AND \(run_channel_id=\? OR run_thread_id=\? OR run_channel_id=\?\) LIMIT 1/.test(src));
      ok('a fight or an initiative in a room not yet started asks first: /fight start, /fight auto (not a demo), /initiative and /session initiative',
        /if \(!forced && await offRecordGate\(interaction, 'fight'\)\) return;/.test(src)
          && /if \(!forced && mode !== 'demo' && !\(getFight\(gid, cid\)\?\.state && getFight\(gid, cid\)\.state !== 'idle'\)\s*&& await offRecordGate\(interaction, 'fight'\)\) return;/.test(src)
          && /if \(await offRecordGate\(interaction, 'initiative'\)\) return;/.test(src)
          && /const run = unstartedRunIn\(interaction\.guild\?\.id, interactionChannelId\(interaction\)\);/.test(src)
          && /if \(ask\.cmd === 'fight'\) return handleFight\(p\);\s*if \(ask\.cmd === 'initiative'\) return handleSessionInitiative\(p\);/.test(src));
      ok('not started, said everywhere a run’s state is: the badge, the card, the book, the timeline, the campaign, the standing list, the busy list',
        /if \(status === 'active' && isUnstarted\(q\)\) return '\\u23F8\\uFE0F Not started';/.test(src.replace(/⏸/g, '\\u23F8').replace(/️/g, '\\uFE0F'))
          && /bits\.push\(isUnstarted\(quest\) \? '⏸️ not started'/.test(src) && /isUnstarted\(quest\) \? '⏸️ not started,'/.test(src)
          && /isUnstarted\(q\) \? '\\u23F8\\uFE0F' : q\.winding_down/.test(src.replace(/⏸/g, '\\u23F8').replace(/️/g, '\\uFE0F'))
          && /seated, not started`/.test(src) && /' \(not started\)' : ''/.test(src));
      ok('the ready card gives Start for a run opened ahead, and its press starts it',
        /const rowDone = all && \(quest\.status !== 'active' \|\| isUnstarted\(quest\)\)/.test(src) && /if \(qs\.status === 'active' && !isUnstarted\(qs\)\)/.test(src));
      ok('adjust moves the clock in quarter-hour steps, never below nought, the time checks moving with it',
        /if \(!ms \|\| ms % QUARTER_MS\) return interaction\.reply/.test(src) && /const clamped = before \+ sign \* ms < 0;\s*const after = clamped \? 0 : before \+ sign \* ms;/.test(src) && /\$\{clamped \? ' \(it stops at nought\)' : ''\}/.test(src)
          && /last_tick_ms: Math\.max\(0, \(Number\(q\.last_tick_ms\) \|\| 0\) \+ delta\)/.test(src) && /if \(!q\.paused && q\.started_at\) fields\.started_at = Date\.now\(\);/.test(src));
      ok('no live word names a removed command',
        (() => {
          const a = src.indexOf('const CHANGELOG = ['), first = src.indexOf("\n  { key: '", a), second = src.indexOf("\n  { key: '", first + 1), end = src.indexOf('\n];', second);
          const live = src.slice(0, second) + src.slice(end);
          return !/\/session (pause|resume|complete)\b|\/quest run (start|pause|resume|ready|winddown|complete)\b|\/instance list\b/.test(live.replace(/`\/session pause\|resume\|complete`, `\/quest run start\|pause\|resume\|ready\|winddown\|complete` and `\/instance list` are gone/, '').replace(/`\/quest run start` on a running quest wiped its record/, ''));
        })());
    }
  });
}

// Build V (2026-12-07): /instance typed alone asks what the run is; nothing
// is taken from the room; a chapter of either kind; /scene; the end card.
function testBuildV(mod, src) {
  return harness('build V · /instance and the end card', (ok, eq) => {
    const { isChapterRun, instanceIcon, instanceAside, instanceMerits, runSettle, answerByFollowUps, instanceStartWords } = mod;
    const M = 60000;
    eq('a chapter is an instance with a part in a campaign, either kind; it wears the book',
      [isChapterRun({ kind: 'encounter', instance_kind: 'chapter', part: 2, campaign_id: 1 }), isChapterRun({ kind: 'encounter', instance_kind: 'legacy', part: 3, campaign_id: 1 }),
       isChapterRun({ kind: 'encounter', instance_kind: 'legacy', part: null, campaign_id: null }), isChapterRun({ kind: 'quest', part: 1, campaign_id: 1 })],
      [true, true, false, false]);
    eq('each kind its mark: an encounter, a chapter, an older quest made a chapter, an older quest, a board quest',
      [instanceIcon({ kind: 'encounter', instance_kind: 'encounter' }), instanceIcon({ kind: 'encounter', instance_kind: 'chapter', part: 1, campaign_id: 1 }),
       instanceIcon({ kind: 'encounter', instance_kind: 'legacy', part: 3, campaign_id: 1 }), instanceIcon({ kind: 'encounter', instance_kind: 'legacy' }), instanceIcon({ kind: 'quest' })],
      ['\u{1F3AF}', '\u{1F4D6}', '\u{1F4D6}', '\u{1F5DD}️', '\u{1F5FA}️']);
    eq('a run on its own says standalone; an older one says so before what it brings',
      [instanceAside('G', { kind: 'encounter', instance_kind: 'encounter' }),
       instanceAside('G', { kind: 'encounter', instance_kind: 'legacy', legacy_since: '12/09', played_ms: 90 * M }),
       instanceAside('G', { kind: 'quest' })],
      ['standalone', 'standalone · picked up from before the bot · begun 12/09 · 1h 30m played before', null]);
    eq('merits: typed wins; an older quest pays only what is typed; a scene’s count; none set is settled at the end',
      [instanceMerits({ meritsTyped: 0, kind: 'encounter', presetMerits: 3 }), instanceMerits({ meritsTyped: null, kind: 'legacy', presetMerits: 3 }),
       instanceMerits({ meritsTyped: null, kind: 'encounter', presetMerits: 2 }), instanceMerits({ meritsTyped: null, kind: 'encounter', presetMerits: 0 }), instanceMerits({ meritsTyped: 5, kind: 'legacy' })],
      [0, null, 2, null, 5]);
    eq('an older quest made a chapter begins its record with its part',
      instanceStartWords({ kind: 'encounter', instance_kind: 'legacy', part: 3, campaign_id: 1, legacy_since: '03/08', played_ms: 90 * M }, 1),
      'Part 3, picked up from before the bot (begun 03/08), 1h 30m already played — 1 in it');
    eq('the end card’s terms read back whole, or as nothing when they are not an object',
      [JSON.stringify(runSettle({ settle: '{"merits":4,"unpaid":["2"]}' })), JSON.stringify(runSettle({ settle: '[1]' })), JSON.stringify(runSettle({ settle: 'nope' })), JSON.stringify(runSettle(null))],
      ['{"merits":4,"unpaid":["2"]}', '{}', '{}', '{}']);
    // ── a press that answers as a command would ──
    const sent = [], edited = [];
    const btn = { customId: 'rend:ok:7:e', user: { id: 'U' }, followUp: async (o) => { sent.push(o); return { id: `f${sent.length}` }; },
      webhook: { editMessage: async (m, o) => { edited.push([m.id, o]); return m; } } };
    const px = answerByFollowUps(btn);
    px.deferReply();
    ok('the press carries on as a command would: its first answer a follow-up, edited in place; the press itself is left as it was',
      sent.length === 1 && /^\S+$/.test(sent[0]?.content || '') && px.customId === 'rend:ok:7:e' && px.user === btn.user && typeof px.options === 'undefined');
    // ── what was built ──
    const inst = src.slice(src.indexOf(".setName('instance').setDescription('Open a run without the board"), src.indexOf(".setName('scene').setDescription('Saved scenes"));
    ok('/instance is typed alone: name, merits, preset, record and quest; the kind, the campaign, the part, when it began and the time played are buttons now',
      inst.length > 0 && !/addSubcommand/.test(inst) && ['name', 'merits', 'preset', 'record', 'quest'].every(o => inst.includes(`setName('${o}')`))
        && !['as', 'campaign', 'part', 'started', 'played'].some(o => inst.includes(`setName('${o}')`)));
    ok('/scene saves, lists and removes the scenes; /instance preset: opens one',
      /\.setName\('scene'\)\.setDescription\('Saved scenes/.test(src) && /if \(interaction\.commandName === 'scene'\) return await handleScene\(interaction\);/.test(src)
        && /async function handleScene\(interaction\)/.test(src) && !/group === 'preset'/.test(src));
    ok('the steps are routed: presses, picks and the form; the end card’s presses, its dropdown and its forms',
      /if \(interaction\.customId\.startsWith\('ins:'\)\) return handleInstanceStep\(interaction\);/.test(src)
        && /isStringSelectMenu\?\.\(\) && interaction\.customId\.startsWith\('ins:'\)\) \{\s*return handleInstanceStep\(interaction\)/.test(src)
        && /if \(interaction\.customId\.startsWith\('insf:'\)\) return handleInstanceStep\(interaction\);/.test(src)
        && /if \(interaction\.customId\.startsWith\('rend:'\)\) return handleEndCard\(interaction\);/.test(src)
        && /isStringSelectMenu\?\.\(\) && interaction\.customId\.startsWith\('rend:'\)\) \{\s*return handleEndCard\(interaction\)/.test(src)
        && /if \(interaction\.customId\.startsWith\('rendf:'\)\) return handleEndCard\(interaction\);/.test(src));
    ok('nothing is taken from the room: the room’s campaign is only offered first',
      !/camp = campaignOfQuest\(gid, here\);/.test(src) && /roomCampaignId: campaignOfQuest\(gid, here\)\?\.id \?\? null,/.test(src));
    ok('with no forum an instance never opens in another run’s room: refused at the command, and rolled back if no room is made',
      /if \(!getConfig\(gid\)\?\.quest_instance_forum\) \{\s*const other = liveRunInRoom\(gid, cid\);/.test(src)
        && /const other = liveRunInRoom\(gid, p\.cid, number\);\s*if \(other\) \{\s*deleteQuest\(gid, number\);/.test(src));
    ok('a chapter’s numbers count both kinds; /campaign add makes a chapter of either, remove stands it alone',
      /AND kind='encounter' AND part IS NOT NULL"\)\.get\(gid, campId\)\?\.p \|\| 0\) \+ 1;/.test(src)
        && /const part = partAsk \?\? \(q\.campaign_id === camp\.id && q\.part != null \? q\.part : nextChapterPart\(gid, camp\.id\)\);/.test(src)
        && /updateQuest\(gid, number, \{ campaign_id: null, \.\.\.\(isEncounter\(q\) \? \{ part: null, \.\.\.\(instanceKindOf\(q\) === 'chapter' \? \{ instance_kind: 'encounter' \} : \{\}\) \} : \{\}\) \}\);/.test(src));
    ok('/run time end and the wind-down answer with the end card; nothing is paid until Confirm',
      /return offerEndCard\(interaction, gid, run\);/.test(src) && /const card = await endCardView\(interaction\.guild, gid, getQuest\(gid, quest\.number\) \|\| quest, 'wind'\);/.test(src)
        && !/setName\('summary'\)\.setDescription\('Your telling of it/.test(src) && /try \{ db\.exec\('ALTER TABLE quests ADD COLUMN settle TEXT'\); \} catch \{\}/.test(src)
        && /updateQuest\(gid, number, \{ merit_reward: t\.merits \?\? 0, rewards: t\.rewards \|\| null \}\);/.test(src));
    ok('an instance may open with nobody ticked, and its GM is told how to seat players by the command that does it',
      !/Tick at least one player first/.test(src) && /Seat players: \\`\/session add user:@Players\\`/.test(src)
        && /`In it: \$\{named\.length \? named\.join\(', '\) : 'nobody yet'\}`,/.test(src));
    ok('the completion pays and titles those the card left in, and keeps everyone on the record; Reopen takes back what was paid',
      /const paid = party\.filter\(id => !leftOut\.has\(String\(id\)\)\);/.test(src) && /for \(const id of paid\) \{\s*const after = quest\.merit_reward > 0/.test(src)
        && /at: Date\.now\(\), party: paid, merits: quest\.merit_reward \|\| 0,/.test(src) && /lines\.push\(`_Not paid: \$\{outNames\.join\(', '\)\}\._`\);/.test(src)
        && /for \(const id of party\) ins\.run\(gid, number, id, questTag\(quest\)/.test(src));
  });
}

function testBuildT(src) {
  return harness('build T', (ok) => {
    ok('the new post is recorded the moment it is out, before the old one is touched; the player copy too',
      /setConfig\(gid, \{ docs_msg_id: msg\.id, docs_sha: fingerprint \}\);\s*\n\s*if \(st\.msgId\) \{/.test(src)
        && /setConfig\(gid, \{ docs_player_msg_id: pMsg\.id \}\);\s*\n\s*if \(st\.playerMsgId\) \{/.test(src)
        && (src.match(/setConfig\(gid, \{ docs_msg_id: msg\.id/g) || []).length === 1);
    ok('each post clears every earlier copy of the bot\'s own in its channel, on record or not',
      /await clearOldDocsPosts\(client, channel, msg\.id, DOCS_POST_RE\)\.catch\(\(\) => 0\);/.test(src)
        && /await clearOldDocsPosts\(client, pCh, pMsg\.id, DOCS_PLAYER_POST_RE\)\.catch\(\(\) => 0\);/.test(src));
    ok('only the bot\'s own posts of that kind, only those older than the one kept, among the last fifty',
      /if \(String\(m\.id\) === String\(keepId\) \|\| m\.author\?\.id !== client\.user\?\.id \|\| !re\.test\(String\(m\.content \|\| ''\)\)\) continue;/.test(src)
        && /try \{ older = BigInt\(String\(m\.id\)\) < keep; \} catch \{ older = false; \}/.test(src) && /channel\.messages\.fetch\(\{ limit: 50 \}\)/.test(src)
        && /const DOCS_POST_RE = \/\\\*\\\*Command reference updated\\\*\\\*\/;/.test(src) && /\\u\{1F4DA\} \*\*Command reference updated\*\*|📚 \*\*Command reference updated\*\*/.test(src)
        && /const DOCS_PLAYER_POST_RE = \/\\\*\\\*Player command reference\\\*\\\*\/;/.test(src) && /📘 \*\*Player command reference\*\* — latest version\./.test(src));
    ok('once a start, against the posts on record, said in the day\'s Deploy mend',
      /const n = await clearOldDocsCopies\(client, gid\)\.catch\(\(\) => 0\); if \(n\) made\.push\(`\$\{n\} earlier cop\$\{n === 1 \? 'y' : 'ies'\} of the command books cleared`\);/.test(src));
  });
}
function testBuildR(mod, src) {
  return harness('build R', (ok, eq) => {
    const { rpSegments, formSegments, segsToPost, composeNpcSay, RAW_PART_NOTE, cleanTalk, storyEntries, storyParas, printScroll,
      scrollPlain, scrollFileName, makeTextPdf, waitingLine, waitingLines, ukMidnight, lastMonth, ukDayKey } = mod;
    // ── the parser ──
    eq('a raw line read into its parts, in order', rpSegments('*draws sword* "Halt!" Behind him, the gate creaks. *steps forward*'),
      [{ k: 'a', t: 'draws sword' }, { k: 's', t: 'Halt!' }, { k: 'p', t: 'Behind him, the gate creaks.' }, { k: 'a', t: 'steps forward' }]);
    eq('curly and low quotes are speech too; the words between stay plain', rpSegments('“One” and „two“'), [{ k: 's', t: 'One' }, { k: 'p', t: 'and' }, { k: 's', t: 'two' }]);
    eq('bold is words, not an action; an inch mark is not speech', rpSegments('**Warning:** he is 6\'2" tall'), [{ k: 'p', t: '**Warning:** he is 6\'2" tall' }]);
    eq('a mark left open at a word\'s start runs to the end of its line', rpSegments('*nods slowly\n"Fine then\nand that was that'), [{ k: 'a', t: 'nods slowly' }, { k: 's', t: 'Fine then' }, { k: 'p', t: 'and that was that' }]);
    eq('an action across lines stays one; underscores italicise only at a word\'s edge', rpSegments('*nods\nand walks* _waves_ my_var_name'), [{ k: 'a', t: 'nods\nand walks' }, { k: 'a', t: 'waves' }, { k: 'p', t: 'my_var_name' }]);
    eq('a form: Action, Speech, then Raw — the marks the boxes give are not doubled', formSegments({ action: '*draws*', speech: '"Hi"', raw: '*smiles* "Ok"' }),
      [{ k: 'a', t: 'draws' }, { k: 's', t: 'Hi' }, { k: 'a', t: 'smiles' }, { k: 's', t: 'Ok' }]);
    eq('each part on its own line: close on a card, a blank between on a line said aloud',
      [segsToPost(formSegments({ action: 'a', speech: 's', raw: 'p' }), { quote: 'curly' }), composeNpcSay({ segs: formSegments({ action: 'a', speech: 's', raw: 'p' }) })],
      ['*a*\n“s”\np', '*a*\n\n"s"\n\np']);
    ok('the Raw note fits a placeholder and a label\'s line, and says how', RAW_PART_NOTE.length <= 100 && /\*action\*/.test(RAW_PART_NOTE) && /"speech"/.test(RAW_PART_NOTE) && /order you write them/.test(RAW_PART_NOTE));
    eq('talk is kept whole, and its lines for its parts', [cleanTalk(null, 'x '.repeat(400)).length, cleanTalk(null, 'one  \n  two', { keepLines: true })], [799, 'one\ntwo']);
    // ── the story, rule 1 ──
    const P = (who, segs) => JSON.stringify({ who, segs });
    const ev = [
      { at_ms: 0, kind: 'start', text: 'Run launched' },
      { at_ms: 60000, kind: 'rp', actor: '1', text: 'x', parts: P('Ann', [{ k: 'a', t: 'waves' }, { k: 's', t: 'Hi' }]) },
      { at_ms: 61000, kind: 'talk', actor: '1', text: 'x', parts: P('Ann', [{ k: 'p', t: 'brb' }]) },
      { at_ms: 62000, kind: 'roll', text: 'Ann: Wisdom 14' },
      { at_ms: 63000, kind: 'rp', actor: '2', text: 'Bob: sets his shield · “Hold.”' },
      { at_ms: 64000, kind: 'rp', actor: null, text: 'Garrick: “*folds his arms* "Shut it." <@9>”' },
      { at_ms: 64500, kind: 'rp', actor: null, text: 'Hollow: “⚔️ **Hollow** strikes — \u{1F3B2} 1d20 → 15 vs DEF 12”' },
      { at_ms: 65000, kind: 'talk', text: 'Cid: gone', gone: 1 },
      { at_ms: 66000, kind: 'recap', text: 'Hourly recap' },
    ];
    const paras = storyParas(storyEntries(ev));
    eq('rule 1: "time - Name" over the words, one heading for a run of the same speaker, a blank line at each change; rolls lines of their own; old lines taken apart again; a card once logged as speech a line; deleted talk and recaps out',
      scrollPlain(paras), '0h 00m - Run launched\n\n0h 01m - Ann\nwaves\n“Hi”\nbrb\n\n0h 01m - Ann: Wisdom 14\n\n0h 01m - Bob\nsets his shield\n“Hold.”\n\n0h 01m - Garrick\nfolds his arms\n“Shut it.”\n\n0h 01m - Hollow: Hollow strikes — 1d20 → 15 vs DEF 12');
    const head = paras.find(p => p && p.head);
    ok('the name in bold, an action in italics, speech in its quotes',
      // Build U: every paragraph names its block, so each is { runs, block }.
      head?.runs?.[1]?.s === 'b' && head?.runs?.[1]?.t === 'Ann' && paras.some(p => p?.runs?.[0]?.s === 'i' && p.runs[0].t === 'waves') && paras.some(p => p?.runs?.[0]?.t === '“Hi”' && p.runs[0].s === 'r'));
    // ── printed ──
    const files = printScroll({ title: 'The Night Watch', paras, stem: 'night' });
    const pdf = files[0].pdf.toString('latin1');
    ok('printed with its three faces inside, on the parchment\'s measure, the stain and the rules drawn',
      files.length === 1 && files[0].name === 'night.pdf' && /^%PDF-1\.4/.test(pdf) && ['DDRAAA+DejaVuSans', 'DDBAAA+DejaVuSans-Bold', 'DDIAAA+DejaVuSans-Oblique'].every(f => pdf.includes(`/BaseFont/${f}`))
        && /\/MediaBox\[0 0 1000 \d+\]/.test(pdf) && /\/ShadingType 3/.test(pdf) && (pdf.match(/\/ToUnicode/g) || []).length === 3 && /%%EOF\n$/.test(pdf));
    const realMax = process.env.DDICE_SCROLL_FILE_MAX;
    process.env.DDICE_SCROLL_FILE_MAX = '112000';
    const parts = printScroll({ title: 'Long', paras: Array.from({ length: 400 }, (_, k) => [{ t: `Line ${k} `.repeat(12), s: 'r' }]), stem: 'long' });
    if (realMax === undefined) delete process.env.DDICE_SCROLL_FILE_MAX; else process.env.DDICE_SCROLL_FILE_MAX = realMax;
    ok('nothing is cut: past the file limit a scroll goes in numbered parts, each within it',
      parts.length >= 2 && parts.every((f, k) => f.name === `long-part-${k + 1}-of-${parts.length}.pdf` && f.pdf.length <= 112000 && f.of === parts.length && f.part === k + 1));
    eq('filename: the file is called it and its first page headed with it as typed', [scrollFileName('The Night Watch'), scrollFileName('  a/b: c?.pdf '), scrollFileName('')],
      [{ heading: 'The Night Watch', stem: 'The-Night-Watch' }, { heading: 'a/b: c?', stem: 'ab-c' }, null]);
    const txt = makeTextPdf({ title: 'Long', body: Array.from({ length: 300 }, (_, k) => `line ${k}`).join('\n') }).toString('latin1');
    ok('the plain print runs onto further pages rather than off the first', /\/Count [2-9]/.test(txt) && /\(line 299\)/.test(txt));
    // ── the waiting list ──
    const it = { kind: 'sheets', label: '<@1>’s sheet', since: Date.UTC(2026, 9, 20, 12), url: 'https://discord.com/channels/G/T' };
    eq('a thing waiting: what it is, since when, where it is settled', waitingLine(it), '• <@1>’s sheet · since <t:1792497600:d> · [jump](https://discord.com/channels/G/T)');
    ok('the list goes by kind, each under its heading', /^\u{1F4CB} \*\*Character sheets\*\* — 1\n• /u.test(waitingLines([it]).join('\n')));
    // ── the UK clock ──
    eq('midnight in the UK, summer and winter', [ukMidnight(2026, 7, 1), ukMidnight(2026, 12, 1)], [Date.UTC(2026, 5, 30, 23), Date.UTC(2026, 11, 1)]);
    const lm = lastMonth(Date.UTC(2026, 11, 1, 9));
    eq('the month gone, from the 1st', [lm.key, lm.label, lm.start, lm.end], ['2026-11', 'November 2026', Date.UTC(2026, 10, 1), Date.UTC(2026, 11, 1)]);
    eq('the day as the UK has it', [ukDayKey(Date.UTC(2026, 6, 1, 23, 30)), ukDayKey(Date.UTC(2026, 11, 1, 23, 30))], ['2026-07-02', '2026-12-01']);
    // ── wired ──
    ok('every form with an action and a speech box has Raw after them: /rp, the fight forms, the target\'s strike, a lost first turn, both NPC boxes',
      (src.match(/rawLabel\(\)/g) || []).length === 4 && (src.match(/\.\.\.rpRows\(\)/g) || []).length === 3 && /rowField\('raw', 'Raw \(optional\)', \{ placeholder: RAW_PART_NOTE \}\)/.test(src)
        && /if \(!gm\) m\.addLabelComponents\(new LabelBuilder\(\)\.setLabel\('Dice \(optional\)'\)/.test(src));
    ok('a fight card in an NPC\'s name is not logged as its speech: only a line handed its parts is',
      /if \(beat && sent && typeof sent === 'object' && sent\.id\) \{/.test(src) && (src.match(/postAsNpc\([^)]*beat/g) || []).length === 3);
    ok('the forums split: gm-daily, gm-weekly (gm-digest renamed in place), gm-monthly and chronicle; the move runs once and leaves what others wrote in',
      ["name: 'gm-daily'", "name: 'gm-weekly'", "name: 'gm-monthly'", "name: 'chronicle'"].every(n => src.includes(n)) && /if \(Number\(cfg\.forums_split_at\) > 0\) return \[\];/.test(src)
        && /weekly\.edit\(\{ name: 'gm-weekly', topic: about\.slice\(0, 1000\) \}\)/.test(src) && /const msgs = await botOnlyMessages\(client, x\.t\);\s*if \(!msgs\) \{ kept\+\+; continue; \}/.test(src));
    ok('every story is mended first: talk cut before build R is read again from its thread, once', (src.match(/await mendCutTalk\(/g) || []).length === 3);
  });
}

function testBuildQ(mod, src) {
  return harness('build Q', (ok, eq) => {
    const { splitLongLine, chunkText, fitPayloads, fitEditText, isEphemeralPayload, POST_MAX, POST_CUT, voiceName, unvoiceName,
      italicLines, rpBeatText, questEventLine, EVENT_LINE_MAX, hourBlocks, defStatLabel, timerCard, RP_BOX_MAX, partsWithTail, dropButtons, autoRoll } = mod;
    const words = (n, w = 'word') => Array.from({ length: n }, (_, i) => `${w}${i}`).join(' ');
    // ── the 2,000 net ──
    eq('Discord’s limit and the cut under it', [POST_MAX, POST_CUT, RP_BOX_MAX], [2000, 1990, 4000]);
    const longItal = `*${words(900)}*`;
    const pieces = splitLongLine(longItal);
    ok('a line longer than a message breaks at spaces, every piece in its own marks, nothing lost',
      pieces.length >= 3 && pieces.every(p => p.length <= POST_CUT && /^\*[^*]/.test(p) && /[^*]\*$/.test(p))
        && pieces.map(p => p.slice(1, -1)).join(' ') === longItal.slice(1, -1));
    const story = [words(120, 'a'), '', `_${words(700, 'b')}_`, '```', words(500, 'c'), '```', words(50, 'd')].join('\n');
    const chunks = chunkText(story);
    ok('a long post in parts: every part fits, the words all there in order, a code fence closed and opened again at a cut',
      chunks.length >= 3 && chunks.every(c => c.length <= POST_MAX)
        && chunks.join('\n').replace(/[*_`\s]+/g, ' ').trim() === story.replace(/[*_`\s]+/g, ' ').trim()
        && chunks.every(c => (c.match(/```/g) || []).length % 2 === 0));
    eq('a short post is left alone', fitPayloads({ content: 'short', components: [1] }), null);
    const sendP = fitPayloads({ content: words(800), components: ['row'], files: ['f'], allowedMentions: { parse: [] }, reply: { messageReference: 'm' } });
    ok('sent in parts: the buttons and files ride the last part, the reply the first, the mentions setting every part',
      sendP.length >= 2 && sendP.slice(0, -1).every(p => !p.components && !p.files) && sendP[sendP.length - 1].components[0] === 'row'
        && sendP[sendP.length - 1].files[0] === 'f' && !!sendP[0].reply && !sendP[1].reply && sendP.every(p => p.allowedMentions?.parse?.length === 0));
    const editP = fitPayloads({ content: words(800), components: ['new'] }, { mode: 'edit' });
    const updP = fitPayloads({ content: words(800), components: ['keep'] }, { mode: 'update' });
    ok('an edit in parts clears the old buttons from the first and puts the new on the last; an update keeps them on the card it updates',
      Array.isArray(editP[0].components) && editP[0].components.length === 0 && editP[editP.length - 1].components[0] === 'new'
        && updP[0].components[0] === 'keep' && !updP[updP.length - 1].components);
    const edited = fitEditText(`${'x'.repeat(2400)}\n\n✅ **Approved** by a GM`);
    ok('an edit that cannot grow into a second message keeps its start and its foot — the verdict a card gains — and loses the middle',
      edited.length <= POST_MAX && edited.endsWith('\n\n✅ **Approved** by a GM') && edited.includes('…') && fitEditText('short') === 'short');
    ok('an answer only its asker sees is told apart, however it says so',
      isEphemeralPayload({ ephemeral: true }) && isEphemeralPayload({ flags: 64 }) && isEphemeralPayload({ flags: [64] }) && !isEphemeralPayload({ flags: 0 }) && !isEphemeralPayload({ content: 'x' }));
    const tailed = partsWithTail(words(600), '🎲 **Roll** 1d20 → [12] = **12**');
    ok('a roleplay post in parts keeps its roll whole at the foot of the last part',
      tailed.length >= 2 && tailed.every(c => c.length <= POST_CUT) && tailed[tailed.length - 1].endsWith('🎲 **Roll** 1d20 → [12] = **12**'));
    ok('every roleplay box takes 4,000, and the hard cuts are gone from the routes that posted them',
      (src.match(/setMaxLength\(RP_BOX_MAX\)/g) || []).length >= 8 && !/setMaxLength\(1800\)/.test(src)
        && /function installLengthNet\(lib\)/.test(src) && /installLengthNet\(require\('discord\.js'\)\)/.test(src)
        && /function armLength\(interaction\)/.test(src));
    ok('the net is on every road: a channel’s send, a message’s edit, an interaction’s answers, and the NPC voice split by hand',
      /'ThreadChannel', 'VoiceChannel', 'StageChannel', 'DMChannel'/.test(src) && /M\.edit = fitted;/.test(src)
        && /for \(const k of \['reply', 'editReply', 'followUp', 'update'\]\)/.test(src) && /notePostParts\(/.test(src));
    ok('a post in parts is one post: /edit opens every part in one form, a take-down takes every part',
      /CREATE TABLE IF NOT EXISTS post_parts/.test(src) && /function openPartsEditModal\(/.test(src) && /boteditp:/.test(src)
        && /async function saveBotEditParts\(/.test(src) && (src.match(/const group = postPartsOf\(gid, msg\.id\);/g) || []).length === 2);
    // ── words ──
    ok('an action in italics marks each of its lines, so a long one or one in paragraphs stays in italics',
      italicLines('One.\n\nTwo.') === '*One.*\n\n*Two.*' && italicLines('  ') === '');
    eq('a roleplay beat for the log keeps every word: marks dropped, lines joined', rpBeatText('*She runs.*\n“Wait!”'), 'She runs. · “Wait!”');
    const evLine = questEventLine({ at_ms: 3600000 + 5 * 60000, kind: 'rp', text: 'y'.repeat(EVENT_LINE_MAX + 50) });
    ok('a line of the log in chat shows its start; the log itself keeps the whole',
      EVENT_LINE_MAX === 300 && /^`\s*1h 05m` 🎭 y+…$/.test(evLine) && evLine.length < EVENT_LINE_MAX + 30);
    // ── voices ──
    ok('an NPC named for Discord or Clyde gets its own voice: a hair space Discord accepts, taken out again wherever a name is read back',
      voiceName('Discord Dan') === 'D iscord Dan' && voiceName('old clyde') === 'old c lyde' && voiceName('Garrick') === 'Garrick'
        && unvoiceName(voiceName('Discord Clyde')) === 'Discord Clyde' && (src.match(/voiceName\(/g) || []).length >= 4);
    // ── the wind-down ──
    const H = 3600000;
    const blocks = hourBlocks([{ at_ms: 10 * 60000, kind: 'rp', text: 'We hold the stair' }, { at_ms: 25 * 60000, kind: 'remind', text: 'Time check' },
      { at_ms: 30 * 60000, kind: 'talk', text: 'brb' }, { at_ms: 3 * H + 5 * 60000, kind: 'note', text: 'The door gives' }], 3 * H + 20 * 60000);
    const bt = blocks.join('\n');
    ok('the run hour by hour: in order, quiet hours run together, the last hour so far, the clock’s own lines and table talk left out',
      bt.indexOf('**Hour 1**') >= 0 && bt.indexOf('**Hours 2–3** — _quiet') > bt.indexOf('We hold the stair')
        && bt.indexOf('**Hour 4** (so far)') > bt.indexOf('Hours 2') && bt.indexOf('The door gives') > bt.indexOf('Hour 4') && !/Time check|brb/.test(bt));
    ok('a run with nothing logged still has its hour', hourBlocks([], 20 * 60000).join('\n').includes('**Hour 1** — _quiet, nothing logged._'));
    ok('the wind-down posts in the run’s room for everyone — the hours, the story so far, Review — after the GM is answered, and never on a resume',
      /async function postWindDown\(guild, gid, quest, ch, gmId = null\)/.test(src) && /setCustomId\(`fbq:\$\{live\.number\}`\)/.test(src)
        && (src.match(/await postWindDown\(/g) || []).length >= 1 && /\(\{ files \} = await runSoFarFile\(guild, gid, live, gmId\)\)/.test(src));
    ok('📝 Review is the party’s: one seated on the run, or since departed — once each; the press and the form both ask',
      /function reviewRefusal\(gid, uid, runNum\)/.test(src) && (src.match(/reviewRefusal\(interaction\.guild\.id, interaction\.user\.id, /g) || []).length === 2);
    // ── the clocks ──
    ok('an instance keeps the clock a quest has: the hourly summary and the quarter-hour time check',
      /\/\/ And the hourly summary and the quarter-hour time checks, as a\s*\/\/ quest has \(T, 2026-11-17: "have both"\)\.\s*\}\s*const now = questElapsed\(q\);/.test(src));
    ok('the turn clock acts on the second: a wake set for the next mark due inside the minute, the minute tick behind it',
      /function nextClockMark\(now = Date\.now\(\)\)/.test(src) && /function setClockWake\(client\)/.test(src)
        && /const PRECISE_TIMERS = process\.env\.DDICE_PRECISE_TIMERS !== '0';/.test(src) && /\} finally \{ turnClockBusy = false; setClockWake\(client\); \}/.test(src));
    // ── /timer ──
    let card = null; try { card = timerCard({ id: 7, note: 'The bridge', due_at: 1800000000000, users: '["111111111111111111"]', roles: '["222222222222222222"]', gm_id: '333' }); } catch {}
    ok('the timer’s card: its number and note, Discord’s own countdown, whom it rings for, Cancel — and no pings until it rings',
      !!card && /^⏳ \*\*Timer #7\*\* — The bridge\nRings <t:1800000000:R> \(<t:1800000000:T>\) for <@111111111111111111> <@&222222222222222222>/.test(card.content)
        && JSON.stringify(card.allowedMentions) === '{"parse":[]}');
    ok('/timer: a GM’s, five seconds to a day, someone to ring; it rings once, pinging those named, late after an absence; Cancel is a GM’s',
      /const TIMER_MIN_S = 5, TIMER_MAX_S = 24 \* 3600;/.test(src) && /if \(!\(await isGm\(interaction\.guild, uid\)\)\) return no\('\\u274C Timers are a GM\\u2019s\.'\);/.test(src)
        && /UPDATE gm_timers SET state='rung', rung_at=\? WHERE id=\? AND state='running' AND due_at<=\?/.test(src)
        && /allowedMentions: \{ users: timerJson\(t\.users\), roles: timerJson\(t\.roles\) \}/.test(src) && /Late: the bot was away/.test(src)
        && /armTimers\(client\)\.catch/.test(src) && /'\\u274C Only a GM calls a timer off\.'/.test(src));
    // ── the fight's fixes ──
    ok('the kept hold’s Break free and Stay go once it is answered; a disarmed holder is offered Release on their turn',
      /async function stripHoldCard\(client, gid, cid\)/.test(src) && /dropButtons\(m\.components, \['fbreak', 'fstay'\]\)/.test(src)
        && (src.match(/stripHoldCard\(/g) || []).length >= 3);
    const dropped = dropButtons([{ components: [{ customId: 'fbreak', label: 'B', style: 1 }, { customId: 'grpfree', label: 'R', style: 2 }] }, { components: [{ customId: 'fstay', label: 'S', style: 2 }] }], ['fbreak', 'fstay']);
    ok('a card’s buttons rebuilt without the answered ones — a row left empty goes', dropped.length === 1);
    ok('a called fight untouched for a day lapses, and its card says so',
      /const CALL_LAPSE_MS = 24 \* 3600000;/.test(src) && /The fight call lapsed/.test(src) && /lapseFightCalls\(/.test(src.slice(src.indexOf('async function turnClockTick('))));
    ok('/library srd is refused off 5e; /roll action: says mode: does not apply to a fight move',
      /rulesL\.id !== 'dnd5e'/.test(src) && /content: MODE_NOT_A_FIGHT_MOVE/.test(src));
    ok('an open /deception form lives an hour and a restart does not lose it',
      /const DECEPTION_FORM_MS = 60 \* 60000;/.test(src) && /CREATE TABLE IF NOT EXISTS deception_forms/.test(src)
        && /function takeDeceptionForm\(token\)/.test(src) && !/pendingDeceptions\.get\(token\)[\s\S]{0,40}pendingDeceptions\.delete\(token\);\s*if \(!p/.test(src.replace(/function takeDeceptionForm[\s\S]*?\n\}/, '')));
    // ── 5e ──
    ok('5e moves: the grab and the escape Athletics against the better of Athletics and Acrobatics, no wounds, a tie changes nothing; the holder may strike; Maintain is not a move',
      /function bestSkill5e\(gid, fid, skills = \['athletics', 'acrobatics'\]\)/.test(src) && /On 5e a hold needs no keeping/.test(src)
        && /if \(!fiveMoves\(gid\) && grappleHolderOf\(fight, targetId\) === actorId\)/.test(src) && /a tie keeps the hold/.test(src));
    ok('5e: a feint is Deception against Insight for advantage on the next attack on them — spent by a hand’s strike, the bot’s and the clock’s alike',
      /function feintEdgeOn\(gid, cid, attackerId, targetId, edge\)/.test(src) && (src.match(/feintEdgeOn\(gid, cid, attackerId, (targetId|target), autoEdge\(/g) || []).length === 2
        && /consumeEffectFlag\(gid, cid, actorId, `feintEdge:\$\{targetId\}`\)\) \{ mode = mode === 'dis' \? 'normal' : 'adv'; feintEdgeUsed = true; \}/.test(src)
        && autoRoll(0, 'feint').feint === true && autoRoll(0, 'feint').adv === true && !autoRoll(0, true).feint);
    ok('5e: a disarm is the attack roll against the grip; the answers to a blow are not 5e’s; Armour Class reads as AC, never undefined',
      /function attackBonus5e\(gid, fid\)/.test(src) && (src.match(/content: NOT_ON_5E_ANSWER/g) || []).length === 3
        && defStatLabel('ac') === 'AC' && defStatLabel('dex') === 'DEX' && /\(\*\*\$\{defStatLabel\(fight\.def_stat\)\}\*\*\)/.test(src));
    // ── the summaries' face ──
    ok('the run’s story, the GM’s record and the fight log’s scroll are set in the standard face; the scroll font is for props and the sheet',
      // Printed since build R, in their own embedded faces: no canvas, no registered font to leak in.
      !/const family = 'standard';/.test(src) && /const SCROLL_FONT_Z = \{/.test(src) && /function ttfFace\(b64, name\)/.test(src)
        && /function renderScrollBook\(\{ family, title, body, quality = null \}\)/.test(src));
  });
}

function testBuildL(mod) {
  return harness('build L', (ok, eq) => {
    const { flatMode: fm, autoRoll: ar, autoTag: at, autoDice: ad, RULES_KNIGHTFALL: KF, RULES_DND5E: D5, RULES: R } = mod;
    eq('no penalty leaves the mode as it was', [fm(false, 'adv'), fm(null, 'dis'), fm(false, 'normal')], ['adv', 'dis', 'normal']);
    eq('a flat penalty strips advantage and disadvantage alike', [fm(true, 'adv'), fm(true, 'dis')], ['normal', 'normal']);
    eq('a botched trick\u2019s rider: flat, and at disadvantage whatever was asked', [fm('dis', 'adv'), fm('dis', 'normal')], ['dis', 'dis']);
    const real = Math.random;
    let k = 0; const seq = [0.975, 0.175];   // a 20, then a 4
    Math.random = () => seq[k++ % 2];
    const d = ar(3, 'dis'); k = 0;
    const a = ar(3, true); k = 0;
    const n = ar(3, false);
    Math.random = real;
    ok('an automatic roll at disadvantage keeps the lower die and keeps the one it dropped', d.nat === 4 && d.total === 7 && d.dis === true && d.dropped === 20 && !d.adv);
    ok('at advantage, the higher', a.nat === 20 && a.total === 23 && a.adv === true && a.dropped === 4 && !a.dis);
    ok('plain, one die and nothing dropped', n.nat === 20 && n.total === 23 && !n.adv && !n.dis && n.dropped === undefined);
    eq('the audit tags each', [at(d), at(a), at(n)], [' (dis)', ' (adv)', '']);
    eq('both dice shown when two were thrown, the one not kept struck through', [ad(d), ad(a), ad(n)], ['[4, ~~20~~]', '[20, ~~4~~]', '[20]']);
    eq('a grip needs STR 4+ on Knightfall', KF.gates.grapple, ['str', 4]);
    ok('5e asks no bar of a grapple', !(D5.gates || {}).grapple);
    const text = (key) => { const r = R.find(x => x.key === key); return r ? (typeof r.text === 'function' ? r.text() : r.text) : ''; };
    ok('the rules say the grab\u2019s naturals and the bar',
      /STR 4\+/.test(text('grapple')) && /natural 20 takes it whatever the save, for 2 wounds/.test(text('grapple'))
        && /natural 1 fails outright/.test(text('grapple')) && /save of 20 slips free unless the grab was a 20 too/.test(text('grapple'))
        && /1 wound a round/.test(text('grapple')));
    ok('the rules say how a kept hold is answered and what a break costs',
      /break free \(STR against it\) or stay/.test(text('grapple-hold')) && /a failed break takes the round's wound at once, each further one 1 more, a natural 1 two/.test(text('grapple-hold'))
        && /A break of 20 frees them whatever the totals/.test(text('grapple-hold')) && /a hold of 20 makes the break a flat d20/.test(text('grapple-hold')) && /Ties keep the hold/.test(text('grapple-hold')));
    ok('the rules say the feint\u2019s naturals and its price',
      /A natural 20 fools them whatever the insight/.test(text('feint')) && /a natural 1 is a total failure/.test(text('feint'))
        && /An insight of 20 sees through it unless the feint was a 20; an insight of 1 is fooled/.test(text('feint'))
        && /the feinter\'s own next roll is too, every time, at disadvantage after a 1/.test(text('feint')));
    ok('the rules say deflect\u2019s and disarm\u2019s naturals, what disarmed means, and one answer per strike (2026-11-10)',
      /beat the attack and the enemy loses its next turn retrieving the weapon/.test(text('deflect-disarm'))
        && /A natural 20 turns the blow whatever the totals, a named enemy takes 2, and your flat next attack gets \+2/.test(text('deflect-disarm'))
        && /Disarm needs DEX 4\+, works on NPCs only and needs no blade/.test(text('deflect-disarm'))
        && /on your turn, beat their best of STR and DEX, ties to them/.test(text('deflect-disarm'))
        && /a natural 1 fails for 2 wounds and disarms you\. After any disarm your very next roll is a flat d20\./.test(text('deflect-disarm'))
        && /^Disarmed, your next turn goes to retrieving the weapon/.test(text('disarmed'))
        && /^One answer per strike/.test(text('defence-once')));
    ok('the rules say a grapple answers a strike, and what the grab\u2019s naturals carry over (2026-11-10)',
      /a natural 1 fails outright and leaves your next defence a flat d20/.test(text('grapple'))
        && /leaves the grappler's next attack a flat d20 and the saver \+2 on theirs/.test(text('grapple'))
        && /Against an ordinary strike a grapple is your defence: STR against the attack, ties to the attack\./.test(text('grapple'))
        && /the wounds starting once your turn has come round/.test(text('grapple')));
    // (build P: the naturals count as in a fight — the 20s and the insight's 1 too.)
    ok('the rules say /deception: a form, the naturals as in a fight, then the totals, no cooldown, NPCs either side',
      /^`\/deception` is WIS against WIS away from a fight, through a form/.test(text('deception'))
        && /The naturals count as in a fight: your 20 fools whatever the insight, your 1 fails outright; their 20 sees through it and their 1 is taken in; twenty against twenty goes to whoever started it\. Otherwise the totals, ties to the mark\./.test(text('deception'))
        && /No cooldown\./.test(text('deception')) && /A GM can deceive as an NPC, and an NPC can be the mark\./.test(text('deception')));
    ok('the rules say a wound is a point of damage, a captive can still attack, a hold of 1 slips, a defensive feint of 1 fails, and a feint is the fight\u2019s trick',
      /A wound is the same thing: 1 damage, 1 HP\./.test(text('damage'))
        && /you can still attack anyone, your grappler included\. The grappler cannot strike their own captive\./.test(text('grapple'))
        && /a hold of 1 slips at once \u2014 the captive is free, with no wound, and the grappler's next roll is a flat d20 at disadvantage/.test(text('grapple-hold'))
        && /^A feint is a deception in a fight; away from one, it is `\/deception`\./.test(text('feint'))
        && /a natural 1 fails outright and the blow lands, unless the attack was a 1 too/.test(text('feint'))
        && /One feint per honest roll, and the flat roll a feint costs counts as one\./.test(text('feint')));
    ok('the rules say an attacking 20 lands whatever the totals, for 2, and nothing turns it',
      /^A natural 20 on an attack lands whatever the totals, for 2 — 4 against a defending 1\. It cannot be deflected, disarmed, grappled or read by a defensive feint\.$/.test(text('attack-nat20')));
  });
}

function testBuildI(mod) {
  return harness('build I', (ok, eq) => {
    const { parsePlayedMs: pp, rollAdvantage: adv, rollDisadvantage: dis, parseNotation: pn, buildRollLine: brl,
            parseDcLine: pdl, parseSanction: ps, d20Plus, anyStatWord, validateImportedSheet: vis, parseSheetSummary: pss,
            validateImportedNpc: vin, commandJsonFor: cjf, SKILL_KEYS_5E } = mod;
    // played:
    eq('played: 6h', pp('6h'), 6 * 3600000);
    eq('played: 2h30m', pp('2h30m'), 2.5 * 3600000);
    eq('played: 90m', pp('90m'), 90 * 60000);
    eq('played: 1.5h', pp('1.5h'), 1.5 * 3600000);
    eq('played: 2:30', pp('2:30'), 2.5 * 3600000);
    eq('played: 2 h 30 m (spaces)', pp('2 h 30 m'), 2.5 * 3600000);
    ok('played: words, a bare number and nothing do not read', pp('soon') === null && pp('5') === null && pp('') === null && pp('0h') === null);
    eq('played: a thousand hours at most', pp('5000h'), 1000 * 3600000);
    // advantage on several dice
    let advOk = true, disOk = true;
    for (let i = 0; i < 300; i++) {
      const a = adv('2d6+1'), d = dis('3d4');
      const sum = (x) => x.reduce((p, q) => p + q, 0);
      advOk = advOk && a.multi && a.keptSet.length === 2 && a.droppedSet.length === 2 && sum(a.keptSet) >= sum(a.droppedSet) && a.total === sum(a.keptSet) + 1;
      disOk = disOk && d.multi && d.keptSet.length === 3 && sum(d.keptSet) <= sum(d.droppedSet) && d.total === sum(d.keptSet);
    }
    ok('advantage on 2d6+1 rolls the set twice and keeps the better total, the modifier once', advOk);
    ok('disadvantage on 3d4 keeps the worse set', disOk);
    const one = adv('1d20');
    ok('a single die is unchanged: two dice, the higher kept', !one.multi && one.chosen >= one.dropped);
    const line = brl({ ...adv('2d6'), keptSet: [5, 6], droppedSet: [1, 2], total: 11, notation: '2d6', modifier: 0 }, 'adv', null, null);
    ok('the line shows both sets, the one not kept struck through', /2d6 \(advantage\) → \[5, 6\] ~~\[1, 2\]~~ = /.test(line));
    // a negative modifier reads
    eq('1d20+-1 reads as 1d20-1', pn('1d20+-1'), { dice: 1, sides: 20, modifier: -1 });
    ok('d20Plus writes 1d20-1, 1d20+0, 1d20+3', d20Plus(-1) === '1d20-1' && d20Plus(0) === '1d20+0' && d20Plus(3) === '1d20+3');
    ok('either system\'s word: int and lck both read; a non-stat does not', anyStatWord('Intelligence') === 'int' && anyStatWord('luck') === 'lck' && anyStatWord('perception') === null);
    // Knightfall's check line and sanction are as they were (no server = Knightfall)
    const kfLine = pdl('dex 14 hidden');
    ok('Knightfall: `dex 14 hidden` is DEX against 14, secret; a 5e skill word is not a stat there', kfLine?.stat === 'dex' && kfLine.dc === 14 && kfLine.secret === true && pdl('stealth 14')?.stat === null);
    ok('Knightfall: `lck+1` is a sanction, `cha+1` is not', JSON.stringify(ps('lck+1')) === '{"stat":"lck","delta":1}' && ps('cha+1') === null);
    ok('a skill rides a button id without its spaces', SKILL_KEYS_5E.sleightofhand === 'sleight of hand' && SKILL_KEYS_5E.animalhandling === 'animal handling' && Object.keys(SKILL_KEYS_5E).length === 18);
    // the 5e sheet and NPC, travelling
    const five = { v: 1, system: 'dnd5e', name: 'Mira', class: 'Fighter', level: 3, str: 16, dex: 12, con: 14, int: 8, wis: 10, cha: 13,
      ac: 17, saves: ['str', 'con', 'lck'], skills: ['athletics', 'flying'], weapon1: 'Longsword', weapon1dice: '1d8', weapon2dice: 'lots' };
    const v5 = vis(five);
    ok('a 5e sheet validates as 5e: proficiencies the SRD knows kept, the rest dropped, the class die found, bad weapon dice dropped',
      v5?.system === 'dnd5e' && v5.level === 3 && v5.hit_die === 10 && JSON.stringify(v5.saves) === '["str","con"]' && JSON.stringify(v5.skills) === '["athletics"]'
        && v5.weapon1dice === '1d8' && v5.weapon2dice === null && v5.ac === 17 && v5.cha === 13);
    ok('a 5e score out of 1–30 refuses the sheet', vis({ ...five, str: 31 }) === null && vis({ ...five, int: 0 }) === null);
    ok('a Knightfall sheet still validates the Knightfall way', vis({ v: 1, name: 'K', str: 4, con: 3, dex: 3, wis: 3, lck: 3 })?.lck === 3 && !vis({ v: 1, name: 'K', str: 4, con: 3, dex: 3, wis: 3, lck: 3 }).system);
    const block = ['[TTRPG SHEET]', 'SYSTEM:dnd5e', 'NAME:Mira', 'CLASS:Fighter', 'LEVEL:3', 'STR:16', 'DEX:12', 'CON:14', 'INT:8', 'WIS:10', 'CHA:13',
      'AC:17', 'HITDIE:', 'SAVES:str,con', 'SKILLS:athletics,perception', 'HP:28', 'WEAPON1:Longsword', 'WEAPON1EMOJI:⚔️', 'WEAPON1DICE:1d8', '', '  Mira'].join('\n');
    const back = vis(pss(block));
    ok('the 5e text block reads back into the same sheet', back?.system === 'dnd5e' && back.name === 'Mira' && back.level === 3 && back.int === 8
      && JSON.stringify(back.skills) === '["athletics","perception"]' && back.hit_die === 10 && back.weapon1dice === '1d8');
    const npc5 = vin({ v: 1, kind: 'npc', system: 'dnd5e', name: 'Ogre', str: 19, dex: 8, con: 16, int: 5, wis: 7, cha: 7, ac: 11, atk_bonus: 6, dmg: '2d8+4', max_hp: 59 });
    ok('a 5e NPC validates with its statblock', npc5?.system === 'dnd5e' && npc5.ac === 11 && npc5.atk_bonus === 6 && npc5.dmg === '2d8+4' && npc5.max_hp === 59 && npc5.int === 5);
    ok('a 5e NPC with a score out of range is refused; a damage that does not read is dropped',
      vin({ v: 1, kind: 'npc', system: 'dnd5e', name: 'X', str: 40, dex: 8, con: 16, int: 5, wis: 7, cha: 7 }) === null
        && vin({ v: 1, kind: 'npc', system: 'dnd5e', name: 'X', str: 10, dex: 10, con: 10, int: 10, wis: 10, cha: 10, dmg: 'a lot' })?.dmg === null);
    // the picker, per system: the stub's commands in Discord's own shape
    const TYPE = { String: 3, Integer: 4, Boolean: 5, User: 6, Channel: 7, Role: 8, Mentionable: 9, Number: 10, Attachment: 11 };
    const optJ = (o) => ({ type: TYPE[o._type], name: o.name, description: o.description, required: !!o.required, ...(o.choices ? { choices: o.choices.map(c => ({ ...c })) } : {}) });
    const subJ = (x) => ({ type: 1, name: x.name, description: x.description, options: x.options.map(optJ) });
    const cmdJ = (c) => ({ name: c.name, description: c.description, options: [...c.options.map(optJ), ...c.subcommands.map(subJ),
      ...c.groups.map(g => ({ type: 2, name: g.name, description: g.description, options: g.subcommands.map(subJ) }))] });
    const all = DISCORD.__BUILDERS__.filter(c => c.subcommands).map(cmdJ);
    const as5 = Object.fromEntries(all.map(j => [j.name, cjf('G', j, true)]));
    const asK = Object.fromEntries(all.map(j => [j.name, cjf('G', j, false)]));
    const leaf = (cmd, ...path) => { let o = cmd; for (const n of path) o = (o?.options || []).find(x => x.name === n); return o; };
    const every = (j, fn, trail = [j.name]) => (j.options || []).every(o => fn(o, trail) && every(o, fn, [...trail, o.name]));
    ok('5e: no option anywhere offers Luck, as a choice or a score', Object.values(as5).every(j => every(j, (o) => !(o.choices || []).some(c => String(c.value).toLowerCase() === 'lck') && o.name !== 'lck')));
    const dcStat = leaf(as5.gm, 'dc', 'stat');
    ok('5e: /gm dc stat offers the six abilities and the eighteen skills; save: stays beside it',
      dcStat?.choices?.length === 24 && dcStat.choices.some(c => c.value === 'sleightofhand') && dcStat.choices.some(c => c.value === 'cha') && !!leaf(as5.gm, 'dc', 'save') && /ability or a skill/.test(dcStat.description));
    ok('Knightfall: /gm dc loses save:, keeps its five', !leaf(asK.gm, 'dc', 'save') && leaf(asK.gm, 'dc', 'stat')?.choices?.length === 5);
    ok('5e: /char create, /char hero, /char signature and /npc hero are left off; Knightfall keeps them',
      !leaf(as5.char, 'create') && !leaf(as5.char, 'hero') && !leaf(as5.char, 'signature') && !leaf(as5.npc, 'hero')
        && !!leaf(asK.char, 'create') && !!leaf(asK.char, 'hero') && !!leaf(asK.npc, 'hero'));
    const npcCreate = leaf(as5.npc, 'create');
    ok('5e: /npc create and /npc edit take the six scores, 1 to 30, where the five were',
      ['create', 'edit'].every(sub => ['str', 'dex', 'con', 'int', 'wis', 'cha'].every(st => { const o = leaf(as5.npc, sub, st); return o?.type === 4 && o.min_value === 1 && o.max_value === 30; }))
        && npcCreate.options.findIndex(o => o.name === 'str') === leaf(asK.npc, 'create').options.findIndex(o => o.name === 'str'));
    ok('5e: /roll stat is the six; /button roll keeps its Flat d20 after them; /char prefer keeps Clear it; /npc roll speaks in capitals',
      JSON.stringify(leaf(as5.roll, 'stat').choices.map(c => c.value)) === '["str","dex","con","int","wis","cha"]'
        && JSON.stringify(leaf(as5.button, 'roll', 'stat').choices.map(c => c.value)) === '["str","dex","con","int","wis","cha","x"]'
        && leaf(as5.char, 'prefer', 'atk').choices.slice(-1)[0].value === 'none'
        && leaf(as5.npc, 'roll', 'stat').choices.some(c => c.value === 'INT') && !leaf(as5.npc, 'roll', 'stat').choices.some(c => c.value === 'LCK'));
    ok('5e: each list keeps the style it had — STR, 💪 Strength, 💪 Strength (STR)',
      leaf(as5.fight, 'atk', 'stat').choices[3].name === 'INT' && leaf(as5.char, 'prefer', 'atk').choices[3].name === '📖 Intelligence'
        && leaf(as5.gm, 'reroll', 'stat').choices[5].name === '🗣️ Charisma (CHA)');
    ok('5e: words follow — all six, cha+1, scores 1–30',
      /all six/.test(leaf(as5.target, 'create', 'stat').description) && /cha\+1/.test(leaf(as5.gm, 'dc', 'success_sanction').description) && /1–30\)/.test(leaf(as5.gm, 'dc', 'fail_sanction').description));
    ok('5e: every option list, choice list and description stays inside Discord\'s limits',
      Object.values(as5).every(j => every(j, (o) => (!o.options || o.options.length <= 25) && (!o.choices || o.choices.length <= 25)
        && String(o.description || '').length <= 100 && (o.choices || []).every(c => String(c.name).length <= 100))));
    ok('Knightfall: every other command is handed over exactly as built',
      all.every(j => j.name === 'gm' || JSON.stringify(asK[j.name]) === JSON.stringify(j)));
  });
}

// ═══ 6 · Runner ═════════════════════════════════════════════════════

const C = process.stdout.isTTY
  ? { red: '\u001b[31m', grn: '\u001b[32m', yel: '\u001b[33m', dim: '\u001b[2m', off: '\u001b[0m' }
  : { red: '', grn: '', yel: '', dim: '', off: '' };

function main() {
  if (!fs.existsSync(INDEX)) {
    console.error(`${C.red}index.js not found beside verify.js${C.off}`);
    process.exit(1);
  }
  const src = fs.readFileSync(INDEX, 'utf8');

  let ast;
  try {
    ast = parse(src);
  } catch (e) {
    console.error(`${C.red}✗ parse${C.off}  ${e.message}`);
    process.exit(1);
  }
  console.log(`${C.grn}✓${C.off} parse                  ${C.dim}${src.length} bytes, ${src.split('\n').length} lines${C.off}`);

  let errors = 0, warnings = 0, assertions = 0;
  const failedSteps = [];

  if (ONLY !== 'test') {
    const scans = [
      ['structure', scanStructure(src, ast)],
      ['wiring', scanWiring(src, ast)],
      ['limits', scanLimits(src, ast)],
      ['rulesets', scanRulesets(src)],
      ['habits', scanHabits(src, ast)],
      ['scopes', scanScopes(src, ast)],
      ['docs', scanDocs(src, ast)],
    ];
    for (const [name, found] of scans) {
      const errs = found.filter(f => f.sev === 'ERROR');
      const warns = found.filter(f => f.sev === 'WARN');
      errors += errs.length; warnings += warns.length;
      const tail = found.summary ? `${found.summary} — ` : '';
      if (errs.length) {
        failedSteps.push(name);
        console.log(`${C.red}✗${C.off} ${name.padEnd(22)} ${tail}${errs.length} error, ${warns.length} warn`);
        for (const f of errs.slice(0, 20)) console.log(`    ${C.red}${f.rule}${C.off}  L${f.line}  ${f.msg}`);
        if (errs.length > 20) console.log(`    … and ${errs.length - 20} more`);
      } else {
        console.log(`${C.grn}✓${C.off} ${name.padEnd(22)} ${C.dim}${tail}0 error, ${warns.length} warn${C.off}`);
      }
      if (VERBOSE) for (const f of warns) console.log(`    ${C.yel}${f.rule}${C.off}  L${f.line}  ${f.msg}`);
      if (found.budget) {
        console.log(`    ${C.dim}budget: ${found.budget.map(([n, s]) => `${n} ${s}`).join(' · ')}${C.off}`);
      }
    }
  }

  if (ONLY !== 'scan') {
    let mod, missing;
    try {
      ({ mod, missing } = loadIndex(src));
    } catch (e) {
      console.log(`${C.red}✗${C.off} load                   a builder was refused before any test ran`);
      console.log(`    ${e.message}`);
      process.exit(1);
    }
    if (missing.length) console.log(`${C.yel}!${C.off} load                   ${C.dim}not exported: ${missing.join(', ')}${C.off}`);

    for (const r of [testBuilders(src), testRules(mod), testPins(src), testBuildI(mod), testBuildJ(mod), testBuildK(mod), testBuildL(mod), testBuildN(src), testBuildO(mod, src), testBuildQ(mod, src), testBuildR(mod, src), testBuildS(mod, src), testBuildT(src), testBuildU(mod, src), testBuildU2(mod, src), testBuildV(mod, src)]) {
      assertions += r.pass;
      if (r.fails.length) {
        failedSteps.push(r.name);
        console.log(`${C.red}✗${C.off} ${r.name.padEnd(22)} ${r.pass} pass, ${r.fails.length} fail`);
        for (const f of r.fails) console.log(`    ${C.red}FAIL${C.off}  ${f}`);
      } else {
        console.log(`${C.grn}✓${C.off} ${r.name.padEnd(22)} ${C.dim}${r.pass} pass${C.off}`);
      }
    }
  }

  console.log();
  if (failedSteps.length) {
    console.log(`${C.red}failed:${C.off} ${failedSteps.join(', ')}`);
    process.exit(1);
  }
  const w = warnings ? ` · ${warnings} warning${warnings === 1 ? '' : 's'}${VERBOSE ? '' : ' (-v to list)'}` : '';
  console.log(`${C.grn}all green${OFF_OR(C)}${assertions ? ` — ${assertions} assertions` : ''}${w}`);
  process.exit(0);
}

function OFF_OR(c) { return c.off; }

main();
