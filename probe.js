#!/usr/bin/env node
// probe.js — what verify.js cannot see.
//
//   node --experimental-sqlite probe.js          run every probe
//   node --experimental-sqlite probe.js -v       show each probe as it runs
//
// verify.js reads the source as text. This runs it: index.js is loaded
// against a fake discord.js and a real in-memory SQLite, its interaction
// handlers are driven with synthetic presses and commands, and invariants
// are checked after every action. The bugs this class of tool catches are
// exactly the ones that reached T's server this month — a migration that
// completes without doing anything, a forum built but never filled, a
// handler filed in the wrong lane.
//
// It is deliberately shallow about Discord and deep about state: the fake
// records what would have been sent, and the assertions are all about the
// database and the routing.

const fs = require('fs');
const path = require('path');
const Module = require('module');
const { DatabaseSync } = require('node:sqlite');

const VERBOSE = process.argv.includes('-v');
let lastDb = null;
const C = process.stdout.isTTY
  ? { grn: '\x1b[32m', red: '\x1b[31m', yel: '\x1b[33m', dim: '\x1b[2m', off: '\x1b[0m' }
  : { grn: '', red: '', yel: '', dim: '', off: '' };

let pass = 0; const failures = [];
function ok(label, cond, detail) {
  if (cond) { pass++; if (VERBOSE) console.log(`  ${C.grn}·${C.off} ${label}`); }
  else { failures.push({ label, detail }); console.log(`  ${C.red}FAIL${C.off}  ${label}${detail ? `\n        ${detail}` : ''}`); }
}

// ── the fakes ───────────────────────────────────────────────────────────
// Enough discord.js to let index.js load and register everything, and to
// capture what it would have done. Builders record their own shape so the
// probes can read the command tree back.

const sent = [];          // every message the bot tried to send
// No interval ever really ticks in the probe: each is captured here and run
// once, by hand, in the tick walk — including the ones a boot starts only once.
const ticks = [];
globalThis.setInterval = (fn, ms) => { ticks.push({ fn, ms }); return 0; };
const listeners = {};     // event name -> [fn]

function recorder(kind) {
  return class Rec {
    constructor() { this._kind = kind; this._d = { options: [], subcommands: [], groups: [], components: [] }; }
    setName(v) { this._d.name = v; return this; }
    setDescription(v) { this._d.description = v; return this; }
    setRequired(v) { this._d.required = v; return this; }
    setMinValue(v) { this._d.min = v; return this; }
    setMaxValue(v) { this._d.max = v; return this; }
    setMaxLength(v) { this._d.maxLength = v; return this; }
    setPlaceholder(v) { this._d.placeholder = v; return this; }
    setStyle(v) { this._d.style = v; return this; }
    setLabel(v) { this._d.label = v; return this; }
    setCustomId(v) { this._d.customId = v; return this; }
    setTitle(v) { this._d.title = v; return this; }
    setAutocomplete(v) { this._d.autocomplete = v; return this; }
    setDisabled(v) { this._d.disabled = v; return this; }
    setDefaultMemberPermissions() { return this; }
    setDMPermission() { return this; }
    addChoices(...c) { (this._d.choices ??= []).push(...c.flat()); return this; }
    addOptions(...c) { (this._d.options ??= []).push(...c.flat()); return this; }
    setValue(v) { this._d.value = v; return this; }
    setMinLength(v) { this._d.minLength = v; return this; }
    setMinValues(v) { this._d.min = v; return this; }
    setMaxValues(v) { this._d.max = v; return this; }
    setChannelTypes(...t) { this._d.channelTypes = t.flat(); return this; }
    addComponents(...c) { this._d.components.push(...c.flat()); return this; }
    // The label style (discord.js 14.27): a label wraps one component; the
    // modal lists labels. Flattened into components so idsOf and the modal
    // field reader see the same shape as an action row's.
    addLabelComponents(...c) { for (const l of c.flat()) this._d.components.push({ _kind: 'label', _d: { label: l._d?.label, components: l._d?.components || [] } }); return this; }
    setTextInputComponent(c) { this._d.components = [c]; return this; }
    // A sent row read back as discord.js hands a fetched message's rows
    // over: each component with its customId, label, style and disabled
    // (2026-11-06 \u2014 /edit and the called-check scan read them so).
    get components() { return kind === 'row' ? this._d.components.map(c => { const d = c?._d || c || {}; return { customId: d.customId, label: d.label, style: d.style, disabled: !!d.disabled }; }) : undefined; }
    setUserSelectMenuComponent(c) { this._d.components = [c]; this._d.userSelect = true; return this; }
    setStringSelectMenuComponent(c) { this._d.components = [c]; return this; }
    addSubcommand(fn) { this._d.subcommands.push(fn(new (recorder('sub'))())._d ?? fn); return this; }
    addSubcommandGroup(fn) { const g = fn(new (recorder('group'))()); this._d.groups.push(g._d ?? g); return this; }
    addStringOption(fn) { this._d.options.push({ type: 'string', ...fn(new (recorder('opt'))())._d }); return this; }
    addIntegerOption(fn) { this._d.options.push({ type: 'int', ...fn(new (recorder('opt'))())._d }); return this; }
    addBooleanOption(fn) { this._d.options.push({ type: 'bool', ...fn(new (recorder('opt'))())._d }); return this; }
    addUserOption(fn) { this._d.options.push({ type: 'user', ...fn(new (recorder('opt'))())._d }); return this; }
    addChannelOption(fn) { this._d.options.push({ type: 'channel', ...fn(new (recorder('opt'))())._d }); return this; }
    addAttachmentOption(fn) { this._d.options.push({ type: 'file', ...fn(new (recorder('opt'))())._d }); return this; }
    addRoleOption(fn) { this._d.options.push({ type: 'role', ...fn(new (recorder('opt'))())._d }); return this; }
    addNumberOption(fn) { this._d.options.push({ type: 'num', ...fn(new (recorder('opt'))())._d }); return this; }
    addChannelTypes() { return this; }
    toJSON() { return this._d; }
  };
}

// discord.js hands back Collections, which are Maps with find/filter/some.
class FakeCollection extends Map {
  find(fn) { for (const v of this.values()) if (fn(v)) return v; return undefined; }
  filter(fn) { const c = new FakeCollection(); for (const [k, v] of this) if (fn(v)) c.set(k, v); return c; }
  some(fn) { for (const v of this.values()) if (fn(v)) return true; return false; }
  map(fn) { return [...this.values()].map(fn); }
  first() { return this.values().next().value; }
  last() { let v; for (v of this.values()); return v; }
}
class FakeChannel {
  constructor(id, type = 0, name = 'chan', guild = null) {
    this.id = id; this.type = type; this.name = name; this.guild = guild;
    this.members = { add: async () => {}, remove: async () => {}, cache: new FakeCollection() };
    this.messages = {
      // By id, as before; with a { limit, before } query, the channel's own
      // history newest first, as discord.js returns it — the update sweep
      // reads back through gm-quest-log this way.
      fetch: async (arg) => {
        if (typeof arg === 'string') return sentById.get(arg) || null;
        const mine = sent.filter(x => x.channel === this.id && !deleted.includes(x.msg.id)).map(x => x.msg).reverse();
        const from = arg?.before ? mine.findIndex(m => m.id === arg.before) + 1 : 0;
        const page = mine.slice(from, from + (arg?.limit || 50));
        const col = new FakeCollection(page.map(m => [m.id, m]));
        return col;
      },
      cache: new Map(),
    };
    this.threads = {
      create: async ({ name, message, appliedTags }) => {
        const t = new FakeChannel(nextId(), 11, name, guild);
        t.parentId = this.id; t._isThread = true; t.ownerId = 'BOT'; t.appliedTags = appliedTags || [];
        threads.push(t);
        channelsById.set(t.id, t);   // fetchable by id, as a real thread is
        // A forum post's first message is its starter, as Discord keeps it.
        if (message) t._starter = await t.send(message);
        t.fetchStarterMessage = async () => t._starter || null;
        return t;
      },
      // The forum's live threads, as discord.js hands them back.
      fetchActive: async () => ({ threads: new FakeCollection(threads.filter(t => t.parentId === this.id && !deleted.includes(t.id) && !t.archived).map(t => [t.id, t])), hasMore: false }),
      fetchArchived: async () => ({ threads: new FakeCollection(threads.filter(t => t.parentId === this.id && !deleted.includes(t.id) && t.archived).map(t => [t.id, t])), hasMore: false }),
      cache: new Map(),
    };
    this.permissionOverwrites = { edit: async () => {} };
    this.availableTags = [];
    // The channel's webhooks, as Discord hands them back: the bot's own carry a token.
    this._hooks = [];
    this.fetchWebhooks = async () => new FakeCollection(this._hooks.map(h => [h.id, h]));
    this.createWebhook = async ({ name } = {}) => { const h = { id: nextId(), token: 'tok', owner: { id: 'BOT' }, name: name || 'DDice', delete: async () => {} }; this._hooks.push(h); hookHosts.set(h.id, this); return h; };
  }
  isThread() { return !!this._isThread; }
  isTextBased() { return true; }
  permissionsFor() { return { has: () => true }; }
  async setName(n) { this.name = n; }
  // A forum renamed in place, its about line rewritten (build R).
  async edit(o = {}) { if (o.name) this.name = o.name; if ('topic' in o) this.topic = o.topic; return this; }
  async setArchived(v = true) { this.archived = !!v; return this; }
  async setAppliedTags(t) { this.appliedTags = t; }
  // Discord gives every tag an id; a tag sent without one is new and gets one here.
  async setAvailableTags(t) { this.availableTags = t.map(x => ({ ...x, id: x.id || nextId() })); }
  async fetch() { return this; }
  async send(payload) {
    const content = typeof payload === 'string' ? payload : (payload?.content ?? '');
    // Discord refuses a message over 2,000; the bot's net must have split it first (build Q).
    if (content.length > 2000) throw new Error(`Invalid Form Body: content: Must be 2000 or fewer in length (${content.length}).`);
    const msg = {
      id: nextId(), content, channelId: this.id,
      components: (typeof payload === 'object' && payload?.components) || [],
      files: (typeof payload === 'object' && payload?.files) || [],
      replyTo: (typeof payload === 'object' && payload?.reply?.messageReference) || null,
      allowedMentions: (typeof payload === 'object' && payload?.allowedMentions) || null,
      author: { id: 'BOT' }, editable: true,
      edit: async (p) => { msg.content = typeof p === 'string' ? p : (p?.content ?? msg.content); if (typeof p === 'object' && 'components' in p) msg.components = p.components; return msg; },
      delete: async () => { deleted.push(msg.id); },
      pin: async () => { msg.pinned = true; pinned.push(msg.id); },
    };
    sent.push({ channel: this.id, content, msg });
    sentById.set(msg.id, msg);
    return msg;
  }
  async delete() { deleted.push(this.id); }
}

let idSeq = 1000n;
const nextId = () => String(idSeq++);
const sentById = new Map();
const threads = [];
const deleted = [];
const pinned = [];

let lastClient = null;      // the instance index.js made — the one the ready handler walks
class FakeClient {
  constructor() {
    this.user = { id: 'BOT', tag: 'DDice#0000' };
    this.guilds = { cache: new Map() };
    if (!lastClient) lastClient = this;   // index.js's own instance comes first; the probe's own, below, is a second
    this.channels = { fetch: async (id) => channelsById.get(id) || null, cache: new Map() };
    this.users = { fetch: async (id) => ({ id, username: `user${id}`, send: async () => ({ id: nextId() }) }) };
    this.ws = { ping: 1 };
  }
  on(evt, fn) { (listeners[evt] ??= []).push(fn); return this; }
  once(evt, fn) { (listeners[evt] ??= []).push(fn); return this; }
  async login() { return 'ok'; }
  destroy() {}
}

const channelsById = new Map();
const hookHosts = new Map();   // webhook id -> the channel that owns it (a fake send lands there)
const registered = [];      // every command set handed to REST.put — the picker as Discord would see it

const fakeDiscord = {
  Client: FakeClient,
  GatewayIntentBits: new Proxy({}, { get: () => 1 }),
  PermissionFlagsBits: new Proxy({}, { get: () => 1n }),
  MessageFlags: new Proxy({}, { get: () => 64 }),
  ChannelType: { GuildText: 0, GuildCategory: 4, GuildForum: 15, PublicThread: 11 },
  ButtonStyle: { Primary: 1, Secondary: 2, Success: 3, Danger: 4, Link: 5 },
  TextInputStyle: { Short: 1, Paragraph: 2 },
  SlashCommandBuilder: recorder('cmd'),
  ContextMenuCommandBuilder: class { setName(n) { this._d = { name: n, contextMenu: true }; return this; } setType(t) { this._d.type = t; return this; } toJSON() { return this._d; } },
  ApplicationCommandType: { ChatInput: 1, User: 2, Message: 3 },
  ActionRowBuilder: recorder('row'),
  ButtonBuilder: recorder('button'),
  ModalBuilder: recorder('modal'),
  TextInputBuilder: recorder('input'),
  LabelBuilder: recorder('label'),
  UserSelectMenuBuilder: recorder('uselect'),
  StringSelectMenuBuilder: recorder('select'),
  ChannelSelectMenuBuilder: recorder('cselect'),
  AttachmentBuilder: class { constructor(a, b) { this.a = a; this.b = b; } },
  WebhookClient: class { constructor(o) { this.id = o?.id; }
    // A webhook send lands in the channel like any other message (the thread id picks the room), so /rp lines can be read back and edited.
    async send(p) { const ch = channelsById.get(p?.threadId) || hookHosts.get(this.id); const m = ch ? await ch.send({ content: typeof p === 'string' ? p : (p?.content ?? ''), components: p?.components || [] }) : { id: nextId() }; m.webhookId = this.id; m.author = { id: this.id, username: p?.username || 'hook' }; m.allowedMentions = p?.allowedMentions; return m; }
    async edit() {} async editMessage(id, p) { const m = sentById.get(id); if (m) m.content = p?.content ?? m.content; return m; }
    async deleteMessage(id) { if (sentById.has(id)) deleted.push(id); return true; } },
  REST: class { setToken() { return this; } async put(route, opts) { if (opts?.body) registered.push(opts.body); return []; } async get() { return []; } },
  Routes: new Proxy({}, { get: () => () => 'route' }),
  EmbedBuilder: recorder('embed'),
  Collection: FakeCollection,
  // A channel class for the 2,000 net to wrap, as it wraps discord.js's own (build Q).
  TextChannel: FakeChannel,
};

// A better-sqlite3 shape over node:sqlite, so index.js's data layer runs
// against real SQLite rather than a mock that would agree with anything.
function makeSqliteShim() {
  return class Database {
    constructor() { this._db = new DatabaseSync(':memory:'); lastDb = this; }
    prepare(sql) {
      const db = this._db;
      let st = null;
      const get = () => (st ??= db.prepare(sql));
      const fix = (a) => a.map(v => (v === undefined ? null : (typeof v === 'boolean' ? (v ? 1 : 0) : v)));
      return {
        run: (...a) => get().run(...fix(a)),
        get: (...a) => get().get(...fix(a)),
        all: (...a) => get().all(...fix(a)),
        iterate: function* (...a) { yield* get().all(...fix(a)); },
        pluck() { return this; },
      };
    }
    exec(sql) { return this._db.exec(sql); }
    pragma(p) { try { return this._db.exec(`PRAGMA ${p}`); } catch { return null; } }
    transaction(fn) { return (...a) => fn(...a); }
    close() { this._db.close(); }
    backup() { return Promise.resolve(); }
  };
}

// ── load index.js under the fakes ───────────────────────────────────────
// A paper-thin canvas (2026-10-14): enough for the parchment paths to run
// end to end — text measures by length, every drawing call is a no-op, a
// buffer comes back — so the run's story scroll can be probed on the
// completion card. (verify.js keeps the canvas absent on purpose; that is
// the Railway-without-the-module path, and this is the other one.)
// Every face a page is set in is noted, so a probe can say which (build Q).
const canvasFonts = [];
const fakeCanvas = (() => {
  const ctxOf = () => new Proxy({ measureText: (t) => ({ width: String(t).length * 20 }) }, {
    get: (o, k) => (k in o ? o[k] : (typeof k === 'string' && /^(create|get)/.test(k)) ? () => ({ addColorStop() {} }) : () => {}),
    set: (o, k, v) => { if (k === 'font') canvasFonts.push(String(v)); return true; },
  });
  return {
    createCanvas: (w, h) => ({ width: w, height: h, getContext: () => ctxOf(), toBuffer: () => Buffer.from(`fake-image-${w}x${h}`) }),
    GlobalFonts: { registerFromPath: () => true, has: () => true },
  };
})();
const realLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'discord.js') return fakeDiscord;
  if (request === '@napi-rs/canvas') return fakeCanvas;
  if (request === 'better-sqlite3') return makeSqliteShim();
  if (request === 'dotenv') return { config: () => ({}) };
  if (request === 'node-fetch') return async () => ({ ok: true, json: async () => ({}) });
  return realLoad.call(this, request, parent, isMain);
};

// index.js writes to a fixed path; give it somewhere it may write.
try { fs.mkdirSync('/app/data', { recursive: true }); } catch {}

process.env.DISCORD_TOKEN = 'probe';
// The GM run archive's backfill paces itself for Discord; here it need not.
process.env.DDICE_ARCHIVE_PACE_MS = '0';
// The per-second timers (the turn clock, /timer) are walked by hand here, never by setTimeout (build Q).
process.env.DDICE_PRECISE_TIMERS = '0';
process.env.CLIENT_ID = 'probe';

let loadError = null;
const startedAt = Date.now();
try {
  require(path.join(process.cwd(), 'index.js'));
} catch (e) {
  loadError = e;
}

console.log(`\n${C.dim}probe · ${new Date().toISOString().slice(0, 19).replace('T', ' ')}${C.off}\n`);

ok('index.js loads under a fake gateway', !loadError, loadError && (loadError.stack || '').split('\n').slice(0, 3).join('\n        '));
if (loadError) { report(); process.exit(1); }

ok('it registers an interaction handler', (listeners.interactionCreate || []).length > 0);
ok('it registers a message handler', (listeners.messageCreate || []).length > 0);
ok('it registers a ready handler',
  (listeners.clientReady || listeners.ready || []).length > 0);
ok('it registers a channelCreate handler', (listeners.channelCreate || []).length > 0);

// ── a guild to play in ──────────────────────────────────────────────────
const GID = 'G1';
const guild = {
  id: GID, name: 'Probe Hall',
  members: {
    me: { id: 'BOT', permissions: { has: () => true } },
    // Every fake member is an admin, so GM-gated paths can be walked.
    fetch: async (uid) => ({ id: uid, nickname: null, user: { id: uid, username: `user${uid}`, tag: `user${uid}#1` }, roles: { cache: new Map() }, permissions: { has: () => true } }),
    cache: new Map(),
  },
  roles: { everyone: { id: 'EVERYONE' }, cache: new Map() },
  channels: {
    create: async ({ name, type }) => { const c = new FakeChannel(nextId(), type ?? 0, name, guild); channelsById.set(c.id, c); return c; },
    fetch: async () => new FakeCollection(channelsById),
    cache: new FakeCollection(),
  },
};
guild.members.me.permissions.has = () => true;
// The bot's own client sees the probe guild, so the ready path registers
// its commands (what the leaf walk reads back) and mends it like a real one.
if (lastClient) { lastClient.guilds.cache.set(GID, guild); guild.client = lastClient; }

const chan = new FakeChannel('C1', 0, 'testing', guild);
channelsById.set(chan.id, chan);

// ── synthetic interactions ──────────────────────────────────────────────
const replies = [];
// A second acknowledgement throws, as discord.js's does: InteractionAlreadyReplied
// was the grapple picker's death in September. Every one is recorded.
const doubleAcks = [];
const already = (over, what) => { doubleAcks.push(`${over.commandName || over.customId}: ${what}`); return new Error('InteractionAlreadyReplied'); };
function makeInteraction(over = {}) {
  const opts = over.options || {};
  const i = {
    id: over.id || nextId(),   // a real interaction has one; the DC form keys its draft by it
    guild: over.guild || guild, guildId: (over.guild || guild).id, channel: over.channel || chan, channelId: (over.channel || chan).id,
    user: { id: over.userId || 'U1', tag: 'u1#1', username: 'u1' },
    member: over.member || { id: over.userId || 'U1', roles: { cache: new Map() }, permissions: { has: () => true } },
    client, appPermissions: { has: () => true },
    commandName: over.commandName,
    customId: over.customId,
    values: over.values,
    message: over.message,
    deferred: false, replied: false,
    isButton: () => !!over.isButton,
    isStringSelectMenu: () => !!over.isSelect,
    isModalSubmit: () => !!over.isModal,
    isChatInputCommand: () => !!over.commandName,
    isAutocomplete: () => !!over.isAutocomplete,
    isMessageContextMenuCommand: () => !!over.isContextMenu,
    targetMessage: over.targetMessage,
    isFromMessage: () => !!over.fromMessage,
    isCommand: () => !!over.commandName,
    options: {
      getSubcommand: (req) => opts._sub ?? (req === false ? null : null),
      getSubcommandGroup: () => opts._group ?? null,
      getString: (n) => opts[n] ?? null,
      getInteger: (n) => (typeof opts[n] === 'number' ? opts[n] : null),
      getBoolean: (n) => (typeof opts[n] === 'boolean' ? opts[n] : null),
      getUser: (n) => (opts[n] ? { id: opts[n], tag: 'x#1', username: 'x' } : null),
      getChannel: (n) => opts[n] || null,
      getAttachment: () => null,
      getFocused: () => ({ name: opts._focused || 'name', value: opts._focusedValue || '' }),
      data: probeOptionData(opts),
    },
    fields: { getTextInputValue: (n) => (over.fields || {})[n] ?? '',
      // discord.js 14.27: a modal's user picker, read back as a Collection of users; a string select as its values
      getSelectedUsers: (n) => new FakeCollection(((over.users || {})[n] || []).map(id => [id, { id, username: `user${id}` }])),
      getStringSelectValues: (n) => (over.selects && n in over.selects) ? over.selects[n] : [] },
    reply: async (p) => { if (i.replied || i.deferred) throw already(over, `reply after ${i.deferred ? 'defer' : 'reply'}`); tooLong(p); i.replied = true; replies.push(norm(p)); return { id: nextId() }; },
    fetchReply: async () => ({ id: nextId(), channelId: (over.channel || chan).id, edit: async () => {} }),
    editReply: async (p) => { tooLong(p); replies.push(norm(p)); return { id: nextId() }; },
    followUp: async (p) => { tooLong(p); replies.push(norm(p)); return { id: nextId() }; },
    deferReply: async () => { if (i.replied || i.deferred) throw already(over, 'defer after ack'); i.deferred = true; },
    deferUpdate: async () => { if (i.replied || i.deferred) throw already(over, 'deferUpdate after ack'); i.deferred = true; },
    update: async (p) => { if (i.replied) throw already(over, 'update after reply'); tooLong(p); i.replied = true; replies.push(norm(p)); },
    showModal: async (m) => { if (i.replied || i.deferred) throw already(over, 'showModal after ack'); i.replied = true;
      const modalFields = {}; for (const row of m?._d?.components || []) for (const c of (row._d || row).components || []) { const d = c._d || c; if (d.customId) modalFields[d.customId] = d.value; }
      replies.push({ modal: m?._d?.customId ?? 'modal', modalFields }); },
    respond: async (c) => { replies.push({ autocomplete: c }); },
  };
  return i;
}
const norm = (p) => (typeof p === 'string' ? { content: p } : (p || {}));
// discord.js keeps what was typed as data: the group, the leaf, its options
// (build U: the off-the-record replay reads it back).
function probeOptionData(opts) {
  const leaves = Object.entries(opts).filter(([k]) => !k.startsWith('_'))
    .map(([name, value]) => ({ name, value, type: typeof value === 'boolean' ? 5 : typeof value === 'number' ? 4 : 3 }));
  if (opts._sub && opts._group) return [{ type: 2, name: opts._group, options: [{ type: 1, name: opts._sub, options: leaves }] }];
  if (opts._sub) return [{ type: 1, name: opts._sub, options: leaves }];
  return leaves;
}
// Discord's 2,000 on an interaction's answers too (build Q).
const tooLong = (p) => { const c = norm(p).content; if (typeof c === 'string' && c.length > 2000) throw new Error(`Invalid Form Body: content: Must be 2000 or fewer in length (${c.length}).`); };
const client = new FakeClient();
guild.client = client;   // a real guild knows its client; the hold card is stripped through it (build Q)

async function fire(over) {
  replies.length = 0;
  const i = makeInteraction(over);
  for (const fn of listeners.interactionCreate || []) await fn(i);
  return { i, replies: [...replies] };
}
// The bot's own database handle, once the walks have it (a walk on the way
// re-opens the shim's, so findDb() may be a closed one by then).
let walkDb = null;
// Every custom id on an answer's buttons and menus.
const idsInR = (r) => (r?.replies || []).flatMap(x => (x.components || []).flatMap(row => ((row._d || row).components || []).map(c => (c._d || c).customId || '')));
const saidInR = (r) => (r?.replies || []).map(x => x.content || '').join('\n');
// /instance, step by step (build V): the kind; standalone, or a campaign by
// name and then a chapter ('new' or a part); an older quest's form; then
// the roster. Returns every answer and the roster's first menu id. The
// caller ticks and presses Open.
async function walkInstance(o) {
  const at = { channel: o.channel || chan, userId: o.userId || 'U1', ...(o.member ? { member: o.member } : {}) };
  const msg = () => ({ id: nextId(), content: 'x', components: [] });
  const steps = [];
  const r0 = await fire({ ...at, commandName: 'instance', options: { ...(o.options || {}) } });
  steps.push(r0);
  const kindId = idsInR(r0).find(id => id.endsWith(`:kind:${o.kind || 'encounter'}`));
  if (!kindId) return { r0, steps, key: null, last: r0, sel: '' };
  const key = kindId.split(':')[1];
  let last = await fire({ ...at, isButton: true, customId: kindId, message: msg() }); steps.push(last);
  if (o.campaign) {
    last = await fire({ ...at, isButton: true, customId: `ins:${key}:camp`, message: msg() }); steps.push(last);
    const camp = (walkDb || findDb())?.prepare("SELECT id FROM campaigns WHERE guild_id='G1' AND name=?").get(o.campaign);
    last = await fire({ ...at, isSelect: true, customId: `ins:${key}:cpick`, values: [String(camp?.id ?? 0)], message: msg() }); steps.push(last);
    if (idsInR(last).includes(`ins:${key}:ppick`)) { last = await fire({ ...at, isSelect: true, customId: `ins:${key}:ppick`, values: [String(o.part ?? 'new')], message: msg() }); steps.push(last); }
  } else {
    last = await fire({ ...at, isButton: true, customId: `ins:${key}:alone`, message: msg() }); steps.push(last);
  }
  if ((o.kind || 'encounter') === 'legacy') {
    if (o.since != null || o.played != null) {
      steps.push(await fire({ ...at, isButton: true, customId: `ins:${key}:form`, message: msg() }));
      last = await fire({ ...at, isModal: true, fromMessage: true, customId: `insf:${key}`, fields: { since: o.since || '', played: o.played || '' }, message: msg() }); steps.push(last);
    } else { last = await fire({ ...at, isButton: true, customId: `ins:${key}:skip`, message: msg() }); steps.push(last); }
  }
  return { r0, steps, key, last, sel: idsInR(last).find(id => id.startsWith('encpick:')) || '' };
}
// The typed options /instance had before build V, as its steps take them.
function instanceWalkArgs(options = {}) {
  const { as, campaign, part, started, played, _sub, ...typed } = options;
  return { options: typed, kind: as === 'legacy' ? 'legacy' : 'encounter', campaign: campaign || null, part: part ?? 'new', since: started ?? null, played: played ?? null };
}
// /run time end through its end card (build V): the card; the summary form
// when one is given; then Confirm. `over` is the /run time end fire.
async function endViaCard(over, { summary } = {}) {
  const at = { channel: over.channel || chan, userId: over.userId || 'U1' };
  const msg = () => ({ id: nextId(), content: 'x', components: [] });
  const card = await fire(over);
  const okId = idsInR(card).find(id => /^rend:ok:/.test(id));
  const all = [card];
  if (!okId) return { card, done: card, all, said: saidInR(card) };
  const [, , n, m] = okId.split(':');
  if (summary !== undefined) {
    all.push(await fire({ ...at, isButton: true, customId: `rend:sum:${n}:${m}`, message: msg() }));
    all.push(await fire({ ...at, isModal: true, fromMessage: true, customId: `rendf:sum:${n}:${m}`, fields: { summary }, message: msg() }));
  }
  const done = await fire({ ...at, isButton: true, customId: okId, message: msg() });
  all.push(done);
  return { card, done, all, said: all.map(saidInR).join('\n') };
}

// ── the probes ──────────────────────────────────────────────────────────
(async () => {
  // Schema: every table the code declares actually exists after load.
  const src = fs.readFileSync('index.js', 'utf8');
  const declared = [...src.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map(m => m[1]);
  const dbHandle = findDb();
  walkDb = dbHandle;
  ok('the database exists after load', !!dbHandle);
  if (dbHandle) {
    const live = new Set(dbHandle.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
    const missing = declared.filter(t => !live.has(t));
    ok(`every declared table is created (${declared.length})`, missing.length === 0, missing.join(', '));

    // Every column an ALTER adds must be present — the phantom-table class.
    // Only ALTERs that run at load — ones inside functions fire later by
    // design, so counting them here would be a lie.
    const alters = [...src.matchAll(/^try \{ db\.exec\(['"]ALTER TABLE (\w+) ADD COLUMN (\w+)/gm)];
    const badCols = [];
    for (const [, table, col] of alters) {
      if (!live.has(table)) { badCols.push(`${table}.${col} (no such table)`); continue; }
      const cols = new Set(dbHandle.prepare(`PRAGMA table_info(${table})`).all().map(r => r.name));
      if (!cols.has(col)) badCols.push(`${table}.${col}`);
    }
    ok(`every ALTER lands (${alters.length})`, badCols.length === 0, badCols.slice(0, 6).join(', '));
  }

  // Unknown commands and buttons must not throw.
  const junk = await fire({ commandName: 'definitelynotacommand' });
  ok('an unknown command does not throw', true);
  const junkBtn = await fire({ isButton: true, customId: 'nope:1', message: { id: 'M0', content: '' } });
  ok('an unknown button does not throw', true);

  // Every button customId the source emits should be recognised by the
  // button lane — this is the "wrong lane" class that bit the lore-doc
  // button on T's server.
  // Ids set on a ModalBuilder or a select menu belong to other lanes; only
  // ButtonBuilder ids are expected here. The builder is named a few lines
  // above its setCustomId, so read the window.
  const emitted = [];
  for (const m of src.matchAll(/setCustomId\(`?([a-zA-Z]+)[:`']/g)) {
    const win = src.slice(Math.max(0, m.index - 400), m.index);
    const lastBtn = Math.max(win.lastIndexOf('ButtonBuilder'), win.lastIndexOf('FbBtn'), win.lastIndexOf('TB()'));
    const lastOther = Math.max(win.lastIndexOf('ModalBuilder'), win.lastIndexOf('SelectMenuBuilder'), win.lastIndexOf('FS()'));
    if (lastBtn > lastOther && !emitted.includes(m[1])) emitted.push(m[1]);
  }
  const unhandled = [];
  for (const id of emitted) {
    const r = await fire({ isButton: true, customId: `${id}:probe`, message: { id: 'M1', content: 'x', components: [] } });
    const said = r.replies.map(x => JSON.stringify(x)).join(' ');
    // A handled id says something — a refusal counts. Silence means no
    // branch claimed it.
    if (!r.replies.length) unhandled.push(id);
  }
  ok(`every emitted button id reaches a handler (${emitted.length})`,
    unhandled.length === 0, unhandled.length ? `silent: ${unhandled.join(', ')}` : '');

  // Migrations must be idempotent: run the ready path twice and prove the
  // second pass changes nothing. This is the restart-survival probe, and
  // the vacuous-flag bug lived exactly here.
  if (dbHandle) {
    const before = tableCounts(dbHandle);
    const boot = async () => { for (const fn of listeners.clientReady || listeners.ready || []) await fn().catch(() => {}); await (lastClient?.mendDone || null); };
    await boot();
    const once = tableCounts(dbHandle);
    await boot();
    const twice = tableCounts(dbHandle);
    ok('a second boot changes nothing (restart survival)',
      JSON.stringify(once) === JSON.stringify(twice),
      diffCounts(once, twice));
  }

  // Every migration flag that exists is readable by the ledger.
  if (dbHandle) {
    const flags = [...new Set([...src.matchAll(/meta \(k, v\) VALUES \('([a-z_0-9]+)'/g)].map(m => m[1]))];
    // The ledger is an array of pairs, so the first ] is inside it — read
    // to the closing ]] instead.
    const fi = src.indexOf('const FLAGS = [');
    const ledger = src.slice(fi, src.indexOf(']];', fi));
    const absent = flags.filter(f => !ledger.includes(f));
    ok(`every migration flag is in the ledger (${flags.length})`, absent.length === 0, absent.join(', '));
  }

  // ── The fight walk ────────────────────────────────────────────────────
  // Every button the bot offers in a fight is pressed against a seeded
  // fight, through the real interaction handler. Two failures are hunted:
  // SILENCE (no reply at all — Discord shows "didn't respond in time") and
  // the generic error reply ("Something went wrong"), which means a throw.
  // The three bugs of 2026-09-12 were all of these kinds, and no static
  // pin can see them.
  if (dbHandle) {
    const seedChar = (uid) => dbHandle.prepare(
      `INSERT OR REPLACE INTO characters (guild_id, user_id, str, con, dex, wis, lck, hp_current)
       VALUES ('G1', ?, 3, 3, 3, 3, 3, 7)`).run(uid);
    seedChar('U1'); seedChar('U2');
    dbHandle.prepare(`INSERT OR REPLACE INTO fights (guild_id, channel_id, state, turn_order, turn_index, phase, hp_state)
                      VALUES ('G1', 'C1', 'active', '["U1","U2"]', 0, 'attack', '{"U1":7,"U2":7}')`).run();

    // Strict: silence is a timeout, the generic error reply is a throw, and
    // so is ANYTHING the bot logged to console.error while handling the
    // press — the listener swallows throws into a log line and a reply.
    let logged = [];
    const realErr = console.error;
    console.error = (...a) => { logged.push(a.map(String).join(' ')); };
    const silentOrThrew = (r) => {
      if (logged.length) return `THREW: ${logged[0].slice(0, 90)}`;
      if (!r.replies.length) return 'SILENT';
      const said = r.replies.map(x => JSON.stringify(x)).join(' ');
      if (/Something went wrong/.test(said)) return 'THREW';
      return null;
    };
    // Since 2026-10-14 every press opens the roleplay form (a modal whose id
    // carries a token) and the submit does the deed; the walk presses, reads
    // the modal id back, submits it with words, and checks the words landed.
    const broken = [];
    const say = (label, r) => { if (VERBOSE) { const first = r.replies[0] || {}; console.log(`      ${label.padEnd(42)} → ${(first.content || (first.modal ? `modal ${first.modal}` : '') || JSON.stringify(first)).replace(/\s+/g, ' ').slice(0, 88)}`); } };
    const step = async (label, over, { expectModal = false } = {}) => {
      logged = [];
      const sentBefore = sent.length;
      const r = await fire({ ...over, userId: over.userId || 'U1', message: over.message || { id: 'M9', content: '', components: [] } });
      const bad = silentOrThrew(r);
      if (bad) broken.push(`${label}: ${bad}`);
      const modal = r.replies.find(x => x.modal)?.modal || null;
      if (expectModal && !/^frp:/.test(modal || '')) broken.push(`${label}: expected the roleplay form, got ${JSON.stringify(r.replies[0] || {}).slice(0, 80)}`);
      say(label, r);
      const said = r.replies.map(x => x.content || '').join('\n') + '\n' + sent.slice(sentBefore).map(x => x.content).join('\n');
      return { r, modal, said, posted: sent.slice(sentBefore) };
    };
    const submit = async (label, modal, fields, over = {}) => {
      if (!modal) { broken.push(`${label}: no form to submit`); return { r: { replies: [] }, said: '' }; }
      logged = [];
      const sentBefore = sent.length;
      const r = await fire({ isModal: true, fromMessage: true, customId: modal, fields, userId: over.userId || 'U1', message: over.message || { id: 'M9', content: '', components: [] } });
      const bad = silentOrThrew(r);
      if (bad) broken.push(`${label}: ${bad}`);
      const said = r.replies.map(x => x.content || '').join('\n') + '\n' + sent.slice(sentBefore).map(x => x.content).join('\n');
      say(label, r);
      return { r, said, posted: sent.slice(sentBefore) };
    };
    const reset = () => dbHandle.prepare(`UPDATE fights SET phase='attack', current_target=NULL, effect_state='{}', grapples='{}', turn_index=0, turn_order='["U1","U2"]', atk_roll=NULL, def_roll=NULL, atk_kind=NULL WHERE guild_id='G1' AND channel_id='C1'`).run();
    // 1 · attack: one opponent → the form at once; the words ride the card; the defender gets buttons.
    reset();
    const a1 = await step('fatk:str (one opponent → form)', { isButton: true, customId: 'fatk:str' }, { expectModal: true });
    const a2 = await submit('attack form → the card', a1.modal, { action: 'lunges low', speech: 'Have at you' });
    ok('an attack press opens the form and the submit posts the card with the words and the defence buttons',
      /\*lunges low\*/.test(a2.said) && /\u201CHave at you\u201D/.test(a2.said) && /Attacks .* with STR/.test(a2.said)
        && a2.r.replies.some(x => (x.components || []).some(row => ((row._d || row).components || []).some(b => (b._d || b).customId === 'fdef:str'))),
      a2.said.replace(/\s+/g, ' ').slice(0, 200));
    // 2 · defence: the form, the card, the Resolve button.
    const d1 = await step('fdef:dex (defend → form)', { isButton: true, customId: 'fdef:dex', userId: 'U2' }, { expectModal: true });
    const d2 = await submit('defence form → the card', d1.modal, { action: 'ducks under it' }, { userId: 'U2' });
    ok('a defence press opens the form and the submit posts the card with the words and Resolve',
      /\*ducks under it\*/.test(d2.said) && /Defends with DEX/.test(d2.said)
        && d2.r.replies.some(x => (x.components || []).some(row => ((row._d || row).components || []).some(b => (b._d || b).customId === 'fresolve'))),
      d2.said.replace(/\s+/g, ' ').slice(0, 160));
    // 3 · resolve: a GM's press asks what happens; the words sit under the outcome, above the hand-over.
    const r1 = await step('fresolve as GM → what-happens form', { isButton: true, customId: 'fresolve' }, { expectModal: true });
    const r2 = await submit('resolve form → the outcome', r1.modal, { what: 'Steel rings off the wall.' });
    ok('a GM\'s Resolve opens What happens? and the words land under the outcome, above the next turn',
      /_Steel rings off the wall\._/.test(r2.said) && r2.said.indexOf('_Steel rings off the wall._') < r2.said.indexOf("'s turn to attack") && /turn to attack/.test(r2.said),
      r2.said.replace(/\s+/g, ' ').slice(0, 220));
    // 4 · feint: picker → form with the claim → the feint runs with the words.
    reset();
    dbHandle.prepare("UPDATE characters SET wis=5 WHERE guild_id='G1' AND user_id='U1'").run();   // deception needs WIS 4+
    await step('fact:feint (opens target picker)', { isButton: true, customId: 'fact:feint' });
    const f1 = await step('fightact:feint select → form', { isSelect: true, customId: 'fightact:feint:U1', values: ['U2'] }, { expectModal: true });
    const f2 = await submit('feint form → the feint', f1.modal, { claim: 'a lunge at the knee', action: 'drops a shoulder' });
    ok('a feint pick opens the form with the claim; the submit runs it with the words', /lunge at the knee/.test(f2.said) && /drops a shoulder/.test(f2.said), f2.said.replace(/\s+/g, ' ').slice(0, 160));
    // 5 · grapple: picker → form → the hold is attempted; the captive's Save opens its form.
    reset();
    // A grip needs STR 4+ on Knightfall (2026-11-09).
    const strU1 = dbHandle.prepare("SELECT str FROM characters WHERE guild_id='G1' AND user_id='U1'").get()?.str ?? 0;
    dbHandle.prepare("UPDATE characters SET str=5 WHERE guild_id='G1' AND user_id='U1'").run();
    await step('fact:grapple (opens target picker)', { isButton: true, customId: 'fact:grapple' });
    const g1 = await step('fightact:grapple select → form', { isSelect: true, customId: 'fightact:grapple:U1', values: ['U2'] }, { expectModal: true });
    const g2 = await submit('grapple form → the attempt', g1.modal, { speech: 'Got you' });
    ok('a grapple pick opens the form; the submit makes the attempt with the words', /\u201CGot you\u201D/.test(g2.said) && /grapple|Grapple|hold/i.test(g2.said), g2.said.replace(/\s+/g, ' ').slice(0, 160));
    const sv1 = await step('fsave (captive → form)', { isButton: true, customId: 'fsave', userId: 'U2' }, { expectModal: true });
    const sv2 = await submit('save form → the save', sv1.modal, { action: 'twists away' }, { userId: 'U2' });
    ok('the Save press opens the form and the submit rolls it with the words', /_\*twists away\*_/.test(sv2.said) || /\*twists away\*/.test(sv2.said), sv2.said.replace(/\s+/g, ' ').slice(0, 160));
    dbHandle.prepare("UPDATE characters SET str=? WHERE guild_id='G1' AND user_id='U1'").run(strU1);
    // 6 · holds without a hold: refused before any form.
    reset();
    for (const [label, id] of [['fact:maintain (not holding → refusal)', 'fact:maintain'], ['grpfree (not holding → refusal)', 'grpfree'], ['fact:escape (not held → refusal)', 'fact:escape']]) {
      const x = await step(label, { isButton: true, customId: id });
      if (x.modal) broken.push(`${label}: opened a form with no hold`);
    }
    // 7 · three fighters: the picker comes first, then the form. An NPC's turn offers the GM its own buttons.
    dbHandle.prepare("INSERT OR REPLACE INTO npcs (guild_id, name, str, con, dex, wis, lck, hp_current) VALUES ('G1', 'Probe Hollow', 3, 3, 3, 3, 3, 7)").run();
    dbHandle.prepare(`UPDATE fights SET phase='attack', current_target=NULL, effect_state='{}', grapples='{}', turn_index=0, turn_order='["U1","U2","npc:Probe Hollow"]', hp_state='{"U1":7,"U2":7,"npc:Probe Hollow":7}', atk_roll=NULL, def_roll=NULL, atk_kind=NULL WHERE guild_id='G1' AND channel_id='C1'`).run();
    const p1 = await step('fatk:str (two opponents → picker)', { isButton: true, customId: 'fatk:str' });
    const pickId = p1.r.replies[0]?.components?.[0]?._d?.components?.[0]?._d?.customId || '';
    const p2 = await step('fighttarget select → form', { isSelect: true, customId: pickId || 'fighttarget:U1:str:normal:', values: ['npc:Probe Hollow'] }, { expectModal: true });
    const p3 = await submit('attack form (NPC target) → the card', p2.modal, { action: 'swings high' });
    ok('with two opponents the picker comes first, then the form; the NPC defender\'s prompt carries the GM\'s 🎭 buttons',
      /^fighttarget:U1:str:normal:/.test(pickId) && /\*swings high\*/.test(p3.said)
        && [...p3.posted.map(x => x.msg), ...p3.r.replies].some(m => (m.components || []).some(row => ((row._d || row).components || []).some(b => (b._d || b).customId === 'fndef:str'))),
      `pick ${pickId} · ${p3.said.replace(/\s+/g, ' ').slice(0, 120)}`);
    const nd1 = await step('fndef:con as GM → form', { isButton: true, customId: 'fndef:con' }, { expectModal: true });
    const nd2 = await submit('NPC defence form → the card', nd1.modal, { action: 'raises a claw' });
    ok('the GM defends for the NPC by button: form, then the card as the NPC', /Defended as \*\*Probe Hollow\*\*/.test(nd2.said), nd2.said.replace(/\s+/g, ' ').slice(0, 120));
    const np0 = await step('fndef by a player → refused', { isButton: true, customId: 'fndef:con', userId: 'U2' });
    dbHandle.prepare(`UPDATE fights SET phase='attack', current_target=NULL, turn_index=2, atk_roll=NULL, def_roll=NULL, atk_kind=NULL WHERE guild_id='G1' AND channel_id='C1'`).run();
    const na1 = await step('fnatk:str on the NPC\'s turn (GM) → picker', { isButton: true, customId: 'fnatk:str' });
    const npick = na1.r.replies[0]?.components?.[0]?._d?.components?.[0]?._d?.customId || '';
    const na2 = await step('fighttarget select (GM for the NPC) → form', { isSelect: true, customId: npick || 'fighttarget:npc%3AProbe%20Hollow:str:normal:', values: ['U2'] }, { expectModal: true });
    const na3 = await submit('NPC attack form → the card', na2.modal, { speech: 'Rrraagh' });
    ok('on an NPC\'s turn the GM attacks by button: picker, form, then the card as the NPC and the player\'s defence buttons',
      /^fighttarget:npc%3AProbe%20Hollow:str:normal:/.test(npick) && /Attacked as \*\*Probe Hollow\*\*/.test(na3.said)
        && na3.posted.some(x => (x.msg.components || []).some(row => ((row._d || row).components || []).some(b => (b._d || b).customId === 'fdef:str'))),
      `pick ${npick} · ${na3.said.replace(/\s+/g, ' ').slice(0, 120)}`);
    dbHandle.prepare(`UPDATE fights SET turn_order='["U1","U2"]', hp_state='{"U1":7,"U2":7}', turn_index=0, phase='attack', current_target=NULL WHERE guild_id='G1' AND channel_id='C1'`).run();
    // 8 · conditions with a clock, and everyone's HP on the turn line.
    reset();
    const c1 = await step('/gm override condition (poisoned, 2 turns)', { commandName: 'gm', options: { _group: 'override', _sub: 'condition', user: 'U2', text: 'poisoned', turns: 2 } });
    const c1said = c1.r.replies.map(x => x.content || '').join(' ');
    const c2 = await step('/gm override condition on someone not in the fight', { commandName: 'gm', options: { _group: 'override', _sub: 'condition', user: 'U7', text: 'dazed' } });
    // an exchange: U1 attacks U2, U2 defends, resolve → U2's turn comes round: poisoned ticks to 1 and shows on the line with the HP of both
    const x1 = await step('fatk:str (→ form)', { isButton: true, customId: 'fatk:str' }, { expectModal: true });
    await submit('attack form', x1.modal, {});
    const x2 = await step('fdef:con (→ form)', { isButton: true, customId: 'fdef:con', userId: 'U2' }, { expectModal: true });
    await submit('defence form', x2.modal, {}, { userId: 'U2' });
    // Every fake member is an admin, so the Resolve press opens the GM's form; a blank one resolves.
    const x3p = await step('fresolve → form (everyone is a GM here)', { isButton: true, customId: 'fresolve', userId: 'U2' }, { expectModal: true });
    const x3 = await submit('resolve form, blank → the outcome', x3p.modal, { what: '' }, { userId: 'U2' });
    const x3said = x3.said;
    ok('a condition is set with its clock, refused for someone not in the fight, and on the fighter\'s next turn line it has ticked and sits beside everyone\'s HP',
      /\*\*userU2\*\* is \*\*poisoned\*\* \u2014 2 turns/.test(c1said) && /is not in this fight/.test(c2.r.replies.map(x => x.content || '').join(' '))
        && /\u{1FA79} \*\*poisoned\*\* \u2014 1 turn left/u.test(x3said) && /\u2764\uFE0F userU1 \d+\/\d+ \u00b7 userU2 \d+\/\d+/.test(x3said),
      `${c1said.slice(0, 80)} · ${x3said.replace(/\s+/g, ' ').slice(0, 220)}`);
    const c3 = await step('/gm override condition clear', { commandName: 'gm', options: { _group: 'override', _sub: 'condition', user: 'U2', text: 'poisoned', clear: true } });
    ok('a condition can be cleared by hand', /\*\*poisoned\*\* lifts from \*\*userU2\*\*/.test(c3.r.replies.map(x => x.content || '').join(' ')), JSON.stringify(c3.r.replies).slice(0, 100));
    dbHandle.prepare(`UPDATE fights SET turn_order='["U1","U2"]', hp_state='{"U1":7,"U2":7}', turn_index=0, phase='attack', current_target=NULL, effect_state='{}' WHERE guild_id='G1' AND channel_id='C1'`).run();
    const walk = { length: 25 };
    ok(`every fight button answers (${walk.length} presses)`, broken.length === 0, broken.join('\n        '));
  }

  // ── The encounter walk ────────────────────────────────────────────
  // Start one, join it, note into it, end it — through the real handler.
  if (dbHandle) {
    const broken = [];
    let logged = [];
    const realErr = console.error;
    console.error = (...a) => { logged.push(a.map(String).join(' ')); };
    const press = async (label, over) => {
      logged = [];
      const r = await fire(over);
      const said = r.replies.map(x => JSON.stringify(x)).join(' ');
      const bad = logged.length ? `THREW: ${logged[0].slice(0, 90)}` : !r.replies.length ? 'SILENT' : /Something went wrong/.test(said) ? 'THREW' : null;
      if (bad) broken.push(`${label}: ${bad}`);
      if (VERBOSE) console.log(`      ${label.padEnd(42)} → ${(r.replies[0]?.content || JSON.stringify(r.replies[0] || {})).replace(/\s+/g, ' ').slice(0, 300)}`);
      return r;
    };
    // Autocomplete for the room must answer with the rooms.
    const ac = await press('feedback room autocomplete', { commandName: 'feedback', isAutocomplete: true, options: { _sub: 'send', _focused: 'room', _focusedValue: '' } });
    const choices = ac.replies.find(r => r.autocomplete)?.autocomplete || [];
    ok('the room autocomplete lists the rooms', choices.length > 0 && choices.every(c => typeof c.name === 'string' && !/object/.test(c.name)),
      `got ${choices.length}: ${choices.slice(0, 3).map(c => c.name).join(' | ')}`);
    // /char set value: offers a list that follows the field (T, 2026-10-12: the emoji field had nothing to pick from).
    const acOf = async (field, typed = '') => (await press(`/char set ${field} value autocomplete`, { commandName: 'char', isAutocomplete: true, options: { _sub: 'set', field, _focused: 'value', _focusedValue: typed } })).replies.find(r => r.autocomplete)?.autocomplete || [];
    const acEmoji = await acOf('weapon2emoji'), acOrder = await acOf('order'), acClass = await acOf('class'), acStat = await acOf('str', '4'), acOrderTyped = await acOf('order', 'gre');
    ok('/char set value: lists the weapon emojis for an emoji field, the orders for order, the classes for class, and echoes a number for a stat',
      acEmoji.length >= 7 && acEmoji.some(c => c.value === '⚔️') && acOrder.length === 8 && acClass.length === 3 && acClass.some(c => c.value === 'Siege Knight')
        && acStat.length === 1 && acStat[0].value === '4' && acOrderTyped.length === 2 && acOrderTyped.every(c => /Green|Grey/.test(c.name)),
      `emoji ${acEmoji.length} · order ${acOrder.length} · class ${acClass.length} · stat ${JSON.stringify(acStat)} · 'gre' ${acOrderTyped.map(c => c.name).join(',')}`);
    // Every field that used to be bare text now answers with a list (T, 2026-10-12).
    const acAny = async (commandName, options) => (await press(`${commandName} ${options._focused} autocomplete`, { commandName, isAutocomplete: true, options })).replies.find(r => r.autocomplete)?.autocomplete;
    await fire({ commandName: 'char', options: { _group: 'profile', _sub: 'save', slotname: 'vault' }, userId: 'U1' });
    const acCases = [
      ['char profile load slotname', await acAny('char', { _group: 'profile', _sub: 'load', _focused: 'slotname', _focusedValue: '' }), (c) => c.some(x => x.value === 'vault')],
      ['char weapon add atk', await acAny('char', { _group: 'weapon', _sub: 'add', _focused: 'atk', _focusedValue: '' }), (c) => c.some(x => x.value === 'str|dex') && c.some(x => x.value === 'any')],
      ['dnd create saves', await acAny('dnd', { _sub: 'create', _focused: 'saves', _focusedValue: 'str, ' }), (c) => c.length === 5 && c.every(x => x.value.startsWith('str, '))],
      ['dnd create skills', await acAny('dnd', { _sub: 'create', _focused: 'skills', _focusedValue: 'perc' }), (c) => c.length === 1 && c[0].value === 'perception'],
      ['config mechanics rest hp', await acAny('config', { _group: 'mechanics', _sub: 'rest', _focused: 'hp', _focusedValue: '' }), (c) => c.some(x => x.value === '100%')],
      ['gm backup auto channel', await acAny('gm', { _group: 'backup', _sub: 'auto', _focused: 'channel', _focusedValue: '' }), (c) => c[0]?.value === 'off'],
      ['standing title grant title (free)', await acAny('standing', { _group: 'title', _sub: 'grant', _focused: 'title', _focusedValue: 'Siren', user: 'U2' }), (c) => c.some(x => x.value === 'Siren')],
      ['char weaponemoji custom', await acAny('char', { _sub: 'weaponemoji', _focused: 'custom', _focusedValue: '' }), (c) => Array.isArray(c)],
      ['char tag custom emoji', await acAny('char', { _group: 'tag', _sub: 'custom', _focused: 'emoji', _focusedValue: '' }), (c) => c.some(x => x.value === '⚔️')],
      ['activity set value (roll)', await acAny('activity', { _sub: 'set', name: 'Probe', scene: 'start', field: 'roll', _focused: 'value', _focusedValue: '' }), (c) => c.some(x => x.value === 'str|dex|wis')],
      ['scene save npcs', await acAny('scene', { _sub: 'save', _focused: 'npcs', _focusedValue: 'Gob' }), (c) => Array.isArray(c)],
      ['gm search name', await acAny('gm', { _sub: 'search', _focused: 'name', _focusedValue: '' }), (c) => c.length > 0],
      ['spell prepare add', await acAny('spell', { _sub: 'prepare', _focused: 'add', _focusedValue: 'Fire' }), (c) => c.some(x => x.value === 'Fire')],
    ];
    const acBad = acCases.filter(([, c, test]) => !Array.isArray(c) || !test(c)).map(([n, c]) => `${n}: ${JSON.stringify(c)?.slice(0, 80)}`);
    ok(`every field that used to be bare text answers with a list (${acCases.length} checked)`, acBad.length === 0, acBad.join(' | '));
    // Edit (DDice): a bot message opens a prefilled modal; the save edits it.
    const botMsg = await chan.send({ content: 'after much effort and some accidents, the party would make it' });
    const e1 = await press('Edit (DDice) on a bot message', { isContextMenu: true, commandName: 'Edit (DDice)', targetMessage: botMsg });
    ok('editing a bot message opens the modal', /botedit:C1:/.test(JSON.stringify(e1.replies)));
    const e2 = await press('botedit modal → saved',   { isModal: true, customId: `botedit:C1:${botMsg.id}`, fields: { text: 'After much effort and some accidents, the party made it.' } });
    ok('the edit lands on the message', /^After much effort/.test(botMsg.content), `content now: ${botMsg.content.slice(0, 40)}`);
    // NPC speech: a webhook message whose hook the bot holds is editable too.
    dbHandle.prepare(`INSERT OR REPLACE INTO npc_webhooks (guild_id, channel_id, npc_name, webhook_id, webhook_token) VALUES ('G1','C1','__shared__','WH1','tok')`).run();
    const npcMsg = await chan.send({ content: 'Thats the beauty of it' });
    npcMsg.author = { id: 'WH1' }; npcMsg.webhookId = 'WH1';
    const e3 = await press('Edit (DDice) on NPC speech', { isContextMenu: true, commandName: 'Edit (DDice)', targetMessage: npcMsg });
    ok('NPC speech opens the modal', /botedit:C1:/.test(JSON.stringify(e3.replies)));
    await press('botedit modal on NPC speech → saved', { isModal: true, customId: `botedit:C1:${npcMsg.id}`, fields: { text: "That's the beauty of it" } });
    ok('the NPC edit lands through the webhook', /^That's/.test(npcMsg.content), `content: ${npcMsg.content}`);
    const notMine = { id: 'X1', content: 'hi', author: { id: 'U2' }, channelId: 'C1', components: [] };
    await press('Edit (DDice) on a player message → refusal', { isContextMenu: true, commandName: 'Edit (DDice)', targetMessage: notMine });
    // A hook the table has forgotten (a clean-up, a restore from backup) that the
    // channel still carries: the channel is asked, the hook remembered, the edit lands.
    chan._hooks = [{ id: 'WH2', token: 'tok2', owner: { id: 'BOT' } }, { id: 'WHX', token: 'tokx', owner: { id: 'SOMEONE' } }];
    const npcMsg2 = await chan.send({ content: 'The road is closed' });
    npcMsg2.author = { id: 'WH2' }; npcMsg2.webhookId = 'WH2';
    const e4 = await press('Edit (DDice) on NPC speech through a forgotten hook', { isContextMenu: true, commandName: 'Edit (DDice)', targetMessage: npcMsg2 });
    ok('NPC speech through a hook the table forgot still opens the modal — the channel is asked for it', /botedit:C1:/.test(JSON.stringify(e4.replies)), JSON.stringify(e4.replies).slice(0, 140));
    ok('the forgotten hook is remembered once found', !!dbHandle.prepare("SELECT 1 FROM npc_webhooks WHERE guild_id='G1' AND channel_id='C1' AND webhook_id='WH2' AND webhook_token='tok2'").get());
    await press('botedit modal through the remembered hook → saved', { isModal: true, customId: `botedit:C1:${npcMsg2.id}`, fields: { text: 'The road is open' } });
    ok('the edit lands through the remembered hook', /^The road is open/.test(npcMsg2.content), npcMsg2.content);
    // Someone else's hook, and one gone from Discord altogether: refused, with the reason and the remedy.
    const npcMsgX = await chan.send({ content: 'Not ours' }); npcMsgX.author = { id: 'WHX' }; npcMsgX.webhookId = 'WHX';
    const e5 = await press('Edit (DDice) on speech through another app\'s hook → refusal', { isContextMenu: true, commandName: 'Edit (DDice)', targetMessage: npcMsgX });
    const npcMsg3 = await chan.send({ content: 'Said through a hook that is gone' }); npcMsg3.author = { id: 'WH3' }; npcMsg3.webhookId = 'WH3';
    const e6 = await press('Edit (DDice) on speech through a hook that no longer exists → refusal', { isContextMenu: true, commandName: 'Edit (DDice)', targetMessage: npcMsg3 });
    ok('speech through a hook that is not the bot\'s, or no longer exists, is refused with the reason and the remedy',
      [e5, e6].every(e => /no longer hold/.test(JSON.stringify(e.replies)) && /\/npc say/.test(JSON.stringify(e.replies)) && !/botedit:/.test(JSON.stringify(e.replies)))
        && !dbHandle.prepare("SELECT 1 FROM npc_webhooks WHERE guild_id='G1' AND webhook_id IN ('WHX','WH3')").get(),
      JSON.stringify([e5.replies, e6.replies]).slice(0, 200));
    // /edit: the same box from a private dropdown — no Apps menu, nothing the table sees (T, 2026-10-13).
    const withButtons = await chan.send({ content: 'a card with buttons', components: [{ _d: { components: [] } }] });
    const edL = await press('/edit lists the last lines here', { commandName: 'edit', options: {} });
    const edMenu = edL.replies[0]?.components?.[0]?._d?.components?.[0]?._d;
    const edOpts = edMenu?.options || [];
    ok('/edit answers privately with a dropdown of the bot\'s and NPCs\' lines here, newest first, buttons left out',
      edL.replies[0]?.ephemeral === true && edMenu?.customId === 'editpick' && edOpts.length > 0 && edOpts.length <= 25
        && edOpts.some(o => o.value === npcMsg2.id) && edOpts.some(o => o.value === botMsg.id)
        && !edOpts.some(o => o.value === notMine.id) && !edOpts.some(o => o.value === withButtons.id)
        && edOpts.every(o => o.label.length <= 100 && o.label.length > 0)
        && edOpts.map(o => o.value).join(',') === [...edOpts].sort((a, b) => (BigInt(a.value) < BigInt(b.value) ? 1 : -1)).map(o => o.value).join(','),
      `${edOpts.length} option(s): ${JSON.stringify(edOpts.slice(0, 3))}`);
    const edP = await press('editpick → modal', { isSelect: true, customId: 'editpick', values: [npcMsg2.id], message: edL.replies[0] });
    ok('picking a line opens the box prefilled', /botedit:C1:/.test(JSON.stringify(edP.replies)), JSON.stringify(edP.replies).slice(0, 120));
    const edS = await press('botedit modal from the dropdown → saved', { isModal: true, fromMessage: true, customId: `botedit:C1:${npcMsg2.id}`, fields: { text: 'The road is open again' } });
    ok('a save from the dropdown edits the line and turns the dropdown into the receipt',
      /^The road is open again/.test(npcMsg2.content) && edS.replies.some(r => /Edited/.test(r.content || '') && Array.isArray(r.components) && r.components.length === 0),
      `${npcMsg2.content} · ${JSON.stringify(edS.replies).slice(0, 120)}`);
    const edLink = await press('/edit link: → modal straight away', { commandName: 'edit', options: { link: `https://discord.com/channels/G1/C1/${botMsg.id}` } });
    ok('/edit link: opens the box for that message without the list', /botedit:C1:/.test(JSON.stringify(edLink.replies)), JSON.stringify(edLink.replies).slice(0, 120));
    const edBad = await press('/edit link: from another server → refusal', { commandName: 'edit', options: { link: `https://discord.com/channels/G9/C1/${botMsg.id}` } });
    ok('/edit link: refuses a link from another server', /not a message link or id from this server/.test(JSON.stringify(edBad.replies)), JSON.stringify(edBad.replies).slice(0, 120));
    // Archive: a bare archive opens the final-word box; the modal replays it.
    dbHandle.prepare(`INSERT OR REPLACE INTO quests (guild_id, number, name, status, kind, created_at) VALUES ('G1', 903, 'Done Run', 'completed', 'quest', 0)`).run();
    const a1 = await press('archive without summary → modal', { commandName: 'quest', options: { _sub: 'archive', number: 903 } });
    ok('archiving invites a final word', /questarch:903/.test(JSON.stringify(a1.replies)));
    await press('questarch modal → shelved with the word', { isModal: true, customId: 'questarch:903', fields: { summary: 'The siren sleeps. For now.' } });
    const rowA = dbHandle.prepare("SELECT status, archived_at, archive_summary FROM quests WHERE guild_id='G1' AND number=903").get();
    ok('a completed quest keeps its status and gains the word', rowA?.status === 'completed' && !!rowA?.archived_at && /siren/.test(rowA?.archive_summary || ''), JSON.stringify(rowA));
    // Presets → start → complete → Reopen → stalled: the whole new loop.
    // Encounters open in the instance forum from a roster picker (2026-10-08):
    // start → the picker lists the roster → tick → press → a thread opens.
    const forum = new FakeChannel('FORUM1', 15, 'quest-instances', guild);
    channelsById.set(forum.id, forum);
    setConfigProbe('quest_instance_forum', 'FORUM1');
    // The auto-pilot's taste for moves (build P) is off for every walk but
    // the ones that probe it: each walk's dice are scripted for plain blows.
    dbHandle.prepare("UPDATE guild_config SET npc_special=0 WHERE guild_id='G1'").run();
    const openEncounter = async (label, options, users, extra = {}) => {
      // Build V: /instance asks, step by step; the roster comes last.
      const w = await walkInstance({ options, ...extra });
      for (const [i, st] of w.steps.entries()) if (!st.replies.length) broken.push(`${label} (step ${i}): SILENT`);
      const r0 = w.last;
      const rows = r0.replies[0]?.components || [];
      const menu = rows[0]?._d?.components?.[0]?._d || {};
      const sel = menu.customId || '';
      const anyJoin = rows.some(rw => (rw._d?.components || []).some(c => /encjoin|encleave/.test(c._d?.customId || '')));
      ok(`${label}: the picker lists the roster and offers no Join`, /^encpick:/.test(sel) && (menu.options || []).length >= 2 && !anyJoin, `${sel} · ${(menu.options || []).length} listed`);
      const key = sel.split(':')[1];
      if (!key) return { room: null, r: r0 };
      const n = threads.length;
      await press(`${label} (tick)`, { isSelect: true, customId: sel, values: users, message: { id: nextId(), content: 'x', components: [] } });
      const r2 = await press(`${label} (open)`, { isButton: true, customId: `encgo:${key}`, message: { id: nextId(), content: 'x', components: [] } });
      return { room: threads.length > n ? threads[threads.length - 1] : null, r: r2 };
    };
    dbHandle.prepare(`INSERT OR REPLACE INTO library_monsters (guild_id, name, hp, ac, attack, damage, str, dex, con, int, wis, cha) VALUES ('G1','Goblin',7,13,4,'1d6',8,14,10,10,8,8)`).run();
    await press('scene save',   { commandName: 'scene', options: { _sub: 'save', name: 'Ridge bandits', merits: 3, npcs: 'Goblin x2' } });
    const { room: roomP } = await openEncounter('start from preset', { name: 'Bandits again', preset: 'Ridge bandits' }, ['U2']);
    const goblins = dbHandle.prepare("SELECT COUNT(*) AS n FROM npcs WHERE guild_id='G1' AND name LIKE 'Goblin %' AND is_temp=1").get()?.n || 0;
    ok('a preset summons its monsters as temps', goblins === 2, `got ${goblins}`);
    const enc2 = dbHandle.prepare("SELECT number, merit_reward FROM quests WHERE guild_id='G1' AND kind='encounter' ORDER BY number DESC LIMIT 1").get();
    ok('a preset carries its merits', enc2?.merit_reward === 3, `merits ${enc2?.merit_reward}`);
    const encRow = dbHandle.prepare("SELECT run_thread_id, run_channel_id FROM quests WHERE guild_id='G1' AND number=?").get(enc2?.number);
    ok('a picked encounter opens its own room in the instance forum', !!roomP && roomP.parentId === 'FORUM1' && /^🎯 /.test(roomP.name)
      && encRow?.run_thread_id === roomP.id && encRow?.run_channel_id === roomP.id, `${roomP?.name} · thread ${encRow?.run_thread_id}`);
    const seatedP = dbHandle.prepare("SELECT state FROM quest_members WHERE guild_id='G1' AND number=? AND user_id='U2'").get(enc2?.number);
    ok('the ticked player is seated by the press', seatedP?.state === 'party', `state ${seatedP?.state}`);
    ok('the room carries the card and the party is pulled in by mention', !!roomP && sent.some(x => x.channel === roomP.id && /<@U2>/.test(x.content))
      && sent.some(x => x.channel === roomP.id && /merits each at the end/.test(x.content)));
    ok('one pointer line lands where the command was run', sent.some(x => x.channel === 'C1' && /is open/.test(x.content) && x.content.includes(`<#${roomP?.id}>`)));
    const before = dbHandle.prepare("SELECT merits FROM characters WHERE guild_id='G1' AND user_id='U2'").get()?.merits ?? 0;
    await press('run time start (the preset run)', { commandName: 'run', options: { _group: 'time', _sub: 'start' }, channel: roomP });
    await endViaCard({ commandName: 'run', options: { _group: 'time', _sub: 'end' }, channel: roomP }, { summary: 'They scattered.' });
    const paid = dbHandle.prepare("SELECT merits FROM characters WHERE guild_id='G1' AND user_id='U2'").get()?.merits ?? 0;
    ok('completion pays the preset merits', paid - before === 3, `delta ${paid - before}`);
    await press('qreopen press (5-min undo)', { isButton: true, customId: `qreopen:${enc2.number}`, message: { id: 'M6', content: '', components: [], edit: async () => {} } });
    const back = dbHandle.prepare("SELECT merits FROM characters WHERE guild_id='G1' AND user_id='U2'").get()?.merits ?? 0;
    const st = dbHandle.prepare("SELECT status, winding_down FROM quests WHERE guild_id='G1' AND number=?").get(enc2.number);
    ok('reopen reverses the payout and releases the party', back === before && st?.status === 'active' && st?.winding_down === 1, `merits ${back}, ${JSON.stringify(st)}`);
    const st1 = await press('gm check stalled', { commandName: 'gm', options: { _group: 'check', _sub: 'stalled' } });
    ok('the stalled view names the reopened run', /Winding down, not completed/.test(JSON.stringify(st1.replies)));
    // The new GM views answer, and /help rules prints the table.
    await press('gm check usage',    { commandName: 'gm', options: { _group: 'check', _sub: 'usage' } });
    const hr = await press('help category:rules', { commandName: 'help', options: { category: 'rules' } });
    ok('/help rules prints the live table', /Ties keep the hold/.test(JSON.stringify(hr.replies)));
    const uses = dbHandle.prepare("SELECT SUM(count) AS n FROM command_uses WHERE guild_id='G1'").get()?.n || 0;
    ok('command use is being counted', uses > 0, `total ${uses}`);
    // Feedback: a named room goes straight to the modal; a bad name refuses.
    const fb1 = await press('feedback send room:general → modal', { commandName: 'feedback', options: { _sub: 'send', room: 'general' } });
    ok('a named feedback room opens the modal directly', /"modal":"fbm:general:0"/.test(JSON.stringify(fb1.replies)));
    await press('feedback send room:nope → refusal',   { commandName: 'feedback', options: { _sub: 'send', room: 'nope' } });
    await press('campaign create',   { commandName: 'campaign', options: { _sub: 'create', name: 'The Probe War', description: 'A test arc' } });
    const { room: roomW } = await openEncounter('encounter start', { name: 'Bandits on the ridge', merits: 2 }, ['U2']);
    const enc = dbHandle.prepare("SELECT number FROM quests WHERE guild_id='G1' AND kind='encounter' ORDER BY number DESC LIMIT 1").get();
    ok('an encounter row exists after start', !!enc);
    if (enc) {
      // Seats are the GM's: add from elsewhere lands in the room, remove from
      // inside it is the reply itself.
      await press('session add U1 by name (from C1)', { commandName: 'session', options: { _sub: 'add', user: 'U1', name: 'Bandits on the ridge' } });
      const addRow = dbHandle.prepare("SELECT state FROM quest_members WHERE guild_id='G1' AND number=? AND user_id='U1'").get(enc.number);
      ok('/session add seats a player on an instance by name, the line landing in its room', addRow?.state === 'party' && !!roomW && sent.some(x => x.channel === roomW.id && /<@U1> is seated/.test(x.content)), `state ${addRow?.state}`);
      await press('session add U1 again → already', { commandName: 'session', options: { _sub: 'add', user: 'U1', name: 'Bandits on the ridge' } });
      await press('session kick U1 (in the room)', { commandName: 'session', options: { _sub: 'kick', user: 'U1' }, channel: roomW });
      const remRow = dbHandle.prepare("SELECT state FROM quest_members WHERE guild_id='G1' AND number=? AND user_id='U1'").get(enc.number);
      ok('/session kick in the room takes them out', !remRow, `state ${remRow?.state}`);
      await press('campaign show (GM)',       { commandName: 'campaign', options: { _sub: 'show', campaign: 'The Probe War' } });
      // The seat override: a second quest for U1 while the encounter runs
      // is allowed (encounters are exempt), so make a real clash first.
      dbHandle.prepare(`INSERT OR REPLACE INTO quests (guild_id, number, name, status, kind, created_at) VALUES ('G1', 900, 'Other Run', 'active', 'quest', 0)`).run();
      dbHandle.prepare(`INSERT OR REPLACE INTO quest_members (guild_id, number, user_id, state) VALUES ('G1', 900, 'U2', 'party')`).run();
      dbHandle.prepare(`INSERT OR REPLACE INTO quests (guild_id, number, name, status, kind, created_at) VALUES ('G1', 901, 'Second Run', 'active', 'quest', 0)`).run();
      const r1 = await press('approve U2 onto a second quest → prompt', { commandName: 'quest', options: { _group: 'party', _sub: 'approve', number: 901, user: 'U2' } });
      ok('a clashing seat prompts for a second press', /Seat them anyway|One quest at a time/.test(JSON.stringify(r1.replies)));
      await press('seatover press → seated with audit',  { isButton: true, customId: 'seatover:901:U2', message: { id: 'M7', content: '', components: [] } });
      const seated = dbHandle.prepare("SELECT 1 FROM quest_members WHERE guild_id='G1' AND number=901 AND user_id='U2' AND state='party'").get();
      ok('the override actually seats them', !!seated);
      // Winding down: a kick departs rather than removes, the seat no
      // longer blocks another quest, and completion still pays them.
      dbHandle.prepare(`UPDATE quests SET winding_down=1 WHERE guild_id='G1' AND number=901`).run();
      await press('kick during winddown → departed', { commandName: 'quest', options: { _group: 'party', _sub: 'kick', number: 901, user: 'U2' } });
      const dep = dbHandle.prepare("SELECT state FROM quest_members WHERE guild_id='G1' AND number=901 AND user_id='U2'").get();
      ok('a kick from a winding-down run marks departed, not gone', dep?.state === 'departed', `state ${dep?.state}`);
      dbHandle.prepare(`INSERT OR REPLACE INTO quests (guild_id, number, name, status, kind, created_at) VALUES ('G1', 902, 'Third Run', 'active', 'quest', 0)`).run();
      dbHandle.prepare(`INSERT OR REPLACE INTO quest_members (guild_id, number, user_id, state) VALUES ('G1', 900, 'U2', 'applied')`).run();
      const r2 = await press('approve U2 elsewhere while 901 winds down', { commandName: 'quest', options: { _group: 'party', _sub: 'approve', number: 902, user: 'U2' } });
      ok('a winding-down seat does not block another quest', !/Seat them anyway/.test(JSON.stringify(r2.replies)));
      await press('run time start (the ridge)', { commandName: 'run', options: { _group: 'time', _sub: 'start' }, channel: roomW });
      await endViaCard({ commandName: 'run', options: { _group: 'time', _sub: 'end' }, channel: roomW }, { summary: 'They fled.' });
      const after = dbHandle.prepare("SELECT status FROM quests WHERE guild_id='G1' AND number=?").get(enc.number);
      ok('ending an encounter completes it', after?.status === 'completed', `status ${after?.status}`);
    }
    console.error = realErr;
    ok(`the encounter walk answers everywhere`, broken.length === 0, broken.join('\n        '));
  }

  // ── Every leaf answers ──────────────────────────────────────────────
  // The walks above press what they know about. This presses EVERYTHING
  // Discord was told exists — every subcommand of every command, with a
  // dummy value in every option — and fails on a throw or a silence. A
  // refusal is a fine answer; "the application did not respond" is not.
  // Five ReferenceErrors lived in unwalked leaves until 2026-10-11, each
  // one a command that had never once worked.
  ok('the ready path registered a command set to read back', registered.length > 0);
  if (dbHandle && registered.length) {
    const byName = new Map();
    for (const body of registered) for (const c of body) byName.set(c.name, c);
    const realTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...a) => setImmediate(() => fn(...a));   // handlers that pace themselves run flat out
    const realErr = console.error;
    const logged = [];
    console.error = (...a) => { logged.push(a.map(x => (x && x.stack) ? x.stack.split('\n').slice(0, 3).join(' | ') : String(x)).join(' ')); };
    const dummy = (o, cmd, sub) => {
      if (o.choices?.length) return o.choices[0].value;
      switch (o.type) {
        case 'int': case 'num': return o.min ?? 1;
        case 'bool': return true;
        case 'user': return 'U2';
        case 'channel': return chan;
        case 'role': case 'file': return null;
        default: {
          const n = o.name;
          if (/^(npc|npcs|target_npc|redirect_npc)$/.test(n)) return 'Goblin';
          if (n === 'name') return cmd === 'npc' || cmd === 'library' ? 'Goblin' : 'Probe';
          if (n === 'dice' || n === 'notation') return '1d20';
          if (n === 'stat') return 'str';
          if (/^(players|targets|reveal)$/.test(n)) return '<@U2>';
          if (n === 'number') return '1';
          if (n === 'room') return 'general';
          return 'probe';
        }
      }
    };
    const leaves = [];
    for (const c of byName.values()) {
      if (c.contextMenu) continue;   // Edit (DDice) is a message context menu, not a slash leaf
      const subs = [...(c.subcommands || []).map(sc => ({ group: null, sub: sc })),
                    ...(c.groups || []).flatMap(g => (g.subcommands || []).map(sc => ({ group: g.name, sub: sc })))];
      if (!subs.length) leaves.push({ cmd: c.name, group: null, sub: null, opts: c.options || [] });
      for (const { group, sub } of subs) leaves.push({ cmd: c.name, group, sub: sub.name, opts: sub.options || [] });
    }
    const dead = [];
    let answered = 0;
    for (const leaf of leaves) {
      const options = { _group: leaf.group ?? undefined, _sub: leaf.sub ?? undefined };
      for (const o of leaf.opts) { const v = dummy(o, leaf.cmd, leaf.sub); if (v !== null && v !== undefined) options[o.name] = v; }
      logged.length = 0;
      let r;
      try { r = await fire({ commandName: leaf.cmd, options }); }
      catch (e) { dead.push(`/${leaf.cmd}${leaf.group ? ' ' + leaf.group : ''}${leaf.sub ? ' ' + leaf.sub : ''}: THREW ${String(e?.message || e).slice(0, 80)}`); continue; }
      const said = r.replies.map(x => JSON.stringify(x)).join(' ');
      const label = `/${leaf.cmd}${leaf.group ? ' ' + leaf.group : ''}${leaf.sub ? ' ' + leaf.sub : ''}`;
      if (VERBOSE) console.log(`      ${label.padEnd(34)} → ${(r.replies[0]?.content || JSON.stringify(r.replies[0] || {})).replace(/\s+/g, ' ').slice(0, 200)}`);
      const threw = logged.find(l => /Error|error|TypeError|ReferenceError/.test(l) && !/\[(temp-npcs|npcforum|quest|feedback-threads|setup|docs|backup)\]/.test(l));
      if (threw) dead.push(`${label}: THREW ${threw.slice(0, 100)}`);
      else if (!r.replies.length && !r.i.deferred) dead.push(`${label}: SILENT`);
      else if (/Something went wrong|hit an error/.test(said)) dead.push(`${label}: THREW ${said.slice(0, 100)}`);
      else answered++;
    }
    console.error = realErr;
    globalThis.setTimeout = realTimeout;
    ok(`every registered leaf answers (${answered} of ${leaves.length})`, dead.length === 0, dead.join('\n        '));
  }


  // ── Every static SQL statement compiles against the real schema ────
  if (dbHandle) {
    const bad = []; let n = 0; const seenSql = new Set();
    for (const m of src.matchAll(/(['"`])((?:SELECT|INSERT|UPDATE|DELETE|WITH)\b[\s\S]*?)\1/g)) {
      const sql = m[2];
      if (sql.includes('${') || (sql.includes('\n') && m[1] !== '`') || seenSql.has(sql)) continue;
      seenSql.add(sql); n++;
      try { dbHandle.prepare(sql); } catch (e) { bad.push(`${sql.replace(/\s+/g, ' ').slice(0, 90)} → ${e.message}`); }
    }
    ok(`every static SQL statement compiles (${n})`, bad.length === 0, bad.join('\n        '));
  }

  // ── The GM gate, and what a plain player can reach ──────────────────
  // Every leaf whose description marks it (GM) is fired by a member with no
  // permissions and no role; anything but a refusal fails, except the few
  // reads that are open on purpose. Three write leaves and all of /config
  // were open until 2026-10-11; nothing had ever tested the gate.
  if (dbHandle && registered.length) {
    // /gm scroll opens its writing window before any await (a deferred
    // interaction cannot show a modal), so its gate is on the submit — probed below.
    const OPEN_ON_PURPOSE = new Set(['/run time list', '/run time show', '/scene list', '/session show', '/session turn', '/campaign show', '/campaign list', '/npc sheet', '/gm scroll']);
    const byName = new Map();
    for (const body of registered) for (const c of body) byName.set(c.name, c);
    const plain = 'U7';
    const plainMember = { id: plain, roles: { cache: new Map() }, permissions: { has: () => false } };
    const realFetch = guild.members.fetch;
    guild.members.fetch = async (uid) => { const mb = await realFetch(uid); if (uid === plain) { mb.permissions = { has: () => false }; mb.roles = { cache: new Map() }; } return mb; };
    const realTimeoutG = globalThis.setTimeout; globalThis.setTimeout = (fn, ms, ...a) => setImmediate(() => fn(...a));
    const realErrG = console.error; console.error = () => {};
    const dummy = (o, cmd) => {
      if (o.choices?.length) return o.choices[0].value;
      switch (o.type) { case 'int': case 'num': return o.min ?? 1; case 'bool': return true; case 'user': return 'U2'; case 'channel': return chan; case 'role': case 'file': return null;
        default: return /npc/.test(o.name) ? 'Goblin' : o.name === 'name' ? (cmd === 'npc' ? 'Goblin' : 'Probe') : o.name === 'dice' || o.name === 'notation' ? '1d20' : o.name === 'stat' ? 'str' : o.name === 'number' ? '1' : 'probe'; }
    };
    const open = []; let checked = 0;
    for (const c of byName.values()) {
      if (c.contextMenu) continue;
      const leaves = [...(c.subcommands || []).map(s => ({ g: null, s })), ...(c.groups || []).flatMap(g => (g.subcommands || []).map(s => ({ g: g.name, s })))];
      const cmdGm = /\(GM|GM only|Admin/i.test(c.description || '');
      for (const { g, s } of (leaves.length ? leaves : [{ g: null, s: null }])) {
        const label = `/${c.name}${g ? ' ' + g : ''}${s ? ' ' + s.name : ''}`;
        if (!cmdGm && !/\(GM|GM only|GM\)|Admin/i.test(`${s?.description || ''}`)) continue;
        if (OPEN_ON_PURPOSE.has(label)) continue;
        checked++;
        const options = { _group: g ?? undefined, _sub: s?.name ?? undefined };
        for (const o of (s ? s.options : c.options) || []) { const v = dummy(o, c.name); if (v != null) options[o.name] = v; }
        const r = await fire({ commandName: c.name, options, userId: plain, member: plainMember }).catch(() => ({ replies: [] }));
        const said = r.replies.map(x => x.content || JSON.stringify(x)).join(' ');
        if (!/❌|⛔|⚠️/.test(said)) open.push(`${label} → ${said.replace(/\s+/g, ' ').slice(0, 80)}`);
      }
    }
    // The NPC sheet is open, but a hidden stat block stays hidden from a player.
    dbHandle.prepare("UPDATE guild_config SET npc_stats_visible=0 WHERE guild_id='G1'").run();
    const sheetR = await fire({ commandName: 'npc', options: { _sub: 'sheet', name: 'Goblin' }, userId: plain, member: plainMember }).catch(() => ({ replies: [] }));
    const sheetSaid = sheetR.replies.map(x => x.content || '').join(' ');
    ok('a player reading an NPC sheet does not see hidden stats', /Stats are the GM/.test(sheetSaid) && !/STR\s+\d/.test(sheetSaid), sheetSaid.slice(0, 120));
    const scrollSub = await fire({ isModal: true, customId: 'scrollwrite', fields: { body: 'By order of the crown' }, userId: plain, member: plainMember }).catch(() => ({ replies: [] }));
    ok('the scroll\'s writing window gates on the submit: a plain player\'s submit is refused', /Only GMs can unfurl props/.test(scrollSub.replies.map(x => x.content || '').join(' ')), JSON.stringify(scrollSub.replies).slice(0, 120));
    guild.members.fetch = realFetch; globalThis.setTimeout = realTimeoutG; console.error = realErrG;
    ok(`every GM-marked leaf refuses a plain player (${checked} checked)`, open.length === 0, open.join('\n        '));
  }

  // ── Every chat shorthand answers ────────────────────────────────────
  {
    const realErrC = console.error; const loggedC = [];
    console.error = (...a) => { loggedC.push(a.map(x => (x && x.stack) ? x.stack.split('\n').slice(0, 2).join(' | ') : String(x)).join(' ')); };
    const bad = [];
    const mk = (text, uid = 'U1') => ({ content: text, author: { id: uid, bot: false }, guild, channel: chan, channelId: chan.id, member: { id: uid, roles: { cache: new Map() }, permissions: { has: () => true } }, attachments: { size: 0, first: () => null }, client,
      reply: async (p) => { replies.push(norm(p)); return { id: nextId() }; } });
    const lines = ['r 1d20+3 perception', 'ra 1d20', 'rd 1d20', '!r', 'r', 'rr', 'rra', 'rrd', '?r 1d20 dc:12', 'h @U2', 'heal @U2', '!hp', 'hp +2', 'hp 5 @U2', 'rerolls', 'srest', 'lrest', 'srest @U2', 'hpfull @U2', 'hphalf @U2', 'gmr 1d20+5 stealth', 'gmrs 1d20', '1d20', '2d6+1', 'str', 'dexa', 'wisd', '?lck', '!roll 3d6'];
    for (const text of lines) {
      replies.length = 0; loggedC.length = 0; const sentBefore = sent.length;
      try { for (const fn of listeners.messageCreate || []) await fn(mk(text)); }
      catch (e) { bad.push(`${text}: THREW ${e.message}`); continue; }
      const threw = loggedC.find(l => /ReferenceError|TypeError|is not a function|Cannot read|is not defined/.test(l));
      if (threw) bad.push(`${text}: ${threw.slice(0, 100)}`);
      else if (!replies.length && sent.length === sentBefore) bad.push(`${text}: SILENT`);
    }
    console.error = realErrC;
    ok(`every chat shorthand answers (${lines.length})`, bad.length === 0, bad.join('\n        '));
  }

  // ── Every scheduled tick runs once; the digest lands as a dated thread ──
  if (dbHandle) {
    const bad = [];
    // The leaf walk above unset most channels (every /config leaf fired with a
    // dummy); bootMend only mends a server that is set up, so point it back at
    // the character forum it made. Then a third boot: the one that seeds.
    const charForum = [...channelsById.values()].find(c => c.name === 'character-pages');
    if (charForum) dbHandle.prepare("UPDATE guild_config SET char_forum=? WHERE guild_id='G1'").run(charForum.id);
    // Two old update posts in gm-quest-log, one of them a player's own message, so the sweep has something to judge.
    const logId = dbHandle.prepare("SELECT quest_log_gm FROM guild_config WHERE guild_id='G1'").get()?.quest_log_gm;
    const logCh = logId ? channelsById.get(logId) : null;
    let oldPost = null, keepPost = null, humanPost = null;
    if (logCh) {
      oldPost = await logCh.send({ content: '📰 **What\'s new**\n\n**2026-09-29**\n· old lines' });
      keepPost = await logCh.send({ content: '🎉 **#001-Bandits again** complete! — a completion summary that must stay' });
      humanPost = await logCh.send({ content: '📰 **What\'s new** — but typed by a person' }); humanPost.author = { id: 'U1' };
    }
    // A Deploy mend thread already in gm-updates, made BEFORE the back-catalogue
    // will be (the seeding boot of 2026-10-11 did exactly this), so the tidy
    // pass has something to put right.
    const gmForumBefore = dbHandle.prepare("SELECT gm_updates_forum, gm_digest_forum FROM guild_config WHERE guild_id='G1'").get() || {};
    const gmForumCh = gmForumBefore.gm_updates_forum ? channelsById.get(gmForumBefore.gm_updates_forum) : null;
    const planted = gmForumCh ? await gmForumCh.threads.create({ name: '[11/10/2026] [WEEK 41] Sunday 11th of October 2026 · Deploy mend', message: { content: '🔧 **Deploy mend**\n\n· planted out of turn' } }) : null;
    const realTimeoutB = globalThis.setTimeout; globalThis.setTimeout = (fn, ms, ...a) => setImmediate(() => fn(...a));
    for (const fn of listeners.clientReady || listeners.ready || []) await fn().catch(e => bad.push('ready: ' + e.message));
    await (lastClient?.mendDone || null);
    globalThis.setTimeout = realTimeoutB;
    {
      const fid = dbHandle.prepare("SELECT gm_updates_forum FROM guild_config WHERE guild_id='G1'").get()?.gm_updates_forum;
      const live = threads.filter(t => t.parentId === fid && !deleted.includes(t.id)).sort((a, b) => Number(a.id) - Number(b.id));
      const keyOf = (t) => { const m = /^\[(\d\d)\/(\d\d)\/(\d{4})\].* · (.+)$/.exec(t.name); return m ? `${m[3]}${m[2]}${m[1]}${m[4] === "What's new" ? 0 : 1}` : null; };
      const keys = live.map(keyOf);
      const ordered = keys.every((k, i) => k && (i === 0 || k >= keys[i - 1]));
      // Build R: gm-updates keeps What's new alone; the boot reports beneath the day's list in gm-daily.
      ok('gm-updates reads in date order after the boot, What\'s new alone — no Deploy mend thread there any more',
        ordered && live.length > 0 && live.every(t => / · What's new$/.test(t.name)), live.map(t => t.name).join(' | '));
      const dailyF = dbHandle.prepare("SELECT gm_daily_forum FROM guild_config WHERE guild_id='G1'").get()?.gm_daily_forum;
      const movedDay = threads.find(t => t.parentId === dailyF && !deleted.includes(t.id) && t.name === planted?.name.replace(/ · Deploy mend$/, ' · Daily'));
      ok('an old Deploy mend thread leaves gm-updates for gm-daily — a thread for its day, its report beneath, the old one deleted',
        !!planted && deleted.includes(planted.id) && !!movedDay && sent.some(x => x.channel === movedDay.id && /planted out of turn/.test(x.content)),
        planted ? `planted ${planted.id} deleted=${deleted.includes(planted.id)} · moved ${movedDay?.name}` : 'no gm-updates forum before the boot');
      const dForum = dbHandle.prepare("SELECT gm_digest_forum, gm_digest_seeded_at FROM guild_config WHERE guild_id='G1'").get() || {};
      const seededDigests = threads.filter(t => t.parentId === dForum.gm_digest_forum && !deleted.includes(t.id));
      ok('the first boot with a digest forum posts this week\'s digest at once', !!dForum.gm_digest_seeded_at && seededDigests.length === 1 && / · Weekly digest$/.test(seededDigests[0].name), `${seededDigests.length} digest thread(s), seeded_at ${dForum.gm_digest_seeded_at}`);
    }
    ok('the forum-opening boot sweeps the bot\'s old update posts out of gm-quest-log and nothing else',
      !!oldPost && deleted.includes(oldPost.id) && !deleted.includes(keepPost.id) && !deleted.includes(humanPost.id),
      `old ${oldPost && deleted.includes(oldPost.id)} · summary kept ${keepPost && !deleted.includes(keepPost.id)} · human kept ${humanPost && !deleted.includes(humanPost.id)}`);
    ok('the sweep is reported in the day\'s Deploy mend, in gm-daily', threads.some(t => / · Daily$/.test(t.name)) && sent.some(x => /^🔧 \*\*Deploy mend\*\*/.test(x.content) && /1 old update post removed from/.test(x.content)));
    dbHandle.prepare("UPDATE guild_config SET gm_digest_at=0 WHERE guild_id='G1'").run();   // a week has passed
    const realErrT = console.error; const loggedT = [];
    console.error = (...a) => { loggedT.push(a.map(String).join(' ')); };
    for (const t of ticks) {
      loggedT.length = 0;
      try { await t.fn(); } catch (e) { bad.push(`tick(${t.ms}ms): THREW ${e.message}`); continue; }
      const threw = loggedT.find(l => /ReferenceError|TypeError|is not a function|Cannot read|is not defined/.test(l));
      if (threw) bad.push(`tick(${t.ms}ms): ${threw.slice(0, 120)}`);
    }
    console.error = realErrT;
    ok(`every scheduled tick runs once (${ticks.length})`, bad.length === 0, bad.join('\n        '));
    const digestForum = dbHandle.prepare("SELECT gm_digest_forum FROM guild_config WHERE guild_id='G1'").get()?.gm_digest_forum;
    const digests = threads.filter(t => t.parentId === digestForum);
    ok('the weekly digest is a dated thread in gm-digest, titled by a Monday — the seeded one and the tick\'s', digests.length === 2 && digests.every(t => /\] Monday \d{1,2}(st|nd|rd|th) of [A-Z][a-z]+ \d{4} · Weekly digest$/.test(t.name)), digests.map(t => t.name).join(' | ') || 'none');
  }

  // ── The three update forums ─────────────────────────────────────────
  // The boot made them from the plan; the first boot with them posts the
  // whole back-catalogue as dated threads; the second boot posted nothing
  // more (the restart-survival pass above ran the ready path twice).
  if (dbHandle) {
    const cfgU = dbHandle.prepare("SELECT updates_forum, gm_updates_forum, gm_digest_forum, updates_seeded_at, changelog_seen FROM guild_config WHERE guild_id='G1'").get() || {};
    ok('the boot makes the updates, gm-updates and gm-digest forums', !!(cfgU.updates_forum && cfgU.gm_updates_forum && cfgU.gm_digest_forum), JSON.stringify(cfgU));
    const entries = [...src.matchAll(/\{ key: '(\d{4}-\d{2}-\d{2})', gm: \[/g)].map(m => m[1]);
    const inForum = (fid) => threads.filter(t => t.parentId === fid && !deleted.includes(t.id));   // the tidy pass re-posts; the old copy is gone
    const DATE_RE = /^\[\d{2}\/\d{2}\/\d{4}\] \[WEEK \d{1,2}\] (Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday) \d{1,2}(st|nd|rd|th) of [A-Z][a-z]+ \d{4} · /;
    // The players' forum also carries the weekly chronicle (2026-10-14); only What's new is counted here.
    const gmAll = inForum(cfgU.gm_updates_forum), plT = inForum(cfgU.updates_forum).filter(t => / \u00b7 What's new$/.test(t.name));
    const gmT = gmAll.filter(t => / · What's new$/.test(t.name));
    const dailyAll = inForum(dbHandle.prepare("SELECT gm_daily_forum FROM guild_config WHERE guild_id='G1'").get()?.gm_daily_forum);
    const today = dailyAll.filter(t => / · Daily$/.test(t.name) && DATE_RE.test(t.name)).sort((a, b) => Number(a.id) - Number(b.id)).pop();
    ok('the deploy mend reports what the boot built beneath the day\'s list, in gm-daily; none is a thread in gm-updates',
      !!today && sent.some(x => x.channel === today.id && /^🔧 \*\*Deploy mend\*\*/.test(x.content)) && !gmAll.some(t => / · Deploy mend$/.test(t.name)),
      `${today?.name} · ${gmAll.filter(t => / · Deploy mend$/.test(t.name)).length} mend thread(s) in gm-updates`);
    ok(`the back-catalogue is seeded once, oldest first, one dated thread per entry (${entries.length} entries)`,
      gmT.length === entries.length && gmT.every(t => DATE_RE.test(t.name)) && !!cfgU.updates_seeded_at && cfgU.changelog_seen === entries[0]
        && gmT.map(t => t.name.slice(1, 11)).join(',') === [...entries].reverse().map(k => k.split('-').reverse().join('/')).join(','),
      `gm threads ${gmT.length}: ${gmT.map(t => t.name).join(' | ')}`);
    ok('player entries go to the players\' forum, dated the same way', plT.length > 0 && plT.length <= entries.length && plT.every(t => DATE_RE.test(t.name)), plT.map(t => t.name).join(' | '));
    {
      // Nothing of the kind remains in gm-quest-log: whatever is there was swept (the seeded old post), nothing new was posted.
      const qlog = dbHandle.prepare("SELECT quest_log_gm FROM guild_config WHERE guild_id='G1'").get()?.quest_log_gm;
      const stray = sent.filter(x => x.channel === qlog && /What's new|Deploy mend|Weekly digest/.test(x.content) && x.msg.author?.id === 'BOT' && !deleted.includes(x.msg.id));
      ok('no What\'s new, Deploy mend or Weekly digest remains in gm-quest-log', stray.length === 0, stray.map(x => x.content.slice(0, 60)).join(' | '));
    }
  }

  // ── The clean slate: a fourth boot re-posts What's new with the detail beneath ──
  if (dbHandle) {
    const bad = [];
    const cfgR = dbHandle.prepare("SELECT gm_updates_forum, updates_forum FROM guild_config WHERE guild_id='G1'").get() || {};
    const gmForum = cfgR.gm_updates_forum ? channelsById.get(cfgR.gm_updates_forum) : null;
    const live = (fid) => threads.filter(t => t.parentId === fid && !deleted.includes(t.id));
    const msgsOf = (t) => sent.filter(x => x.channel === t.id && !deleted.includes(x.msg.id)).map(x => x.content);
    // Every What's new thread already carries the detail: a seeding boot posts the new shape from the start.
    const whatsNew = live(cfgR.gm_updates_forum).filter(t => / · What's new$/.test(t.name));
    const entries = [...src.matchAll(/\{ key: '(\d{4}-\d{2}-\d{2})', gm: \[/g)].map(m => m[1]);
    const gmEntryCount = (() => { const i = src.indexOf('const CHANGELOG = ['); const j = src.indexOf('\n];', i); return (src.slice(i, j).match(/\{ line: /g) || []).length; })();
    const detailed = whatsNew.filter(t => msgsOf(t).some(c => c.startsWith('**In detail**')));
    const bulletsMatch = whatsNew.every(t => { const ms = msgsOf(t); const bullets = (ms[0] || '').split('\n').filter(l => l.startsWith('· ')); const detail = ms.slice(1).join('\n'); return bullets.every(b => detail.includes(b)) && (detail.match(/^> /gm) || []).length >= bullets.length; });
    ok(`every GM What's new thread carries In detail beneath the bullets — each bullet repeated, a quoted paragraph under it (${gmEntryCount} entries)`,
      whatsNew.length === entries.length && detailed.length === whatsNew.length && bulletsMatch && gmEntryCount >= 25,
      `${whatsNew.length} threads, ${detailed.length} detailed, bullets ${bulletsMatch}, ${gmEntryCount} entry lines`);
    // A server seeded in the old shape: an old-form What's new thread (one archived, as a week-old one would be),
    // the re-seed marker unset. The fourth boot removes them and posts the catalogue again.
    const before = live(cfgR.gm_updates_forum).map(t => t.id);
    let oldA = null, oldB = null;
    if (gmForum) {
      oldA = await gmForum.threads.create({ name: '[25/09/2026] [WEEK 39] Friday 25th of September 2026 · What\'s new', message: { content: '📰 **What\'s new for GMs**\n\n· old shape, no detail' } });
      oldB = await gmForum.threads.create({ name: '[29/09/2026] [WEEK 40] Tuesday 29th of September 2026 · What\'s new', message: { content: '📰 **What\'s new for GMs**\n\n· old shape, archived' } });
      oldB.archived = true;
    }
    dbHandle.prepare("UPDATE guild_config SET gm_updates_reseeded_at=NULL WHERE guild_id='G1'").run();
    const realTimeoutR = globalThis.setTimeout; globalThis.setTimeout = (fn, ms, ...a) => setImmediate(() => fn(...a));
    for (const fn of listeners.clientReady || listeners.ready || []) await fn().catch(e => bad.push('ready: ' + e.message));
    await (lastClient?.mendDone || null);
    globalThis.setTimeout = realTimeoutR;
    const afterR = dbHandle.prepare("SELECT gm_updates_reseeded_at, changelog_seen FROM guild_config WHERE guild_id='G1'").get() || {};
    const nowNew = live(cfgR.gm_updates_forum).filter(t => / · What's new$/.test(t.name));
    const oldGone = !!oldA && !!oldB && deleted.includes(oldA.id) && deleted.includes(oldB.id) && before.filter(id => threads.find(t => t.id === id && / · What's new$/.test(t.name))).every(id => deleted.includes(id));
    const allNew = nowNew.every(t => !before.includes(t.id) && t.id !== oldA?.id && t.id !== oldB?.id);
    ok('the clean slate: old-shape What\'s new threads, archived ones included, are removed and the catalogue posted again, oldest first, detail beneath',
      bad.length === 0 && oldGone && allNew && nowNew.length === entries.length && nowNew.every(t => msgsOf(t).some(c => c.startsWith('**In detail**')))
        && nowNew.sort((a, b) => Number(a.id) - Number(b.id)).map(t => t.name.slice(1, 11)).join(',') === [...entries].reverse().map(k => k.split('-').reverse().join('/')).join(',')
        && !!afterR.gm_updates_reseeded_at && afterR.changelog_seen === entries[0],
      `${bad.join(' | ')} old gone ${oldGone} · all new ${allNew} · ${nowNew.length}/${entries.length} · marker ${afterR.gm_updates_reseeded_at}`);
    const plThreads = live(cfgR.updates_forum).filter(t => / · What's new$/.test(t.name));
    ok('the players\' forum is untouched by the clean slate — no thread removed, none posted twice',
      plThreads.length > 0 && plThreads.every(t => before.includes(t.id) || t.parentId !== cfgR.gm_updates_forum) && new Set(plThreads.map(t => t.name)).size === plThreads.length,
      plThreads.map(t => t.name).join(' | '));
    const dailyR = dbHandle.prepare("SELECT gm_daily_forum FROM guild_config WHERE guild_id='G1'").get()?.gm_daily_forum;
    const mendR = sent.filter(x => live(dailyR).some(t => t.id === x.channel) && /^🔧 \*\*Deploy mend\*\*/.test(x.content) && !deleted.includes(x.msg.id)).pop();
    ok('the reseed boot\'s Deploy mend, beneath the day\'s list in gm-daily, reports the clean slate',
      !!mendR && /What.s new thread\(s\) removed and the catalogue re-posted/.test(mendR.content) && !live(cfgR.gm_updates_forum).some(t => / · Deploy mend$/.test(t.name)),
      mendR ? mendR.content.slice(0, 160) : 'no Deploy mend in gm-daily');
  }

  // ── An entry that grew after its thread was posted (two pushes in a day) ──
  // The newest entry's threads are made to look older than the entry: the
  // GM one loses its last bullet in the starter and its ledger row (as a
  // thread from before the ledger would); the players' one loses a bullet
  // too but has a GM's reply in it. A fifth boot re-posts the first whole
  // and appends beneath the second.
  if (dbHandle) {
    const bad = [];
    const cfgG = dbHandle.prepare("SELECT gm_updates_forum, updates_forum FROM guild_config WHERE guild_id='G1'").get() || {};
    const live = (fid) => threads.filter(t => t.parentId === fid && !deleted.includes(t.id));
    const msgsOf = (t) => sent.filter(x => x.channel === t.id && !deleted.includes(x.msg.id)).map(x => x.msg);
    const newest = [...src.matchAll(/\{ key: '(\d{4}-\d{2}-\d{2})', gm: \[/g)].map(m => m[1]).sort().pop();
    const title = (fid) => live(fid).find(t => t.name.startsWith(`[${newest.split('-').reverse().join('/')}]`) && / · What's new$/.test(t.name));
    const gmT = title(cfgG.gm_updates_forum), plT = title(cfgG.updates_forum);
    const dropLast = (t) => { const starter = msgsOf(t)[0]; const ls = starter.content.split('\n'); const last = ls.filter(l => l.startsWith('· ')).pop(); starter.content = ls.filter(l => l !== last).join('\n'); return last; };
    const gmLost = gmT ? dropLast(gmT) : null;
    dbHandle.prepare("DELETE FROM changelog_posted WHERE guild_id='G1' AND key=? AND audience='gm'").run(newest);
    const plLost = plT ? dropLast(plT) : null;
    const plRow = plT ? dbHandle.prepare("SELECT lines FROM changelog_posted WHERE guild_id='G1' AND key=? AND audience='player'").get(newest) : null;
    if (plT && plRow) dbHandle.prepare("UPDATE changelog_posted SET lines=? WHERE guild_id='G1' AND key=? AND audience='player'").run(JSON.stringify(JSON.parse(plRow.lines).filter(l => l !== plLost.slice(2))), newest);
    let human = null;
    if (plT) { human = await plT.send('thanks for this'); human.author = { id: 'U1' }; }
    const dailyG = dbHandle.prepare("SELECT gm_daily_forum FROM guild_config WHERE guild_id='G1'").get()?.gm_daily_forum;
    const mendsIn = () => sent.filter(x => live(dailyG).some(t => t.id === x.channel) && /^🔧 \*\*Deploy mend\*\*/.test(x.content) && !deleted.includes(x.msg.id));
    const beforeMends = mendsIn().length;
    const realTimeoutG = globalThis.setTimeout; globalThis.setTimeout = (fn, ms, ...a) => setImmediate(() => fn(...a));
    for (const fn of listeners.clientReady || listeners.ready || []) await fn().catch(e => bad.push('ready: ' + e.message));
    await (lastClient?.mendDone || null);
    globalThis.setTimeout = realTimeoutG;
    const gmNow = title(cfgG.gm_updates_forum);
    const gmRow = dbHandle.prepare("SELECT thread_id, lines FROM changelog_posted WHERE guild_id='G1' AND key=? AND audience='gm'").get(newest);
    const mendsNow = mendsIn();
    const mendText = mendsNow.length ? mendsNow[mendsNow.length - 1].content : '';
    ok('a GM What\'s new thread that lacks a line the entry now has (and no ledger row) is deleted and posted again whole, the ledger written, the Deploy mend saying so',
      bad.length === 0 && !!gmT && !!gmLost && deleted.includes(gmT.id) && !!gmNow && gmNow.id !== gmT.id
        && msgsOf(gmNow).some(m => m.content.includes(gmLost)) && msgsOf(gmNow).some(m => m.content.startsWith('**In detail**'))
        && gmRow?.thread_id === gmNow.id && JSON.parse(gmRow?.lines || '[]').includes(gmLost.slice(2))
        && new RegExp(`What.s new ${newest.slice(8, 10)}/${newest.slice(5, 7)} re-posted with 1 new line\\(s\\)`).test(mendText),
      `${bad.join(' | ')} lost "${(gmLost || '').slice(0, 50)}" · old deleted ${gmT && deleted.includes(gmT.id)} · new ${gmNow?.id} · row ${gmRow?.thread_id} · mend: ${mendText.slice(0, 200)}`);
    const plNow = title(cfgG.updates_forum);
    const plMsgs = plT ? msgsOf(plT) : [];
    ok('a players\' thread someone has written in stays and gains "Added since this was posted" with the missing line',
      !!plT && !!plLost && !deleted.includes(plT.id) && plNow?.id === plT.id && !deleted.includes(human?.id)
        && plMsgs.some(m => m.content.startsWith('**Added since this was posted**') && m.content.includes(plLost))
        && /gained 1 line\(s\) beneath/.test(mendText),
      `kept ${plT && !deleted.includes(plT.id)} · ${plMsgs.map(m => m.content.slice(0, 40)).join(' | ')}`);
    ok('the Deploy mend of a boot that grew nothing says nothing about What\'s new',
      mendsNow.length === beforeMends + 1 && !/re-posted with 0 new|gained 0 line/.test(mendText), `${mendsNow.length} mends (was ${beforeMends})`);
  }

  // ── A target settles itself on a natural 20 or 1; anything else is the GM's call ──
  // Since 2026-10-13 a press opens the roleplay form and the form strikes;
  // nothing named is a d20 with every stat a button; stat: lists as few or
  // as many as the GM likes; a verdict opens the What-happens form,
  // prefilled with the flavour set at creation; a fail brings the card back
  // with a counter.
  if (dbHandle) {
    const realRandom = Math.random;
    const plant = async (name, opts = { stat: 'str', dc: 12 }) => {
      await fire({ commandName: 'target', options: { _sub: 'create', name, ...opts }, userId: 'U1' });
      return dbHandle.prepare("SELECT * FROM temp_targets WHERE guild_id='G1' AND name=? ORDER BY at DESC").get(name);
    };
    const rowOf = (t) => dbHandle.prepare("SELECT * FROM temp_targets WHERE guild_id='G1' AND message_id=?").get(t.message_id);
    const cardOf = (t) => sentById.get(rowOf(t)?.card_id || t.card_id || t.message_id);
    const labelsOf = (m) => (m?.components || []).flatMap(row => ((row._d || row).components || []).map(b => (b._d || b).label || ''));
    const idsOf = (m) => (m?.components || []).flatMap(row => ((row._d || row).components || []).map(b => (b._d || b).customId || ''));
    // Press a button on the live card, fill the form, read what came of it.
    const strike = async (t, die, { stat = null, action = '', speech = '', userId = 'U2' } = {}) => {
      const card = cardOf(t);
      const press = await fire({ isButton: true, customId: stat ? `tgtatk:${stat}` : (idsOf(card)[0] || 'tgtatk'), message: card, userId }).catch(e => ({ replies: [{ content: 'THREW ' + e.message }] }));
      const modalId = press.replies.find(x => x.modal)?.modal;
      if (!modalId) return { said: press.replies.map(x => x.content || '').join(' '), modal: null, asked: false, dead: null, buttons: [] };
      Math.random = () => die;                      // rollDie = floor(r * sides) + 1
      const before = sent.length;
      const r = await fire({ isModal: true, fromMessage: true, customId: modalId, fields: { action, speech }, message: card, userId }).catch(e => ({ replies: [{ content: 'THREW ' + e.message }] }));
      Math.random = realRandom;
      const said = r.replies.map(x => x.content || '').join(' ');
      const asked = sent.slice(before).some(x => /Your call:/.test(x.content));
      const row = rowOf(t);
      return { said, modal: modalId, asked, dead: row?.dead, hits: row?.hits, cardId: row?.card_id, buttons: sent.slice(before).flatMap(x => labelsOf(x.msg)), verdictIds: sent.slice(before).flatMap(x => idsOf(x.msg)), prompt: sent.slice(before).find(x => /Your call:/.test(x.content))?.msg };
    };
    // The GM's call: press a verdict, fill (or leave) the What-happens form.
    const call = async (strikeR, fell, what = undefined) => {
      const id = strikeR?.verdictIds.find(x => new RegExp(`^tgtdie:.*:${fell ? 1 : 0}$`).test(x));
      if (!id) return null;
      const press = await fire({ isButton: true, customId: id, message: strikeR.prompt, userId: 'U1' }).catch(e => ({ replies: [{ content: 'THREW ' + e.message }] }));
      const modalId = press.replies.find(x => x.modal)?.modal;
      const prefill = press.replies.find(x => x.modal)?.modalFields?.what;
      if (!modalId) return { press, modal: null };
      const before = sent.length;
      // A real client submits the prefilled text unless the GM changes it: undefined = sent as is, '' = cleared.
      const r = await fire({ isModal: true, fromMessage: true, customId: modalId, fields: { what: what === undefined ? (prefill || '') : what }, message: strikeR.prompt, userId: 'U1' }).catch(e => ({ replies: [{ content: 'THREW ' + e.message }] }));
      return { press, modal: modalId, prefill, replies: r.replies, posted: sent.slice(before).map(x => x.content) };
    };
    if (!dbHandle.prepare("SELECT 1 FROM characters WHERE guild_id='G1' AND user_id='U2'").get())
      await fire({ commandName: 'char', options: { _sub: 'create', str: 3, con: 3, dex: 3, wis: 3, lck: 3 }, userId: 'U2' });
    const d20 = await plant('Probe door twenty', { stat: 'str', dc: 12, success_flavour: 'The door bursts inward.' });
    const r20 = d20 ? await strike(d20, 0.9999, { action: 'kicks the door', speech: 'Open, damn you' }) : null;
    ok('a press opens the action/speech form; the form strikes with the words above the roll',
      !!r20 && /^tgtrp:/.test(r20.modal || '') && /\*kicks the door\*/.test(r20.said) && /\u201COpen, damn you\u201D/.test(r20.said) && /with \*\*STR\*\*/.test(r20.said),
      r20 ? `modal ${r20.modal} · ${r20.said.slice(0, 120)}` : 'no target planted');
    ok('a natural 20 passes on its own — "Roll critically succeeds", the success flavour posted with it, the target beaten, the GM not asked',
      !!r20 && /Roll critically succeeds/.test(r20.said) && /\*The door bursts inward\.\*/.test(r20.said) && !r20.asked && r20.dead === 1,
      r20 ? `said ${r20.said.slice(0, 160)} · asked ${r20.asked} · dead ${r20.dead}` : 'no target planted');
    const d1 = await plant('Probe door one', { stat: 'str', dc: 12, fail_flavour: 'Not so much as a groan.' });
    const r1 = d1 ? await strike(d1, 0) : null;
    const d1row = d1 ? rowOf(d1) : null;
    ok('a natural 1 fails on its own — "Roll critically fails", the fail flavour with it — and the card comes back below with its buttons and a counter',
      !!r1 && /Roll critically fails/.test(r1.said) && /\*Not so much as a groan\.\*/.test(r1.said) && !r1.asked && r1.dead === 0
        && !!d1row?.card_id && d1row.card_id !== d1.message_id && idsOf(sentById.get(d1row.card_id)).length === 1
        && /Reposted 1\u00d7/.test(sentById.get(d1row.card_id)?.content || '') && /1 swing so far/.test(sentById.get(d1row.card_id)?.content || '')
        && (sentById.get(d1.message_id)?.components || []).length === 0 && /continues below/.test(sentById.get(d1.message_id)?.content || ''),
      r1 ? `said ${r1.said.slice(0, 120)} · dead ${r1.dead} · card ${d1.message_id}→${d1row?.card_id} · ${(sentById.get(d1row?.card_id)?.content || '').slice(0, 120)}` : 'no target planted');
    const strU2 = dbHandle.prepare("SELECT str FROM characters WHERE guild_id='G1' AND user_id='U2'").get()?.str ?? 0;
    const midTotal = 11 + strU2;   // a die of 11 plus the stat: meets DC 12 only with the real total, never with NaN
    const dMid = await plant('Probe door middling', { stat: 'str', dc: Math.min(12, midTotal), success_flavour: 'It gives.', fail_flavour: 'It holds.' });
    const rMid = dMid ? await strike(dMid, 0.5) : null;
    ok('a roll that meets the DC says "The roll succeeds" and asks the GM with the number and the swing \u2014 never NaN \u2014 with the two verdict buttons',
      !!rMid && rMid.asked && rMid.dead === 0 && /\u2705 \*\*The roll succeeds\.\*\*/.test(rMid.said) && !/telling blow|glances off|NaN/.test(rMid.said)
        && new RegExp(`for \\*\\*${midTotal}\\*\\* vs DC ${Math.min(12, midTotal)} \\(swing 1\\)\\. Your call:`).test(rMid.prompt?.content || '')
        && rMid.buttons.some(l => /The player passes the check/.test(l)) && rMid.buttons.some(l => /The player fails the check/.test(l)),
      rMid ? `asked ${rMid.asked} · ${rMid.said.slice(0, 80)} · ${(rMid.prompt?.content || '').slice(0, 80)} · buttons ${rMid.buttons.join(' | ')}` : 'no target planted');
    // The GM calls a fail: the form opens prefilled with the fail flavour; sent as is → the verdict line, the words, the card again.
    const failCall = rMid ? await call(rMid, false, 'It holds. Dust falls.') : null;
    const midRow = dMid ? rowOf(dMid) : null;
    ok('the GM\'s fail opens the What-happens form prefilled with the fail flavour; submit posts "Roll fails" with the words under it and brings the card back',
      !!failCall && /^tgtnar:.*:0$/.test(failCall.modal || '') && failCall.prefill === 'It holds.'
        && failCall.replies.some(r => /The player fails the check \\?\u2014? ?Roll fails\./.test(r.content || '') || /Roll fails\./.test(r.content || ''))
        && failCall.replies.some(r => /\*It holds\. Dust falls\.\*/.test(r.content || ''))
        && !!midRow && midRow.card_id !== dMid.message_id && midRow.dead === 0 && /Reposted 1\u00d7/.test(sentById.get(midRow.card_id)?.content || ''),
      `${failCall?.modal} · prefill ${JSON.stringify(failCall?.prefill)} · ${JSON.stringify(failCall?.replies).slice(0, 160)} · card ${dMid?.message_id}→${midRow?.card_id}`);
    const again = midRow ? await strike(midRow, 0.5) : null;
    ok('the next swing lands on the new card, hits carried, the prompt naming swing 2', !!again && again.asked && again.hits === 2 && /\(swing 2\)/.test(again.prompt?.content || ''), `asked ${again?.asked} hits ${again?.hits} · ${(again?.prompt?.content || '').slice(0, 80)}`);
    // The GM calls a pass with the form left blank: the bare verdict, the target beaten.
    const passCall = again ? await call(again, true, '') : null;
    const midRow2 = dMid ? rowOf(dMid) : null;
    ok('the GM\'s pass with the form cleared still posts "Roll succeeds", nothing under it, and beats the target',
      !!passCall && /^tgtnar:.*:1$/.test(passCall.modal || '') && passCall.prefill === 'It gives.' && passCall.replies.some(r => /Roll succeeds\./.test(r.content || '') && !/\*It gives\.\*/.test(r.content || '')) && midRow2?.dead === 1
        && /beaten after 2 hits/.test(sentById.get(midRow2.card_id)?.content || ''),
      `${passCall?.modal} · ${JSON.stringify(passCall?.replies).slice(0, 120)} · dead ${midRow2?.dead} · ${(sentById.get(midRow2?.card_id)?.content || '').slice(0, 60)}`);
    // Nothing named: a d20, every stat a button, no DC — the GM calls each blow.
    const dAny = await plant('Probe door bare', {});
    const anyCard = dAny ? cardOf(dAny) : null;
    const anyIds = idsOf(anyCard);
    ok('/target create with nothing but a name posts a d20 target with the five stat buttons and no DC',
      !!dAny && dAny.dc === null && dAny.stat === null && dAny.dice === null && anyIds.join(',') === 'tgtatk:str,tgtatk:con,tgtatk:dex,tgtatk:wis,tgtatk:lck'
        && /any stat/.test(anyCard?.content || '') && /the GM calling each blow/.test(anyCard?.content || ''),
      dAny ? `dc ${dAny.dc} stat ${dAny.stat} dice ${dAny.dice} · ${anyIds.join(',')} · ${(anyCard?.content || '').slice(0, 80)}` : 'no target planted');
    const rDex = dAny ? await strike(dAny, 0.5, { stat: 'dex' }) : null;
    ok('pressing a stat button swings with that stat, and with no DC the GM is asked',
      !!rDex && /with \*\*DEX\*\*/.test(rDex.said) && rDex.asked && !/The roll (succeeds|fails)/.test(rDex.said),
      rDex ? `${rDex.said.slice(0, 100)} · asked ${rDex.asked}` : 'no target planted');
    // A listed set: as few or as many as the GM likes, Flat d20 among them, in the order typed.
    const dTwo = await plant('Probe door two', { stat: 'Flat d20, STR, dex', dc: 10 });
    const twoCard = dTwo ? cardOf(dTwo) : null;
    ok('stat: lists stats — "Flat d20, STR, dex" gives three buttons in that order, the card naming them',
      !!dTwo && dTwo.stat === 'x,str,dex' && idsOf(twoCard).join(',') === 'tgtatk:x,tgtatk:str,tgtatk:dex' && /a flat d20\*\*, \*\*STR\*\* or \*\*DEX/.test(twoCard?.content || ''),
      `stat ${dTwo?.stat} · ${idsOf(twoCard).join(',')} · ${(twoCard?.content || '').slice(0, 100)}`);
    const rFlat = dTwo ? await strike(dTwo, 0.5, { stat: 'x' }) : null;
    ok('the flat button rolls a bare d20', !!rFlat && /with a flat d20/.test(rFlat.said), rFlat?.said.slice(0, 80));
    const acT = await fire({ commandName: 'target', isAutocomplete: true, options: { _sub: 'create', _focused: 'stat', _focusedValue: 'Flat d20, s' } });
    const acTc = acT.replies.find(r => r.autocomplete)?.autocomplete || [];
    ok('stat: autocompletes item by item, Flat d20 first in the full list', acTc.some(c => c.value === 'Flat d20, STR') && !acTc.some(c => /Flat d20, Flat/.test(c.value)),
      JSON.stringify(acTc).slice(0, 120));
    const acT0 = await fire({ commandName: 'target', isAutocomplete: true, options: { _sub: 'create', _focused: 'stat', _focusedValue: '' } });
    const acT0c = acT0.replies.find(r => r.autocomplete)?.autocomplete || [];
    ok('an empty stat: offers Flat d20 then the five stats', acT0c.map(c => c.value).join('|') === 'Flat d20|STR|CON|DEX|WIS|LCK', acT0c.map(c => c.value).join('|'));
    const bad = await fire({ commandName: 'target', options: { _sub: 'create', name: 'Probe door bad', stat: 'str, charisma' }, userId: 'U1' });
    ok('a word that is not a stat is refused with the list', /Stats I know/.test(JSON.stringify(bad.replies)), JSON.stringify(bad.replies).slice(0, 100));
    const dDice = await plant('Probe door dice', { dice: '2d6+1' });
    const diceCard = dDice ? cardOf(dDice) : null;
    ok('dice named: one attack button, the roll is the dice', !!dDice && idsOf(diceCard).join(',') === 'tgtatk' && /\*\*2d6\+1\*\*/.test(diceCard?.content || ''), idsOf(diceCard).join(','));
    // hp: with a DC the die decides every blow — a pass takes one off, no call; it falls at 0 (T, 2026-10-14).
    const dHp = await plant('Probe door hp', { stat: 'str', dc: 10, hp: 2 });
    const h1 = dHp ? await strike(dHp, 0.5) : null;
    const hpRow1 = dHp ? rowOf(dHp) : null;
    ok('an hp target with a DC: a pass takes one off with no call, and the card says how many are left',
      !!h1 && !h1.asked && hpRow1?.hp_left === 1 && hpRow1?.dead === 0 && /1 of 2 left/.test(h1.said) && /\*\*1 of 2\*\* left/.test(cardOf(dHp)?.content || ''),
      `asked ${h1?.asked} · left ${hpRow1?.hp_left} · ${h1?.said.replace(/\s+/g, ' ').slice(0, 120)} · card ${(cardOf(dHp)?.content || '').slice(0, 80)}`);
    const h2 = dHp ? await strike(dHp, 0.5) : null;
    const hpRow2 = dHp ? rowOf(dHp) : null;
    ok('the last hit beats it', !!h2 && !h2.asked && hpRow2?.dead === 1 && /falls/.test(h2.said) && /beaten after 2 hits/.test(cardOf(dHp)?.content || ''), `dead ${hpRow2?.dead} · ${h2?.said.replace(/\s+/g, ' ').slice(0, 100)}`);
    // hp: with no DC each pass you call takes one off.
    const dHpCall = await plant('Probe door hp call', { stat: 'str', hp: 2 });
    const hc1 = dHpCall ? await strike(dHpCall, 0.5) : null;
    const hcCall = hc1 ? await call(hc1, true, '') : null;
    const hcRow = dHpCall ? rowOf(dHpCall) : null;
    ok('an hp target with no DC: your pass takes one off and says what is left; the target stands', !!hc1 && hc1.asked && !!hcCall?.modal && hcRow?.hp_left === 1 && hcRow?.dead === 0 && hcCall.replies.some(r => /1 of 2\*\* left/.test(r.content || '')), `${JSON.stringify(hcCall?.replies).slice(0, 120)} · left ${hcRow?.hp_left}`);
    // The list offers a 🪦 button per standing target; pressing retires it.
    const lst = await fire({ commandName: 'target', options: { _sub: 'list' }, userId: 'U1' });
    const retireIds = (lst.replies[0]?.components || []).flatMap(row => ((row._d || row).components || []).map(b => (b._d || b).customId || ''));
    const retireMine = retireIds.find(id => id === `tgtretire:${dHpCall.message_id}`);
    const ret = retireMine ? await fire({ isButton: true, customId: retireMine, message: lst.replies[0], userId: 'U1' }) : null;
    const retRow = dHpCall ? rowOf(dHpCall) : null;
    ok('/target list carries a 🪦 button per standing target and pressing it retires the target', !!retireMine && retRow?.dead === 1 && /retired/.test(JSON.stringify(ret?.replies)) && /retired by the GM/.test(cardOf(dHpCall)?.content || ''), `${retireIds.length} button(s) · ${JSON.stringify(ret?.replies).slice(0, 80)}`);
    // write:true opens the box; its submit makes the target with the words.
    const wr = await fire({ commandName: 'target', options: { _sub: 'create', name: 'Probe door written', dc: 11, write: true }, userId: 'U1' });
    const wrModal = wr.replies.find(x => x.modal)?.modal;
    const wr2 = wrModal ? await fire({ isModal: true, customId: wrModal, fields: { scene: 'A door, iron-banded.', success: 'It gives.', fail: 'It holds.' }, userId: 'U1' }) : null;
    const wrRow = dbHandle.prepare("SELECT * FROM temp_targets WHERE guild_id='G1' AND name='Probe door written'").get();
    ok('write:true opens a box for the scene and the two flavours; the submit plants the target with them', /^tgtwrite:/.test(wrModal || '') && !!wrRow && wrRow.reason === 'A door, iron-banded.' && wrRow.success_text === 'It gives.' && wrRow.fail_text === 'It holds.' && wrRow.dc === 11 && /A door, iron-banded\./.test(cardOf(wrRow)?.content || ''), `${wrModal} · ${JSON.stringify(wrRow || {}).slice(0, 120)}`);
    // A bare `d20` passed the creation check and failed every press (T, 2026-10-14: "That expression no longer reads").
    const dBare = await plant('Probe door d20', { dice: 'd20', dc: 10 });
    const rBare = dBare ? await strike(dBare, 0.5) : null;
    ok('dice:d20 with no count rolls as one die', !!rBare && /with \*\*d20\*\*/.test(rBare.said) && /= \*\*11\*\*/.test(rBare.said) && !/no longer reads/.test(rBare.said) && rBare.asked, rBare?.said.slice(0, 100));
    // The same NaN bit the planted stat button and the group check: an 11 + 3 against DC 10 must pass.
    const sentBeforeBtn = sent.length;
    await fire({ commandName: 'button', options: { _sub: 'roll', stat: 'str', dc: 10 }, userId: 'U1' });
    const planted = sent.slice(sentBeforeBtn).map(x => x.msg).find(m => idsOf(m).some(id => /^btnchk:/.test(id)));
    Math.random = () => 0.5;
    const pressed = planted ? await fire({ isButton: true, customId: idsOf(planted)[0], message: planted, userId: 'U2' }).catch(e => ({ replies: [{ content: 'THREW ' + e.message }] })) : null;
    Math.random = realRandom;
    let pressedSaid = pressed ? pressed.replies.map(x => x.content || '').join(' ') : '';
    // Build U: a presser with a reroll token waits on Reroll or Keep; Keep lands it.
    const keepPlanted = pressed ? pressed.replies.flatMap(r => (r.components || []).flatMap(row => ((row._d || row).components || []).map(b => (b._d || b).customId || ''))).find(id => /^rhold:keep:/.test(id)) : null;
    if (keepPlanted) { const kp = await fire({ isButton: true, customId: keepPlanted, message: pressed.replies[0], userId: 'U2' }); pressedSaid += ' ' + kp.replies.map(x => x.content || '').join(' '); }
    ok('a planted stat button: a die of 11 plus the stat against DC 10 is "Passed", not a NaN fail', !!planted && /\*\*Passed\.\*\*/.test(pressedSaid) && !/NaN/.test(pressedSaid), pressedSaid.slice(0, 120) || 'no planted button');
    const sentBeforeGrp = sent.length;
    await fire({ commandName: 'button', options: { _sub: 'group', stat: 'str', dc: 10, reason: 'Probe ford' }, userId: 'U1' });
    const grpMsg = sent.slice(sentBeforeGrp).map(x => x.msg).find(m => idsOf(m).includes('grproll'));
    Math.random = () => 0.5;
    const grpPress = grpMsg ? await fire({ isButton: true, customId: 'grproll', message: grpMsg, userId: 'U2' }).catch(e => ({ replies: [{ content: 'THREW ' + e.message }] })) : null;
    Math.random = realRandom;
    const grpRow = grpMsg ? dbHandle.prepare("SELECT total, passed FROM group_check_rolls WHERE guild_id='G1' AND message_id=? AND user_id='U2'").get(grpMsg.id) : null;
    ok('a group check: a die of 11 plus the stat against DC 10 is stored as a pass with its total, not NaN', !!grpPress && grpRow?.total === midTotal && grpRow?.passed === 1, `row ${JSON.stringify(grpRow)} expected ${midTotal} · ${JSON.stringify(grpPress?.replies).slice(0, 80)}`);
    // secret: the prompt goes to the checks shelf, the players get their own line with the words.
    const chk = new FakeChannel(nextId(), 0, 'gm-checks', guild); channelsById.set(chk.id, chk);
    dbHandle.prepare("INSERT INTO guild_config (guild_id, roll_audit_channel_id) VALUES ('G1', ?) ON CONFLICT(guild_id) DO UPDATE SET roll_audit_channel_id=excluded.roll_audit_channel_id").run(chk.id);
    const dSec = await plant('Probe door secret', { stat: 'str', dc: 12, secret: true, success_flavour: 'The lock clicks.' });
    const rSec = dSec ? await strike(dSec, 0.5) : null;
    const secPrompt = sent.slice().reverse().find(x => /Probe door secret.*Your call:/.test(x.content));
    const secCall = rSec ? await call({ ...rSec, prompt: secPrompt?.msg, verdictIds: idsOf(secPrompt?.msg) }, true) : null;
    const playersLine = sent.slice().reverse().find(x => x.channel === 'C1' && /^\u2705 \*\*Roll succeeds\.\*\*/.test(x.content));
    ok('secret: the prompt leaves the channel and the players still get "Roll succeeds" with the words in theirs',
      !!rSec && !!secPrompt && secPrompt.channel !== 'C1' && !sent.some(x => x.channel === 'C1' && /Probe door secret.*Your call:/.test(x.content))
        && !!secCall?.modal && secCall.prefill === 'The lock clicks.' && !!playersLine && /\*The lock clicks\.\*/.test(playersLine.content),
      `asked-here ${rSec?.asked} · prompt in ${secPrompt?.channel} · modal ${secCall?.modal} · ${playersLine?.content?.slice(0, 80)}`);
  }

  // ── One NPC, one page ───────────────────────────────────────────────
  // T's screenshot (2026-10-13): every NPC page twice, sixteen minutes old —
  // two boot tasks writing the forum at once, and a page whose row was lost
  // being made again. Three guards: one writer per page at a time, adoption
  // of the thread already bearing the name, and the mend folding copies back.
  if (dbHandle) {
    let npcForum = [...channelsById.values()].find(c => c.type === 15 && c.name === 'npc-character-sheets');
    if (!npcForum) { npcForum = new FakeChannel(nextId(), 15, 'npc-character-sheets', guild); channelsById.set(npcForum.id, npcForum); }
    dbHandle.prepare("UPDATE guild_config SET npc_forum=? WHERE guild_id='G1'").run(npcForum.id);
    const NAME = 'Probe Hollow';
    dbHandle.prepare("INSERT OR REPLACE INTO npcs (guild_id, name, str, con, dex, wis, lck, hp_current) VALUES ('G1', ?, 3, 3, 3, 3, 3, 7)").run(NAME);
    dbHandle.prepare("DELETE FROM npc_pages WHERE guild_id='G1' AND name=?").run(NAME);
    const pages = () => threads.filter(t => t.parentId === npcForum.id && !deleted.includes(t.id) && t.name === NAME);
    const rowOf = () => dbHandle.prepare("SELECT thread_id, message_id FROM npc_pages WHERE guild_id='G1' AND name=?").get(NAME);
    const sync = () => fire({ commandName: 'npc', options: { _group: 'manage', _sub: 'sync', name: NAME }, userId: 'U1' }).catch(() => null);
    const realTimeoutN = globalThis.setTimeout; globalThis.setTimeout = (fn, ms, ...a) => setImmediate(() => fn(...a));
    const realErrN = console.error; const loggedN = []; console.error = (...a) => { loggedN.push(a.map(String).join(' ')); };
    await Promise.all([sync(), sync()]);
    ok('two writers making one NPC\'s page at once make one thread, not two', pages().length === 1 && rowOf()?.thread_id === pages()[0]?.id, `${pages().length} page(s) · row ${rowOf()?.thread_id} · ${loggedN[0] || ''}`);
    const firstId = pages()[0]?.id;
    dbHandle.prepare("DELETE FROM npc_pages WHERE guild_id='G1' AND name=?").run(NAME);
    await sync();
    ok('a page whose row was lost is adopted by its name, not made again', pages().length === 1 && pages()[0].id === firstId && rowOf()?.thread_id === firstId, `${pages().length} page(s) · row ${rowOf()?.thread_id} · first ${firstId}`);
    // Two stray copies, one archived, and a third someone wrote in: the mend folds the first two, reports the third.
    const dup1 = await npcForum.threads.create({ name: NAME, message: { content: 'copy one' } });
    const dup2 = await npcForum.threads.create({ name: NAME, message: { content: 'copy two' } }); dup2.archived = true;
    const dup3 = await npcForum.threads.create({ name: NAME, message: { content: 'copy three' } });
    const human = await dup3.send('a GM wrote here'); human.author = { id: 'U1' };
    const mendR = await fire({ commandName: 'gm', options: { _group: 'check', _sub: 'run' }, userId: 'U1' }).catch(() => ({ replies: [] }));
    const mendSaid = mendR.replies.map(x => x.content || JSON.stringify(x)).join(' ') + ' ' + sent.slice(-40).map(x => x.content).join(' ');
    ok('the mend folds duplicate pages back to the recorded one, leaves a copy someone wrote in, and reports both',
      deleted.includes(dup1.id) && deleted.includes(dup2.id) && !deleted.includes(dup3.id) && !deleted.includes(firstId) && pages().length === 2 && rowOf()?.thread_id === firstId
        && /2 duplicate NPC page\(s\) removed/.test(mendSaid) && /duplicate NPC page left in place: Probe Hollow \(someone wrote in the copy\)/.test(mendSaid),
      `dup1 ${deleted.includes(dup1.id)} dup2 ${deleted.includes(dup2.id)} dup3 kept ${!deleted.includes(dup3.id)} · ${pages().length} page(s) · row ${rowOf()?.thread_id} · ${mendSaid.replace(/\s+/g, ' ').slice(0, 200)}`);
    globalThis.setTimeout = realTimeoutN; console.error = realErrN;
  }

  // ── Build A2 (2026-10-14): audiences, the GM toolbar, the ready check, the
  // story scroll, the weekly chronicle, the idle nudge, the stalled targets,
  // the registration line, the next-steps line ─────────────────────────
  if (dbHandle) {
    const realErrA = console.error; const loggedA = [];
    console.error = (...a) => { loggedA.push(a.map(String).join(' ')); };
    const idsOf = (m) => (m?.components || []).flatMap(row => ((row._d || row).components || []).map(b => (b._d || b).customId || ''));
    const saidOf = (r) => r.replies.map(x => x.content || '').join(' ');
    const withRole = (uid, role) => ({ id: uid, roles: { cache: new Map([[role, { id: role }]]) }, permissions: { has: () => true } });
    const seed = (uid) => dbHandle.prepare(`INSERT OR REPLACE INTO characters (guild_id, user_id, str, con, dex, wis, lck, hp_current) VALUES ('G1', ?, 3, 3, 3, 3, 3, 7)`).run(uid);
    // Mentions carry Discord's numeric ids, and the parsers hold them to that;
    // the fake guild answers any id, so these two are members like U1.
    const P2 = '100000000000000002', P4 = '100000000000000004', R9 = '900000000000000009';
    seed('U2'); seed(P2); seed(P4);
    // 1 · a planted button for two players or a role
    let before = sent.length;
    await fire({ commandName: 'button', options: { _sub: 'roll', stat: 'str', dc: 10, audience: `<@${P2}> <@&${R9}>` }, userId: 'U1' });
    const planted = sent.slice(before).find(x => /\*\*STR\*\*/.test(x.content))?.msg;
    const pid = planted ? idsOf(planted)[0] : '';
    const rowA = planted ? dbHandle.prepare("SELECT owners FROM button_audience WHERE guild_id='G1' AND message_id=?").get(planted.id) : null;
    const pU3 = planted ? saidOf(await fire({ isButton: true, customId: pid, message: planted, userId: 'U3' })) : '';
    const pU2 = planted ? saidOf(await fire({ isButton: true, customId: pid, message: planted, userId: P2 })) : '';
    const pRole = planted ? saidOf(await fire({ isButton: true, customId: pid, message: planted, userId: P4, member: withRole(P4, R9) })) : '';
    ok('a planted button can be addressed to several players or a role: the list sits under the message, the card names them all, a stranger is turned away, a listed player and a role-holder roll',
      !!planted && planted.content.startsWith(`<@${P2}> <@&${R9}> — `) && /:list$/.test(pid) && rowA?.owners === `u:${P2},r:${R9}`
        && /not addressed to you/.test(pU3) && !/not addressed/.test(pU2) && /\d/.test(pU2) && !/not addressed/.test(pRole) && /\d/.test(pRole),
      `${(planted?.content || '').slice(0, 60)} · id ${pid} · owners ${rowA?.owners} · U3 ${pU3.slice(0, 40)} · U2 ${pU2.replace(/\s+/g, ' ').slice(0, 40)} · role ${pRole.replace(/\s+/g, ' ').slice(0, 40)}`);
    await fire({ commandName: 'target', options: { _sub: 'create', name: 'Probe gate', stat: 'str', dc: 10, audience: `<@${P2}> <@&${R9}>` }, userId: 'U1' });
    const tRow = dbHandle.prepare("SELECT * FROM temp_targets WHERE guild_id='G1' AND name='Probe gate' ORDER BY at DESC").get();
    const tCard = tRow ? sentById.get(tRow.card_id || tRow.message_id) : null;
    const tU3 = tCard ? await fire({ isButton: true, customId: 'tgtatk:str', message: tCard, userId: 'U3' }) : { replies: [] };
    const tRole = tCard ? await fire({ isButton: true, customId: 'tgtatk:str', message: tCard, userId: P4, member: withRole(P4, R9) }) : { replies: [] };
    ok('a target takes the same audience: kept as the owner list, named on the card, a stranger turned away, a role-holder offered the form',
      tRow?.owner === `u:${P2},r:${R9}` && (tCard?.content || '').startsWith(`<@${P2}> <@&${R9}> —`) && /not addressed to you/.test(saidOf(tU3)) && /^tgtrp:/.test(tRole.replies.find(x => x.modal)?.modal || ''),
      `owner ${tRow?.owner} · ${(tCard?.content || '').slice(0, 50)} · U3 ${saidOf(tU3).slice(0, 40)} · role ${JSON.stringify(tRole.replies[0] || {}).slice(0, 60)}`);
    // 2 · the GM toolbar (a live fight in C1 so Status has something to say)
    dbHandle.prepare(`UPDATE fights SET state='active', turn_order='["U1","U2"]', turn_index=0, phase='attack', current_target=NULL, hp_state='{"U1":7,"U2":7}' WHERE guild_id='G1' AND channel_id='C1'`).run();
    before = sent.length;
    const barR = await fire({ commandName: 'gm', options: { _sub: 'bar' }, userId: 'U1' });
    const bar = sent.slice(before).find(x => /GM toolbar/.test(x.content))?.msg;
    const barIds = bar ? idsOf(bar) : [];
    const bSt = bar ? await fire({ isButton: true, customId: 'gmbar:status', message: bar, userId: 'U1' }) : { replies: [] };
    const bTg = bar ? await fire({ isButton: true, customId: 'gmbar:target', message: bar, userId: 'U1' }) : { replies: [] };
    const bDc = bar ? await fire({ isButton: true, customId: 'gmbar:dc', message: bar, userId: 'U1' }) : { replies: [] };
    const bFt = bar ? await fire({ isButton: true, customId: 'gmbar:fight', message: bar, userId: 'U1' }) : { replies: [] };
    ok('/gm bar pins one message with five buttons; Status answers at once, three open their forms, Undo rewinds',
      !!bar && pinned.includes(bar.id) && /Toolbar pinned/.test(saidOf(barR)) && barIds.join(',') === 'gmbar:target,gmbar:dc,gmbar:fight,gmbar:status,gmbar:undo'
        && /Where things stand here/.test(saidOf(bSt)) && /A fight is on \u2014 \*\*userU1\*\* to act\./.test(saidOf(bSt)) && /userU1 7\/\d+/.test(saidOf(bSt)) && /Standing: \*\*Probe gate\*\*/.test(saidOf(bSt)) && bTg.replies[0]?.modal === 'gmbartgt' && /^dcform:/.test(bDc.replies[0]?.modal || '') && bFt.replies[0]?.modal === 'gmbarfight',
      `bar ${!!bar} pinned ${bar && pinned.includes(bar.id)} · ${barIds.join(',')} · status ${saidOf(bSt).replace(/\s+/g, ' ').slice(0, 60)} · ${bTg.replies[0]?.modal} ${bDc.replies[0]?.modal} ${bFt.replies[0]?.modal}`);
    const tgtSub = await fire({ isModal: true, customId: 'gmbartgt', fields: { name: 'Probe portcullis', check: '14 str dex', scene: 'Iron bars, rusted.', hp: '2', for: '' }, userId: 'U1' });
    const pcRow = dbHandle.prepare("SELECT * FROM temp_targets WHERE guild_id='G1' AND name='Probe portcullis' ORDER BY at DESC").get();
    const pcCard = pcRow ? sentById.get(pcRow.message_id) : null;
    ok('the toolbar\'s Plant target box makes the target /target create would: DC, stats, scene and hits read off the box',
      pcRow?.dc === 14 && pcRow?.stat === 'str,dex' && pcRow?.reason === 'Iron bars, rusted.' && pcRow?.hp === 2 && /is standing/.test(saidOf(tgtSub)) && idsOf(pcCard).join(',') === 'tgtatk:str,tgtatk:dex',
      `${JSON.stringify(pcRow || {}).slice(0, 160)} · ${saidOf(tgtSub).slice(0, 60)} · ${idsOf(pcCard).join(',')}`);
    const chanF = new FakeChannel('C8', 0, 'toolbar-fight', guild); channelsById.set(chanF.id, chanF);
    const ftSub = await fire({ isModal: true, customId: 'gmbarfight', fields: { players: `<@${P2}> <@${P4}>`, npcs: '', practice: 'no' }, userId: 'U1', channel: chanF });
    const fRow = dbHandle.prepare("SELECT state, turn_order FROM fights WHERE guild_id='G1' AND channel_id='C8'").get();
    ok('the toolbar\'s Start fight box starts the fight the slash command would, the players read off the box',
      fRow?.state === 'active' && (fRow?.turn_order || '').includes(P2) && (fRow?.turn_order || '').includes(P4), `${JSON.stringify(fRow || {})} · ${saidOf(ftSub).replace(/\s+/g, ' ').slice(0, 80)}`);
    // 3 · the ready check
    dbHandle.prepare(`INSERT OR REPLACE INTO quests (guild_id, number, name, status, kind, created_at, run_channel_id, gm_id, started_at) VALUES ('G1', 910, 'Probe Tale', 'active', 'quest', ?, 'C1', 'U1', ?)`).run(Date.now(), Date.now());
    for (const u of ['U1', 'U2']) dbHandle.prepare("INSERT OR REPLACE INTO quest_members (guild_id, number, user_id, state) VALUES ('G1', 910, ?, 'party')").run(u);
    const rdy = await fire({ commandName: 'run', options: { _group: 'time', _sub: 'ready', name: '910' }, userId: 'U1' });
    const rdyCard = rdy.replies[0] || {};
    const rdyMsg = { id: nextId(), content: rdyCard.content || '', components: rdyCard.components || [], edit: async () => {} };
    const q3 = await fire({ isButton: true, customId: 'qready:910', message: rdyMsg, userId: 'U3' });
    const q2 = await fire({ isButton: true, customId: 'qready:910', message: rdyMsg, userId: 'U2' });
    const q1 = await fire({ isButton: true, customId: 'qready:910', message: rdyMsg, userId: 'U1' });
    ok('/run time ready: a tick per seated player, a stranger turned away, each press re-draws the card, the last says all ready and names the GM',
      /ready check/.test(rdyCard.content || '') && ((rdyCard.content || '').match(/⬜ <@U/g) || []).length === 2 && idsOf(rdyCard).includes('qready:910')
        && /seated party/.test(saidOf(q3)) && /✅ <@U2>/.test(saidOf(q2)) && /1 of 2/.test(saidOf(q2)) && /All 2 ready/.test(saidOf(q1)) && /<@U1>/.test(saidOf(q1)),
      `${(rdyCard.content || '').replace(/\s+/g, ' ').slice(0, 80)} · U3 ${saidOf(q3).slice(0, 40)} · U2 ${saidOf(q2).replace(/\s+/g, ' ').slice(0, 70)} · U1 ${saidOf(q1).replace(/\s+/g, ' ').slice(-70)}`);
    // 4 · a strike's words reach the running quest's chronicle; the story scroll rides the completion card
    await fire({ commandName: 'target', options: { _sub: 'create', name: 'Probe idol', stat: 'str', dc: 5 }, userId: 'U1' });
    const idol = dbHandle.prepare("SELECT * FROM temp_targets WHERE guild_id='G1' AND name='Probe idol' ORDER BY at DESC").get();
    const idolCard = idol ? sentById.get(idol.message_id) : null;
    const ip = idolCard ? await fire({ isButton: true, customId: 'tgtatk:str', message: idolCard, userId: 'U2' }) : { replies: [] };
    const ipModal = ip.replies.find(x => x.modal)?.modal;
    if (ipModal) await fire({ isModal: true, fromMessage: true, customId: ipModal, fields: { action: 'topples the idol', speech: 'Down you go' }, message: idolCard, userId: 'U2' });
    const rpRows = dbHandle.prepare("SELECT text FROM quest_events WHERE guild_id='G1' AND number=910 AND kind='rp'").all().map(r => r.text);
    ok('the words from a target strike go into the running quest\'s chronicle as story',
      rpRows.some(t => /topples the idol/.test(t) && /“Down you go”/.test(t)), rpRows.join(' | ').slice(0, 160) || 'no rp rows');
    const done = (await endViaCard({ commandName: 'run', options: { _group: 'time', _sub: 'end', name: '910' }, userId: 'U1' }, { summary: 'They toppled the idol and went home.' })).done;
    const storyAtt = done.replies.flatMap(x => x.files || []).find(f => /story\.pdf$/.test(f?.b?.name || ''));
    const storyBuf = storyAtt?.a;
    let woven = null; try { woven = JSON.parse(storyBuf.slice(storyBuf.indexOf('DDICESCROLLv1') + 13).toString('utf8')); } catch {}
    ok('the completion card carries the run\'s story as a woven scroll PDF: the party, the length, every beat with its words, the tale',
      !!storyAtt && /^%PDF-1\.4/.test(storyBuf.toString('latin1', 0, 8)) && /\/Count \d+/.test(storyBuf.toString('latin1')) && woven?.kind === 'scroll' && /Probe Tale/.test(woven?.title || '')
        && /The party: userU1, userU2/.test(woven?.body || '') && /topples the idol/.test(woven?.body || '') && /They toppled the idol/.test(woven?.body || '') && /rides below as a scroll/.test(saidOf(done)),
      `att ${storyAtt?.b?.name} · ${(woven?.body || '').replace(/\s+/g, ' ').slice(0, 160)} · ${saidOf(done).replace(/\s+/g, ' ').slice(0, 80)}`);
    // 5 · the registration line, the next-steps line, the stalled targets
    const stR = await fire({ commandName: 'gm', options: { _group: 'check', _sub: 'status' }, userId: 'U1' });
    ok('/gm check status says whether the commands registered on this boot, and the Deploy mend said the same',
      /commands: \d+ registered on this boot/.test(saidOf(stR)) && sent.some(x => /commands: \d+ registered on this boot/.test(x.content)), saidOf(stR).replace(/\s+/g, ' ').slice(-120));
    const newSheet = await fire({ commandName: 'char', options: { _sub: 'create', str: 3, con: 3, dex: 3, wis: 3, lck: 3 }, userId: 'U5' });
    ok('a new sheet is told where to go next', /\u{1F9ED} \*\*Next:\*\*/u.test(saidOf(newSheet)) && /`\/help`/.test(saidOf(newSheet)), saidOf(newSheet).replace(/\s+/g, ' ').slice(-160));
    dbHandle.prepare("UPDATE temp_targets SET at=? WHERE guild_id='G1' AND name='Probe gate'").run(Date.now() - 2 * 86400000);
    const stalled = await fire({ commandName: 'gm', options: { _group: 'check', _sub: 'stalled' }, userId: 'U1' });
    ok('a target standing over a day is in the stalled report, with the date it has stood since and a link to its card', /Targets standing over a day/.test(saidOf(stalled)) && /\*\*Probe gate\*\* in <#C1> — `\/target list` there retires it · since <t:\d+:d> · \[jump\]\(https:\/\/discord\.com\/channels\/G1\/C1\/\d+\)/.test(saidOf(stalled)), saidOf(stalled).replace(/\s+/g, ' ').slice(0, 220));
    // 6 · the weekly chronicle and the idle nudge, from the ticks
    dbHandle.prepare("INSERT OR IGNORE INTO subject_titles (guild_id, subject_id, title, source, granted_by, at) VALUES ('G1', 'U2', 'Idol-breaker', 'probe', 'U1', ?)").run(Date.now());
    dbHandle.prepare("INSERT INTO week_ledger (guild_id, at, kind, text) VALUES ('G1', ?, 'fight', 'userU1 wins!')").run(Date.now());
    dbHandle.prepare("UPDATE characters SET died_at=? WHERE guild_id='G1' AND user_id=?").run(Date.now(), P4);
    dbHandle.prepare("UPDATE guild_config SET week_tale_at=0, fight_nudge_min=NULL, turn_remind_min=NULL, turn_skip_min=NULL, turn_timeout=NULL WHERE guild_id='G1'").run();   // the server's own clock is wanted here, 5 and 15
    dbHandle.prepare("DELETE FROM turn_clocks WHERE guild_id='G1'").run();
    dbHandle.prepare(`UPDATE fights SET state='active', turn_order='["U1","U2"]', turn_index=0, phase='attack', current_target=NULL, nudged=0, last_at=? WHERE guild_id='G1' AND channel_id='C1'`).run(Date.now() - 11 * 60 * 1000);
    const updForum = dbHandle.prepare("SELECT chronicle_forum FROM guild_config WHERE guild_id='G1'").get()?.chronicle_forum;   // its own forum since build R
    const talesBefore = threads.filter(t => t.parentId === updForum && / · Weekly chronicle$/.test(t.name)).length;   // the tick walk above posted the first
    const nudgesBefore = sent.filter(x => /minutes? quiet/.test(x.content)).length;
    for (const t of ticks) { try { await t.fn(); } catch (e) { loggedA.push(`tick: ${e.message}`); } }
    const tales = threads.filter(t => t.parentId === updForum && / · Weekly chronicle$/.test(t.name));
    const taleText = tales.length ? sent.filter(x => x.channel === tales[tales.length - 1].id).map(x => x.content).join('\n') : '';
    ok('the players\' weekly chronicle is a dated thread in chronicle: quests completed, titles granted, fights won, the fallen',
      tales.length === talesBefore + 1 && /Quests completed/.test(taleText) && /\*\*#910-Probe Tale\*\* — userU1, userU2 \(GM userU1\)/.test(taleText)
        && /Titles granted/.test(taleText) && /\*\*userU2\*\* — Idol-breaker/.test(taleText) && /Fights won/.test(taleText) && /userU1 wins!/.test(taleText)
        && /The fallen/.test(taleText) && taleText.includes(`**user${P4}**`),
      `${tales.length} thread(s) · ${taleText.replace(/\s+/g, ' ').slice(0, 300)}`);
    const nudges = sent.filter(x => /minutes? quiet/.test(x.content));
    const nudgedRow = dbHandle.prepare("SELECT nudged FROM fights WHERE guild_id='G1' AND channel_id='C1'").get();
    for (const t of ticks) { try { await t.fn(); } catch {} }
    const nudgesAgain = sent.filter(x => /minutes? quiet/.test(x.content)).length;
    const talesAgain = threads.filter(t => t.parentId === updForum && / · Weekly chronicle$/.test(t.name)).length;
    ok('a fight quiet past five minutes reminds whoever it waits on, once, with ✍️ Still writing; a second tick reminds nobody and posts no second chronicle',
      nudges.length === nudgesBefore + 1 && /⏳ 5 minutes quiet — \*\*userU1\*\* is up to attack\. Still writing\? Press ✍️ or keep typing\. At 15 minutes the turn is skipped\. <@U1>/.test(nudges[nudges.length - 1]?.content || '') && nudgedRow?.nudged === 1
        && JSON.stringify(nudges[nudges.length - 1]?.msg?.components || []).includes('fclock:hold')
        && nudgesAgain === nudges.length && talesAgain === talesBefore + 1,
      `${nudges.length - nudgesBefore} nudge(s): ${(nudges[nudges.length - 1]?.content || '').slice(0, 80)} · nudged ${nudgedRow?.nudged} · again ${nudgesAgain - nudges.length} · chronicles ${talesAgain}`);
    dbHandle.prepare("UPDATE characters SET died_at=NULL WHERE guild_id='G1' AND user_id=?").run(P4);
    const threwA = loggedA.filter(l => /ReferenceError|TypeError|is not a function|Cannot read|is not defined|SqliteError|no such column/.test(l));
    console.error = realErrA;
    ok('nothing in the A2 walk threw', threwA.length === 0, threwA.slice(0, 3).join('\n        '));
  }

  // ── Build B (2026-10-15): /gm undo, the channel's journal ─────────────
  if (dbHandle) {
    const realErrB = console.error; const loggedB = [];
    console.error = (...a) => { loggedB.push(a.map(String).join(' ')); };
    const idsOf = (m) => (m?.components || []).flatMap(row => ((row._d || row).components || []).map(b => (b._d || b).customId || ''));
    const saidOf = (r) => r.replies.map(x => x.content || '').join(' ');
    const realRandom = Math.random;
    const journal = (cid) => dbHandle.prepare("SELECT id, label, actor FROM undo_journal WHERE guild_id='G1' AND channel_id=? ORDER BY id DESC").all(cid);
    const fightRow = () => dbHandle.prepare("SELECT state, phase, turn_index, atk_roll, def_roll, hp_state FROM fights WHERE guild_id='G1' AND channel_id='C1'").get();
    const hpOf = (uid) => dbHandle.prepare("SELECT hp_current FROM characters WHERE guild_id='G1' AND user_id=?").get(uid)?.hp_current;
    const modalOf = (r) => r.replies.find(x => x.modal)?.modal || null;
    // 1 · an exchange, then the rewind: resolve first, then the two rolls
    dbHandle.prepare("UPDATE characters SET hp_current=7 WHERE guild_id='G1' AND user_id IN ('U1','U2')").run();
    dbHandle.prepare(`UPDATE fights SET state='active', turn_order='["U1","U2"]', turn_index=0, phase='attack', current_target=NULL, hp_state='{"U1":7,"U2":7}', effect_state='{}', grapples='{}', atk_roll=NULL, def_roll=NULL, atk_kind=NULL WHERE guild_id='G1' AND channel_id='C1'`).run();
    dbHandle.prepare("DELETE FROM undo_journal WHERE guild_id='G1' AND channel_id='C1'").run();
    const msgF = { id: 'M9', content: '', components: [] };
    const a1 = await fire({ isButton: true, customId: 'fatk:str', message: msgF, userId: 'U1' });
    Math.random = () => 0.9999;
    await fire({ isModal: true, fromMessage: true, customId: modalOf(a1), fields: { action: 'swings for the head' }, message: msgF, userId: 'U1' });
    const d1 = await fire({ isButton: true, customId: 'fdef:con', message: msgF, userId: 'U2' });
    Math.random = () => 0;
    await fire({ isModal: true, fromMessage: true, customId: modalOf(d1), fields: {}, message: msgF, userId: 'U2' });
    Math.random = realRandom;
    const beforeResolve = fightRow();
    const r1 = await fire({ isButton: true, customId: 'fresolve', message: msgF, userId: 'U2' });
    await fire({ isModal: true, fromMessage: true, customId: modalOf(r1), fields: { what: '' }, message: msgF, userId: 'U2' });
    const afterResolve = fightRow(), hpHit = hpOf('U2');
    const j1 = journal('C1');
    ok('every fight step is journaled under a readable label, newest first, and the rewind itself never is',
      j1.length >= 3 && j1[0].label === 'fight form' && j1[0].actor === 'U2' && j1.some(r => r.label === 'fight form' && r.actor === 'U1') && !j1.some(r => /undo/.test(r.label))
        && beforeResolve?.phase === 'defend' && afterResolve?.phase === 'attack' && hpHit < 7,
      `${j1.map(r => r.label + '/' + r.actor).join(' | ')} · before ${JSON.stringify(beforeResolve)} · after ${JSON.stringify(afterResolve)} · U2 hp ${hpHit}`);
    let before = sent.length;
    const u1 = await fire({ commandName: 'gm', options: { _sub: 'undo' }, userId: 'U1' });
    const postedU1 = sent.slice(before).map(x => x.msg);
    const rowU1 = fightRow();
    ok('/gm undo rewinds the resolve: the HP comes back, the fight row stands as it did before the press, the table is told what moved, the status and what the exchange waits on are posted again',
      new RegExp(`⏪ \\*\\*Rewound one step\\*\\* by <@U1>: \\*\\*fight form\\*\\* by <@U2>`).test(saidOf(u1)) && new RegExp(`❤️ userU2 ${hpHit}→7`).test(saidOf(u1))
        && hpOf('U2') === 7 && rowU1?.phase === 'defend' && rowU1?.def_roll === beforeResolve.def_roll && rowU1?.hp_state === beforeResolve.hp_state
        && postedU1.some(m => /\*\*Fight Status\*\*/.test(m.content)) && postedU1.some(m => /Nothing lands yet|fight resolve/.test(m.content) && idsOf(m).includes('fresolve') && !idsOf(m).includes('fdef:con')),
      `${saidOf(u1).replace(/\s+/g, ' ').slice(0, 160)} · row ${JSON.stringify(rowU1)} · posted ${postedU1.map(m => m.content.replace(/\s+/g, ' ').slice(0, 40)).join(' | ')}`);
    const u2 = await fire({ commandName: 'gm', options: { _sub: 'undo', steps: 2 }, userId: 'U1' });
    const rowU2 = fightRow();
    ok('steps:2 takes the defence and the attack back together: the fight waits for an attack again, no rolls on it, and a third rewind is not a redo',
      /Rewound 2 steps/.test(saidOf(u2)) && rowU2?.phase === 'attack' && rowU2?.atk_roll === null && rowU2?.def_roll === null && !journal('C1').some(r => /undo/.test(r.label)),
      `${saidOf(u2).replace(/\s+/g, ' ').slice(0, 120)} · row ${JSON.stringify(rowU2)}`);
    // 2 · a fight that has ended is not rewound (the toolbar's fight in C8)
    const chanF = channelsById.get('C8');
    const endAsk = await fire({ commandName: 'fight', options: { _sub: 'end' }, userId: 'U1', channel: chanF });
    const endConfirm = idsOf(endAsk.replies[0]).find(id => /^confirm:/.test(id));
    if (endConfirm) await fire({ isButton: true, customId: endConfirm, message: { id: nextId(), content: '', components: [] }, userId: 'U1', channel: chanF });
    const endedRow = dbHandle.prepare("SELECT state FROM fights WHERE guild_id='G1' AND channel_id='C8'").get();
    const uEnd = await fire({ commandName: 'gm', options: { _sub: 'undo' }, userId: 'U1', channel: chanF });
    ok('a fight that has ended is not rewound — not the step that ended it',
      endedRow?.state !== 'active' && /The fight here has ended/.test(saidOf(uEnd)) && dbHandle.prepare("SELECT state FROM fights WHERE guild_id='G1' AND channel_id='C8'").get()?.state !== 'active',
      `state ${endedRow?.state} · ${saidOf(uEnd).replace(/\s+/g, ' ').slice(0, 120)}`);
    // 3 · a target strike: a natural 1 reposts the card; the rewind takes the repost down and gives the first card its buttons back
    await fire({ commandName: 'target', options: { _sub: 'create', name: 'Probe wall', stat: 'str', dc: 10 }, userId: 'U1' });
    const wall = dbHandle.prepare("SELECT * FROM temp_targets WHERE guild_id='G1' AND name='Probe wall' ORDER BY at DESC").get();
    const wallCard = wall ? sentById.get(wall.message_id) : null;
    const wp = wallCard ? await fire({ isButton: true, customId: 'tgtatk:str', message: wallCard, userId: 'U2' }) : { replies: [] };
    Math.random = () => 0;
    if (modalOf(wp)) await fire({ isModal: true, fromMessage: true, customId: modalOf(wp), fields: { action: 'shoulders it' }, message: wallCard, userId: 'U2' });
    Math.random = realRandom;
    const wallHit = dbHandle.prepare("SELECT hits, reposts, card_id, dead FROM temp_targets WHERE guild_id='G1' AND message_id=?").get(wall?.message_id);
    const uW = await fire({ commandName: 'gm', options: { _sub: 'undo' }, userId: 'U1' });
    const wallBack = dbHandle.prepare("SELECT hits, reposts, card_id, dead FROM temp_targets WHERE guild_id='G1' AND message_id=?").get(wall?.message_id);
    ok('a target strike rewinds: the swing and the repost come off the row, the reposted card is taken down, the first card gets its buttons back',
      wallHit?.hits === 1 && wallHit?.reposts === 1 && wallHit?.card_id !== wall?.message_id
        && /\*\*target strike\*\* by <@U2>/.test(saidOf(uW)) && /\*\*Probe wall\*\* — 0 swings/.test(saidOf(uW))
        && wallBack?.hits === 0 && wallBack?.reposts === 0 && wallBack?.card_id === wall?.message_id && deleted.includes(wallHit?.card_id)
        && idsOf(sentById.get(wall?.message_id)).join(',') === 'tgtatk:str' && !/continues below/.test(sentById.get(wall?.message_id)?.content || ''),
      `hit ${JSON.stringify(wallHit)} · back ${JSON.stringify(wallBack)} · ${saidOf(uW).replace(/\s+/g, ' ').slice(0, 120)} · card ids ${idsOf(sentById.get(wall?.message_id)).join(',')}`);
    // 4 · a group roll and a once-only press rewind: the roll comes off the tally, the press is open again
    before = sent.length;
    await fire({ commandName: 'button', options: { _sub: 'group', stat: 'str', dc: 10 }, userId: 'U1' });
    const grp = sent.slice(before).find(x => /A check for everyone/.test(x.content))?.msg;
    if (grp) await fire({ isButton: true, customId: 'grproll', message: grp, userId: 'U2' });
    const rolled = grp ? dbHandle.prepare("SELECT COUNT(*) AS c FROM group_check_rolls WHERE guild_id='G1' AND message_id=?").get(grp.id).c : -1;
    const uG = await fire({ commandName: 'gm', options: { _sub: 'undo' }, userId: 'U1' });
    const rolledBack = grp ? dbHandle.prepare("SELECT COUNT(*) AS c FROM group_check_rolls WHERE guild_id='G1' AND message_id=?").get(grp.id).c : -1;
    ok('a group roll rewinds: the roll comes off the tally, the card is re-drawn with its buttons, the roller may roll again',
      rolled === 1 && rolledBack === 0 && new RegExp(`🎲 userU2`).test(saidOf(uG)) && /Nobody has rolled yet/.test(grp?.content || '') && idsOf(grp).includes('grproll'),
      `rolled ${rolled}→${rolledBack} · ${saidOf(uG).replace(/\s+/g, ' ').slice(0, 120)} · ${(grp?.content || '').replace(/\s+/g, ' ').slice(-60)}`);
    before = sent.length;
    await fire({ commandName: 'button', options: { _sub: 'roll', stat: 'str', dc: 10, once: true }, userId: 'U1' });
    const once = sent.slice(before).find(x => /\*\*STR\*\*/.test(x.content))?.msg;
    const onceId = once ? idsOf(once)[0] : '';
    const p1 = once ? saidOf(await fire({ isButton: true, customId: onceId, message: once, userId: 'U2' })) : '';
    const p2 = once ? saidOf(await fire({ isButton: true, customId: onceId, message: once, userId: 'U2' })) : '';
    const uP = await fire({ commandName: 'gm', options: { _sub: 'undo' }, userId: 'U1' });
    const p3 = once ? saidOf(await fire({ isButton: true, customId: onceId, message: once, userId: 'U2' })) : '';
    ok('a once-only press rewinds: the gate comes off and the player may press again',
      /\d/.test(p1) && /had your go/.test(p2) && new RegExp(`🔘 userU2 may press again`).test(saidOf(uP)) && /\d/.test(p3) && !/had your go/.test(p3),
      `first ${p1.replace(/\s+/g, ' ').slice(0, 30)} · second ${p2.slice(0, 30)} · ${saidOf(uP).replace(/\s+/g, ' ').slice(0, 80)} · third ${p3.replace(/\s+/g, ' ').slice(0, 30)}`);
    // 5 · a called check that cost HP rewinds the HP
    dbHandle.prepare("UPDATE characters SET hp_current=7 WHERE guild_id='G1' AND user_id='U2'").run();
    const dcAsk = await fire({ commandName: 'gm', options: { _sub: 'dc', stat: 'str', dc: 40, target: 'U2', fail_damage: 3 }, userId: 'U1' });
    const dcCard = dcAsk.replies.find(x => idsOf(x).some(id => /^dcroll:U2:/.test(id)));
    const dcId = dcCard ? idsOf(dcCard).find(id => /^dcroll:U2:/.test(id)) : '';
    Math.random = () => 0;   // a natural 1: a 20 would pass any DC and cost nothing
    if (dcCard) await fire({ isButton: true, customId: dcId, message: { id: nextId(), content: dcCard.content || '', components: dcCard.components.map(r => ({ components: ((r._d || r).components || []).map(b => ({ customId: (b._d || b).customId, label: (b._d || b).label, style: (b._d || b).style, disabled: false })) })) }, userId: 'U2' });
    Math.random = realRandom;
    const hpAfterDc = hpOf('U2');
    const uD = await fire({ commandName: 'gm', options: { _sub: 'undo' }, userId: 'U1' });
    ok('a called check that cost HP rewinds: the sheet is back where it was and the table is told',
      !!dcId && hpAfterDc === 4 && hpOf('U2') === 7 && new RegExp(`❤️ userU2 4→7`).test(saidOf(uD)) && /\*\*check roll\*\* by <@U2>/.test(saidOf(uD)),
      `id ${dcId} · hp ${hpAfterDc}→${hpOf('U2')} · ${saidOf(uD).replace(/\s+/g, ' ').slice(0, 120)}`);
    // 6 · nothing to rewind, the toolbar's Undo, the journal's depth
    const chanN = new FakeChannel('C9', 0, 'quiet', guild); channelsById.set(chanN.id, chanN);
    const uN = await fire({ commandName: 'gm', options: { _sub: 'undo' }, userId: 'U1', channel: chanN });
    const barMsg = sent.find(x => /GM toolbar/.test(x.content))?.msg;
    const uBar = barMsg ? await fire({ isButton: true, customId: 'gmbar:undo', message: barMsg, userId: 'U1', channel: chanN }) : { replies: [] };
    const realFetchB = guild.members.fetch;
    guild.members.fetch = async (uid) => { const mb = await realFetchB(uid); if (uid === 'U7') { mb.permissions = { has: () => false }; mb.roles = { cache: new Map() }; } return mb; };
    const uPlayer = await fire({ commandName: 'gm', options: { _sub: 'undo' }, userId: 'U7', member: { id: 'U7', roles: { cache: new Map() }, permissions: { has: () => false } } });
    guild.members.fetch = realFetchB;
    for (let i = 0; i < 12; i++) await fire({ commandName: 'target', options: { _sub: 'create', name: `Probe straw ${i}`, stat: 'str', dc: 10 }, userId: 'U1' });
    ok('an untouched channel answers "Nothing to rewind here", the toolbar\'s Undo is the same rewind, a plain player is refused, and the journal keeps ten steps',
      /Nothing to rewind here/.test(saidOf(uN)) && /Nothing to rewind here/.test(saidOf(uBar)) && /Rewinding is for GMs/.test(saidOf(uPlayer)) && journal('C1').length === 10,
      `${saidOf(uN).slice(0, 40)} · bar ${saidOf(uBar).slice(0, 40)} · player ${saidOf(uPlayer).slice(0, 40)} · depth ${journal('C1').length}`);
    const threwB = loggedB.filter(l => /ReferenceError|TypeError|is not a function|Cannot read|is not defined|SqliteError|no such column|\[undo\]/.test(l));
    console.error = realErrB;
    ok('nothing in the undo walk threw', threwB.length === 0, threwB.slice(0, 3).join('\n        '));
  }

  // ── Build C (2026-10-15): typed fight commands, initiative ties, /rp and
  // the player's /edit, fightnudge, ready → Start, /fight log scroll, dice
  // of the week, the prune, /existence ────────────────────────────────
  if (dbHandle) {
    const realErrC = console.error; const loggedC = [];
    console.error = (...a) => { loggedC.push(a.map(String).join(' ')); };
    const idsOf = (m) => (m?.components || []).flatMap(row => ((row._d || row).components || []).map(b => (b._d || b).customId || ''));
    const saidOf = (r) => r.replies.map(x => x.content || '').join(' ');
    const modalOf = (r) => r.replies.find(x => x.modal)?.modal || null;
    const realRandom = Math.random;
    const P2 = '100000000000000002', P4 = '100000000000000004';
    // 1 · typed attack and defence: bare → buttons; one foe → the form; flavour → the swing; typed defence likewise
    dbHandle.prepare(`UPDATE fights SET state='active', turn_order='["U1","U2"]', turn_index=0, phase='attack', current_target=NULL, hp_state='{"U1":7,"U2":7}', effect_state='{}', grapples='{}', atk_roll=NULL, def_roll=NULL, atk_kind=NULL WHERE guild_id='G1' AND channel_id='C1'`).run();
    const bare = await fire({ commandName: 'fight', options: { _sub: 'atk' }, userId: 'U1' });
    const typedOne = await fire({ commandName: 'fight', options: { _sub: 'atk', stat: 'str' }, userId: 'U1' });
    let before = sent.length;
    const typedFlav = await fire({ commandName: 'fight', options: { _sub: 'atk', stat: 'str', flavour: 'a low cut' }, userId: 'U1' });
    const swung = fightRowC();
    const bareDef = await fire({ commandName: 'fight', options: { _sub: 'def' }, userId: 'U2' });
    const typedDef = await fire({ commandName: 'fight', options: { _sub: 'def', stat: 'con', roll: 'adv' }, userId: 'U2' });
    const defSub = typedDef.replies.find(x => x.modal) ? await fire({ isModal: true, fromMessage: true, customId: modalOf(typedDef), fields: { action: 'braces' }, message: { id: 'M9', content: '', components: [] }, userId: 'U2' }) : { replies: [] };
    function fightRowC() { return dbHandle.prepare("SELECT phase, atk_roll, def_roll, atk_stat, def_stat FROM fights WHERE guild_id='G1' AND channel_id='C1'").get(); }
    const defended = fightRowC();
    ok('typed /fight atk: bare offers the stat buttons, a stat with one foe opens the form, a stat with flavour swings; typed /fight def likewise, the roll type riding the form',
      idsOf(bare.replies[0]).includes('fatk:str') && /Pick a stat/.test(saidOf(bare)) && /^frp:/.test(modalOf(typedOne) || '')
        && !modalOf(typedFlav) && swung?.phase === 'defend' && swung?.atk_stat === 'str' && /a low cut/.test(saidOf(typedFlav) + sent.slice(before).map(x => x.content).join(' '))
        && idsOf(bareDef.replies[0]).includes('fdef:con') && /^frp:/.test(modalOf(typedDef) || '') && defended?.def_roll !== null && defended?.def_stat === 'con' && /advantage/.test(saidOf(defSub)) && /braces/.test(saidOf(defSub)),
      `bare ${idsOf(bare.replies[0]).join(',')} · one ${modalOf(typedOne)} · flav ${JSON.stringify(swung)} · def ${idsOf(bareDef.replies[0]).join(',')} ${modalOf(typedDef)} ${JSON.stringify(defended)} · ${saidOf(defSub).replace(/\s+/g, ' ').slice(0, 60)}`);
    // 2 · a level initiative goes to whoever rolled first — no rerolls since 2026-11-10 (T)
    const chanT = new FakeChannel('C10', 0, 'ties', guild); channelsById.set(chanT.id, chanT);
    const seq = [0.45, 0.45, 0.7, 0.1];   // d20: 10, 10 — a tie at 13 each with DEX 3
    let k = 0; Math.random = () => seq[k++ % seq.length];
    const startT = await fire({ commandName: 'fight', options: { _sub: 'start', players: `<@${P2}> <@${P4}>` }, userId: 'U1', channel: chanT });
    Math.random = realRandom;
    const orderT = JSON.parse(dbHandle.prepare("SELECT turn_order FROM fights WHERE guild_id='G1' AND channel_id='C10'").get()?.turn_order || '[]');
    ok('a level initiative goes to whoever rolled first, with no rerolls: the line says so and the order follows it',
      new RegExp(`⏱️ \\*\\*Level at 13\\*\\* — whoever rolled first goes first: user${P2} → user${P4}`).test(saidOf(startT)) && orderT[0] === P2 && orderT[1] === P4
        && !/reroll|Tie at/.test(saidOf(startT)),
      `${saidOf(startT).replace(/\s+/g, ' ').slice(0, 260)} · order ${orderT.join(',')}`);
    // 3 · /rp: inline and by the box, posted in the player's name, chronicled; the player fixes and takes back their own through /edit
    dbHandle.prepare(`INSERT OR REPLACE INTO quests (guild_id, number, name, status, kind, created_at, run_channel_id, gm_id, started_at) VALUES ('G1', 911, 'Probe Rp', 'active', 'quest', ?, 'C1', 'U1', ?)`).run(Date.now(), Date.now());
    before = sent.length;
    const rp1 = await fire({ commandName: 'rp', options: { action: 'draws her blade', speech: 'Not one step closer.' }, userId: 'U2' });
    const rpMsg = sent.slice(before).map(x => x.msg).find(m => /draws her blade/.test(m.content));
    const rpBare = await fire({ commandName: 'rp', options: {}, userId: 'U2' });
    before = sent.length;
    const rp2 = modalOf(rpBare) === 'rpform' ? await fire({ isModal: true, customId: 'rpform', fields: { action: '', speech: 'Hold the line.' }, userId: 'U3' }) : { replies: [] };
    const rpMsg3 = sent.slice(before).map(x => x.msg).find(m => /Hold the line/.test(m.content));
    const rpRows = dbHandle.prepare("SELECT message_id, user_id FROM rp_lines WHERE guild_id='G1' AND channel_id='C1' ORDER BY at").all();
    const chron = dbHandle.prepare("SELECT text FROM quest_events WHERE guild_id='G1' AND number=911 AND kind='rp'").all().map(r => r.text);
    ok('/rp posts in the player\'s name through the channel\'s webhook with no mentions allowed, inline or from the box, and the words reach the running quest\'s chronicle',
      /Posted/.test(saidOf(rp1)) && !!rpMsg && rpMsg.webhookId && Array.isArray(rpMsg.allowedMentions?.parse) && rpMsg.allowedMentions.parse.length === 0 && /\*draws her blade\*\n\n"Not one step closer\."/.test(rpMsg.content) && modalOf(rpBare) === 'rpform' && !!rpMsg3 && /^"Hold the line\."$/.test(rpMsg3.content)
        && rpRows.some(r => r.message_id === rpMsg.id && r.user_id === 'U2') && rpRows.some(r => r.message_id === rpMsg3?.id && r.user_id === 'U3')
        && chron.some(t => /userU2: draws her blade/.test(t) && /Not one step closer/.test(t)),
      `${saidOf(rp1).slice(0, 40)} · msg ${JSON.stringify(rpMsg?.content)} hook ${rpMsg?.webhookId} · box ${modalOf(rpBare)} ${JSON.stringify(rpMsg3?.content)} · rows ${rpRows.length} · chron ${chron.join(' | ').slice(0, 120)}`);
    // U3 is a plain player for the edit: the fake guild answers admin for everyone, so U3 is made plain for these calls
    const realFetchC = guild.members.fetch;
    guild.members.fetch = async (uid) => { const mb = await realFetchC(uid); if (uid === 'U3') { mb.permissions = { has: () => false }; mb.roles = { cache: new Map() }; } return mb; };
    const plainC = { id: 'U3', roles: { cache: new Map() }, permissions: { has: () => false } };
    const list3 = await fire({ commandName: 'edit', options: {}, userId: 'U3', member: plainC });
    const listIds = (list3.replies[0]?.components || []).flatMap(r => ((r._d || r).components || []).flatMap(c => ((c._d || c).options || []).map(o => o.value)));
    const pick3 = await fire({ isSelect: true, customId: 'editpick', values: [rpMsg3?.id], message: { id: nextId(), content: '', components: [] }, userId: 'U3', member: plainC });
    const save3 = modalOf(pick3) ? await fire({ isModal: true, fromMessage: true, customId: modalOf(pick3), fields: { text: '"Hold the line, all of you."' }, message: { id: nextId(), content: '', components: [] }, userId: 'U3', member: plainC }) : { replies: [] };
    const notMine = await fire({ commandName: 'edit', options: { link: `https://discord.com/channels/G1/C1/${rpMsg?.id}` }, userId: 'U3', member: plainC });
    const del3 = await fire({ commandName: 'edit', options: { delete: true }, userId: 'U3', member: plainC });
    const delPick = await fire({ isSelect: true, customId: 'editdel', values: [rpMsg3?.id], message: { id: nextId(), content: '', components: [] }, userId: 'U3', member: plainC });
    guild.members.fetch = realFetchC;
    ok('a player\'s /edit lists only their own /rp lines, fixes one through the same box, refuses another\'s by link, and delete:true takes their own down',
      listIds.length === 1 && listIds[0] === rpMsg3?.id && /^botedit:/.test(modalOf(pick3) || '') && /Edited/.test(saidOf(save3)) && rpMsg3?.content === '"Hold the line, all of you."'
        && /not yours to touch/.test(saidOf(notMine)) && idsOf(del3.replies[0]).includes('editdel') && /Which line comes down/.test(saidOf(del3)) && /Taken down/.test(saidOf(delPick)) && deleted.includes(rpMsg3?.id)
        && !dbHandle.prepare("SELECT 1 FROM rp_lines WHERE guild_id='G1' AND message_id=?").get(rpMsg3?.id),
      `list ${listIds.join(',')} vs ${rpMsg3?.id} · pick ${modalOf(pick3)} · save ${saidOf(save3).slice(0, 30)} "${rpMsg3?.content}" · link ${saidOf(notMine).slice(0, 40)} · del ${saidOf(del3).slice(0, 40)} / ${saidOf(delPick).slice(0, 30)} gone ${deleted.includes(rpMsg3?.id)}`);
    // 4 · turnclock: 0 and 0 is no clock; a turn passes after its reminder; minutes as set; reset
    const n0 = await fire({ commandName: 'config', options: { _group: 'mechanics', _sub: 'turnclock', remind: 0, skip: 0 }, userId: 'U1' });
    dbHandle.prepare(`UPDATE fights SET state='active', turn_order='["U1","U2"]', turn_index=0, phase='attack', current_target=NULL, nudged=0, last_at=? WHERE guild_id='G1' AND channel_id='C1'`).run(Date.now() - 30 * 60 * 1000);
    const nudgesC0 = sent.filter(x => /minutes? quiet/.test(x.content)).length;
    for (const t of ticks) { try { await t.fn(); } catch {} }
    const nudgesC1 = sent.filter(x => /minutes? quiet/.test(x.content)).length;
    const stillC1 = dbHandle.prepare("SELECT turn_index, phase FROM fights WHERE guild_id='G1' AND channel_id='C1'").get();
    const nBad = await fire({ commandName: 'config', options: { _group: 'mechanics', _sub: 'turnclock', remind: 10, skip: 5 }, userId: 'U1' });
    const n5 = await fire({ commandName: 'config', options: { _group: 'mechanics', _sub: 'turnclock', remind: 5, skip: 20 }, userId: 'U1' });
    const nShow = await fire({ commandName: 'config', options: { _group: 'mechanics', _sub: 'turnclock' }, userId: 'U1' });
    dbHandle.prepare(`UPDATE fights SET nudged=0, last_at=? WHERE guild_id='G1' AND channel_id='C1'`).run(Date.now() - 6 * 60 * 1000);
    for (const t of ticks) { try { await t.fn(); } catch {} }
    const nudgeLast = sent.filter(x => /minutes? quiet/.test(x.content)).pop()?.content || '';
    const nReset = await fire({ commandName: 'config', options: { _group: 'mechanics', _sub: 'turnclock', reset: true }, userId: 'U1' });
    const cfgAfter = dbHandle.prepare("SELECT turn_remind_min, turn_skip_min, turn_timeout FROM guild_config WHERE guild_id='G1'").get();
    ok('/config mechanics turnclock: 0 and 0 is no clock at all, a turn must pass after its reminder, 5 and 20 remind at five, bare shows it, reset hands back the defaults',
      /no reminder · no turn passes on its own/.test(saidOf(n0)) && nudgesC1 === nudgesC0 && stillC1?.turn_index === 0 && stillC1?.phase === 'attack'
        && /has to be more than/.test(saidOf(nBad)) && /a reminder at \*\*5 min\*\* · the turn passes at \*\*20 min\*\*/.test(saidOf(n5)) && /a reminder at \*\*5 min\*\* · the turn passes at \*\*20 min\*\*/.test(saidOf(nShow))
        && /^⏳ 5 minutes quiet — \*\*userU1\*\* is up to attack\. Still writing\? Press ✍️ or keep typing\. At 20 minutes the turn is skipped\. <@U1>$/.test(nudgeLast)
        && /back to the defaults: a reminder at \*\*5 min\*\* · the turn passes at \*\*15 min\*\*/.test(saidOf(nReset)) && cfgAfter?.turn_remind_min == null && cfgAfter?.turn_skip_min == null && cfgAfter?.turn_timeout == null,
      `${saidOf(n0).slice(0, 60)} · ticks ${nudgesC0}→${nudgesC1} · ${JSON.stringify(stillC1)} · ${saidOf(nBad).slice(0, 40)} · ${saidOf(n5).slice(0, 70)} · ${saidOf(nShow).slice(0, 70)} · ${nudgeLast.slice(0, 120)} · ${saidOf(nReset).slice(0, 70)}`);
    // 5 · the ready check's last tick grows a Start button; the GM's press starts the run
    dbHandle.prepare(`INSERT OR REPLACE INTO quests (guild_id, number, name, status, kind, created_at, run_channel_id, gm_id) VALUES ('G1', 912, 'Probe Ready', 'open', 'quest', ?, 'C1', 'U1')`).run(Date.now());
    for (const u of ['U1', 'U2']) dbHandle.prepare("INSERT OR REPLACE INTO quest_members (guild_id, number, user_id, state) VALUES ('G1', 912, ?, 'party')").run(u);
    const rdyC = await fire({ commandName: 'run', options: { _group: 'time', _sub: 'ready', name: '912' }, userId: 'U1' });
    const rdyMsgC = { id: nextId(), content: rdyC.replies[0]?.content || '', components: rdyC.replies[0]?.components || [], edit: async () => {} };
    await fire({ isButton: true, customId: 'qready:912', message: rdyMsgC, userId: 'U2' });
    const lastTick = await fire({ isButton: true, customId: 'qready:912', message: rdyMsgC, userId: 'U1' });
    const startBtn = idsOf(lastTick.replies[0]);
    const pressStart = await fire({ isButton: true, customId: 'qstart:912', message: rdyMsgC, userId: 'U1' });
    const q912 = dbHandle.prepare("SELECT status FROM quests WHERE guild_id='G1' AND number=912").get();
    ok('the last Ready tick turns the card\'s button into Start; the GM\'s press starts the run',
      // Under spin-off (on in this hall) starting a listing launches a run from it; either way the press is the start.
      startBtn.includes('qstart:912') && !startBtn.includes('qready:912') && (q912?.status === 'active' || /launched/.test(saidOf(pressStart))) && !/❌/.test(saidOf(pressStart)),
      `buttons ${startBtn.join(',')} · status ${q912?.status} · ${saidOf(pressStart).replace(/\s+/g, ' ').slice(0, 80)}`);
    // 6 · /fight log scroll:true hands the recap over as a parchment PDF — the C1 fight has an exchange on it; resolve and end it first
    const resC = await fire({ isButton: true, customId: 'fresolve', message: { id: 'M9', content: '', components: [] }, userId: 'U1' });
    if (modalOf(resC)) await fire({ isModal: true, fromMessage: true, customId: modalOf(resC), fields: { what: '' }, message: { id: 'M9', content: '', components: [] }, userId: 'U1' });
    const endC = await fire({ commandName: 'fight', options: { _sub: 'end' }, userId: 'U1' });
    const endBtn = idsOf(endC.replies[0]).find(id => /^confirm:/.test(id));
    if (endBtn) await fire({ isButton: true, customId: endBtn, message: { id: nextId(), content: '', components: [] }, userId: 'U1' });
    const chanF8 = chan;
    const logPlain = await fire({ commandName: 'fight', options: { _sub: 'log' }, userId: 'U1', channel: chanF8 });
    const logScroll = await fire({ commandName: 'fight', options: { _sub: 'log', scroll: true }, userId: 'U1', channel: chanF8 });
    const scrollAtt = logScroll.replies.flatMap(x => x.files || [])[0];
    ok('/fight log scroll:true posts the last fight\'s recap as a parchment PDF, woven like a scroll',
      /Last fight in this channel|Last practice bout/.test(saidOf(logPlain)) && !!scrollAtt && /^fight-.*\.pdf$/.test(scrollAtt?.b?.name || '') && /^%PDF-1\.4/.test(scrollAtt.a.toString('latin1', 0, 8)) && scrollAtt.a.indexOf('DDICESCROLLv1') > 0 && /on parchment/.test(saidOf(logScroll)),
      `plain ${saidOf(logPlain).slice(0, 40)} · att ${scrollAtt?.b?.name} · ${saidOf(logScroll).slice(0, 60)}`);
    // 7 · dice of the week in the chronicle, from the dated d20 ledger
    const diceRows = dbHandle.prepare("SELECT COUNT(*) AS c FROM week_dice WHERE guild_id='G1' AND user_id='U2' AND nat=1").get().c;
    dbHandle.prepare("UPDATE guild_config SET week_tale_at=0 WHERE guild_id='G1'").run();
    const updForumC = dbHandle.prepare("SELECT chronicle_forum FROM guild_config WHERE guild_id='G1'").get()?.chronicle_forum;
    for (const t of ticks) { try { await t.fn(); } catch {} }
    const talesC = threads.filter(t => t.parentId === updForumC && / · Weekly chronicle$/.test(t.name));
    const taleTextC = talesC.length ? sent.filter(x => x.channel === talesC[talesC.length - 1].id).map(x => x.content).join('\n') : '';
    ok('the chronicle carries the dice of the week: the natural 1s and who rolled them, the biggest total',
      diceRows >= 1 && /Dice of the week/.test(taleTextC) && /natural 1s: .*\*\*userU2\*\*/.test(taleTextC) && /biggest d20 total: \*\*\d+\*\* by \*\*user/.test(taleTextC),
      `nat1 rows ${diceRows} · ${taleTextC.replace(/\s+/g, ' ').slice(taleTextC.indexOf('Dice of the week'), taleTextC.indexOf('Dice of the week') + 200)}`);
    // 8 · the prune: ninety-day-old /rp ownership goes, fresh stays; a once-only press is a rule and stays however old
    dbHandle.prepare("INSERT OR REPLACE INTO rp_lines (guild_id, message_id, channel_id, user_id, at) VALUES ('G1', 'OLDRP', 'C1', 'U1', ?)").run(Date.now() - 100 * 86400000);
    dbHandle.prepare("INSERT OR REPLACE INTO rp_lines (guild_id, message_id, channel_id, user_id, at) VALUES ('G1', 'NEWRP', 'C1', 'U1', ?)").run(Date.now());
    dbHandle.prepare("INSERT OR REPLACE INTO button_presses (guild_id, message_id, user_id, at) VALUES ('G1', 'OLD1', 'U1', ?)").run(Date.now() - 100 * 86400000);
    const runR = await fire({ commandName: 'gm', options: { _group: 'check', _sub: 'run' }, userId: 'U1' }).catch(() => ({ replies: [] }));
    const prunedOk = !dbHandle.prepare("SELECT 1 FROM rp_lines WHERE guild_id='G1' AND message_id='OLDRP'").get() && !!dbHandle.prepare("SELECT 1 FROM rp_lines WHERE guild_id='G1' AND message_id='NEWRP'").get()
      && !!dbHandle.prepare("SELECT 1 FROM button_presses WHERE guild_id='G1' AND message_id='OLD1'").get() && /Ledgers trimmed/.test(saidOf(runR));
    ok('the prune takes ninety-day-old /rp ownership and keeps the fresh; a once-only press stays however old; the setup run says what went', prunedOk,
      `old rp gone ${!dbHandle.prepare("SELECT 1 FROM rp_lines WHERE guild_id='G1' AND message_id='OLDRP'").get()} · new kept ${!!dbHandle.prepare("SELECT 1 FROM rp_lines WHERE guild_id='G1' AND message_id='NEWRP'").get()} · press kept ${!!dbHandle.prepare("SELECT 1 FROM button_presses WHERE guild_id='G1' AND message_id='OLD1'").get()} · ${saidOf(runR).replace(/\s+/g, ' ').slice(0, 80)}`);
    // 9 · /existence: the three leaves work there; /gm answers with the new address
    dbHandle.prepare("UPDATE characters SET hp_current=2, died_at=NULL WHERE guild_id='G1' AND user_id=?").run(P4);
    const healX = await fire({ commandName: 'existence', options: { _sub: 'heal', user: P4 }, userId: 'U1' });
    const hpX = dbHandle.prepare("SELECT hp_current FROM characters WHERE guild_id='G1' AND user_id=?").get(P4)?.hp_current;
    const killAsk = await fire({ commandName: 'existence', options: { _sub: 'kill', user: P4, anyway: true }, userId: 'U1' });
    const killX = modalOf(killAsk) ? await fire({ isModal: true, customId: modalOf(killAsk), fields: { cause: 'the probe', quote: '' }, userId: 'U1' }) : killAsk;
    const deadX = !!dbHandle.prepare("SELECT died_at FROM characters WHERE guild_id='G1' AND user_id=?").get(P4)?.died_at;
    const reviveX = await fire({ commandName: 'existence', options: { _sub: 'revive', user: P4 }, userId: 'U1' });
    const aliveX = !dbHandle.prepare("SELECT died_at FROM characters WHERE guild_id='G1' AND user_id=?").get(P4)?.died_at;
    // The /gm stubs that answered with the new address went with the same
    // update (2026-10-20): /gm heal is simply no leaf now.
    const oldX = await fire({ commandName: 'gm', options: { _sub: 'heal', user: P4 }, userId: 'U1' });
    ok('/existence heal, kill and revive do what /gm\'s did; /gm no longer carries the three',
      hpX > 2 && !/❌/.test(saidOf(healX)) && deadX && aliveX && !/has moved/.test(saidOf(oldX)),
      `heal ${hpX} ${saidOf(healX).slice(0, 40)} · dead ${deadX} ${saidOf(killX).slice(0, 30)} · alive ${aliveX} ${saidOf(reviveX).slice(0, 30)} · old ${saidOf(oldX).slice(0, 60)}`);
    const threwC = loggedC.filter(l => /ReferenceError|TypeError|is not a function|Cannot read|is not defined|SqliteError|no such column/.test(l));
    console.error = realErrC;
    ok('nothing in the C walk threw', threwC.length === 0, threwC.slice(0, 3).join('\n        '));
  }

  // ── Build D (2026-10-20): scripts kept, the parser's report, drafts and
  // publishing, the map, practice with a forced die, flags and forks,
  // cooldowns and once, party runs, the writer, the shelf, the board,
  // NPC mentions and the Interact and Talk buttons, undo cover ─────────
  if (dbHandle) {
    const realErrD = console.error; const loggedD = [];
    console.error = (...a) => { loggedD.push(a.map(x => (x && x.stack) ? x.stack.split('\n').slice(0, 2).join(' | ') : String(x)).join(' ')); };
    const idsOf = (m) => (m?.components || []).flatMap(row => ((row._d || row).components || []).map(b => (b._d || b).customId || ''));
    const saidOf = (r) => r.replies.map(x => x.content || '').join(' ');
    const modalOf = (r) => r.replies.find(x => x.modal)?.modal || null;
    const modalFieldsOf = (r) => r.replies.find(x => x.modal)?.modalFields || {};
    const realRandomD = Math.random, realTimeoutD = globalThis.setTimeout;
    globalThis.setTimeout = (fn) => { try { fn(); } catch {} return { unref() {} }; };
    const P2 = '100000000000000002';
    const seed = (uid) => dbHandle.prepare(`INSERT OR REPLACE INTO characters (guild_id, user_id, str, con, dex, wis, lck, hp_current, rerolls_current, merits) VALUES ('G1', ?, 3, 3, 3, 3, 3, 7, 3, 0)`).run(uid);
    seed('U1'); seed('U2'); seed(P2);
    dbHandle.prepare("DELETE FROM story_runs WHERE guild_id='G1'").run();
    dbHandle.prepare("DELETE FROM stories WHERE guild_id='G1'").run();
    dbHandle.prepare("DELETE FROM story_scenes WHERE guild_id='G1'").run();
    const lastIn = (cid) => sent.filter(x => x.channel === cid).slice(-1)[0]?.msg;
    const sinceIn = (cid, n) => sent.slice(n).filter(x => x.channel === cid).map(x => x.msg);
    const merits = (uid) => dbHandle.prepare("SELECT merits FROM characters WHERE guild_id='G1' AND user_id=?").get(uid)?.merits ?? 0;
    const story = (name) => dbHandle.prepare("SELECT * FROM stories WHERE guild_id='G1' AND name=? COLLATE NOCASE").get(name);
    const scenesOf = (name) => dbHandle.prepare("SELECT * FROM story_scenes WHERE guild_id='G1' AND story=? COLLATE NOCASE ORDER BY ord").all(name);
    const logs = (name, kind) => dbHandle.prepare("SELECT * FROM story_run_log WHERE guild_id='G1' AND story=? COLLATE NOCASE AND kind=?").all(name, kind);
    // A roll with rerolls in hand waits on Reroll / Carry on; this presses on.
    const settle = async () => { for (let i = 0; i < 60; i++) await new Promise(r => setImmediate(r)); };
    const carryOn = async (r, uid = 'U1') => { const go = r.replies.flatMap(x => idsOf(x)).find(id => id.startsWith('storygo:')); return go ? fire({ isButton: true, customId: go, message: { id: nextId(), content: '', edit: async () => {} }, userId: uid }) : null; };

    // 1 · a broken script is kept as a draft, every problem named with its line
    const broken = ['[ACTIVITY] Ford', 'SCENE bank', 'SAY The river.', 'ROLL str DC', '  PASSS -> far', '  FAIL -> bnk', 'SCENE far', 'SAY Across.', 'END merits:1'].join('\n');
    const r1 = await fire({ isModal: true, customId: 'activitycreate', fields: { script: broken }, userId: 'U1' });
    const st1 = story('Ford');
    ok('a script with problems is kept as a draft, every problem on its line, a typo noted',
      /kept as a draft/.test(saidOf(r1)) && /line 4:/.test(saidOf(r1)) && /line 2:[^\n]*bnk[^\n]*Did you mean `bank`/.test(saidOf(r1)) && !!st1?.draft_problems && !st1?.source,
      saidOf(r1).slice(0, 300));
    const runDraft = await fire({ commandName: 'activity', options: { _sub: 'run', name: 'Ford' }, userId: 'U1' });
    ok('a draft cannot be run', /still a draft/.test(saidOf(runDraft)), saidOf(runDraft).slice(0, 120));
    // 2 · fixed in the whole-script box: it goes live, rows and source agree, the typo note is gone
    const key1 = require('crypto').createHash('sha1').update('ford').digest('hex').slice(0, 10);
    const good = ['[ACTIVITY] Ford', '# the ford', 'SCENE bank', 'SAY The river runs fast.', 'ROLL str|wis DC12', '  PASS You wade across. -> far', '  FAIL The current wins. -> bank', '', 'SCENE far', 'SAY Across, dripping.', 'CHOICE', '  Rest -> done', '  Press on -> done', '', 'SCENE done', 'SAY Dry at last.', 'END merits:1'].join('\n');
    const r2 = await fire({ isModal: true, customId: `actvall:${key1}`, fields: { script: good }, userId: 'U1' });
    const st2 = story('Ford');
    ok('the whole-script box publishes a good script: rows, source kept verbatim, draft cleared',
      /saved — \*\*3\*\* scenes/.test(saidOf(r2)) && st2?.source === good && !st2.draft_source && scenesOf('Ford').length === 3 && !scenesOf('.draft.Ford').length,
      `${saidOf(r2).slice(0, 100)} · src ${st2?.source === good} · draft ${!!st2?.draft_source}`);
    // 3 · the map, and the script as files
    const show = await fire({ commandName: 'activity', options: { _sub: 'show', name: 'Ford', script: true }, userId: 'U1' });
    const showFiles = show.replies.flatMap(x => x.files || []);
    ok('/activity show draws the map with its branches and the odds for this table; script:true attaches the text and the parchment',
      /├─ pass → `far`/.test(saidOf(show)) && /└─ fail → `bank` ↺/.test(saidOf(show)) && /sheets? pass on an average roll/.test(saidOf(show)) && showFiles.length >= 2 && /```/.test(saidOf(show)),
      `${saidOf(show).slice(0, 200)} · files ${showFiles.length}`);
    // 4 · a run: the card, where-am-I, a forced-pass roll, a pick, the ending paid and logged
    let before = sent.length;
    const run1 = await fire({ commandName: 'activity', options: { _sub: 'run', name: 'Ford' }, userId: 'U1' });
    const card1 = sinceIn('C1', before).find(m => idsOf(m).some(id => id.startsWith('storyroll:')));
    ok('the run begins with a card of roll buttons', /begins for <@U1>/.test(saidOf(run1)) && !!card1, saidOf(run1).slice(0, 80));
    before = sent.length;
    const again = await fire({ commandName: 'activity', options: { _sub: 'run', name: 'Ford' }, userId: 'U1' });
    ok('/activity run while mid-run shows where you are instead of refusing', /mid-way through \*\*Ford\*\*/.test(saidOf(again)) && sinceIn('C1', before).some(m => idsOf(m).some(id => id.startsWith('storyroll:'))), saidOf(again).slice(0, 100));
    Math.random = () => 0.95;   // a high die: the pass branch
    before = sent.length;
    const roll1 = await fire({ isButton: true, customId: idsOf(card1).find(id => id.startsWith('storyroll:')), message: card1, userId: 'U1' });
    ok('a roll with rerolls in hand offers Reroll and Carry on', roll1.replies.some(x => idsOf(x).some(id => id.startsWith('storyrr:'))) && roll1.replies.some(x => idsOf(x).some(id => id.startsWith('storygo:'))), JSON.stringify(roll1.replies.map(idsOf)));
    await carryOn(roll1);
    const pickCard = sinceIn('C1', before).find(m => idsOf(m).some(id => id.startsWith('storypick:')));
    ok('a pass lands on the next scene with its choice buttons', /vs DC 12/.test(saidOf(roll1)) && !!pickCard, saidOf(roll1).slice(0, 120));
    const m0 = merits('U1');
    before = sent.length;
    const pick1 = await fire({ isButton: true, customId: idsOf(pickCard)[0], message: pickCard, userId: 'U1' });
    const ending = sinceIn('C1', before).map(m => m.content).join(' ');
    ok('the ending pays its merits and the run is logged start → roll → pick → end',
      merits('U1') === m0 + 1 && /1 merit/.test(ending) && logs('Ford', 'start').length >= 1 && logs('Ford', 'roll').length >= 1 && logs('Ford', 'pick').length >= 1 && logs('Ford', 'end').length === 1,
      `merits ${m0}→${merits('U1')} · ${ending.slice(0, 80)} · logs ${['start', 'roll', 'pick', 'end'].map(k => logs('Ford', k).length).join('/')}`);
    // 5 · undo brings the merits and the run back
    const undo1 = await fire({ commandName: 'gm', options: { _sub: 'undo' }, userId: 'U1' });
    ok('/gm undo rewinds an activity ending: the merits go back and the run stands on its last scene',
      merits('U1') === m0 && !!dbHandle.prepare("SELECT 1 FROM story_runs WHERE guild_id='G1' AND channel_id='C1' AND user_id='U1'").get(), `${saidOf(undo1).slice(0, 100)} · merits ${merits('U1')}`);
    dbHandle.prepare("DELETE FROM story_runs WHERE guild_id='G1'").run();
    // 6 · scores, after a finish
    const scores = await fire({ commandName: 'activity', options: { _sub: 'scores', name: 'Ford' }, userId: 'U1' });
    ok('/activity scores reads the ledger', /finish/.test(saidOf(scores)) || /best/.test(saidOf(scores)), saidOf(scores).slice(0, 100));
    // 7 · flags, a fork, a title, once, a cooldown
    const flagged = ['[ACTIVITY] Lantern', 'ONCE per day', 'SCENE door', 'SAY Two ways in.', 'CHOICE', '  Take the torch -> lit', '  Go dark -> dark', '', 'SCENE lit', 'SAY Light.', 'SET torch', 'NEXT adv', 'CHOICE', '  On -> hall', '',
      'SCENE dark', 'SAY Dark.', 'CHOICE', '  On -> hall', '', 'SCENE hall', 'IF torch -> seen', 'IF not torch -> unseen', '', 'SCENE seen', 'SAY You see the mural.', 'ROLL wis DC10', '  PASS -> win', '  FAIL -> win', '', 'SCENE unseen', 'SAY Nothing.', 'END', '', 'SCENE win', 'SAY Lit.', 'END merits:2 title:Lamplighter once'].join('\n');
    const r7 = await fire({ isModal: true, customId: 'activitycreate', fields: { script: flagged }, userId: 'U1' });
    ok('flags, IF, NEXT, a title grant, once and a cooldown all parse and publish', /saved — \*\*7\*\* scenes/.test(saidOf(r7)) && story('Lantern')?.cooldown === 'day', saidOf(r7).slice(0, 200));
    before = sent.length;
    await fire({ commandName: 'activity', options: { _sub: 'run', name: 'Lantern' }, userId: 'U1' });
    let cardL = sinceIn('C1', before).find(m => idsOf(m).some(id => id.startsWith('storypick:')));
    before = sent.length;
    await fire({ isButton: true, customId: idsOf(cardL)[0], message: cardL, userId: 'U1' });   // the torch
    cardL = sinceIn('C1', before).find(m => idsOf(m).some(id => id.startsWith('storypick:')));
    before = sent.length;
    await fire({ isButton: true, customId: idsOf(cardL)[0], message: cardL, userId: 'U1' });   // on → hall routes to seen
    const seenCard = sinceIn('C1', before).find(m => idsOf(m).some(id => id.startsWith('storyroll:')));
    ok('an IF routes on the flag set two scenes back, and the tilt from NEXT adv is announced on the roll', !!seenCard && /With advantage/.test(seenCard?.content || ''), (seenCard?.content || sinceIn('C1', before).map(m => m.content).join(' | ')).slice(0, 160));
    before = sent.length;
    const mL = merits('U1');
    await carryOn(await fire({ isButton: true, customId: idsOf(seenCard).find(id => id.startsWith('storyroll:')), message: seenCard, userId: 'U1' }));
    const endL = sinceIn('C1', before).map(m => m.content).join(' ');
    const titled = !!dbHandle.prepare("SELECT 1 FROM subject_titles WHERE guild_id='G1' AND subject_id='U1' AND title='Lamplighter'").get();
    ok('the ending grants the title and the merits', titled && merits('U1') === mL + 2 && /Lamplighter/.test(endL), `${endL.slice(0, 120)} · titled ${titled}`);
    const cool = await fire({ commandName: 'activity', options: { _sub: 'run', name: 'Lantern' }, userId: 'U1' });
    ok('ONCE per day refuses a second start with the time left', /once per day/.test(saidOf(cool)) && /can go again in/.test(saidOf(cool)), saidOf(cool).slice(0, 120));
    dbHandle.prepare("DELETE FROM story_run_log WHERE guild_id='G1' AND story='Lantern'").run();
    before = sent.length;
    await fire({ commandName: 'activity', options: { _sub: 'run', name: 'Lantern' }, userId: 'U1' });
    cardL = sinceIn('C1', before).find(m => idsOf(m).some(id => id.startsWith('storypick:')));
    before = sent.length;
    await fire({ isButton: true, customId: idsOf(cardL)[0], message: cardL, userId: 'U1' });
    cardL = sinceIn('C1', before).find(m => idsOf(m).some(id => id.startsWith('storypick:')));
    before = sent.length;
    await fire({ isButton: true, customId: idsOf(cardL)[0], message: cardL, userId: 'U1' });
    const seen2 = sinceIn('C1', before).find(m => idsOf(m).some(id => id.startsWith('storyroll:')));
    before = sent.length;
    const mL2 = merits('U1');
    await carryOn(await fire({ isButton: true, customId: idsOf(seen2).find(id => id.startsWith('storyroll:')), message: seen2, userId: 'U1' }));
    const endL2 = sinceIn('C1', before).map(m => m.content).join(' ');
    ok('END once pays only the first time', merits('U1') === mL2 && /finished this before/.test(endL2), `${endL2.slice(0, 120)} · merits ${mL2}→${merits('U1')}`);
    // 8 · editing one scene in its box; an edit while someone is mid-run waits as a draft; publish after they stop
    before = sent.length;
    await fire({ commandName: 'activity', options: { _sub: 'run', name: 'Ford' }, userId: 'U2' });
    const editAsk = await fire({ commandName: 'activity', options: { _sub: 'edit', name: 'Ford', scene: 'far' }, userId: 'U1' });
    ok('the scene box opens prefilled with that block alone', modalOf(editAsk) === `actvedit:${key1}:far` && /^SCENE far\nSAY Across, dripping\./.test(modalFieldsOf(editAsk).script || '') && !/SCENE bank/.test(modalFieldsOf(editAsk).script || ''), JSON.stringify(modalFieldsOf(editAsk)).slice(0, 160));
    const edited = await fire({ isModal: true, customId: `actvedit:${key1}:far`, fields: { script: 'SCENE far\nSAY Across, soaked to the skin.\nCHOICE\n  Rest -> done\n  Press on -> done' }, userId: 'U1' });
    const st8 = story('Ford');
    ok('with a player mid-run the edit waits as a draft, the live script untouched, a Publish button offered',
      /held as a draft/.test(saidOf(edited)) && st8.source === good && /soaked to the skin/.test(st8.draft_source || '') && scenesOf('.draft.Ford').length === 3 && edited.replies.some(x => idsOf(x).includes(`actv:publish:${key1}`)),
      saidOf(edited).slice(0, 160));
    const pubRefused = await fire({ isButton: true, customId: `actv:publish:${key1}`, message: { id: 'MP', content: '' }, userId: 'U1' });
    ok('Publish refuses while a run is live', /mid-way through/.test(saidOf(pubRefused)), saidOf(pubRefused).slice(0, 120));
    await fire({ commandName: 'activity', options: { _sub: 'stop' }, userId: 'U2' });
    const pubOk = await fire({ isButton: true, customId: `actv:publish:${key1}`, message: { id: 'MP', content: '' }, userId: 'U1' });
    const st8b = story('Ford');
    ok('Publish puts the draft live once the run has stopped; the old script is kept for Revert',
      /published/.test(saidOf(pubOk)) && /soaked to the skin/.test(st8b.source) && st8b.prev_source === good && !st8b.draft_source && scenesOf('Ford').some(s => /soaked/.test(s.say)),
      saidOf(pubOk).slice(0, 120));
    const rev = await fire({ commandName: 'activity', options: { _sub: 'revert', name: 'Ford' }, userId: 'U1' });
    ok('Revert swaps the two', /back on its earlier version/.test(saidOf(rev)) && story('Ford').source === good, saidOf(rev).slice(0, 100));
    // 9 · /activity set edits the script, not the rows
    const set9 = await fire({ commandName: 'activity', options: { _sub: 'set', name: 'Ford', scene: 'bank', field: 'dc', value: '14' }, userId: 'U1' });
    ok('/activity set rewrites the scene in the script and republishes', /updated/.test(saidOf(set9)) && /ROLL str\|wis DC14/.test(story('Ford').source) && scenesOf('Ford')[0].dc === 14, `${saidOf(set9).slice(0, 80)} · ${story('Ford').source.split('\n').find(l => /ROLL/.test(l))}`);
    // 10 · practice: nothing paid, the die forced
    before = sent.length;
    const prac = await fire({ commandName: 'activity', options: { _sub: 'practice', name: 'Ford' }, userId: 'U1' });
    const pracCard = sinceIn('C1', before).find(m => idsOf(m).some(id => id.startsWith('storyforce:')));
    ok('practice offers force buttons on a roll', /Practice/.test(saidOf(prac)) && !!pracCard && idsOf(pracCard).some(id => /:nat20$/.test(id)), saidOf(prac).slice(0, 80));
    const rollsBefore = logs('Ford', 'roll').length;
    before = sent.length;
    const forced = await fire({ isButton: true, customId: idsOf(pracCard).find(id => /:nat20$/.test(id)), message: pracCard, userId: 'U1' });
    ok('a forced natural twenty is marked as practice, shows as a crit, and never reaches the ledger', /forced — practice/.test(saidOf(forced)) && /🟡 \*\*23\*\*/.test(saidOf(forced)) && logs('Ford', 'roll').length === rollsBefore, saidOf(forced).slice(0, 120));
    await fire({ commandName: 'activity', options: { _sub: 'stop' }, userId: 'U1' });
    // 11 · a party run: turns, the shared tally, everyone paid
    before = sent.length;
    const party = await fire({ commandName: 'activity', options: { _sub: 'run', name: 'Ford', party: `<@${P2}>` }, userId: 'U1' });
    const pCard = sinceIn('C1', before).find(m => idsOf(m).some(id => id.startsWith('storyroll:party:')));
    ok('a party run begins with everyone named and the first turn called', /begins for the party/.test(saidOf(party)) && !!pCard && /<@U1> — your turn/.test(pCard?.content || ''), saidOf(party).slice(0, 120));
    const wrongTurn = await fire({ isButton: true, customId: idsOf(pCard).find(id => id.startsWith('storyroll:')), message: pCard, userId: P2 });
    ok('out of turn is refused by name', /It is <@U1>'s turn/.test(saidOf(wrongTurn)), saidOf(wrongTurn).slice(0, 80));
    Math.random = () => 0.95;
    before = sent.length;
    await carryOn(await fire({ isButton: true, customId: idsOf(pCard).find(id => id.startsWith('storyroll:')), message: pCard, userId: 'U1' }));
    const pPick = sinceIn('C1', before).find(m => idsOf(m).some(id => id.startsWith('storypick:party:')));
    ok('after a press the turn passes', !!pPick && /<@100000000000000002> — your turn/.test(pPick?.content || ''), (pPick?.content || '').slice(-80));
    const mU1 = merits('U1'), mP2 = merits(P2);
    before = sent.length;
    await fire({ isButton: true, customId: idsOf(pPick)[0], message: pPick, userId: P2 });
    ok('a party ending pays every member', merits('U1') === mU1 + 1 && merits(P2) === mP2 + 1, `${mU1}→${merits('U1')} · ${mP2}→${merits(P2)}`);
    // 12 · copy, rename, export, grammar, list
    const cp = await fire({ commandName: 'activity', options: { _sub: 'copy', name: 'Ford', as: 'Ford Two' }, userId: 'U1' });
    ok('/activity copy makes a held draft under the new name', /Copied/.test(saidOf(cp)) && /held back as a draft/.test(saidOf(cp)) && !!story('Ford Two')?.draft_source && scenesOf('.draft.Ford Two').length === 3, saidOf(cp).slice(0, 120));
    const rn = await fire({ commandName: 'activity', options: { _sub: 'rename', name: 'Ford Two', to: 'Crossing' }, userId: 'U1' });
    ok('/activity rename carries the draft and its header', /is now \*\*Crossing\*\*/.test(saidOf(rn)) && !story('Ford Two') && /^\[ACTIVITY\] Crossing/.test(story('Crossing')?.draft_source || ''), saidOf(rn).slice(0, 80));
    const ex = await fire({ commandName: 'activity', options: { _sub: 'export', name: 'Ford' }, userId: 'U1' });
    ok('/activity export hands over the text and the parchment', ex.replies.flatMap(x => x.files || []).length >= 2, JSON.stringify(ex.replies).slice(0, 120));
    const gr = await fire({ commandName: 'activity', options: { _sub: 'grammar', topic: 'flags' }, userId: 'U1' });
    ok('/activity grammar reads a topic', /SET torch/.test(saidOf(gr)) && /RANDOM/.test(saidOf(gr)), saidOf(gr).slice(0, 80));
    const ls = await fire({ commandName: 'activity', options: { _sub: 'list' }, userId: 'U1' });
    ok('/activity list shows each one\'s state to a GM', /\*\*Ford\*\*[^\n]*live/.test(saidOf(ls)) && /\*\*Crossing\*\*[^\n]*draft/.test(saidOf(ls)), saidOf(ls).slice(0, 200));
    // 13 · the writer: scene by scene, the next scene offered, finish saves
    const w1 = await fire({ commandName: 'activity', options: { _sub: 'write', name: 'Gate' }, userId: 'U1' });
    ok('/activity write opens the scene box for `start`', modalOf(w1) === 'actvw' && modalFieldsOf(w1).scene === 'start', JSON.stringify(modalFieldsOf(w1)).slice(0, 100));
    const w2 = await fire({ isModal: true, customId: 'actvw', fields: { scene: 'start', say: 'A gate.', ask: 'choice', outcomes: 'Knock -> open\nLeave -> gone', extras: '' }, userId: 'U1' });
    ok('a written scene names the scenes it points at but lacks', /scene `start` written/.test(saidOf(w2)) && /Next: `open`, `gone`/.test(saidOf(w2)) && w2.replies.some(x => idsOf(x).includes('actvw:next:open')), saidOf(w2).slice(0, 160));
    const w3 = await fire({ isButton: true, customId: 'actvw:next:open', message: { id: 'MW', content: '' }, userId: 'U1' });
    ok('Write open opens the box for that scene', modalOf(w3) === 'actvw' && modalFieldsOf(w3).scene === 'open', JSON.stringify(modalFieldsOf(w3)).slice(0, 80));
    await fire({ isModal: true, customId: 'actvw', fields: { scene: 'open', say: 'It opens.', ask: 'end', outcomes: '', extras: 'END merits:1' }, userId: 'U1' });
    const w4 = await fire({ isModal: true, customId: 'actvw', fields: { scene: 'gone', say: 'You leave.', ask: 'end', outcomes: '', extras: '' }, userId: 'U1' });
    ok('with every arrow resolved the writer offers Finish', /Every arrow resolves/.test(saidOf(w4)), saidOf(w4).slice(0, 120));
    const w5 = await fire({ isButton: true, customId: 'actvw:done', message: { id: 'MW', content: '' }, userId: 'U1' });
    ok('Finish composes the script and publishes it', /\*\*Gate\*\* saved — \*\*3\*\* scenes/.test(saidOf(w5)) && /^\[ACTIVITY\] Gate/.test(story('Gate')?.source || '') && !dbHandle.prepare("SELECT 1 FROM activity_drafts WHERE guild_id='G1' AND user_id='U1'").get(), saidOf(w5).slice(0, 120));
    // 14 · the shelf: a forum, a thread per activity with card, blocks, file; the demos; a GM's post in the thread resubmits
    const shelf = new FakeChannel(nextId(), 15, 'activity-shelf', guild); channelsById.set(shelf.id, shelf);
    const cfgShelf = await fire({ commandName: 'config', options: { _group: 'channels', _sub: 'activityshelf', channel: shelf }, userId: 'U1' });
    const pageFord = dbHandle.prepare("SELECT * FROM activity_pages WHERE guild_id='G1' AND name='Ford'").get();
    const fordThread = pageFord ? channelsById.get(pageFord.thread_id) : null;
    const fordMsgs = fordThread ? sent.filter(x => x.channel === fordThread.id).map(x => x.msg) : [];
    const head = fordMsgs.find(m => idsOf(m).includes(`actv:edit:${key1}`));
    ok('the shelf writes a thread per activity: the card with its buttons, the script in code blocks, the parchment',
      /The shelf is/.test(saidOf(cfgShelf)) && !!head && fordMsgs.some(m => /^```\n\[ACTIVITY\] Ford/.test(m.content)) && fordMsgs.some(m => /as a file, and on parchment/.test(m.content)) && /live/.test(head?.content || '') && /pass on an average roll/.test(head?.content || ''),
      `${saidOf(cfgShelf).slice(0, 80)} · head ${!!head} · msgs ${fordMsgs.length}`);
    const demoPage = dbHandle.prepare("SELECT * FROM activity_pages WHERE guild_id='G1' AND name='demo:trial'").get();
    ok('the demos sit on the shelf read-only, the tutorial among them', !!demoPage && (sent.filter(x => x.channel === demoPage.thread_id).some(x => /Scribe's Trial/.test(x.content))), JSON.stringify(demoPage).slice(0, 80));
    const mkIn = (ch, text, uid = 'U1') => ({ id: nextId(), content: text, author: { id: uid, bot: false }, guild, channel: ch, channelId: ch.id, member: { id: uid, roles: { cache: new Map() }, permissions: { has: () => true } }, attachments: { size: 0, first: () => null }, client,
      reply: async (p) => { replies.push(norm(p)); return { id: nextId() }; } });
    replies.length = 0;
    for (const fn of listeners.messageCreate || []) await fn(mkIn(fordThread, '```\n' + good.replace('Dry at last.', 'Dry, and home.') + '\n```'));
    await settle();
    ok('a GM\'s script posted in the thread replaces the activity', /\*\*Ford\*\* updated/.test(replies.map(x => x.content || '').join(' ')) && /Dry, and home/.test(story('Ford').source), replies.map(x => x.content || '').join(' ').slice(0, 120));
    const pageFord2 = dbHandle.prepare("SELECT * FROM activity_pages WHERE guild_id='G1' AND name='Ford'").get();
    const headAfter = sentById.get(pageFord2?.head_id);
    ok('the card redraws after a save', pageFord2?.thread_id === pageFord.thread_id && /live/.test(headAfter?.content || '') && idsOf(headAfter).includes(`actv:practice:${key1}`) && /published <t:/.test(headAfter?.content || ''), `${JSON.stringify(pageFord2)} · ${(headAfter?.content || '').slice(0, 80)} · ${JSON.stringify(idsOf(headAfter))}`);
    const editBtn = await fire({ isButton: true, customId: `actv:edit:${key1}`, message: head, userId: 'U1' });
    ok('Edit scene on the card asks which scene', editBtn.replies.some(x => idsOf(x).includes(`actvscene:${key1}`)), JSON.stringify(editBtn.replies).slice(0, 120));
    const pickScene = await fire({ isSelect: true, customId: `actvscene:${key1}`, values: ['done'], message: { id: 'MS', content: '' }, userId: 'U1' });
    ok('a picked scene opens its box', modalOf(pickScene) === `actvedit:${key1}:done` && /^SCENE done/.test(modalFieldsOf(pickScene).script || ''), JSON.stringify(modalFieldsOf(pickScene)).slice(0, 80));
    const retire = await fire({ isButton: true, customId: `actv:retire:${key1}`, message: head, userId: 'U1' });
    ok('Retire takes it off the board and refuses runs', /retired/.test(saidOf(retire)) && story('Ford').retired === 1 && /has been retired/.test(saidOf(await fire({ commandName: 'activity', options: { _sub: 'run', name: 'Ford' }, userId: 'U2' }))), saidOf(retire).slice(0, 80));
    await fire({ isButton: true, customId: `actv:restore:${key1}`, message: head, userId: 'U1' });
    ok('Restore brings it back', story('Ford').retired === 0);
    // 15 · the board: a pinned message with Play buttons; a plain player is gated by the server's setting
    const boardCh = new FakeChannel(nextId(), 0, 'games', guild); channelsById.set(boardCh.id, boardCh);
    const cfgBoard = await fire({ commandName: 'config', options: { _group: 'channels', _sub: 'activityboard', channel: boardCh }, userId: 'U1' });
    const boardMsg = sent.filter(x => x.channel === boardCh.id).map(x => x.msg).find(m => idsOf(m).some(id => id.startsWith('actv:play:')));
    ok('the board is pinned with a Play button per live activity', /pinned/.test(saidOf(cfgBoard)) && !!boardMsg && boardMsg.pinned && idsOf(boardMsg).includes(`actv:play:${key1}`), saidOf(cfgBoard).slice(0, 80));
    const realFetchD = guild.members.fetch;
    const plainD = 'U7';
    guild.members.fetch = async (uid) => { const mb = await realFetchD(uid); if (uid === plainD) { mb.permissions = { has: () => false }; mb.roles = { cache: new Map() }; } return mb; };
    seed(plainD);
    dbHandle.prepare("UPDATE guild_config SET activity_players=0 WHERE guild_id='G1'").run();
    const playNo = await fire({ isButton: true, customId: `actv:play:${key1}`, message: boardMsg, userId: plainD, member: { id: plainD, roles: { cache: new Map() }, permissions: { has: () => false } } });
    dbHandle.prepare("UPDATE guild_config SET activity_players=1 WHERE guild_id='G1'").run();
    before = sent.length;
    const playYes = await fire({ isButton: true, customId: `actv:play:${key1}`, message: boardMsg, userId: plainD, member: { id: plainD, roles: { cache: new Map() }, permissions: { has: () => false } } });
    ok('Play on the board follows the server\'s setting: refused while GM-led, a run once opened', /A GM starts activities/.test(saidOf(playNo)) && /begins for <@U7>/.test(saidOf(playYes)) && sinceIn('C1', before).some(m => idsOf(m).some(id => id.startsWith('storyroll:U7'))), `${saidOf(playNo).slice(0, 60)} · ${saidOf(playYes).slice(0, 60)}`);
    await fire({ commandName: 'activity', options: { _sub: 'stop' }, userId: plainD });
    // 16 · NPC lines: @Name resolves to a mention, only people may be pinged, the Interact button, Talk
    guild.members.search = async ({ query }) => new Map(/^ald/i.test(query) ? [[P2, { id: P2, nickname: 'Aldric', displayName: 'Aldric', user: { id: P2, username: 'aldric', globalName: 'Aldric' } }]] : []);
    await fire({ commandName: 'npc', options: { _sub: 'create', name: 'Dockmaster', str: 2 }, userId: 'U1' });
    before = sent.length;
    const say1 = await fire({ commandName: 'npc', options: { _sub: 'say', name: 'Dockmaster', speech: 'Over here, @Aldric — and @everyone else wait.' }, userId: 'U1' });
    const line1 = sinceIn('C1', before).find(m => m.webhookId);
    ok('an NPC line turns @Name into a mention and pings people only, never everyone',
      /Spoke as/.test(saidOf(say1)) && /<@100000000000000002>/.test(line1?.content || '') && (line1?.allowedMentions?.users || []).includes(P2) && (line1?.allowedMentions?.parse || []).length === 0 && /@everyone/.test(line1?.content || ''),
      `${(line1?.content || '').slice(0, 80)} · ${JSON.stringify(line1?.allowedMentions)}`);
    ok('every NPC line carries Reply and GM, and no Interaction until one is offered', idsOf(line1).some(id => id.startsWith('npcreply:')) && idsOf(line1).some(id => id.startsWith('npcx:')) && !idsOf(line1).some(id => id.startsWith('npctalk:')), JSON.stringify(idsOf(line1)));
    const xGm = await fire({ isButton: true, customId: idsOf(line1).find(id => id.startsWith('npcx:')), message: line1, userId: 'U1' });
    const xPl = await fire({ isButton: true, customId: idsOf(line1).find(id => id.startsWith('npcx:')), message: line1, userId: plainD, member: { id: plainD, roles: { cache: new Map() }, permissions: { has: () => false } } });
    const rPl = await fire({ isButton: true, customId: idsOf(line1).find(id => id.startsWith('npcreply:')), message: line1, userId: plainD, member: { id: plainD, roles: { cache: new Map() }, permissions: { has: () => false } } });
    const rGm = await fire({ isButton: true, customId: idsOf(line1).find(id => id.startsWith('npcreply:')), message: line1, userId: 'U1' });
    ok('GM opens the speak-as box for a GM and tells a player it is not theirs; Reply opens the roleplay box for anyone', modalOf(xGm) === 'npcsay:Dockmaster' && /GM's/.test(saidOf(xPl)) && modalOf(rPl) === `rpform:${line1.id}` && modalOf(rGm) === `rpform:${line1.id}`, `${modalOf(xGm)} · ${saidOf(xPl).slice(0, 40)} · ${modalOf(rPl)} · ${modalOf(rGm)}`);
    const boxFields = modalFieldsOf(xGm);
    ok('the speak-as box is four labelled fields: action, speech, the `to` picker, the `offer` dropdown with None pre-selected', 'action' in boxFields && 'speech' in boxFields && 'to' in boxFields && 'offer' in boxFields, JSON.stringify(Object.keys(boxFields)));
    before = sent.length;
    const picked = await fire({ isModal: true, customId: 'npcsay:Dockmaster', fields: { action: 'Waves', speech: 'The tide turns.' }, users: { to: [P2] }, selects: { offer: [] }, userId: 'U1' });
    const linePicked = sinceIn('C1', before).find(m => m.webhookId);
    ok('a line reads action · speech · who it is for, a blank line between, the picked player pinged', /Posted as/.test(saidOf(picked)) && linePicked?.content === '*Waves*\n\n"The tide turns."\n\n<@100000000000000002>' && (linePicked?.allowedMentions?.users || []).includes(P2) && !idsOf(linePicked).some(id => id.startsWith('npctalk:')), `${saidOf(picked).slice(0, 40)} · ${JSON.stringify(linePicked?.content)}`);
    before = sent.length;
    const say2 = await fire({ commandName: 'npc', options: { _sub: 'say', name: 'Dockmaster', speech: 'Mind the ropes.', to: `<@${P2}>` }, userId: 'U1' });
    const line2 = sinceIn('C1', before).find(m => m.webhookId);
    ok('`to:` names them under the words', line2?.content === '"Mind the ropes."\n\n<@100000000000000002>', JSON.stringify(line2?.content));
    before = sent.length;
    const offered = await fire({ commandName: 'npc', options: { _sub: 'say', name: 'Dockmaster', speech: 'Fancy the crossing?', offer: 'Ford' }, userId: 'U1' });
    const line3 = sinceIn('C1', before).find(m => m.webhookId);
    const talkId = idsOf(line3).find(id => id.startsWith('npctalk:'));
    before = sent.length;
    const talked = await fire({ isButton: true, customId: talkId, message: line3, userId: plainD, member: { id: plainD, roles: { cache: new Map() }, permissions: { has: () => false } } });
    ok('`offer:` puts an Interaction button under that line, and it starts the activity for whoever pressed', !/❌/.test(saidOf(offered)) && !!talkId && /begins for <@U7>/.test(saidOf(talked)), `${saidOf(offered).slice(0, 60)} · ${talkId} · ${saidOf(talked).slice(0, 60)}`);
    await fire({ commandName: 'activity', options: { _sub: 'stop' }, userId: plainD });
    const offerBad = await fire({ commandName: 'npc', options: { _sub: 'say', name: 'Dockmaster', speech: 'x', offer: 'Nope' }, userId: 'U1' });
    ok('`offer:` of something that is not an activity is refused', /No live activity called \*\*Nope\*\*/.test(saidOf(offerBad)), saidOf(offerBad).slice(0, 80));
    const talkSet = await fire({ commandName: 'npc', options: { _sub: 'edit', name: 'Dockmaster', talk: 'Ford' }, userId: 'U1' });
    const boxDef = await fire({ isButton: true, customId: idsOf(line1).find(id => id.startsWith('npcx:')), message: line1, userId: 'U1' });
    before = sent.length;
    const plainSubmit = await fire({ isModal: true, customId: 'npcsay:Dockmaster', fields: { action: '', speech: 'Crossing?' }, selects: { offer: ['Ford'] }, userId: 'U1' });
    const line4 = sinceIn('C1', before).find(m => m.webhookId);
    before = sent.length;
    const noOffer = await fire({ commandName: 'npc', options: { _sub: 'say', name: 'Dockmaster', speech: 'Not today.', offer: 'none' }, userId: 'U1' });
    const line5 = sinceIn('C1', before).find(m => m.webhookId);
    ok('`talk:` is only the default pick: the box offers it pre-selected, `offer:none` withholds it', !/❌/.test(saidOf(talkSet)) && modalOf(boxDef) === 'npcsay:Dockmaster' && idsOf(line4).some(id => id.startsWith('npctalk:')) && !idsOf(line5).some(id => id.startsWith('npctalk:')), `${JSON.stringify(idsOf(line4))} · ${JSON.stringify(idsOf(line5))}`);
    guild.members.fetch = realFetchD; delete guild.members.search;
    // 16b · a sheet's page is tagged with its Knightfall class as well as its order
    {
      const charForumT = [...channelsById.values()].find(c => c.name === 'character-pages');
      if (charForumT) {
        dbHandle.prepare("UPDATE guild_config SET char_forum=? WHERE guild_id='G1'").run(charForumT.id);
        dbHandle.prepare("UPDATE characters SET class='Vanguard', char_class=NULL, order_name='Black Knight' WHERE guild_id='G1' AND user_id='U2'").run();
        // U2 must be a plain player here: a GM's page goes to the GM forum, or nowhere.
        const realFetchT = guild.members.fetch;
        guild.members.fetch = async (uid) => { const mb = await realFetchT(uid); if (uid === 'U2') { mb.permissions = { has: () => false }; mb.roles = { cache: new Map() }; } return mb; };
        // An order edit re-mirrors the page (a stat edit would meet the budget rules first).
        await fire({ commandName: 'char', options: { _sub: 'set', field: 'order', value: 'Black Knight' }, userId: 'U2', member: { id: 'U2', roles: { cache: new Map() }, permissions: { has: () => false } } }).catch(() => {});
        await settle();
        guild.members.fetch = realFetchT;
        const pageRow = dbHandle.prepare("SELECT thread_id FROM char_pages WHERE guild_id='G1' AND user_id='U2'").get();
        const th = pageRow ? channelsById.get(pageRow.thread_id) : null;
        const names = (th?.appliedTags || []).map(id => (charForumT.availableTags || []).find(t => t.id === id)?.name || id);
        ok('a Knightfall sheet\'s page carries its class tag beside its order', !!th && names.includes('Vanguard') && names.includes('Black Knight'), `${JSON.stringify(names)} · ${th ? 'thread' : 'no thread'}`);
      }
    }
    // 17 · DC by intent, and QUIZ FROM the bank
    dbHandle.prepare("INSERT INTO quiz_questions (guild_id, category, tags, question, answers, difficulty, explain, author_id, created_at) VALUES ('G1','lore',NULL,'How many orders?','[{\"text\":\"8\",\"correct\":1},{\"text\":\"5\",\"correct\":0}]','normal',NULL,'U1',?)").run(Date.now());
    dbHandle.prepare("INSERT INTO quiz_questions (guild_id, category, tags, question, answers, difficulty, explain, author_id, created_at) VALUES ('G1','lore',NULL,'Who crowned the king?','[{\"text\":\"the archivist\",\"correct\":1}]','normal',NULL,'U1',?)").run(Date.now());
    const intent = ['[ACTIVITY] Archive', 'SCENE door', 'SAY A locked door.', 'ROLL wis DC easy', '  PASS -> bank', '  FAIL -> door', '', 'SCENE bank', 'SAY The archivist opens the book.', 'QUIZ FROM lore 2 -> done', '', 'SCENE done', 'SAY Done.', 'END'].join('\n');
    const r17 = await fire({ isModal: true, customId: 'activitycreate', fields: { script: intent }, userId: 'U1' });
    const archive = scenesOf('Archive');
    const doorSc = archive.find(s => s.scene === 'door');
    ok('ROLL wis DC easy is set from the table\'s sheets, and QUIZ FROM draws the bank into scenes',
      /saved — \*\*5\*\* scenes/.test(saidOf(r17)) && doorSc?.dc === 14 && /"dcword":"easy"/.test(doorSc?.logic || '') && archive.filter(s => /^q\d+$/.test(s.scene)).length === 2 && JSON.parse(archive.find(s => s.scene === 'bank')?.choices || '[]')[0]?.label === 'Begin' && archive.some(s => s.ask === 1 && s.qid),
      `${saidOf(r17).slice(0, 100)} · dc ${doorSc?.dc} · scenes ${archive.map(s => s.scene).join(',')}`);
    const show17 = await fire({ commandName: 'activity', options: { _sub: 'show', name: 'Archive' }, userId: 'U1' });
    ok('the map names the intent beside the DC', /DC 14 _\(easy\)_/.test(saidOf(show17)), saidOf(show17).slice(0, 160));
    // 18 · the audit's guards (2026-10-20): chatter in a thread is not a script; a script may open on a fork;
    //      Revert keeps a waiting draft; a routing scene's GAIN pays; demo rows stay off the board; a problem
    //      reply is private; the reserved draft name is refused; a held draft stays held through an edit
    replies.length = 0;
    const srcBefore = story('Ford').source, draftBefore = story('Ford').draft_source;
    for (const fn of listeners.messageCreate || []) await fn(mkIn(fordThread, 'looks good!'));
    await settle();
    ok('ordinary talk in a shelf thread is not read as a script', story('Ford').source === srcBefore && story('Ford').draft_source === draftBefore && !replies.some(x => /kept as a draft|updated/.test(x.content || '')), replies.map(x => x.content || '').join(' ').slice(0, 100));
    const forked = ['[ACTIVITY] Fork', 'TALLY renown', 'SCENE start', 'GAIN renown 1', 'RANDOM -> left|right', '', 'SCENE left', 'SAY Left.', 'GAIN renown 1', 'IF tally>=2 -> done', '', 'SCENE right', 'SAY Right.', 'GAIN renown 1', 'IF tally>=2 -> done', '', 'SCENE done', 'SAY Out.', 'END TALLY'].join('\n');
    const rF = await fire({ isModal: true, customId: 'activitycreate', fields: { script: forked }, userId: 'U1' });
    before = sent.length;
    const runF = await fire({ commandName: 'activity', options: { _sub: 'run', name: 'Fork' }, userId: 'U1' });
    const endF = sinceIn('C1', before).map(m => m.content).join(' ');
    ok('a script that opens on a fork runs its logic from the first scene, and a routing scene\'s GAIN is paid', /saved/.test(saidOf(rF)) && /begins/.test(saidOf(runF)) && /\*\*\+2\*\*/.test(endF) && !dbHandle.prepare("SELECT 1 FROM story_runs WHERE guild_id='G1' AND channel_id='C1' AND user_id='U1'").get(), `${saidOf(rF).slice(0, 60)} · ${endF.slice(0, 120)}`);
    await fire({ commandName: 'activity', options: { _sub: 'run', name: 'Ford' }, userId: 'U2' });
    await fire({ isModal: true, customId: `actvedit:${key1}:far`, fields: { script: 'SCENE far\nSAY Across, held.\nCHOICE\n  Rest -> done' }, userId: 'U1' });
    const revNo = await fire({ commandName: 'activity', options: { _sub: 'revert', name: 'Ford' }, userId: 'U1' });
    ok('Revert refuses while a draft waits, so the draft is never thrown away', /has a draft waiting/.test(saidOf(revNo)) && /Across, held/.test(story('Ford').draft_source || ''), saidOf(revNo).slice(0, 100));
    await fire({ commandName: 'activity', options: { _sub: 'stop' }, userId: 'U2' });
    const setD = await fire({ commandName: 'activity', options: { _sub: 'set', name: 'Ford', scene: 'far', field: 'say', value: 'Across, held and dripping.' }, userId: 'U1' });
    ok('/activity set with a draft waiting edits the draft and keeps it held', /held as a draft/.test(saidOf(setD)) && /Across, held and dripping/.test(story('Ford').draft_source || '') && !/Across, held and dripping/.test(story('Ford').source || ''), saidOf(setD).slice(0, 120));
    await fire({ isButton: true, customId: `actv:discard:${key1}`, message: head, userId: 'U1' });
    ok('Discard draft clears it and leaves the live version', !story('Ford').draft_source && story('Ford').source === srcBefore);
    const boardNow = sentById.get(dbHandle.prepare("SELECT activity_board_msg FROM guild_config WHERE guild_id='G1'").get()?.activity_board_msg);
    ok('demo rows never reach the board', !!boardNow && !/Fishing \(demo\)|Scribe/.test(boardNow.content || ''), (boardNow?.content || '').slice(0, 120));
    const privProb = await fire({ isModal: true, customId: 'activitycreate', fields: { script: '[ACTIVITY] Secret\nSCENE a\nSAY x\nCHOICE\n  * B — 8 -> nowhere' }, userId: 'U1' });
    ok('a problem reply, which quotes the script, is private', privProb.replies.some(x => x.ephemeral && /kept as a draft/.test(x.content || '')), JSON.stringify(privProb.replies).slice(0, 120));
    const draftRun = await fire({ commandName: 'activity', options: { _sub: 'run', name: '.draft.Ford' }, userId: 'U1' });
    ok('the reserved draft name is refused by name', /working copy/.test(saidOf(draftRun)), saidOf(draftRun).slice(0, 80));
    const lower = ['[ACTIVITY] Lower', 'SCENE a', 'SAY As the sun sets, you arrive. Set sail at dawn. Roll with it.', 'CHOICE', '  Go -> b', 'SCENE b', 'SAY Done.', 'end'].join('\n');
    const rL = await fire({ isModal: true, customId: 'activitycreate', fields: { script: lower }, userId: 'U1' });
    ok('lower-case keywords count when exact; prose that starts with a keyword stays prose', /saved — \*\*2\*\* scenes/.test(saidOf(rL)) && scenesOf('Lower')[1]?.ending === 1 && /As the sun sets/.test(scenesOf('Lower')[0]?.say || ''), saidOf(rL).slice(0, 160));
    // 19 · the tutorial plays
    before = sent.length;
    const trial = await fire({ commandName: 'activity', options: { _sub: 'demo', which: 'trial' }, userId: 'U1' });
    ok('the tutorial demo starts', /Scribe's Trial/.test(saidOf(trial)) && sinceIn('C1', before).some(m => idsOf(m).some(id => id.startsWith('storypick:'))), saidOf(trial).slice(0, 80));
    await fire({ commandName: 'activity', options: { _sub: 'stop' }, userId: 'U1' });
    Math.random = realRandomD; globalThis.setTimeout = realTimeoutD;
    const threwD = loggedD.filter(l => /ReferenceError|TypeError|is not a function|Cannot read|is not defined|SqliteError|no such column/.test(l));
    console.error = realErrD;
    ok('nothing in the D walk threw', threwD.length === 0, threwD.slice(0, 3).join('\n        '));
  }

  // ── Build H (2026-11-06): /instance opens an encounter, a chapter or an
  // older quest, adopts a running quest and records its room; /session works
  // any run by name or in its thread, with the drafted ending; /rp rolls,
  // a stat roll answering a called check; Reply under every line and the
  // jump header; `to:` for people, groups and orders; /edit on lines that
  // carry only roleplay buttons ───────────────────────────────────────────
  if (dbHandle) {
    const realErrH = console.error; const loggedH = [];
    console.error = (...a) => { loggedH.push(a.map(x => (x && x.stack) ? x.stack.split('\n').slice(0, 2).join(' | ') : String(x)).join(' ')); };
    const idsOf = (m) => (m?.components || []).flatMap(row => ((row._d || row).components || []).map(b => (b._d || b).customId || ''));
    const saidOf = (r) => r.replies.map(x => x.content || '').join(' ');
    const modalOf = (r) => r.replies.find(x => x.modal)?.modal || null;
    const modalFieldsOf = (r) => r.replies.find(x => x.modal)?.modalFields || {};
    const sinceIn = (cid, n) => sent.slice(n).filter(x => x.channel === cid).map(x => x.msg);
    const settle = async () => { for (let i = 0; i < 60; i++) await new Promise(r => setImmediate(r)); };
    const evs = (n, kind) => dbHandle.prepare('SELECT text FROM quest_events WHERE guild_id=? AND number=? AND kind=? ORDER BY id').all('G1', n, kind).map(r => r.text);
    const qrow = (n) => dbHandle.prepare("SELECT * FROM quests WHERE guild_id='G1' AND number=?").get(n);
    const PLAIN = 'U8', P3 = '100000000000000003', P4 = '100000000000000004', P5 = '100000000000000005';
    const plainM = { id: PLAIN, roles: { cache: new Map() }, permissions: { has: () => false } };
    const realFetchH = guild.members.fetch;
    guild.members.fetch = async (uid) => { const mb = await realFetchH(uid); if (uid === PLAIN) { mb.permissions = { has: () => false }; mb.roles = { cache: new Map() }; } return mb; };
    const seedH = (uid, order = null) => dbHandle.prepare(`INSERT OR REPLACE INTO characters (guild_id, user_id, str, con, dex, wis, lck, hp_current, rerolls_current, merits, order_name) VALUES ('G1', ?, 4, 3, 3, 3, 3, 7, 3, 0, ?)`).run(uid, order);
    seedH('U2'); seedH(PLAIN); seedH(P3, 'White Knight'); seedH(P5, 'White Knight'); seedH(P4);
    dbHandle.prepare("INSERT OR REPLACE INTO subject_assocs (guild_id, subject_id, name, note, at) VALUES ('G1', ?, 'The Falconers', NULL, ?)").run(P4, Date.now());
    const chanH = new FakeChannel('CH8', 0, 'h-walk', guild); channelsById.set(chanH.id, chanH);
    // The instance forum again: a walk between here and the encounter walk set the config afresh.
    // (A walk on the way re-opened the database: the bot's handle is dbHandle, not the shim's last.)
    if (!channelsById.get('FORUM1')) channelsById.set('FORUM1', new FakeChannel('FORUM1', 15, 'quest-instances', guild));
    dbHandle.prepare("UPDATE guild_config SET quest_instance_forum='FORUM1' WHERE guild_id='G1'").run();
    const mkIn = (ch, text, uid = 'U2') => ({ id: nextId(), content: text, author: { id: uid, bot: false, username: `user${uid}` }, guild, channel: ch, channelId: ch.id, member: { id: uid, displayName: `Hero${uid}`, roles: { cache: new Map() }, permissions: { has: () => true } }, attachments: { size: 0, first: () => null }, client,
      reply: async (p) => { replies.push(norm(p)); return { id: nextId() }; } });
    const openInst = async (options, users = ['U2']) => {
      // Build V: /instance asks, step by step; the roster comes last.
      const w = await walkInstance({ ...instanceWalkArgs(options), userId: 'U1', channel: chanH });
      const r0 = w.last;
      const menu = (r0.replies[0]?.components || [])[0]?._d?.components?.[0]?._d || {};
      const key = String(menu.customId || '').split(':')[1];
      if (!key) return { r0, room: null, row: null, w };
      await fire({ isSelect: true, customId: menu.customId, values: users, message: { id: nextId(), content: 'x', components: [] }, userId: 'U1', channel: chanH });
      await fire({ isButton: true, customId: `encgo:${key}`, message: { id: nextId(), content: 'x', components: [] }, userId: 'U1', channel: chanH });
      // Numbers fill gaps, so the run is found by its name.
      const byName = () => dbHandle.prepare("SELECT * FROM quests WHERE guild_id='G1' AND name=? ORDER BY created_at DESC, number DESC LIMIT 1").get(options.name);
      const held = byName();
      // An instance opens held (build U): this walk's runs are played, so each starts.
      if (held) await fire({ commandName: 'run', options: { _group: 'time', _sub: 'start', name: String(held.number) }, userId: 'U1', channel: chanH });
      const row = byName();
      // The room is the run's own thread \u2014 a campaign card may open a thread of its own on the way.
      return { r0, room: row?.run_thread_id ? channelsById.get(row.run_thread_id) || null : null, row, w };
    };

    // 1 · /instance asks what it is; a campaign's chapters number themselves; a legacy run pays only what is set
    const chNo = await fire({ commandName: 'instance', options: { name: 'Lost Part' }, userId: 'U1', channel: chanH });
    const chNoIds = idsOf(chNo.replies[0]);
    const chNoKey = (chNoIds.find(id => id.startsWith('ins:')) || '').split(':')[1];
    if (chNoKey) await fire({ isButton: true, customId: `encno:${chNoKey}`, message: { id: nextId(), content: 'x', components: [] }, userId: 'U1', channel: chanH });
    const c1 = await openInst({ name: 'The Ford Holds', as: 'chapter', campaign: 'The Probe War' });
    const c2 = await openInst({ name: 'The Bridge Falls', as: 'chapter', campaign: 'The Probe War' });
    const card1 = c1.room ? sent.filter(x => x.channel === c1.room.id).map(x => x.content).join('\n') : '';
    ok('/instance asks what it is before anything else; a campaign\'s chapters number themselves and wear the book in their room',
      /What is it\?/.test(saidOf(chNo)) && chNoIds.some(id => id.endsWith(':kind:encounter')) && chNoIds.some(id => id.endsWith(':kind:legacy')) && c1.row?.instance_kind === 'chapter' && c1.row?.part === 1 && c2.row?.part === 2
        && /^📖 /.test(c1.room?.name || '') && /Part 1 of \*\*The Probe War\*\*/.test(card1) && /a chapter begins/.test(card1),
      `${saidOf(chNo).slice(0, 50)} · ${c1.row?.instance_kind} p${c1.row?.part}/${c2.row?.part} · ${c1.room?.name} · ${card1.replace(/\s+/g, ' ').slice(0, 160)}`);
    // Two drafts at once: each is numbered as it opens, not as it is drafted.
    const dA = (await walkInstance({ options: { name: 'Race A' }, campaign: 'The Probe War', part: 'new', userId: 'U1', channel: chanH })).last;
    const dB = (await walkInstance({ options: { name: 'Race B' }, campaign: 'The Probe War', part: 'new', userId: 'U1', channel: chanH })).last;
    const keyOf = (r) => String(((r.replies[0]?.components || [])[0]?._d?.components?.[0]?._d || {}).customId || '').split(':')[1];
    for (const r of [dA, dB]) {
      const k = keyOf(r);
      if (!k) continue;
      await fire({ isSelect: true, customId: `encpick:${k}:0`, values: ['U2'], message: { id: nextId(), content: 'x', components: [] }, userId: 'U1', channel: chanH });
      await fire({ isButton: true, customId: `encgo:${k}`, message: { id: nextId(), content: 'x', components: [] }, userId: 'U1', channel: chanH });
    }
    const parts = dbHandle.prepare("SELECT name, part FROM quests WHERE guild_id='G1' AND name IN ('Race A','Race B') ORDER BY number").all();
    const dAgain = (await walkInstance({ options: { name: 'Race C' }, campaign: 'The Probe War', part: 1, userId: 'U1', channel: chanH })).last;
    ok('two chapter drafts at once are numbered as they open; asking for a part already given says it is another session of it',
      parts.length === 2 && parts[0].part === 3 && parts[1].part === 4 && /Part 1 \(again/.test(saidOf(dAgain)),
      `${JSON.stringify(parts)} · ${saidOf(dAgain).slice(0, 100)}`);
    for (const r of parts) dbHandle.prepare("UPDATE quests SET status='completed' WHERE guild_id='G1' AND name=?").run(r.name);
    const lg = await openInst({ name: 'The Drowned Bell', as: 'legacy', started: '12/09' }, ['U2', PLAIN]);
    const cardL = lg.room ? sent.filter(x => x.channel === lg.room.id).map(x => x.content).join('\n') : '';
    ok('/instance\'s older quest pays nothing unless the GM sets merits, keeps when it began, and says so; standalone, it says that too',
      lg.row?.instance_kind === 'legacy' && lg.row?.merit_reward === 0 && lg.row?.legacy_since === '12/09' && /^🗝️ /.test(lg.room?.name || '')
        && /Standalone · picked up from before the bot · begun 12\/09/.test(cardL) && /rewards settled at the end/.test(saidOf(lg.r0)) && /Rewards are settled at the end/.test(cardL),
      `${lg.row?.instance_kind} merits ${lg.row?.merit_reward} since ${lg.row?.legacy_since} · ${lg.room?.name} · ${saidOf(lg.r0).slice(0, 120)}`);
    const listH = await fire({ commandName: 'run', options: { _group: 'time', _sub: 'list' }, userId: 'U1', channel: chanH });
    ok('/run time list shows every run going with its mark and its clock', /📖 \*\*/.test(saidOf(listH)) && /🗝️ \*\*/.test(saidOf(listH)) && /Part 2 of/.test(saidOf(listH)) && /running, \*\*\d+h \d\dm\*\*/.test(saidOf(listH)), saidOf(listH).slice(0, 200));

    // 2 · /session by name: the leaves that answered "No quest #null" now reach the run
    const nNote = await fire({ commandName: 'session', options: { _sub: 'note', name: 'The Drowned Bell', text: 'They found the bell.' }, userId: 'U1', channel: chanH });
    const nShow = await fire({ commandName: 'session', options: { _sub: 'show', name: 'The Drowned Bell' }, userId: PLAIN, member: plainM, channel: chanH });
    const nRally = await fire({ commandName: 'session', options: { _sub: 'rally', name: 'The Drowned Bell' }, userId: 'U1', channel: chanH });
    const nPause = await fire({ commandName: 'run', options: { _group: 'time', _sub: 'pause', name: 'The Drowned Bell' }, userId: 'U1', channel: chanH });
    const pausedL = qrow(lg.row?.number)?.paused;
    const nResume = await fire({ commandName: 'run', options: { _group: 'time', _sub: 'resume', name: 'The Drowned Bell' }, userId: 'U1', channel: chanH });
    const nPlain = await fire({ commandName: 'session', options: { _sub: 'note', name: 'The Drowned Bell', text: 'sneaky' }, userId: PLAIN, member: plainM, channel: chanH });
    const nTypo = await fire({ commandName: 'session', options: { _sub: 'note', name: 'The Drownd Bel', text: 'typo' }, userId: 'U1', channel: chanH });
    ok('a mistyped name in a shared channel is an error, not the newest run there', /No listing|not found|No quest/i.test(saidOf(nTypo)) && !evs(lg.row?.number, 'note').some(t => /typo/.test(t)), saidOf(nTypo).slice(0, 80));
    const inRoom = lg.room ? await fire({ commandName: 'session', options: { _sub: 'note', text: 'Said in the room.' }, userId: 'U1', channel: lg.room }) : { replies: [] };
    const allSaid = [nNote, nShow, nRally, nPause, nResume, inRoom].map(saidOf).join(' | ');
    ok('/session note, show and rally, and /run time pause and resume, reach an instance by name; in its thread no name is needed; show is anyone\'s, the rest the GM\'s',
      !/No quest #null|no runs yet/.test(allSaid) && evs(lg.row?.number, 'note').some(t => /They found the bell/.test(t)) && evs(lg.row?.number, 'note').some(t => /Said in the room/.test(t))
        && /Drowned Bell/.test(saidOf(nShow)) && pausedL === 1 && qrow(lg.row?.number)?.paused === 0 && /Only GMs work a run/.test(saidOf(nPlain)) && !evs(lg.row?.number, 'note').some(t => /sneaky/.test(t)),
      `${allSaid.replace(/\s+/g, ' ').slice(0, 260)} · paused ${pausedL}→${qrow(lg.row?.number)?.paused} · plain ${saidOf(nPlain).slice(0, 40)}`);

    // 3 · a board quest started before runs existed is its own run: /session thread opens its room, add seats rather than stages
    dbHandle.prepare("INSERT OR REPLACE INTO quests (guild_id, number, name, status, kind, created_at, run_channel_id, gm_id) VALUES ('G1', 950, 'Old Road', 'active', 'quest', ?, 'CH8', 'U1')").run(Date.now());
    dbHandle.prepare("INSERT OR REPLACE INTO quest_members (guild_id, number, user_id, state) VALUES ('G1', 950, 'U2', 'party')").run();
    const th950 = await fire({ commandName: 'session', options: { _sub: 'thread', name: 'Old Road' }, userId: 'U1', channel: chanH });
    const room950 = qrow(950)?.run_thread_id ? channelsById.get(qrow(950).run_thread_id) : null;
    const add950 = await fire({ commandName: 'session', options: { _sub: 'add', name: 'Old Road', user: P4 }, userId: 'U1', channel: chanH });
    const seat950 = dbHandle.prepare("SELECT state FROM quest_members WHERE guild_id='G1' AND number=950 AND user_id=?").get(P4)?.state;
    ok('/session thread opens the room for a run that has none; on a running listing add seats, never stages',
      !!room950 && qrow(950)?.run_thread_id === room950.id && /Old Road/.test(saidOf(th950)) && seat950 === 'party' && !/staged/.test(saidOf(add950)),
      `${saidOf(th950).slice(0, 80)} · thread ${qrow(950)?.run_thread_id} · seat ${seat950} · ${saidOf(add950).slice(0, 80)}`);

    // 4 · /instance start quest: adopts a running board quest: a room, and recording
    dbHandle.prepare("INSERT OR REPLACE INTO quests (guild_id, number, name, status, kind, created_at, run_channel_id, gm_id) VALUES ('G1', 951, 'Long Road', 'active', 'quest', ?, 'CH8', 'U1')").run(Date.now());
    dbHandle.prepare("INSERT OR REPLACE INTO quest_members (guild_id, number, user_id, state) VALUES ('G1', 951, 'U2', 'party')").run();
    dbHandle.prepare("INSERT OR REPLACE INTO quests (guild_id, number, name, status, kind, created_at) VALUES ('G1', 952, 'Not Begun', 'open', 'quest', ?)").run(Date.now());
    const adopt = await fire({ commandName: 'instance', options: { quest: 951, record: true }, userId: 'U1', channel: chanH });
    const room951 = qrow(951)?.run_thread_id ? channelsById.get(qrow(951).run_thread_id) : null;
    const adoptNo = await fire({ commandName: 'instance', options: { quest: 952 }, userId: 'U1', channel: chanH });
    ok('/instance start quest: gives a running board quest its room and turns recording on; one not running is refused',
      !!room951 && qrow(951)?.run_thread_id === room951.id && qrow(951)?.record_all === 1 && /now has its room/.test(saidOf(adopt)) && /Everything said in its thread is now recorded/.test(saidOf(adopt))
        && /is not running/.test(saidOf(adoptNo)),
      `${saidOf(adopt).slice(0, 120)} · rec ${qrow(951)?.record_all} · ${saidOf(adoptNo).slice(0, 60)}`);
    // record:true \u2014 what is typed in the room joins the log; a typed roll does not become a line
    replies.length = 0;
    if (room951) {
      for (const fn of listeners.messageCreate || []) await fn(mkIn(room951, 'We press on through the rain.'));
      for (const fn of listeners.messageCreate || []) await fn(mkIn(room951, 'r 1d20'));
    }
    await settle();
    if (room951) {
      for (const fn of listeners.messageCreate || []) await fn(mkIn(room951, 'str'));
      for (const fn of listeners.messageCreate || []) await fn(mkIn(room951, 'Look out, <@100000000000000002>!'));
    }
    const rec951 = evs(951, 'talk');
    ok('a recorded room keeps what is typed there as talk, in the speaker\'s name, mentions named not carried; typed rolls and stat shorthand stay out',
      rec951.some(t => /^HeroU2: We press on through the rain\.$/.test(t)) && !rec951.some(t => /r 1d20|: str$/.test(t))
        && rec951.some(t => /^HeroU2: Look out, @someone!$/.test(t)) && !evs(951, 'rp').some(t => /press on/.test(t)),
      JSON.stringify(rec951));
    dbHandle.prepare("INSERT OR REPLACE INTO quests (guild_id, number, name, status, kind, created_at, run_channel_id, gm_id) VALUES ('G1', 953, 'Shared Road', 'active', 'quest', ?, 'CH8', 'U1')").run(Date.now());
    dbHandle.prepare("UPDATE guild_config SET quest_instance_forum=NULL WHERE guild_id='G1'").run();
    const recNo = await fire({ commandName: 'instance', options: { quest: 953, record: true }, userId: 'U1', channel: chanH });
    dbHandle.prepare("UPDATE guild_config SET quest_instance_forum='FORUM1' WHERE guild_id='G1'").run();
    for (const fn of listeners.messageCreate || []) await fn(mkIn(chanH, 'A bystander says hello.', 'U9'));
    ok('a run with no thread of its own is not recorded \u2014 a shared channel would record bystanders',
      qrow(953)?.record_all !== 1 && /recording needs the run\u2019s own thread/.test(saidOf(recNo)) && !evs(953, 'talk').length, `${saidOf(recNo).slice(0, 140)} · rec ${qrow(953)?.record_all}`);
    const recOff = await fire({ commandName: 'instance', options: { quest: 951, record: false }, userId: 'U1', channel: chanH });
    if (room951) for (const fn of listeners.messageCreate || []) await fn(mkIn(room951, 'Off the record now.'));
    await settle();
    ok('record:false turns it off again, and the room is told', qrow(951)?.record_all === 0 && !evs(951, 'talk').some(t => /Off the record/.test(t)) && sent.some(x => x.channel === room951?.id && /no longer recorded/.test(x.content)), saidOf(recOff).slice(0, 80));

    // 5 · `to:` takes people, an order and a group; the box's Groups list does the same
    guild.members.search = async ({ query }) => new Map(/^ald/i.test(query) ? [['100000000000000002', { id: '100000000000000002', nickname: 'Aldric', displayName: 'Aldric', user: { id: '100000000000000002', username: 'aldric', globalName: 'Aldric' } }]] : []);
    if (!dbHandle.prepare("SELECT 1 FROM npcs WHERE guild_id='G1' AND name='Dockmaster'").get()) await fire({ commandName: 'npc', options: { _sub: 'create', name: 'Dockmaster', str: 2 }, userId: 'U1' });
    let before = sent.length;
    const sayG = await fire({ commandName: 'npc', options: { _sub: 'say', name: 'Dockmaster', speech: 'To arms!', to: '@Aldric, White Knights, The Falconers, Zed' }, userId: 'U1', channel: chanH });
    const lineG = sinceIn('CH8', before).find(m => m.webhookId);
    const pingedG = lineG?.allowedMentions?.users || [];
    ok('`to:` on /npc say names a person, a knight order and a group \u2014 every living player in them \u2014 and says what it could not place',
      [P3, P5, P4, '100000000000000002'].every(id => (lineG?.content || '').includes(`<@${id}>`) && pingedG.includes(id)) && (lineG?.allowedMentions?.parse || []).length === 0
        && /White Knights/.test(saidOf(sayG)) && /The Falconers/.test(saidOf(sayG)) && /Nobody here goes by \*\*Zed\*\*/.test(saidOf(sayG)),
      `${JSON.stringify(lineG?.content)} · ${JSON.stringify(pingedG)} · ${saidOf(sayG).slice(0, 120)}`);
    guild.members.search = async ({ query }) => new Map(/^ald/i.test(query) ? [['100000000000000002', { id: '100000000000000002', nickname: 'Aldric', displayName: 'Aldric', user: { id: '100000000000000002', username: 'aldric', globalName: 'Aldric' } }]]
      : /^gold/i.test(query) ? [['100000000000000006', { id: '100000000000000006', nickname: 'Gold', displayName: 'Gold', user: { id: '100000000000000006', username: 'gold', globalName: 'Gold' } }]] : []);
    before = sent.length;
    const sayAnd = await fire({ commandName: 'npc', options: { _sub: 'say', name: 'Dockmaster', speech: 'You two.', to: 'Gold Knights & Aldric, <@&555>, @everyone' }, userId: 'U1', channel: chanH });
    const lineAnd = sinceIn('CH8', before).find(m => m.webhookId);
    ok('`to:` reads "and" and "&" between names, takes a person only by their whole name, says an order with nobody living, and owns up to dropped roles',
      (lineAnd?.content || '').includes('<@100000000000000002>') && !(lineAnd?.content || '').includes('<@100000000000000006>') && !(lineAnd?.content || '').includes('<@&555>')
        && /Nobody living stands in \*\*Gold Knights\*\*/.test(saidOf(sayAnd)) && /never pinged from a line/.test(saidOf(sayAnd)),
      `${JSON.stringify(lineAnd?.content)} · ${saidOf(sayAnd).slice(0, 200)}`);
    const sayAlone = await fire({ commandName: 'npc', options: { _sub: 'say', name: 'Dockmaster', to: '@Aldric' }, userId: 'U1', channel: chanH });
    ok('`to:` with nothing to say is refused, not dropped by the box', /Nothing to say/.test(saidOf(sayAlone)) && !modalOf(sayAlone), saidOf(sayAlone).slice(0, 80));
    const boxG = await fire({ isButton: true, customId: idsOf(lineG).find(id => id.startsWith('npcx:')), message: lineG, userId: 'U1', channel: chanH });
    before = sent.length;
    // A box opened before build R still has its Groups list: a pick from it is honoured.
    await fire({ isModal: true, customId: 'npcsay:Dockmaster', fields: { action: '', speech: 'Falconers, to me.' }, users: { to: [] }, selects: { offer: [], groups: ['g:The Falconers', 'o:White Knight'] }, userId: 'U1', channel: chanH });
    const lineB = sinceIn('CH8', before).find(m => m.webhookId);
    ok('the speak-as box has the Raw box where the Groups list was, beside a To picker of twenty-five; a group pick from a box opened before is still pinged whole',
      'raw' in modalFieldsOf(boxG) && !('groups' in modalFieldsOf(boxG)) && 'to' in modalFieldsOf(boxG) && [P4, P3, P5].every(id => (lineB?.content || '').includes(`<@${id}>`)),
      `${JSON.stringify(Object.keys(modalFieldsOf(boxG)))} · ${JSON.stringify(lineB?.content)}`);
    const acTo = async (cmd, typed) => ((await fire({ commandName: cmd, isAutocomplete: true, options: { ...(cmd === 'npc' ? { _sub: 'say' } : {}), _focused: 'to', _focusedValue: typed }, userId: 'U1', channel: chanH })).replies.find(r => r.autocomplete)?.autocomplete || []);
    const acW = await acTo('npc', 'whit'), acF = await acTo('npc', '@Aldric, fal'), acA = await acTo('rp', 'ald');
    ok('`to:` on /npc say and /rp completes as it is typed: the knight orders, the groups, people \u2014 the piece after the last comma, the ones before kept',
      acW.some(c => c.value === 'White Knights') && acF.some(c => c.value === '@Aldric, The Falconers') && !acF.some(c => c.value === '@Aldric, @Aldric') && acA.some(c => c.value === '@Aldric'),
      `${JSON.stringify(acW.map(c => c.value))} · ${JSON.stringify(acF.map(c => c.value))} · ${JSON.stringify(acA.map(c => c.value))}`);
    ok('every NPC line keeps its buttons now \u2014 the newest-only rule is gone', idsOf(lineG).some(id => id.startsWith('npcreply:')) && idsOf(lineB).some(id => id.startsWith('npcreply:')), `${JSON.stringify(idsOf(lineG))}`);

    // 6 · /rp rolls: a stat in the server's own terms, dice, saved for rr; a player's to: is refused
    before = sent.length;
    const rpR = await fire({ commandName: 'rp', options: { action: 'heaves at the gate', roll: 'str', dice: '2d6+1' }, userId: 'U2', channel: chanH });
    const lineR = sinceIn('CH8', before).find(m => m.webhookId);
    const lastR = dbHandle.prepare("SELECT notation, label FROM roll_history WHERE guild_id='G1' AND channel_id='CH8' AND user_id='U2'").get();
    replies.length = 0;
    for (const fn of listeners.messageCreate || []) await fn(mkIn(chanH, 'rr'));
    const rrSaid = replies.map(x => x.content || '').join(' ');
    ok('/rp roll:str dice:2d6+1 posts the words with both rolls beneath, saves the stat roll for rr, and carries Reply',
      /^\*heaves at the gate\*\n\n🎲 (?:🔴 |🟡 )?\*\*STR\*\* — 1d20\+4 → \[\d+\] \+4 = /.test(lineR?.content || '') && /\n🎲 2d6\+1 → \[\d+, \d+\] \+1 = /.test(lineR?.content || '')
        && lastR?.notation === '1d20+4' && /reroll/i.test(rrSaid + JSON.stringify(replies)) && idsOf(lineR).includes('rpreply') && /`rr` rerolls/.test(saidOf(rpR)),
      `${JSON.stringify(lineR?.content)} · last ${JSON.stringify(lastR)} · rr ${rrSaid.slice(0, 60)} · ${saidOf(rpR).slice(0, 80)}`);
    const rpTo = await fire({ commandName: 'rp', options: { speech: 'Hey', to: '@Aldric' }, userId: PLAIN, member: plainM, channel: chanH });
    const rpBad = await fire({ commandName: 'rp', options: { speech: 'x', roll: 'cha' }, userId: 'U2', channel: chanH });
    const rpDice = await fire({ commandName: 'rp', options: { speech: 'x', dice: 'lots' }, userId: 'U2', channel: chanH });
    const rpBoxP = await fire({ commandName: 'rp', options: {}, userId: PLAIN, member: plainM, channel: chanH });
    const rpBoxG = await fire({ commandName: 'rp', options: {}, userId: 'U1', channel: chanH });
    ok('a player\'s /rp pings nobody: to: is refused and their box has no To picker; a GM\'s box has one; a stat the server lacks and dice that do not read are refused',
      /`to:` is the GM/.test(saidOf(rpTo)) && !('to' in modalFieldsOf(rpBoxP)) && 'roll' in modalFieldsOf(rpBoxP) && 'dice' in modalFieldsOf(rpBoxP) && 'to' in modalFieldsOf(rpBoxG)
        && /not a stat here/.test(saidOf(rpBad)) && /Dice read like/.test(saidOf(rpDice)),
      `${saidOf(rpTo).slice(0, 50)} · ${JSON.stringify(Object.keys(modalFieldsOf(rpBoxP)))} · ${JSON.stringify(Object.keys(modalFieldsOf(rpBoxG)))} · ${saidOf(rpBad).slice(0, 40)} · ${saidOf(rpDice).slice(0, 40)}`);

    // 7 · a stat roll answers the check the GM called on that player here, on the card's terms, and darkens its button
    const cardH = await chanH.send({ content: '🎯 **Check** — STR vs DC 30', components: [] });
    cardH.components = [{ components: [{ customId: 'dcroll:U2:str:30:normal:0:0:0:0:0', label: 'userU2 — roll', style: 1, disabled: false }] }];
    before = sent.length;
    const rpDc = lg.room ? null : null;
    const ans = await fire({ commandName: 'rp', options: { speech: 'Stand aside.', roll: 'str' }, userId: 'U2', channel: chanH });
    const lineDc = sinceIn('CH8', before).find(m => m.webhookId);
    const darkened = (cardH.components?.[0]?._d?.components?.[0]?._d?.disabled === true);
    ok('a stat roll in /rp answers an open check on the card\'s terms: the DC line beneath the words, the button darkened, no rr save',
      /answered the check/.test(saidOf(ans)) && /\n\n🎯 STR vs \*\*DC 30\*\*\n🎲 /.test(lineDc?.content || '') && /❌ \*\*Fail\*\*|💀 \*\*Critical Fail\*\*|🌟/.test(lineDc?.content || '') && darkened,
      `${saidOf(ans).slice(0, 60)} · ${JSON.stringify(lineDc?.content)} · dark ${darkened}`);
    const cardD = await chanH.send({ content: '🎯 **Check** — DEX vs DC 30', components: [] });
    cardD.components = [{ components: [{ customId: 'dcroll:U2:dex:30:normal:0:0:0:0:0', label: 'userU2 — roll', style: 1, disabled: false }] }];
    before = sent.length;
    const ansD = await fire({ commandName: 'rp', options: { action: 'ducks', roll: 'dex' }, userId: 'U2', channel: chanH });
    const lineD = sinceIn('CH8', before).find(m => m.webhookId);
    const pressD = await fire({ isButton: true, customId: 'dcroll:U2:dex:30:normal:0:0:0:0:0', message: { id: nextId(), content: 'x', components: [{ components: [{ customId: 'dcroll:U2:dex:30:normal:0:0:0:0:0', label: 'roll', style: 1 }] }] }, userId: 'U2', channel: chanH });
    ok('a DEX check answers \u2014 from /rp and from its own button (dex is a stat, not dice notation)',
      /answered the check/.test(saidOf(ansD)) && /🎯 DEX vs \*\*DC 30\*\*/.test(lineD?.content || '') && cardD.components?.[0]?._d?.components?.[0]?._d?.disabled === true
        && !/no longer reads/.test(saidOf(pressD)) && /DEX vs \*\*DC 30\*\*/.test(saidOf(pressD)),
      `${saidOf(ansD).slice(0, 60)} · ${JSON.stringify(lineD?.content)} · press ${saidOf(pressD).slice(0, 80)}`);
    before = sent.length;
    await fire({ commandName: 'rp', options: { speech: 'Again.', roll: 'str' }, userId: 'U2', channel: chanH });
    const lineDc2 = sinceIn('CH8', before).find(m => m.webhookId);
    ok('a darkened check is answered once: the next stat roll is an ordinary roll', /🎲 (?:🔴 |🟡 )?\*\*STR\*\*/.test(lineDc2?.content || '') && !/DC 30/.test(lineDc2?.content || ''), JSON.stringify(lineDc2?.content));

    // 8 · Reply on an /rp line opens the box as a reply; the reply jumps back to it
    const rRp = await fire({ isButton: true, customId: 'rpreply', message: lineR, userId: PLAIN, member: plainM, channel: chanH });
    before = sent.length;
    const rSub = await fire({ isModal: true, customId: modalOf(rRp) || 'x', fields: { action: '', speech: 'I will hold the gate.' }, selects: { roll: [] }, userId: PLAIN, member: plainM, channel: chanH });
    const lineRe = sinceIn('CH8', before).find(m => m.webhookId);
    ok('Reply on an /rp line opens the box titled to its writer, and the reply carries a header that jumps back to the line',
      modalOf(rRp) === `rpform:${lineR?.id}` && (lineRe?.content || '').startsWith(`-# ↪ replying to [userU2](https://discord.com/channels/G1/CH8/${lineR?.id})\n"I will hold the gate."`) && idsOf(lineRe).includes('rpreply'),
      `${modalOf(rRp)} · ${JSON.stringify(lineRe?.content)}`);
    // An NPC line's Reply, answered from a thread with no webhook to be had: the bot's own post, name line and all
    const npcLineH = lineG;
    const rN = await fire({ isButton: true, customId: idsOf(npcLineH).find(id => id.startsWith('npcreply:')), message: npcLineH, userId: 'U2', channel: chanH });
    before = sent.length;
    await fire({ isModal: true, customId: modalOf(rN) || 'x', fields: { action: 'salutes', speech: '' }, selects: { roll: ['str'] }, userId: 'U2', channel: chanH });
    const lineRN = sinceIn('CH8', before).find(m => m.webhookId);
    ok('a reply to an NPC line jumps back to the NPC, with its roll beneath', (lineRN?.content || '').startsWith(`-# ↪ replying to [Dockmaster](https://discord.com/channels/G1/CH8/${npcLineH?.id})\n*salutes*\n\n🎲 `) && /\n\n🎲 (?:🔴 |🟡 )?\*\*STR\*\*/.test(lineRN?.content || ''), JSON.stringify(lineRN?.content));

    // 9 · /edit: a line carrying only roleplay buttons is listed; a player edits only their words
    const listE = await fire({ commandName: 'edit', options: {}, userId: PLAIN, member: plainM, channel: chanH });
    const listEIds = (listE.replies[0]?.components || []).flatMap(r => ((r._d || r).components || []).flatMap(c => ((c._d || c).options || []).map(o => o.value)));
    const pickE = await fire({ isSelect: true, customId: 'editpick', values: [lineRe?.id], message: { id: nextId(), content: '', components: [] }, userId: PLAIN, member: plainM, channel: chanH });
    const shownE = modalFieldsOf(pickE).text;
    await fire({ isModal: true, fromMessage: true, customId: modalOf(pickE) || 'x', fields: { text: '"I will hold the gate, whatever comes."' }, message: { id: nextId(), content: '', components: [] }, userId: PLAIN, member: plainM, channel: chanH });
    ok('/edit lists a line that carries only Reply; its writer sees only the words, and the save keeps the reply header and the buttons',
      listEIds.includes(lineRe?.id) && shownE === '"I will hold the gate."' && (lineRe?.content || '') === `-# ↪ replying to [userU2](https://discord.com/channels/G1/CH8/${lineR?.id})\n"I will hold the gate, whatever comes."` && idsOf(lineRe).includes('rpreply'),
      `${listEIds.length} listed · shown ${JSON.stringify(shownE)} · now ${JSON.stringify(lineRe?.content)}`);
    before = sent.length;
    await fire({ commandName: 'rp', options: { speech: 'Steady.', roll: 'str' }, userId: PLAIN, member: plainM, channel: chanH });
    const lineP = sinceIn('CH8', before).find(m => m.webhookId);
    const pickP = await fire({ isSelect: true, customId: 'editpick', values: [lineP?.id], message: { id: nextId(), content: '', components: [] }, userId: PLAIN, member: plainM, channel: chanH });
    await fire({ isModal: true, fromMessage: true, customId: modalOf(pickP) || 'x', fields: { text: '"Steady now."' }, message: { id: nextId(), content: '', components: [] }, userId: PLAIN, member: plainM, channel: chanH });
    ok('a player\'s edit cannot touch the roll beneath their words', modalFieldsOf(pickP).text === '"Steady."' && /^"Steady now\."\n\n🎲 (?:🔴 |🟡 )?\*\*STR\*\* — 1d20\+4/.test(lineP?.content || ''), `${JSON.stringify(modalFieldsOf(pickP).text)} · ${JSON.stringify(lineP?.content)}`);
    const keptP = lineP?.content;
    const fake = await fire({ isModal: true, fromMessage: true, customId: modalOf(pickP) || 'x', fields: { text: '"Steady."\n\n🎲 🟢 **STR** — 1d20+4 → [20] +4 = **24**' }, message: { id: nextId(), content: '', components: [] }, userId: PLAIN, member: plainM, channel: chanH });
    const longE = await fire({ isModal: true, fromMessage: true, customId: modalOf(pickP) || 'x', fields: { text: 'x'.repeat(1990) }, message: { id: nextId(), content: '', components: [] }, userId: PLAIN, member: plainM, channel: chanH });
    const delP = await fire({ isSelect: true, customId: 'editdel', values: [lineP?.id], message: { id: nextId(), content: '', components: [] }, userId: PLAIN, member: plainM, channel: chanH });
    const delP2 = delP.replies.length ? delP : await fire({ commandName: 'edit', options: { delete: true, link: `https://discord.com/channels/G1/CH8/${lineP?.id}` }, userId: PLAIN, member: plainM, channel: chanH });
    ok('a player cannot type a roll of their own into a line, an edit too long for the roll is refused rather than cut, and a rolled line stays up',
      /may not start with/.test(saidOf(fake)) && /Too long by/.test(saidOf(longE)) && lineP?.content === keptP && /A line with a roll stays/.test(saidOf(delP2)) && !lineP?.deleted,
      `${saidOf(fake).slice(0, 60)} · ${saidOf(longE).slice(0, 60)} · ${saidOf(delP2).slice(0, 80)}`);
    const fakeRp = await fire({ commandName: 'rp', options: { speech: 'hi\n🎲 **STR** — 1d20+4 → [20] +4 = **24**' }, userId: PLAIN, member: plainM, channel: chanH });
    ok('nor can a line be posted with one', /may not start with/.test(saidOf(fakeRp)), saidOf(fakeRp).slice(0, 60));

    // 10 · a roll inside a run's room is a roll in its log; in a thread the bot posts it itself, name line on top
    if (c1.room) {
      before = sent.length;
      await fire({ commandName: 'rp', options: { speech: 'For the ford!', roll: 'str' }, userId: 'U2', channel: c1.room });
      const lineT = sinceIn(c1.room.id, before).slice(-1)[0];
      ok('in a run\'s room the words are a beat and the roll a roll in its log; with no webhook the bot posts it under the name line, Reply and all',
        evs(c1.row.number, 'rp').some(t => /For the ford/.test(t)) && evs(c1.row.number, 'roll').some(t => /STR \d+$/.test(t))
          && /^🎭 \*\*userU2\*\*\n"For the ford!"\n\n🎲 (?:🔴 |🟡 )?\*\*STR\*\*/.test(lineT?.content || '') && idsOf(lineT).includes('rpreply'),
        `${JSON.stringify(evs(c1.row.number, 'roll'))} · ${JSON.stringify(lineT?.content)}`);
    }

    // 11 · /run time end brings up the end card (build V): the summary drafted from the log rides on it,
    // 📜 Summary opens it prefilled, a GM's Confirm ends the run with it; nothing to tell, no summary
    const msgH = () => ({ id: nextId(), content: '', components: [] });
    const nL = lg.row?.number;
    const endL = await fire({ commandName: 'run', options: { _group: 'time', _sub: 'end', name: 'The Drowned Bell' }, userId: 'U1', channel: chanH });
    const endIds = idsOf(endL.replies[0]);
    const editL = await fire({ isButton: true, customId: `rend:sum:${nL}:e`, message: msgH(), userId: 'U1', channel: chanH });
    const formL = await fire({ isModal: true, fromMessage: true, customId: `rendf:sum:${nL}:e`, fields: { summary: 'The bell rang once, and was still.' }, message: msgH(), userId: 'U1', channel: chanH });
    const midL = qrow(nL)?.status;
    const doneL = await fire({ isButton: true, customId: `rend:ok:${nL}:e`, message: msgH(), userId: 'U1', channel: chanH });
    ok('/run time end brings up the end card: a summary drafted from the log \u2014 the beats, not the seating \u2014 that 📜 Summary opens prefilled; nothing ends until Confirm, which completes the run',
      /drafted from the log/.test(saidOf(endL)) && /They found the bell/.test(saidOf(endL)) && !/is seated/.test(saidOf(endL))
        && [`rend:ok:${nL}:e`, `rend:rw:${nL}:e`, `rend:sum:${nL}:e`, `rend:no:${nL}:e`, `rend:who:${nL}:e`].every(id => endIds.includes(id))
        && modalOf(editL) === `rendf:sum:${nL}:e` && /They found the bell/.test(modalFieldsOf(editL).summary || '') && /The bell rang once/.test(saidOf(formL))
        && midL === 'active' && qrow(nL)?.status === 'completed' && /complete/.test(saidOf(doneL)),
      `${saidOf(endL).replace(/\s+/g, ' ').slice(0, 160)} · ${endIds} · ${modalOf(editL)} · ${midL}/${qrow(nL)?.status}`);
    const n2 = c2.row?.number;
    const endC2 = await fire({ commandName: 'run', options: { _group: 'time', _sub: 'end', name: 'The Bridge Falls' }, userId: 'U1', channel: chanH });
    const plainUse = await fire({ isButton: true, customId: `rend:ok:${n2}:e`, message: msgH(), userId: PLAIN, member: plainM, channel: chanH });
    const okC2 = await fire({ isButton: true, customId: `rend:ok:${n2}:e`, message: msgH(), userId: 'U1', channel: chanH });
    ok('a run with nothing to tell offers no summary; only a GM settles it',
      /No summary/.test(saidOf(endC2)) && /Only a GM settles/.test(saidOf(plainUse)) && qrow(n2)?.status === 'completed' && /complete/.test(saidOf(okC2)),
      `${saidOf(endC2).replace(/\s+/g, ' ').slice(0, 160)} · ${saidOf(plainUse).slice(0, 60)} · ${qrow(n2)?.status}`);
    const n1 = c1.row?.number;
    const endC1 = await fire({ commandName: 'run', options: { _group: 'time', _sub: 'end', name: 'The Ford Holds' }, userId: 'U1', channel: chanH });
    const usedC1 = await fire({ isButton: true, customId: `rend:ok:${n1}:e`, message: msgH(), userId: 'U1', channel: chanH });
    const again = await fire({ isButton: true, customId: `rend:ok:${n1}:e`, message: msgH(), userId: 'U1', channel: chanH });
    ok('Confirm completes the run with the drafted tale left as it was; a second press finds it ended',
      /drafted from the log/.test(saidOf(endC1)) && qrow(n1)?.status === 'completed' && /complete/.test(saidOf(usedC1)) && /has already ended/.test(saidOf(again)),
      `${qrow(n1)?.status} · ${saidOf(again).slice(0, 60)}`);

    guild.members.fetch = realFetchH; delete guild.members.search;
    const threwH = loggedH.filter(l => /ReferenceError|TypeError|is not a function|Cannot read|is not defined|SqliteError|no such column/.test(l));
    console.error = realErrH;
    ok('nothing in the H walk threw', threwH.length === 0, threwH.slice(0, 3).join('\n        '));
  }

  // ── Build I (2026-11-07): played: and part:, advantage on several dice,
  // the talk corrected and raw, answering as an NPC, the GM run archive, and
  // a 5e server through every shared system ─────────────────────────────
  if (dbHandle) {
    const realErrI = console.error; const loggedI = [];
    console.error = (...a) => { loggedI.push(a.map(x => (x && x.stack) ? x.stack.split('\n').slice(0, 2).join(' | ') : String(x)).join(' ')); };
    const idsOf = (m) => (m?.components || []).flatMap(row => ((row._d || row).components || []).map(b => (b._d || b).customId || ''));
    const saidOf = (r) => r.replies.map(x => x.content || '').join(' ');
    const allOf = (r) => r.replies.map(x => JSON.stringify(x)).join(' ');
    const modalOf = (r) => r.replies.find(x => x.modal)?.modal || null;
    const sinceIn = (cid, n) => sent.slice(n).filter(x => x.channel === cid).map(x => x.msg);
    const settle = async () => { for (let i = 0; i < 80; i++) await new Promise(r => setImmediate(r)); };
    const qrow = (n) => dbHandle.prepare("SELECT * FROM quests WHERE guild_id='G1' AND number=?").get(n);
    const PLAIN = 'U8';
    const plainM = { id: PLAIN, roles: { cache: new Map() }, permissions: { has: () => false } };
    const realFetchI = guild.members.fetch;
    guild.members.fetch = async (uid) => { const mb = await realFetchI(uid); if (uid === PLAIN) { mb.permissions = { has: () => false }; mb.roles = { cache: new Map() }; } return mb; };
    const chanI = new FakeChannel('CH9', 0, 'i-walk', guild); channelsById.set(chanI.id, chanI);
    const mkIn = (ch, text, uid = 'U2', g = guild) => ({ id: nextId(), content: text, author: { id: uid, bot: false, username: `user${uid}` }, guild: g, channel: ch, channelId: ch.id,
      member: { id: uid, displayName: `Hero${uid}`, roles: { cache: new Map() }, permissions: { has: () => true } }, attachments: { size: 0, first: () => null }, client,
      reply: async (p) => { replies.push(norm(p)); return { id: nextId() }; } });
    const typed = async (ch, text, uid, g = guild) => { replies.length = 0; for (const fn of listeners.messageCreate || []) await fn(mkIn(ch, text, uid, g)); await settle(); return replies.map(x => JSON.stringify(x)).join(' '); };
    const openInstI = async (options, users = ['U2']) => {
      // Build V: /instance asks, step by step; the roster comes last.
      const w = await walkInstance({ ...instanceWalkArgs(options), userId: 'U1', channel: chanI });
      const r0 = w.last;
      const menu = (r0.replies[0]?.components || [])[0]?._d?.components?.[0]?._d || {};
      const key = String(menu.customId || '').split(':')[1];
      if (!key) return { r0, row: null };
      await fire({ isSelect: true, customId: menu.customId, values: users, message: { id: nextId(), content: 'x', components: [] }, userId: 'U1', channel: chanI });
      await fire({ isButton: true, customId: `encgo:${key}`, message: { id: nextId(), content: 'x', components: [] }, userId: 'U1', channel: chanI });
      return { r0, row: dbHandle.prepare("SELECT * FROM quests WHERE guild_id='G1' AND name=? ORDER BY created_at DESC, number DESC LIMIT 1").get(options.name) };
    };

    // 1 · played: banks an older quest's time; part: makes an instance a chapter
    const lgP = await openInstI({ name: 'The Long Siege', as: 'legacy', played: '2h30m' });
    const lgBad = (await walkInstance({ ...instanceWalkArgs({ name: 'Bad Clock', as: 'legacy', played: 'soon' }), userId: 'U1', channel: chanI })).last;
    ok('/instance\'s older quest banks the time already played into the run\'s clock and says so; a time that does not read is refused',
      lgP.row?.played_ms === 9000000 && Number(lgP.row?.elapsed_ms) >= 9000000 && /2h 30m played already/.test(saidOf(lgP.r0)) && /reads like/.test(saidOf(lgBad)),
      `${lgP.row?.played_ms} · ${lgP.row?.elapsed_ms} · ${saidOf(lgP.r0).slice(0, 120)} · ${saidOf(lgBad).slice(0, 80)}`);
    const sp1 = await openInstI({ name: 'Side Path' });
    const sp2 = await openInstI({ name: 'Side Path Two' });
    const addP = await fire({ commandName: 'campaign', options: { _sub: 'add', campaign: 'The Probe War', quest: sp1.row?.number, part: 7 }, userId: 'U1', channel: chanI });
    const asChapter = qrow(sp1.row?.number);
    const addP2 = await fire({ commandName: 'campaign', options: { _sub: 'add', campaign: 'The Probe War', quest: sp2.row?.number, part: 7 }, userId: 'U1', channel: chanI });
    const addBoard = await fire({ commandName: 'campaign', options: { _sub: 'add', campaign: 'The Probe War', quest: 950, part: 2 }, userId: 'U1', channel: chanI });
    const remP = await fire({ commandName: 'campaign', options: { _sub: 'remove', quest: sp1.row?.number }, userId: 'U1', channel: chanI });
    const afterRem = qrow(sp1.row?.number);
    ok('/campaign add part: makes an instance a numbered chapter, says when the part is already there, refuses a board quest; unlinked, a chapter stands alone again',
      asChapter?.instance_kind === 'chapter' && asChapter?.part === 7 && !!asChapter?.campaign_id && /Part 7 of/.test(saidOf(addP))
        && /already there/.test(saidOf(addP2)) && /is for runs opened with/.test(saidOf(addBoard)) && qrow(950)?.instance_kind !== 'chapter'
        && afterRem?.instance_kind === 'encounter' && afterRem?.part == null && !afterRem?.campaign_id && /stands alone again/.test(saidOf(remP)),
      `${asChapter?.instance_kind}/${asChapter?.part} · ${saidOf(addP2).slice(0, 80)} · ${saidOf(addBoard).slice(0, 60)} · ${afterRem?.instance_kind}/${afterRem?.part} · ${saidOf(remP).slice(0, 60)}`);

    // 2 · advantage on several dice: the set twice, the better total kept; /rp dice spend a mark
    const ra = await typed(chanI, 'ra 2d6', 'U2');
    dbHandle.prepare("UPDATE characters SET next_mark='adv' WHERE guild_id='G1' AND user_id='U2'").run();
    let before = sent.length;
    await fire({ commandName: 'rp', options: { speech: 'Two dice.', dice: '2d6' }, userId: 'U2', channel: chanI });
    const lineDice = sinceIn('CH9', before).find(m => m.webhookId);
    const markLeft = dbHandle.prepare("SELECT next_mark FROM characters WHERE guild_id='G1' AND user_id='U2'").get()?.next_mark;
    ok('advantage on 2d6 rolls the set twice, the one not kept struck through; a mark is spent by /rp dice as by any roll',
      /2d6 \(advantage\) → \[\d+, \d+\] ~~\[\d+, \d+\]~~ = /.test(ra) && /2d6 \(advantage\) → \[\d+, \d+\] ~~\[\d+, \d+\]~~/.test(lineDice?.content || '') && !markLeft,
      `${ra.slice(0, 160)} · ${JSON.stringify(lineDice?.content)} · mark ${markLeft}`);

    // 3 · the talk, corrected and raw: an edit corrects, a deletion marks
    await fire({ commandName: 'instance', options: { quest: 951, record: true }, userId: 'U1', channel: chanI });
    const room951 = qrow(951)?.run_thread_id ? channelsById.get(qrow(951).run_thread_id) : null;
    const t1 = mkIn(room951 || chanI, 'We ride at dawn.'), t2 = mkIn(room951 || chanI, 'Nobody saw that.'), t3 = mkIn(room951 || chanI, 'Hold the line.');
    for (const m of [t1, t2, t3]) for (const fn of listeners.messageCreate || []) await fn(m);
    await settle();
    const raw = (t, d) => { for (const fn of listeners.raw || []) fn({ t, d: { guild_id: 'G1', channel_id: room951?.id, ...d } }); };
    raw('MESSAGE_UPDATE', { id: t1.id, content: 'We ride at first light.', author: { id: 'U2', username: 'userU2' }, member: { nick: 'HeroU2' } });
    raw('MESSAGE_DELETE', { id: t2.id });
    raw('MESSAGE_UPDATE', { id: t3.id, content: 'Hold the line.', author: { id: 'U2', username: 'userU2' }, member: { nick: 'HeroU2' } });
    raw('MESSAGE_UPDATE', { id: t3.id, content: 'a bot said this', author: { id: 'BOT', bot: true } });
    const tk = (m) => dbHandle.prepare("SELECT * FROM quest_events WHERE guild_id='G1' AND kind='talk' AND msg_id=?").get(String(m.id));
    ok('an edit to a recorded line corrects it and keeps its first wording; a deletion marks it; an unchanged edit, or a bot\'s, leaves it be',
      !!room951 && tk(t1)?.text === 'HeroU2: We ride at first light.' && tk(t1)?.first_text === 'HeroU2: We ride at dawn.' && tk(t2)?.gone === 1
        && tk(t3)?.first_text == null && tk(t3)?.text === 'HeroU2: Hold the line.',
      JSON.stringify([tk(t1), tk(t2), tk(t3)].map(r => r && { text: r.text, first: r.first_text, gone: r.gone })));

    // 4 · the GM run archive: set, filled with what came before, a thread per GM
    const arch = new FakeChannel('ARCH1', 15, 'gm-run-archive', guild); channelsById.set('ARCH1', arch);
    const setA = await fire({ commandName: 'config', options: { _group: 'channels', _sub: 'gmarchive', forum: arch }, userId: 'U1', channel: chanI });
    for (let i = 0; i < 8; i++) await settle();
    const cfgA = dbHandle.prepare("SELECT gm_run_archive, run_archive_backfilled FROM guild_config WHERE guild_id='G1'").get();
    const archThreads = threads.filter(t => t.parentId === 'ARCH1');
    const u1Thread = archThreads.find(t => /userU1/.test(t.name));
    const filedN = dbHandle.prepare("SELECT COUNT(*) AS c FROM quests WHERE guild_id='G1' AND archive_msg_id IS NOT NULL").get().c;
    const headerA = u1Thread?._starter?.content || '';
    ok('/config channels gmarchive sets the forum and files every finished run already in the bot under its GM; the header holds the totals and what is running now, with its time',
      cfgA?.gm_run_archive === 'ARCH1' && Number(cfgA?.run_archive_backfilled) > 0 && !!u1Thread && filedN >= 2 && /every run they have led/.test(headerA)
        && /Running now/.test(headerA) && /The Long Siege — 2h 3\dm/.test(headerA) && /\d+ runs? · \d+h \d\dm\*\* in all/.test(headerA),
      `${JSON.stringify(cfgA)} · ${archThreads.map(t => t.name).join(',')} · filed ${filedN} · ${headerA.replace(/\s+/g, ' ').slice(0, 260)} · ${saidOf(setA).slice(0, 80)}`);
    before = sent.length;
    const end951 = (await endViaCard({ commandName: 'run', options: { _group: 'time', _sub: 'end', name: 'Long Road' }, userId: 'U1', channel: chanI }, { summary: 'They reached the city walls.' })).done;
    for (let i = 0; i < 4; i++) await settle();
    // The run's home is its own thread, so the story posts there, review button and all \u2014 the talk inside it (build R).
    const pubPost = sent.slice(before).filter(x => x.channel === room951?.id).map(x => x.msg).find(m => (m.files || []).length);
    const pubFiles = [...end951.replies.flatMap(x => x.files || []), ...(pubPost?.files || [])];
    const pubNames = pubFiles.map(f => f?.b?.name || '');
    const post951 = sent.slice(before).filter(x => x.channel === u1Thread?.id).map(x => x.msg).find(m => /Long Road/.test(m.content || '') && (m.files || []).length);
    const postNames = (post951?.files || []).map(f => f?.b?.name || '');
    const fileText = (arr, re) => { const f = (arr || []).find(x => re.test(x?.b?.name || '')); return f?.a ? Buffer.from(f.a).toString('utf8') : ''; };
    const corT = fileText(pubFiles, /talk\.txt$/), rawT = fileText(post951?.files, /-raw\.txt$/);
    const storyBuf = pubFiles.find(f => /story\.pdf$/.test(f?.b?.name || ''))?.a;
    let story = null; try { story = JSON.parse(storyBuf.slice(storyBuf.indexOf('DDICESCROLLv1') + 13).toString('utf8')); } catch {}
    ok('a recorded run\'s talk is in its story \u2014 every word, as the thread reads now, under the speaker\'s name \u2014 with no transcript beside it; the raw one is the GM archive\'s alone, with the story and the record',
      pubNames.some(n => /story\.pdf$/.test(n)) && !pubNames.some(n => /\.txt$/.test(n)) && ['story.pdf', 'record.pdf', 'raw.txt'].every(x => postNames.some(n => n.endsWith(x))) && !postNames.some(n => /talk\.txt$/.test(n))
        && !corT && /HeroU2: We ride at dawn\.\n\s+↳ edited to: We ride at first light\./.test(rawT) && /HeroU2: Nobody saw that\.\n\s+↳ deleted/.test(rawT) && /1 edited, 1 deleted/.test(rawT)
        && /\d+h \d\dm - HeroU2\n[^\n]*[\s\S]*?\nWe ride at first light\.\nHold the line\./.test(story?.body || '') && !/Nobody saw that|We ride at dawn/.test(story?.body || ''),
      `pub ${pubNames.join(',')} · post ${postNames.join(',')} · raw ${rawT.replace(/\s+/g, ' ').slice(0, 200)} · story ${(story?.body || '').replace(/\s+/g, ' ').slice(0, 200)}`);
    const headerB = u1Thread?._starter?.content || '';
    ok('the run\'s post carries its runtime and party, and the header no longer counts it as running',
      /⏱️ \*\*\d+h \d\dm\*\*/.test(post951?.content || '') && /👥 /.test(post951?.content || '') && !/Long Road — \d/.test(headerB) && qrow(951)?.archive_msg_id === post951?.id,
      `${(post951?.content || '').replace(/\s+/g, ' ').slice(0, 200)} · ${headerB.replace(/\s+/g, ' ').slice(0, 160)}`);
    const rv = await fire({ isModal: true, customId: 'fbq:951', fields: { scale: '9', body: 'A fine ride.' }, userId: 'U2', channel: chanI });
    for (let i = 0; i < 3; i++) await settle();
    const rvPost = sent.filter(x => x.channel === u1Thread?.id).map(x => x.msg).find(m => /\*\*Review\*\*/.test(m.content || ''));
    ok('a review of the run answers its post in the archive', !!rvPost && rvPost.replyTo === qrow(951)?.archive_msg_id && /9\/10/.test(rvPost.content) && /A fine ride/.test(rvPost.content),
      `${JSON.stringify(rvPost?.content)} · ${rvPost?.replyTo} vs ${qrow(951)?.archive_msg_id} · ${saidOf(rv).slice(0, 60)}`);

    // 5 · answering as an NPC: 🎭 GM beside 💬 Reply, and /npc say reply:
    if (!dbHandle.prepare("SELECT 1 FROM npcs WHERE guild_id='G1' AND name='Dockmaster'").get()) await fire({ commandName: 'npc', options: { _sub: 'create', name: 'Dockmaster', str: 2 }, userId: 'U1' });
    before = sent.length;
    await fire({ commandName: 'rp', options: { speech: 'Who goes there?' }, userId: 'U2', channel: chanI });
    const lineQ = sinceIn('CH9', before).find(m => m.webhookId);
    const plainGm = await fire({ isButton: true, customId: 'rpnpc', message: lineQ, userId: PLAIN, member: plainM, channel: chanI });
    const gmBox = await fire({ isButton: true, customId: 'rpnpc', message: lineQ, userId: 'U1', channel: chanI });
    const dockKey = require('crypto').createHash('sha1').update('dockmaster').digest('hex').slice(0, 10);
    before = sent.length;
    await fire({ isModal: true, customId: modalOf(gmBox) || 'x', fields: { action: 'squints', speech: 'The harbour watch.' }, selects: { who: [dockKey] }, userId: 'U1', channel: chanI });
    const lineA = sinceIn('CH9', before).find(m => m.webhookId);
    ok('under every /rp line, 🎭 GM beside 💬 Reply: a player is told it is the GM\'s; a GM picks who answers, and the answer jumps back to the line',
      idsOf(lineQ).includes('rpreply') && idsOf(lineQ).includes('rpnpc') && /the GM’s/.test(saidOf(plainGm)) && modalOf(gmBox) === `npcans:CH9:${lineQ?.id}`
        && (lineA?.content || '').startsWith(`-# ↪ replying to [userU2](https://discord.com/channels/G1/CH9/${lineQ?.id})`) && /The harbour watch/.test(lineA?.content || ''),
      `${JSON.stringify(idsOf(lineQ))} · ${saidOf(plainGm).slice(0, 60)} · ${modalOf(gmBox)} · ${JSON.stringify(lineA?.content)}`);
    before = sent.length;
    const sayR = await fire({ commandName: 'npc', options: { _sub: 'say', name: 'Dockmaster', speech: 'Move along.', reply: `https://discord.com/channels/G1/CH9/${lineQ?.id}` }, userId: 'U1', channel: chanI });
    const lineS = sinceIn('CH9', before).find(m => m.webhookId);
    const sayBad = await fire({ commandName: 'npc', options: { _sub: 'say', name: 'Dockmaster', speech: 'x', reply: 'https://discord.com/channels/G9/1/2' }, userId: 'U1', channel: chanI });
    ok('/npc say reply: answers a linked line with the jump header; a link from another server is refused',
      (lineS?.content || '').startsWith(`-# ↪ replying to [userU2](https://discord.com/channels/G1/CH9/${lineQ?.id})`) && /Move along/.test(lineS?.content || '') && /❌/.test(saidOf(sayBad)),
      `${JSON.stringify(lineS?.content)} · ${allOf(sayR).slice(0, 200)} · ${saidOf(sayBad).slice(0, 80)}`);

    // 6 · a 5e server, through every shared system
    const g5 = {
      id: 'G5', name: 'Probe Keep',
      members: { me: { id: 'BOT', permissions: { has: () => true } },
        fetch: async (uid) => ({ id: uid, nickname: null, displayName: `user${uid}`, user: { id: uid, username: `user${uid}`, tag: `user${uid}#1` }, roles: { cache: new Map() }, permissions: { has: () => true } }),
        cache: new Map() },
      roles: { everyone: { id: 'EVERYONE5' }, cache: new Map() },
      channels: { create: async ({ name, type }) => { const c = new FakeChannel(nextId(), type ?? 0, name, g5); channelsById.set(c.id, c); return c; },
        fetch: async () => new FakeCollection(channelsById), cache: new FakeCollection() },
    };
    if (lastClient) { lastClient.guilds.cache.set('G5', g5); g5.client = lastClient; }
    const c5 = new FakeChannel('C5', 0, 'keep', g5); channelsById.set('C5', c5);
    const c5a = new FakeChannel('C5A', 0, 'approvals', g5); channelsById.set('C5A', c5a);
    const f5 = (over) => fire({ guild: g5, channel: c5, userId: 'U1', ...over });
    const regBefore = registered.length;
    const rs = await f5({ commandName: 'config', options: { _group: 'channels', _sub: 'ruleset', system: 'dnd5e' } });
    await settle();
    const body5 = registered.slice(regBefore).slice(-1)[0] || [];
    const rollStat5 = (body5.find(c => c.name === 'roll')?.options || []).find(o => o.name === 'stat');
    ok('a server set to 5e is handed a 5e picker: /roll stat: offers the six, no Luck, and the Knightfall commands are gone',
      /now plays by \*\*D&D 5e/.test(saidOf(rs)) && JSON.stringify((rollStat5?.choices || []).map(c => c.value)) === '["str","dex","con","int","wis","cha"]'
        && body5.some(c => c.name === 'dnd'),
      `${saidOf(rs).slice(0, 60)} · ${JSON.stringify((rollStat5?.choices || []).map(c => c.value))} · ${body5.map(c => c.name).join(',')}`);
    await f5({ commandName: 'dnd', options: { _sub: 'create', name: 'Mira', class: 'Fighter', level: 3, str: 16, dex: 12, con: 14, int: 8, wis: 10, cha: 13, saves: 'str, con', skills: 'athletics, stealth' }, userId: 'U51' });
    const mira = dbHandle.prepare("SELECT * FROM characters WHERE guild_id='G5' AND user_id='U51'").get();
    const tInt = await typed(c5, 'int', 'U51', g5), tCha = await typed(c5, 'r cha', 'U51', g5);
    const tChad = await typed(c5, 'Chad', 'U51', g5), tChadQ = await typed(c5, '?chad', 'U51', g5), tLck = await typed(c5, 'lck', 'U51', g5);
    const rInt = await f5({ commandName: 'roll', options: { stat: 'int' }, userId: 'U51' });
    const rLck = await f5({ commandName: 'roll', options: { stat: 'lck' }, userId: 'U51' });
    ok('5e typed rolls and /roll add the modifier — int is 1d20-1, cha 1d20+1; "Chad" alone is a name, ?chad a roll; Luck is no stat here',
      mira?.int === 8 && /1d20-1/.test(tInt) && /1d20\+1/.test(tCha) && !tChad && /1d20\+1 \(disadvantage\)/.test(tChadQ) && !tLck
        && /1d20-1/.test(allOf(rInt)) && /not a stat here/.test(saidOf(rLck)),
      `int ${tInt.slice(0, 80)} · cha ${tCha.slice(0, 60)} · chad ${tChad.slice(0, 40)} · ?chad ${tChadQ.slice(0, 80)} · lck ${tLck.slice(0, 40)} · /roll ${allOf(rInt).slice(0, 80)} · ${saidOf(rLck).slice(0, 60)}`);

    // /gm dc: a skill and a save, proficiency where the sheet has it; an NPC rolls its modifier
    const press5 = async (r) => { const id = idsOf(r.replies[0]).find(x => x.startsWith('dcroll:')); return id ? f5({ isButton: true, customId: id, message: { id: nextId(), content: 'x', components: [] }, userId: 'U51' }) : { replies: [] }; };
    const dcSk = await f5({ commandName: 'gm', options: { _sub: 'dc', target: 'U51', dc: 10, stat: 'stealth' } });
    const pSk = await press5(dcSk);
    const dcSv = await f5({ commandName: 'gm', options: { _sub: 'dc', target: 'U51', dc: 12, stat: 'con', save: true } });
    const pSv = await press5(dcSv);
    const dcSv2 = await f5({ commandName: 'gm', options: { _sub: 'dc', target: 'U51', dc: 12, stat: 'dex', save: true } });
    const pSv2 = await press5(dcSv2);
    const dcBad = await f5({ commandName: 'gm', options: { _sub: 'dc', target: 'U51', dc: 12, stat: 'stealth', save: true } });
    const dcSan = await f5({ commandName: 'gm', options: { _sub: 'dc', target: 'U51', dc: 12, stat: 'dex', success_sanction: 'lck+1' } });
    ok('5e /gm dc: Stealth adds DEX and proficiency (1d20+3), a CON save its proficiency (1d20+4), a DEX save none (1d20+1); a save is never a skill; a sanction is a 5e score',
      /Stealth \(DEX\) check — DC 10/.test(saidOf(dcSk)) && /Stealth \(DEX\) vs \*\*DC 10\*\*/.test(saidOf(pSk)) && /1d20\+3/.test(saidOf(pSk))
        && /CON saving throw — DC 12/.test(saidOf(dcSv)) && /1d20\+4/.test(saidOf(pSv)) && /CON save vs/.test(saidOf(pSv)) && /1d20\+1/.test(saidOf(pSv2))
        && /goes with an ability/.test(saidOf(dcBad)) && /reads like `cha\+1`/.test(saidOf(dcSan)),
      `${saidOf(dcSk).slice(0, 60)} · ${saidOf(pSk).replace(/\s+/g, ' ').slice(0, 120)} · ${saidOf(pSv).replace(/\s+/g, ' ').slice(0, 100)} · ${saidOf(pSv2).replace(/\s+/g, ' ').slice(0, 80)} · ${saidOf(dcBad).slice(0, 60)} · ${saidOf(dcSan).slice(0, 60)}`);
    const mkOgre = await f5({ commandName: 'npc', options: { _sub: 'create', name: 'Ogre', str: 19, int: 5, cha: 7 } });
    const ogre = dbHandle.prepare("SELECT * FROM npcs WHERE guild_id='G5' AND name='Ogre'").get();
    const badNpc = await f5({ commandName: 'npc', options: { _sub: 'create', name: 'Giant', str: 40 } });
    const dcNpc = await f5({ commandName: 'gm', options: { _sub: 'dc', npcs: 'Ogre', dc: 10, stat: 'int' } });
    ok('5e /npc create takes the six scores (the rest an ordinary 10, 1 to 30); its check on the card adds the modifier — INT 5 is 1d20-3',
      ogre?.int === 5 && ogre?.cha === 7 && ogre?.wis === 10 && ogre?.dex === 10 && /1 to 30/.test(saidOf(badNpc)) && /🎭 \*\*Ogre\*\* — 🎲\s+1d20-3/.test(saidOf(dcNpc)),
      `${JSON.stringify(ogre && { int: ogre.int, cha: ogre.cha, wis: ogre.wis, hp: ogre.hp_current })} · ${saidOf(mkOgre).slice(0, 60)} · ${saidOf(badNpc).slice(0, 60)} · ${saidOf(dcNpc).replace(/\s+/g, ' ').slice(0, 140)}`);
    const win5 = await f5({ commandName: 'gm', options: { _sub: 'dc', target: 'U51' } });
    const sub5 = await f5({ isModal: true, customId: modalOf(win5) || 'x', fields: { scene: '', check: 'dex save 13', success: '[cha+1]\nNimble.', fail: '', targets: '' } });
    const sub5b = await f5({ isModal: true, customId: modalOf(win5) || 'x', fields: { scene: '', check: 'sleight of hand 11', success: '', fail: '', targets: '<@U51>' } });
    ok('the writing window reads 5e: "dex save 13" is a DEX saving throw, "sleight of hand 11" a skill, and [cha+1] a sanction',
      /^dcform:/.test(modalOf(win5) || '') && /DEX saving throw — DC 13/.test(saidOf(sub5)) && /success: CHA \+1/.test(saidOf(sub5)) && /Sleight of Hand \(DEX\) check — DC 11/.test(saidOf(sub5b)),
      `${modalOf(win5)} · ${saidOf(sub5).replace(/\s+/g, ' ').slice(0, 120)} · ${saidOf(sub5b).replace(/\s+/g, ' ').slice(0, 100)}`);

    // targets, /char set, the guards
    before = sent.length;
    await f5({ commandName: 'target', options: { _sub: 'create', name: 'Straw Man', dc: 5 } });
    const straw = sinceIn('C5', before).find(m => /Straw Man/.test(m.content || '') && (m.components || []).length);
    // read now: a failed swing reposts the card and takes these buttons off it
    const strawIds = idsOf(straw), strawRows = (straw?.components || []).length;
    const tBad = await f5({ commandName: 'target', options: { _sub: 'create', name: 'Lucky', stat: 'lck' } });
    const setInt = await f5({ commandName: 'char', options: { _sub: 'set', field: 'int', value: '14', user: 'U51' } });
    const setLck = await f5({ commandName: 'char', options: { _sub: 'set', field: 'lck', value: '3', user: 'U51' } });
    const mkKf = await f5({ commandName: 'char', options: { _sub: 'create', str: 3 }, userId: 'U53' });
    const hero5 = await f5({ commandName: 'npc', options: { _sub: 'hero', name: 'Ogre', stat: 'str' } });
    const pressT = straw ? await f5({ isButton: true, customId: 'tgtatk:int', message: straw, userId: 'U51' }) : { replies: [] };
    before = sent.length;
    const swing = await f5({ isModal: true, fromMessage: true, customId: modalOf(pressT) || 'x', fields: { action: 'thinks hard', speech: '' }, message: straw, userId: 'U51' });
    const swingText = saidOf(swing) + ' ' + sinceIn('C5', before).map(m => m.content).join(' ');
    ok('5e targets offer the six over two rows and refuse Luck; INT swings with its modifier (14 → 1d20+2); /char set takes a 5e score and refuses Luck; /char create and Heroes point elsewhere',
      ['tgtatk:str', 'tgtatk:dex', 'tgtatk:con', 'tgtatk:int', 'tgtatk:wis', 'tgtatk:cha'].every(id => strawIds.includes(id)) && strawRows === 2
        && /Flat d20, STR, DEX, CON, INT, WIS, CHA/.test(saidOf(tBad)) && /INT set to \*\*14\*\* \(\+2\)/.test(saidOf(setInt)) && /no Luck/.test(saidOf(setLck))
        && /`\/dnd create`/.test(saidOf(mkKf)) && /belong to Knightfall/.test(saidOf(hero5)) && /1d20\+2/.test(swingText),
      `${JSON.stringify(strawIds)} · ${saidOf(tBad).slice(0, 80)} · ${saidOf(setInt).slice(0, 60)} · ${saidOf(setLck).slice(0, 50)} · ${saidOf(mkKf).slice(0, 50)} · ${saidOf(hero5).slice(0, 50)} · ${swingText.replace(/\s+/g, ' ').slice(0, 120)}`);

    // a 5e sheet travels as one: exported, refused by the other system, imported and approved
    const exp5 = await f5({ commandName: 'char', options: { _sub: 'export', format: 'text' }, userId: 'U51' });
    const block5 = saidOf(exp5);
    dbHandle.prepare("UPDATE guild_config SET approval_channel_id='C5A' WHERE guild_id='G5'").run();
    // The auto-pilot's taste for moves (build P) is off here too: this walk's auto fights are plain blows against Armour Class.
    dbHandle.prepare("UPDATE guild_config SET npc_special=0 WHERE guild_id='G5'").run();
    const kfBlock = '[TTRPG SHEET]\nNAME:Knight\nORDER:\nCLASS:\nSTR:4\nCON:3\nDEX:3\nWIS:3\nLCK:3\n';
    const impKf = await f5({ commandName: 'char', options: { _sub: 'import', summary: kfBlock }, userId: 'U52' });
    before = sent.length;
    const imp5 = await f5({ commandName: 'char', options: { _sub: 'import', summary: block5 }, userId: 'U52' });
    const card5 = sinceIn('C5A', before).find(m => idsOf(m).includes('impok:U52'));
    const ok5 = card5 ? await f5({ isButton: true, customId: 'impok:U52', message: card5, userId: 'U1', channel: c5a }) : { replies: [] };
    const u52 = dbHandle.prepare("SELECT * FROM characters WHERE guild_id='G5' AND user_id='U52'").get();
    ok('a 5e sheet exports as a 5e block, is refused by a Knightfall sheet\'s server and the other way round, and lands whole on its own system',
      /SYSTEM:dnd5e/.test(block5) && /INT:14/.test(block5) && /SKILLS:athletics,stealth/.test(block5) && /made for \*\*Knightfall\*\*/.test(saidOf(impKf))
        && !!card5 && /level 3 Fighter/.test(card5?.content || '') && u52?.int === 14 && u52?.level === 3 && u52?.char_class === 'Fighter' && u52?.hp_current === 28
        && /"skills":\["athletics","stealth"\]/.test(u52?.proficient || ''),
      `${block5.replace(/\s+/g, ' ').slice(0, 160)} · ${saidOf(impKf).slice(0, 80)} · ${(card5?.content || '').replace(/\s+/g, ' ').slice(0, 120)} · ${JSON.stringify(u52 && { int: u52.int, level: u52.level, hp: u52.hp_current, prof: u52.proficient })} · ${saidOf(ok5).slice(0, 60)}`);

    // the auto-pilot: the strike's bonus against Armour Class, in both auto modes
    await f5({ commandName: 'npc', options: { _group: 'manage', _sub: 'create5e', name: 'Imp', ac: 13, hp: 10, attack: 5, damage: '1d4+3' } });
    const realTO = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...a) => setImmediate(() => fn(...a));
    before = sent.length;
    const full5 = await f5({ commandName: 'fight', options: { _sub: 'auto', mode: 'full', npcs: 'Ogre, Imp' } });
    for (let i = 0; i < 6; i++) await settle();
    const fullText = sinceIn('C5', before).map(m => m.content || '').join('\n');
    dbHandle.prepare("UPDATE npcs SET hp_current=8 WHERE guild_id='G5' AND name='Ogre'").run();
    dbHandle.prepare("UPDATE npcs SET hp_current=10 WHERE guild_id='G5' AND name='Imp'").run();
    before = sent.length;
    const npcOnly5 = await f5({ commandName: 'fight', options: { _sub: 'auto', mode: 'npconly', npcs: 'Ogre, Imp' } });
    for (let i = 0; i < 6; i++) await settle();
    globalThis.setTimeout = realTO;
    const npcText = sinceIn('C5', before).map(m => m.content || '').join('\n') + ' ' + saidOf(npcOnly5);
    ok('a 5e auto fight strikes against Armour Class — full and NPCs-only alike — never with an opposed defence roll',
      /against \*\*(Imp|Ogre)\*\*'s \*\*AC (13|10)\*\*/.test(fullText) && !/defends with/.test(fullText) && /against \*\*(Imp|Ogre)\*\*'s \*\*AC (13|10)\*\*/.test(npcText) && !/defends with/.test(npcText),
      `${fullText.replace(/\s+/g, ' ').slice(0, 200)} ‖ ${npcText.replace(/\s+/g, ' ').slice(0, 200)} · ${saidOf(full5).slice(0, 60)}`);

    // a 5e fight's strike row: what 5e attacks with
    await f5({ commandName: 'fight', options: { _sub: 'end' } });
    before = sent.length;
    const F51 = '100000000000000051', F52 = '100000000000000052';
    for (const id of [F51, F52]) dbHandle.prepare("INSERT OR REPLACE INTO characters (guild_id, user_id, str, dex, con, int, wis, cha, level, hp_current) VALUES ('G5', ?, 14, 12, 12, 10, 10, 10, 2, 12)").run(id);
    const fs5 = await f5({ commandName: 'fight', options: { _sub: 'start', players: `<@${F51}> <@${F52}>`, manual: true } });
    const rowIds5 = [...fs5.replies.flatMap(x => idsOf(x)), ...sinceIn('C5', before).flatMap(m => idsOf(m))];
    const pick5 = await f5({ commandName: 'fight', options: { _sub: 'atk' }, userId: F51 });
    const pickIds5 = pick5.replies.flatMap(x => idsOf(x));
    await f5({ commandName: 'fight', options: { _sub: 'end' } });
    ok('a 5e fight offers the strike row 5e attacks with \u2014 STR, DEX, INT, WIS, CHA \u2014 and never Luck',
      [...rowIds5, ...pickIds5].includes('fatk:int') && [...rowIds5, ...pickIds5].includes('fatk:cha') && ![...rowIds5, ...pickIds5].includes('fatk:lck'),
      `${JSON.stringify(rowIds5)} · ${JSON.stringify(pickIds5)} · ${saidOf(fs5).slice(0, 80)}`);

    guild.members.fetch = realFetchI;
    const threwI = loggedI.filter(l => /ReferenceError|TypeError|is not a function|Cannot read|is not defined|SqliteError|no such column/.test(l));
    console.error = realErrI;
    ok('nothing in the I walk threw', threwI.length === 0, threwI.slice(0, 3).join('\n        '));
  }

  // ── Build J (2026-11-07): initiative, and the turn clock in an order
  // and in a fight ──────────────────────────────────────────────────────
  if (dbHandle) {
    const realErrK = console.error; const loggedK = [];
    console.error = (...a) => { loggedK.push(a.map(x => (x && x.stack) ? x.stack.split('\n').slice(0, 2).join(' | ') : String(x)).join(' ')); };
    const idsOf = (m) => (m?.components || []).flatMap(row => ((row._d || row).components || []).map(b => (b._d || b).customId || ''));
    const saidOf = (r) => r.replies.map(x => x.content || '').join(' ');
    const modalOf = (r) => r.replies.find(x => x.modal)?.modal || null;
    const keyOf = (n) => require('crypto').createHash('sha1').update(String(n).toLowerCase()).digest('hex').slice(0, 10);
    const clockTick = async () => { for (const t of ticks.filter(t => /turnClockTick/.test(String(t.fn)))) { try { await t.fn(); } catch (e) { loggedK.push(`tick: ${e.message}`); } } };
    const P1 = '100000000000000061', P2 = '100000000000000062', PL = '100000000000000063', P4 = '100000000000000064';
    const N1 = `user${P1}`, N2 = `user${P2}`;
    const plainK = { id: PL, roles: { cache: new Map() }, permissions: { has: () => false } };
    const realFetchK = guild.members.fetch;
    guild.members.fetch = async (uid) => { const mb = await realFetchK(uid); if (uid === PL) { mb.permissions = { has: () => false }; mb.roles = { cache: new Map() }; } return mb; };
    for (const [id, dex] of [[P1, 4], [P2, 1], [PL, 1], [P4, 2]]) dbHandle.prepare("INSERT OR REPLACE INTO characters (guild_id, user_id, str, con, dex, wis, lck, hp_current) VALUES ('G1', ?, 3, 3, ?, 2, 2, 30)").run(id, dex);
    for (const [n, dex, hp] of [['Wolf', 3, 30], ['Boar', 1, 40]]) dbHandle.prepare("INSERT OR REPLACE INTO npcs (guild_id, name, str, con, dex, wis, lck, hp_current) VALUES ('G1', ?, 2, 2, ?, 1, 1, ?)").run(n, dex, hp);
    const chJ = new FakeChannel('CJ1', 0, 'j-walk', guild); channelsById.set(chJ.id, chJ);
    const fJ = (over) => fire({ channel: chJ, ...over });
    const order = () => dbHandle.prepare("SELECT * FROM turn_orders WHERE guild_id='G1' AND channel_id='CJ1'").get();
    // the turn's key as its buttons carry it: the order's stamp, the turn's serial
    const K = () => { const o = order(); return `${o?.created_at || 0}-${o?.turn_seq || 0}`; };
    const has = (m, prefix) => idsOf(m).some(id => id === prefix || id.startsWith(`${prefix}:`));
    const lastIn = (cid) => sent.filter(x => x.channel === cid).map(x => x.msg).pop();
    const newIn = (cid, n) => sent.slice(n).filter(x => x.channel === cid).map(x => x.msg);
    const ev930 = () => dbHandle.prepare("SELECT text FROM quest_events WHERE guild_id='G1' AND number=930 AND kind='turn' ORDER BY id").all().map(r => r.text);
    const mkJ = (ch, text, uid) => ({ id: nextId(), content: text, author: { id: uid, bot: false, username: `user${uid}` }, guild, channel: ch, channelId: ch.id,
      member: { id: uid, roles: { cache: new Map() }, permissions: { has: () => false } }, attachments: { size: 0, first: () => null }, client,
      reply: async (p) => { replies.push(norm(p)); return { id: nextId() }; } });
    // a run in the room, PL on its party: the card calls them
    dbHandle.prepare("INSERT OR REPLACE INTO quests (guild_id, number, name, status, kind, created_at, run_channel_id, gm_id, started_at, elapsed_ms) VALUES ('G1', 930, 'Probe Turns', 'active', 'encounter', ?, 'CJ1', 'U1', ?, 0)").run(Date.now(), Date.now());
    dbHandle.prepare("INSERT OR REPLACE INTO quest_members (guild_id, number, user_id, state) VALUES ('G1', 930, ?, 'party')").run(PL);

    // 1 · the call
    const plainInit = await fJ({ commandName: 'session', options: { _sub: 'initiative' }, userId: PL, member: plainK });
    let n0 = sent.length;
    const call = await fJ({ commandName: 'session', options: { _sub: 'initiative', players: `<@${P1}>`, npcs: 'Wolf x2, Brigand', remind: 5, skip: 15 }, userId: 'U1' });
    const card = newIn('CJ1', n0).find(m => has(m, 'init:join'));
    const o1 = order();
    const ents1 = JSON.parse(o1?.entrants || '[]');
    const clk = dbHandle.prepare("SELECT * FROM turn_clocks WHERE guild_id='G1' AND channel_id='CJ1'").get();
    const again = await fJ({ commandName: 'session', options: { _sub: 'initiative' }, userId: 'U1' });
    ok('/session initiative: a player is refused; the GM\'s call posts the card — Join, Leave, Add NPCs, Close & roll, Cancel — pinging the run\'s party, players and NPCs in at once (Wolf x2 two temporary copies, Brigand a name), the channel\'s clock set; a second call is refused',
      /Only GMs call for initiative/.test(saidOf(plainInit)) && !!card && ['init:join', 'init:leave', 'init:npcs', 'init:close', 'init:cancel'].every(id => idsOf(card).includes(`${id}:${o1?.created_at}`))
        && card.content.includes(`<@${PL}>`) && o1?.state === 'signup' && o1.card_msg_id === card.id
        && ents1.map(e => e.id).join(',') === `${P1},npc:Wolf 1,npc:Wolf 2,name:Brigand`
        && !!dbHandle.prepare("SELECT 1 FROM npcs WHERE guild_id='G1' AND name='Wolf 2' AND is_temp=1").get()
        && /Brigand\*\* is no NPC here/.test(saidOf(call)) && clk?.remind_min === 5 && clk?.skip_min === 15 && /has an initiative taking sign-ups/.test(saidOf(again)),
      `${saidOf(plainInit).slice(0, 40)} · card ${idsOf(card).join(',')} · …${(card?.content || '').slice(-50)} · ${o1?.state} · ${ents1.map(e => e.id).join(',')} · ${saidOf(call).replace(/\s+/g, ' ').slice(0, 140)} · clk ${JSON.stringify(clk)} · ${saidOf(again).slice(0, 60)}`);

    // 2 · the sign-up
    const cardMsg = { id: card?.id, content: card?.content || '', components: card?.components || [] };
    const j1 = await fJ({ isButton: true, customId: 'init:join', message: cardMsg, userId: P2 });
    const j2 = await fJ({ isButton: true, customId: 'init:join', message: cardMsg, userId: P2 });
    const l1 = await fJ({ isButton: true, customId: 'init:leave', message: cardMsg, userId: P2 });
    const j3 = await fJ({ isButton: true, customId: 'init:join', message: cardMsg, userId: P2 });
    const closePlain = await fJ({ isButton: true, customId: 'init:close', message: cardMsg, userId: PL, member: plainK });
    const npcBtn = await fJ({ isButton: true, customId: 'init:npcs', message: cardMsg, userId: 'U1' });
    const npcSub = await fJ({ isModal: true, fromMessage: true, customId: 'initnpc', selects: { pick: [keyOf('Boar')] }, fields: { more: 'Wolf' }, message: cardMsg, userId: 'U1' });
    const ents2 = JSON.parse(order()?.entrants || '[]');
    ok('Join puts a player on the card, twice is told so, Leave takes them off; Close is the GM\'s; Add NPCs opens the box, and its pick and its words join the card',
      (j1.replies[0]?.content || '').includes(N2) && /in already/.test(saidOf(j2)) && !(l1.replies[0]?.content || '').includes(N2) && (j3.replies[0]?.content || '').includes(N2)
        && /is the GM’s/.test(saidOf(closePlain)) && modalOf(npcBtn) === 'initnpc'
        && ents2.length === 7 && ents2.some(e => e.id === 'npc:Boar') && ents2.some(e => e.id === 'npc:Wolf') && /In: /.test(JSON.stringify(npcSub.replies)),
      `${(j1.replies[0]?.content || '').slice(0, 60)} · ${saidOf(j2).slice(0, 30)} · ${saidOf(closePlain).slice(0, 40)} · modal ${modalOf(npcBtn)} · ${ents2.map(e => e.id).join(',')} · ${JSON.stringify(npcSub.replies).slice(0, 160)}`);

    // 3 · Close & roll
    n0 = sent.length;
    const closed = await fJ({ isButton: true, customId: 'init:close', message: cardMsg, userId: 'U1' });
    const o2 = order();
    const list2 = JSON.parse(o2?.order_json || '[]');
    const turn1 = newIn('CJ1', n0).find(m => idsOf(m).includes(`init:done:${K()}`));
    const p1e = list2.find(e => e.id === P1);
    ok('Close & roll: everyone rolls d20 + DEX, highest first with the naturals at either end, the card becomes the order, the first turn is called with Done, Skip, Pause and End keyed to it, and the run\'s timeline has the order',
      o2?.state === 'running' && list2.length === 7 && list2.every((e, i) => { if (!i) return true; const band = (x) => (x.roll === 20 ? 0 : x.roll === 1 ? 2 : 1), a = list2[i - 1]; return band(a) < band(e) || (band(a) === band(e) && (band(e) === 1 ? a.total >= e.total : a.dex >= e.dex)); }) && p1e?.dex === 4 && p1e.total === p1e.roll + 4
        && /d20 \+ DEX, highest first/.test(closed.replies[0]?.content || '') && !!turn1 && K().endsWith('-1') && [`init:skip:${K()}`, `init:pause:${o2.created_at}`, `init:end:${o2.created_at}`].every(id => idsOf(turn1).includes(id))
        && /Round 1\*\* · 1 of 7/.test(turn1.content) && ev930().some(t => /^Initiative — /.test(t)),
      `${o2?.state} · ${list2.map(e => `${e.name}:${e.total}`).join(',')} · ${(closed.replies[0]?.content || '').slice(0, 60)} · ${idsOf(turn1).join(',')} · ${(turn1?.content || '').slice(0, 80)} · ${ev930().join(' | ').slice(0, 100)}`);

    // 4 · a known order of three, to walk the turns
    const known = [{ id: P1, name: N1, kind: 'player', roll: 15, dex: 4, total: 19 }, { id: 'npc:Wolf 1', name: 'Wolf 1', kind: 'npc', roll: 10, dex: 3, total: 13 }, { id: P2, name: N2, kind: 'player', roll: 9, dex: 1, total: 10 }];
    dbHandle.prepare("UPDATE turn_orders SET order_json=?, turn_index=0, round=1, turn_started_at=?, last_sign_at=NULL, reminded_at=NULL WHERE guild_id='G1' AND channel_id='CJ1'").run(JSON.stringify(known), Date.now());
    const tc = () => ({ id: lastIn('CJ1')?.id, content: lastIn('CJ1')?.content || '', components: [] });
    const k0 = K();
    const notYours = await fJ({ isButton: true, customId: `init:done:${k0}`, message: tc(), userId: PL, member: plainK });
    await fJ({ isButton: true, customId: `init:done:${k0}`, message: tc(), userId: P1 });
    const o3 = order(); const card2 = lastIn('CJ1');
    const stale = await fJ({ isButton: true, customId: `init:done:${k0}`, message: tc(), userId: P1 });
    const npcPlain = await fJ({ isButton: true, customId: `init:done:${K()}`, message: tc(), userId: PL, member: plainK });
    const otherOrder = await fJ({ isButton: true, customId: `init:skip:12345-${o3.turn_seq}`, message: tc(), userId: 'U1' });
    await fJ({ isButton: true, customId: `init:skip:${K()}`, message: tc(), userId: 'U1' });
    const o4 = order(); const card3 = lastIn('CJ1');
    ok('Done is the turn\'s own or a GM\'s: a stranger is refused, the player\'s press moves it on, "is done" atop the next card; a press on a passed turn does nothing; an NPC\'s turn is the GM\'s; the GM\'s Skip moves it on and goes on the timeline',
      /It is \*\*user100000000000000061\*\*’s turn/.test(saidOf(notYours)) && o3.turn_index === 1 && card2?.content.includes(`✅ **${N1}** is done.`) && /🎭 \*\*Wolf 1\*\* — the GM’s turn/.test(card2?.content || '')
        && /That turn has passed/.test(saidOf(stale)) && /is the GM’s — only a GM can end that turn/.test(saidOf(npcPlain)) && /That initiative is over/.test(saidOf(otherOrder))
        && o4.turn_index === 2 && /⏭️ \*\*Wolf 1\*\*’s turn is skipped by the GM\./.test(card3?.content || '') && card3?.content.includes(`<@${P2}>`) && ev930().some(t => /Wolf 1's turn skipped by the GM/.test(t)),
      `${saidOf(notYours).slice(0, 60)} · idx ${o3.turn_index} · ${(card2?.content || '').replace(/\s+/g, ' ').slice(0, 90)} · ${saidOf(stale).slice(0, 40)} · ${saidOf(npcPlain).slice(0, 50)} · idx ${o4.turn_index} · ${(card3?.content || '').replace(/\s+/g, ' ').slice(0, 90)}`);

    // 5 · the clock in an order
    dbHandle.prepare("UPDATE turn_orders SET turn_started_at=? WHERE guild_id='G1' AND channel_id='CJ1'").run(Date.now() - 6 * 60000);
    n0 = sent.length; await clockTick();
    const kRem = K();
    const rem = newIn('CJ1', n0).find(m => idsOf(m).includes(`init:hold:${kRem}`));
    n0 = sent.length; await clockTick();
    const remAgain = newIn('CJ1', n0).length;
    const hold = await fJ({ isButton: true, customId: `init:hold:${kRem}`, message: { id: rem?.id, content: rem?.content || '', components: [] }, userId: P2 });
    const oH = order();
    dbHandle.prepare("UPDATE turn_orders SET last_sign_at=?, reminded_at=? WHERE guild_id='G1' AND channel_id='CJ1'").run(Date.now() - 10 * 60000, Date.now());
    for (const fn of listeners.raw || []) fn({ t: 'TYPING_START', d: { guild_id: 'G1', channel_id: 'CJ1', user_id: P2 } });
    const oT = order();
    dbHandle.prepare("UPDATE turn_orders SET last_sign_at=?, reminded_at=? WHERE guild_id='G1' AND channel_id='CJ1'").run(Date.now() - 10 * 60000, Date.now());
    for (const fn of listeners.messageCreate || []) await fn(mkJ(chJ, 'She steps forward, blade low.', P2));
    const oM = order();
    dbHandle.prepare("UPDATE turn_orders SET last_sign_at=?, reminded_at=? WHERE guild_id='G1' AND channel_id='CJ1'").run(Date.now() - 10 * 60000, Date.now());
    for (const fn of listeners.raw || []) fn({ t: 'TYPING_START', d: { guild_id: 'G1', channel_id: 'CJ1', user_id: PL } });
    const oX = order();
    ok('five quiet minutes bring one reminder, Still writing and Done on it, pinging the player; ✍️, typing and a message each start the count again — someone else typing does not',
      !!rem && rem.content.startsWith('⏳ 5 minutes on this turn') && rem.content.includes(`<@${P2}>`) && idsOf(rem).includes(`init:done:${kRem}`) && remAgain === 0
        && /is still writing — the clock starts again/.test(hold.replies[0]?.content || '') && oH.reminded_at == null && Date.now() - oH.last_sign_at < 5000
        && oT.reminded_at == null && Date.now() - oT.last_sign_at < 5000 && oM.reminded_at == null && Date.now() - oM.last_sign_at < 5000
        && oX.reminded_at != null && Date.now() - oX.last_sign_at > 5 * 60000,
      `rem ${(rem?.content || '').slice(0, 80)} · again ${remAgain} · ${(hold.replies[0]?.content || '').slice(0, 50)} · H ${oH.reminded_at} T ${oT.reminded_at} M ${oM.reminded_at} X ${oX.reminded_at}`);

    // a fight here has the floor: the order's clock waits
    dbHandle.prepare("INSERT OR REPLACE INTO fights (guild_id, channel_id, state, turn_order, last_at) VALUES ('G1', 'CJ1', 'active', '[]', ?)").run(Date.now());
    dbHandle.prepare("UPDATE turn_orders SET turn_started_at=?, last_sign_at=NULL, reminded_at=NULL WHERE guild_id='G1' AND channel_id='CJ1'").run(Date.now() - 16 * 60000);
    await clockTick();
    const oF = order();
    dbHandle.prepare("UPDATE fights SET state='idle' WHERE guild_id='G1' AND channel_id='CJ1'").run();
    dbHandle.prepare("UPDATE turn_orders SET turn_started_at=?, last_sign_at=NULL, reminded_at=NULL WHERE guild_id='G1' AND channel_id='CJ1'").run(Date.now() - 16 * 60000);
    n0 = sent.length; await clockTick();
    const oP = order();
    const passCard = newIn('CJ1', n0).find(m => /turn passes/.test(m.content));
    ok('while a fight runs in the room the order\'s clock waits; fifteen quiet minutes then pass the turn, the order comes round to round 2, and the timeline keeps the passing and the round',
      oF.turn_index === 2 && Date.now() - oF.last_sign_at < 5000
        && oP.turn_index === 0 && oP.round === 2 && passCard?.content.includes(`⏳ **${N2}**’s turn passes — 15 minutes quiet.`) && /Round 2\*\* begins · 1 of 3/.test(passCard?.content || '')
        && ev930().some(t => /turn passed — 15 minutes quiet/.test(t)) && ev930().includes('Round 2'),
      `held idx ${oF.turn_index} · idx ${oP.turn_index} r${oP.round} · ${(passCard?.content || '').replace(/\s+/g, ' ').slice(0, 120)} · ${ev930().join(' | ').slice(-120)}`);

    // 6 · pause and resume
    const pz = await fJ({ isButton: true, customId: 'init:pause', message: { id: lastIn('CJ1')?.id, content: 'the card', components: [] }, userId: 'U1' });
    const oPz = order();
    dbHandle.prepare("UPDATE turn_orders SET turn_started_at=? WHERE guild_id='G1' AND channel_id='CJ1'").run(Date.now() - 60 * 60000);
    n0 = sent.length; await clockTick();
    const quietPaused = newIn('CJ1', n0).length;
    const rs = await fJ({ isButton: true, customId: 'init:resume', message: { id: nextId(), content: 'paused', components: [] }, userId: 'U1' });
    const oRs = order();
    ok('Pause holds the order — the card carries Resume and End, the clock does nothing however long — and Resume calls the turn again on a fresh clock',
      oPz.state === 'paused' && JSON.stringify(pz.replies[0]?.components || []).includes('init:resume') && quietPaused === 0
        && oRs.state === 'running' && Date.now() - oRs.turn_started_at < 5000 && /▶️ The order goes on\./.test(lastIn('CJ1')?.content || ''),
      `${oPz.state} · ${JSON.stringify(pz.replies[0]?.components || []).slice(0, 80)} · quiet ${quietPaused} · ${oRs.state} · ${(lastIn('CJ1')?.content || '').slice(0, 60)}`);

    // 7 · /session turn
    const add = await fJ({ commandName: 'session', options: { _sub: 'turn', action: 'add', who: `<@${P4}>` }, userId: 'U1' });
    const listA = JSON.parse(order().order_json);
    const rm = await fJ({ commandName: 'session', options: { _sub: 'turn', action: 'remove', who: 'Wolf 1' }, userId: 'U1' });
    const oR = order(); const listR = JSON.parse(oR.order_json);
    const show = await fJ({ commandName: 'session', options: { _sub: 'turn', action: 'show' }, userId: PL, member: plainK });
    const nextPlain = await fJ({ commandName: 'session', options: { _sub: 'turn', action: 'next' }, userId: PL, member: plainK });
    const skipPlain = await fJ({ commandName: 'session', options: { _sub: 'turn', action: 'skip' }, userId: PL, member: plainK });
    const ac = await fJ({ isAutocomplete: true, commandName: 'session', options: { _sub: 'turn', _focused: 'who', _focusedValue: '' }, userId: 'U1' });
    const acList = ac.replies.find(x => x.autocomplete)?.autocomplete || [];
    ok('/session turn: add rolls a newcomer into place by total, remove takes one out with the turn kept where it was, show is anyone\'s, next and skip are refused to a stranger, and who: offers those in the order first',
      listA.length === 4 && listA.some(e => e.id === P4 && e.total === e.roll + 2) && /joins — 🎲 \[\d+\] \+ ⚡ 2 DEX = \*\*\d+\*\*, place \d of 4\./.test(saidOf(add))
        && listR.length === 3 && !listR.some(e => e.id === 'npc:Wolf 1') && listR[oR.turn_index]?.id === P1 && /Wolf 1\*\* leaves the order/.test(saidOf(rm))
        && /d20 \+ DEX, highest first/.test(saidOf(show)) && /only they or a GM can end it/.test(saidOf(nextPlain)) && /Only GMs move the order/.test(saidOf(skipPlain))
        && /^<@\d+>$/.test(acList[0]?.value || '') && acList.some(x => /· in the order/.test(x.name)) && acList.some(x => /🎭 Boar/.test(x.name)),
      `${listA.map(e => e.name).join(',')} · ${saidOf(add).slice(0, 90)} · ${listR.map(e => e.name).join(',')}@${oR.turn_index} · ${saidOf(rm).slice(0, 50)} · ${saidOf(show).slice(0, 50)} · ${saidOf(nextPlain).slice(0, 40)} · ${saidOf(skipPlain).slice(0, 40)} · ${JSON.stringify(acList.slice(0, 3))}`);

    // 8 · the clock in a fight: auto at the weakest, the defence rolled, an NPC's swing, a skip, the last foe first
    const chF = new FakeChannel('CJ2', 0, 'j-fight', guild); channelsById.set(chF.id, chF);
    const fF = (over) => fire({ channel: chF, ...over });
    const fightRow = () => dbHandle.prepare("SELECT * FROM fights WHERE guild_id='G1' AND channel_id='CJ2'").get();
    const quietFight = (mins) => dbHandle.prepare("UPDATE fights SET last_at=?, nudged=0, clock_idle=0 WHERE guild_id='G1' AND channel_id='CJ2'").run(Date.now() - mins * 60000);
    const autoClk = await fF({ commandName: 'session', options: { _sub: 'clock', timeout: 'auto' }, userId: 'U1' });
    const showClk = await fF({ commandName: 'session', options: { _sub: 'clock' }, userId: 'U1' });
    const badClk = await fF({ commandName: 'session', options: { _sub: 'clock', remind: 10, skip: 5 }, userId: 'U1' });
    const plainClk = await fF({ commandName: 'session', options: { _sub: 'clock', remind: 3 }, userId: PL, member: plainK });
    await fF({ commandName: 'fight', options: { _sub: 'start', players: `<@${P1}>`, npcs: 'Wolf, Boar', manual: true }, userId: 'U1' });
    const fs0 = fightRow();
    quietFight(16); n0 = sent.length; await clockTick();
    const fs1 = fightRow();
    const swing = newIn('CJ2', n0).find(m => /the bot attacks for/.test(m.content));
    quietFight(16); n0 = sent.length; await clockTick();
    const fs2 = fightRow();
    const parry = newIn('CJ2', n0).find(m => /the bot defends for \*\*Wolf 🎭\*\*/.test(m.content));
    ok('a fight on timeout:auto: the quiet player\'s attack is rolled at the weakest foe standing (Wolf, 30 HP to the Boar\'s 40), the GM asked to defend; the quiet defence is then rolled for the NPC and the exchange resolves, the turn moving on',
      /in a fight the bot attacks for them/.test(saidOf(autoClk)) && /set for this channel/.test(saidOf(showClk)) && /has to be more than/.test(saidOf(badClk)) && /Only GMs set the turn clock/.test(saidOf(plainClk))
        && fs0?.state === 'active' && JSON.parse(fs0.turn_order).join(',') === `${P1},npc:Wolf,npc:Boar`
        && swing?.content.includes(`the bot attacks for **${N1}**, at **Wolf 🎭**`) && /A GM defends for \*\*Wolf\*\*/.test(swing?.content || '') && idsOf(swing).some(id => /^fndef:/.test(id))
        && fs1.phase === 'defend' && fs1.current_target === 'npc:Wolf' && JSON.parse(fs1.last_targets || '{}')[P1] === 'npc:Wolf'
        && !!parry && fs2.phase === 'attack' && fs2.turn_index === 1,
      `${saidOf(autoClk).slice(0, 60)} · ${saidOf(showClk).slice(0, 60)} · ${fs0?.turn_order} · ${(swing?.content || '').replace(/\s+/g, ' ').slice(0, 160)} · ${fs1?.phase}/${fs1?.current_target} lt ${fs1?.last_targets} · parry ${!!parry} · ${fs2?.phase}@${fs2?.turn_index}`);
    quietFight(16); n0 = sent.length; await clockTick();
    const fs3 = fightRow();
    const npcSwing = newIn('CJ2', n0).find(m => /the bot attacks for \*\*Wolf 🎭\*\*/.test(m.content));
    quietFight(16); n0 = sent.length; await clockTick();
    const fs4 = fightRow();
    const myParry = newIn('CJ2', n0).find(m => m.content.includes(`the bot defends for **${N1}**`));
    ok('the quiet NPC\'s attack goes to the player, who is pinged with the defence buttons; their own quiet defence is rolled for them and the turn moves on to the Boar',
      npcSwing?.content.includes(`at **${N1}**`) && npcSwing?.content.includes(`<@${P1}>`) && idsOf(npcSwing).includes('fdef:dex') && fs3.current_target === P1
        && !!myParry && fs4.phase === 'attack' && fs4.turn_index === 2,
      `${(npcSwing?.content || '').replace(/\s+/g, ' ').slice(0, 140)} · ${fs3?.current_target} · parry ${!!myParry} · ${fs4?.phase}@${fs4?.turn_index}`);
    await fF({ commandName: 'session', options: { _sub: 'clock', timeout: 'skip' }, userId: 'U1' });
    quietFight(16); n0 = sent.length; await clockTick();
    const fs5 = fightRow();
    const skipMsg = newIn('CJ2', n0).find(m => /turn is skipped/.test(m.content));
    // the reminder, and what holds a fight's turn
    quietFight(6); n0 = sent.length; await clockTick();
    const fRem = newIn('CJ2', n0).find(m => idsOf(m).includes('fclock:hold'));
    const holdPlain = await fF({ isButton: true, customId: 'fclock:hold', message: { id: fRem?.id, content: fRem?.content || '', components: [] }, userId: PL, member: plainK });
    const holdMine = await fF({ isButton: true, customId: 'fclock:hold', message: { id: fRem?.id, content: fRem?.content || '', components: [] }, userId: P1 });
    const fs6 = fightRow();
    dbHandle.prepare("UPDATE fights SET last_at=?, nudged=1 WHERE guild_id='G1' AND channel_id='CJ2'").run(Date.now() - 10 * 60000);
    for (const fn of listeners.raw || []) fn({ t: 'TYPING_START', d: { guild_id: 'G1', channel_id: 'CJ2', user_id: P1 } });
    const fs7 = fightRow();
    ok('on timeout:skip the quiet Boar\'s turn is skipped and it is the player\'s again; five quiet minutes remind them with ✍️ Still writing, which only they (or a GM) can press, and typing holds the turn too',
      /⏭️ 15 minutes quiet — \*\*Boar 🎭\*\*'s turn is skipped; they stay in the fight\./.test(skipMsg?.content || '') && fs5.turn_index === 0 && fs5.phase === 'attack'
        && fRem?.content.startsWith(`⏳ 5 minutes quiet — **${N1}** is up to attack. Still writing? Press ✍️ or keep typing. At 15 minutes the turn is skipped.`) && fRem.content.includes(`<@${P1}>`)
        && /only they or a GM can hold the turn/.test(saidOf(holdPlain)) && /is still writing — the clock starts again/.test(holdMine.replies[0]?.content || '') && Date.now() - fs6.last_at < 5000 && fs6.nudged === 0
        && Date.now() - fs7.last_at < 5000 && fs7.nudged === 0,
      `${(skipMsg?.content || '').slice(0, 90)} · ${fs5?.turn_index} · ${(fRem?.content || '').slice(0, 120)} · ${saidOf(holdPlain).slice(0, 60)} · ${(holdMine.replies[0]?.content || '').slice(0, 50)} · ${fs6?.nudged}/${fs7?.nudged}`);
    // the last foe struck comes first, even with a weaker one standing
    await fF({ commandName: 'session', options: { _sub: 'clock', timeout: 'auto' }, userId: 'U1' });
    const hpNow = JSON.parse(fightRow().hp_state); hpNow['npc:Boar'] = 3;
    dbHandle.prepare("UPDATE fights SET hp_state=? WHERE guild_id='G1' AND channel_id='CJ2'").run(JSON.stringify(hpNow));
    quietFight(16); n0 = sent.length; await clockTick();
    const again2 = newIn('CJ2', n0).find(m => /the bot attacks for/.test(m.content));
    // a fight ending elsewhere leaves the order's temporary NPCs be
    const endF = await fF({ commandName: 'fight', options: { _sub: 'end' }, userId: 'U1' });
    const endBtnF = (endF.replies[0]?.components || []).flatMap(r => ((r._d || r).components || []).map(b => (b._d || b).customId)).find(id => /^confirm:/.test(id || ''));
    if (endBtnF) await fF({ isButton: true, customId: endBtnF, message: { id: nextId(), content: '', components: [] }, userId: 'U1' });
    ok('the quiet player\'s next attack goes to the foe they last struck (Wolf) though the Boar stands weaker; a fight ending elsewhere leaves the initiative\'s temporary NPCs be',
      again2?.content.includes(`the bot attacks for **${N1}**, at **Wolf 🎭**`) && fightRow()?.state === 'idle'
        && !!dbHandle.prepare("SELECT 1 FROM npcs WHERE guild_id='G1' AND name='Wolf 2'").get(),
      `${(again2?.content || '').replace(/\s+/g, ' ').slice(0, 120)} · ${fightRow()?.state} · wolf2 ${!!dbHandle.prepare("SELECT 1 FROM npcs WHERE guild_id='G1' AND name='Wolf 2'").get()}`);

    // 8b · with the foes down, the clock never sets a fighter on a friend;
    // a whole round of its own moves with nobody acting and it stops
    const chD = new FakeChannel('CJ4', 0, 'j-dormant', guild); channelsById.set(chD.id, chD);
    await fire({ channel: chD, commandName: 'session', options: { _sub: 'clock', timeout: 'auto' }, userId: 'U1' });
    const fD = () => dbHandle.prepare("SELECT * FROM fights WHERE guild_id='G1' AND channel_id='CJ4'").get();
    const quietD = (mins) => dbHandle.prepare("UPDATE fights SET last_at=?, nudged=0 WHERE guild_id='G1' AND channel_id='CJ4'").run(Date.now() - mins * 60000);
    dbHandle.prepare(`INSERT OR REPLACE INTO fights (guild_id, channel_id, state, turn_order, turn_index, phase, hp_state, rr_state, floor_hp, last_at, nudged, clock_idle, last_targets)
      VALUES ('G1', 'CJ4', 'active', ?, 0, 'attack', ?, '{}', 0, ?, 0, 0, '{}')`).run(JSON.stringify([P1, P2, 'npc:Boar']), JSON.stringify({ [P1]: 20, [P2]: 5, 'npc:Boar': 0 }), Date.now() - 16 * 60000);
    n0 = sent.length; await clockTick();
    const noTeam = newIn('CJ4', n0).map(m => m.content).join(' | ');
    const fD1 = fD();
    quietD(16); n0 = sent.length; await clockTick();
    const stopMsg = newIn('CJ4', n0).map(m => m.content).join(' | ');
    const fD2 = fD();
    quietD(40); n0 = sent.length; await clockTick();
    const afterStop = newIn('CJ4', n0).length;
    const fD3 = fD();
    for (const fn of listeners.raw || []) fn({ t: 'TYPING_START', d: { guild_id: 'G1', channel_id: 'CJ4', user_id: P1 } });
    const fD4 = fD();
    // and a fight quiet six hours past its mark is left alone
    dbHandle.prepare("UPDATE fights SET last_at=?, nudged=0, clock_idle=0 WHERE guild_id='G1' AND channel_id='CJ4'").run(Date.now() - 7 * 3600000);
    n0 = sent.length; await clockTick();
    const oldQuiet = newIn('CJ4', n0).length;
    dbHandle.prepare("UPDATE fights SET state='idle' WHERE guild_id='G1' AND channel_id='CJ4'").run();
    ok('with the foes down the clock skips a quiet player rather than set them on a friend; a whole round of its own moves and it stops, saying so, until someone stirs; a fight quiet six hours past its mark is left alone',
      /turn is skipped/.test(noTeam) && !/the bot attacks/.test(noTeam) && fD1.turn_index === 1 && fD1.clock_idle === 1
        && /the turn clock stops here/.test(stopMsg) && fD2.clock_idle === 2 && fD2.turn_index === 0
        && afterStop === 0 && fD3.turn_index === 0 && fD4.clock_idle === 0 && oldQuiet === 0,
      `${noTeam.replace(/\s+/g, ' ').slice(0, 120)} · idle ${fD1.clock_idle}@${fD1.turn_index} · ${stopMsg.replace(/\s+/g, ' ').slice(-90)} · idle ${fD2.clock_idle}@${fD2.turn_index} · after ${afterStop} · ${fD3.turn_index} · ${fD4.clock_idle} · old ${oldQuiet}`);

    // 9 · back, end, the record, the clock handed back
    const oPre = order();
    const bk = await fJ({ commandName: 'session', options: { _sub: 'turn', action: 'back' }, userId: 'U1' });
    const oB = order();
    const wantB = Number(oPre.turn_index) > 0 ? { round: oPre.round, idx: oPre.turn_index - 1 } : { round: oPre.round - 1, idx: JSON.parse(oPre.order_json).length - 1 };
    const tl = await fJ({ commandName: 'quest', options: { _group: 'run', _sub: 'timeline', number: 930 }, userId: 'U1' });
    const end = await fJ({ commandName: 'session', options: { _sub: 'turn', action: 'end' }, userId: 'U1' });
    const oE = order();
    const lateDone = await fJ({ isButton: true, customId: `init:done:${K()}`, message: { id: nextId(), content: '', components: [] }, userId: P1 });
    const resetClk = await fF({ commandName: 'session', options: { _sub: 'clock', reset: true }, userId: 'U1' });
    ok('back steps a turn back across the round; the run\'s timeline shows the rounds with 🔄; end closes the order, says its rounds and puts the end on the timeline, and a press after does nothing; reset hands the channel back to the server\'s clock',
      oB.round === wantB.round && oB.turn_index === wantB.idx && /Back a turn/.test(saidOf(bk))
        && /🔄 Round 2/.test(saidOf(tl))
        && oE.state === 'ended' && saidOf(end).includes(`Initiative over after ${wantB.round} round${wantB.round === 1 ? '' : 's'}.`) && ev930().includes(`Initiative ended after ${wantB.round} round${wantB.round === 1 ? '' : 's'}`)
        && /That initiative is over/.test(saidOf(lateDone)) && /keeps the server’s turn clock again/.test(saidOf(resetClk))
        && !dbHandle.prepare("SELECT 1 FROM turn_clocks WHERE guild_id='G1' AND channel_id='CJ2'").get(),
      `r${oB.round}@${oB.turn_index} · ${saidOf(bk).slice(0, 30)} · tl ${/🔄/.test(saidOf(tl))} · ${oE.state} · ${saidOf(end).slice(0, 50)} · ${ev930().slice(-2).join(' | ')} · ${saidOf(lateDone).slice(0, 40)} · ${saidOf(resetClk).slice(0, 60)}`);

    // 10 · edges: Cancel; the turn's own entrant removed; the last one's
    // removed (the round comes round); back from the very first turn
    const chE = new FakeChannel('CJ3', 0, 'j-edges', guild); channelsById.set(chE.id, chE);
    const fE = (over) => fire({ channel: chE, ...over });
    const orderE = () => dbHandle.prepare("SELECT * FROM turn_orders WHERE guild_id='G1' AND channel_id='CJ3'").get();
    n0 = sent.length;
    await fE({ commandName: 'session', options: { _sub: 'initiative', npcs: 'Brigand' }, userId: 'U1' });
    const cardE = newIn('CJ3', n0).find(m => idsOf(m).includes('init:cancel'));
    const cancel = await fE({ isButton: true, customId: 'init:cancel', message: { id: cardE?.id, content: cardE?.content || '', components: [] }, userId: 'U1' });
    const oC = orderE();
    const three = [{ id: P1, name: N1, kind: 'player', roll: 15, dex: 4, total: 19 }, { id: P2, name: N2, kind: 'player', roll: 9, dex: 1, total: 10 }, { id: 'name:Brigand', name: 'Brigand', kind: 'name', roll: 5, dex: 0, total: 5 }];
    dbHandle.prepare("UPDATE turn_orders SET state='running', order_json=?, turn_index=1, round=1, turn_started_at=?, turn_msg_id=NULL WHERE guild_id='G1' AND channel_id='CJ3'").run(JSON.stringify(three), Date.now());
    n0 = sent.length;
    const rmCur = await fE({ commandName: 'session', options: { _sub: 'turn', action: 'remove', who: `<@${P2}>` }, userId: 'U1' });
    const oRc = orderE(); const cardRc = newIn('CJ3', n0).pop();
    n0 = sent.length;
    const rmLast = await fE({ commandName: 'session', options: { _sub: 'turn', action: 'remove', who: 'brigand' }, userId: 'U1' });
    const oRl = orderE(); const cardRl = newIn('CJ3', n0).pop();
    const backFirst = await fE({ commandName: 'session', options: { _sub: 'turn', action: 'back' }, userId: 'U1' });
    dbHandle.prepare("UPDATE turn_orders SET round=1, turn_index=0 WHERE guild_id='G1' AND channel_id='CJ3'").run();
    const backNone = await fE({ commandName: 'session', options: { _sub: 'turn', action: 'back' }, userId: 'U1' });
    const rmAll = await fE({ commandName: 'session', options: { _sub: 'turn', action: 'remove', who: `<@${P1}>` }, userId: 'U1' });
    const oAll = orderE();
    ok('edges: Cancel calls it off; removing the one whose turn it is hands the turn on at once; removing the last in line brings the round round; back from the first turn of all does nothing; removing the last one left ends it',
      /called off/.test(cancel.replies[0]?.content || '') && oC.state === 'ended'
        && oRc.turn_index === 1 && JSON.parse(oRc.order_json).length === 2 && /➖ \*\*user100000000000000062\*\* leaves the order — the turn moves on\./.test(saidOf(rmCur)) && /🎯 🎭 \*\*Brigand\*\*/.test(cardRc?.content || '') && oRc.turn_seq > 0
        && oRl.turn_index === 0 && oRl.round === 2 && /Round 2\*\* begins/.test(cardRl?.content || '') && cardRl?.content.includes(`<@${P1}>`)
        && /Back a turn/.test(saidOf(backFirst)) && /no turn before the first/.test(saidOf(backNone))
        && oAll.state === 'ended' && /nobody left, initiative is over/.test(saidOf(rmAll)),
      `${(cancel.replies[0]?.content || '').slice(0, 40)} ${oC.state} · ${oRc.turn_index} ${(cardRc?.content || '').replace(/\s+/g, ' ').slice(0, 100)} · ${oRl.turn_index}/${oRl.round} ${(cardRl?.content || '').replace(/\s+/g, ' ').slice(0, 80)} · ${saidOf(backFirst).slice(0, 30)} · ${saidOf(backNone).slice(0, 40)} · ${oAll.state} ${saidOf(rmAll).slice(0, 60)}`);

    dbHandle.prepare("UPDATE quests SET status='completed' WHERE guild_id='G1' AND number=930").run();
    guild.members.fetch = realFetchK;
    const threwK = loggedK.filter(l => /ReferenceError|TypeError|is not a function|Cannot read|is not defined|SqliteError|no such column/.test(l));
    console.error = realErrK;
    ok('nothing in the J walk threw', threwK.length === 0, threwK.slice(0, 3).join('\n        '));
  }

  // ── Build K (2026-11-08): a player's own advantage waits on a GM; an
  // auto fight shows both dice and a Hero reaches for their signature ────
  if (dbHandle) {
    const realErrKK = console.error; const loggedKK = [];
    console.error = (...a) => { loggedKK.push(a.map(x => (x && x.stack) ? x.stack.split('\n').slice(0, 2).join(' | ') : String(x)).join(' ')); };
    const idsOf = (m) => (m?.components || []).flatMap(row => ((row._d || row).components || []).map(b => (b._d || b).customId || ''));
    const saidOf = (r) => r.replies.map(x => x.content || '').join(' ');
    const allOf = (r) => r.replies.map(x => JSON.stringify(x)).join(' ');
    const settle = async () => { for (let i = 0; i < 60; i++) await new Promise(r => setImmediate(r)); };
    const tickAll = async () => { for (const t of ticks.filter(t => /turnClockTick/.test(String(t.fn)))) { try { await t.fn(); } catch (e) { loggedKK.push(`tick: ${e.message}`); } } };
    const newIn = (cid, n) => sent.slice(n).filter(x => x.channel === cid).map(x => x.msg);
    const textOf = (msgs) => msgs.map(m => `${m.content} ${JSON.stringify(m.components || [])}`).join('\n');
    const KA = '100000000000000071', KB = '100000000000000072';
    const plainOf = (id) => ({ id, displayName: `user${id}`, roles: { cache: new Map() }, permissions: { has: () => false } });
    const realFetchKK = guild.members.fetch;
    guild.members.fetch = async (uid) => { const mb = await realFetchKK(uid); if (uid === KA || uid === KB) { mb.permissions = { has: () => false }; mb.roles = { cache: new Map() }; } return mb; };
    for (const id of [KA, KB]) dbHandle.prepare("INSERT OR REPLACE INTO characters (guild_id, user_id, str, con, dex, wis, lck, hp_current, rerolls_current) VALUES ('G1', ?, 4, 3, 3, 2, 2, 30, 2)").run(id);
    const chK = new FakeChannel('CK1', 0, 'k-walk', guild); channelsById.set(chK.id, chK);
    const fK = (over) => fire({ channel: chK, ...over });
    const asK = (uid) => (uid === KA || uid === KB ? { member: plainOf(uid) } : {});
    const press = (id, uid, ch = chK, msg = null) => fire({ channel: ch, isButton: true, customId: id, message: msg || { id: nextId(), content: 'x', components: [] }, userId: uid, ...asK(uid) });
    const holdOf = (uid, cid = 'CK1', gid = 'G1') => dbHandle.prepare('SELECT * FROM mode_holds WHERE guild_id=? AND channel_id=? AND user_id=? ORDER BY id DESC LIMIT 1').get(gid, cid, uid);
    const nHolds = () => dbHandle.prepare('SELECT COUNT(*) n FROM mode_holds').get().n;

    // 1 · /roll: held; one at a time; only a GM answers; allowed, the player's own Roll rolls it with advantage
    let n0 = sent.length;
    const askR = await fK({ commandName: 'roll', options: { stat: 'str', mode: 'adv' }, userId: KA, ...asK(KA) });
    const hR = holdOf(KA);
    const cardR = newIn('CK1', n0).find(m => idsOf(m).includes(`advok:${hR?.id}`));
    const again = await fK({ commandName: 'roll', options: { stat: 'dex', mode: 'dis' }, userId: KA, ...asK(KA) });
    const selfOk = await press(`advok:${hR?.id}`, KA, chK, cardR);
    n0 = sent.length;
    const gmOk = await press(`advok:${hR?.id}`, 'U1', chK, cardR);
    const goR = newIn('CK1', n0).find(m => idsOf(m).includes(`advgo:${hR?.id}`));
    const goRText = goR?.content || '';   // as posted: the press edits it
    const hR2 = holdOf(KA);
    const notMine = await press(`advgo:${hR?.id}`, KB, chK, goR);
    n0 = sent.length;
    const goPress = await press(`advgo:${hR?.id}`, KA, chK, goR);
    await settle();
    const hR3 = holdOf(KA);
    const twice = await press(`advgo:${hR?.id}`, KA, chK, goR);
    ok('/roll mode:adv from a player waits: a quiet word to them, a card with Allow and Deny; one at a time; only a GM answers; allowed, the player is pinged with 🎲 Roll, theirs alone, and it rolls with advantage, once',
      /needs a GM's yes/.test(saidOf(askR)) && !!askR.replies[0]?.ephemeral && hR?.state === 'pending' && hR?.via === 'slash'
        && /asks to roll with \*\*advantage\*\*/.test(cardR?.content || '') && (cardR?.content || '').includes('/roll stat:str mode:adv') && idsOf(cardR).includes(`advno:${hR?.id}`)
        && /already have a roll waiting/.test(saidOf(again)) && /Only a GM can answer/.test(saidOf(selfOk))
        && /Advantage allowed\*\* for/.test(saidOf(gmOk)) && hR2?.state === 'allowed' && goRText.includes(`<@${KA}>`) && /press 🎲 Roll within 10 minutes/.test(goRText)
        && /That roll is <@/.test(saidOf(notMine))
        && /\(advantage\)/.test(allOf(goPress) + textOf(newIn('CK1', n0))) && hR3?.state === 'used' && /Rolled with \*\*advantage\*\*/.test(goR?.content || '')
        && /already rolled|is rolled/.test(saidOf(twice)),
      `${saidOf(askR).slice(0, 60)} · ${hR?.state} · ${(cardR?.content || '').replace(/\s+/g, ' ').slice(0, 120)} · ${saidOf(again).slice(0, 40)} · ${saidOf(selfOk).slice(0, 40)} · ${saidOf(gmOk).slice(0, 60)} · ${hR2?.state} · ${(goR?.content || '').slice(0, 60)} · ${saidOf(notMine).slice(0, 40)} · ${allOf(goPress).slice(0, 160)} · ${hR3?.state} · ${saidOf(twice).slice(0, 40)}`);

    // 2 · a fight: a held attack names its stat; the clock waits; denied, it rolls plain at once with no form
    const chK2 = new FakeChannel('CK2', 0, 'k-fight', guild); channelsById.set(chK2.id, chK2);
    const fK2 = (over) => fire({ channel: chK2, ...over });
    const fightK = () => dbHandle.prepare("SELECT * FROM fights WHERE guild_id='G1' AND channel_id='CK2'").get();
    await fK2({ commandName: 'fight', options: { _sub: 'start', players: `<@${KA}> <@${KB}>`, manual: true }, userId: 'U1' });
    dbHandle.prepare("UPDATE fights SET turn_order=?, turn_index=0, phase='attack', current_target=NULL, atk_roll=NULL, def_roll=NULL WHERE guild_id='G1' AND channel_id='CK2'").run(JSON.stringify([KA, KB]));
    const noStat = await fK2({ commandName: 'fight', options: { _sub: 'atk', roll: 'adv' }, userId: KA, ...asK(KA) });
    const hNone = holdOf(KA, 'CK2');
    n0 = sent.length;
    const askA = await fK2({ commandName: 'fight', options: { _sub: 'atk', stat: 'str', target: KB, roll: 'adv' }, userId: KA, ...asK(KA) });
    const hA = holdOf(KA, 'CK2');
    const cardA = newIn('CK2', n0).find(m => idsOf(m).includes(`advno:${hA?.id}`));
    const fA0 = fightK();
    dbHandle.prepare("UPDATE fights SET last_at=?, nudged=0, clock_idle=0 WHERE guild_id='G1' AND channel_id='CK2'").run(Date.now() - 16 * 60000);
    n0 = sent.length; await tickAll();
    const fA1 = fightK();
    const clockSaid = textOf(newIn('CK2', n0));
    n0 = sent.length;
    const gmNo = await press(`advno:${hA?.id}`, 'U1', chK2, cardA);
    await settle();
    const fA2 = fightK();
    const plainOut = textOf(newIn('CK2', n0));
    const hA2 = holdOf(KA, 'CK2');
    ok('a fight: a held attack must name its stat; held, the fight stands and the turn clock waits on it; denied, it rolls plain at once — the player told, no form — and the defence is called',
      /Name the stat/.test(saidOf(noStat)) && !hNone
        && /needs a GM's yes/.test(saidOf(askA)) && hA?.state === 'pending' && !!cardA && (cardA?.content || '').includes(`/fight atk stat:str target:<@${KB}> roll:adv`) && fA0.phase === 'attack'
        && fA1.turn_index === 0 && fA1.phase === 'attack' && Number(fA1.last_at) > Date.now() - 60000 && !/quiet/.test(clockSaid)
        && /Advantage denied\*\* for/.test(saidOf(gmNo)) && hA2?.state === 'denied'
        && plainOut.includes(`<@${KA}> ❌ A GM said no to **advantage**`) && fA2.phase === 'defend' && fA2.current_target === KB
        && !/\(advantage\)/.test(plainOut) && !gmNo.replies.some(x => x.modal),
      `${saidOf(noStat).slice(0, 50)} · ${hNone?.id} · ${saidOf(askA).slice(0, 40)} · ${hA?.state} · ${(cardA?.content || '').replace(/\s+/g, ' ').slice(0, 120)} · ${fA0?.phase} · ${fA1?.turn_index}/${fA1?.phase} ${Date.now() - Number(fA1?.last_at)}ms · ${clockSaid.slice(0, 80)} · ${saidOf(gmNo).slice(0, 60)} · ${hA2?.state} · ${plainOut.replace(/\s+/g, ' ').slice(0, 240)} · ${fA2?.phase}/${fA2?.current_target}`);

    // 3 · allowed: the Roll opens the defence form, a dismissed one opens again, and its submit rolls with advantage and spends the hold
    n0 = sent.length;
    const askD = await fK2({ commandName: 'fight', options: { _sub: 'def', stat: 'dex', roll: 'adv' }, userId: KB, ...asK(KB) });
    const hD = holdOf(KB, 'CK2');
    const cardD = newIn('CK2', n0).find(m => idsOf(m).includes(`advok:${hD?.id}`));
    n0 = sent.length;
    await press(`advok:${hD?.id}`, 'U1', chK2, cardD);
    const goD = newIn('CK2', n0).find(m => idsOf(m).includes(`advgo:${hD?.id}`));
    const goD1 = await press(`advgo:${hD?.id}`, KB, chK2, goD);
    const hD1 = holdOf(KB, 'CK2');
    const form1 = goD1.replies.find(x => x.modal)?.modal;
    const goD2 = await press(`advgo:${hD?.id}`, KB, chK2, goD);
    const form2 = goD2.replies.find(x => x.modal)?.modal;
    const subD = await fK2({ isModal: true, customId: form2 || 'frp:none', fields: { action: 'braces', speech: '' }, userId: KB, ...asK(KB) });
    await settle();
    const hD2 = holdOf(KB, 'CK2');
    const fD = fightK();
    ok('allowed in a fight: the Roll opens the defence form (dismissed, it opens again); the submit rolls the defence with advantage, spends the hold and takes the button away',
      !!askD.replies[0]?.ephemeral && hD?.state === 'pending' && !!goD && hD1?.state === 'allowed' && /^frp:/.test(form1 || '') && /^frp:/.test(form2 || '')
        && /\(advantage\)/.test(allOf(subD)) && hD2?.state === 'used' && fD.def_roll != null && /Rolled with \*\*advantage\*\*/.test(goD?.content || '') && (goD?.components || []).length === 0,
      `${hD?.state} · ${!!goD} · ${hD1?.state} · ${form1} · ${form2} · ${allOf(subD).slice(0, 200)} · ${hD2?.state} · ${fD?.def_roll} · ${(goD?.content || '').slice(0, 60)}`);
    await fK2({ commandName: 'fight', options: { _sub: 'end' }, userId: 'U1' });

    // 4 · typed: the card answers the message; denied, the plain roll answers it too
    const mkK = (ch, text, uid) => ({ id: nextId(), content: text, author: { id: uid, bot: false, username: `user${uid}` }, guild, channel: ch, channelId: ch.id,
      member: plainOf(uid), attachments: { size: 0, first: () => null }, client,
      reply: async (p) => { replies.push(norm(p)); return { id: nextId() }; } });
    const msgT = mkK(chK, 'stra heave', KB);
    n0 = sent.length; replies.length = 0;
    for (const fn of listeners.messageCreate || []) await fn(msgT);
    await settle();
    const hT = holdOf(KB);
    const cardT = newIn('CK1', n0).find(m => idsOf(m).includes(`advno:${hT?.id}`));
    n0 = sent.length;
    const gmNoT = await press(`advno:${hT?.id}`, 'U1', chK, cardT);
    await settle();
    const plainT = newIn('CK1', n0);
    const hT2 = holdOf(KB);
    ok('typed stra waits too: the card answers the message; denied, the plain roll answers the same message',
      hT?.via === 'typed' && cardT?.replyTo === msgT.id && /stra heave/.test(cardT?.content || '')
        && /Advantage denied/.test(saidOf(gmNoT)) && hT2?.state === 'denied' && plainT.some(m => m.replyTo === msgT.id) && !/\(advantage\)/.test(textOf(plainT)),
      `${hT?.via} · ${cardT?.replyTo === msgT.id} · ${(cardT?.content || '').replace(/\s+/g, ' ').slice(0, 100)} · ${hT2?.state} · ${plainT.map(m => `${m.replyTo === msgT.id}:${m.content.slice(0, 40)}`).join(' | ')}`);

    // 5 · nobody answers: five minutes on, the card closes and the player is told
    n0 = sent.length;
    await fK({ commandName: 'roll', options: { dice: '1d20', mode: 'dis' }, userId: KA, ...asK(KA) });
    const hL = holdOf(KA);
    dbHandle.prepare('UPDATE mode_holds SET created_at=? WHERE id=?').run(Date.now() - 6 * 60000, hL?.id);
    await tickAll();
    const hL2 = holdOf(KA);
    const told = textOf(newIn('CK1', n0));
    ok('unanswered for five minutes: the card closes and the player is told they cannot roll with advantage or disadvantage without a GM\'s approval',
      hL?.state === 'pending' && hL?.mode === 'dis' && hL2?.state === 'lapsed'
        && told.includes(`<@${KA}> ⌛ No GM answered in 5 minutes. You can't roll with advantage or disadvantage without a GM's approval`)
        && /No GM answered\*\* — no disadvantage/.test(told),
      `${hL?.state}/${hL?.mode} · ${hL2?.state} · ${told.replace(/\s+/g, ' ').slice(0, 260)}`);

    // 6 · allowed and never pressed: ten minutes on, the button goes
    await fK({ commandName: 'roll', options: { dice: '1d20', mode: 'adv' }, userId: KB, ...asK(KB) });
    const hE = holdOf(KB);
    n0 = sent.length;
    await press(`advok:${hE?.id}`, 'U1');
    const goE = newIn('CK1', n0).find(m => idsOf(m).includes(`advgo:${hE?.id}`));
    dbHandle.prepare('UPDATE mode_holds SET decided_at=? WHERE id=?').run(Date.now() - 11 * 60000, hE?.id);
    await tickAll();
    const hE2 = holdOf(KB);
    const lateGo = await press(`advgo:${hE?.id}`, KB, chK, goE);
    ok('allowed and never pressed: ten minutes on, the Roll button goes, and a late press is told so',
      hE?.state === 'pending' && !!goE && hE2?.state === 'expired' && /went unused/.test(goE?.content || '') && /run out/.test(saidOf(lateGo)),
      `${hE?.state} · ${!!goE} · ${hE2?.state} · ${(goE?.content || '').slice(0, 60)} · ${saidOf(lateGo).slice(0, 60)}`);

    // 7 · a GM is never held; the switch lets players pick freely
    const nH0 = nHolds();
    const gmRoll = await fK({ commandName: 'roll', options: { dice: '1d20', mode: 'adv' }, userId: 'U1' });
    const offCfg = await fK({ commandName: 'config', options: { _group: 'mechanics', _sub: 'advapproval', enabled: false }, userId: 'U1' });
    const showCfg = await fK({ commandName: 'config', options: { _group: 'mechanics', _sub: 'advapproval' }, userId: 'U1' });
    const freeRoll = await fK({ commandName: 'roll', options: { dice: '1d20', mode: 'adv' }, userId: KA, ...asK(KA) });
    const onCfg = await fK({ commandName: 'config', options: { _group: 'mechanics', _sub: 'advapproval', enabled: true }, userId: 'U1' });
    const plainCfg = await fK({ commandName: 'config', options: { _group: 'mechanics', _sub: 'advapproval', enabled: false }, userId: KA, ...asK(KA) });
    ok('a GM\'s own advantage never waits; /config mechanics advapproval enabled:false lets players pick freely, shows itself, and switches back on; a player cannot switch it',
      /\(advantage\)/.test(allOf(gmRoll)) && /freely/.test(saidOf(offCfg)) && /freely/.test(saidOf(showCfg)) && /\(advantage\)/.test(allOf(freeRoll))
        && /waits on a GM/.test(saidOf(onCfg)) && nHolds() === nH0 && !/freely/.test(saidOf(plainCfg)) && dbHandle.prepare("SELECT adv_approval FROM guild_config WHERE guild_id='G1'").get()?.adv_approval === 1,
      `${allOf(gmRoll).slice(0, 80)} · ${saidOf(offCfg).slice(0, 60)} · ${saidOf(showCfg).slice(0, 60)} · ${allOf(freeRoll).slice(0, 80)} · ${saidOf(onCfg).slice(0, 60)} · ${nHolds()}/${nH0} · ${saidOf(plainCfg).slice(0, 60)}`);

    // 8 · 5e: inspiration puts 🔼 on the next roll itself; a skill check asked with advantage waits
    const g5 = lastClient?.guilds?.cache?.get('G5'), c5 = channelsById.get('C5');
    if (g5 && c5) {
      const F51 = '100000000000000051';
      const realFetch5 = g5.members.fetch;
      g5.members.fetch = async (uid) => { const mb = await realFetch5(uid); if (uid === F51) { mb.permissions = { has: () => false }; mb.roles = { cache: new Map() }; } return mb; };
      const f5 = (over) => fire({ guild: g5, channel: c5, ...over });
      const grant = await f5({ commandName: 'dnd', options: { _sub: 'inspiration', grant: true, user: F51 }, userId: 'U1' });
      const spend = await f5({ commandName: 'dnd', options: { _sub: 'inspiration', use: true }, userId: F51, member: plainOf(F51) });
      const mk = dbHandle.prepare("SELECT next_mark, inspiration FROM characters WHERE guild_id='G5' AND user_id=?").get(F51);
      const save = await f5({ commandName: 'roll', options: { save: 'dex' }, userId: F51, member: plainOf(F51) });
      const mk2 = dbHandle.prepare("SELECT next_mark FROM characters WHERE guild_id='G5' AND user_id=?").get(F51);
      const askS = await f5({ commandName: 'roll', options: { skill: 'stealth', mode: 'adv' }, userId: F51, member: plainOf(F51) });
      const hS = holdOf(F51, 'C5', 'G5');
      g5.members.fetch = realFetch5;
      ok('5e: spending inspiration puts 🔼 on the next roll itself, so the save rolls with advantage unasked; a skill check asked with advantage waits on a GM',
        /granted/.test(saidOf(grant)) && /🔼 advantage on their next roll/.test(saidOf(spend)) && mk?.next_mark === 'adv' && Number(mk?.inspiration) === 0
          && /\(advantage\)/.test(allOf(save)) && mk2?.next_mark == null
          && hS?.state === 'pending' && /needs a GM's yes/.test(saidOf(askS)) && (hS ? JSON.parse(hS.payload).str?.skill === 'stealth' : false),
        `${saidOf(grant).slice(0, 40)} · ${saidOf(spend).slice(0, 60)} · ${mk?.next_mark}/${mk?.inspiration} · ${allOf(save).slice(0, 100)} · ${mk2?.next_mark} · ${hS?.state} · ${saidOf(askS).slice(0, 40)}`);
    } else ok('5e: the I walk left a 5e server to use', false, 'no G5');

    // 9 · an auto fight between Heroes: WIS swings for the WIS Hero, and every signature roll shows both dice
    const KH1 = '100000000000000073', KH2 = '100000000000000074';
    dbHandle.prepare("INSERT OR REPLACE INTO characters (guild_id, user_id, str, con, dex, wis, lck, hp_current, is_hero, signature_stat) VALUES ('G1', ?, 5, 5, 4, 5, 1, 6, 1, 'wis')").run(KH1);
    dbHandle.prepare("INSERT OR REPLACE INTO characters (guild_id, user_id, str, con, dex, wis, lck, hp_current, is_hero, signature_stat) VALUES ('G1', ?, 5, 5, 4, 4, 2, 6, 1, 'str')").run(KH2);
    const chK3 = new FakeChannel('CK3', 0, 'k-auto', guild); channelsById.set(chK3.id, chK3);
    const realTOK = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...a) => setImmediate(() => fn(...a));
    n0 = sent.length;
    await fire({ channel: chK3, commandName: 'fight', options: { _sub: 'auto', mode: 'full', players: `<@${KH1}> <@${KH2}>` }, userId: 'U1' });
    for (let i = 0; i < 8; i++) await settle();
    globalThis.setTimeout = realTOK;
    const autoText = textOf(newIn('CK3', n0));
    const sigLines = autoText.split('\n').filter(l => /signature advantage/.test(l));
    ok('an auto fight between Heroes: the WIS Hero swings and parries with WIS, the STR Hero with STR, and every signature roll shows the kept die and the dropped one',
      new RegExp(`user${KH1} attacks [^\\n]* with WIS`).test(autoText) && new RegExp(`user${KH2} attacks [^\\n]* with STR`).test(autoText)
        && sigLines.length >= 2 && sigLines.every(l => /\(signature advantage\) → \[\d+, ~~\d+~~\]/.test(l)),
      `${sigLines.length} · ${sigLines.slice(0, 2).join(' | ').slice(0, 200)} · ${autoText.replace(/\s+/g, ' ').slice(0, 300)}`);

    guild.members.fetch = realFetchKK;
    const threwKK = loggedKK.filter(l => /ReferenceError|TypeError|is not a function|Cannot read|is not defined|SqliteError|no such column/.test(l));
    console.error = realErrKK;
    ok('nothing in the K walk threw', threwKK.length === 0, threwKK.slice(0, 3).join('\n        '));
  }

  // ── Build L (2026-11-09): the naturals on grapple, hold, feint, deflect and
  // disarm; a kept hold's answer; the price of a trick; a stray NPC sheet ──
  if (dbHandle) {
    const realErrL = console.error; const loggedL = [];
    console.error = (...a) => { loggedL.push(a.map(x => (x && x.stack) ? x.stack.split('\n').slice(0, 2).join(' | ') : String(x)).join(' ')); };
    const idsOf = (m) => (m?.components || []).flatMap(row => ((row._d || row).components || []).map(b => (b._d || b).customId || ''));
    const saidOf = (r) => (r?.replies || []).map(x => x.content || '').join('\n');
    const allOf = (r) => (r?.replies || []).map(x => JSON.stringify(x)).join(' ');
    const modalOf = (r) => (r?.replies || []).find(x => x.modal)?.modal || null;
    const flat1 = (t) => String(t || '').replace(/\s+/g, ' ');
    const settle = async () => { for (let i = 0; i < 60; i++) await new Promise(r => setImmediate(r)); };
    const tickAll = async () => { for (const t of ticks.filter(t => /turnClockTick/.test(String(t.fn)))) { try { await t.fn(); } catch (e) { loggedL.push(`tick: ${e.message}`); } } };
    const newIn = (cid, n) => sent.slice(n).filter(x => x.channel === cid).map(x => x.msg);
    const textOf = (msgs) => msgs.map(m => `${m.content} ${JSON.stringify(m.components || [])}`).join('\n');
    // Dice in order — (n - 0.5) / 20 sits mid-slot for a d20 — then a middling 11.
    const realRandL = Math.random;
    const withDice = async (nats, fn) => {
      const q = nats.map(n => (n - 0.5) / 20);
      Math.random = () => (q.length ? q.shift() : 0.525);
      try { const r = await fn(); await settle(); return r; } finally { Math.random = realRandL; }
    };
    const LA = '100000000000000081', LB = '100000000000000082', LW = '100000000000000083';
    const plainOf = (id) => ({ id, displayName: `user${id}`, roles: { cache: new Map() }, permissions: { has: () => false } });
    const realFetchL = guild.members.fetch;
    guild.members.fetch = async (uid) => { const mb = await realFetchL(uid); if ([LA, LB, LW].includes(uid)) { mb.permissions = { has: () => false }; mb.roles = { cache: new Map() }; } return mb; };
    const asL = (uid) => ([LA, LB, LW].includes(uid) ? { member: plainOf(uid) } : {});
    const putChar = (id, str, dex, wis, w1 = null, w2 = null) => dbHandle.prepare("INSERT OR REPLACE INTO characters (guild_id, user_id, str, con, dex, wis, lck, hp_current, weapon1, weapon2) VALUES ('G1', ?, ?, 5, ?, ?, 1, 30, ?, ?)").run(id, str, dex, wis, w1, w2);
    putChar(LA, 5, 4, 5, 'Longsword', 'Kite shield');
    putChar(LB, 4, 4, 8);
    putChar(LW, 2, 2, 2);
    const putNpc = (name, str, dex, wis, hp = 30) => dbHandle.prepare("INSERT OR REPLACE INTO npcs (guild_id, name, str, con, dex, wis, lck, hp_current) VALUES ('G1', ?, ?, 3, ?, ?, 1, ?)").run(name, str, dex, wis, hp);
    putNpc('Lhound', 10, 2, 1); putNpc('Lcrow', 1, 1, 1); putNpc('Lbrute', 3, 2, 1);
    const chL = new FakeChannel('CL1', 0, 'l-walk', guild); channelsById.set(chL.id, chL);
    const fL1 = (over) => fire({ channel: chL, ...over });
    const fightL = (cid = 'CL1') => dbHandle.prepare("SELECT * FROM fights WHERE guild_id='G1' AND channel_id=?").get(cid);
    const setL = (o, cid = 'CL1') => { const ks = Object.keys(o); dbHandle.prepare(`UPDATE fights SET ${ks.map(k => `${k}=?`).join(', ')} WHERE guild_id='G1' AND channel_id=?`).run(...ks.map(k => (o[k] !== null && typeof o[k] === 'object') ? JSON.stringify(o[k]) : o[k]), cid); };
    const hpOf = (id, cid = 'CL1') => JSON.parse(fightL(cid)?.hp_state || '{}')[id];
    const fxOf = (id, cid = 'CL1') => JSON.parse(fightL(cid)?.effect_state || '{}')[id] || {};
    const heldBy = (id, cid = 'CL1') => JSON.parse(fightL(cid)?.grapples || '{}')[id] || null;
    const FRESH = { phase: 'attack', current_target: null, atk_kind: null, atk_roll: null, atk_nat: null, def_roll: null, def_nat: null, effect_state: {}, grapples: {} };
    const act = (uid, o, ch = chL) => fire({ channel: ch, commandName: 'fight', options: { _sub: 'act', ...o }, userId: uid, ...asL(uid) });
    const press = (id, uid, ch = chL) => fire({ channel: ch, isButton: true, customId: id, message: { id: nextId(), content: 'x', components: [] }, userId: uid, ...asL(uid) });
    const submit = (modal, uid, ch = chL, fields = { action: '', speech: '' }) => fire({ channel: ch, isModal: true, customId: modal || 'frp:none', fields, userId: uid, ...asL(uid) });
    const quietL = (mins) => dbHandle.prepare("UPDATE fights SET last_at=?, nudged=0, clock_idle=0 WHERE guild_id='G1' AND channel_id='CL1'").run(Date.now() - mins * 60000);
    await fL1({ commandName: 'fight', options: { _sub: 'start', players: `<@${LA}> <@${LB}> <@${LW}>`, manual: true }, userId: 'U1' });

    // 1 · a grip needs STR 4+: refused before anything is spent
    setL({ ...FRESH, turn_order: [LW, LA, LB], turn_index: 0, effect_state: { [LW]: { fooled: true } } });
    const weak = await act(LW, { action: 'grapple', target: LA, flavour: 'grab' });
    ok('a grapple needs STR 4+ on Knightfall: refused, the fight unmoved, nothing spent',
      /Grappling needs \*\*STR 4\+\*\*/.test(saidOf(weak)) && fightL().phase === 'attack' && fxOf(LW).fooled === true,
      `${flat1(saidOf(weak)).slice(0, 80)} · ${fightL().phase} · ${JSON.stringify(fxOf(LW))}`);

    // 2 · the grab's naturals
    const grabSave = async (gNat, sNat) => {
      setL({ ...FRESH, turn_order: [LA, LB], turn_index: 0 });
      await withDice([gNat], () => act(LA, { action: 'grapple', target: LB, flavour: 'grab' }));
      return withDice([sNat], () => act(LB, { action: 'save' }));
    };
    const hpB0 = hpOf(LB);
    const g1 = await grabSave(1, 2);
    const held1 = heldBy(LB), hpB1 = hpOf(LB), ti1 = fightL().turn_index;
    const g20 = await grabSave(20, 20);
    const held20 = heldBy(LB), hpB20 = hpOf(LB);
    const gS = await grabSave(12, 20);
    const heldS = heldBy(LB);
    ok('a grab of 1 fails outright; twenty meets twenty and the grab wins, for 2 wounds; a save of 20 twists free of an ordinary grab',
      /fumbles the grab — a natural 1, it fails outright/.test(saidOf(g1)) && !held1 && hpB1 === hpB0 && ti1 === 1
        && /Twenty meets twenty!\*\* The grab wins/.test(saidOf(g20)) && /seizes \*\*user\d+\*\* for \*\*2\*\* wounds/.test(saidOf(g20)) && held20 === LA && hpB20 === hpB0 - 2
        && /A natural 20 — \*\*user\d+\*\* twists free/.test(saidOf(gS)) && !heldS,
      `${flat1(saidOf(g1)).slice(0, 160)} · ${held1} ${hpB1}/${hpB0} @${ti1} · ${flat1(saidOf(g20)).slice(0, 200)} · ${held20} ${hpB20} · ${flat1(saidOf(gS)).slice(0, 140)} · ${heldS}`);

    // 3 · a kept hold: the grappler rolls; the captive answers by button; a
    // failed break pays the round's wound at once, a second costs 1 more, and
    // the turn's end then costs nothing
    setL({ ...FRESH, turn_order: [LA, LB], turn_index: 0, grapples: { [LB]: LA } });
    const hp3 = hpOf(LB);
    const mP = await press('fact:maintain', LA);
    const mS = await withDice([10], () => submit(modalOf(mP), LA));
    const f3a = fightL();
    const mCard = mS.replies.find(x => /Break free/.test(x.content || ''));
    const bP = await press('fbreak', LB);
    const bWrong = await press('fbreak', LW);
    const bS = await withDice([3], () => submit(modalOf(bP), LB));
    const hp3a = hpOf(LB), fx3a = fxOf(LB), f3b = fightL();
    const esc = await withDice([12, 4], () => act(LB, { action: 'escape' }));
    const hp3b = hpOf(LB), fx3b = fxOf(LB), f3c = fightL();
    ok('a kept hold: the grappler rolls STR and the captive is pinged with Break free and Stay; a failed break pays the round’s wound at once, a second that round 1 more, and the turn’s end nothing',
      !!modalOf(mP) && f3a.phase === 'defend' && f3a.atk_kind === 'hold' && f3a.current_target === LB && f3a.atk_roll === 15
        && idsOf(mCard).includes('fbreak') && idsOf(mCard).includes('fstay') && (mCard?.content || '').includes(`<@${LB}>`)
        && !!modalOf(bP) && /the answer is theirs/.test(saidOf(bWrong))
        && /this round's wound now — \*\*1\*\*/.test(saidOf(bS)) && hp3a === hp3 - 1 && fx3a.holdPaid === true && f3b.turn_index === 1 && f3b.phase === 'attack'
        && /Another failed struggle this round — \*\*1\*\* more wound/.test(saidOf(esc)) && /this round's wound is already paid/.test(saidOf(esc))
        && hp3b === hp3 - 2 && !fx3b.holdPaid && f3c.turn_index === 0 && heldBy(LB) === LA,
      `${!!modalOf(mP)} · ${f3a.phase}/${f3a.atk_kind}/${f3a.current_target === LB}/${f3a.atk_roll} · ${idsOf(mCard).join(',')} · ${flat1(saidOf(bWrong)).slice(0, 60)} · ${flat1(saidOf(bS)).slice(0, 240)} · ${hp3a}/${hp3} ${JSON.stringify(fx3a)} @${f3b.turn_index} · ${flat1(saidOf(esc)).slice(0, 300)} · ${hp3b} ${JSON.stringify(fx3b)} @${f3c.turn_index}`);

    // 4 · a round with no attempt costs its wound at the turn's end, a GM's
    // skip included; breaking out first costs nothing
    setL({ turn_index: 1, phase: 'attack', current_target: null, atk_kind: null });
    const hp4 = hpOf(LB);
    const sk = await fL1({ commandName: 'gm', options: { _group: 'override', _sub: 'skip' }, userId: 'U1' });
    const hp4a = hpOf(LB), f4 = fightL();
    setL({ turn_index: 1 });
    const out4 = await withDice([3, 15], () => act(LB, { action: 'escape' }));
    const hp4b = hpOf(LB);
    ok('a held fighter’s turn that passes with no attempt still costs its wound — a GM’s skip included, its lines posted; breaking out first costs nothing',
      /skipped by the GM/.test(saidOf(sk)) && /still held by \*\*user\d+\*\* — \*\*1\*\* wound/.test(saidOf(sk)) && hp4a === hp4 - 1 && f4.turn_index === 0
        && /breaks free of/.test(saidOf(out4)) && !heldBy(LB) && hp4b === hp4a && !/wound/.test(saidOf(out4)),
      `${flat1(saidOf(sk)).slice(0, 220)} · ${hp4a}/${hp4} @${f4.turn_index} · ${flat1(saidOf(out4)).slice(0, 200)} · ${heldBy(LB)} ${hp4b}`);

    // 5 · a hold of 20: staying keeps the flat for their next roll, and the
    // escape that follows rolls it
    setL({ ...FRESH, turn_order: [LA, LB], turn_index: 0, grapples: { [LB]: LA } });
    const m5P = await press('fact:maintain', LA);
    const m5S = await withDice([20], () => submit(modalOf(m5P), LA));
    const sP = await press('fstay', LB);
    const sS = await submit(modalOf(sP), LB);
    const fx5 = fxOf(LB), f5 = fightL();
    const e5 = await withDice([5, 9], () => act(LB, { action: 'escape' }));
    const fx5b = fxOf(LB);
    ok('a hold of 20: the captive who stays keeps a flat next roll, and the escape on their turn is a flat d20; the hold keeps and the turn passes on Stay',
      /A natural 20 — if \*\*user\d+\*\* struggles, it is on a flat d20/.test(saidOf(m5S)) && !!modalOf(sP)
        && /stays in the hold — it keeps, and this round's wound lands at the end of their turn/.test(saidOf(sS)) && /natural 20 stays with them/.test(saidOf(sS))
        && fx5.fooled === true && f5.turn_index === 1 && f5.phase === 'attack' && heldBy(LB) === LA
        && /escape, flat d20\): \*\*9\*\*/.test(saidOf(e5)) && !fx5b.fooled,
      `${flat1(saidOf(m5S)).slice(0, 160)} · ${flat1(saidOf(sS)).slice(0, 200)} · ${JSON.stringify(fx5)} @${f5.turn_index}/${f5.phase} · ${flat1(saidOf(e5)).slice(0, 220)} · ${JSON.stringify(fx5b)}`);

    // 6 · an escape's naturals
    const escWith = async (dice) => { setL({ ...FRESH, turn_order: [LA, LB], turn_index: 1, grapples: { [LB]: LA } }); return withDice(dice, () => act(LB, { action: 'escape' })); };
    const eH20 = await escWith([20, 18]);
    const heldH20 = heldBy(LB);
    const eB20 = await escWith([10, 20]);
    const fxA20 = fxOf(LA), heldB20 = heldBy(LB);
    const hp6 = hpOf(LB);
    const eB1 = await escWith([10, 1]);
    const hp6a = hpOf(LB);
    const eTie = await escWith([5, 6]);   // 10 against 10
    const heldTie = heldBy(LB), hp6b = hpOf(LB);
    const eH1 = await escWith([1, 2]);
    const fxA1 = fxOf(LA), heldH1 = heldBy(LB), f6 = fightL();
    ok('an escape: a hold of 20 makes it a flat d20; a break of 20 frees them whatever the totals and leaves the grappler’s next attack flat; a break of 1 costs 2 wounds; a tie keeps the hold; a hold of 1 slips at once',
      /The hold's natural 20 — \*\*user\d+\*\* struggles on a flat d20/.test(saidOf(eH20)) && /escape, flat d20\)/.test(saidOf(eH20)) && heldH20 === LA
        && /A natural 20 — \*\*user\d+\*\* bursts free of \*\*user\d+\*\*, whose next attack is a flat d20/.test(saidOf(eB20)) && fxA20.flatAtk === true && !heldB20
        && /The struggle costs \*\*user\d+\*\* \*\*2\*\* wounds/.test(saidOf(eB1)) && hp6a === hp6 - 2
        && /\(ties go to the grappler\)/.test(saidOf(eTie)) && heldTie === LA
        && /the grip slips: \*\*user\d+\*\* is free at once, no wound, and \*\*user\d+\*\*'s next roll is a flat d20 at disadvantage/.test(saidOf(eH1))
        && !/escape[,)]/.test(saidOf(eH1)) && fxA1.fooled === true && fxA1.fooledDis === true && !fxA1.flatAtk && !heldH1 && hpOf(LB) === hp6b && f6.turn_index === 0,
      `${flat1(saidOf(eH20)).slice(0, 160)} · ${heldH20 === LA} · ${flat1(saidOf(eB20)).slice(0, 160)} · ${JSON.stringify(fxA20)} ${heldB20} · ${flat1(saidOf(eB1)).slice(0, 160)} ${hp6a}/${hp6} · ${flat1(saidOf(eTie)).slice(0, 160)} ${heldTie} · ${flat1(saidOf(eH1)).slice(0, 240)} ${JSON.stringify(fxA1)} ${heldH1} ${hpOf(LB)}/${hp6b} @${f6.turn_index}`);

    // 7 · the turn clock: a captive gone quiet is reminded, then stays
    await fL1({ commandName: 'session', options: { _sub: 'clock', timeout: 'skip' }, userId: 'U1' });
    setL({ ...FRESH, turn_order: [LA, LB], turn_index: 0, grapples: { [LB]: LA } });
    const m7P = await press('fact:maintain', LA);
    await withDice([10], () => submit(modalOf(m7P), LA));
    const hp7 = hpOf(LB);
    quietL(6); let n0 = sent.length; await tickAll();
    const rem7 = textOf(newIn('CL1', n0));
    quietL(16); n0 = sent.length; await tickAll();
    const stay7 = textOf(newIn('CL1', n0)), f7 = fightL();
    ok('the turn clock: a captive gone quiet on a kept hold is reminded what it waits for, then stays in it — the hold keeps, no wound yet, the turn moves on',
      /has a kept hold to answer — break free or stay/.test(rem7) && /they stay in the hold/.test(rem7)
        && /minutes quiet — \*\*user\d+\*\* stays in the hold/.test(stay7) && /stays in the hold — it keeps/.test(stay7)
        && f7.turn_index === 1 && f7.phase === 'attack' && hpOf(LB) === hp7 && heldBy(LB) === LA,
      `${flat1(rem7).slice(0, 220)} · ${flat1(stay7).slice(0, 260)} · @${f7.turn_index}/${f7.phase} · ${hpOf(LB)}/${hp7}`);

    // 8 · an NPC captive on auto struggles by itself, and the chain goes on
    const chL2 = new FakeChannel('CL2', 0, 'l-auto', guild); channelsById.set(chL2.id, chL2);
    await fire({ channel: chL2, commandName: 'fight', options: { _sub: 'start', players: `<@${LA}>`, npcs: 'Lbrute', manual: true }, userId: 'U1' });
    setL({ ...FRESH, turn_order: [LA, 'npc:Lbrute'], turn_index: 0, grapples: { 'npc:Lbrute': LA }, auto_npc: 1 }, 'CL2');
    const realTOL = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...a) => setImmediate(() => fn(...a));
    n0 = sent.length;
    const m8P = await press('fact:maintain', LA, chL2);
    const m8S = await withDice([5, 20], async () => { const r = await submit(modalOf(m8P), LA, chL2); for (let i = 0; i < 8; i++) await settle(); return r; });
    globalThis.setTimeout = realTOL;
    const auto8 = textOf(newIn('CL2', n0)), f8 = fightL('CL2');
    ok('an NPC captive on auto struggles by itself — a 20 bursts free and leaves the grappler’s next attack flat — and the chain goes on to its own swing',
      /struggles against it/.test(saidOf(m8S)) && /Break free\*\* — Lbrute/.test(auto8) && /bursts free of \*\*user\d+\*\*, whose next attack is a flat d20/.test(auto8)
        && !heldBy('npc:Lbrute', 'CL2') && fxOf(LA, 'CL2').flatAtk === true && f8.phase === 'defend' && f8.current_target === LA,
      `${flat1(saidOf(m8S)).slice(0, 160)} · ${flat1(auto8).slice(0, 400)} · ${heldBy('npc:Lbrute', 'CL2')} ${JSON.stringify(fxOf(LA, 'CL2'))} · ${f8.phase}/${f8.current_target === LA}`);

    // 9 · the feint's naturals, and the price
    const feintWith = async (fNat, iNat) => {
      dbHandle.prepare("UPDATE characters SET deception_spent=0 WHERE guild_id='G1' AND user_id=?").run(LA);
      setL({ ...FRESH, turn_order: [LA, LB], turn_index: 0 });
      await withDice([fNat], () => act(LA, { action: 'feint', target: LB, feint: 'a lunge high' }));
      return withDice([iNat], () => act(LB, { action: 'insight' }));
    };
    const hp9 = hpOf(LB);
    const f20 = await feintWith(20, 19);
    const hp9a = hpOf(LB), fxB9 = fxOf(LB), fxA9 = fxOf(LA);
    const f1 = await feintWith(1, 10);
    const fxA9b = fxOf(LA), fxB9b = fxOf(LB), hp9b = hpOf(LB);
    setL({ phase: 'attack', current_target: null, atk_kind: null, turn_index: 0 });
    const bite = await withDice([15, 4], () => fL1({ commandName: 'fight', options: { _sub: 'atk', stat: 'str', target: LB, flavour: 'swing' }, userId: LA, ...asL(LA) }));
    const f9 = fightL(), fxA9c = fxOf(LA);
    const i20 = await feintWith(15, 20);
    const hp9c = hpOf(LB);
    const i1 = await feintWith(2, 1);
    const hp9d = hpOf(LB), fxB9d = fxOf(LB);
    ok('a feint of 20 fools them whatever the insight and lands for 2; a feint of 1 is a total failure; the feinter pays a flat next roll either way — at disadvantage after a 1, and it bites; an insight of 20 sees through, of 1 is fooled',
      /fooled whatever they read/.test(saidOf(f20)) && hp9a === hp9 - 2 && fxB9.fooled === true && fxA9.fooled === true && !fxA9.flatDef
        && /The price: \*\*user\d+\*\*'s next roll is a flat d20\._/.test(saidOf(f20))
        && /botches the feint — a natural 1, a total failure/.test(saidOf(f1)) && fxA9b.fooled === true && fxA9b.fooledDis === true && !fxB9b.fooled && hp9b === hp9a
        && /flat d20, at disadvantage\._/.test(saidOf(f1))
        && f9.atk_roll === 4 && /🎭 flat d20 \(disadvantage\)/.test(saidOf(bite)) && !fxA9c.fooled && !fxA9c.fooledDis
        && /A natural 20 — \*\*user\d+\*\* sees straight through it/.test(saidOf(i20)) && hp9c === hp9b
        && /A natural 1 on the insight — \*\*user\d+\*\* is completely fooled/.test(saidOf(i1)) && hp9d === hp9c - 2 && fxB9d.fooled === true,
      `${flat1(saidOf(f20)).slice(0, 200)} · ${hp9a}/${hp9} ${JSON.stringify(fxB9)} ${JSON.stringify(fxA9)} · ${flat1(saidOf(f1)).slice(0, 160)} · ${JSON.stringify(fxA9b)} ${JSON.stringify(fxB9b)} ${hp9b} · ${f9.atk_roll} ${flat1(saidOf(bite)).slice(0, 160)} ${JSON.stringify(fxA9c)} · ${flat1(saidOf(i20)).slice(0, 140)} ${hp9c} · ${flat1(saidOf(i1)).slice(0, 160)} ${hp9d} ${JSON.stringify(fxB9d)}`);

    // 10 · a defensive feint
    const chL3 = new FakeChannel('CL3', 0, 'l-pve', guild); channelsById.set(chL3.id, chL3);
    const f3 = (over) => fire({ channel: chL3, ...over });
    await f3({ commandName: 'fight', options: { _sub: 'start', players: `<@${LA}>`, npcs: 'Lhound, Lcrow', manual: true }, userId: 'U1' });
    const npcSwing = (nat) => { setL({ ...FRESH, turn_order: ['npc:Lhound', LA, 'npc:Lcrow'], turn_index: 0 }, 'CL3'); return withDice([nat], () => f3({ commandName: 'fight', options: { _sub: 'atk', npc: 'Lhound', stat: 'str', target: LA, flavour: 'claws' }, userId: 'U1' })); };
    const dfeint = async (aNat, dNat) => {
      dbHandle.prepare("UPDATE characters SET deception_spent=0 WHERE guild_id='G1' AND user_id=?").run(LA);
      await npcSwing(aNat);
      await withDice([dNat], () => f3({ commandName: 'fight', options: { _sub: 'act', action: 'feint', feint: 'a stumble' }, userId: LA, ...asL(LA) }));
      return f3({ commandName: 'fight', options: { _sub: 'resolve' }, userId: 'U1' });
    };
    const d10 = await dfeint(5, 15);
    const fxH10 = fxOf('npc:Lhound', 'CL3'), fxA10 = fxOf(LA, 'CL3');
    const d1 = await dfeint(18, 1);
    const fxH10b = fxOf('npc:Lhound', 'CL3'), fxA10b = fxOf(LA, 'CL3');
    ok('a defensive feint read right: the attacker is taken in, their next roll flat, and the feinter pays a flat next roll of their own; a natural 1 fails outright, the price at disadvantage',
      /is taken in — their next roll is a flat d20/.test(saidOf(d10)) && fxH10.fooled === true && fxA10.fooled === true && !fxA10.flatDef && !fxH10.flatAtk
        && /The price: \*\*user\d+\*\*'s next roll is a flat d20\._/.test(saidOf(d10))
        && /the read fails outright/.test(saidOf(d1)) && !fxH10b.fooled && fxA10b.fooled === true && fxA10b.fooledDis === true,
      `${flat1(saidOf(d10)).slice(0, 260)} · ${JSON.stringify(fxH10)} ${JSON.stringify(fxA10)} · ${flat1(saidOf(d1)).slice(0, 200)} · ${JSON.stringify(fxH10b)} ${JSON.stringify(fxA10b)}`);

    // 10b · a defensive feint of 1 is a total failure: the blow lands though
    // the totals say it misses — an attack of 1 still fumbles
    const crowSwing = (nat) => { setL({ ...FRESH, turn_order: ['npc:Lcrow', LA, 'npc:Lhound'], turn_index: 0 }, 'CL3'); return withDice([nat], () => f3({ commandName: 'fight', options: { _sub: 'atk', npc: 'Lcrow', stat: 'str', target: LA, flavour: 'pecks' }, userId: 'U1' })); };
    const dfeintC = async (aNat, dNat) => {
      dbHandle.prepare("UPDATE characters SET deception_spent=0 WHERE guild_id='G1' AND user_id=?").run(LA);
      await crowSwing(aNat);
      await withDice([dNat], () => f3({ commandName: 'fight', options: { _sub: 'act', action: 'feint', feint: 'a stumble' }, userId: LA, ...asL(LA) }));
      return f3({ commandName: 'fight', options: { _sub: 'resolve' }, userId: 'U1' });
    };
    const hpA10 = hpOf(LA, 'CL3');
    const dB = await dfeintC(3, 1);   // 4 against 6: the totals say it misses
    const hpA10b = hpOf(LA, 'CL3'), fxA10c = fxOf(LA, 'CL3');
    const dF = await dfeintC(1, 1);
    const hpA10c = hpOf(LA, 'CL3');
    ok('a defensive feint of 1 is a total failure: the blow lands whatever the totals, the defending 1 adding its own; an attack of 1 still fumbles',
      /the read fails outright and the blow lands, whatever the totals/.test(saidOf(dB)) && /hits \*\*user\d+\*\* for \*\*2\*\* damage/.test(saidOf(dB))
        && hpA10b === hpA10 - 2 && fxA10c.fooled === true && fxA10c.fooledDis === true
        && /fumbles the attack/.test(saidOf(dF)) && /the read fails outright;/.test(saidOf(dF)) && !/the blow lands/.test(saidOf(dF)) && hpA10c === hpA10b,
      `${flat1(saidOf(dB)).slice(0, 320)} · ${hpA10b}/${hpA10} ${JSON.stringify(fxA10c)} · ${flat1(saidOf(dF)).slice(0, 240)} · ${hpA10c}`);

    // 11 · deflect and disarm: their naturals
    const deflectWith = async (aNat, dNat) => { await npcSwing(aNat); return withDice([dNat], () => f3({ commandName: 'fight', options: { _sub: 'act', action: 'deflect', redirect_npc: 'Lcrow' }, userId: LA, ...asL(LA) })); };
    const hpC0 = hpOf('npc:Lcrow', 'CL3');
    const dfl20 = await deflectWith(15, 20);
    const hpC1 = hpOf('npc:Lcrow', 'CL3');
    const fxH11a = fxOf('npc:Lhound', 'CL3'), fxA11a = fxOf(LA, 'CL3');
    const hpA0 = hpOf(LA, 'CL3');
    const dfl1 = await deflectWith(3, 1);
    const hpA1 = hpOf(LA, 'CL3'), fxA11 = fxOf(LA, 'CL3');
    const disarmWith = async (aNat, dNat) => { await npcSwing(aNat); return withDice([dNat], () => f3({ commandName: 'fight', options: { _sub: 'act', action: 'disarm' }, userId: LA, ...asL(LA) })); };
    const hpH0 = hpOf('npc:Lhound', 'CL3');
    const dis20 = await disarmWith(15, 20);
    const hpH1 = hpOf('npc:Lhound', 'CL3'), fxH11 = fxOf('npc:Lhound', 'CL3'), fxA11b = fxOf(LA, 'CL3');
    setL({ phase: 'attack', current_target: null, atk_kind: null, turn_index: 0 }, 'CL3');
    const swingR = await withDice([12], () => f3({ commandName: 'fight', options: { _sub: 'atk', npc: 'Lhound', stat: 'str', target: LA, flavour: 'snaps' }, userId: 'U1' }));
    const f11 = fightL('CL3'), fxH11r = fxOf('npc:Lhound', 'CL3');
    const hpA2 = hpOf(LA, 'CL3');
    const dis1 = await disarmWith(2, 1);
    const hpA3 = hpOf(LA, 'CL3'), fxA11c = fxOf(LA, 'CL3');
    ok('deflect: a 20 turns the blow whatever the totals, the named enemy takes 2, the attacker loses its next turn to the weapon and the deflector’s flat next attack carries +2; a 1 fails for 2, the next defence flat as well as the next attack. Disarm against a strike: a 20 disarms, wounds 1 and banks +2 for even a flat attack; a disarmed NPC’s swing is refused, nothing spent; a 1 fails for 2 and disarms the disarmer; every disarm leaves the very next roll flat',
      /the shield turns it whatever the totals/.test(saidOf(dfl20)) && /into \*\*Lcrow 🎭\*\* for \*\*2\*\* damage/.test(saidOf(dfl20)) && hpC1 === hpC0 - 2
        && fxH11a.disarmed === true && fxA11a.rollBonus === 2 && fxA11a.rbFlat === true && fxA11a.flatAtk === true
        && /their next turn goes to retrieving the weapon/.test(saidOf(dfl20)) && /with \*\*\+2\*\* from the natural 20/.test(saidOf(dfl20))
        && /the deflection fails outright/.test(saidOf(dfl1)) && /takes \*\*2\*\* damage/.test(saidOf(dfl1)) && hpA1 === hpA0 - 2 && fxA11.flatDef === true && fxA11.flatAtk === true
        && /next attack and next defence are flat d20s/.test(saidOf(dfl1))
        && /blade is torn from \*\*Lhound 🎭\*\*'s grip and turned on them/.test(saidOf(dis20)) && hpH1 === hpH0 - 1 && fxH11.disarmed === true && !fxH11.flatAtk
        && fxA11b.rollBonus === 2 && fxA11b.rbFlat === true && fxA11b.fooled === true && !fxA11b.flatDef
        && /Lhound\*\* is disarmed — its turn goes to retrieving the weapon/.test(saidOf(swingR)) && f11.phase === 'attack' && f11.atk_roll === null && fxH11r.disarmed === true
        && /the disarm fails outright/.test(saidOf(dis1)) && /loses their own weapon/.test(saidOf(dis1)) && hpA3 === hpA2 - 2
        && fxA11c.disarmed === true && fxA11c.fooled === true && !fxA11c.flatAtk && !fxA11c.flatDef,
      `${flat1(saidOf(dfl20)).slice(0, 300)} ${hpC1}/${hpC0} ${JSON.stringify(fxH11a)} ${JSON.stringify(fxA11a)} · ${flat1(saidOf(dfl1)).slice(0, 200)} ${hpA1}/${hpA0} ${JSON.stringify(fxA11)} · ${flat1(saidOf(dis20)).slice(0, 200)} ${hpH1}/${hpH0} ${JSON.stringify(fxH11)} ${JSON.stringify(fxA11b)} · ${flat1(saidOf(swingR)).slice(0, 160)} ${f11.atk_roll} ${JSON.stringify(fxH11r)} · ${flat1(saidOf(dis1)).slice(0, 200)} ${hpA3}/${hpA2} ${JSON.stringify(fxA11c)}`);

    // 12 · /deception: the naturals; the price on the deceiver's sheet; /roll
    // honours a flat mark now, and the rider rolls at disadvantage
    const chL4 = new FakeChannel('CL4', 0, 'l-talk', guild); channelsById.set(chL4.id, chL4);
    const fT = (over) => fire({ channel: chL4, ...over });
    const markOf = (id) => dbHandle.prepare("SELECT next_mark FROM characters WHERE guild_id='G1' AND user_id=?").get(id)?.next_mark ?? null;
    dbHandle.prepare("UPDATE characters SET deception_spent=0, next_mark=NULL WHERE guild_id='G1' AND user_id IN (?, ?)").run(LA, LB);
    const npcMarkOf = (n) => dbHandle.prepare("SELECT next_mark FROM npcs WHERE guild_id='G1' AND name=?").get(n)?.next_mark ?? null;
    // The command checks and opens the form; the form's words and the dice decide.
    const lie = async (uid, opts, dice, fields) => {
      const o = await fT({ commandName: 'deception', options: opts, userId: uid, ...asL(uid) });
      const m = modalOf(o);
      if (!m) return { open: o, done: null };
      const done = await withDice(dice, () => fT({ isModal: true, customId: m, fields, userId: uid, ...asL(uid) }));
      return { open: o, done };
    };
    const F12 = { claim: 'the bridge is safe', plan: 'cut the ropes behind them', speech: 'After you, friend.' };
    const l1 = await lie(LA, { target: LB }, [15, 11], F12);            // 15+5 against 11+8: fooled
    const mA = markOf(LA), mB = markOf(LB);
    const said1 = saidOf(l1.done);
    const rB = await withDice([7], () => fT({ commandName: 'roll', options: { stat: 'str' }, userId: LB, ...asL(LB) }));
    const mB2 = markOf(LB);
    const l2 = await lie(LA, { target: LB }, [20, 13], { claim: 'and the ford is shallow', plan: 'drown them' });   // flat 20 against 21: a 20 fools whatever the insight
    const mA2 = markOf(LA);
    const lT = await lie(LA, { target: LB }, [10, 10], { claim: 'trust me', plan: 'nothing' });   // flat 10 against a fooled mark's flat 10
    const l20d = await lie(LA, { target: LB }, [15, 20], { claim: 'the well is sweet', plan: 'poison' });   // the mark's 20 sees through
    const l1d = await lie(LA, { target: LB }, [5, 1], { claim: 'I am unarmed', plan: 'the knife' });   // the mark's 1 is taken in
    const l1x = await lie(LA, { target: LB }, [1, 1], { claim: 'I am the king', plan: 'take the crown' });   // a 1 fails; their 1 then fools no one
    const mA3 = markOf(LA), mB3 = markOf(LB);
    const rA = await withDice([15, 4], () => fT({ commandName: 'roll', options: { stat: 'str' }, userId: LA, ...asL(LA) }));
    const mA4 = markOf(LA);
    ok('/deception opens a form, then the dice decide: the pretence and the words shown, the plan only after the dice; fooled, the mark’s next roll is flat and /roll strips the stat; no cooldown — a second lie at once is rolled; the naturals speak first (2026-11-15): a 20 fools whatever the insight, the mark’s 20 sees through, their 1 is taken in; ties go to the mark, a 1 falls apart and their 1 then fools no one; the price a flat d20, at disadvantage after a 1',
      !!l1.done && /^decept:/.test(modalOf(l1.open)) && Object.keys(l1.open.replies[0]?.modalFields || {}).join(',') === 'claim,plan,speech'
        && /_the bridge is safe_/.test(said1) && /💬 “After you, friend\.”/.test(said1) && /believes it — their very next roll, anywhere, is a straight d20/.test(said1)
        && said1.indexOf('cut the ropes behind them') > said1.indexOf('believes it') && /was really planning: _cut the ropes behind them_/.test(said1)
        && mB === 'flat' && mA === 'flat' && /The price: \*\*user\d+\*\*'s very next roll is a flat d20\._/.test(said1)
        && /flat d20/.test(allOf(rB)) && /\[7\]/.test(allOf(rB)) && mB2 === null
        && !!l2.done && /\*\*A natural 20\*\* — the lie lands whatever they read/.test(saidOf(l2.done)) && /believes it/.test(saidOf(l2.done)) && /flat d20/.test(saidOf(l2.done)) && mA2 === 'flat'
        && /sees straight through it — ties go to the mark/.test(saidOf(lT.done))
        && /sees straight through it — a natural 20/.test(saidOf(l20d.done)) && !/believes it/.test(saidOf(l20d.done))
        && /\*\*A natural 1\*\* on the insight — taken in completely/.test(saidOf(l1d.done)) && /believes it/.test(saidOf(l1d.done))
        && /the lie falls apart, a total failure/.test(saidOf(l1x.done)) && !/believes it/.test(saidOf(l1x.done)) && mA3 === 'flatdis' && mB3 === null && /flat d20, at disadvantage\._/.test(saidOf(l1x.done))
        && /flat d20/.test(allOf(rA)) && /\[4, ~~15~~\]|\[15, 4\]|~~15~~/.test(allOf(rA)) && mA4 === null,
      `${JSON.stringify(l1.open.replies[0] || {}).slice(0, 160)} · ${flat1(said1).slice(0, 420)} · ${mA}/${mB} · ${allOf(rB).slice(0, 160)} · ${mB2} · ${flat1(saidOf(l2.done)).slice(0, 200)} ${mA2} · ${flat1(saidOf(lT.done)).slice(0, 200)} · ${flat1(saidOf(l1x.done)).slice(0, 240)} · ${mA3}/${mB3} · ${allOf(rA).slice(0, 200)} · ${mA4}`);

    // 12b · an NPC either side: fooled, its mark waits on its sheet for its
    // next roll anywhere; a GM lies as one, the price on the NPC's sheet;
    // the checks before the form
    putNpc('Lfox', 2, 3, 6);
    dbHandle.prepare("UPDATE characters SET next_mark=NULL WHERE guild_id='G1' AND user_id IN (?, ?)").run(LA, LB);
    const ln = await lie(LA, { target_npc: 'Lcrow' }, [12, 3], { claim: 'the gate is open', plan: 'slip past' });   // 12+5 against 3+1
    const mCrow = npcMarkOf('Lcrow');
    let n12 = sent.length;
    const nr = await withDice([9], () => fT({ commandName: 'npc', options: { _sub: 'roll', name: 'Lcrow', stat: 'str' }, userId: 'U1' }));
    const nrText = `${allOf(nr)} ${textOf(newIn('CL4', n12))}`;
    const mCrow2 = npcMarkOf('Lcrow');
    n12 = sent.length;
    const lg = await lie('U1', { npc: 'Lfox', target: LB }, [14, 2], { claim: 'I serve the duke', plan: 'rob the duke', speech: '' });   // 14+6 against 2+8
    const gmText = textOf(newIn('CL4', n12));
    const mFox = npcMarkOf('Lfox'), mB12 = markOf(LB);
    const noMark = await fT({ commandName: 'deception', options: {}, userId: LA, ...asL(LA) });
    const both = await fT({ commandName: 'deception', options: { target: LB, target_npc: 'Lcrow' }, userId: LA, ...asL(LA) });
    const asNpc = await fT({ commandName: 'deception', options: { npc: 'Lfox', target: LB }, userId: LA, ...asL(LA) });
    const npcNpc = await fT({ commandName: 'deception', options: { npc: 'Lfox', target_npc: 'Lcrow' }, userId: 'U1' });
    const dull = await fT({ commandName: 'deception', options: { npc: 'Lhound', target: LB }, userId: 'U1' });
    ok('/deception with an NPC: fooled, its flat roll waits on its sheet and /npc roll spends it; a GM lies as an NPC — the card to the table, the price on the NPC; the checks come before the form',
      /believes it/.test(saidOf(ln.done)) && mCrow === 'flat' && /flat d20/.test(nrText) && mCrow2 === null
        && /✅ Deceived as \*\*Lfox\*\*/.test(saidOf(lg.done)) && /Deception\*\* — \*\*Lfox 🎭\*\* vs \*\*user\d+\*\*/.test(gmText) && /believes it/.test(gmText)
        && /was really planning: _rob the duke_/.test(gmText) && mFox === 'flat' && mB12 === 'flat'
        && /Name your mark/.test(saidOf(noMark)) && /One mark at a time/.test(saidOf(both)) && /Only GMs can deceive as an NPC/.test(saidOf(asNpc))
        && /As an NPC, deceive a player/.test(saidOf(npcNpc)) && /Deception takes \*\*WIS 4\+\*\*/.test(saidOf(dull))
        && [noMark, both, asNpc, npcNpc, dull].every(r => !modalOf(r)),
      `${flat1(saidOf(ln.done)).slice(0, 160)} · ${mCrow} → ${mCrow2} · ${flat1(nrText).slice(0, 200)} · ${flat1(saidOf(lg.done)).slice(0, 80)} · ${flat1(gmText).slice(0, 300)} · ${mFox}/${mB12} · ${[noMark, both, asNpc, npcNpc, dull].map(r => flat1(saidOf(r)).slice(0, 50)).join(' | ')}`);
    dbHandle.prepare("UPDATE characters SET next_mark=NULL WHERE guild_id='G1' AND user_id IN (?, ?)").run(LA, LB);
    dbHandle.prepare("UPDATE npcs SET next_mark=NULL WHERE guild_id='G1'").run();

    // 13 · an NPC's feint writes no sheet; a stray written before goes, page
    // and all, when the server is mended
    dbHandle.prepare("UPDATE npcs SET wis=5 WHERE guild_id='G1' AND name='Lhound'").run();
    setL({ ...FRESH, turn_order: ['npc:Lhound', LA, 'npc:Lcrow'], turn_index: 0 }, 'CL3');
    const nf = await withDice([10], () => f3({ commandName: 'fight', options: { _sub: 'act', action: 'feint', npc: 'Lhound', target: LA, feint: 'a feigned retreat' }, userId: 'U1' }));
    const strayNow = dbHandle.prepare("SELECT COUNT(*) n FROM characters WHERE guild_id='G1' AND user_id LIKE 'npc:%'").get().n;
    const npcFeinted = fightL('CL3').atk_kind === 'feint';
    dbHandle.prepare("INSERT OR REPLACE INTO characters (guild_id, user_id, str, con, dex, wis, lck, hp_current) VALUES ('G1', 'npc:Ghost', 1, 1, 1, 1, 1, 3)").run();
    dbHandle.prepare("INSERT OR REPLACE INTO char_pages (guild_id, user_id, thread_id, url, title, at) VALUES ('G1', 'npc:Ghost', '999000111', NULL, 'Unknown', ?)").run(Date.now());
    await fire({ commandName: 'gm', options: { _group: 'check', _sub: 'run' }, userId: 'U1' }).catch(() => ({ replies: [] }));
    await settle();
    const strayAfter = dbHandle.prepare("SELECT COUNT(*) n FROM characters WHERE guild_id='G1' AND user_id LIKE 'npc:%'").get().n;
    const pageAfter = dbHandle.prepare("SELECT COUNT(*) n FROM char_pages WHERE guild_id='G1' AND user_id LIKE 'npc:%'").get().n;
    ok('an NPC’s feint writes no player sheet (the trick’s spend read npc_ for npc:); a stray from before is cleared with its page when the server is mended',
      npcFeinted && strayNow === 0 && strayAfter === 0 && pageAfter === 0,
      `${flat1(saidOf(nf)).slice(0, 100)} · feint ${npcFeinted} · strays ${strayNow} → ${strayAfter} · pages ${pageAfter}`);

    // 14 · a turn the clock skips still ends: the held fighter's wound lands
    setL({ ...FRESH, turn_order: [LA, LB], turn_index: 1, grapples: { [LB]: LA } });
    const hp14 = hpOf(LB);
    quietL(16); n0 = sent.length; await tickAll();
    const skip14 = textOf(newIn('CL1', n0));
    ok('a held fighter’s turn the clock skips still ends with its wound',
      /turn is skipped/.test(skip14) && /still held by \*\*user\d+\*\* — \*\*1\*\* wound/.test(skip14) && hpOf(LB) === hp14 - 1 && fightL().turn_index === 0,
      `${flat1(skip14).slice(0, 260)} · ${hpOf(LB)}/${hp14} @${fightL().turn_index}`);

    // 15 · a kept hold of 1 slips as it is rolled: free, no wound, nothing
    // to answer, the holder flat at disadvantage, the turn gone on
    setL({ ...FRESH, turn_order: [LA, LB], turn_index: 0, grapples: { [LB]: LA } });
    const hp15 = hpOf(LB);
    const m15P = await press('fact:maintain', LA);
    const m15S = await withDice([1], () => submit(modalOf(m15P), LA));
    const f15 = fightL(), fxA15 = fxOf(LA);
    const card15 = (m15S.replies || []).find(x => /grip slips/.test(x.content || ''));
    ok('a kept hold of 1 slips at once: the captive is free with no wound and nothing to answer; the holder’s next roll is flat at disadvantage; the turn moves on',
      /the grip slips: \*\*user\d+\*\* is free at once, no wound, and \*\*user\d+\*\*'s next roll is a flat d20 at disadvantage/.test(saidOf(m15S))
        && !heldBy(LB) && hpOf(LB) === hp15 && fxA15.fooled === true && fxA15.fooledDis === true
        && f15.phase === 'attack' && f15.turn_index === 1 && !f15.atk_kind && !idsOf(card15).includes('fbreak'),
      `${flat1(saidOf(m15S)).slice(0, 300)} · ${heldBy(LB)} ${hpOf(LB)}/${hp15} ${JSON.stringify(fxA15)} · ${f15.phase}/${f15.turn_index}/${f15.atk_kind} · ${idsOf(card15).join(',')}`);

    // 16 · a reroll names its roll: a hold rerolled into a 1 slips at once;
    // a grab waits on the save; an attack waits on the defence
    dbHandle.prepare("UPDATE characters SET rerolls_current=5 WHERE guild_id='G1' AND user_id=?").run(LA);
    setL({ ...FRESH, turn_order: [LA, LB], turn_index: 0, grapples: { [LB]: LA } });
    const m16P = await press('fact:maintain', LA);
    await withDice([10], () => submit(modalOf(m16P), LA));
    const rrH = await withDice([1], () => fL1({ commandName: 'fight', options: { _sub: 'rr' }, userId: LA, ...asL(LA) }));
    const f16 = fightL(), fxA16 = fxOf(LA);
    setL({ ...FRESH, turn_order: [LA, LB], turn_index: 0 });
    await withDice([8], () => act(LA, { action: 'grapple', target: LB, flavour: 'grab' }));
    const rrG = await withDice([9], () => fL1({ commandName: 'fight', options: { _sub: 'rr' }, userId: LA, ...asL(LA) }));
    const f16g = fightL();
    setL({ ...FRESH, turn_order: [LA, LB], turn_index: 0 });
    await withDice([8], () => fL1({ commandName: 'fight', options: { _sub: 'atk', stat: 'str', target: LB, flavour: 'swing' }, userId: LA, ...asL(LA) }));
    const rrA = await withDice([9], () => fL1({ commandName: 'fight', options: { _sub: 'rr' }, userId: LA, ...asL(LA) }));
    ok('a reroll names its roll: a hold rerolled into a 1 slips at once; a grab waits on the STR save and an attack on the defence — neither on /fight resolve',
      /rerolls \*\(reroll\)\* — the hold with STR!/.test(saidOf(rrH)) && /the grip slips/.test(saidOf(rrH)) && !heldBy(LB)
        && fxA16.fooled === true && fxA16.fooledDis === true && f16.turn_index === 1 && f16.phase === 'attack'
        && /rerolls \*\(reroll\)\* — the grapple with STR!/.test(saidOf(rrG)) && /answers with the STR save/.test(saidOf(rrG)) && !/fight resolve/.test(saidOf(rrG))
        && f16g.atk_kind === 'grapple' && f16g.atk_nat === 9
        && /rerolls \*\(reroll\)\* — attack with STR!/.test(saidOf(rrA)) && /Waiting on \*\*user\d+\*\*'s defence/.test(saidOf(rrA)) && !/fight resolve/.test(saidOf(rrA)),
      `${flat1(saidOf(rrH)).slice(0, 300)} · ${heldBy(LB)} ${JSON.stringify(fxA16)} @${f16.turn_index}/${f16.phase} · ${flat1(saidOf(rrG)).slice(0, 200)} · ${f16g.atk_kind}/${f16g.atk_nat} · ${flat1(saidOf(rrA)).slice(0, 200)}`);
    // The tokens are spent here on purpose: from this point on a roll with a
    // token in hand waits on its Reroll or Keep (build P), and the walks
    // below are the at-once ones.
    dbHandle.prepare("UPDATE characters SET rerolls_current=0 WHERE guild_id='G1' AND user_id=?").run(LA);

    // 17 · in a fight the trick is a feint: /deception is refused to anyone
    // fighting in the channel, before anything is spent; a feint pressed
    // against a kept hold is refused before the trick is spent
    dbHandle.prepare("UPDATE characters SET deception_spent=0, next_mark=NULL WHERE guild_id='G1' AND user_id IN (?, ?)").run(LA, LB);
    setL({ ...FRESH, turn_order: [LA, LB], turn_index: 0 });
    const dIn = await fL1({ commandName: 'deception', options: { target: LB, claim: 'look behind you' }, userId: LA, ...asL(LA) });
    const dInT = await fL1({ commandName: 'deception', options: { target: LA, claim: 'he started it' }, userId: LW, ...asL(LW) });
    const spentAfter = dbHandle.prepare("SELECT deception_spent d, next_mark m FROM characters WHERE guild_id='G1' AND user_id=?").get(LA);
    setL({ ...FRESH, turn_order: [LA, LB], turn_index: 0, grapples: { [LB]: LA } });
    const m17P = await press('fact:maintain', LA);
    await withDice([10], () => submit(modalOf(m17P), LA));
    const fv = await act(LB, { action: 'feint', feint: 'a sly look' });
    const lbAfter = dbHandle.prepare("SELECT deception_spent d FROM characters WHERE guild_id='G1' AND user_id=?").get(LB);
    const fxB17 = fxOf(LB), f17 = fightL();
    ok('/deception is refused to anyone fighting in the channel, pointing to Feint, before its form, with nothing spent; a feint against a kept hold is refused before it is spent',
      /In a fight, a deception is a feint/.test(saidOf(dIn)) && /In a fight, a deception is a feint/.test(saidOf(dInT)) && !modalOf(dIn) && !modalOf(dInT) && !spentAfter.d && !spentAfter.m
        && /That is a kept hold/.test(saidOf(fv)) && !lbAfter.d && !fxB17.feintDef && !fxB17.feintUsed && f17.atk_kind === 'hold' && f17.phase === 'defend',
      `${flat1(saidOf(dIn)).slice(0, 120)} · ${flat1(saidOf(dInT)).slice(0, 80)} · ${JSON.stringify(spentAfter)} · ${flat1(saidOf(fv)).slice(0, 120)} · ${JSON.stringify(lbAfter)} ${JSON.stringify(fxB17)} · ${f17.atk_kind}/${f17.phase}`);

    // 18 · no pending grapple, feint or hold outlives its exchange: a kick, a
    // fight's end
    setL({ ...FRESH, turn_order: [LA, LB, LW], turn_index: 0, phase: 'defend', current_target: LW, atk_kind: 'feint', atk_roll: 9, atk_nat: 9, atk_stat: 'wis', atk_rerolled: 1 });
    await fL1({ commandName: 'fight', options: { _sub: 'kick', target: LW }, userId: 'U1' });
    const f18 = fightL();
    setL({ phase: 'defend', current_target: LA, atk_kind: 'grapple', atk_roll: 12, atk_nat: 12, def_rerolled: 1 }, 'CL2');
    const end18 = await fire({ channel: chL2, commandName: 'fight', options: { _sub: 'end' }, userId: 'U1' });
    const end18Btn = idsOf(end18.replies[0]).find(id => /^confirm:/.test(id));
    if (end18Btn) await fire({ channel: chL2, isButton: true, customId: end18Btn, message: { id: nextId(), content: '', components: [] }, userId: 'U1' });
    const f18e = fightL('CL2');
    ok('a kick and a fight’s end clear the pending exchange: no grapple, feint or hold, no reroll spent, left for the next',
      f18.atk_kind === null && f18.phase === 'attack' && !f18.atk_rerolled && f18.current_target === null
        && f18e.state === 'idle' && f18e.atk_kind === null && f18e.phase === 'attack' && !f18e.def_rerolled && f18e.atk_roll === null,
      `${f18.atk_kind}/${f18.phase}/${f18.atk_rerolled}/${f18.current_target} · ${f18e.state}/${f18e.atk_kind}/${f18e.phase}/${f18e.def_rerolled}/${f18e.atk_roll}`);

    // 19 · an attacking 20 lands whatever the totals, for its crit; Disarm and
    // a defensive feint are refused against it before anything is spent
    {
      const hs = JSON.parse(fightL('CL3').hp_state || '{}'); hs[LA] = 10; setL({ hp_state: hs }, 'CL3');
      dbHandle.prepare("UPDATE characters SET next_mark=NULL, deception_spent=0 WHERE guild_id='G1' AND user_id=?").run(LA);
    }
    const hp19 = hpOf(LA, 'CL3');
    await crowSwing(20);   // 21
    const d19 = await withDice([19], () => f3({ commandName: 'fight', options: { _sub: 'def', stat: 'str', flavour: 'a wall of steel' }, userId: LA, ...asL(LA) }));   // 24
    const r19 = await f3({ commandName: 'fight', options: { _sub: 'resolve' }, userId: 'U1' });
    const said19 = `${saidOf(d19)}\n${saidOf(r19)}`, hp19b = hpOf(LA, 'CL3');
    await crowSwing(20);
    const dz = await f3({ commandName: 'fight', options: { _sub: 'act', action: 'disarm' }, userId: LA, ...asL(LA) });
    const fz = await f3({ commandName: 'fight', options: { _sub: 'act', action: 'feint', feint: 'a dodge' }, userId: LA, ...asL(LA) });
    const spent19 = dbHandle.prepare("SELECT deception_spent d FROM characters WHERE guild_id='G1' AND user_id=?").get(LA);
    const fx19 = fxOf(LA, 'CL3'), f19 = fightL('CL3');
    ok('an attacking 20 lands whatever the totals, for 2, and the card says so; Disarm and a defensive feint are refused against it, nothing spent',
      /A natural 20\*\* — the blow lands whatever the totals/.test(said19) && /hits \*\*user\d+\*\* for \*\*2\*\* damage/.test(said19) && hp19b === hp19 - 2
        && /cannot be disarmed/.test(saidOf(dz)) && /cannot be read/.test(saidOf(fz)) && !spent19.d && !fx19.disarmUsed && !fx19.feintDef && !fx19.feintUsed
        && f19.phase === 'defend' && f19.atk_nat === 20 && f19.def_roll === null,
      `${flat1(said19).slice(0, 320)} · ${hp19b}/${hp19} · ${flat1(saidOf(dz)).slice(0, 100)} · ${flat1(saidOf(fz)).slice(0, 100)} · ${JSON.stringify(spent19)} ${JSON.stringify(fx19)} · ${f19.phase}/${f19.atk_nat}/${f19.def_roll}`);

    // ── Build N (2026-11-10) ──
    const healL = (cid) => { const hs = JSON.parse(fightL(cid).hp_state || '{}'); for (const k of Object.keys(hs)) hs[k] = 20; setL({ hp_state: hs }, cid); };
    dbHandle.prepare("UPDATE characters SET next_mark=NULL, deception_spent=0 WHERE guild_id='G1'").run();
    // 20 · the grab's naturals carry over: a grab of 1 flattens the grappler's
    // next defence; a save of 20 that holds flattens their next attack and
    // banks the saver +2; both, when both are rolled
    healL('CL1');
    const g20a = await grabSave(1, 5);
    const fxA20a = fxOf(LA), fxB20a = fxOf(LB);
    const g20b = await grabSave(12, 20);
    const fxA20b = fxOf(LA), fxB20b = fxOf(LB);
    const g20c = await grabSave(1, 20);
    const fxA20c = fxOf(LA), fxB20c = fxOf(LB);
    ok('a grab of 1 leaves the grappler’s next defence flat; a save of 20 leaves their next attack flat and banks the saver +2; both when both are rolled',
      /fails outright, and their next defence is a flat d20/.test(saidOf(g20a)) && fxA20a.flatDef === true && !fxA20a.flatAtk && !fxB20a.rollBonus
        && /twists free: \*\*user\d+\*\*'s next attack is a flat d20, and \*\*user\d+\*\*'s next attack gets \*\*\+2\*\*/.test(saidOf(g20b)) && fxA20b.flatAtk === true && !fxA20b.flatDef && fxB20b.rollBonus === 2 && !fxB20b.rbFlat
        && fxA20c.flatDef === true && fxA20c.flatAtk === true && fxB20c.rollBonus === 2 && !heldBy(LB),
      `${flat1(saidOf(g20a)).slice(0, 200)} ${JSON.stringify(fxA20a)} ${JSON.stringify(fxB20a)} · ${flat1(saidOf(g20b)).slice(0, 240)} ${JSON.stringify(fxA20b)} ${JSON.stringify(fxB20b)} · ${JSON.stringify(fxA20c)} ${JSON.stringify(fxB20c)}`);

    // 21 · a grapple answers a strike: STR against the attack, ties to the
    // attack; seized, the striker's turn ends with no wound and its wounds
    // start once the grappler's turn has come round; a 20 banks +2; short of
    // it the blow lands, a 1 adding its point; refused against a 20 and
    // while holding someone; the defence buttons carry it
    healL('CL3');
    let n21 = sent.length;
    await crowSwing(10);   // 11
    const prompt21 = textOf(newIn('CL3', n21));
    const hpA21 = hpOf(LA, 'CL3'), hpC21 = hpOf('npc:Lcrow', 'CL3');
    const gd1 = await withDice([10], () => f3({ commandName: 'fight', options: { _sub: 'act', action: 'grapple', flavour: 'catches the beak' }, userId: LA, ...asL(LA) }));   // 15
    const f21 = fightL('CL3'), held21 = heldBy('npc:Lcrow', 'CL3'), hpC21b = hpOf('npc:Lcrow', 'CL3'), hpA21b = hpOf(LA, 'CL3');
    const skip = () => f3({ commandName: 'gm', options: { _group: 'override', _sub: 'skip' }, userId: 'U1' });
    await skip(); await skip();   // LA's turn, Lhound's
    const hpC21c = hpOf('npc:Lcrow', 'CL3');
    const sk21 = await skip();     // the captive's own turn ends: now the wound
    const hpC21d = hpOf('npc:Lcrow', 'CL3');
    setL({ grapples: {}, effect_state: {} }, 'CL3');
    await crowSwing(10);
    n21 = sent.length;
    const gP = await press('fact:grapple', LA, chL3);
    const gSb = await withDice([20], () => submit(modalOf(gP), LA, chL3, { action: 'wrestles it down', speech: '' }));
    const fxA21 = fxOf(LA, 'CL3'), held21b = heldBy('npc:Lcrow', 'CL3');
    setL({ grapples: {}, effect_state: {} }, 'CL3');
    const hpA21c = hpOf(LA, 'CL3');
    await crowSwing(15);   // 16
    const gMiss = await withDice([5], () => f3({ commandName: 'fight', options: { _sub: 'act', action: 'grapple', flavour: 'grabs' }, userId: LA, ...asL(LA) }));   // 10
    const hpA21d = hpOf(LA, 'CL3');
    await crowSwing(3);    // 4
    const gOne = await withDice([1], () => f3({ commandName: 'fight', options: { _sub: 'act', action: 'grapple', flavour: 'grabs' }, userId: LA, ...asL(LA) }));   // 6, but a 1
    const hpA21e = hpOf(LA, 'CL3');
    await crowSwing(20);
    const gTwenty = await f3({ commandName: 'fight', options: { _sub: 'act', action: 'grapple', flavour: 'grabs' }, userId: LA, ...asL(LA) });
    await crowSwing(10);
    setL({ grapples: { 'npc:Lhound': LA } }, 'CL3');
    const gHolding = await f3({ commandName: 'fight', options: { _sub: 'act', action: 'grapple', flavour: 'grabs' }, userId: LA, ...asL(LA) });
    setL({ grapples: {} }, 'CL3');
    ok('a grapple answers a strike: seized for no damage, no wound as the striker’s turn ends, the wounds starting once the grappler’s turn has come round; a 20 banks +2 (by the button and its form); short of it the blow lands, a 1 adding its point; refused against a 20 and while holding someone; the defence prompt carries Grapple',
      /fact:grapple/.test(prompt21)
        && /catches the blow and seizes \*\*Lcrow 🎭\*\* — no damage/.test(saidOf(gd1)) && held21 === LA && hpA21b === hpA21 && hpC21b === hpC21 && f21.turn_index === 1 && f21.phase === 'attack'
        && !/is still held by/.test(saidOf(gd1)) && hpC21c === hpC21 && hpC21d === hpC21 - 1 && /still held by/.test(saidOf(sk21))
        && !!modalOf(gP) && /A natural 20 — the grip takes whatever the totals/.test(saidOf(gSb)) && /wrestles it down/.test(saidOf(gSb)) && fxA21.rollBonus === 2 && held21b === LA
        && /grabs and misses/.test(saidOf(gMiss)) && hpA21d === hpA21c - 1 && !heldBy('npc:Lcrow', 'CL3')
        && /the grab fails outright/.test(saidOf(gOne)) && hpA21e === hpA21d - 2
        && /cannot be grappled/.test(saidOf(gTwenty)) && /already holding someone/.test(saidOf(gHolding)),
      `${/fact:grapple/.test(prompt21)} · ${flat1(saidOf(gd1)).slice(0, 300)} · ${held21} ${hpA21b}/${hpA21} ${hpC21b}/${hpC21} @${f21.turn_index}/${f21.phase} · ${hpC21c} ${hpC21d} · ${flat1(saidOf(sk21)).slice(0, 160)} · ${!!modalOf(gP)} ${flat1(saidOf(gSb)).slice(0, 200)} ${JSON.stringify(fxA21)} ${held21b} · ${flat1(saidOf(gMiss)).slice(0, 200)} ${hpA21d}/${hpA21c} · ${flat1(saidOf(gOne)).slice(0, 200)} ${hpA21e} · ${flat1(saidOf(gTwenty)).slice(0, 80)} · ${flat1(saidOf(gHolding)).slice(0, 80)}`);

    // 22 · one answer per strike: a second defence, a deflect, a disarm, a
    // grapple or a feint after the first is refused, nothing spent
    healL('CL3');
    await crowSwing(10);
    await withDice([5], () => f3({ commandName: 'fight', options: { _sub: 'def', stat: 'str', flavour: 'parries' }, userId: LA, ...asL(LA) }));
    const def22 = fightL('CL3').def_roll;
    const again22 = [];
    for (const o of [{ _sub: 'def', stat: 'dex', flavour: 'again' }, { _sub: 'act', action: 'deflect' }, { _sub: 'act', action: 'disarm' }, { _sub: 'act', action: 'grapple', flavour: 'x' }, { _sub: 'act', action: 'feint', feint: 'a dodge' }])
      again22.push(await withDice([19], () => f3({ commandName: 'fight', options: o, userId: LA, ...asL(LA) })));
    const f22 = fightL('CL3'), fx22 = fxOf(LA, 'CL3');
    const spent22 = dbHandle.prepare("SELECT deception_spent d FROM characters WHERE guild_id='G1' AND user_id=?").get(LA);
    ok('one answer per strike: a second /fight def, a deflect, a disarm, a grapple or a feint after the first is refused, the roll and the deception untouched',
      again22.every(r => /already has its answer/.test(saidOf(r))) && f22.def_roll === def22 && f22.phase === 'defend' && !spent22.d && !fx22.feintDef && !fx22.disarmUsed && !fx22.deflected,
      `${again22.map(r => flat1(saidOf(r)).slice(0, 50)).join(' | ')} · ${f22.def_roll}/${def22} ${f22.phase} · ${JSON.stringify(spent22)} ${JSON.stringify(fx22)}`);

    // 23 · Disarm on your own turn: NPCs only; DEX against the better of
    // STR and DEX, ties to the NPC; a 20 wounds; a 1 costs 2 and disarms you;
    // the very next roll flat whatever came of it; the picker lists the
    // armed NPCs only
    healL('CL3');
    const myTurn = (fx = {}) => setL({ ...FRESH, turn_order: [LA, 'npc:Lhound', 'npc:Lcrow'], turn_index: 0, effect_state: fx }, 'CL3');
    myTurn();
    const xd1 = await withDice([18, 5], () => f3({ commandName: 'fight', options: { _sub: 'act', action: 'disarm', target_npc: 'Lhound', flavour: 'a twist of the wrist' }, userId: LA, ...asL(LA) }));   // 22 against 15
    const fxH23 = fxOf('npc:Lhound', 'CL3'), fxA23 = fxOf(LA, 'CL3'), f23 = fightL('CL3');
    myTurn();
    const xdT = await withDice([11, 5], () => f3({ commandName: 'fight', options: { _sub: 'act', action: 'disarm', target_npc: 'Lhound' }, userId: LA, ...asL(LA) }));   // 15 against 15
    const fxH23b = fxOf('npc:Lhound', 'CL3');
    myTurn();
    const hpH23 = hpOf('npc:Lhound', 'CL3');
    const xd20 = await withDice([20, 19], () => f3({ commandName: 'fight', options: { _sub: 'act', action: 'disarm', target_npc: 'Lhound' }, userId: LA, ...asL(LA) }));   // 24 against 29
    const hpH23b = hpOf('npc:Lhound', 'CL3'), fxH23c = fxOf('npc:Lhound', 'CL3');
    myTurn();
    const hpA23 = hpOf(LA, 'CL3');
    const xd1f = await withDice([1, 2], () => f3({ commandName: 'fight', options: { _sub: 'act', action: 'disarm', target_npc: 'Lcrow' }, userId: LA, ...asL(LA) }));
    const hpA23b = hpOf(LA, 'CL3'), fxA23b = fxOf(LA, 'CL3');
    myTurn({ 'npc:Lcrow': { disarmed: true } });
    const pk = await press('fact:disarm', LA, chL3);
    const pkIds = JSON.stringify(pk.replies[0] || {});
    const pkSel = await fire({ channel: chL3, isSelect: true, customId: `fightact:disarm:${LA}`, values: ['npc:Lhound'], userId: LA, ...asL(LA) });
    const pkDone = await withDice([18, 2], () => f3({ isModal: true, customId: modalOf(pkSel), fields: { action: 'lunges for the hilt', speech: '' }, userId: LA, ...asL(LA) }));
    setL({ ...FRESH, turn_order: [LA, LB], turn_index: 0 });
    const pvp = await act(LA, { action: 'disarm', target: LB });
    ok('Disarm on your own turn: DEX against the NPC’s better of STR and DEX, ties to the NPC; a 20 disarms whatever the totals and wounds 1; a 1 costs 2 and disarms you; the very next roll flat every time; the button’s picker lists the armed NPCs only; a player is refused',
      /goes for Lhound 🎭's weapon/.test(saidOf(xd1)) && /a twist of the wrist/.test(saidOf(xd1)) && /grip\): \*\*15\*\*/.test(saidOf(xd1)) && /spins from \*\*Lhound 🎭\*\*'s grip/.test(saidOf(xd1))
        && fxH23.disarmed === true && fxA23.fooled === true && f23.turn_index === 1
        && /keeps hold of the weapon — ties go to the one holding it/.test(saidOf(xdT)) && !fxH23b.disarmed
        && /A natural 20 — \*\*user\d+\*\* tears the weapon from/.test(saidOf(xd20)) && hpH23b === hpH23 - 1 && fxH23c.disarmed === true
        && /the disarm fails outright: \*\*user\d+\*\* takes \*\*2\*\* damage and loses their own weapon/.test(saidOf(xd1f)) && hpA23b === hpA23 - 2 && fxA23b.disarmed === true && fxA23b.fooled === true
        && /fightact:disarm:/.test(pkIds) && /npc:Lhound/.test(pkIds) && !/npc:Lcrow/.test(pkIds) && !new RegExp(LA).test(pkIds.replace(`fightact:disarm:${LA}`, ''))
        && !!modalOf(pkSel) && /spins from \*\*Lhound 🎭\*\*'s grip/.test(saidOf(pkDone)) && /lunges for the hilt/.test(saidOf(pkDone))
        && /Disarming works on NPCs only/.test(saidOf(pvp)),
      `${flat1(saidOf(xd1)).slice(0, 320)} ${JSON.stringify(fxH23)} ${JSON.stringify(fxA23)} @${f23.turn_index} · ${flat1(saidOf(xdT)).slice(0, 200)} · ${flat1(saidOf(xd20)).slice(0, 200)} ${hpH23b}/${hpH23} · ${flat1(saidOf(xd1f)).slice(0, 200)} ${hpA23b}/${hpA23} ${JSON.stringify(fxA23b)} · ${pkIds.slice(0, 300)} · ${!!modalOf(pkSel)} ${flat1(saidOf(pkDone)).slice(0, 160)} · ${flat1(saidOf(pvp)).slice(0, 80)}`);

    // 24 · disarmed: the turn is the weapon's. An attack, a grab, a feint, a
    // disarm, a custom roll are refused with the flat roll they owe kept; the
    // turn line carries Retrieve alone; its form passes the turn; a GM's 🎭
    // Retrieve for an NPC; a skipped turn counts; the auto-pilot retrieves
    healL('CL3');
    dbHandle.prepare("UPDATE characters SET next_mark='flat' WHERE guild_id='G1' AND user_id=?").run(LA);
    setL({ ...FRESH, turn_order: ['npc:Lhound', LA, 'npc:Lcrow'], turn_index: 0, effect_state: { [LA]: { disarmed: true, fooled: true } } }, 'CL3');
    let n24 = sent.length;
    const sk0 = await skip();   // Lhound's turn passes: LA's comes up disarmed
    const turn24 = `${allOf(sk0)} ${textOf(newIn('CL3', n24))}`;
    const tries24 = [];
    tries24.push(await withDice([15], () => f3({ commandName: 'fight', options: { _sub: 'atk', stat: 'str', target_npc: 'Lcrow', flavour: 'swing' }, userId: LA, ...asL(LA) })));
    tries24.push(await f3({ commandName: 'fight', options: { _sub: 'act', action: 'grapple', target_npc: 'Lcrow', flavour: 'grab' }, userId: LA, ...asL(LA) }));
    tries24.push(await f3({ commandName: 'fight', options: { _sub: 'act', action: 'feint', target_npc: 'Lcrow', feint: 'a dodge' }, userId: LA, ...asL(LA) }));
    tries24.push(await f3({ commandName: 'fight', options: { _sub: 'act', action: 'disarm', target_npc: 'Lcrow' }, userId: LA, ...asL(LA) }));
    tries24.push(await f3({ commandName: 'roll', options: { stat: 'str', fight: true, target_npc: 'Lcrow' }, userId: LA, ...asL(LA) }));
    const fx24 = fxOf(LA, 'CL3'), mk24 = markOf(LA), f24 = fightL('CL3');
    const rP = await press('fact:retrieve', LA, chL3);
    const rS = await submit(modalOf(rP), LA, chL3, { action: 'snatches the sword from the mud', speech: 'Not today.' });
    const fx24b = fxOf(LA, 'CL3'), f24b = fightL('CL3');
    setL({ ...FRESH, turn_order: ['npc:Lhound', LA, 'npc:Lcrow'], turn_index: 0, effect_state: { 'npc:Lhound': { disarmed: true } } }, 'CL3');
    const gmSwing = await withDice([12], () => f3({ commandName: 'fight', options: { _sub: 'atk', npc: 'Lhound', stat: 'str', target: LA, flavour: 'claws' }, userId: 'U1' }));
    const gmP = await press('fnretrieve', 'U1', chL3);
    const plP = await press('fnretrieve', LA, chL3);
    n24 = sent.length;
    const gmS = await submit(modalOf(gmP), 'U1', chL3, { action: 'paws for the blade', speech: '' });
    const gmText24 = textOf(newIn('CL3', n24)), f24c = fightL('CL3');
    setL({ ...FRESH, turn_order: ['npc:Lhound', LA, 'npc:Lcrow'], turn_index: 1, effect_state: { [LA]: { disarmed: true } } }, 'CL3');
    const sk24 = await skip();
    const fx24c = fxOf(LA, 'CL3');
    // the auto-pilot: a disarmed NPC's turn goes to the weapon by itself
    setL({ ...FRESH, turn_order: [LA, 'npc:Lhound', 'npc:Lcrow'], turn_index: 0, auto_npc: 1, effect_state: { 'npc:Lhound': { disarmed: true } } }, 'CL3');
    const realTON = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...a) => setImmediate(() => fn(...a));
    n24 = sent.length;
    await withDice([2, 15, 10, 10, 10, 10], async () => { const r = await f3({ commandName: 'fight', options: { _sub: 'atk', stat: 'str', target_npc: 'Lcrow', flavour: 'swing' }, userId: LA, ...asL(LA) }); for (let i = 0; i < 8; i++) await settle(); return r; });
    globalThis.setTimeout = realTON;
    const auto24 = textOf(newIn('CL3', n24)), fxH24 = fxOf('npc:Lhound', 'CL3');
    setL({ auto_npc: 0 }, 'CL3');
    ok('disarmed, the turn is the weapon’s: the turn line carries Retrieve alone; an attack, a grab, a feint, a disarm and a custom roll are refused with the flat roll owed kept; the form passes the turn; a GM’s 🎭 Retrieve for an NPC (a player cannot press it); a skipped turn counts; the auto-pilot retrieves on its own',
      /fact:retrieve/.test(turn24) && !/fatk:str/.test(turn24) && /Disarmed — this turn goes to retrieving your weapon/.test(turn24)
        && tries24.every(r => /You are disarmed — this turn goes to retrieving your weapon/.test(saidOf(r))) && /fact:retrieve/.test(allOf(tries24[0]))
        && fx24.fooled === true && fx24.disarmed === true && mk24 === 'flat' && f24.phase === 'attack' && f24.turn_index === 1
        && !!modalOf(rP) && /spends the turn retrieving their weapon/.test(saidOf(rS)) && /snatches the sword from the mud/.test(saidOf(rS))
        && !fx24b.disarmed && fx24b.fooled === true && f24b.turn_index === 2
        && /Lhound\*\* is disarmed — its turn goes to retrieving the weapon/.test(saidOf(gmSwing)) && !!modalOf(gmP) && /Only GMs act for an NPC/.test(saidOf(plP))
        && /Lhound 🎭\*\* spends the turn retrieving their weapon/.test(gmText24) && /paws for the blade/.test(gmText24) && /Retrieved as \*\*Lhound\*\*/.test(saidOf(gmS)) && f24c.turn_index === 1
        && /The skipped turn goes to retrieving their weapon/.test(saidOf(sk24)) && !fx24c.disarmed
        && /Lhound 🎭\*\* spends the turn retrieving their weapon/.test(auto24) && !fxH24.disarmed,
      `${flat1(turn24).slice(0, 300)} · ${tries24.map(r => flat1(saidOf(r)).slice(0, 40)).join(' | ')} · ${JSON.stringify(fx24)} ${mk24} @${f24.turn_index} · ${!!modalOf(rP)} ${flat1(saidOf(rS)).slice(0, 200)} ${JSON.stringify(fx24b)} @${f24b.turn_index} · ${flat1(saidOf(gmSwing)).slice(0, 100)} · ${!!modalOf(gmP)} ${flat1(saidOf(plP)).slice(0, 60)} · ${flat1(gmText24).slice(0, 200)} ${flat1(saidOf(gmS)).slice(0, 60)} @${f24c.turn_index} · ${flat1(saidOf(sk24)).slice(0, 160)} ${JSON.stringify(fx24c)} · ${flat1(auto24).slice(0, 400)} ${JSON.stringify(fxH24)}`);
    dbHandle.prepare("UPDATE characters SET next_mark=NULL WHERE guild_id='G1' AND user_id=?").run(LA);

    // 25 · a riposte banked to ride a flat attack is spent by it, flat d20 +2;
    // any other waits for an honest swing
    healL('CL3');
    setL({ ...FRESH, turn_order: [LA, 'npc:Lhound', 'npc:Lcrow'], turn_index: 0, effect_state: { [LA]: { flatAtk: true, rollBonus: 2, rbFlat: true } } }, 'CL3');
    const rip1 = await withDice([10], () => f3({ commandName: 'fight', options: { _sub: 'atk', stat: 'str', target_npc: 'Lcrow', flavour: 'swing' }, userId: LA, ...asL(LA) }));
    const atk25a = fightL('CL3').atk_roll, fx25a = fxOf(LA, 'CL3');
    setL({ ...FRESH, turn_order: [LA, 'npc:Lhound', 'npc:Lcrow'], turn_index: 0, effect_state: { [LA]: { flatAtk: true, rollBonus: 2 } } }, 'CL3');
    await withDice([10], () => f3({ commandName: 'fight', options: { _sub: 'atk', stat: 'str', target_npc: 'Lcrow', flavour: 'swing' }, userId: LA, ...asL(LA) }));
    const atk25b = fightL('CL3').atk_roll, fx25b = fxOf(LA, 'CL3');
    setL({ ...FRESH, turn_order: [LA, 'npc:Lhound', 'npc:Lcrow'], turn_index: 0, effect_state: { [LA]: { rollBonus: 2 } } }, 'CL3');
    await withDice([10], () => f3({ commandName: 'fight', options: { _sub: 'atk', stat: 'str', target_npc: 'Lcrow', flavour: 'swing' }, userId: LA, ...asL(LA) }));
    const atk25c = fightL('CL3').atk_roll, fx25c = fxOf(LA, 'CL3');
    ok('a riposte banked to ride a flat attack is spent by it — a flat d20 +2; one banked by a parry waits out a flat swing and pays on the honest one',
      atk25a === 12 && !fx25a.rollBonus && !fx25a.rbFlat && /\+2 riposte/.test(saidOf(rip1))
        && atk25b === 10 && fx25b.rollBonus === 2 && atk25c === 17 && !fx25c.rollBonus,
      `${atk25a} ${JSON.stringify(fx25a)} ${flat1(saidOf(rip1)).slice(0, 200)} · ${atk25b} ${JSON.stringify(fx25b)} · ${atk25c} ${JSON.stringify(fx25c)}`);

    for (const c of ['CL1', 'CL2', 'CL3']) await fire({ channel: channelsById.get(c), commandName: 'fight', options: { _sub: 'end' }, userId: 'U1' }).catch(() => {});
    guild.members.fetch = realFetchL;
    const threwL = loggedL.filter(l => /ReferenceError|TypeError|is not a function|Cannot read|is not defined|SqliteError|no such column/.test(l));
    console.error = realErrL;
    ok('nothing in the L walk threw', threwL.length === 0, threwL.slice(0, 3).join('\n        '));
  }

  // ── Build O (2026-11-10): initiative — naturals first and last, a level
  // total to whoever rolled first; a natural 20's two actions, a natural 1's
  // roleplay turn; the players' own rolls and sign-ups, in a fight and out ──
  if (dbHandle) {
    const realErrO = console.error; const loggedO = [];
    console.error = (...a) => { loggedO.push(a.map(x => (x && x.stack) ? x.stack.split('\n').slice(0, 2).join(' | ') : String(x)).join(' ')); };
    const idsOf = (m) => (m?.components || []).flatMap(row => ((row._d || row).components || []).map(b => (b._d || b).customId || ''));
    const saidOf = (r) => (r?.replies || []).map(x => x.content || '').join('\n');
    const allOf = (r) => (r?.replies || []).map(x => JSON.stringify(x)).join(' ');
    const modalOf = (r) => (r?.replies || []).find(x => x.modal)?.modal || null;
    const flat1 = (t) => String(t || '').replace(/\s+/g, ' ');
    const settle = async () => { for (let i = 0; i < 60; i++) await new Promise(r => setImmediate(r)); };
    const tickAll = async () => { for (const t of ticks.filter(t => /turnClockTick/.test(String(t.fn)))) { try { await t.fn(); } catch (e) { loggedO.push(`tick: ${e.message}`); } } };
    const newIn = (cid, n) => sent.slice(n).filter(x => x.channel === cid).map(x => x.msg);
    const textOf = (msgs) => msgs.map(m => `${m.content} ${JSON.stringify(m.components || [])}`).join('\n');
    const realRandO = Math.random;
    const withDice = async (nats, fn) => {
      const q = nats.map(n => (n - 0.5) / 20);
      Math.random = () => (q.length ? q.shift() : 0.525);
      try { const r = await fn(); await settle(); return r; } finally { Math.random = realRandO; }
    };
    const OA = '100000000000000091', OB = '100000000000000092', OC = '100000000000000093', OD = '100000000000000094', ON = '100000000000000095';
    const NA = `user${OA}`, NB = `user${OB}`, NC = `user${OC}`;
    const plainOf = (id) => ({ id, displayName: `user${id}`, roles: { cache: new Map() }, permissions: { has: () => false } });
    const realFetchO = guild.members.fetch;
    guild.members.fetch = async (uid) => { const mb = await realFetchO(uid); if ([OA, OB, OC, OD, ON].includes(uid)) { mb.permissions = { has: () => false }; mb.roles = { cache: new Map() }; } return mb; };
    const asO = (uid) => ([OA, OB, OC, OD, ON].includes(uid) ? { member: plainOf(uid) } : {});
    const putCharO = (id, str, dex) => dbHandle.prepare("INSERT OR REPLACE INTO characters (guild_id, user_id, str, con, dex, wis, lck, hp_current) VALUES ('G1', ?, ?, 5, ?, 3, 1, 30)").run(id, str, dex);
    putCharO(OA, 5, 4); putCharO(OB, 4, 2); putCharO(OC, 3, 2); putCharO(OD, 3, 2);
    const putNpcO = (name, str, dex, hp = 30) => dbHandle.prepare("INSERT OR REPLACE INTO npcs (guild_id, name, str, con, dex, wis, lck, hp_current) VALUES ('G1', ?, ?, 3, ?, 1, 1, ?)").run(name, str, dex, hp);
    putNpcO('Ohound', 10, 1); putNpcO('Ocrow', 1, 1, 2);
    const chO = new FakeChannel('CO1', 0, 'o-walk', guild); channelsById.set(chO.id, chO);
    const fO = (over, ch = chO) => fire({ channel: ch, ...over });
    const fightO = (cid = 'CO1') => dbHandle.prepare("SELECT * FROM fights WHERE guild_id='G1' AND channel_id=?").get(cid);
    const setO = (o, cid = 'CO1') => { const ks = Object.keys(o); dbHandle.prepare(`UPDATE fights SET ${ks.map(k => `${k}=?`).join(', ')} WHERE guild_id='G1' AND channel_id=?`).run(...ks.map(k => (o[k] !== null && typeof o[k] === 'object') ? JSON.stringify(o[k]) : o[k]), cid); };
    const fxO = (id, cid = 'CO1') => JSON.parse(fightO(cid)?.effect_state || '{}')[id] || {};
    const hpO = (id, cid = 'CO1') => JSON.parse(fightO(cid)?.hp_state || '{}')[id];
    const FRESHO = { phase: 'attack', current_target: null, atk_kind: null, atk_roll: null, atk_nat: null, def_roll: null, def_nat: null, grapples: {} };
    const act = (uid, o, ch = chO) => fire({ channel: ch, commandName: 'fight', options: { _sub: 'act', ...o }, userId: uid, ...asO(uid) });
    const press = (id, uid, ch = chO, msg = null) => fire({ channel: ch, isButton: true, customId: id, message: msg || { id: nextId(), content: 'x', components: [] }, userId: uid, ...asO(uid) });
    const submit = (modal, uid, ch = chO, fields = { action: '', speech: '' }, extra = {}) => fire({ channel: ch, isModal: true, customId: modal || 'frp:none', fields, userId: uid, ...asO(uid), ...extra });
    const quietO = (mins, cid = 'CO1') => dbHandle.prepare("UPDATE fights SET last_at=?, nudged=0, clock_idle=0 WHERE guild_id='G1' AND channel_id=?").run(Date.now() - mins * 60000, cid);

    // 1 · the bot rolls: a natural 20 on top, the 1s at the bottom — on one
    // DEX, the first to roll a 1 lowest — and the naturals mark first turns
    const st1 = await withDice([20, 1, 1, 12], () => fO({ commandName: 'fight', options: { _sub: 'start', players: `<@${OA}> <@${OB}> <@${OC}>`, npcs: 'Ohound' }, userId: 'U1' }));
    const f1 = fightO(), ord1 = JSON.parse(f1?.turn_order || '[]');
    ok('/fight start: a natural 20 goes first whatever the totals, the 1s last — on one DEX the first to roll a 1 lowest — each line marked, the close call told; the 20 holds two actions and each 1 a roleplay turn',
      ord1.join(',') === `${OA},npc:Ohound,${OC},${OB}`
        && new RegExp(`1\\. \\*\\*${NA}\\*\\* — 🎲 \\[20\\] \\+ ⚡ 4 DEX = \\*\\*24 initiative\\*\\* · ⚡ natural 20 — two actions on the first turn`).test(saidOf(st1))
        && new RegExp(`4\\. \\*\\*${NB}\\*\\* — 🎲 \\[1\\] \\+ ⚡ 2 DEX = \\*\\*3 initiative\\*\\* · 🎭 natural 1 — the first turn is roleplay only`).test(saidOf(st1))
        && new RegExp(`⏱️ \\*\\*Natural 1s on 2 DEX\\*\\* — the first to roll a 1 goes last: ${NC} → ${NB}`).test(saidOf(st1))
        && /A natural 20 — two actions this turn, any two, then it passes/.test(saidOf(st1))
        && fxO(OA).extraAction === true && fxO(OB).rpTurn === true && fxO(OC).rpTurn === true && !fxO('npc:Ohound').extraAction,
      `${ord1.join(',')} · ${flat1(saidOf(st1)).slice(0, 500)} · ${f1?.effect_state}`);

    // 2 · two actions: a grab whose save passes the turn keeps it; a strike
    // resolved then passes it on — a natural 1's fighter still answers
    const g2 = await withDice([12], () => act(OA, { action: 'grapple', target: OB, flavour: 'a grab' }));
    const s2 = await withDice([3], () => act(OB, { action: 'save' }));
    const f2a = fightO();
    const a2 = await withDice([10], () => fO({ commandName: 'fight', options: { _sub: 'atk', stat: 'str', target: OC, flavour: 'a cut' }, userId: OA, ...asO(OA) }));
    const d2 = await withDice([5], () => fO({ commandName: 'fight', options: { _sub: 'def', stat: 'dex', flavour: 'a parry' }, userId: OC, ...asO(OC) }));
    // In a fight with NPCs the Resolve is the GM's (build P); the player's is refused.
    const r2p = await fO({ commandName: 'fight', options: { _sub: 'resolve' }, userId: OC, ...asO(OC) });
    const r2 = await fO({ commandName: 'fight', options: { _sub: 'resolve' }, userId: 'U1' });
    const f2b = fightO();
    ok('a natural 20’s first turn holds two actions: the grab’s end keeps the turn (“acts again”, the turn line called afresh), the strike’s end passes it; a natural 1 still saves and defends',
      /acts again — the second action of a natural 20 on initiative/.test(saidOf(s2)) && new RegExp(`\\*\\*${NA}\\*\\*'s turn to attack!`).test(saidOf(s2))
        && f2a.turn_index === 0 && f2a.phase === 'attack' && !fxO(OA).extraAction && JSON.parse(f2a.grapples || '{}')[OB] === OA
        && /Resolve\*\* is the GM/.test(saidOf(r2p))
        && f2b.turn_index === 1 && f2b.phase === 'attack' && !/acts again/.test(saidOf(r2)) && /Ohound/.test(saidOf(r2)),
      `${flat1(saidOf(g2)).slice(0, 80)} · ${flat1(saidOf(s2)).slice(0, 300)} · @${f2a.turn_index}/${f2a.phase} ${f2a.grapples} · ${flat1(saidOf(a2)).slice(0, 60)} · ${flat1(saidOf(d2)).slice(0, 60)} · ${flat1(saidOf(r2)).slice(0, 200)} @${f2b.turn_index}`);

    // 3 · a natural 1's first turn: Roleplay alone; anything else refused;
    // the form's words pass the turn; typed, it opens the form; a held
    // fighter's round wound still lands
    const sk3 = await fO({ commandName: 'fight', options: { _sub: 'skip' }, userId: 'U1' });
    const tryA = await fO({ commandName: 'fight', options: { _sub: 'atk', stat: 'str', target_npc: 'Ohound', flavour: 'x' }, userId: OC, ...asO(OC) });
    const tryG = await act(OC, { action: 'grapple', target_npc: 'Ohound', flavour: 'x' });
    const tryP = await press('fatk:str', OC);
    const rpBtnWrong = await press('fact:roleplay', OB);
    const rpP = await press('fact:roleplay', OC);
    const rpS = await submit(modalOf(rpP), OC, chO, { action: 'bows low', speech: 'Well met.' });
    const f3a = fightO(), hpB3 = hpO(OB);
    const rpT = await act(OB, { action: 'roleplay' });
    const rpT2 = await submit(modalOf(rpT), OB);
    const f3b = fightO();
    ok('a natural 1’s first turn: the turn line carries Roleplay alone and says why; an attack, a grab and a stat button are refused with the button; the form’s words pass the turn; typed, it opens the form; a held fighter’s round wound still lands; the turn comes round with no natural left',
      /fact:roleplay/.test(allOf(sk3)) && !/fatk:str/.test(allOf(sk3)) && /A natural 1 on initiative — this first turn is roleplay only: press \*\*Roleplay\*\*/.test(saidOf(sk3))
        && [tryA, tryG, tryP].every(r => /your first turn is roleplay only/.test(saidOf(r))) && /fact:roleplay/.test(allOf(tryA))
        && /It is not your turn/.test(saidOf(rpBtnWrong)) && /^frp:/.test(modalOf(rpP) || '')
        && new RegExp(`🎭 \\*\\*${NC}\\*\\* spends the first turn in roleplay — a natural 1 on initiative`).test(saidOf(rpS)) && /\*bows low\*/.test(saidOf(rpS)) && /Well met\./.test(saidOf(rpS))
        && f3a.turn_index === 3 && !fxO(OC).rpTurn && /fact:roleplay/.test(allOf(rpS))
        && /^frp:/.test(modalOf(rpT) || '') && /is still held by/.test(saidOf(rpT2)) && hpO(OB) === hpB3 - 1 && !fxO(OB).rpTurn
        && f3b.turn_index === 0 && !/two actions/.test(saidOf(rpT2)),
      `${flat1(allOf(sk3)).slice(0, 300)} · ${[tryA, tryG, tryP].map(r => flat1(saidOf(r)).slice(0, 60)).join(' | ')} · ${saidOf(rpBtnWrong).slice(0, 40)} · ${flat1(saidOf(rpS)).slice(0, 240)} @${f3a.turn_index} · ${flat1(saidOf(rpT2)).slice(0, 240)} ${hpO(OB)}/${hpB3} @${f3b.turn_index}`);

    // 4 · a skip is the whole turn: a 20's second action goes with it, a
    // 1's roleplay turn is spent, a disarmed fighter's weapon is fetched
    setO({ ...FRESHO, turn_index: 0, effect_state: { [OA]: { extraAction: true }, [OC]: { rpTurn: true, disarmed: true } } });
    const sk4 = await fO({ commandName: 'gm', options: { _group: 'override', _sub: 'skip' }, userId: 'U1' });
    const f4a = fightO();
    setO({ turn_index: 2 });
    const sk4b = await fO({ commandName: 'fight', options: { _sub: 'skip' }, userId: 'U1' });
    const f4b = fightO();
    ok('a skip is the whole turn: a natural 20’s second action goes with it; a natural 1’s roleplay turn is spent by it, and a disarmed fighter’s skipped turn fetches the weapon',
      f4a.turn_index === 1 && !/acts again/.test(saidOf(sk4)) && !fxO(OA).extraAction
        && f4b.turn_index === 3 && !fxO(OC).rpTurn && !fxO(OC).disarmed && /The skipped turn goes to retrieving their weapon/.test(saidOf(sk4b)),
      `@${f4a.turn_index} ${flat1(saidOf(sk4)).slice(0, 120)} · @${f4b.turn_index} ${JSON.stringify(fxO(OC))} ${flat1(saidOf(sk4b)).slice(0, 160)}`);

    // 5 · the turn clock and the auto-pilot pass a roleplay turn on their own
    await fO({ commandName: 'session', options: { _sub: 'clock', remind: 5, skip: 15, timeout: 'auto' }, userId: 'U1' });
    setO({ ...FRESHO, turn_index: 1, effect_state: { 'npc:Ohound': { rpTurn: true } }, auto_npc: 0 });
    quietO(16); let n0 = sent.length; await tickAll();
    const clk5 = textOf(newIn('CO1', n0)), f5a = fightO();
    setO({ ...FRESHO, turn_index: 1, effect_state: { 'npc:Ohound': { rpTurn: true } }, auto_npc: 1 });
    const realTO5 = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...a) => setImmediate(() => fn(...a));
    quietO(3); n0 = sent.length; await tickAll(); for (let i = 0; i < 6; i++) await settle();
    globalThis.setTimeout = realTO5;
    const auto5 = textOf(newIn('CO1', n0)), f5b = fightO();
    setO({ auto_npc: 0 });
    ok('the turn clock passes a natural 1’s turn in roleplay rather than attacking, and so does the auto-pilot',
      /15 minutes quiet\./.test(clk5) && /\*\*Ohound 🎭\*\* spends the first turn in roleplay — a natural 1 on initiative/.test(clk5) && !/the bot attacks for/.test(clk5) && f5a.turn_index === 2
        && /\*\*Ohound 🎭\*\* spends the first turn in roleplay/.test(auto5) && f5b.turn_index === 2 && !fxO('npc:Ohound').rpTurn,
      `${flat1(clk5).slice(0, 260)} @${f5a.turn_index} · ${flat1(auto5).slice(0, 200)} @${f5b.turn_index}`);

    // 6 · /fight add and addnpc: a natural on the joiner's roll marks their first turn
    const add6 = await withDice([20], () => fO({ commandName: 'fight', options: { _sub: 'add', user: OD, where: 'last' }, userId: 'U1' }));
    putNpcO('Ojack', 2, 1);
    const addN6 = await withDice([1], () => fO({ commandName: 'fight', options: { _sub: 'addnpc', npc: 'Ojack' }, userId: 'U1' }));
    ok('a fighter joining mid-fight: a natural 20 gives their first turn two actions, a natural 1 makes it roleplay only, and the line says so',
      /A natural 20 — two actions on their first turn/.test(saidOf(add6)) && fxO(OD).extraAction === true
        && /A natural 1 — their first turn is roleplay only/.test(saidOf(addN6)) && fxO('npc:Ojack').rpTurn === true,
      `${flat1(saidOf(add6)).slice(0, 160)} · ${flat1(saidOf(addN6)).slice(0, 160)} · ${JSON.stringify(fxO(OD))} ${JSON.stringify(fxO('npc:Ojack'))}`);
    dbHandle.prepare("UPDATE fights SET state='idle' WHERE guild_id='G1' AND channel_id='CO1'").run();

    // 7 · the auto-pilot's natural 20: two swings before the turn passes
    const chO2 = new FakeChannel('CO2', 0, 'o-auto', guild); channelsById.set(chO2.id, chO2);
    await fO({ commandName: 'fight', options: { _sub: 'start', npcs: 'Ohound, Ocrow', manual: true }, userId: 'U1' }, chO2);
    setO({ ...FRESHO, turn_order: ['npc:Ohound', 'npc:Ocrow'], turn_index: 0, auto_npc: 1, effect_state: { 'npc:Ohound': { extraAction: true } }, hp_state: { 'npc:Ohound': 30, 'npc:Ocrow': 2 }, rr_state: { 'npc:Ohound': 0, 'npc:Ocrow': 0 } }, 'CO2');
    const realTO7 = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...a) => setImmediate(() => fn(...a));
    quietO(3, 'CO2'); n0 = sent.length;
    await withDice([10, 15, 2, 10, 15, 2], async () => { await tickAll(); for (let i = 0; i < 10; i++) await settle(); });
    globalThis.setTimeout = realTO7;
    const auto7 = textOf(newIn('CO2', n0));
    ok('on auto, an NPC’s natural 20 gives it a second swing before the turn passes',
      /\*\*Ohound 🎭\*\* acts again — the second action of a natural 20 on initiative/.test(auto7) && (auto7.match(/acts again/g) || []).length === 1,
      flat1(auto7).slice(0, 500));
    dbHandle.prepare("UPDATE fights SET state='idle' WHERE guild_id='G1' AND channel_id='CO2'").run();
    putNpcO('Ocrow', 1, 1, 2);

    // 8 · a called fight, the players rolling their own: NPCs rolled at once;
    // each player's Roll; the last begins it; nothing else can start here meanwhile
    const chO3 = new FakeChannel('CO3', 0, 'o-call', guild); channelsById.set(chO3.id, chO3);
    const callO = (cid = 'CO3') => dbHandle.prepare("SELECT * FROM fight_calls WHERE guild_id='G1' AND channel_id=?").get(cid);
    const manualNo = await fO({ commandName: 'fight', options: { _sub: 'start', players: `<@${OA}> <@${OB}>`, manual: true, roll: 'players' }, userId: 'U1' }, chO3);
    n0 = sent.length;
    const call8 = await withDice([9], () => fO({ commandName: 'fight', options: { _sub: 'start', players: `<@${OA}> <@${OB}>`, npcs: 'Ohound', roll: 'players' }, userId: 'U1' }, chO3));
    const card8 = newIn('CO3', n0).find(m => idsOf(m).some(id => id.startsWith('fcall:roll'))), ids8 = idsOf(card8), text8 = card8?.content || '';
    const c8 = callO(), st8 = String(c8?.created_at);
    const cardMsg8 = { id: card8?.id, content: card8?.content || '', components: card8?.components || [] };
    const again8 = await fO({ commandName: 'fight', options: { _sub: 'start', players: `<@${OA}> <@${OC}>` }, userId: 'U1' }, chO3);
    const rA = await withDice([15], () => press(`fcall:roll:${st8}`, OA, chO3, cardMsg8));
    const rA2 = await press(`fcall:roll:${st8}`, OA, chO3, cardMsg8);
    const rC = await press(`fcall:roll:${st8}`, OC, chO3, cardMsg8);
    const joinNo = await press(`fcall:join:${st8}`, OC, chO3, cardMsg8);
    const f8a = fightO('CO3');
    n0 = sent.length;
    const rB = await withDice([1], () => press(`fcall:roll:${st8}`, OB, chO3, cardMsg8));
    const f8b = fightO('CO3'), ord8 = JSON.parse(f8b?.turn_order || '[]'), start8 = textOf(newIn('CO3', n0));
    ok('a called fight, the players rolling: manual refuses it; the card pings who must roll, the NPC rolled already; a player rolls once, a stranger cannot; no second fight meanwhile; the last roll begins it, the order by the rule and the 1’s turn marked',
      /`manual:` keeps the order you listed and rolls nothing/.test(saidOf(manualNo))
        && !!card8 && ['fcall:roll', 'fcall:npcs', 'fcall:begin', 'fcall:cancel'].every(p => ids8.includes(`${p}:${st8}`)) && !ids8.some(id => id.startsWith('fcall:join'))
        && text8.includes(`<@${OA}>`) && text8.includes(`<@${OB}>`) && /Ohound — 🎲 \[9\] \+ ⚡ 1 DEX = \*\*10\*\*/.test(text8) && new RegExp(`${NA} — ⏳ to roll`).test(text8)
        && /The fight is called/.test(saidOf(call8)) && /A fight is being called here/.test(saidOf(again8))
        && new RegExp(`${NA} — 🎲 \\[15\\] \\+ ⚡ 4 DEX = \\*\\*19\\*\\*`).test(saidOf(rA)) && /You have rolled — \*\*19\*\*/.test(saidOf(rA2))
        && /You are not in this fight/.test(saidOf(rC)) && /there is no joining it/.test(saidOf(joinNo)) && (!f8a || f8a.state !== 'active')
        && f8b?.state === 'active' && ord8.join(',') === `${OA},npc:Ohound,${OB}` && fxO(OB, 'CO3').rpTurn === true
        && /The fight is on/.test(saidOf(rB)) && /initiative order/.test(start8) && callO()?.state === 'begun',
      `${flat1(saidOf(manualNo)).slice(0, 60)} · ${ids8.join(',')} · ${flat1(text8).slice(0, 300)} · ${flat1(saidOf(call8)).slice(0, 80)} · ${flat1(saidOf(again8)).slice(0, 60)} · ${flat1(saidOf(rA)).slice(0, 200)} · ${saidOf(rA2).slice(0, 40)} · ${saidOf(rC).slice(0, 40)} · ${f8a?.state} · ${f8b?.state} ${ord8.join(',')} ${JSON.stringify(fxO(OB, 'CO3'))} · ${flat1(saidOf(rB)).slice(0, 80)} · ${flat1(start8).slice(0, 200)}`);
    dbHandle.prepare("UPDATE fights SET state='idle' WHERE guild_id='G1' AND channel_id='CO3'").run();

    // 9 · a called fight with sign-ups, the bot rolling: Join, Leave, the
    // refusals, the GM's NPCs, Begin
    n0 = sent.length;
    const call9 = await fO({ commandName: 'fight', options: { _sub: 'start', signup: true }, userId: 'U1' }, chO3);
    const card9 = newIn('CO3', n0).find(m => idsOf(m).some(id => id.startsWith('fcall:join')));
    const st9 = String(callO()?.created_at), ids9 = idsOf(card9);
    const cm9 = { id: card9?.id, content: card9?.content || '', components: card9?.components || [] };
    const jA = await press(`fcall:join:${st9}`, OA, chO3, cm9);
    const jA2 = await press(`fcall:join:${st9}`, OA, chO3, cm9);
    const lA = await press(`fcall:leave:${st9}`, OA, chO3, cm9);
    await press(`fcall:join:${st9}`, OA, chO3, cm9);
    await press(`fcall:join:${st9}`, OC, chO3, cm9);
    const jN = await press(`fcall:join:${st9}`, ON, chO3, cm9);
    const rollNo = await press(`fcall:roll:${st9}`, OA, chO3, cm9);
    const beginPlain = await press(`fcall:begin:${st9}`, OB, chO3, cm9);
    const npcPlain = await press(`fcall:npcs:${st9}`, OB, chO3, cm9);
    const npcBtn = await press(`fcall:npcs:${st9}`, 'U1', chO3, cm9);
    const npcSub = await fO({ isModal: true, fromMessage: true, customId: 'fcallnpc', fields: { more: 'Ohound, Nobody here' }, message: cm9, userId: 'U1' }, chO3);
    const ents9 = JSON.parse(callO()?.entrants || '[]');
    n0 = sent.length;
    const begin9 = await withDice([8, 10, 5], () => press(`fcall:begin:${st9}`, 'U1', chO3, cm9));
    const f9 = fightO('CO3'), ord9 = JSON.parse(f9?.turn_order || '[]'), start9 = textOf(newIn('CO3', n0));
    ok('a called fight with sign-ups: Join puts a player in, twice is told so, Leave takes them out; no sheet, no place; the bot rolls here; Begin is the GM’s or the caller’s, NPCs the GM’s by the box (a name that is no NPC left out); Begin rolls everyone and starts it, a level total to whoever rolled first',
      !!card9 && ['fcall:join', 'fcall:leave', 'fcall:npcs', 'fcall:begin', 'fcall:cancel'].every(p => ids9.includes(`${p}:${st9}`)) && !ids9.some(id => id.startsWith('fcall:roll'))
        && (jA.replies[0]?.content || '').includes(NA) && /in already/.test(saidOf(jA2)) && !(lA.replies[0]?.content || '').includes(NA)
        && /no character sheet/.test(saidOf(jN)) && /The bot rolls for everyone on this call/.test(saidOf(rollNo))
        && /is the GM’s, or whoever called it/.test(saidOf(beginPlain)) && /Adding NPCs is the GM’s/.test(saidOf(npcPlain)) && modalOf(npcBtn) === 'fcallnpc'
        && ents9.map(e => e.id).join(',') === `${OA},${OC},npc:Ohound` && /Nobody here\*\* is no NPC here — left out/.test(allOf(npcSub))
        && f9?.state === 'active' && ord9.join(',') === `${OA},${OC},npc:Ohound` && /Level at 12/.test(start9),
      `${ids9.join(',')} · ${flat1(saidOf(jA)).slice(0, 60)} · ${saidOf(jA2).slice(0, 30)} · ${saidOf(jN).slice(0, 50)} · ${saidOf(rollNo).slice(0, 50)} · ${saidOf(beginPlain).slice(0, 50)} · ${modalOf(npcBtn)} · ${ents9.map(e => e.id).join(',')} · ${flat1(allOf(npcSub)).slice(0, 160)} · ${f9?.state} ${ord9.join(',')} · ${flat1(start9).slice(0, 300)}`);
    dbHandle.prepare("UPDATE fights SET state='idle' WHERE guild_id='G1' AND channel_id='CO3'").run();

    // 10 · sign-ups with the players rolling: Join rolls you; /fight end calls it off
    n0 = sent.length;
    await fO({ commandName: 'fight', options: { _sub: 'start', signup: true, roll: 'players' }, userId: 'U1' }, chO3);
    const card10 = newIn('CO3', n0).find(m => idsOf(m).some(id => id.startsWith('fcall:join')));
    const st10 = String(callO()?.created_at), ids10 = idsOf(card10);
    const j10 = await withDice([7], () => press(`fcall:join:${st10}`, OA, chO3, { id: card10?.id, content: '', components: [] }));
    const e10 = JSON.parse(callO()?.entrants || '[]')[0];
    const end10 = await fO({ commandName: 'fight', options: { _sub: 'end' }, userId: 'U1' }, chO3);
    const late10 = await press(`fcall:begin:${st10}`, 'U1', chO3);
    ok('sign-ups with the players rolling: the card carries Join, Leave and Roll, and Join rolls you on the spot; /fight end calls the call off and its buttons go quiet',
      ['fcall:join', 'fcall:leave', 'fcall:roll'].every(p => ids10.includes(`${p}:${st10}`)) && e10?.id === OA && e10.roll === 7 && e10.total === 11
        && /The fight call is off/.test(saidOf(end10)) && callO()?.state === 'cancelled' && /That fight call is over/.test(saidOf(late10)),
      `${ids10.join(',')} · ${JSON.stringify(e10)} · ${flat1(saidOf(j10)).slice(0, 80)} · ${saidOf(end10).slice(0, 50)} · ${callO()?.state} · ${saidOf(late10).slice(0, 40)}`);

    // 11 · out of combat: /initiative, the players rolling, only those named —
    // the last roll sets it; a natural 20's two Dones; a natural 1's Roleplay
    const chO4 = new FakeChannel('CO4', 0, 'o-order', guild); channelsById.set(chO4.id, chO4);
    const orderO = () => dbHandle.prepare("SELECT * FROM turn_orders WHERE guild_id='G1' AND channel_id='CO4'").get();
    const KO = () => { const o = orderO(); return `${o?.created_at || 0}-${o?.turn_seq || 0}`; };
    const lastO = () => sent.filter(x => x.channel === 'CO4').map(x => x.msg).pop();
    n0 = sent.length;
    const ini11 = await fO({ commandName: 'initiative', options: { players: `<@${OA}> <@${OB}>`, roll: 'players', signup: false }, userId: 'U1' }, chO4);
    const card11 = newIn('CO4', n0).find(m => idsOf(m).some(id => id.startsWith('init:roll')));
    const o11 = orderO(), st11 = String(o11?.created_at), ids11 = idsOf(card11), text11 = card11?.content || '';
    const cm11 = { id: card11?.id, content: card11?.content || '', components: card11?.components || [] };
    const jNo = await press(`init:join:${st11}`, OC, chO4, cm11);
    await withDice([20], () => press(`init:roll:${st11}`, OA, chO4, cm11));
    n0 = sent.length;
    const rB11 = await withDice([1], () => press(`init:roll:${st11}`, OB, chO4, cm11));
    const o11b = orderO(), list11 = JSON.parse(o11b?.order_json || '[]'), turn11 = newIn('CO4', n0).find(m => idsOf(m).some(id => id.startsWith('init:done'))), turnText11 = turn11?.content || '';
    ok('/initiative: the players rolling and only those named — the card has Roll and no Join, pinging them; the last roll sets the order, the 20 on top marked for two actions, the 1 below marked for roleplay; the first turn says two actions',
      /Each player rolls with 🎲 \*\*Roll\*\*\. \*\*Close & roll\*\* rolls for anyone left, or the last roll sets it/.test(saidOf(ini11))
        && !!card11 && ids11.includes(`init:roll:${st11}`) && !ids11.some(id => id.startsWith('init:join')) && text11.includes(`<@${OA}>`)
        && /there is no joining or leaving it/.test(saidOf(jNo)) && o11b?.state === 'running' && list11.map(e => e.id).join(',') === `${OA},${OB}`
        && list11[0].x2 === true && list11[1].rp === true && /natural 20s on top/.test(saidOf(rB11)) && /A natural 20 on initiative — two actions this turn, ✅ Done after each/.test(turnText11),
      `${flat1(saidOf(ini11)).slice(0, 200)} · ${ids11.join(',')} · ${saidOf(jNo).slice(0, 50)} · ${o11b?.state} ${JSON.stringify(list11)} · ${flat1(saidOf(rB11)).slice(0, 100)} · ${flat1(turn11?.content).slice(0, 200)}`);
    const k11 = KO();
    await press(`init:done:${k11}`, OA, chO4);
    const o12a = orderO(), card12a = lastO(), text12a = card12a?.content || '';
    await press(`init:done:${KO()}`, OA, chO4);
    const o12b = orderO(), card12b = lastO(), ids12b = idsOf(card12b), text12b = card12b?.content || '';
    const rpWrong = await press(`init:rp:${KO()}`, OA, chO4);
    const rpOpen = await press(`init:rp:${KO()}`, OB, chO4);
    const kRp = KO();
    const rpSub = await submit(modalOf(rpOpen), OB, chO4, { action: 'shrugs', speech: 'Later, then.' }, { fromMessage: true, message: { id: nextId(), content: 'x', components: [] } });
    const o12c = orderO(), card12c = lastO();
    ok('out of combat: a natural 20’s first Done keeps the turn for a second action; the second passes it; a natural 1’s card carries Roleplay in place of Done, theirs alone, and its words pass the turn; round two has no naturals left',
      o12a.turn_index === 0 && /first action is done — a second follows: a natural 20 on initiative/.test(text12a) && !JSON.parse(o12a.order_json)[0].x2
        && o12b.turn_index === 1 && ids12b.some(id => id.startsWith('init:rp:')) && !ids12b.some(id => id.startsWith('init:done:')) && /this first turn is roleplay only/.test(text12b)
        && /only they or a GM/.test(saidOf(rpWrong)) && modalOf(rpOpen) === `initrp:${kRp}`
        && o12c.round === 2 && o12c.turn_index === 0 && new RegExp(`🎭 \\*\\*${NB}\\*\\* spends the first turn in roleplay — a natural 1 on initiative\\.`).test(card12c?.content || '')
        && /\*shrugs\*/.test(card12c?.content || '') && /Later, then\./.test(card12c?.content || '') && !/two actions/.test(card12c?.content || '')
        && JSON.parse(o12c.order_json).every(e => !e.x2 && !e.rp),
      `@${o12a.turn_index} ${flat1(card12a?.content).slice(0, 120)} · @${o12b.turn_index} ${ids12b.join(',')} ${flat1(text12b).slice(0, 120)} · ${saidOf(rpWrong).slice(0, 60)} · ${modalOf(rpOpen)} · r${o12c.round}@${o12c.turn_index} ${flat1(card12c?.content).slice(0, 240)}`);

    // 12 · a joiner takes their place by the rule; sign-ups off with the bot
    // rolling set the order at once
    const add12 = await withDice([20], () => fO({ commandName: 'session', options: { _sub: 'turn', action: 'add', who: `<@${OC}>` }, userId: 'U1' }, chO4));
    const list12 = JSON.parse(orderO()?.order_json || '[]');
    await fO({ commandName: 'session', options: { _sub: 'turn', action: 'end' }, userId: 'U1' }, chO4);
    n0 = sent.length;
    const now12 = await fO({ commandName: 'initiative', options: { players: `<@${OA}>`, npcs: 'Ohound', signup: false }, userId: 'U1' }, chO4);
    const o13 = orderO(), msgs13 = newIn('CO4', n0);
    ok('a joiner rolls and takes their place by the rule — a natural 20 among the 20s, after a higher DEX — marked for two actions; with sign-ups off and the bot rolling the order is set at once, no card to join',
      list12.map(e => e.id).join(',') === `${OA},${OC},${OB}` && list12[1].x2 === true && /place 2 of 3/.test(saidOf(add12)) && /A natural 20 — two actions on their first turn/.test(saidOf(add12))
        && /Rolled — the order is set/.test(saidOf(now12)) && o13?.state === 'running' && !msgs13.some(m => idsOf(m).some(id => id.startsWith('init:join'))) && msgs13.some(m => idsOf(m).some(id => /^init:(done|rp):/.test(id))),
      `${list12.map(e => `${e.id}:${e.roll}`).join(',')} · ${flat1(saidOf(add12)).slice(0, 160)} · ${flat1(saidOf(now12)).slice(0, 80)} · ${o13?.state} · ${msgs13.map(m => idsOf(m).join('+')).join(' | ')}`);
    await fO({ commandName: 'session', options: { _sub: 'turn', action: 'end' }, userId: 'U1' }, chO4);

    guild.members.fetch = realFetchO;
    const threwO = loggedO.filter(l => /ReferenceError|TypeError|is not a function|Cannot read|is not defined|SqliteError|no such column/.test(l));
    console.error = realErrO;
    ok('nothing in the O walk threw', threwO.length === 0, threwO.slice(0, 3).join('\n        '));
  }

  // ── Build P (2026-11-15): /health adjust and /heal, the typed !hp gone, an
  // NPC's HP kept the GM's; sides and a run's cast; Reroll and Keep on every
  // roll, Resolve the GM's; NPC moves and the auto-pilot's specials; custom
  // effects; /session summary ──
  if (dbHandle) {
    const realErrP = console.error; const loggedP = [];
    console.error = (...a) => { loggedP.push(a.map(x => (x && x.stack) ? x.stack.split('\n').slice(0, 2).join(' | ') : String(x)).join(' ')); };
    const idsOf = (m) => (m?.components || []).flatMap(row => ((row._d || row).components || []).map(b => (b._d || b).customId || ''));
    const saidOf = (r) => (r?.replies || []).map(x => x.content || '').join('\n');
    const allOf = (r) => (r?.replies || []).map(x => JSON.stringify(x)).join(' ');
    const modalOf = (r) => (r?.replies || []).find(x => x.modal)?.modal || null;
    const flat1 = (t) => String(t || '').replace(/\s+/g, ' ');
    const settle = async () => { for (let i = 0; i < 60; i++) await new Promise(r => setImmediate(r)); };
    const newIn = (cid, n) => sent.slice(n).filter(x => x.channel === cid).map(x => x.msg);
    const textOf = (msgs) => msgs.map(m => `${m.content} ${JSON.stringify(m.components || [])}`).join('\n');
    const realRandP = Math.random;
    const withDice = async (nats, fn) => {
      const q = nats.map(n => (n - 0.5) / 20);
      Math.random = () => (q.length ? q.shift() : 0.525);
      try { const r = await fn(); await settle(); return r; } finally { Math.random = realRandP; }
    };
    const PA = '100000000000000101', PB = '100000000000000102', PW = '100000000000000103', PC = '100000000000000104';
    const NPA = `user${PA}`, NPB = `user${PB}`, NPW = `user${PW}`, NPC_ = `user${PC}`;
    const PLAIN = [PA, PB, PW, PC];
    const plainOf = (id) => ({ id, displayName: `user${id}`, roles: { cache: new Map() }, permissions: { has: () => false } });
    const realFetchP = guild.members.fetch;
    guild.members.fetch = async (uid) => { const mb = await realFetchP(uid); if (PLAIN.includes(uid)) { mb.permissions = { has: () => false }; mb.roles = { cache: new Map() }; } return mb; };
    const asP = (uid) => (PLAIN.includes(uid) ? { member: plainOf(uid) } : {});
    const putCharP = (id, { str = 4, dex = 3, wis = 3, hp = 10, order = null, rr = 0 } = {}) => dbHandle.prepare("INSERT OR REPLACE INTO characters (guild_id, user_id, str, con, dex, wis, lck, hp_current, order_name, rerolls_current) VALUES ('G1', ?, ?, 5, ?, ?, 1, ?, ?, ?)").run(id, str, dex, wis, hp, order, rr);
    const putNpcP = (name, { str = 3, dex = 2, wis = 1, hp = 6, lck = 1 } = {}) => dbHandle.prepare("INSERT OR REPLACE INTO npcs (guild_id, name, str, con, dex, wis, lck, hp_current) VALUES ('G1', ?, ?, 3, ?, ?, ?, ?)").run(name, str, dex, wis, lck, hp);
    const charP = (id) => dbHandle.prepare("SELECT * FROM characters WHERE guild_id='G1' AND user_id=?").get(id);
    const npcP = (name) => dbHandle.prepare("SELECT * FROM npcs WHERE guild_id='G1' AND name=?").get(name);
    putCharP(PA); putCharP(PB); putCharP(PC); putCharP(PW, { wis: 6, order: 'White Knight' });
    putNpcP('Pfoe'); putNpcP('Pally'); putNpcP('Pgob', { hp: 4 });
    // The auto-pilot's taste for specials is off unless a probe turns it on.
    dbHandle.prepare("UPDATE guild_config SET npc_special=0 WHERE guild_id='G1'").run();
    const chP = new FakeChannel('CP1', 0, 'p-walk', guild); channelsById.set(chP.id, chP);
    const fP = (over, ch = chP) => fire({ channel: ch, ...over });
    const asGm = (o, ch = chP) => fP({ userId: 'U1', ...o }, ch);
    const asPl = (uid, o, ch = chP) => fP({ userId: uid, ...asP(uid), ...o }, ch);
    const fightP = (cid = 'CP1') => dbHandle.prepare("SELECT * FROM fights WHERE guild_id='G1' AND channel_id=?").get(cid);
    const setP = (o, cid = 'CP1') => { const ks = Object.keys(o); dbHandle.prepare(`UPDATE fights SET ${ks.map(k => `${k}=?`).join(', ')} WHERE guild_id='G1' AND channel_id=?`).run(...ks.map(k => (o[k] !== null && typeof o[k] === 'object') ? JSON.stringify(o[k]) : o[k]), cid); };
    const orderP = (cid = 'CP1') => JSON.parse(fightP(cid)?.turn_order || '[]');
    const hpP = (id, cid = 'CP1') => JSON.parse(fightP(cid)?.hp_state || '{}')[id];
    const sidesP = (cid = 'CP1') => JSON.parse(fightP(cid)?.sides || '{}');
    const FRESHP = { phase: 'attack', current_target: null, atk_kind: null, atk_roll: null, atk_nat: null, atk_stat: null, def_roll: null, def_nat: null, def_stat: null, atk_rerolled: 0, def_rerolled: 0, pend: null, grapples: {} };
    const press = (id, uid, ch = chP, msg = null) => fire({ channel: ch, isButton: true, customId: id, message: msg || { id: nextId(), content: 'x', components: [] }, userId: uid, ...asP(uid) });
    const submit = (modal, uid, ch = chP, fields = { action: '', speech: '' }, extra = {}) => fire({ channel: ch, isModal: true, customId: modal || 'frp:none', fields, userId: uid, ...asP(uid), ...extra });
    const endP = (cid = 'CP1') => dbHandle.prepare("UPDATE fights SET state='idle', turn_order='[]', sides='{}', pend=NULL, grapples='{}', effect_state='{}', auto_npc=0 WHERE guild_id='G1' AND channel_id=?").run(cid);
    const gmEnd = async (ch = chP) => {
      const r = await asGm({ commandName: 'fight', options: { _sub: 'end' } }, ch);
      const id = (r.replies || []).flatMap(x => idsOf(x)).find(i => i.startsWith('confirm:'));
      if (id) await fire({ channel: ch, isButton: true, customId: id, message: { id: nextId(), content: 'x', components: [] }, userId: 'U1' });
      await settle();
    };
    let n0 = 0;

    // 1 · /health adjust: a GM's alone; heals to the maximum and no further;
    // outside a fight a wound stops at nought; an NPC's HP stays hidden in
    // the room while the GM is told the numbers
    const h0 = await asPl(PA, { commandName: 'health', options: { _sub: 'adjust', amount: 2, target: PB } });
    dbHandle.prepare("UPDATE characters SET hp_current=1 WHERE guild_id='G1' AND user_id=?").run(PB);
    const h1 = await asGm({ commandName: 'health', options: { _sub: 'adjust', amount: 99, target: PB } });
    const maxP = charP(PB).hp_current;
    const h2 = await asGm({ commandName: 'health', options: { _sub: 'adjust', amount: 1, target: PB } });
    const h3 = await asGm({ commandName: 'health', options: { _sub: 'adjust', amount: -3, target: PB, note: 'the fall' } });
    const h4 = await asGm({ commandName: 'health', options: { _sub: 'adjust', amount: -99, target: PB } });
    const hpAfter4 = charP(PB).hp_current;
    const h5 = await asGm({ commandName: 'health', options: { _sub: 'adjust', amount: -1, npc: 'Pfoe' } });
    const h6 = await asGm({ commandName: 'health', options: { _sub: 'adjust', amount: 1, target: PB, npc: 'Pfoe' } });
    ok('/health adjust is a GM’s alone; it heals to the maximum and no further, a wound outside a fight stops at nought, the note is shown, and a hidden NPC’s numbers go to the GM alone',
      /Only GMs can change HP/.test(saidOf(h0)) && h0.replies[0]?.ephemeral === true
        && maxP > 1 && new RegExp(`\\*\\*${`user${PB}`}\\*\\* regains \\*\\*${maxP - 1}\\*\\* HP`).test(saidOf(h1)) && new RegExp(`HP: \\*\\*1 → ${maxP}\\*\\*`).test(saidOf(h1))
        && /already at full HP/.test(saidOf(h2)) && charP(PB) && /loses \*\*3\*\* HP — the fall\./.test(saidOf(h3))
        && hpAfter4 === 0 && new RegExp(`loses \\*\\*${maxP - 3}\\*\\* HP`).test(saidOf(h4))
        && /\*\*Pfoe 🎭\*\* loses \*\*1\*\* HP/.test(saidOf(h5)) && !/5|6/.test(h5.replies[0]?.content || '') && /🔒 \*\*Pfoe\*\*: 6 → 5/.test(saidOf(h5)) && h5.replies[1]?.ephemeral === true && npcP('Pfoe').hp_current === 5
        && /exactly one of/.test(saidOf(h6)),
      `${flat1(saidOf(h0)).slice(0, 60)} · max ${maxP} · ${flat1(saidOf(h1)).slice(0, 120)} · ${flat1(saidOf(h2)).slice(0, 60)} · ${flat1(saidOf(h3)).slice(0, 90)} · ${hpAfter4} ${flat1(saidOf(h4)).slice(0, 80)} · ${flat1(allOf(h5)).slice(0, 260)} · ${flat1(saidOf(h6)).slice(0, 50)}`);
    dbHandle.prepare("UPDATE characters SET hp_current=10 WHERE guild_id='G1' AND user_id=?").run(PB);
    dbHandle.prepare("UPDATE npcs SET hp_current=6 WHERE guild_id='G1' AND name='Pfoe'").run();

    // 2 · /heal: the White Knight's, once typed; the old words point the way
    const k0 = await asPl(PA, { commandName: 'heal', options: { target: PB } });
    dbHandle.prepare("UPDATE characters SET hp_current=2 WHERE guild_id='G1' AND user_id=?").run(PB);
    const k1 = await withDice([20], () => asPl(PW, { commandName: 'heal', options: { target: PB } }));
    const hpK1 = charP(PB).hp_current;
    const k2 = await withDice([3], () => asPl(PW, { commandName: 'heal', options: { target: PB } }));
    const k3 = await asPl(PW, { commandName: 'heal', options: { target: PW } });
    const typed = async (text, uid = PA) => {
      const got = [];
      const msg = { content: text, author: { id: uid, bot: false }, guild, channel: chP, channelId: chP.id, member: plainOf(uid), attachments: { size: 0, first: () => null }, client,
        reply: async (p) => { got.push(typeof p === 'string' ? p : (p?.content || '')); return { id: nextId() }; } };
      for (const fn of listeners.messageCreate || []) { try { await fn(msg); } catch (e) { loggedP.push(`typed ${text}: ${e.message}`); } }
      return got.join('\n');
    };
    const t1 = await typed('!hp -3'), t2 = await typed('!heal @someone'), t3 = await typed('hp is low again'), t4 = await typed('!h');
    ok('/heal is the White Knight’s heal: others are refused, a natural 20 restores 2 and spends no charge, a low roll spends one and heals nothing, never oneself; the typed !hp and !heal answer with where they went, and talk about hp is left alone',
      /Only \*\*White Knights\*\*/.test(saidOf(k0)) && hpK1 === 4 && /Natural 20! 2 HP restored/.test(saidOf(k1)) && /No charge consumed/.test(saidOf(k1))
        && charP(PB).hp_current === 4 && /No heal\. 1 charge consumed/.test(saidOf(k2)) && /cannot heal yourself/.test(saidOf(k3))
        && /`!hp` has gone/.test(t1) && /\/health adjust/.test(t1) && /`!heal` is `\/heal` now/.test(t2) && t3 === '' && /`!heal` is `\/heal` now/.test(t4),
      `${flat1(saidOf(k0)).slice(0, 60)} · ${hpK1} ${flat1(saidOf(k1)).slice(-260)} · ${flat1(saidOf(k2)).slice(0, 100)} · ${flat1(saidOf(k3)).slice(0, 40)} · [${t1}] [${t2}] [${t3}] [${t4}]`);
    dbHandle.prepare("UPDATE characters SET hp_current=10 WHERE guild_id='G1' AND user_id=?").run(PB);

    // 3 · sides at the start: enemies by default, friendly as said; the list
    // and the board mark the friendly; the picker hides an NPC's HP from a
    // player and shows it to the GM, the other side first
    const s1 = await asGm({ commandName: 'fight', options: { _sub: 'start', players: `<@${PA}> <@${PB}>`, npcs: 'Pfoe, Pgob', friendly: 'Pally', manual: true } });
    const sd1 = sidesP(), ord1 = orderP();
    const board = await asGm({ commandName: 'fight', options: { _sub: 'status' } });
    const pickPl = await asPl(PA, { commandName: 'fight', options: { _sub: 'atk', stat: 'str' } });
    const pickText = JSON.stringify(pickPl.replies);
    setP({ turn_index: ord1.indexOf('npc:Pally') });
    const pickGm = await asGm({ commandName: 'fight', options: { _sub: 'atk', stat: 'str', npc: 'Pally' } });
    const pickGmText = JSON.stringify(pickGm.replies);
    setP({ turn_index: 0 });
    ok('/fight start takes enemies and friendly NPCs: the friendly are marked in the list and on the board, the sides are kept; the picker shows a player how an NPC looks and never its HP, the GM the numbers, and lists the other side first',
      sd1['npc:Pally'] === 'ally' && !sd1['npc:Pfoe'] && !sd1['npc:Pgob'] && ord1.length === 5
        && /\*\*Pally\*\* 🎭 🤝/.test(saidOf(s1)) && /🤝 fights beside the players/.test(saidOf(s1)) && !/\*\*Pfoe\*\* 🎭 🤝/.test(saidOf(s1))
        && /\*\*Pally 🎭\*\* 🤝/.test(saidOf(board)) && /🤝 fights beside the players/.test(saidOf(board))
        && /unhurt · NPC/.test(pickText) && !/\d+ HP · NPC/.test(pickText) && /unhurt · NPC · friendly/.test(pickText)
        && pickText.indexOf('Pfoe') < pickText.indexOf(`user${PB}`) && pickText.indexOf('Pgob') < pickText.indexOf('Pally')
        && /6 HP · NPC/.test(pickGmText) && /4 HP · NPC/.test(pickGmText),
      `${JSON.stringify(sd1)} · ${ord1.join(',')} · ${flat1(saidOf(s1)).slice(0, 260)} · ${flat1(saidOf(board)).slice(0, 200)} · ${flat1(pickText).slice(0, 420)} · ${flat1(pickGmText).slice(0, 260)}`);

    // 4 · the auto-pilot keeps to its side: a friendly NPC strikes the enemy
    // and never a player; an enemy goes for the party; a GM's hand that
    // drops the last enemy ends it for the side left standing
    endP();
    const realTO4 = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...a) => setImmediate(() => fn(...a));
    n0 = sent.length;
    // initiative PA 2, Pfoe 10, Pally 19 → Pally, Pfoe, PA; Pally: pick, strike 15; Pfoe defends 5; Pfoe: pick (20 → the last of its foes, PA), strike 12
    const a4 = await withDice([2, 10, 19, 10, 15, 5, 20, 12], async () => { const r = await asGm({ commandName: 'fight', options: { _sub: 'auto', mode: 'npconly', players: `<@${PA}>`, npcs: 'Pfoe', friendly: 'Pally' } }); for (let i = 0; i < 12; i++) await settle(); return r; });
    globalThis.setTimeout = realTO4;
    const f4 = fightP(), text4 = `${saidOf(a4)}\n${textOf(newIn('CP1', n0))}`;
    const k4 = await asGm({ commandName: 'health', options: { _sub: 'adjust', amount: -99, npc: 'Pfoe' } });
    await settle();
    const f4b = fightP(), end4 = `${saidOf(k4)}\n${textOf(newIn('CP1', n0))}`;
    ok('on the auto-pilot a friendly NPC strikes the enemy and never a player, and the enemy goes for the party; the GM’s hand dropping the last enemy ends the fight for everyone left on the other side',
      JSON.parse(f4?.sides || '{}')['npc:Pally'] === 'ally' && JSON.parse(f4?.turn_order || '[]').join(',') === `npc:Pally,npc:Pfoe,${PA}`
        && /\*\*Pally 🎭\*\* 🤝/.test(text4) && /Pally 🎭 attacks Pfoe 🎭/.test(text4) && new RegExp(`Pfoe 🎭 attacks ${NPA}`).test(text4) && JSON.parse(f4.hp_state)['npc:Pfoe'] === 5
        && f4.phase === 'defend' && f4.current_target === PA && JSON.parse(f4.turn_order)[f4.turn_index] === 'npc:Pfoe'
        && !new RegExp(`Pally 🎭 attacks ${NPA}`).test(text4)
        && /\*\*Pfoe 🎭\*\* has been knocked down/.test(end4) && f4b.state === 'idle'
        && new RegExp(`🏆 \\*\\*Pally 🎭\\*\\* and \\*\\*${NPA}\\*\\* win the fight!`).test(end4),
      `${f4?.sides} · @${f4?.turn_index}/${f4?.phase}→${f4?.current_target} · ${f4?.hp_state} · ${flat1(text4).slice(0, 700)} ·· ${flat1(end4).slice(-420)} · ${f4b?.state}`);
    dbHandle.prepare("UPDATE npcs SET hp_current=6 WHERE guild_id='G1' AND name IN ('Pfoe','Pally')").run();
    dbHandle.prepare("UPDATE characters SET hp_current=10 WHERE guild_id='G1' AND user_id IN (?,?)").run(PA, PB);

    // 5 · a fighter brought to nothing by the GM is out there and then: a
    // bystander just leaves the order; one a strike was waiting on voids it
    // and the attacker acts again; one whose turn it was passes it on
    await asGm({ commandName: 'fight', options: { _sub: 'start', players: `<@${PA}> <@${PB}>`, npcs: 'Pfoe, Pgob, Pally', manual: true } });
    const d1 = await asGm({ commandName: 'health', options: { _sub: 'adjust', amount: -99, npc: 'Pgob' } });
    const f5a = fightP();
    const atk5 = await withDice([12], () => asPl(PA, { commandName: 'fight', options: { _sub: 'atk', stat: 'str', target_npc: 'Pfoe', flavour: 'a cut' } }));
    const f5b = fightP();
    const d2 = await asGm({ commandName: 'health', options: { _sub: 'adjust', amount: -99, npc: 'Pfoe' } });
    const f5c = fightP();
    const d3 = await asGm({ commandName: 'health', options: { _sub: 'adjust', amount: -99, target: PA } });
    const f5d = fightP();
    const d4 = await asGm({ commandName: 'health', options: { _sub: 'adjust', amount: -99, npc: 'Pally' } });
    await settle();
    const f5e = fightP();
    ok('/health adjust mid-fight knocks out at nought: a bystander leaves the order and the turn stays; the target of a waiting strike voids it and the attacker acts again; the one whose turn it was passes it; and the last one standing wins',
      /\*\*Pgob 🎭\*\* has been knocked down/.test(saidOf(d1)) && JSON.parse(f5a.turn_order).join(',') === `${PA},${PB},npc:Pfoe,npc:Pally` && f5a.turn_index === 0 && !/turn to attack/.test(saidOf(d1))
        && f5b.phase === 'defend' && f5b.current_target === 'npc:Pfoe'
        && /The strike that was waiting on them is void/.test(saidOf(d2)) && new RegExp(`\\*\\*${NPA}\\*\\*'s turn to attack`).test(saidOf(d2)) && f5c.phase === 'attack' && f5c.atk_roll === null && JSON.parse(f5c.turn_order).join(',') === `${PA},${PB},npc:Pally` && f5c.turn_index === 0
        && new RegExp(`\\*\\*${NPA}\\*\\* has been knocked down`).test(saidOf(d3)) && new RegExp(`\\*\\*${NPB}\\*\\*'s turn to attack`).test(saidOf(d3)) && JSON.parse(f5d.turn_order).join(',') === `${PB},npc:Pally` && f5d.turn_index === 0
        && f5e.state === 'idle' && new RegExp(`🏆 \\*\\*${NPB}\\*\\* wins the fight!`).test(`${saidOf(d4)}\n${textOf(newIn('CP1', n0))}`)
        && charP(PA).hp_current === 0 && npcP('Pgob').hp_current === 0,
      `${flat1(saidOf(d1)).slice(0, 160)} [${f5a.turn_order}@${f5a.turn_index}] · ${flat1(saidOf(atk5)).slice(0, 60)} ${f5b.phase}→${f5b.current_target} · ${flat1(saidOf(d2)).slice(0, 300)} [${f5c.turn_order}@${f5c.turn_index}/${f5c.phase}] · ${flat1(saidOf(d3)).slice(0, 300)} [${f5d.turn_order}@${f5d.turn_index}] · ${flat1(saidOf(d4)).slice(0, 200)} ${f5e.state}`);
    dbHandle.prepare("UPDATE npcs SET hp_current=6 WHERE guild_id='G1' AND name IN ('Pfoe','Pally')").run();
    dbHandle.prepare("UPDATE npcs SET hp_current=4 WHERE guild_id='G1' AND name='Pgob'").run();
    dbHandle.prepare("UPDATE characters SET hp_current=10 WHERE guild_id='G1' AND user_id IN (?,?)").run(PA, PB);

    // 6 · /fight side moves an NPC and shows or hides its HP; /fight addnpc
    // takes friendly ones; what was said about HP ends with the fight
    await asGm({ commandName: 'fight', options: { _sub: 'start', players: `<@${PA}>`, npcs: 'Pfoe, Pgob', manual: true } });
    const sPl = await asPl(PA, { commandName: 'fight', options: { _sub: 'side', npc: 'Pgob', side: 'friendly' } });
    const sF = await asGm({ commandName: 'fight', options: { _sub: 'side', npc: 'Pgob', side: 'friendly', reveal: true } });
    const sd6 = sidesP(), rev6 = npcP('Pgob').reveal;
    const pick6 = JSON.stringify((await asPl(PA, { commandName: 'fight', options: { _sub: 'atk', stat: 'str' } })).replies);
    const sShow = await asGm({ commandName: 'fight', options: { _sub: 'side', npc: 'Pgob' } });
    const sLast = await asGm({ commandName: 'fight', options: { _sub: 'side', npc: 'Pfoe', side: 'friendly' } });
    const sBack = await asGm({ commandName: 'fight', options: { _sub: 'side', npc: 'Pfoe', side: 'enemy' } });
    const addF = await withDice([9], () => asGm({ commandName: 'fight', options: { _sub: 'addnpc', friendly: 'Pally', reveal: false } }));
    const sd6b = sidesP(), rev6b = npcP('Pally').reveal;
    const addNone = await asGm({ commandName: 'fight', options: { _sub: 'addnpc' } });
    await gmEnd();
    ok('/fight side is the GM’s: it moves an NPC across and shows or hides its HP — the picker then gives a player the number; turning the last enemy says nobody is left to fight; /fight addnpc takes friendly: and reveal:; and what was said about HP is forgotten when the fight ends',
      /Only GMs set an NPC/.test(saidOf(sPl)) && sd6['npc:Pgob'] === 'ally' && rev6 === 1 && /now fights beside the players/.test(saidOf(sF)) && /HP is shown to everyone/.test(saidOf(sF))
        && /4 HP · NPC · friendly/.test(pick6) && /unhurt · NPC/.test(pick6)
        && /fights beside the players; its HP is shown to everyone/.test(saidOf(sShow))
        && /Nobody is left on the other side/.test(saidOf(sLast)) && /now fights against the players/.test(saidOf(sBack))
        && sd6b['npc:Pally'] === 'ally' && rev6b === 0 && /\*\*Pally\*\* 🤝/.test(saidOf(addF)) && /Name at least one NPC/.test(saidOf(addNone))
        && npcP('Pgob').reveal === null && npcP('Pally').reveal === null && fightP().state === 'idle',
      `${flat1(saidOf(sPl)).slice(0, 40)} · ${JSON.stringify(sd6)} rev ${rev6} · ${flat1(saidOf(sF)).slice(0, 140)} · ${flat1(pick6).slice(0, 300)} · ${flat1(saidOf(sShow)).slice(0, 120)} · ${flat1(saidOf(sLast)).slice(0, 200)} · ${JSON.stringify(sd6b)} rev ${rev6b} · ${flat1(saidOf(addF)).slice(0, 160)} · ${npcP('Pgob').reveal}/${npcP('Pally').reveal}`);

    // 7 · a run's cast: /session npcs keeps it, a fight and an initiative in
    // the run's room take it in with its sides, cast:false leaves it out,
    // and every NPC list completes after every comma
    const chP2 = new FakeChannel('CP2', 0, 'p-run', guild); channelsById.set(chP2.id, chP2);
    dbHandle.prepare("INSERT OR REPLACE INTO quests (guild_id, number, name, status, kind, created_at, run_channel_id, gm_id, started_at) VALUES ('G1', 960, 'Cast Road', 'active', 'quest', ?, 'CP2', 'U1', ?)").run(Date.now(), Date.now());
    const c0 = await asPl(PA, { commandName: 'session', options: { _sub: 'npcs', add: 'Pfoe' } }, chP2);
    const c1 = await asGm({ commandName: 'session', options: { _sub: 'npcs', add: 'Pfoe, Pgob', friendly: 'Pally', reveal: true } }, chP2);
    const castRow = () => JSON.parse(dbHandle.prepare("SELECT npc_cast FROM quests WHERE guild_id='G1' AND number=960").get().npc_cast || '[]');
    const cast1 = castRow();
    const c2 = await asGm({ commandName: 'session', options: { _sub: 'npcs' } }, chP2);
    const st7 = await asGm({ commandName: 'fight', options: { _sub: 'start', players: `<@${PA}>`, manual: true } }, chP2);
    const ord7 = orderP('CP2'), sd7 = sidesP('CP2'), rev7 = npcP('Pfoe').reveal;
    await gmEnd(chP2);
    const rev7b = npcP('Pfoe').reveal;
    const st7b = await asGm({ commandName: 'fight', options: { _sub: 'start', players: `<@${PA}> <@${PB}>`, cast: false, manual: true } }, chP2);
    const ord7b = orderP('CP2');
    await gmEnd(chP2);
    const c3 = await asGm({ commandName: 'session', options: { _sub: 'npcs', remove: 'Pgob, Nobody' } }, chP2);
    const cast3 = castRow();
    const c4 = await asGm({ commandName: 'session', options: { _sub: 'npcs', add: 'Pally' } }, chP2);
    const cast4 = castRow();
    await asGm({ commandName: 'session', options: { _sub: 'npcs', friendly: 'Pally' } }, chP2);
    const in7 = await withDice([10, 11, 12], () => asGm({ commandName: 'initiative', options: { players: `<@${PA}>`, signup: false } }, chP2));
    const ordI = JSON.parse(dbHandle.prepare("SELECT order_json FROM turn_orders WHERE guild_id='G1' AND channel_id='CP2'").get()?.order_json || '[]').map(e => e.name);
    await asGm({ commandName: 'session', options: { _sub: 'turn', action: 'end' } }, chP2);
    const acOf = async (o, ch = chP2) => ((await fP({ isAutocomplete: true, userId: 'U1', ...o }, ch)).replies.find(x => x.autocomplete)?.autocomplete || []).map(c => c.value);
    const ac1 = await acOf({ commandName: 'fight', options: { _sub: 'addnpc', _focused: 'npc', _focusedValue: 'Pfoe, pg' } });
    const ac2 = await acOf({ commandName: 'fight', options: { _sub: 'start', _focused: 'friendly', _focusedValue: 'Pfoe,Pgob,  pal' } });
    const ac3 = await acOf({ commandName: 'initiative', options: { _focused: 'npcs', _focusedValue: 'Pally, ' } });
    const ac6 = await acOf({ commandName: 'fight', options: { _sub: 'auto', _focused: 'npcs', _focusedValue: '' } });
    const ac4 = await acOf({ commandName: 'session', options: { _sub: 'npcs', _focused: 'remove', _focusedValue: '' } });
    const ac5 = await acOf({ commandName: 'session', options: { _sub: 'npcs', _focused: 'add', _focusedValue: 'Pfoe x2, p' } });
    ok('/session npcs keeps a run’s cast with its sides and whether its HP shows; a fight in the run’s room takes the cast in (cast:false leaves it out) and an initiative does too; remove takes one out and naming one again moves its side; every NPC list completes after every comma',
      /Only GMs/.test(saidOf(c0)) && cast1.length === 3 && cast1.find(e => e.name === 'Pally')?.side === 'ally' && cast1.find(e => e.name === 'Pfoe')?.side === 'foe'
        && /Enemies: Pfoe, Pgob/.test(saidOf(c2)) && /Friendly: Pally/.test(saidOf(c2)) && /Their HP is shown to the players/.test(saidOf(c2))
        && ord7.length === 4 && sd7['npc:Pally'] === 'ally' && !sd7['npc:Pfoe'] && rev7 === 1 && rev7b === 1 && /\*\*Pally\*\* 🎭 🤝/.test(saidOf(st7))
        && ord7b.join(',') === `${PA},${PB}`
        && cast3.map(e => e.name).join(',') === 'Pfoe,Pally' && /Out of the cast: Pgob/.test(saidOf(c3)) && /\*\*Nobody\*\* is not in the cast/.test(saidOf(c3))
        && cast4.find(e => e.name === 'Pally')?.side === 'foe' && /Now against the players: Pally/.test(saidOf(c4))
        && ordI.includes('Pfoe') && ordI.includes('Pally') && ordI.length === 3
        && ac1.includes('Pfoe, Pgob') && !ac1.some(v => /Pfoe, Pfoe/.test(v))
        && ac2.includes('Pfoe, Pgob, Pally') && ac3[0] === 'Pally, Pfoe' && !ac3.includes('Pally, Pally') && ac6[0] === 'Pfoe' && ac6[1] === 'Pally'
        && ac4.join(',') === 'Pfoe,Pally' && ac5.some(v => v === 'Pfoe x2, Pgob') && !ac5.some(v => v === 'Pfoe x2, Pfoe'),
      `${flat1(saidOf(c0)).slice(0, 30)} · ${JSON.stringify(cast1)} · ${flat1(saidOf(c2)).slice(0, 200)} · ${ord7.join(',')} ${JSON.stringify(sd7)} rev ${rev7}/${rev7b} · ${ord7b.join(',')} · ${flat1(saidOf(c3)).slice(0, 160)} · ${JSON.stringify(cast4)} ${flat1(saidOf(c4)).slice(0, 100)} · init ${ordI.join(',')} ${flat1(saidOf(in7)).slice(0, 80)} · ac1 ${ac1.slice(0, 4).join(' | ')} · ac2 ${ac2.slice(0, 3).join(' | ')} · ac3 ${ac3.slice(0, 4).join(' | ')} · ac4 ${ac4.join(' | ')} · ac5 ${ac5.slice(0, 4).join(' | ')}`);

    // 8 · /session summary: the story so far as a file, the run left open
    try { dbHandle.prepare("INSERT INTO quest_events (guild_id, number, at_ms, kind, text, wall_at) VALUES ('G1', 960, 60000, 'note', 'The gate is barred.', ?)").run(Date.now()); } catch (e) { loggedP.push(`quest_events seed: ${e.message}`); }
    const sm0 = await asPl(PA, { commandName: 'session', options: { _sub: 'summary' } }, chP2);
    const sm1 = await asGm({ commandName: 'session', options: { _sub: 'summary' } }, chP2);
    const sm2 = await asGm({ commandName: 'session', options: { _sub: 'summary', share: true } }, chP2);
    const run8 = dbHandle.prepare("SELECT status FROM quests WHERE guild_id='G1' AND number=960").get();
    ok('/session summary hands its GM the story so far as a PDF without closing the run — private unless share:true',
      /Only GMs/.test(saidOf(sm0)) && (sm1.replies.find(x => x.files)?.files || []).length === 1 && /the story so far/.test(saidOf(sm1)) && /Only you can see this/.test(saidOf(sm1)) && /still open; nothing was closed or paid/.test(saidOf(sm1))
        && (sm2.replies.find(x => x.files)?.files || []).length === 1 && !/Only you can see this/.test(saidOf(sm2)) && run8.status === 'active',
      `${flat1(saidOf(sm0)).slice(0, 40)} · ${flat1(saidOf(sm1)).slice(0, 240)} · files ${(sm1.replies.find(x => x.files)?.files || []).length} · ${flat1(saidOf(sm2)).slice(0, 120)} · ${run8.status}`);

    // 9 · /config mechanics npcspecial: the auto-pilot's taste for specials
    const ns0 = await asGm({ commandName: 'config', options: { _group: 'mechanics', _sub: 'npcspecial' } });
    const ns1 = await asGm({ commandName: 'config', options: { _group: 'mechanics', _sub: 'npcspecial', chance: 50 } });
    const ns2 = await asGm({ commandName: 'config', options: { _group: 'mechanics', _sub: 'npcspecial' } });
    await asGm({ commandName: 'config', options: { _group: 'mechanics', _sub: 'npcspecial', chance: 0 } });
    ok('/config mechanics npcspecial shows and sets how often the auto-pilot uses a special move; 0 is never',
      /\*\*never\*\*/.test(saidOf(ns0)) && /\*\*50\*\* times in 100/.test(saidOf(ns1)) && /\*\*50\*\* times in 100/.test(saidOf(ns2))
        && dbHandle.prepare("SELECT npc_special FROM guild_config WHERE guild_id='G1'").get().npc_special === 0,
      `${flat1(saidOf(ns0)).slice(0, 120)} · ${flat1(saidOf(ns1)).slice(0, 120)} · ${flat1(saidOf(ns2)).slice(0, 80)}`);
    dbHandle.prepare("UPDATE quests SET status='completed' WHERE guild_id='G1' AND number=960").run();
    dbHandle.prepare("UPDATE npcs SET reveal=NULL WHERE guild_id='G1'").run();

    // ── stage 3: Reroll and Keep, the GM's Resolve, a reaction under the outcome ──
    const tok = (id, n) => dbHandle.prepare("UPDATE characters SET rerolls_current=? WHERE guild_id='G1' AND user_id=?").run(n, id);
    const pendP = (cid = 'CP1') => JSON.parse(fightP(cid)?.pend || '{}');
    const armP = (order, extra = {}) => {
      endP();
      dbHandle.prepare("UPDATE characters SET hp_current=10, next_mark=NULL WHERE guild_id='G1' AND user_id IN (?,?,?,?)").run(PA, PB, PW, PC);
      setP({ ...FRESHP, state: 'active', turn_order: order, turn_index: 0, hp_state: Object.fromEntries(order.map(id => [id, 10])), effect_state: {}, sides: {}, rr_state: {}, auto_npc: 0, last_at: Date.now(), nudged: 0, clock_idle: 0, ...extra });
    };
    const idsIn = (r) => (r?.replies || []).flatMap(x => idsOf(x));
    const act = (uid, o) => asPl(uid, { commandName: 'fight', options: { _sub: 'act', ...o } });
    const tickAllP = async () => { for (const t of ticks.filter(t => /turnClockTick/.test(String(t.fn)))) { try { await t.fn(); } catch (e) { loggedP.push(`tick: ${e.message}`); } } };
    const quietP = (mins, cid = 'CP1') => dbHandle.prepare("UPDATE fights SET last_at=?, nudged=0, clock_idle=0 WHERE guild_id='G1' AND channel_id=?").run(Date.now() - mins * 60000, cid);

    // 10 · players alone: the pair rides the attack's prompt and the
    // defence's reply; nothing lands while a roll is open; a player's Resolve
    // keeps their own roll and no more; a kept roll cannot be thrown again;
    // one reroll a roll; with nothing open the old Resolve lands it; the one
    // it was aimed at is offered a reaction, theirs alone, and the fight
    // does not wait on it
    tok(PA, 2); tok(PB, 1);
    armP([PA, PB]);
    const a10 = await withDice([10], () => asPl(PA, { commandName: 'fight', options: { _sub: 'atk', stat: 'str', target: PB, flavour: 'a cut' } }));   // 14
    const d10 = await withDice([5], () => asPl(PB, { commandName: 'fight', options: { _sub: 'def', stat: 'dex', flavour: 'a parry' } }));   // 8
    const early10 = await asPl(PB, { commandName: 'fight', options: { _sub: 'resolve' } });
    const f10a = fightP(), pend10a = pendP();
    const rrKept10 = await asPl(PB, { commandName: 'fight', options: { _sub: 'rr' } });
    const notMine10 = await press('fkeep', PB);
    const rr10 = await withDice([18], () => press('frr', PA));   // 22
    const f10b = fightP();
    const again10 = await press('frr', PA);
    const keepNone10 = await press('fkeep', PA);
    const hpB10 = hpP(PB);
    const res10 = await asPl(PA, { commandName: 'fight', options: { _sub: 'resolve' } });
    const f10c = fightP();
    const rpWrong10 = await press(`fdrp:${PB}`, PA);
    const rpP10 = await press(`fdrp:${PB}`, PB);
    const msg10 = { id: nextId(), content: 'x', components: [{ components: [{ customId: 'fatk:str' }] }, { components: [{ customId: `fdrp:${PB}` }] }] };
    msg10.edit = async (o) => { msg10.edited = o; return msg10; };
    const rpS10 = await submit(modalOf(rpP10), PB, chP, { action: 'staggers back', speech: 'Is that all?' }, { message: msg10, fromMessage: true });
    const f10d = fightP();
    ok('players alone: Reroll and Keep ride the attack’s prompt and the defence’s reply, and nothing lands while a roll is open; a player’s Resolve keeps their own roll only; a kept roll stands; one reroll a roll; with nothing open Resolve lands it',
      idsIn(a10).includes('frr') && idsIn(a10).includes('fkeep') && idsIn(a10).includes('fdef:str')
        && new RegExp(`Nothing lands yet — <@${PA}> and <@${PB}> may 🔁 \\*\\*Reroll\\*\\* or ✅ \\*\\*Keep\\*\\*`).test(saidOf(d10))
        && ['fresolve', 'frr', 'fkeep'].every(i => idsIn(d10).includes(i))
        && new RegExp(`✅ \\*\\*${NPB}\\*\\* keeps the roll\\.`).test(saidOf(early10)) && new RegExp(`Nothing lands yet — <@${PA}> may`).test(saidOf(early10))
        && f10a.phase === 'defend' && pend10a.dk === 1 && !pend10a.ak
        && /That roll was kept — it stands/.test(saidOf(rrKept10)) && /not yours to keep/.test(saidOf(notMine10)) && charP(PB).rerolls_current === 1
        && /rerolls \*\(reroll\)\* — attack with STR!/.test(saidOf(rr10)) && /Use `\/fight resolve` to resolve this exchange/.test(saidOf(rr10)) && !/GM’s to press/.test(saidOf(rr10))
        && idsIn(rr10).includes('fresolve') && !idsIn(rr10).includes('frr')
        && charP(PA).rerolls_current === 1 && f10b.atk_roll === 22 && f10b.atk_rerolled === 1 && f10b.phase === 'defend'
        && /already rerolled this attack/.test(saidOf(again10)) && /No roll here is waiting/.test(saidOf(keepNone10))
        && new RegExp(`hits \\*\\*${NPB}\\*\\* for \\*\\*1\\*\\* damage`).test(saidOf(res10)) && hpP(PB) === hpB10 - 1 && f10c.phase === 'attack' && f10c.turn_index === 1 && !f10c.pend,
      `${idsIn(a10).join(',')} · ${flat1(saidOf(d10)).slice(-160)} ${idsIn(d10).join(',')} · ${flat1(saidOf(early10))} · ${f10a.phase} ${JSON.stringify(pend10a)} · ${flat1(saidOf(rrKept10))} · ${flat1(saidOf(notMine10)).slice(0, 80)} · ${flat1(saidOf(rr10)).slice(0, 260)} ${idsIn(rr10).join(',')} · ${charP(PA).rerolls_current} ${f10b.atk_roll}/${f10b.atk_rerolled} · ${flat1(saidOf(again10))} · ${flat1(saidOf(keepNone10))} · ${flat1(saidOf(res10)).slice(0, 300)} ${hpP(PB)}/${hpB10} @${f10c.turn_index}/${f10c.phase} ${f10c.pend}`);
    ok('under the outcome the one the blow was aimed at is offered 🎭: the button is theirs alone, its form’s words are said aloud and the button goes; nothing in the fight moves',
      new RegExp(`-# 🎭 \\*\\*${NPB}\\*\\* may say how they take it — the fight does not wait\\.`).test(saidOf(res10)) && idsIn(res10).includes(`fdrp:${PB}`)
        && saidOf(res10).indexOf('may say how they take it') < saidOf(res10).indexOf('turn to attack!')
        && /belongs to whoever the blow was aimed at/.test(saidOf(rpWrong10)) && /^frp:/.test(modalOf(rpP10) || '')
        && new RegExp(`🎭 \\*\\*${NPB}\\*\\*`).test(saidOf(rpS10)) && /staggers back/.test(saidOf(rpS10)) && /Is that all\?/.test(saidOf(rpS10))
        && msg10.edited?.components?.length === 1
        && f10d.phase === 'attack' && f10d.turn_index === 1 && f10d.last_at === f10c.last_at,
      `${flat1(saidOf(res10)).slice(-330)} · ${idsIn(res10).join(',')} · ${flat1(saidOf(rpWrong10))} · ${modalOf(rpP10)} · ${flat1(saidOf(rpS10))} · ${JSON.stringify(msg10.edited || null).slice(0, 120)} · @${f10d.turn_index}/${f10d.phase}`);

    // 11 · a fight with NPCs, run by hand: a player cannot Resolve, throw an
    // NPC's roll again or keep it; a GM's 🔁 with no roll of their own is the
    // NPC's, on the NPC's own tokens; /fight rr npc: and /fight keep npc:;
    // two NPC rolls open asks whose; a GM's Keep takes the NPCs' rolls
    tok(PA, 0); tok(PB, 0);
    dbHandle.prepare("UPDATE npcs SET rerolls_current=NULL, hp_current=6 WHERE guild_id='G1' AND name IN ('Pfoe','Pgob','Pally')").run();
    armP([PA, 'npc:Pfoe', 'npc:Pgob'], { rr_state: { 'npc:Pfoe': 2, 'npc:Pgob': 1 } });
    const a11 = await withDice([12], () => asPl(PA, { commandName: 'fight', options: { _sub: 'atk', stat: 'str', target_npc: 'Pfoe', flavour: 'a cut' } }));   // 16
    n0 = sent.length;
    const d11 = await withDice([3], () => asGm({ commandName: 'fight', options: { _sub: 'def', stat: 'dex', npc: 'Pfoe', flavour: 'ducks' } }));   // 5
    const wait11 = newIn('CP1', n0);
    const plRes11 = await press('fresolve', PA);
    const plRr11 = await press('frr', PA);
    const plKeep11 = await press('fkeep', PA);
    const plNpc11 = await asPl(PA, { commandName: 'fight', options: { _sub: 'rr', npc: 'Pfoe' } });
    const gmRr11 = await withDice([15], () => press('frr', 'U1'));   // 17
    const f11a = fightP(), npcTok11 = npcP('Pfoe').rerolls_current;
    const gmRr11b = await asGm({ commandName: 'fight', options: { _sub: 'rr', npc: 'Pfoe' } });
    const gmRes11 = await asGm({ commandName: 'fight', options: { _sub: 'resolve' } });
    const f11b = fightP(), hpF11 = hpP('npc:Pfoe');
    // Pfoe's turn: its attack is open on its last token; the player answers; the GM keeps it by name
    const na11 = await withDice([9], () => asGm({ commandName: 'fight', options: { _sub: 'atk', npc: 'Pfoe', stat: 'str', target: PA, flavour: 'claws' } }));   // 12
    n0 = sent.length;
    const pd11 = await withDice([10], () => asPl(PA, { commandName: 'fight', options: { _sub: 'def', stat: 'dex', flavour: 'sidesteps' } }));   // 13
    const keepN11 = await asGm({ commandName: 'fight', options: { _sub: 'keep', npc: 'Pfoe' } });
    const pend11 = pendP();
    await asGm({ commandName: 'fight', options: { _sub: 'resolve' } });
    // Pgob's turn, on Pfoe: both rolls are NPCs' and both are open
    setP({ rr_state: { 'npc:Pfoe': 1, 'npc:Pgob': 1 } });
    await withDice([10], () => asGm({ commandName: 'fight', options: { _sub: 'atk', npc: 'Pgob', stat: 'str', target_npc: 'Pfoe', flavour: 'bites' } }));
    await withDice([10], () => asGm({ commandName: 'fight', options: { _sub: 'def', stat: 'dex', npc: 'Pfoe', flavour: 'ducks' } }));
    const ask11 = await press('frr', 'U1');
    const pick11 = await withDice([16], () => press('frrn:def', 'U1'));
    const f11c = fightP();
    const gmKeep11 = await press('fkeep', 'U1');
    const pend11c = pendP();
    ok('a fight with NPCs, by hand: Resolve is the GM’s — a player’s is refused, and so are an NPC’s Reroll and Keep; a GM’s 🔁 with no roll of their own throws the NPC’s again on the NPC’s own tokens, once; /fight rr npc: and /fight keep npc: name it; two NPC rolls open ask whose; a GM’s Keep takes the NPCs’',
      !idsIn(a11).includes('frr') && wait11.some(m => /Nothing lands yet — \*\*Pfoe 🎭\*\* \(a GM's press\) may/.test(m.content) && ['fresolve', 'frr', 'fkeep'].every(i => idsOf(m).includes(i)))
        && /Resolve\*\* is the GM’s to press/.test(saidOf(plRes11)) && /No rerolls remaining/.test(saidOf(plRr11)) && /not yours to keep/.test(saidOf(plKeep11)) && /Only GMs reroll for an NPC/.test(saidOf(plNpc11))
        && /\*\*Pfoe 🎭\*\* rerolls \*\(reroll\)\* — defence! \(1 left\)/.test(saidOf(gmRr11)) && /In a fight with NPCs it is the GM’s to press/.test(saidOf(gmRr11))
        && f11a.def_roll === 17 && f11a.def_rerolled === 1 && JSON.parse(f11a.rr_state)['npc:Pfoe'] === 1 && npcTok11 === 1
        && /\*\*Pfoe\*\* has already rerolled this defence/.test(saidOf(gmRr11b))
        && f11b.phase === 'attack' && f11b.turn_index === 1 && hpF11 === 10
        && idsIn(na11).concat(newIn('CP1', 0).slice(-6).flatMap(m => idsOf(m))).includes('frr')
        && /Nothing lands yet — \*\*Pfoe 🎭\*\* \(a GM's press\) may/.test(saidOf(pd11))
        && /✅ \*\*Pfoe 🎭\*\* keeps the roll\./.test(saidOf(keepN11)) && /Use `\/fight resolve`/.test(saidOf(keepN11)) && pend11.ak === 1
        && /Whose roll is thrown again\?/.test(saidOf(ask11)) && idsIn(ask11).includes('frrn:atk') && idsIn(ask11).includes('frrn:def')
        && /\*\*Pfoe 🎭\*\* rerolls \*\(reroll\)\* — defence! \(0 left\)/.test(saidOf(pick11)) && /Nothing lands yet — \*\*Pgob 🎭\*\*/.test(saidOf(pick11)) && f11c.def_rerolled === 1 && f11c.phase === 'defend'
        && /✅ \*\*Pgob 🎭\*\* keeps the roll\./.test(saidOf(gmKeep11)) && pend11c.ak === 1,
      `${idsIn(a11).join(',')} · ${wait11.map(m => flat1(m.content).slice(0, 110) + ' ' + idsOf(m).join(',')).join(' | ')} · ${flat1(saidOf(plRes11))} · ${flat1(saidOf(plRr11))} · ${flat1(saidOf(plKeep11)).slice(0, 60)} · ${flat1(saidOf(plNpc11))} · ${flat1(saidOf(gmRr11)).slice(0, 260)} · ${f11a.def_roll}/${f11a.def_rerolled} ${f11a.rr_state} ${npcTok11} · ${flat1(saidOf(gmRr11b))} · @${f11b.turn_index}/${f11b.phase} ${hpF11} · ${flat1(saidOf(pd11)).slice(-150)} · ${flat1(saidOf(keepN11)).slice(0, 200)} ${JSON.stringify(pend11)} · ${flat1(saidOf(ask11))} ${idsIn(ask11).join(',')} · ${flat1(saidOf(pick11)).slice(0, 240)} · ${flat1(saidOf(gmKeep11)).slice(0, 160)} ${JSON.stringify(pend11c)}`);

    // 12 · the moves that settle themselves wait too: a save, a deflection,
    // a disarm, an escape and a kept hold of 1 stand until thrown again or
    // kept — and each can be thrown again, which the old flow never allowed
    tok(PA, 6); tok(PB, 6);
    armP([PA, PB]);
    const g12 = await withDice([12], () => act(PA, { action: 'grapple', target: PB, flavour: 'a grab' }));   // 16
    const s12 = await withDice([3], () => act(PB, { action: 'save' }));   // 7
    const f12a = fightP();
    const s12b = await withDice([19], () => press('frr', PB));   // 23
    const s12c = await press('fkeep', PA);
    const f12b = fightP();
    // a deflection thrown again
    dbHandle.prepare("UPDATE characters SET weapon1='Longsword', weapon2='Kite shield' WHERE guild_id='G1' AND user_id=?").run(PA);
    armP(['npc:Pfoe', PA]);
    await withDice([8], () => asGm({ commandName: 'fight', options: { _sub: 'atk', npc: 'Pfoe', stat: 'str', target: PA, flavour: 'claws' } }));   // 11
    const df12 = await withDice([10], () => act(PA, { action: 'deflect' }));   // 14
    const f12c = fightP(), pend12c = pendP();
    const df12b = await withDice([2], () => press('frr', PA));   // 6: beaten aside
    const f12d = fightP(), hpA12 = hpP(PA);
    // a disarm on your own turn thrown again into a 20
    dbHandle.prepare("UPDATE characters SET dex=4 WHERE guild_id='G1' AND user_id=?").run(PA);
    armP([PA, 'npc:Pfoe']);
    const x12 = await withDice([9, 15], () => act(PA, { action: 'disarm', target_npc: 'Pfoe', flavour: 'a twist' }));
    const f12e = fightP();
    const x12b = await withDice([20], () => press('frr', PA));
    const f12f = fightP(), fx12 = JSON.parse(f12f.effect_state || '{}'), hpF12 = hpP('npc:Pfoe');
    dbHandle.prepare("UPDATE characters SET dex=3 WHERE guild_id='G1' AND user_id=?").run(PA);
    // an escape on your own turn, thrown again
    armP([PA, PB], { grapples: { [PA]: PB } });
    const e12 = await withDice([10, 5], () => act(PA, { action: 'escape', flavour: 'twists' }));
    const f12g = fightP();
    const e12b = await withDice([17], () => press('frr', PA));
    const f12h = fightP();
    // a kept hold of 1: waits on the grappler; kept, it slips; thrown again, it holds and the captive answers
    armP([PA, PB], { grapples: { [PB]: PA } });
    const m12P = await press('fact:maintain', PA);
    const m12 = await withDice([1], () => submit(modalOf(m12P), PA));
    const f12i = fightP();
    const stay12 = await act(PB, { action: 'stay' });
    const m12k = await press('fkeep', PA);
    const f12j = fightP();
    armP([PA, PB], { grapples: { [PB]: PA } });
    const m12P2 = await press('fact:maintain', PA);
    await withDice([1], () => submit(modalOf(m12P2), PA));
    const m12r = await withDice([12], () => press('frr', PA));   // 16
    const f12k = fightP();
    ok('a save waits like any roll: thrown again by the one who made it, landed once the grab is kept; a deflection thrown again lands as the new roll says',
      idsIn(g12).includes('fsave') && idsIn(g12).includes('frr') && idsIn(g12).includes('fkeep')
        && new RegExp(`Nothing lands yet — <@${PA}> and <@${PB}> may`).test(saidOf(s12)) && f12a.phase === 'defend' && f12a.def_roll === 7 && f12a.atk_kind === 'grapple'
        && /rerolls \*\(reroll\)\* — the save with STR!/.test(saidOf(s12b)) && new RegExp(`Nothing lands yet — <@${PA}> may`).test(saidOf(s12b)) && !idsIn(s12b).includes('fresolve')
        && new RegExp(`✅ \\*\\*${NPA}\\*\\* keeps the roll\\.`).test(saidOf(s12c)) && /Grapple Resolved/.test(saidOf(s12c)) && /slips the hold/.test(saidOf(s12c))
        && f12b.phase === 'attack' && f12b.turn_index === 1 && !JSON.parse(f12b.grapples || '{}')[PB]
        && new RegExp(`Nothing lands yet — <@${PA}> may`).test(saidOf(df12)) && f12c.def_roll === 14 && pend12c.ans === 'deflect' && f12c.phase === 'defend'
        && /rerolls \*\(reroll\)\* — the deflection with STR!/.test(saidOf(df12b)) && /The shield is beaten aside/.test(saidOf(df12b)) && /\*\(reroll\)\* vs atk \*\*11\*\*/.test(saidOf(df12b))
        && f12d.phase === 'attack' && hpA12 === 9,
      `${idsIn(g12).join(',')} · ${flat1(saidOf(s12)).slice(-170)} @${f12a.phase}/${f12a.def_roll} · ${flat1(saidOf(s12b)).slice(0, 220)} · ${flat1(saidOf(s12c)).slice(0, 330)} @${f12b.turn_index}/${f12b.phase} ${f12b.grapples} · ${flat1(saidOf(df12)).slice(-170)} ${f12c.def_roll} ${JSON.stringify(pend12c)} · ${flat1(saidOf(df12b)).slice(0, 460)} · ${f12d.phase} ${hpA12}`);
    ok('a disarm and an escape on your own turn wait on their maker and can be thrown again — the bot’s grip and hold stand; a kept hold of 1 waits on the grappler: kept, it slips; thrown again, the captive answers',
      new RegExp(`Nothing lands yet — <@${PA}> may`).test(saidOf(x12)) && f12e.atk_kind === 'disarm' && f12e.phase === 'defend' && f12e.atk_roll === 13 && f12e.def_roll === 18
        && /rerolls \*\(reroll\)\* — the disarm with DEX!/.test(saidOf(x12b)) && new RegExp(`A natural 20 — \\*\\*${NPA}\\*\\* tears the weapon from \\*\\*Pfoe 🎭\\*\\*'s grip`).test(saidOf(x12b))
        && f12f.phase === 'attack' && f12f.turn_index === 1 && fx12['npc:Pfoe']?.disarmed === true && fx12[PA]?.fooled === true && hpF12 === 9
        && new RegExp(`Nothing lands yet — <@${PA}> may`).test(saidOf(e12)) && f12g.atk_kind === 'escape' && f12g.phase === 'defend' && f12g.def_roll === 14 && f12g.atk_roll === 9
        && /rerolls \*\(reroll\)\* — the escape with STR!/.test(saidOf(e12b)) && /breaks free/i.test(saidOf(e12b)) && !JSON.parse(f12h.grapples || '{}')[PA] && f12h.phase === 'attack' && f12h.turn_index === 1
        && /A natural 1 — the grip slips, unless it is thrown again/.test(saidOf(m12)) && new RegExp(`Nothing lands yet — <@${PA}> may`).test(saidOf(m12)) && !idsIn(m12).includes('fbreak')
        && f12i.phase === 'defend' && f12i.atk_kind === 'hold' && f12i.atk_nat === 1 && !!JSON.parse(f12i.grapples || '{}')[PB]
        && /slipping|thrown again/.test(saidOf(stay12))
        && new RegExp(`✅ \\*\\*${NPA}\\*\\* keeps the roll\\.`).test(saidOf(m12k)) && /the grip slips/.test(saidOf(m12k)) && !JSON.parse(f12j.grapples || '{}')[PB] && f12j.phase === 'attack' && f12j.turn_index === 1
        && /rerolls \*\(reroll\)\* — the hold with STR!/.test(saidOf(m12r)) && /answers — 🔓 Break free or ⛓️ Stay/.test(saidOf(m12r)) && f12k.phase === 'defend' && f12k.atk_roll === 16 && !!JSON.parse(f12k.grapples || '{}')[PB],
      `${flat1(saidOf(x12)).slice(-220)} ${f12e.atk_kind}/${f12e.atk_roll}/${f12e.def_roll} · ${flat1(saidOf(x12b)).slice(0, 420)} @${f12f.turn_index}/${f12f.phase} ${JSON.stringify(fx12)} ${hpF12} · ${flat1(saidOf(e12)).slice(-220)} ${f12g.atk_kind}/${f12g.atk_roll}/${f12g.def_roll} · ${flat1(saidOf(e12b)).slice(0, 420)} ${f12h.grapples} @${f12h.turn_index} · ${flat1(saidOf(m12)).slice(-240)} ${idsIn(m12).join(',')} · ${f12i.phase}/${f12i.atk_kind}/${f12i.atk_nat} · ${flat1(saidOf(stay12))} · ${flat1(saidOf(m12k)).slice(0, 300)} ${f12j.grapples} · ${flat1(saidOf(m12r)).slice(0, 260)} ${f12k.phase}/${f12k.atk_roll}`);

    // 13 · on the auto-pilot: the NPC's answer comes at once and then the
    // player's roll waits on them; kept, the bot lands it and plays on; its
    // strike on a player with a token waits on their Keep and no Resolve;
    // with no token it lands as it always did
    const realTO13 = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...a) => setImmediate(() => fn(...a));
    const many = async (n = 12) => { for (let i = 0; i < n; i++) await settle(); };
    tok(PA, 2); tok(PB, 0);
    armP([PA, 'npc:Pfoe'], { auto_npc: 1 });
    n0 = sent.length;
    const a13 = await withDice([10, 5], async () => { const r = await asPl(PA, { commandName: 'fight', options: { _sub: 'atk', stat: 'str', target_npc: 'Pfoe', flavour: 'a cut' } }); await many(); return r; });   // 14; Pfoe defends on a 5
    const f13a = fightP(), new13a = newIn('CP1', n0);
    n0 = sent.length;
    const k13 = await withDice([10, 12], async () => { const r = await press('fkeep', PA); await many(); return r; });   // lands; Pfoe: pick, strike
    const f13b = fightP(), new13b = newIn('CP1', n0), hpF13 = hpP('npc:Pfoe');
    const d13 = await withDice([15], async () => { const r = await asPl(PA, { commandName: 'fight', options: { _sub: 'def', stat: 'dex', flavour: 'sidesteps' } }); await many(); return r; });   // 18
    const f13c = fightP();
    const plRes13 = await press('fresolve', PA);
    n0 = sent.length;
    const k13b = await withDice([], async () => { const r = await press('fkeep', PA); await many(); return r; });
    const f13d = fightP(), new13d = newIn('CP1', n0);
    // no token: nothing waits
    tok(PA, 0);
    armP([PA, 'npc:Pfoe'], { auto_npc: 1 });
    n0 = sent.length;
    await withDice([10, 5, 10, 12], async () => { const r = await asPl(PA, { commandName: 'fight', options: { _sub: 'atk', stat: 'str', target_npc: 'Pfoe', flavour: 'a cut' } }); await many(); return r; });
    const f13e = fightP(), hpF13e = hpP('npc:Pfoe');
    const d13z = await withDice([15], async () => { const r = await asPl(PA, { commandName: 'fight', options: { _sub: 'def', stat: 'dex', flavour: 'sidesteps' } }); await many(); return r; });
    const f13f = fightP(), text13z = `${saidOf(d13z)}\n${textOf(newIn('CP1', n0))}`;
    globalThis.setTimeout = realTO13;
    ok('on the auto-pilot the NPC answers at once and the player’s roll then waits on them: kept, the bot lands it and plays on; the NPC’s strike waits on the player’s Keep, never a Resolve; with no token in hand nothing waits',
      f13a.phase === 'defend' && f13a.def_roll != null && f13a.current_target === 'npc:Pfoe'
        && new13a.some(m => new RegExp(`Nothing lands yet — <@${PA}> may`).test(m.content) && idsOf(m).includes('frr') && idsOf(m).includes('fkeep') && !idsOf(m).includes('fresolve'))
        && new RegExp(`✅ \\*\\*${NPA}\\*\\* keeps the roll\\.`).test(saidOf(k13)) && hpF13 === 9
        && new13b.some(m => new RegExp(`hits \\*\\*Pfoe 🎭\\*\\* for \\*\\*1\\*\\* damage`).test(m.content)) && !new13b.some(m => idsOf(m).includes('fdrp:npc:Pfoe'))
        && new13b.some(m => /press a stat to defend, or `\/fight def`\./.test(m.content)) && !new13b.some(m => /then `\/fight resolve`/.test(m.content))
        && f13b.phase === 'defend' && f13b.current_target === PA && f13b.turn_index === 1
        && new RegExp(`Nothing lands yet — <@${PA}> may`).test(saidOf(d13)) && idsIn(d13).includes('fkeep') && !idsIn(d13).includes('fresolve') && f13c.phase === 'defend'
        && /Resolve\*\* is the GM’s to press/.test(saidOf(plRes13))
        && f13d.phase === 'attack' && f13d.turn_index === 0 && new13d.some(m => /turn to attack!/.test(m.content) && idsOf(m).includes(`fdrp:${PA}`)) && charP(PA).rerolls_current === 0
        && f13e.phase === 'defend' && f13e.current_target === PA && hpF13e === 9 && f13f.phase === 'attack' && f13f.turn_index === 0
        && !/Nothing lands yet/.test(text13z) && !/fight resolve/.test(saidOf(d13z)),
      `${f13a.phase}/${f13a.def_roll}/${f13a.current_target} · ${new13a.map(m => flat1(m.content).slice(0, 90) + ' [' + idsOf(m).join(',') + ']').join(' | ')} ·· ${flat1(saidOf(k13))} hp ${hpF13} · ${new13b.map(m => flat1(m.content).slice(0, 130) + ' [' + idsOf(m).join(',') + ']').join(' | ')} · @${f13b.turn_index}/${f13b.phase}→${f13b.current_target} ·· ${flat1(saidOf(d13)).slice(-130)} [${idsIn(d13).join(',')}] ${f13c.phase} · ${flat1(saidOf(plRes13))} ·· @${f13d.turn_index}/${f13d.phase} ${new13d.map(m => flat1(m.content).slice(0, 120) + ' [' + idsOf(m).join(',') + ']').join(' | ')} ·· ${f13e.phase}→${f13e.current_target} ${hpF13e} · @${f13f.turn_index}/${f13f.phase} · ${flat1(text13z).slice(0, 300)}`);

    // 14 · the clock: a roll left open is reminded with its two buttons and
    // then kept — the exchange resolves as it stands, no token spent; a
    // Resolve that is the GM's is asked of the GMs
    tok(PA, 2); tok(PB, 0);
    armP([PA, PB]);
    await withDice([10], () => asPl(PA, { commandName: 'fight', options: { _sub: 'atk', stat: 'str', target: PB, flavour: 'a cut' } }));   // 14
    await withDice([5], () => asPl(PB, { commandName: 'fight', options: { _sub: 'def', stat: 'dex', flavour: 'a parry' } }));   // 8
    quietP(11); n0 = sent.length; await tickAllP(); await settle();
    const remind14 = newIn('CP1', n0);
    quietP(16); n0 = sent.length; await tickAllP(); await settle();
    const out14 = textOf(newIn('CP1', n0)), f14 = fightP();
    tok(PA, 0);
    armP([PA, 'npc:Pfoe']);
    await withDice([10], () => asPl(PA, { commandName: 'fight', options: { _sub: 'atk', stat: 'str', target_npc: 'Pfoe', flavour: 'a cut' } }));
    await withDice([5], () => asGm({ commandName: 'fight', options: { _sub: 'def', stat: 'dex', npc: 'Pfoe', flavour: 'ducks' } }));
    quietP(11); n0 = sent.length; await tickAllP(); await settle();
    const remind14b = newIn('CP1', n0);
    ok('the turn clock treats silence as a Keep: an open roll is reminded with Reroll and Keep, then kept, and the exchange resolves as it stands with no token spent; a Resolve that is the GM’s is asked of a GM',
      remind14.some(m => new RegExp(`minutes quiet — \\*\\*${NPA}\\*\\* may still 🔁 Reroll or ✅ Keep their roll\\.`).test(m.content) && /it is kept, and the exchange resolves as it stands/.test(m.content)
          && idsOf(m).includes('frr') && idsOf(m).includes('fkeep') && !idsOf(m).includes('fclock:hold'))
        && /the rolls are kept, and the exchange resolves as it stands/.test(out14) && new RegExp(`hits \\*\\*${NPB}\\*\\* for \\*\\*1\\*\\* damage`).test(out14)
        && f14.phase === 'attack' && f14.turn_index === 1 && charP(PA).rerolls_current === 0
        && remind14b.some(m => /\*\*Pfoe 🎭\*\* has an exchange waiting on a GM’s ⚖️ Resolve\./.test(m.content) && idsOf(m).includes('fresolve')),
      `${remind14.map(m => flat1(m.content).slice(0, 220) + ' [' + idsOf(m).join(',') + ']').join(' | ')} ·· ${flat1(out14).slice(0, 400)} @${f14.turn_index}/${f14.phase} ·· ${remind14b.map(m => flat1(m.content).slice(0, 200) + ' [' + idsOf(m).join(',') + ']').join(' | ')}`);

    // 15 · the reaction is a GM's for an NPC; the last blow of a fight carries
    // it on the end card
    tok(PA, 0); tok(PB, 0);
    armP([PA, 'npc:Pfoe']);
    await withDice([15], () => asPl(PA, { commandName: 'fight', options: { _sub: 'atk', stat: 'str', target_npc: 'Pfoe', flavour: 'a cut' } }));
    await withDice([3], () => asGm({ commandName: 'fight', options: { _sub: 'def', stat: 'dex', npc: 'Pfoe', flavour: 'ducks' } }));
    const res15 = await asGm({ commandName: 'fight', options: { _sub: 'resolve' } });
    const plRp15 = await press('fdrp:npc:Pfoe', PA);
    const gmRp15 = await press('fdrp:npc:Pfoe', 'U1');
    const gmRpS15 = await submit(modalOf(gmRp15), 'U1', chP, { action: 'snarls', speech: '' });
    armP([PA, PB], { hp_state: { [PA]: 10, [PB]: 1 } });
    dbHandle.prepare("UPDATE characters SET hp_current=1 WHERE guild_id='G1' AND user_id=?").run(PB);
    await withDice([15], () => asPl(PA, { commandName: 'fight', options: { _sub: 'atk', stat: 'str', target: PB, flavour: 'the last cut' } }));
    await withDice([2], () => asPl(PB, { commandName: 'fight', options: { _sub: 'def', stat: 'dex', flavour: 'too slow' } }));
    n0 = sent.length;
    const end15 = await asPl(PA, { commandName: 'fight', options: { _sub: 'resolve' } });
    await settle();
    const endMsgs15 = newIn('CP1', n0), f15 = fightP();
    dbHandle.prepare("UPDATE characters SET hp_current=10, died_at=NULL WHERE guild_id='G1' AND user_id=?").run(PB);
    ok('an NPC’s reaction is a GM’s to give, in the NPC’s name; the last blow of a fight carries the button on the end card',
      /A GM may say how \*\*Pfoe\*\* takes it — the fight does not wait\./.test(saidOf(res15)) && idsIn(res15).includes('fdrp:npc:Pfoe')
        && /a GM’s to answer/.test(saidOf(plRp15)) && /^frp:/.test(modalOf(gmRp15) || '')
        && /🎭 \*\*Pfoe 🎭\*\*/.test(saidOf(gmRpS15)) && /snarls/.test(saidOf(gmRpS15))
        && f15.state === 'idle' && endMsgs15.some(m => idsOf(m).includes(`fdrp:${PB}`) && new RegExp(`\\*\\*${NPB}\\*\\* may say how they take it`).test(m.content)),
      `${flat1(saidOf(res15)).slice(-300)} [${idsIn(res15).join(',')}] · ${flat1(saidOf(plRp15))} · ${modalOf(gmRp15)} · ${flat1(saidOf(gmRpS15))} ·· ${f15.state} ${flat1(saidOf(end15)).slice(0, 200)} | ${endMsgs15.map(m => flat1(m.content).slice(-260) + ' [' + idsOf(m).join(',') + ']').join(' | ')}`);

    // 16 · whoever starts the roll wins twenty against twenty: the disarmer
    // over the grip, the grappler's kept hold over the break, the captive's
    // own escape over the hold; the grip's own naturals count after the
    // disarmer's
    tok(PA, 0); tok(PB, 0);
    dbHandle.prepare("UPDATE characters SET dex=4 WHERE guild_id='G1' AND user_id=?").run(PA);
    armP([PA, 'npc:Pfoe']);
    const x16a = await withDice([20, 20], () => act(PA, { action: 'disarm', target_npc: 'Pfoe', flavour: 'a twist' }));
    const fx16a = JSON.parse(fightP().effect_state || '{}');
    armP([PA, 'npc:Pfoe']);
    const x16b = await withDice([15, 20], () => act(PA, { action: 'disarm', target_npc: 'Pfoe', flavour: 'a twist' }));   // 19 against a grip of 20
    const fx16b = JSON.parse(fightP().effect_state || '{}');
    armP([PA, 'npc:Pfoe']);
    const x16c = await withDice([2, 1], () => act(PA, { action: 'disarm', target_npc: 'Pfoe', flavour: 'a twist' }));   // 6 against a grip of 1
    const fx16c = JSON.parse(fightP().effect_state || '{}');
    dbHandle.prepare("UPDATE characters SET dex=3 WHERE guild_id='G1' AND user_id=?").run(PA);
    armP([PA, PB], { grapples: { [PB]: PA } });
    const m16P = await press('fact:maintain', PA);
    await withDice([20], () => submit(modalOf(m16P), PA));
    const b16 = await withDice([20], () => act(PB, { action: 'escape', flavour: 'heaves' }));
    const f16 = fightP(), hpB16 = hpP(PB);
    armP([PA, PB], { grapples: { [PA]: PB } });
    const e16 = await withDice([20, 20], () => act(PA, { action: 'escape', flavour: 'heaves' }));
    const f16e = fightP();
    ok('twenty meets twenty goes to whoever started the roll: the disarmer takes the weapon, a kept hold of 20 holds against a break of 20, a captive’s own escape of 20 breaks a hold of 20; a grip of 20 holds and a grip of 1 loses it whatever the totals',
      /Twenty meets twenty\*\* — the disarm was theirs to start, and it takes the weapon/.test(saidOf(x16a)) && fx16a['npc:Pfoe']?.disarmed === true
        && /A natural 20 on the grip — \*\*Pfoe 🎭\*\* keeps hold whatever the totals/.test(saidOf(x16b)) && !fx16b['npc:Pfoe']?.disarmed
        && /A natural 1 on the grip — the weapon goes whatever the totals/.test(saidOf(x16c)) && fx16c['npc:Pfoe']?.disarmed === true
        && new RegExp(`Twenty meets twenty\\*\\* — the hold was \\*\\*${NPA}\\*\\*'s to start, and it holds`).test(saidOf(b16)) && JSON.parse(f16.grapples || '{}')[PB] === PA && hpB16 === 9
        && /A natural 20 — \*\*user\d+\*\* bursts free/.test(saidOf(e16)) && !JSON.parse(f16e.grapples || '{}')[PA],
      `${flat1(saidOf(x16a)).slice(-420)} ${JSON.stringify(fx16a)} ·· ${flat1(saidOf(x16b)).slice(-300)} ${JSON.stringify(fx16b)} ·· ${flat1(saidOf(x16c)).slice(-300)} ${JSON.stringify(fx16c)} ·· ${flat1(saidOf(b16)).slice(0, 520)} ${f16.grapples} ${hpB16} ·· ${flat1(saidOf(e16)).slice(0, 420)} ${f16e.grapples}`);

    // ── stage 4: every move is an NPC's too — by a GM's hand, and the auto-pilot's ──
    dbHandle.prepare("INSERT OR REPLACE INTO npcs (guild_id, name, str, con, dex, wis, lck, hp_current, weapon1, weapon2) VALUES ('G1', 'Pknight', 5, 3, 5, 5, 0, 10, 'Longsword', 'Tower shield')").run();
    const fxP = (id, cid = 'CP1') => JSON.parse(fightP(cid)?.effect_state || '{}')[id] || {};
    const heldP = (id, cid = 'CP1') => JSON.parse(fightP(cid)?.grapples || '{}')[id] || null;
    const actGm = (o) => asGm({ commandName: 'fight', options: { _sub: 'act', ...o } });

    // 17 · a GM makes the moves as an NPC, typed: a disarm on its own turn
    // goes for a player's weapon; a deflection turns a player's blow into
    // another player; a disarm and a grab answer a strike; the hold is kept
    // by name; a player cannot use npc:
    tok(PA, 0); tok(PB, 0);
    armP(['npc:Pknight', PA]);
    const plNpc17 = await act(PA, { action: 'disarm', npc: 'Pknight', target: PA });
    const x17 = await withDice([15, 5], () => actGm({ action: 'disarm', npc: 'Pknight', target: PA, flavour: 'hooks the hilt' }));   // 20 against a grip of 9
    const f17a = fightP(), fx17a = fxP(PA), text17a = `${saidOf(x17)}\n${textOf(newIn('CP1', n0))}`;
    armP([PA, 'npc:Pknight', PB]);
    await withDice([8], () => asPl(PA, { commandName: 'fight', options: { _sub: 'atk', stat: 'str', target_npc: 'Pknight', flavour: 'a cut' } }));   // 12
    n0 = sent.length;
    const df17 = await withDice([15], () => actGm({ action: 'deflect', npc: 'Pknight', target: PB, flavour: 'shield up' }));   // 20
    const text17b = textOf(newIn('CP1', n0)), hpB17 = hpP(PB), fx17b = fxP(PA), f17b = fightP();
    armP([PA, 'npc:Pknight']);
    await withDice([8], () => asPl(PA, { commandName: 'fight', options: { _sub: 'atk', stat: 'str', target_npc: 'Pknight', flavour: 'a cut' } }));
    n0 = sent.length;
    await withDice([15], () => actGm({ action: 'disarm', npc: 'Pknight', flavour: 'a twist' }));
    const text17c = textOf(newIn('CP1', n0)), fx17c = fxP(PA);
    armP([PA, 'npc:Pknight']);
    await withDice([8], () => asPl(PA, { commandName: 'fight', options: { _sub: 'atk', stat: 'str', target_npc: 'Pknight', flavour: 'a cut' } }));
    n0 = sent.length;
    await withDice([15], () => actGm({ action: 'grapple', npc: 'Pknight', flavour: 'catches the arm' }));
    const text17d = textOf(newIn('CP1', n0)), held17 = heldP(PA), f17d = fightP();
    n0 = sent.length;
    const m17 = await withDice([12], () => actGm({ action: 'maintain', npc: 'Pknight', flavour: 'squeezes' }));   // 17
    const text17e = textOf(newIn('CP1', n0)), f17e = fightP();
    ok('a GM makes every move as an NPC with npc: — a disarm on its own turn goes for a player’s weapon, a deflection turns a player’s blow into another player, a disarm and a grab answer a strike, the hold is kept by name; a player cannot',
      /Only GMs can act as an NPC/.test(saidOf(plNpc17))
        && /\*\*Disarm\*\* — Pknight 🎭 goes for user\d+'s weapon/.test(text17a) && /hooks the hilt/.test(text17a) && new RegExp(`The weapon spins from \\*\\*${NPA}\\*\\*'s grip`).test(text17a)
        && fx17a.disarmed === true && f17a.turn_index === 1 && f17a.phase === 'attack' && /Disarm rolled as \*\*Pknight\*\*/.test(saidOf(x17))
        && /\*\*Deflect\*\* — Pknight 🎭 shields against user\d+/.test(text17b) && new RegExp(`turns the blow aside — and into \\*\\*${NPB}\\*\\* for \\*\\*1\\*\\* damage`).test(text17b) && hpB17 === 9
        && fx17b.disarmed === true && f17b.turn_index === 1 && /Deflected as \*\*Pknight\*\*/.test(saidOf(df17))
        && /\*\*Disarm\*\* — Pknight 🎭 vs user\d+/.test(text17c) && new RegExp(`The blade spins from \\*\\*${NPA}\\*\\*'s grip`).test(text17c) && fx17c.disarmed === true
        && new RegExp(`\\*\\*Pknight 🎭\\*\\* catches the blow and seizes \\*\\*${NPA}\\*\\*`).test(text17d) && held17 === 'npc:Pknight' && f17d.turn_index === 1 && f17d.phase === 'attack'
        && /\*\*Hold\*\* — Pknight 🎭 tightens their grip on user\d+/.test(text17e) && /squeezes/.test(text17e) && /fbreak/.test(text17e) && /Hold rolled as \*\*Pknight\*\*/.test(saidOf(m17))
        && f17e.phase === 'defend' && f17e.atk_kind === 'hold' && f17e.atk_roll === 17 && f17e.current_target === PA,
      `${flat1(saidOf(plNpc17))} · ${flat1(text17a).slice(0, 420)} ${JSON.stringify(fx17a)} @${f17a.turn_index} · ${flat1(text17b).slice(0, 420)} ${hpB17} ${JSON.stringify(fx17b)} @${f17b.turn_index} · ${flat1(text17c).slice(0, 320)} ${JSON.stringify(fx17c)} · ${flat1(text17d).slice(0, 320)} ${held17} @${f17d.turn_index} · ${flat1(text17e).slice(0, 320)} ${f17e.phase}/${f17e.atk_kind}/${f17e.atk_roll}`);

    // 18 · the NPC's card carries the moves as buttons, the GM's alone: its
    // turn, its answer to a strike, its save, its hold; a pick, a form, then
    // the same path the slash walks
    armP(['npc:Pknight', PA]);
    const sk18 = await asGm({ commandName: 'fight', options: { _sub: 'status' } });
    setP({ turn_index: 1 });
    const turn18 = await asGm({ commandName: 'gm', options: { _group: 'override', _sub: 'skip' } });   // PA's turn is skipped: Pknight's comes round
    const turnIds18 = idsIn(turn18).concat(newIn('CP1', 0).slice(-3).flatMap(m => idsOf(m)));
    const plPress18 = await press('fnact:grapple', PA);
    const pick18 = await press('fnact:grapple', 'U1');
    const sel18 = await fire({ channel: chP, isSelect: true, customId: 'fightactn:grapple:U1', values: [PA], userId: 'U1' });
    n0 = sent.length;
    const sub18 = await withDice([14], () => submit(modalOf(sel18), 'U1', chP, { action: 'lunges low', speech: '' }));   // 19
    const text18a = textOf(newIn('CP1', n0)), f18a = fightP();
    // the save a player's grab asks of an NPC, by its button
    armP([PA, 'npc:Pknight']);
    const g18 = await withDice([10], () => act(PA, { action: 'grapple', target_npc: 'Pknight', flavour: 'a grab' }));   // 14
    const savP18 = await press('fnact:save', 'U1');
    n0 = sent.length;
    await withDice([3], () => submit(modalOf(savP18), 'U1', chP, { action: 'strains', speech: '' }));   // 8
    const text18b = textOf(newIn('CP1', n0)), held18 = heldP('npc:Pknight');
    // a strike on the NPC: the prompt carries its answers; Deflect by its button
    armP([PA, 'npc:Pknight']);
    const a18 = await withDice([8], () => asPl(PA, { commandName: 'fight', options: { _sub: 'atk', stat: 'str', target_npc: 'Pknight', flavour: 'a cut' } }));
    const defIds18 = idsIn(a18).concat(newIn('CP1', 0).slice(-2).flatMap(m => idsOf(m)));
    const dfP18 = await press('fnact:deflect', 'U1');
    n0 = sent.length;
    await withDice([18], () => submit(modalOf(dfP18), 'U1', chP, { action: 'shield high', speech: '' }));
    const text18c = textOf(newIn('CP1', n0)), wrong18 = await press('fnact:save', 'U1');
    ok('an NPC’s card carries the moves as 🎭 buttons, a GM’s alone: Grapple, Feint and Disarm on its turn, Deflect, Disarm and Grapple against a strike, Save against a grab; a pick and a form, then the slash path',
      ['fnatk:str', 'fnact:grapple', 'fnact:feint', 'fnact:disarm'].every(i => turnIds18.includes(i))
        && /Only GMs act for an NPC/.test(saidOf(plPress18)) && /fightactn:grapple:U1/.test(allOf(pick18)) && /Pick who \*\*Pknight\*\* grabs/.test(saidOf(pick18)) && /^frp:/.test(modalOf(sel18) || '')
        && /Attempts to grapple user\d+/.test(text18a) && /lunges low/.test(text18a) && /fsave/.test(text18a) && /Grappled as \*\*Pknight\*\*/.test(saidOf(sub18))
        && f18a.phase === 'defend' && f18a.atk_kind === 'grapple' && f18a.current_target === PA && f18a.atk_roll === 19
        && idsIn(g18).includes('fnact:save') && /^frp:/.test(modalOf(savP18) || '') && /Grapple Resolved/.test(text18b) && /strains/.test(text18b) && held18 === PA
        && ['fndef:str', 'fnact:deflect', 'fnact:disarm', 'fnact:grapple'].every(i => defIds18.includes(i))
        && /\*\*Deflect\*\* — Pknight 🎭 shields against user\d+/.test(text18c) && /shield high/.test(text18c) && /turns the blow aside/.test(text18c)
        && /That move answers a strike — nothing is pending on an NPC/.test(saidOf(wrong18)),
      `${turnIds18.join(',')} · ${flat1(saidOf(plPress18))} · ${flat1(allOf(pick18)).slice(0, 200)} · ${modalOf(sel18)} · ${flat1(text18a).slice(0, 300)} ${flat1(saidOf(sub18))} ${f18a.phase}/${f18a.atk_kind}/${f18a.atk_roll} · ${idsIn(g18).join(',')} ${modalOf(savP18)} ${flat1(text18b).slice(0, 260)} ${held18} · ${defIds18.join(',')} · ${flat1(text18c).slice(0, 300)} · ${flat1(saidOf(wrong18))}`);

    // 19 · the auto-pilot reaches for the moves: at 100 in 100 it answers a
    // strike with one and opens its turn with one, by the players' own
    // rules; holding its only foe it keeps the grip rather than stall; at 0
    // it never does
    dbHandle.prepare("UPDATE guild_config SET npc_special=100 WHERE guild_id='G1'").run();
    const realTO19 = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...a) => setImmediate(() => fn(...a));
    armP([PA, 'npc:Pknight'], { auto_npc: 1 });
    n0 = sent.length;
    // PA strikes 12; the answer: yes, the first of its moves (Deflect), 18 → turned, PA disarmed; its turn: yes, the first (Grapple), its only foe, 14
    await withDice([8, 1, 1, 18, 1, 1, 1, 14], async () => { const r = await asPl(PA, { commandName: 'fight', options: { _sub: 'atk', stat: 'str', target_npc: 'Pknight', flavour: 'a cut' } }); await many(); return r; });
    const text19a = textOf(newIn('CP1', n0)), f19a = fightP(), fx19a = fxP(PA);
    // PA fails the save and is held; its disarmed turn goes to the weapon; the grappler has nobody else: it keeps the hold
    await withDice([2], async () => { const r = await act(PA, { action: 'save' }); await many(); return r; });
    const held19 = heldP(PA);
    n0 = sent.length;
    const rt19 = await withDice([1, 12], async () => { const r = await act(PA, { action: 'retrieve', flavour: 'snatches it up' }); await many(); return r; });
    const text19b = textOf(newIn('CP1', n0)), f19b = fightP();
    dbHandle.prepare("UPDATE guild_config SET npc_special=0 WHERE guild_id='G1'").run();
    armP([PA, 'npc:Pknight'], { auto_npc: 1 });
    n0 = sent.length;
    await withDice([8, 5, 10, 12], async () => { const r = await asPl(PA, { commandName: 'fight', options: { _sub: 'atk', stat: 'str', target_npc: 'Pknight', flavour: 'a cut' } }); await many(); return r; });
    const text19c = newIn('CP1', n0).map(m => m.content || '').join('\n'), f19c = fightP();
    globalThis.setTimeout = realTO19;
    ok('the auto-pilot reaches for the moves one time in the server’s figure, through the players’ own rules: it answers a strike with a deflection and opens its turn with a grab; holding its only foe it keeps the grip rather than stall; at 0 it only strikes and defends',
      /\*\*Deflect\*\* — Pknight 🎭 shields against user\d+/.test(text19a) && /turns the blow aside/.test(text19a) && fx19a.disarmed === true
        && /Attempts to grapple user\d+/.test(text19a) && f19a.phase === 'defend' && f19a.atk_kind === 'grapple' && f19a.current_target === PA && orderP()[f19a.turn_index] === 'npc:Pknight'
        && held19 === 'npc:Pknight'
        && /spends the turn retrieving/.test(saidOf(rt19)) && /\*\*Hold\*\* — Pknight 🎭 tightens their grip on user\d+/.test(text19b) && /fbreak/.test(text19b)
        && f19b.phase === 'defend' && f19b.atk_kind === 'hold' && f19b.current_target === PA
        && !/Deflect|grapple|feint|Disarm/i.test(text19c) && /defends with/i.test(text19c) && f19c.phase === 'defend' && f19c.current_target === PA && !f19c.atk_kind,
      `chance ${dbHandle.prepare("SELECT npc_special FROM guild_config WHERE guild_id='G1'").get()?.npc_special} · ${flat1(text19a).slice(0, 700)} ·· ${f19a.phase}/${f19a.atk_kind}→${f19a.current_target} ${JSON.stringify(fx19a)} · ${held19} ·· ${flat1(saidOf(rt19)).slice(0, 160)} | ${flat1(text19b).slice(0, 500)} ${f19b.phase}/${f19b.atk_kind} ·· ${flat1(text19c).slice(0, 400)} ${f19c.phase}/${f19c.atk_kind}`);

    // ── stage 5: /gm effect ──
    const gfxLast = () => dbHandle.prepare("SELECT * FROM gm_effects WHERE guild_id='G1' ORDER BY id DESC LIMIT 1").get();
    const gmFx = (o) => asGm({ commandName: 'gm', options: { _sub: 'effect', ...o } });

    // 20 · a grenade in a fight: a player may not hand one out; the card
    // pings its holder; only the holder (or a GM) uses it, on their turn;
    // one roll against everyone on the other side; NPCs brace by
    // themselves; a hit wounds, a 20 doubles; it takes the holder's turn
    tok(PA, 0); tok(PB, 0);
    dbHandle.prepare("UPDATE npcs SET hp_current=10 WHERE guild_id='G1' AND name IN ('Pfoe','Pgob','Pally')").run();
    armP([PB, PA, 'npc:Pfoe', 'npc:Pgob', 'npc:Pally'], { sides: { 'npc:Pally': 'ally' }, hp_state: { [PA]: 10, [PB]: 10, 'npc:Pfoe': 10, 'npc:Pgob': 10, 'npc:Pally': 10 } });
    const plFx20 = await asPl(PA, { commandName: 'gm', options: { _sub: 'effect', name: 'Grenade', wounds: 2 } });
    n0 = sent.length;
    const mk20 = await gmFx({ name: 'Grenade', wounds: 2, user: PA, stat: 'dex', flavour: 'a fizzing pot', uses: 2 });
    const card20 = newIn('CP1', n0), e20 = gfxLast();
    const notHolder20 = await press(`gfx:use:${e20.id}`, PB);
    const notTurn20 = await press(`gfx:use:${e20.id}`, PA);
    setP({ turn_index: 1 });
    // one roll: 17 + DEX 3 = 20; Pfoe braces 5+…, Pgob braces 20 (avoids)
    const use20 = await withDice([17, 5, 20], () => press(`gfx:use:${e20.id}`, PA));
    const f20 = fightP(), e20b = gfxLast();
    ok('/gm effect hands a GM’s effect to a player: the card pings them; only they use it, on their turn; one roll against everyone on the other side, NPCs bracing by themselves; it wounds where it hits and takes their turn',
      /Effects are a GM’s to hand out/.test(saidOf(plFx20))
        && card20.some(m => /🎁 \*\*Grenade\*\* — held by <@/.test(m.content) && /a fizzing pot/.test(m.content) && /\*\*2\*\* wounds a hit · rolled with \*\*DEX\*\*/.test(m.content) && /uses? left/.test(m.content) && idsOf(m).includes(`gfx:use:${e20.id}`))
        && e20.holder === PA && e20.uses_left === 2 && !!e20.card_msg_id
        && /is <@\d+>’s to use/.test(saidOf(notHolder20)) && /takes \*\*user\d+\*\*’s turn — wait for it/.test(saidOf(notTurn20))
        && new RegExp(`\\*\\*${NPA}\\*\\* uses \\*\\*Grenade\\*\\*!`).test(saidOf(use20)) && /against them all/.test(saidOf(use20))
        && /\*\*Pfoe 🎭\*\* \(.*\) — hit for \*\*2\*\*/.test(saidOf(use20)) && /\*\*Pgob 🎭\*\* \(.*\) — a natural 20: clear of it/.test(saidOf(use20)) && !/Pally 🎭\*\* braces/.test(saidOf(use20))
        && hpP('npc:Pfoe') === 8 && hpP('npc:Pgob') === 10 && f20.turn_index === 2 && e20b.uses_left === 1 && e20b.state === 'ready',
      `${flat1(saidOf(plFx20))} · ${card20.map(m => flat1(m.content) + ' [' + idsOf(m).join(',') + ']').join(' | ')} · ${JSON.stringify({ h: e20.holder, u: e20.uses_left, c: e20.card_msg_id })} · ${flat1(saidOf(notHolder20))} · ${flat1(saidOf(notTurn20))} · ${flat1(saidOf(use20)).slice(0, 700)} · ${hpP('npc:Pfoe')}/${hpP('npc:Pgob')} @${f20.turn_index} ${e20b.uses_left}/${e20b.state}`);

    // 21 · an NPC's trap aimed at named players: the GM presses Use; the
    // players brace by their buttons; the last to brace lands it; a defender's
    // 1 doubles the wounds; uses_turn:false leaves the turn alone; a GM may
    // land it before everyone has braced, the rest rolled for; Withdraw
    armP([PA, PB, 'npc:Pfoe']);
    await gmFx({ name: 'Spike trap', wounds: 1, npc: 'Pfoe', targets: `<@${PA}> <@${PB}>`, uses_turn: false });
    const e21 = gfxLast();
    const plUse21 = await press(`gfx:use:${e21.id}`, PA);
    const use21 = await withDice([12], () => press(`gfx:use:${e21.id}`, 'U1'));   // 12
    const notAimed21 = await press(`gfx:def:${e21.id}`, PC);
    const dA21 = await withDice([1], () => press(`gfx:def:${e21.id}`, PA));
    const twice21 = await press(`gfx:def:${e21.id}`, PA);
    const dB21 = await withDice([19], () => press(`gfx:def:${e21.id}`, PB));
    const f21 = fightP(), e21b = gfxLast(), hpA21 = hpP(PA);
    await gmFx({ name: 'Rockfall', wounds: 1, targets: `<@${PA}> <@${PB}>` });
    const e21c = gfxLast();
    const use21c = await withDice([15], () => press(`gfx:use:${e21c.id}`, 'U1'));
    await withDice([2], () => press(`gfx:def:${e21c.id}`, PA));
    const plLand21 = await press(`gfx:land:${e21c.id}`, PA);
    const land21 = await withDice([3], () => press(`gfx:land:${e21c.id}`, 'U1'));
    const e21d = gfxLast();
    await gmFx({ name: 'Bomb', wounds: 3, user: PB });
    const e21e = gfxLast();
    const drop21 = await press(`gfx:drop:${e21e.id}`, 'U1');
    const after21 = await press(`gfx:use:${e21e.id}`, PB);
    ok('an NPC’s effect aimed at named players: a GM presses Use, the players brace by their buttons and the last lands it — a defender’s 1 doubles the wounds; uses_turn:false leaves the turn; a GM may land it early, the rest rolled for; a withdrawn effect is used up',
      /A GM presses this one/.test(saidOf(plUse21)) && /\*\*Pfoe 🎭\*\* uses \*\*Spike trap\*\*!/.test(saidOf(use21)) && idsIn(use21).includes(`gfx:def:${e21.id}`) && new RegExp(`<@${PA}> <@${PB}> — press \\*\\*Defend\\*\\*`).test(saidOf(use21))
        && /It is not aimed at you/.test(saidOf(notAimed21)) && /braces/.test(saidOf(dA21)) && !/lands/.test(saidOf(dA21)) && /braced already/.test(saidOf(twice21))
        && /Spike trap\*\* lands/.test(saidOf(dB21)) && new RegExp(`\\*\\*${NPA}\\*\\* \\(.*\\) — hit for \\*\\*2\\*\\* \\(a natural 1 doubles it\\)`).test(saidOf(dB21)) && new RegExp(`\\*\\*${NPB}\\*\\* \\(.*\\) — a natural 20|\\*\\*${NPB}\\*\\* \\(.*\\) — clear of it`).test(saidOf(dB21))
        && hpA21 === 8 && f21.turn_index === 0 && e21b.state === 'spent'
        && /Only a GM lands it/.test(saidOf(plLand21)) && new RegExp(`\\*\\*${NPB}\\*\\* is rolled for`).test(saidOf(land21)) && /Rockfall\*\* lands/.test(saidOf(land21)) && /\*\*Rockfall\*\* goes off!/.test(saidOf(use21c)) && e21d.state === 'spent'
        && /Bomb\*\* is withdrawn/.test(saidOf(drop21)) && /used up/.test(saidOf(after21)),
      `${flat1(saidOf(plUse21))} · ${flat1(saidOf(use21)).slice(0, 400)} [${idsIn(use21).join(',')}] · ${flat1(saidOf(notAimed21))} · ${flat1(saidOf(dA21))} · ${flat1(saidOf(twice21))} · ${flat1(saidOf(dB21)).slice(0, 500)} · ${hpP(PA)} @${f21.turn_index} ${e21b.state} · ${flat1(saidOf(plLand21))} · ${flat1(saidOf(land21)).slice(0, 400)} ${e21d.state} · ${flat1(saidOf(drop21))} · ${flat1(saidOf(after21))}`);

    // 22 · outside a fight, the holder picks: a pick menu of who is here,
    // then one roll at each picked target when each:true
    endP();
    dbHandle.prepare("UPDATE characters SET hp_current=10 WHERE guild_id='G1' AND user_id IN (?,?)").run(PA, PB);
    dbHandle.prepare("UPDATE npcs SET hp_current=10 WHERE guild_id='G1' AND name IN ('Pfoe','Pgob')").run();
    await gmFx({ name: 'Arrows', wounds: 1, user: PA, pick: 2, each: true, npcs: '' });
    const e22 = gfxLast();
    // nobody here outside a fight with no run: the pool is empty
    const empty22 = await press(`gfx:use:${e22.id}`, PA);
    await gmFx({ name: 'Volley', wounds: 1, user: PA, npcs: 'Pfoe, Pgob', each: true });
    const e22b = gfxLast();
    const use22 = await withDice([15, 2, 3, 5], () => press(`gfx:use:${e22b.id}`, PA));
    ok('outside a fight it works as well: named NPCs brace by themselves and it lands at once; each:true rolls at every target; a pick with nobody here says so',
      /Nobody it could reach is here/.test(saidOf(empty22))
        && /at \*\*Pfoe 🎭\*\*/.test(saidOf(use22)) && /at \*\*Pgob 🎭\*\*/.test(saidOf(use22)) && /Volley\*\* lands/.test(saidOf(use22))
        && npcP('Pfoe').hp_current === 9,
      `${flat1(saidOf(empty22))} · ${flat1(saidOf(use22)).slice(0, 600)} · ${npcP('Pfoe').hp_current}`);

    // ── stage 6: Reroll and Keep away from a fight ──
    endP();
    const cardMsgOf = (card) => ({ id: nextId(), content: card?.content || '', components: (card?.components || []).map(r => ({ components: ((r._d || r).components || []).map(b => ({ customId: (b._d || b).customId, label: (b._d || b).label, style: (b._d || b).style, disabled: false })) })) });
    const holdIds = (r) => idsIn(r).filter(i => /^rhold:/.test(i));
    // 23 · a called check with a token in hand waits: Reroll throws it again
    // for a token and it lands; with none, it lands at once; Keep lets it stand
    tok(PA, 1); tok(PB, 0);
    dbHandle.prepare("UPDATE characters SET hp_current=10 WHERE guild_id='G1' AND user_id IN (?,?)").run(PA, PB);
    const ask23 = await asGm({ commandName: 'gm', options: { _sub: 'dc', stat: 'str', dc: 12, target: PA, fail_damage: 2 } });
    const card23 = (ask23.replies || []).find(x => idsOf(x).some(id => id.startsWith(`dcroll:${PA}:`)));
    const id23 = card23 ? idsOf(card23).find(id => id.startsWith(`dcroll:${PA}:`)) : 'none';
    const p23 = await withDice([3], () => press(id23, PA, chP, cardMsgOf(card23)));
    const hold23 = holdIds(p23), hp23a = charP(PA).hp_current;
    const wrong23 = hold23.length ? await press(hold23[0], PB) : null;
    const rr23 = hold23.length ? await withDice([18], () => press(hold23[0], PA)) : null;
    const hp23b = charP(PA).hp_current, tok23 = charP(PA).rerolls_current;
    // PB, no token: it lands at once
    const ask23b = await asGm({ commandName: 'gm', options: { _sub: 'dc', stat: 'str', dc: 12, target: PB, fail_damage: 2 } });
    const card23b = (ask23b.replies || []).find(x => idsOf(x).some(id => id.startsWith(`dcroll:${PB}:`)));
    const id23b = card23b ? idsOf(card23b).find(id => id.startsWith(`dcroll:${PB}:`)) : 'none';
    const p23b = await withDice([3], () => press(id23b, PB, chP, cardMsgOf(card23b)));
    // PA again, a token: kept, the failure lands
    tok(PA, 1);
    const ask23c = await asGm({ commandName: 'gm', options: { _sub: 'dc', stat: 'str', dc: 12, target: PA, fail_damage: 2 } });
    const card23c = (ask23c.replies || []).find(x => idsOf(x).some(id => id.startsWith(`dcroll:${PA}:`)));
    const id23c = card23c ? idsOf(card23c).find(id => id.startsWith(`dcroll:${PA}:`)) : 'none';
    const p23c = await withDice([2], () => press(id23c, PA, chP, cardMsgOf(card23c)));
    const keep23 = await press(holdIds(p23c).find(i => i.startsWith('rhold:keep:')) || 'none', PA);
    const again23 = await press(holdIds(p23c)[0] || 'none', PA);
    ok('a called check with a token in hand waits on 🔁 Reroll or ✅ Keep: nothing lands meanwhile, only its roller may throw it again, a reroll spends the token and lands; Keep lets the failure land; with no token it lands at once',
      hold23.length === 2 && new RegExp(`Nothing lands yet — <@${PA}> may`).test(saidOf(p23)) && hp23a === 10
        && /not yours|Nothing of yours/.test(saidOf(wrong23)) && /rerolls \*\(reroll\)\* — the check!/.test(saidOf(rr23)) && tok23 === 0 && hp23b === 10
        && !holdIds(p23b).length && charP(PB).hp_current === 8
        && /keeps the roll/.test(saidOf(keep23)) && charP(PA).hp_current === 8 && /landed already/.test(saidOf(again23)),
      `${id23} · ${flat1(allOf(p23)).slice(0, 300)} [${hold23.join(',')}] ${hp23a} · ${flat1(saidOf(wrong23))} · ${flat1(saidOf(rr23)).slice(0, 300)} ${hp23b} · ${flat1(allOf(p23b)).slice(0, 200)} ${charP(PB).hp_current} · ${flat1(saidOf(keep23)).slice(0, 300)} ${charP(PA).hp_current} · ${flat1(saidOf(again23))}`);

    // 24 · /deception with tokens: both players may throw their side again;
    // the deceiver's reroll and the mark's Keep land it
    tok(PA, 1); tok(PB, 1);
    dbHandle.prepare("UPDATE characters SET next_mark=NULL, deception_spent=0 WHERE guild_id='G1' AND user_id IN (?,?)").run(PA, PB);
    const wisA24 = charP(PA).wis;
    dbHandle.prepare("UPDATE characters SET wis=5 WHERE guild_id='G1' AND user_id=?").run(PA);
    const o24 = await asPl(PA, { commandName: 'deception', options: { target: PB } });
    const m24 = modalOf(o24);
    const s24 = m24 ? await withDice([3, 15], () => submit(m24, PA, chP, { claim: 'the bridge is safe', plan: 'cut the ropes', speech: '' })) : null;
    const h24 = holdIds(s24);
    const rr24 = h24.length ? await withDice([19], () => press(h24[0], PA)) : null;
    const k24 = h24.length ? await press(h24[1], PB) : null;
    dbHandle.prepare("UPDATE characters SET wis=?, next_mark=NULL WHERE guild_id='G1' AND user_id=?").run(wisA24, PA);
    dbHandle.prepare("UPDATE characters SET next_mark=NULL WHERE guild_id='G1' AND user_id=?").run(PB);
    ok('/deception with tokens in hand waits on both players’ 🔁 Reroll or ✅ Keep; the plan stays hidden until it lands; the deceiver’s reroll and the mark’s Keep land it',
      !!m24 && h24.length === 2 && new RegExp(`Nothing lands yet — <@${PA}> and <@${PB}> may`).test(saidOf(s24)) && !/cut the ropes/.test(saidOf(s24))
        && /rerolls \*\(reroll\)\* — the deception!/.test(saidOf(rr24)) && new RegExp(`Nothing lands yet — <@${PB}> may`).test(saidOf(rr24))
        && /keeps the roll/.test(saidOf(k24)) && /believes it/.test(saidOf(k24)) && /was really planning: _cut the ropes_/.test(saidOf(k24)) && charP(PA).rerolls_current === 0 && charP(PB).rerolls_current === 1,
      `${flat1(saidOf(o24)).slice(0, 120)} ${m24} · ${flat1(saidOf(s24)).slice(0, 400)} [${h24.join(',')}] · ${flat1(saidOf(rr24)).slice(0, 300)} · ${flat1(saidOf(k24)).slice(0, 500)}`);

    endP();
    guild.members.fetch = realFetchP;
    const threwP = loggedP.filter(l => /ReferenceError|TypeError|is not a function|Cannot read|is not defined|SqliteError|no such column/.test(l));
    console.error = realErrP;
    ok('nothing in the P walk threw', threwP.length === 0, threwP.slice(0, 3).join('\n        '));
  }

  // ── Build Q (2026-11-17): the summaries in the standard face; /timer; the
  // roleplay boxes at 4,000 and a long post in parts; the wind-down post; an
  // instance's clock; the review the party's; the hold card, a disarmed
  // holder's Release, a called fight's lapse, /library's gate, mode: on a
  // fight move, a voice Discord refuses, a deception form kept; the 5e
  // moves; and the quizzes, the audit books, rests and lore walked ──
  if (dbHandle) {
    const realErrQ = console.error; const loggedQ = [];
    console.error = (...a) => { loggedQ.push(a.map(x => (x && x.stack) ? x.stack.split('\n').slice(0, 2).join(' | ') : String(x)).join(' ')); };
    const idsOf = (m) => (m?.components || []).flatMap(row => ((row._d || row).components || []).map(b => (b._d || b).customId || ''));
    const labelsOf = (m) => (m?.components || []).flatMap(row => ((row._d || row).components || []).map(b => (b._d || b).label || ''));
    const saidOf = (r) => (r?.replies || []).map(x => x.content || '').join('\n');
    const allOf = (r) => (r?.replies || []).map(x => JSON.stringify(x)).join(' ');
    const modalOf = (r) => (r?.replies || []).find(x => x.modal) || null;
    const flat1 = (t) => String(t || '').replace(/\s+/g, ' ');
    const settle = async () => { for (let i = 0; i < 80; i++) await new Promise(r => setImmediate(r)); };
    const markQ = () => sent.length;
    const newIn = (cid, n) => sent.slice(n).filter(x => x.channel === cid).map(x => x.msg);
    const realRandQ = Math.random;
    const withDice = async (nats, fn) => {
      const q = nats.map(n => (n - 0.5) / 20);
      Math.random = () => (q.length ? q.shift() : 0.525);
      try { const r = await fn(); await settle(); return r; } finally { Math.random = realRandQ; }
    };
    const QA = '100000000000000201', QB = '100000000000000202', QC = '100000000000000203', QD = '100000000000000204';
    const PLAINQ = [QA, QB, QC, QD];
    const plainOfQ = (id) => ({ id, displayName: `user${id}`, roles: { cache: new Map() }, permissions: { has: () => false } });
    const realFetchQ = guild.members.fetch;
    guild.members.fetch = async (uid) => { const mb = await realFetchQ(uid); if (PLAINQ.includes(uid)) { mb.permissions = { has: () => false }; mb.roles = { cache: new Map() }; } return mb; };
    const asQ = (uid) => (PLAINQ.includes(uid) ? { member: plainOfQ(uid) } : {});
    const putCharQ = (id, { str = 4, dex = 3, wis = 3, hp = 10 } = {}) => dbHandle.prepare("INSERT OR REPLACE INTO characters (guild_id, user_id, str, con, dex, wis, lck, hp_current, rerolls_current) VALUES ('G1', ?, ?, 5, ?, ?, 1, ?, 0)").run(id, str, dex, wis, hp);
    const putNpcQ = (name, { str = 3, dex = 2, wis = 1, hp = 6 } = {}) => dbHandle.prepare("INSERT OR REPLACE INTO npcs (guild_id, name, str, con, dex, wis, lck, hp_current) VALUES ('G1', ?, ?, 3, ?, ?, 1, ?)").run(name, str, dex, wis, hp);
    const charQ = (id, g = 'G1') => dbHandle.prepare('SELECT * FROM characters WHERE guild_id=? AND user_id=?').get(g, id);
    for (const id of PLAINQ) putCharQ(id);
    const chanQ = (id, name) => { const c = new FakeChannel(id, 0, name, guild); channelsById.set(id, c); return c; };
    const chQ = chanQ('CQ1', 'q-walk');
    const fQ = (over, ch = chQ) => fire({ channel: ch, ...over });
    const gmQ = (o, ch = chQ) => fQ({ userId: 'U1', ...o }, ch);
    const plQ = (uid, o, ch = chQ) => fQ({ userId: uid, ...asQ(uid), ...o }, ch);
    const pressQ = (id, uid, ch = chQ, msg = null) => fire({ channel: ch, isButton: true, customId: id, message: msg || { id: nextId(), content: 'x', components: [] }, userId: uid, ...asQ(uid) });
    const submitQ = (modal, uid, ch = chQ, fields = {}, extra = {}) => fire({ channel: ch, isModal: true, customId: modal, fields, userId: uid, ...asQ(uid), ...extra });
    const fightRowQ = (cid, g = 'G1') => dbHandle.prepare('SELECT * FROM fights WHERE guild_id=? AND channel_id=?').get(g, cid);
    const setQ = (cid, o, g = 'G1') => {
      dbHandle.prepare("INSERT OR IGNORE INTO fights (guild_id, channel_id, state, turn_order) VALUES (?, ?, 'idle', '[]')").run(g, cid);
      const ks = Object.keys(o);
      dbHandle.prepare(`UPDATE fights SET ${ks.map(k => `${k}=?`).join(', ')} WHERE guild_id=? AND channel_id=?`).run(...ks.map(k => (o[k] !== null && typeof o[k] === 'object') ? JSON.stringify(o[k]) : o[k]), g, cid);
    };
    const FRESHQ = { phase: 'attack', current_target: null, atk_kind: null, atk_roll: null, atk_nat: null, atk_stat: null, def_roll: null, def_nat: null, def_stat: null, atk_rerolled: 0, def_rerolled: 0, pend: null, grapples: {} };
    const armQ = (cid, order, extra = {}, g = 'G1') => setQ(cid, { ...FRESHQ, state: 'active', turn_order: order, turn_index: 0, hp_state: Object.fromEntries(order.map(id => [id, 10])), effect_state: {}, sides: {}, rr_state: {}, auto_npc: 0, last_at: Date.now(), nudged: 0, clock_idle: 0, ...extra }, g);
    const endQ = (cid, g = 'G1') => dbHandle.prepare("UPDATE fights SET state='idle', turn_order='[]', sides='{}', pend=NULL, grapples='{}', effect_state='{}', auto_npc=0 WHERE guild_id=? AND channel_id=?").run(g, cid);
    const tickQ = async (re) => { for (const t of ticks.filter(t => re.test(String(t.fn)))) { try { await t.fn(); } catch (e) { loggedQ.push(`tick: ${e.message}`); } } await settle(); };
    const turnTick = () => tickQ(/turnClockTick/);
    const questTickQ = () => tickQ(/questTick/);

    // 1 · the summaries in the standard face: with a scroll font stored, the
    // story so far is still set in DDice-Standard; /gm scroll keeps the script
    dbHandle.prepare("UPDATE guild_config SET scroll_font=? WHERE guild_id='G1'").run(Buffer.from('a probe font'));
    dbHandle.prepare("INSERT OR REPLACE INTO quests (guild_id, number, name, status, kind, created_at, run_channel_id, gm_id, started_at) VALUES ('G1', 975, 'Standard Road', 'active', 'quest', ?, 'CQ1', 'U1', ?)").run(Date.now(), Date.now() - 600000);
    dbHandle.prepare("INSERT INTO quest_events (guild_id, number, at_ms, kind, text, wall_at) VALUES ('G1', 975, 60000, 'note', 'The road is long.', ?)").run(Date.now());
    canvasFonts.length = 0;
    const sum1 = await gmQ({ commandName: 'session', options: { _sub: 'summary' } });
    const fontsStory = [...canvasFonts];
    const sumPdf = (sum1.replies.find(x => x.files)?.files || [])[0]?.a;
    const sumText = sumPdf ? Buffer.from(sumPdf).toString('latin1') : '';
    // Build R: printed, not painted \u2014 its three faces ride inside the file and no canvas is touched.
    ok('the run\u2019s story so far is printed in its own embedded faces (DejaVu Sans, Bold, Oblique) even with a scroll font stored \u2014 no canvas, the script is for props',
      (sum1.replies.find(x => x.files)?.files || []).length === 1 && fontsStory.length === 0 && ['DDRAAA+DejaVuSans', 'DDBAAA+DejaVuSans-Bold', 'DDIAAA+DejaVuSans-Oblique'].every(f => sumText.includes(`/BaseFont/${f}`)) && /\/FontFile2/.test(sumText) && !/Scroll-G1/.test(sumText),
      `${flat1(saidOf(sum1)).slice(0, 120)} · canvas fonts ${[...new Set(fontsStory)].join(' | ')}`);
    dbHandle.prepare("UPDATE quests SET status='completed' WHERE guild_id='G1' AND number=975").run();
    dbHandle.prepare("UPDATE guild_config SET scroll_font=NULL WHERE guild_id='G1'").run();

    // 2 · /timer: a GM's; five seconds to a day; someone to ping; the card
    // counts down with Cancel; it rings on its time, pinging, the card told;
    // late after an absence; Cancel and /timer cancel call it off
    const tm0 = await plQ(QA, { commandName: 'timer', options: { _sub: 'set', players: `<@${QB}>`, seconds: 30 } });
    const tm1 = await gmQ({ commandName: 'timer', options: { _sub: 'set', players: `<@${QB}>`, seconds: 3 } });
    const tm2 = await gmQ({ commandName: 'timer', options: { _sub: 'set', minutes: 1 } });
    const tm3 = await gmQ({ commandName: 'timer', options: { _sub: 'set', players: `<@${QB}> <@&900000000000000777>`, minutes: 2, seconds: 30, note: 'The bridge gives way' } });
    const timerRows = () => dbHandle.prepare("SELECT * FROM gm_timers WHERE guild_id='G1' ORDER BY id").all();
    const t3 = timerRows().slice(-1)[0];
    const tl = await gmQ({ commandName: 'timer', options: { _sub: 'list' } });
    const tac = await fire({ channel: chQ, isAutocomplete: true, commandName: 'timer', options: { _sub: 'cancel', _focused: 'number', _focusedValue: '' }, userId: 'U1' });
    const acList = (tac.replies.find(x => x.autocomplete)?.autocomplete || []);
    ok('/timer set is a GM\u2019s, runs five seconds to a day, must name someone; the card counts down to its time with \u274C Cancel, pinging nobody yet; /timer list and the picker show it',
      /Timers are a GM/.test(saidOf(tm0)) && /5 seconds to 24 hours/.test(saidOf(tm1)) && /Name who it pings/.test(saidOf(tm2))
        && t3 && t3.state === 'running' && Math.abs(Number(t3.due_at) - Number(t3.set_at) - 150000) < 50 && t3.note === 'The bridge gives way'
        && JSON.parse(t3.users).includes(QB) && JSON.parse(t3.roles).includes('900000000000000777')
        && new RegExp(`\\u23F3 \\*\\*Timer #${t3.id}\\*\\* \\u2014 The bridge gives way`).test(saidOf(tm3)) && /Rings <t:\d+:R>/.test(saidOf(tm3)) && new RegExp(`for <@${QB}> <@&900000000000000777>`).test(saidOf(tm3))
        && idsOf(tm3.replies[0]).includes(`tmr:cancel:${t3.id}`) && JSON.stringify(tm3.replies[0].allowedMentions) === '{"parse":[]}'
        && new RegExp(`#${t3.id} \\u00b7 The bridge gives way`).test(saidOf(tl)) && acList.some(o => o.value === t3.id && /The bridge gives way/.test(o.name)),
      `${flat1(saidOf(tm0)).slice(0, 40)} · ${flat1(saidOf(tm1)).slice(0, 60)} · ${flat1(saidOf(tm2)).slice(0, 60)} · ${JSON.stringify(t3)} · ${flat1(saidOf(tm3)).slice(0, 220)} [${idsOf(tm3.replies[0])}] · ${flat1(saidOf(tl)).slice(0, 120)} · ${JSON.stringify(acList)}`);
    let n0 = markQ();
    dbHandle.prepare('UPDATE gm_timers SET due_at=? WHERE id=?').run(Date.now() - 1000, t3.id);
    await turnTick();
    const rang = newIn('CQ1', n0).find(m => /Time\u2019s up/.test(m.content));
    const t3b = timerRows().find(t => t.id === t3.id);
    n0 = markQ();
    await turnTick();
    const rangTwice = newIn('CQ1', n0).filter(m => /Time\u2019s up/.test(m.content)).length;
    ok('a timer rings at its time: \u23F0 Time\u2019s up with the note, pinging the players and roles named \u2014 once',
      !!rang && /\u23F0 \*\*Time\u2019s up\*\* \u2014 The bridge gives way/.test(rang.content) && new RegExp(`<@${QB}> <@&900000000000000777>`).test(rang.content)
        && JSON.stringify(rang.allowedMentions?.users || []) === JSON.stringify([QB]) && JSON.stringify(rang.allowedMentions?.roles || []) === '["900000000000000777"]'
        && !/Late/.test(rang.content) && t3b.state === 'rung' && rangTwice === 0,
      `${flat1(rang?.content)} · ${JSON.stringify(rang?.allowedMentions)} · ${t3b?.state} · twice ${rangTwice}`);
    // late, after an absence; Cancel on the card; /timer cancel
    const tmL = await gmQ({ commandName: 'timer', options: { _sub: 'set', players: `<@${QC}>`, seconds: 10, note: 'Lantern out' } });
    const tL = timerRows().slice(-1)[0];
    dbHandle.prepare('UPDATE gm_timers SET due_at=? WHERE id=?').run(Date.now() - 120000, tL.id);
    n0 = markQ();
    await turnTick();
    const rangL = newIn('CQ1', n0).find(m => /Lantern out/.test(m.content));
    const tmC = await gmQ({ commandName: 'timer', options: { _sub: 'set', players: `<@${QC}>`, minutes: 5 } });
    const tC = timerRows().slice(-1)[0];
    const cardC = { id: nextId(), content: saidOf(tmC), components: [] };
    const pcPl = await pressQ(`tmr:cancel:${tC.id}`, QA, chQ, cardC);
    const pcGm = await pressQ(`tmr:cancel:${tC.id}`, 'U1', chQ, cardC);
    const pcAgain = await pressQ(`tmr:cancel:${tC.id}`, 'U1', chQ, cardC);
    dbHandle.prepare('UPDATE gm_timers SET due_at=? WHERE id=?').run(Date.now() - 1000, tC.id);
    n0 = markQ();
    await turnTick();
    const rangC = newIn('CQ1', n0).filter(m => /Time\u2019s up/.test(m.content)).length;
    const tmD = await gmQ({ commandName: 'timer', options: { _sub: 'set', players: `<@${QC}>`, hours: 1 } });
    const tD = timerRows().slice(-1)[0];
    const cD = await gmQ({ commandName: 'timer', options: { _sub: 'cancel', number: tD.id } });
    const cD2 = await gmQ({ commandName: 'timer', options: { _sub: 'cancel', number: tD.id } });
    ok('a timer overdue after an absence rings marked late; \u274C Cancel is a GM\u2019s, and once called off it never rings; /timer cancel does the same',
      !!rangL && /Late: the bot was away/.test(rangL.content) && /<t:\d+:R>/.test(rangL.content)
        && /Only a GM calls a timer off/.test(saidOf(pcPl)) && /called off by/.test(saidOf(pcGm)) && /rung or been called off already/.test(saidOf(pcAgain))
        && timerRows().find(t => t.id === tC.id).state === 'cancelled' && rangC === 0
        && /is off/.test(saidOf(cD)) && timerRows().find(t => t.id === tD.id).state === 'cancelled' && /No timer of that number is running/.test(saidOf(cD2)),
      `${flat1(rangL?.content)} · ${flat1(saidOf(pcPl))} · ${flat1(saidOf(pcGm))} · ${flat1(saidOf(pcAgain))} · rang ${rangC} · ${flat1(saidOf(cD))} · ${flat1(saidOf(cD2))}`);

    // 3 · /rp at length: the words carry on into further messages, each under
    // 2,000, the name and the roll whole, the buttons on the last; every part
    // the player's; /edit shows the post once and edits it a part to a box;
    // the take-down takes every part
    const LONG_A = Array.from({ length: 60 }, (_, i) => `step${i} into the cold hall where the banners hang heavy`).join(' ');
    const LONG_S = Array.from({ length: 45 }, (_, i) => `word${i} spoken low to the gathered company tonight`).join(' ');
    n0 = markQ();
    const rpL = await plQ(QA, { commandName: 'rp', options: { action: LONG_A, speech: LONG_S } });
    const partsR = newIn('CQ1', n0);
    const headR = partsR[0];
    const ppRows = headR ? dbHandle.prepare("SELECT part_id, idx FROM post_parts WHERE guild_id='G1' AND head_id=? ORDER BY idx").all(String(headR.id)) : [];
    const ownRows = partsR.filter(m => dbHandle.prepare("SELECT user_id FROM rp_lines WHERE guild_id='G1' AND message_id=?").get(String(m.id))?.user_id === QA).length;
    const joinedR = partsR.map(m => m.content).join(' ').replace(/[*_“”]/g, '');
    ok('a long /rp line goes out in parts: each under 2,000, every word kept, the roleplay buttons on the last alone; every part is the player’s and the parts are one post',
      /Posted/.test(saidOf(rpL)) && partsR.length >= 3 && partsR.every(m => m.content.length <= 2000)
        && joinedR.includes('step0 into the cold hall') && joinedR.includes('step59 into the cold hall') && joinedR.includes('word44 spoken low')
        && partsR.slice(0, -1).every(m => !(m.components || []).length) && (partsR[partsR.length - 1].components || []).length > 0
        && ownRows === partsR.length && ppRows.length === partsR.length && ppRows.every((r, i) => r.part_id === String(partsR[i].id) && r.idx === i)
        && partsR.every(m => m.content.split('\n').every(l => (l.match(/\*/g) || []).length % 2 === 0)),
      `${flat1(saidOf(rpL)).slice(0, 60)} · ${partsR.length} parts ${partsR.map(m => m.content.length).join('/')} · own ${ownRows} · pp ${ppRows.length}`);
    const ed0 = await plQ(QA, { commandName: 'edit', options: {} });
    const pickOpts = JSON.stringify(ed0.replies[0] || {});
    const ed1 = await fire({ channel: chQ, isSelect: true, customId: 'editpick', values: [String(partsR[1].id)], userId: QA, ...asQ(QA) });
    const edModal = modalOf(ed1);
    const boxes = edModal ? Object.keys(edModal.modalFields || {}) : [];
    const box0 = edModal?.modalFields?.p0 || '';
    const ed2 = edModal ? await submitQ(edModal.modal, QA, chQ, Object.fromEntries(boxes.map((k, i) => [k, i === 0 ? box0.replace('step0', 'STEP-ZERO') : edModal.modalFields[k]]))) : null;
    const ed3 = edModal ? await submitQ(edModal.modal, QA, chQ, Object.fromEntries(boxes.map((k, i) => [k, i === 1 ? '   ' : edModal.modalFields[k]]))) : null;
    const ed4 = edModal ? await submitQ(edModal.modal, QB, chQ, Object.fromEntries(boxes.map(k => [k, edModal.modalFields[k]]))) : null;
    ok('/edit lists a post in parts once, marked with its parts; the form has a box for each part holding the player’s words alone; a save edits the part changed and no other; an emptied part, or another player, is refused',
      new RegExp(`\\(${partsR.length} parts\\)`).test(pickOpts) && (pickOpts.match(new RegExp(`"value":"(${partsR.map(m => m.id).join('|')})"`, 'g')) || []).length === 1
        && !!edModal && /^boteditp:CQ1:/.test(edModal.modal) && boxes.length === Math.min(5, partsR.length) && !/\u{1F3AD} \*\*/u.test(box0) && box0.includes('step0')
        && /Edited/.test(saidOf(ed2)) && sentById.get(String(partsR[0].id))?.content.includes('STEP-ZERO') && !sentById.get(String(partsR[2].id))?.content.includes('STEP-ZERO')
        && /cannot be emptied/.test(saidOf(ed3)) && /not yours/.test(saidOf(ed4)),
      `${pickOpts.slice(0, 300)} · ${edModal?.modal} [${boxes.join(',')}] ${box0.slice(0, 60)} · ${flat1(saidOf(ed2))} · ${flat1(saidOf(ed3))} · ${flat1(saidOf(ed4)).slice(0, 60)}`);
    const dl0 = await plQ(QA, { commandName: 'edit', options: { delete: true } });
    const dl1 = await fire({ channel: chQ, isSelect: true, customId: 'editdel', values: [String(partsR[0].id)], userId: QA, ...asQ(QA) });
    const goneAll = partsR.every(m => deleted.includes(m.id));
    const ppLeft = dbHandle.prepare("SELECT COUNT(*) AS c FROM post_parts WHERE guild_id='G1' AND head_id=?").get(String(headR.id)).c;
    const rpLeft = partsR.filter(m => dbHandle.prepare("SELECT 1 FROM rp_lines WHERE guild_id='G1' AND message_id=?").get(String(m.id))).length;
    ok('the take-down of a post in parts takes every part, and forgets them',
      /Taken down/.test(saidOf(dl1)) && goneAll && ppLeft === 0 && rpLeft === 0,
      `${flat1(saidOf(dl0)).slice(0, 80)} · ${flat1(saidOf(dl1))} · gone ${goneAll} · pp ${ppLeft} · rp ${rpLeft}`);

    // 4 · a fight form at Discord's 4,000: the action box is a paragraph, the
    // runner's card carries on in follow-ups, the buttons on the last
    const chQ2 = chanQ('CQ2', 'q-fight');
    armQ('CQ2', [QA, QB]);
    const fa0 = await plQ(QA, { commandName: 'fight', options: { _sub: 'atk', stat: 'str', target: QB } }, chQ2);
    const faModal = modalOf(fa0);
    const LONG_F = Array.from({ length: 70 }, (_, i) => `blow${i} lands upon the shield wall`).join(' ');
    const fa1 = faModal ? await withDice([12], () => submitQ(faModal.modal, QA, chQ2, { action: LONG_F, speech: 'For the crown!' })) : null;
    const faParts = (fa1?.replies || []).filter(x => typeof x.content === 'string');
    const faJoined = faParts.map(x => x.content).join(' ').replace(/[*_]/g, '');
    ok('a fight form’s words at length: the card carries on in follow-ups, each under 2,000, every word kept, the defence’s buttons on the last part',
      !!faModal && faParts.length >= 2 && faParts.every(x => x.content.length <= 2000)
        && faJoined.includes('blow0 lands') && faJoined.includes('blow69 lands') && faJoined.includes('For the crown!')
        && faParts.slice(0, -1).every(x => !(x.components || []).length) && idsOf(faParts[faParts.length - 1]).some(i => /^fdef:/.test(i)),
      `${faModal?.modal} · ${faParts.length} parts ${faParts.map(x => x.content.length).join('/')} · last [${idsOf(faParts[faParts.length - 1])}]`);
    endQ('CQ2');

    // 5 · a kept hold's card: Break free and Stay go once it is answered
    putNpcQ('Qgrip', { str: 4 });
    const chQ3 = chanQ('CQ3', 'q-hold');
    armQ('CQ3', ['npc:Qgrip', QB], { grapples: { [QB]: 'npc:Qgrip' } });
    n0 = markQ();
    const hm0 = await withDice([14], () => gmQ({ commandName: 'fight', options: { _sub: 'act', action: 'maintain', npc: 'Qgrip' } }, chQ3));
    const holdCardMsg = newIn('CQ3', n0).find(m => idsOf(m).includes('fbreak'));
    const idsBefore = holdCardMsg ? idsOf(holdCardMsg) : [];
    const hs0 = await plQ(QB, { commandName: 'fight', options: { _sub: 'act', action: 'stay' } }, chQ3);
    const hsModal = modalOf(hs0);
    const hs1 = hsModal ? await submitQ(hsModal.modal, QB, chQ3, { action: '', speech: '' }) : null;
    await settle();
    const idsAfter = holdCardMsg ? idsOf(holdCardMsg) : [];
    ok('a kept hold’s card loses its Break free and Stay once the captive answers — the rest of its buttons stay',
      !!holdCardMsg && idsBefore.includes('fbreak') && idsBefore.includes('fstay') && !idsAfter.includes('fbreak') && !idsAfter.includes('fstay')
        && /stays|hold/i.test(saidOf(hs1) + saidOf(hs0)),
      `${flat1(saidOf(hm0)).slice(0, 80)} · before [${idsBefore}] after [${idsAfter}] · ${flat1(saidOf(hs1) || saidOf(hs0)).slice(0, 160)}`);
    endQ('CQ3');

    // 6 · disarmed, and holding someone: the turn carries Release beside Retrieve
    putNpcQ('Qheld');
    const chQ4 = chanQ('CQ4', 'q-disarmed');
    armQ('CQ4', [QB, QA, 'npc:Qheld'], { grapples: { 'npc:Qheld': QA }, effect_state: { [QA]: { disarmed: true } } });
    const sk = await gmQ({ commandName: 'fight', options: { _sub: 'skip' } }, chQ4);
    const skIds = (sk.replies || []).flatMap(x => idsOf(x));
    ok('a disarmed fighter who holds someone has \u{1F590}️ Release on their turn, beside Retrieve',
      skIds.includes('fact:retrieve') && skIds.includes('grpfree'),
      `[${skIds.join(',')}] · ${flat1(saidOf(sk)).slice(0, 160)}`);
    endQ('CQ4');

    // 7 · a called fight a day untouched lapses, the card told; a fresh one stands
    const chQ5 = chanQ('CQ5', 'q-call');
    const callCard = await chQ5.send({ content: '⚔️ A fight is called', components: [] });
    dbHandle.prepare("INSERT OR REPLACE INTO fight_calls (guild_id, channel_id, state, gm_id, roll_mode, open, floor_hp, entrants, card_msg_id, created_at) VALUES ('G1', 'CQ5', 'open', 'U1', 'bot', 1, 0, '[]', ?, ?)").run(String(callCard.id), Date.now() - 25 * 3600000);
    const chQ6 = chanQ('CQ6', 'q-call2');
    dbHandle.prepare("INSERT OR REPLACE INTO fight_calls (guild_id, channel_id, state, gm_id, roll_mode, open, floor_hp, entrants, card_msg_id, created_at) VALUES ('G1', 'CQ6', 'open', 'U1', 'bot', 1, 0, '[]', NULL, ?)").run(Date.now() - 3600000);
    await turnTick();
    const callRow = dbHandle.prepare("SELECT state FROM fight_calls WHERE guild_id='G1' AND channel_id='CQ5'").get();
    const callRow2 = dbHandle.prepare("SELECT state FROM fight_calls WHERE guild_id='G1' AND channel_id='CQ6'").get();
    ok('a called fight left a day untouched lapses, its card says so; one called an hour ago still stands',
      callRow?.state === 'lapsed' && /lapsed/.test(callCard.content) && callRow2?.state === 'open',
      `${callRow?.state} · ${flat1(callCard.content)} · ${callRow2?.state}`);
    dbHandle.prepare("UPDATE fight_calls SET state='cancelled' WHERE guild_id='G1' AND channel_id IN ('CQ5','CQ6')").run();

    // 8 · /library on a Knightfall server says so; mode: on a fight move is named
    const lb = await gmQ({ commandName: 'library', options: { _sub: 'srd' } });
    const rm1 = await plQ(QA, { commandName: 'roll', options: { action: 'retrieve', mode: 'adv' } });
    const rm2 = await plQ(QA, { commandName: 'roll', options: { action: 'retrieve' } });
    ok('/library refuses on a Knightfall server, naming the rules; /roll action: with mode: says mode does not ride a fight move, and without it says nothing more',
      /The library holds 5e monsters and spells; this server plays by \*\*Knightfall/.test(saidOf(lb))
        && /`mode:` was left out/.test(saidOf(rm1)) && rm1.replies.some(x => x.ephemeral && /mode:/.test(x.content || '')) && !/`mode:` was left out/.test(saidOf(rm2)),
      `${flat1(saidOf(lb)).slice(0, 100)} · ${flat1(saidOf(rm1)).slice(0, 200)} · ${flat1(saidOf(rm2)).slice(0, 100)}`);

    // 9 · a name Discord will not let a webhook wear goes out with a hair space
    putNpcQ('Discord Dan'); putNpcQ('Clyde');
    n0 = markQ();
    await gmQ({ commandName: 'npc', options: { _sub: 'say', name: 'Discord Dan', speech: 'Halt.' } });
    await gmQ({ commandName: 'npc', options: { _sub: 'say', name: 'Clyde', speech: 'Who goes?' } });
    const voices = newIn('CQ1', n0).filter(m => m.webhookId).map(m => m.author?.username || '');
    ok('an NPC named with "Discord" or "Clyde" speaks through the webhook under the name with a hair space Discord accepts — it reads the same',
      voices.includes('D iscord Dan') && voices.includes('C lyde') && voices.every(v => !/discord|clyde/i.test(v)),
      JSON.stringify(voices));

    // 10 · a /deception form outlives a restart: kept in the database an hour
    dbHandle.prepare("UPDATE characters SET wis=5, next_mark=NULL, deception_spent=0 WHERE guild_id='G1' AND user_id IN (?,?)").run(QA, QB);
    const dc0 = dbHandle.prepare('SELECT COUNT(*) AS c FROM deception_forms').get().c;
    const do0 = await plQ(QA, { commandName: 'deception', options: { target: QB } });
    const dc1 = dbHandle.prepare('SELECT COUNT(*) AS c FROM deception_forms').get().c;
    const dParties = { deceiverId: QA, deceiverName: `user${QA}`, targetId: QB, targetName: `user${QB}`, npc: false };
    dbHandle.prepare('INSERT INTO deception_forms (token, guild_id, data, at) VALUES (?,?,?,?)').run('qtokkept', 'G1', JSON.stringify({ at: Date.now() - 50 * 60000, uid: QA, ...dParties }), Date.now() - 50 * 60000);
    dbHandle.prepare('INSERT INTO deception_forms (token, guild_id, data, at) VALUES (?,?,?,?)').run('qtokold', 'G1', JSON.stringify({ at: Date.now() - 2 * 3600000, uid: QA, ...dParties }), Date.now() - 2 * 3600000);
    const ds1 = await withDice([12, 9], () => submitQ('decept:qtokkept', QA, chQ, { claim: 'the bridge is safe', plan: 'cut the ropes', speech: '' }));
    const ds2 = await submitQ('decept:qtokold', QA, chQ, { claim: 'x', plan: 'y', speech: '' });
    const keptLeft = dbHandle.prepare("SELECT COUNT(*) AS c FROM deception_forms WHERE token IN ('qtokkept','qtokold')").get().c;
    ok('/deception’s form is kept in the database: one the memory never knew (a restart) still lands within the hour; one past the hour has expired; both are gone after',
      !!modalOf(do0) && dc1 === dc0 + 1 && /believes it|sees through/.test(saidOf(ds1)) && /cut the ropes/.test(saidOf(ds1)) && /expired/.test(saidOf(ds2)) && keptLeft === 0,
      `${modalOf(do0)?.modal} ${dc0}->${dc1} · ${flat1(saidOf(ds1)).slice(0, 200)} · ${flat1(saidOf(ds2)).slice(0, 80)} · left ${keptLeft}`);
    dbHandle.prepare("UPDATE characters SET next_mark=NULL WHERE guild_id='G1' AND user_id IN (?,?)").run(QA, QB);

    // 11 · the review button is the party's: those seated on the run, once each
    dbHandle.prepare("INSERT OR REPLACE INTO quests (guild_id, number, name, status, kind, created_at, run_channel_id, gm_id) VALUES ('G1', 976, 'Review Road', 'completed', 'quest', ?, 'CQ1', 'U1')").run(Date.now());
    for (const [u, st] of [[QA, 'party'], [QC, 'departed'], [QD, 'applied']]) dbHandle.prepare("INSERT OR REPLACE INTO quest_members (guild_id, number, user_id, state) VALUES ('G1', 976, ?, ?)").run(u, st);
    const rvD = await pressQ('fbq:976', QD), rvB = await pressQ('fbq:976', QB);
    const rvA = await pressQ('fbq:976', QA);
    const rvAs = await submitQ('fbq:976', QA, chQ, { scale: '8', body: 'A grand road.' });
    const rvA2 = await pressQ('fbq:976', QA);
    const rvAs2 = await submitQ('fbq:976', QA, chQ, { scale: '3', body: 'Again.' });
    const rvC = await pressQ('fbq:976', QC);
    const fbRows = dbHandle.prepare("SELECT * FROM feedback_log WHERE guild_id='G1' AND quest_number=976").all();
    ok('📝 Review is the party’s: one only applied, or never on the run, is told it is for those who played; one seated may send one, and is told so on a second press or a second form; one since departed may still',
      /for the party that played/.test(saidOf(rvD)) && /for the party that played/.test(saidOf(rvB)) && !!modalOf(rvA)
        && /Sent to the GMs|could not be reached/.test(saidOf(rvAs)) && /reviewed \*\*.*\*\* already/.test(saidOf(rvA2)) && /already/.test(saidOf(rvAs2))
        && !!modalOf(rvC) && fbRows.length === 1 && fbRows[0].scale === 8 && fbRows[0].user_id === QA,
      `${flat1(saidOf(rvD)).slice(0, 70)} · ${flat1(saidOf(rvB)).slice(0, 40)} · ${modalOf(rvA)?.modal} · ${flat1(saidOf(rvAs)).slice(0, 60)} · ${flat1(saidOf(rvA2)).slice(0, 70)} · ${flat1(saidOf(rvAs2)).slice(0, 40)} · ${modalOf(rvC)?.modal} · rows ${fbRows.length}`);

    // 12 · the wind-down post: the GM answered first; then, for everyone, the
    // run hour by hour from its log (quiet hours said, the last hour so far,
    // the clock's own lines left out), the story so far and the review
    const chQW = chanQ('CQW', 'q-wind');
    const startW = Date.now() - (2 * 3600000 + 30 * 60000);
    dbHandle.prepare("INSERT OR REPLACE INTO quests (guild_id, number, name, status, kind, created_at, run_channel_id, gm_id, started_at, winding_down) VALUES ('G1', 977, 'Cellar Watch', 'active', 'encounter', ?, 'CQW', 'U1', ?, 0)").run(startW, startW);
    dbHandle.prepare("INSERT OR REPLACE INTO quest_members (guild_id, number, user_id, state) VALUES ('G1', 977, ?, 'party')").run(QA);
    for (const [at, kind, text] of [[600000, 'rp', 'Ash: we hold the stair'], [1200000, 'combat', 'A rat bites Ash'], [1500000, 'remind', 'Time check — 0h 25m'], [1800000, 'talk', 'brb tea'], [7800000, 'note', 'The cellar door gives']])
      dbHandle.prepare("INSERT INTO quest_events (guild_id, number, at_ms, kind, text, wall_at) VALUES ('G1', 977, ?, ?, ?, ?)").run(at, kind, text, startW + at);
    n0 = markQ();
    const wd = await gmQ({ commandName: 'run', options: { _group: 'time', _sub: 'winddown', name: '977' } });
    await settle();
    const wdMsgs = newIn('CQW', n0);
    const wdText = wdMsgs.map(m => m.content).join('\n');
    const wdLast = wdMsgs[wdMsgs.length - 1];
    const iH1 = wdText.indexOf('\u{1F4FB} **Hour 1**'), iH2 = wdText.indexOf('\u{1F4FB} **Hour 2** — _quiet, nothing logged._'), iH3 = wdText.indexOf('\u{1F4FB} **Hour 3** (so far)');
    ok('/run time winddown answers the GM, then posts in the run’s room for all: the run hour by hour in order — a quiet hour said, the last one so far, the clock’s lines and table talk left out — then the story so far and 📝 Review this run',
      /is winding down/.test(saidOf(wd)) && wd.i.deferred === true && idsOf(wd.replies[0]).includes('rend:ok:977:w')
        && /is winding down\. The story is told/.test(wdText) && /The run, hour by hour/.test(wdText)
        && iH1 >= 0 && iH2 > iH1 && iH3 > iH2 && wdText.indexOf('Ash: we hold the stair') > iH1 && wdText.indexOf('A rat bites Ash') < iH2 && wdText.indexOf('The cellar door gives') > iH3
        && !/Time check/.test(wdText) && !/brb tea/.test(wdText)
        && (wdLast?.files || []).length === 1 && idsOf(wdLast).includes('fbq:977') && /Review this run/.test(wdLast?.content || '')
        && dbHandle.prepare("SELECT winding_down FROM quests WHERE guild_id='G1' AND number=977").get().winding_down === 1,
      `${flat1(saidOf(wd)).slice(0, 80)} · ${wdMsgs.length} msgs · ${flat1(wdText).slice(0, 600)} · files ${(wdLast?.files || []).length} [${idsOf(wdLast)}]`);
    n0 = markQ();
    const wr = await gmQ({ commandName: 'run', options: { _group: 'time', _sub: 'resume', name: '977' } });
    const wrMsgs = newIn('CQW', n0);
    ok('resumed, the room is told the run goes on — no summaries, no review',
      /running again/.test(saidOf(wr)) && wrMsgs.length === 1 && /running again/.test(wrMsgs[0].content) && !/hour by hour/.test(wrMsgs[0].content),
      `${flat1(saidOf(wr))} · ${wrMsgs.map(m => flat1(m.content)).join(' | ')}`);
    dbHandle.prepare("UPDATE quests SET status='completed' WHERE guild_id='G1' AND number=977").run();

    // 13 · an instance keeps the clock a quest has: the hourly summary, the
    // quarter-hour time check
    const chQE = chanQ('CQE', 'q-instance');
    const startE = Date.now() - 70 * 60000;
    dbHandle.prepare("INSERT OR REPLACE INTO quests (guild_id, number, name, status, kind, created_at, run_channel_id, gm_id, started_at, paused, last_recap_ms, last_tick_ms) VALUES ('G1', 978, 'Night Watch', 'active', 'encounter', ?, 'CQE', 'U1', ?, 0, 0, 0)").run(startE, startE);
    dbHandle.prepare("INSERT INTO quest_events (guild_id, number, at_ms, kind, text, wall_at) VALUES ('G1', 978, 300000, 'note', 'Torches lit', ?)").run(startE + 300000);
    n0 = markQ();
    await questTickQ();
    const recapE = newIn('CQE', n0).find(m => /\u{1F4FB}/u.test(m.content));
    const elapsedE = Date.now() - startE;
    dbHandle.prepare("UPDATE quests SET last_recap_ms=?, last_tick_ms=? WHERE guild_id='G1' AND number=978").run(elapsedE, elapsedE - 16 * 60000);
    n0 = markQ();
    await questTickQ();
    const checkE = newIn('CQE', n0).find(m => /⏱️/u.test(m.content));
    ok('an instance gets the hourly summary and the quarter-hour time check, as a quest does',
      !!recapE && /Night Watch/.test(recapE.content) && /The last hour/.test(recapE.content) && /Torches lit/.test(recapE.content)
        && !!checkE && /elapsed/.test(checkE.content),
      `${flat1(recapE?.content).slice(0, 160)} · ${flat1(checkE?.content).slice(0, 100)}`);
    dbHandle.prepare("UPDATE quests SET status='completed' WHERE guild_id='G1' AND number=978").run();

    // 14 · the 5e moves: a grab is Athletics against the better of Athletics
    // and Acrobatics, no wounds; the escape the same the other way, a tie
    // keeping the hold; the holder's turn an attack with Release, no Maintain,
    // and the captive fair game; a feint Deception against Insight, winning
    // advantage on the next attack on them; a disarm the attack roll against
    // the grip; the answers to a blow not used
    const g5q = lastClient?.guilds?.cache?.get('G5');
    if (g5q) {
      const c5q = new FakeChannel('C5Q', 0, 'q-5e', g5q); channelsById.set('C5Q', c5q);
      const f5q = (uid, options) => fire({ guild: g5q, channel: c5q, userId: uid, commandName: 'fight', options });
      const act5 = async (uid, options) => { const r = await f5q(uid, options); const m = modalOf(r); return m ? fire({ guild: g5q, channel: c5q, isModal: true, customId: m.modal, fields: { action: '', speech: '' }, userId: uid }) : r; };
      const U5A = '500000000000000201', U5B = '500000000000000202';
      dbHandle.prepare("INSERT OR REPLACE INTO characters (guild_id, user_id, str, con, dex, int, wis, cha, lck, hp_current, level, proficient) VALUES ('G5', ?, 16, 12, 10, 10, 10, 12, 0, 12, 1, ?)").run(U5A, JSON.stringify({ skills: ['athletics'] }));
      dbHandle.prepare("INSERT OR REPLACE INTO characters (guild_id, user_id, str, con, dex, int, wis, cha, lck, hp_current, level, proficient) VALUES ('G5', ?, 10, 12, 14, 10, 12, 10, 0, 12, 1, ?)").run(U5B, JSON.stringify({ skills: ['acrobatics'] }));
      dbHandle.prepare("INSERT OR REPLACE INTO npcs (guild_id, name, str, con, dex, wis, lck, hp_current, int, cha) VALUES ('G5', 'Qbrute', 16, 12, 10, 10, 0, 20, 6, 8)").run();
      const fight5 = () => fightRowQ('C5Q', 'G5');
      const fx5 = () => JSON.parse(fight5()?.effect_state || '{}');
      armQ('C5Q', [U5A, U5B], {}, 'G5');
      const g1 = await withDice([10], () => f5q(U5A, { _sub: 'act', action: 'grapple', target: U5B }));
      const g2 = await withDice([10], () => f5q(U5B, { _sub: 'act', action: 'save' }));
      const grab5 = JSON.parse(fight5()?.grapples || '{}');
      const rows5 = [...g1.replies, ...g2.replies].flatMap(x => labelsOf(x));
      const said5 = `${allOf(g1)} ${allOf(g2)}`;
      ok('5e: a grab is Athletics (+5) against the better of Athletics and Acrobatics (+4) — 15 against 14 holds, with no wound; the save is offered as Athletics/Acrobatics',
        /\+Athletics/.test(said5) && /\*\*Acrobatics\*\*/.test(said5) && /is \*\*grappled\*\*/.test(saidOf(g2)) && grab5[U5B] === U5A
          && !/wound/i.test(saidOf(g2)) && JSON.parse(fight5().hp_state)[U5B] === 10 && rows5.some(l => /Athletics\/Acrobatics/.test(l)),
        `${flat1(saidOf(g1)).slice(0, 240)} · ${flat1(saidOf(g2)).slice(-300)} · ${JSON.stringify(grab5)} · [${rows5.join(' | ')}] · hp ${fight5().hp_state} · wound ${/wound/i.test(saidOf(g2))} · +Ath ${/\+Athletics/.test(said5)} · **Acro** ${/\*\*Acrobatics\*\*/.test(said5)}`);
      const e1 = await withDice([11, 12], () => f5q(U5B, { _sub: 'act', action: 'escape' }));
      const heldStill = JSON.parse(fight5()?.grapples || '{}')[U5B] === U5A;
      const e1ids = e1.replies.flatMap(x => idsOf(x));
      const mt = await act5(U5A, { _sub: 'act', action: 'maintain' });
      ok('5e: the escape is the better skill against the holder’s Athletics — a tie keeps the hold, no wound; the holder’s turn is an attack with Release and no Maintain, and Maintain is refused',
        /\*\*Athletics\*\* hold/.test(saidOf(e1)) && /a tie keeps the hold/.test(saidOf(e1)) && heldStill && JSON.parse(fight5().hp_state)[U5B] === 10
          && e1ids.includes('grpfree') && !e1ids.includes('fact:maintain') && e1ids.some(i => /^fatk:/.test(i))
          && /needs no keeping/.test(saidOf(mt)),
        `${flat1(saidOf(e1)).slice(0, 420)} · [${e1ids.join(',')}] · ${flat1(saidOf(mt)).slice(0, 100)}`);
      const sc0 = await f5q(U5A, { _sub: 'atk', stat: 'str', target: U5B });
      const scM = modalOf(sc0);
      const sc1 = scM ? await withDice([15], () => fire({ guild: g5q, channel: c5q, isModal: true, customId: scM.modal, fields: { action: '', speech: '' }, userId: U5A })) : sc0;
      ok('5e: a holder may strike the one they hold',
        !/cannot strike their captive/.test(saidOf(sc0) + saidOf(sc1)) && new RegExp(`strikes at \\*\\*user${U5B}\\*\\* \u2014 \\*\\*\\d+\\*\\* vs \\*\\*AC \\d+\\*\\*`).test(saidOf(sc1)) && /\(\*\*AC\*\*\)/.test(saidOf(sc1)) && !/undefined/.test(saidOf(sc1)),
        `${flat1(saidOf(sc0)).slice(0, 100)} · ${flat1(saidOf(sc1)).slice(0, 200)}`);
      armQ('C5Q', [U5A, U5B], {}, 'G5');
      const ft1 = await withDice([15], () => f5q(U5A, { _sub: 'act', action: 'feint', target: U5B, feint: 'a glance to the left' }));
      const ft2 = await withDice([5], () => f5q(U5B, { _sub: 'act', action: 'insight' }));
      const edge = !!fx5()[U5A]?.[`feintEdge:${U5B}`];
      const hpAfterFeint = JSON.parse(fight5().hp_state)[U5B];
      await fire({ guild: g5q, channel: c5q, userId: 'U1', commandName: 'fight', options: { _sub: 'skip' } });
      const at0 = await f5q(U5A, { _sub: 'atk', stat: 'str', target: U5B });
      const atM = modalOf(at0);
      const at1 = atM ? await withDice([8, 17], () => fire({ guild: g5q, channel: c5q, isModal: true, customId: atM.modal, fields: { action: '', speech: '' }, userId: U5A })) : at0;
      ok('5e: a feint is Deception against Insight — taken in, no blow lands and the feinter’s next attack on them has advantage, spent by that attack',
        /\+Deception/.test(allOf(ft1)) && /\*\*Insight\*\*/.test(saidOf(ft2)) && /taken in/.test(saidOf(ft2)) && edge && hpAfterFeint === 10
          && /\(advantage\) \u2014 \u{1F3AD} the feint pays off/u.test(saidOf(at1)) && /\*\*22\*\* vs/.test(saidOf(at1)) && !fx5()[U5A]?.[`feintEdge:${U5B}`],
        `${flat1(allOf(ft1)).slice(0, 200)} · ${flat1(saidOf(ft2)).slice(0, 300)} · edge ${edge} · ${flat1(allOf(at1)).slice(0, 300)}`);
      armQ('C5Q', [U5A, 'npc:Qbrute'], {}, 'G5');
      const ds = await withDice([12, 9], () => act5(U5A, { _sub: 'act', action: 'disarm', target_npc: 'Qbrute' }));
      const df = await act5(U5A, { _sub: 'act', action: 'deflect' });
      ok('5e: a disarm is the attack roll (+5) against the better grip (+3) — taken, the turn after goes to retrieving it, no wound and no price; deflecting is not a 5e answer',
        /\*\*attack\*\*\): 1d20\+attack → \[12\] \+5 = \*\*17\*\*/.test(saidOf(ds)) && /grip\): \*\*12\*\*/.test(saidOf(ds)) && /spins from/.test(saidOf(ds)) && !!fx5()['npc:Qbrute']?.disarmed
          && !/price/i.test(saidOf(ds)) && JSON.parse(fight5().hp_state)['npc:Qbrute'] === 10 && JSON.parse(fight5().hp_state)[U5A] === 10
          && /Armour Class takes the blow/.test(saidOf(df)),
        `${flat1(saidOf(ds)).slice(0, 400)} · ${JSON.stringify(fx5())} · ${flat1(saidOf(df)).slice(0, 100)}`);
      endQ('C5Q', 'G5');
    } else ok('5e: the moves walk needs the 5e guild', false, 'no G5');

    // 15 · the question bank: a GM's; a star marks the right answer, one star
    // only; listed, read, set as a quiz, answered, and taken out again
    const qz0 = await plQ(QA, { commandName: 'quiz', options: { _sub: 'add', category: 'Probe Lore' } });
    const qz1 = await gmQ({ commandName: 'quiz', options: { _sub: 'add', category: 'Probe Lore', difficulty: 'easy', explain: 'Seven orders stand.' } });
    const qzM = modalOf(qz1);
    const qz2 = qzM ? await submitQ(qzM.modal, 'U1', chQ, { q: 'How many knightly orders are there?', a1: '* 7', a2: '5', a3: '', a4: '' }) : null;
    const qid = Number((/#(\d+)/.exec(saidOf(qz2)) || [])[1]) || 0;
    const qz3m = modalOf(await gmQ({ commandName: 'quiz', options: { _sub: 'add', category: 'Probe Lore' } }));
    const qz3 = qz3m ? await submitQ(qz3m.modal, 'U1', chQ, { q: 'No star?', a1: '3', a2: '4', a3: '', a4: '' }) : null;
    const qz4m = modalOf(await gmQ({ commandName: 'quiz', options: { _sub: 'add', category: 'Probe Lore' } }));
    const qz4 = qz4m ? await submitQ(qz4m.modal, 'U1', chQ, { q: 'Two stars?', a1: '* 3', a2: '* 4', a3: '', a4: '' }) : null;
    const qzL = await gmQ({ commandName: 'quiz', options: { _sub: 'list', category: 'Probe Lore' } });
    const qzS = await gmQ({ commandName: 'quiz', options: { _sub: 'show', id: qid } });
    ok('/quiz add is a GM’s: the form saves a question with its starred answer; no star among several, or two stars, is refused; list and show read it back',
      /question bank is a GM tool/.test(saidOf(qz0)) && !!qzM && /^quizadd:/.test(qzM.modal) && qid > 0 && /in \*\*Probe Lore\*\* — 2 options/.test(saidOf(qz2))
        && /Star the right answer/.test(saidOf(qz3)) && /Only one answer can be starred/.test(saidOf(qz4))
        && /Probe Lore/.test(saidOf(qzL)) && /How many knightly orders/.test(saidOf(qzS)) && /7/.test(saidOf(qzS)),
      `${flat1(saidOf(qz0)).slice(0, 60)} · ${qzM?.modal} · ${flat1(saidOf(qz2))} · ${flat1(saidOf(qz3))} · ${flat1(saidOf(qz4))} · ${flat1(saidOf(qzL)).slice(0, 120)} · ${flat1(saidOf(qzS)).slice(0, 160)}`);
    const chQZ = chanQ('CQZ', 'q-quiz');
    n0 = markQ();
    const qzT = await gmQ({ commandName: 'quiz', options: { _sub: 'start', category: 'Probe Lore', count: 1, player: QA } }, chQZ);
    await settle();
    const scene = [...newIn('CQZ', n0), ...(qzT.replies || [])].find(m => idsOf(m).some(i => i.startsWith('storypick:')));
    const pickIds = scene ? idsOf(scene).filter(i => i.startsWith('storypick:')) : [];
    const pickLabels = scene ? labelsOf(scene).filter((_, i) => idsOf(scene)[i]?.startsWith('storypick:')) : [];
    const rightId = pickIds[pickLabels.findIndex(l => /^7\b/.test(String(l).trim()))] || pickIds[0];
    const wrongPress = pickIds.length ? await pressQ(rightId, QB, chQZ, scene) : null;
    n0 = markQ();
    const rightPress = pickIds.length ? await pressQ(rightId, QA, chQZ, scene) : null;
    await settle();
    const afterQuiz = `${saidOf(rightPress)} ${newIn('CQZ', n0).map(m => m.content).join(' ')}`;
    const seenRow = dbHandle.prepare("SELECT * FROM quiz_seen WHERE guild_id='G1' AND user_id=? AND question_id=?").get(QA, qid);
    ok('/quiz start sets the bank’s question for a player: the buttons are theirs alone; the right answer is marked right and remembered as seen',
      pickIds.length >= 2 && !!wrongPress && wrongPress.replies.some(x => x.ephemeral) && !!seenRow && Number(seenRow.right_answer) === 1
        && /1\s*\/\s*1|right|correct|✅/i.test(afterQuiz),
      `[${pickLabels.join('|')}] · ${flat1(saidOf(wrongPress)).slice(0, 80)} · ${flat1(afterQuiz).slice(0, 240)} · ${JSON.stringify(seenRow)}`);
    const qzAsk = await gmQ({ commandName: 'quiz', options: { _sub: 'remove', id: qid } });
    const qzYes = idsOf(qzAsk.replies[0]).find(i => /^confirm:/.test(i));
    const keptAsked = !!dbHandle.prepare("SELECT 1 FROM quiz_questions WHERE guild_id='G1' AND id=?").get(qid);
    const qzR = qzYes ? await pressQ(qzYes, 'U1', chQ, { id: nextId(), content: saidOf(qzAsk), components: [] }) : null;
    ok('/quiz remove asks first, then takes the question out of the bank',
      /Delete question/.test(saidOf(qzAsk)) && keptAsked && !!qzYes && !dbHandle.prepare("SELECT 1 FROM quiz_questions WHERE guild_id='G1' AND id=?").get(qid) && /deleted/i.test(saidOf(qzR)),
      `${flat1(saidOf(qzAsk)).slice(0, 80)} · ${qzYes} · ${flat1(saidOf(qzR)).slice(0, 120)}`);

    // 16 · the audit books: each kind of change to its own shelf, and one
    // with no shelf of its own to the audit channel
    const chQR = chanQ('CQR', 'q-ranks'), chQI = chanQ('CQI', 'q-items'), chQA = chanQ('CQA', 'q-audit');
    const cfgBefore = dbHandle.prepare("SELECT audit_routes, roll_audit_channel_id FROM guild_config WHERE guild_id='G1'").get();
    dbHandle.prepare("UPDATE guild_config SET audit_routes=?, roll_audit_channel_id='CQA' WHERE guild_id='G1'").run(JSON.stringify({ ranks: 'CQR', items: 'CQI' }));
    n0 = markQ();
    await gmQ({ commandName: 'standing', options: { _group: 'merit', _sub: 'add', user: QA, amount: 2 } });
    await gmQ({ commandName: 'char', options: { _sub: 'give', user: QA, item: 'Probe rope' } });
    await gmQ({ commandName: 'gm', options: { _sub: 'dc', stat: 'str', dc: 10, target: QA } });
    await settle();
    const inR = newIn('CQR', n0).map(m => m.content).join('\n'), inI = newIn('CQI', n0).map(m => m.content).join('\n'), inA = newIn('CQA', n0).map(m => m.content).join('\n');
    ok('the audit books: a merit to the Advancement shelf, an item to the Items shelf, a called check — no shelf of its own here — to the audit channel',
      new RegExp(`<@${QA}> earned \\*\\*2\\*\\* merits`).test(inR) && new RegExp(`<@${QA}> received \\*\\*Probe rope\\*\\*`).test(inI)
        && /Check called/.test(inA) && !/Probe rope/.test(inR) && !/earned/.test(inI),
      `R: ${flat1(inR).slice(0, 120)} · I: ${flat1(inI).slice(0, 120)} · A: ${flat1(inA).slice(0, 160)}`);
    dbHandle.prepare("UPDATE guild_config SET audit_routes=?, roll_audit_channel_id=? WHERE guild_id='G1'").run(cfgBefore?.audit_routes ?? null, cfgBefore?.roll_audit_channel_id ?? null);

    // 17 · rests: a schedule passes over a party mid-run and restores the
    // rest; a run wound down lets its party rest; the typed short and long
    // rests by the server's amounts
    dbHandle.prepare("INSERT OR REPLACE INTO quests (guild_id, number, name, status, kind, created_at, run_channel_id, gm_id, winding_down) VALUES ('G1', 979, 'Rest Road', 'active', 'quest', ?, 'CQ1', 'U1', 0)").run(Date.now());
    dbHandle.prepare("INSERT OR REPLACE INTO quest_members (guild_id, number, user_id, state) VALUES ('G1', 979, ?, 'party')").run(QB);
    dbHandle.prepare("UPDATE characters SET hp_current=2 WHERE guild_id='G1' AND user_id IN (?,?)").run(QA, QB);
    const ar0 = await gmQ({ commandName: 'config', options: { _group: 'mechanics', _sub: 'autorest', action: 'add', name: 'ProbeRest', hours: 6, hp: '100%' } });
    const ar1 = await gmQ({ commandName: 'config', options: { _group: 'mechanics', _sub: 'autorest', action: 'run', name: 'ProbeRest' } });
    const hpA1 = charQ(QA).hp_current, hpB1 = charQ(QB).hp_current;
    dbHandle.prepare("UPDATE quests SET winding_down=1 WHERE guild_id='G1' AND number=979").run();
    const ar2 = await gmQ({ commandName: 'config', options: { _group: 'mechanics', _sub: 'autorest', action: 'run', name: 'ProbeRest' } });
    const hpB2 = charQ(QB).hp_current;
    const outOf = (r) => Number((/left \*\*(\d+)\*\* out on quests/.exec(saidOf(r)) || [])[1]) || 0;
    ok('a rest schedule restores those free and passes over a party mid-run, saying so; wound down, the run lets its party rest',
      /Added/.test(saidOf(ar0)) && hpA1 > 2 && hpB1 === 2 && outOf(ar1) >= 1 && hpB2 > 2 && outOf(ar2) === outOf(ar1) - 1,
      `${flat1(saidOf(ar0)).slice(0, 80)} · ${flat1(saidOf(ar1)).slice(0, 160)} · A ${hpA1} B ${hpB1}→${hpB2} · ${flat1(saidOf(ar2)).slice(0, 120)}`);
    dbHandle.prepare("UPDATE quests SET status='completed' WHERE guild_id='G1' AND number=979").run();
    await gmQ({ commandName: 'config', options: { _group: 'mechanics', _sub: 'autorest', action: 'remove', name: 'ProbeRest' } });
    const typedQ = async (text, uid) => {
      const got = [];
      const msg = { content: text, author: { id: uid, bot: false }, guild, channel: chQ, channelId: chQ.id, member: plainOfQ(uid), attachments: { size: 0, first: () => null }, client,
        reply: async (p) => { got.push(typeof p === 'string' ? p : (p?.content || '')); return { id: nextId() }; } };
      for (const fn of listeners.messageCreate || []) { try { await fn(msg); } catch (e) { loggedQ.push(`typed ${text}: ${e.message}`); } }
      return got.join('\n');
    };
    dbHandle.prepare("UPDATE characters SET hp_current=1, rerolls_current=0 WHERE guild_id='G1' AND user_id=?").run(QC);
    const sr = await typedQ('!srest', QC);
    const hpS = charQ(QC).hp_current;
    const lr = await typedQ('!lrest', QC);
    const hpL = charQ(QC).hp_current;
    const lrOther = await typedQ(`!lrest <@${QA}>`, QC);
    ok('the typed rests: a short rest brings HP up to half, a long rest to full; a player cannot rest someone else',
      /Short Rest/.test(sr) && hpS > 1 && /Long Rest/.test(lr) && hpL > hpS && /Only GMs can apply rests to other players/.test(lrOther),
      `${flat1(sr).slice(0, 100)} ${hpS} · ${flat1(lr).slice(0, 100)} ${hpL} · ${flat1(lrOther).slice(0, 80)}`);

    // 18 · lore: written in a form, sent to the GMs' approvals with its
    // buttons; a GM approves or turns it down with a reason; a player cannot
    const chQL = chanQ('CQL', 'q-approvals');
    const apBefore = dbHandle.prepare("SELECT approval_channel_id, approval_routes FROM guild_config WHERE guild_id='G1'").get();
    dbHandle.prepare("UPDATE guild_config SET approval_channel_id='CQL', approval_routes=NULL WHERE guild_id='G1'").run();
    const lo0 = await plQ(QA, { commandName: 'char', options: { _sub: 'lore' } });
    n0 = markQ();
    const lo1 = await submitQ('loresubmit', QA, chQ, { body: 'Born under the grey moon of the marches.' });
    await settle();
    const loreCard = newIn('CQL', n0).find(m => idsOf(m).includes(`loreok:${QA}`));
    const loreIds = loreCard ? idsOf(loreCard) : [], loreText = loreCard?.content || '';
    const loPl = await pressQ(`loreok:${QA}`, QB, chQL, loreCard);
    const loGm = await pressQ(`loreok:${QA}`, 'U1', chQL, loreCard);
    const loreA = dbHandle.prepare("SELECT * FROM lore WHERE guild_id='G1' AND user_id=?").get(QA);
    await submitQ('loresubmit', QB, chQ, { body: 'A thief of names.' });
    await settle();
    const loNo = await pressQ(`loreno:${QB}`, 'U1', chQL);
    const loRej = await submitQ(`lorereject:${QB}`, 'U1', chQL, { reason: 'Too grim for the marches.' });
    const loreB = dbHandle.prepare("SELECT * FROM lore WHERE guild_id='G1' AND user_id=?").get(QB);
    ok('lore: the form, the card in approvals with Approve and Reject; only a GM decides — approved it is marked so, turned down it keeps the reason',
      !!modalOf(lo0) && /Lore sent to <#CQL>/.test(saidOf(lo1)) && !!loreCard && /Born under the grey moon/.test(loreText) && loreIds.includes(`loreno:${QA}`) && /Approved/.test(loreCard.content)
        && /Only GMs can decide on lore/.test(saidOf(loPl)) && /Lore approved/.test(saidOf(loGm)) && loreA?.state === 'approved'
        && !!modalOf(loNo) && loreB?.state === 'rejected' && /Too grim/.test(loreB?.reason || ''),
      `${modalOf(lo0)?.modal} · ${flat1(saidOf(lo1)).slice(0, 80)} · card ${!!loreCard} ${flat1(loreText).slice(0, 60)} [${loreIds}] · ${flat1(saidOf(loPl)).slice(0, 50)} · ${flat1(saidOf(loGm)).slice(0, 60)} · ${loreA?.state} · ${modalOf(loNo)?.modal} · ${loreB?.state} ${loreB?.reason}`);
    dbHandle.prepare("UPDATE guild_config SET approval_channel_id=?, approval_routes=? WHERE guild_id='G1'").run(apBefore?.approval_channel_id ?? null, apBefore?.approval_routes ?? null);

    guild.members.fetch = realFetchQ;
    const threwQ = loggedQ.filter(l => /ReferenceError|TypeError|is not a function|Cannot read|is not defined|SqliteError|no such column|Invalid Form Body/.test(l));
    console.error = realErrQ;
    ok('nothing in the Q walk threw, and nothing went out over 2,000', threwQ.length === 0, threwQ.slice(0, 4).join('\n        '));
  }

  // ── Build R (2026-11-17): every word in the record, in its parts; the Raw
  // box on every form; the story printed by rule 1, named, in parts; talk
  // cut before mended once; the forums split — gm-daily, gm-weekly,
  // gm-monthly, chronicle — and the waiting list with dates and links ──
  if (dbHandle) {
    const realErrR = console.error; const loggedR = [];
    console.error = (...a) => { loggedR.push(a.map(x => (x && x.stack) ? x.stack.split('\n').slice(0, 2).join(' | ') : String(x)).join(' ')); };
    const realNowR = Date.now, realFetchR = guild.members.fetch;
    try {
      const idsOf = (m) => (m?.components || []).flatMap(row => ((row._d || row).components || []).map(b => (b._d || b).customId || ''));
      const saidOf = (r) => (r?.replies || []).map(x => x.content || '').join('\n');
      const modalOf = (r) => (r?.replies || []).find(x => x.modal)?.modal || null;
      const modalFieldsOf = (r) => (r?.replies || []).find(x => x.modal)?.modalFields || {};
      const settle = async () => { for (let i = 0; i < 80; i++) await new Promise(r => setImmediate(r)); };
      const sinceIn = (cid, n) => sent.slice(n).filter(x => x.channel === cid).map(x => x.msg);
      const flat1 = (t) => String(t || '').replace(/\s+/g, ' ');
      const woven = (buf) => { try { const b = Buffer.from(buf); return JSON.parse(b.slice(b.indexOf('DDICESCROLLv1') + 13).toString('utf8')); } catch { return null; } };
      const filesOf = (r) => (r?.replies || []).flatMap(x => x.files || []);
      const segsOf = (row) => { try { return JSON.parse(row?.parts || 'null'); } catch { return null; } };
      const tickR = async () => { for (const t of ticks.filter(t => /questTick/.test(String(t.fn)))) { try { await t.fn(); } catch (e) { loggedR.push(`tick: ${e.message}`); } } await settle(); };
      const chR = new FakeChannel('CR1', 0, 'r-walk', guild); channelsById.set('CR1', chR);
      const roomR = new FakeChannel('TR1', 11, 'r-room', guild); roomR._isThread = true; roomR.parentId = 'CR1'; channelsById.set('TR1', roomR);
      const tR = Date.now() - 3600000;
      dbHandle.prepare("INSERT OR REPLACE INTO quests (guild_id, number, name, status, kind, created_at, run_channel_id, run_thread_id, gm_id, started_at, record_all, paused) VALUES ('G1', 990, 'Raw Road', 'active', 'quest', ?, 'CR1', 'TR1', 'U1', ?, 1, 0)").run(tR, tR);
      const evR = (kind) => dbHandle.prepare("SELECT * FROM quest_events WHERE guild_id='G1' AND number=990 AND kind=? ORDER BY id").all(kind);
      const RPL = '100000000000000301';
      guild.members.fetch = async (uid) => { const mb = await realFetchR(uid); if (uid === RPL) { mb.permissions = { has: () => false }; mb.roles = { cache: new Map() }; } return mb; };
      const plainR = { id: RPL, displayName: `user${RPL}`, roles: { cache: new Map() }, permissions: { has: () => false } };
      dbHandle.prepare("INSERT OR REPLACE INTO characters (guild_id, user_id, str, con, dex, wis, lck, hp_current, rerolls_current) VALUES ('G1', ?, 3, 3, 3, 3, 3, 10, 0)").run(RPL);

      // 1 · /rp: Raw after the speech; a GM's box has it where Dice was
      const boxPl = await fire({ commandName: 'rp', options: {}, userId: RPL, member: plainR, channel: chR });
      const boxGm = await fire({ commandName: 'rp', options: {}, userId: 'U1', channel: chR });
      ok('/rp\u2019s box has Raw after the speech: a player\u2019s keeps Dice, a GM\u2019s has Raw where Dice was and the To picker',
        ['action', 'speech', 'raw', 'roll', 'dice'].every(k => k in modalFieldsOf(boxPl)) && !('to' in modalFieldsOf(boxPl))
          && ['action', 'speech', 'raw', 'roll', 'to'].every(k => k in modalFieldsOf(boxGm)) && !('dice' in modalFieldsOf(boxGm)),
        `${JSON.stringify(Object.keys(modalFieldsOf(boxPl)))} · ${JSON.stringify(Object.keys(modalFieldsOf(boxGm)))}`);
      let before = sent.length;
      await fire({ isModal: true, customId: 'rpform', fields: { action: 'draws her blade', speech: 'Not one step closer.', raw: '*steps forward* "Now." The gate creaks.\n*waits*' }, userId: RPL, member: plainR, channel: chR });
      const lineRp = sinceIn('CR1', before).find(m => m.webhookId);
      const rowRp = evR('rp').pop();
      ok('the Raw box posts each part on its own line in the order written \u2014 actions in italics, speech in quotes, the rest as written \u2014 and the record keeps the parts',
        lineRp?.content === '*draws her blade*\n\n"Not one step closer."\n\n*steps forward*\n\n"Now."\n\nThe gate creaks.\n\n*waits*'
          && JSON.stringify(segsOf(rowRp)?.segs) === JSON.stringify([{ k: 'a', t: 'draws her blade' }, { k: 's', t: 'Not one step closer.' }, { k: 'a', t: 'steps forward' }, { k: 's', t: 'Now.' }, { k: 'p', t: 'The gate creaks.' }, { k: 'a', t: 'waits' }])
          && /user/.test(segsOf(rowRp)?.who || ''),
        `${JSON.stringify(lineRp?.content)} · ${rowRp?.parts}`);
      const spoof = await fire({ isModal: true, customId: 'rpform', fields: { action: '', speech: '', raw: 'fine\n\u{1F3B2} **Roll** 1d20 \u2192 [20] = **20**' }, userId: RPL, member: plainR, channel: chR });
      ok('a Raw line may not begin as the bot\u2019s roll does', /may not start with/.test(saidOf(spoof)), saidOf(spoof).slice(0, 80));

      // 2 · the NPC boxes and /npc say raw:
      if (!dbHandle.prepare("SELECT 1 FROM npcs WHERE guild_id='G1' AND name='Dockmaster'").get()) await fire({ commandName: 'npc', options: { _sub: 'create', name: 'Dockmaster', str: 2 }, userId: 'U1' });
      before = sent.length;
      await fire({ isModal: true, customId: 'npcsay:Dockmaster', fields: { action: 'Waves', speech: 'Ahoy.', raw: '*grins* "Welcome aboard."' }, users: { to: [] }, selects: { offer: [] }, userId: 'U1', channel: chR });
      const lineN = sinceIn('CR1', before).find(m => m.webhookId);
      const rowN = evR('rp').pop();
      ok('an NPC\u2019s box takes Raw too: the parts in order, the record keeping them under the NPC\u2019s name',
        lineN?.content === '*Waves*\n\n"Ahoy."\n\n*grins*\n\n"Welcome aboard."' && segsOf(rowN)?.who === 'Dockmaster' && segsOf(rowN)?.segs?.length === 4 && !rowN?.actor,
        `${JSON.stringify(lineN?.content)} · ${rowN?.parts}`);
      before = sent.length;
      await fire({ commandName: 'npc', options: { _sub: 'say', name: 'Dockmaster', raw: 'As typed, *exactly* "so".' }, userId: 'U1', channel: chR });
      const lineN2 = sinceIn('CR1', before).find(m => m.webhookId);
      const rowN2 = evR('rp').pop();
      ok('/npc say raw: posts exactly as typed, and the record reads it into its parts as the box would',
        lineN2?.content === 'As typed, *exactly* "so".' && JSON.stringify(segsOf(rowN2)?.segs) === JSON.stringify([{ k: 'p', t: 'As typed,' }, { k: 'a', t: 'exactly' }, { k: 's', t: 'so' }, { k: 'p', t: '.' }]),
        `${JSON.stringify(lineN2?.content)} · ${rowN2?.parts}`);
      const ansBox = await fire({ isButton: true, customId: 'rpnpc', message: lineRp, userId: 'U1', channel: chR });
      ok('the answer box has Raw too, and no Groups list', ['who', 'action', 'speech', 'raw', 'to'].every(k => k in modalFieldsOf(ansBox)) && !('groups' in modalFieldsOf(ansBox)), JSON.stringify(Object.keys(modalFieldsOf(ansBox))));

      // 3 · a target's strike form
      await fire({ commandName: 'target', options: { _sub: 'create', name: 'Raw gate', stat: 'str', dc: 12 }, userId: 'U1', channel: chR });
      const tg = dbHandle.prepare("SELECT * FROM temp_targets WHERE guild_id='G1' AND name='Raw gate' ORDER BY at DESC").get();
      const tgCard = tg ? sentById.get(tg.card_id || tg.message_id) : null;
      const tgPress = await fire({ isButton: true, customId: idsOf(tgCard)[0] || 'tgtatk', message: tgCard, userId: 'U2', channel: chR });
      const realRandR = Math.random; Math.random = () => 0.5;
      const tgHit = modalOf(tgPress) ? await fire({ isModal: true, fromMessage: true, customId: modalOf(tgPress), fields: { action: 'swings', speech: 'Have at you!', raw: '*ducks under* "Now!"' }, message: tgCard, userId: 'U2', channel: chR }) : { replies: [] };
      Math.random = realRandR;
      const rowTg = evR('rp').pop();
      ok('a target\u2019s strike form has Raw: the card carries the parts in order and the record keeps them',
        'raw' in modalFieldsOf(tgPress) && /\*swings\*\n\u201CHave at you!\u201D\n\*ducks under\*\n\u201CNow!\u201D/.test(saidOf(tgHit)) && JSON.stringify(segsOf(rowTg)?.segs?.map(s => s.k)) === '["a","s","a","s"]',
        `${JSON.stringify(Object.keys(modalFieldsOf(tgPress)))} · ${flat1(saidOf(tgHit)).slice(0, 140)} · ${rowTg?.parts}`);

      // 4 · talk kept whole; talk cut before, mended once
      const mkR = (text, uid = 'U2') => ({ id: nextId(), content: text, author: { id: uid, bot: false, username: `user${uid}` }, guild, channel: roomR, channelId: 'TR1', member: { id: uid, displayName: `Hero${uid}`, roles: { cache: new Map() }, permissions: { has: () => true } }, attachments: { size: 0, first: () => null }, client, reply: async () => ({ id: nextId() }) });
      const longTalk = `*leans on the rail* "${'The sea is wide and the night is long. '.repeat(14).trim()}" and then some.`;
      const mT = mkR(longTalk);
      for (const fn of listeners.messageCreate || []) await fn(mT);
      await settle();
      const rowT = dbHandle.prepare("SELECT * FROM quest_events WHERE guild_id='G1' AND number=990 AND kind='talk' AND msg_id=?").get(String(mT.id));
      ok('talk is kept whole now \u2014 no cut at 300 \u2014 and in its parts', !!rowT && rowT.text.length > 500 && rowT.whole === 1 && JSON.stringify(segsOf(rowT)?.segs?.map(s => s.k)) === '["a","s","p"]',
        `${rowT?.text?.length} chars · whole ${rowT?.whole} · ${String(rowT?.parts).slice(0, 120)}`);
      const cutFull = 'Every word of this was said, and the old record cut it short. '.repeat(15).trim();
      sentById.set('MCUT1', { id: 'MCUT1', content: cutFull, author: { id: 'U3' }, member: { displayName: 'HeroU3' }, channelId: 'TR1' });
      dbHandle.prepare("INSERT INTO quest_events (guild_id, number, at_ms, kind, text, actor, wall_at, msg_id) VALUES ('G1', 990, 120000, 'talk', ?, 'U3', ?, 'MCUT1')").run(`HeroU3: ${cutFull.slice(0, 300)}`, Date.now());
      dbHandle.prepare("INSERT INTO quest_events (guild_id, number, at_ms, kind, text, actor, wall_at, msg_id) VALUES ('G1', 990, 130000, 'talk', ?, 'U3', ?, 'MGONE1')").run(`HeroU3: ${'x'.repeat(300)}`, Date.now());

      // 5 · the summary: rule 1, filename:, the faces inside
      const sumR = await fire({ commandName: 'session', options: { _sub: 'summary', filename: 'The Night Watch' }, userId: 'U1', channel: chR });
      const cutRow = dbHandle.prepare("SELECT * FROM quest_events WHERE msg_id='MCUT1'").get();
      const goneRow = dbHandle.prepare("SELECT * FROM quest_events WHERE msg_id='MGONE1'").get();
      ok('talk cut at 300 before build R is read again from its thread before the story is printed \u2014 once: mended whole, or marked when the message is gone',
        cutRow?.whole === 1 && cutRow?.text === `HeroU3: ${cutFull}` && goneRow?.whole === -1, `${cutRow?.whole} ${cutRow?.text?.length} · gone ${goneRow?.whole}`);
      const fR = filesOf(sumR), wR = woven(fR[0]?.a), bodyR = wR?.body || '';
      ok('`filename:` on /session summary names the file and heads its first page', fR.length === 1 && fR[0]?.b?.name === 'The-Night-Watch.pdf' && wR?.title === 'The Night Watch', `${fR.map(f => f?.b?.name).join(',')} · ${wR?.title}`);
      ok('the story is printed by rule 1: "time - Name", then each action, speech and line as written, in order; one heading for a run of the same speaker; a blank line at each change',
        /\n\n\d+h \d\dm - HeroU3\nEvery word of this was said/.test(bodyR)
          && /\n\n\d+h \d\dm - user\d+\ndraws her blade\n\u201CNot one step closer\.\u201D\nsteps forward\n\u201CNow\.\u201D\nThe gate creaks\.\nwaits\n\n\d+h \d\dm - Dockmaster\nWaves\n\u201CAhoy\.\u201D\ngrins\n\u201CWelcome aboard\.\u201D\nAs typed,\nexactly\n\u201Cso\u201D\n\.\n\n/.test(bodyR),
        flat1(bodyR).slice(0, 600));
      const pdfR = fR[0]?.a ? Buffer.from(fR[0].a).toString('latin1') : '';
      ok('the story carries its own faces \u2014 DejaVu Sans, Bold and Oblique \u2014 and the words can be copied out of it',
        ['DDRAAA+DejaVuSans', 'DDBAAA+DejaVuSans-Bold', 'DDIAAA+DejaVuSans-Oblique'].every(f => pdfR.includes(`/BaseFont/${f}`)) && (pdfR.match(/\/ToUnicode/g) || []).length === 3 && /\/MediaBox\[0 0 1000 \d+\]/.test(pdfR),
        pdfR.slice(0, 80));
      for (let k = 0; k < 140; k++) dbHandle.prepare("INSERT INTO quest_events (guild_id, number, at_ms, kind, text, actor, wall_at, parts) VALUES ('G1', 990, ?, 'rp', 'x', 'U2', ?, ?)").run(200000 + k, Date.now(), JSON.stringify({ who: `HeroU${k % 2 + 2}`, segs: [{ k: 'a', t: 'paces the deck and looks out over the dark water. '.repeat(6) }, { k: 's', t: 'Long words for a long night, and every one of them kept. '.repeat(6) }] }));
      process.env.DDICE_SCROLL_FILE_MAX = '130000';
      const sumP = await fire({ commandName: 'session', options: { _sub: 'summary' }, userId: 'U1', channel: chR });
      delete process.env.DDICE_SCROLL_FILE_MAX;
      const fP = filesOf(sumP);
      ok('nothing is cut: a story too big for one file goes in numbered parts, each headed and within the limit',
        fP.length >= 2 && fP.every((f, k) => new RegExp(`-part-${k + 1}-of-${fP.length}\\.pdf$`).test(f?.b?.name || '') && Buffer.from(f.a).length <= 138000) && !!woven(fP[0].a)?.title && new RegExp(`in ${fP.length} parts`).test(saidOf(sumP)),
        `${fP.map(f => `${f?.b?.name} ${Buffer.from(f.a).length}`).join(', ')} · ${flat1(saidOf(sumP)).slice(0, 120)}`);
      const logR = await fire({ commandName: 'fight', options: { _sub: 'log', scroll: true, filename: 'Bridge Fight' }, userId: 'U1', channel: channelsById.get('C1') });
      const fL = filesOf(logR);
      ok('`filename:` on /fight log scroll:true names the file and heads its first page; the recap is printed, no canvas needed',
        fL[0]?.b?.name === 'Bridge-Fight.pdf' && woven(fL[0]?.a)?.title === 'Bridge Fight' && Buffer.from(fL[0].a).toString('latin1').includes('/BaseFont/DDBAAA+DejaVuSans-Bold'),
        `${fL.map(f => f?.b?.name).join(',')} · ${flat1(saidOf(logR)).slice(0, 100)}`);

      // 6 · the forums split, once
      const cfgF = () => dbHandle.prepare("SELECT * FROM guild_config WHERE guild_id='G1'").get() || {};
      const fc = cfgF();
      const fGU = channelsById.get(fc.gm_updates_forum), fUP = channelsById.get(fc.updates_forum), fWK = channelsById.get(fc.gm_digest_forum);
      const fDY = channelsById.get(fc.gm_daily_forum), fCH = channelsById.get(fc.chronicle_forum), fMO = channelsById.get(fc.gm_monthly_forum);
      ok('the boot makes gm-daily, gm-monthly and chronicle; the weekly forum is gm-weekly', fDY?.name === 'gm-daily' && fMO?.name === 'gm-monthly' && fCH?.name === 'chronicle' && fWK?.name === 'gm-weekly',
        JSON.stringify([fDY?.name, fMO?.name, fCH?.name, fWK?.name]));
      if (fWK) fWK.name = 'gm-digest';
      const mendA = fGU ? await fGU.threads.create({ name: '[03/11/2026] [WEEK 45] Tuesday 3rd of November 2026 · Deploy mend', message: { content: '\u{1F527} **Deploy mend**\n\n· first of the third' } }) : null;
      const mendB = fGU ? await fGU.threads.create({ name: '[03/11/2026] [WEEK 45] Tuesday 3rd of November 2026 · Deploy mend', message: { content: '\u{1F527} **Deploy mend**\n\n· second of the third' } }) : null;
      if (mendB) mendB.archived = true;
      const mendC = fGU ? await fGU.threads.create({ name: '[04/11/2026] [WEEK 45] Wednesday 4th of November 2026 · Deploy mend', message: { content: '\u{1F527} **Deploy mend**\n\n· a GM answered this one' } }) : null;
      if (mendC) { const hm = await mendC.send('noted, thanks'); hm.author = { id: 'U1' }; }
      const taleA = fUP ? await fUP.threads.create({ name: '[08/11/2026] [WEEK 45] Sunday 8th of November 2026 · Weekly chronicle', message: { content: '\u{1F4DC} **The week\u2019s chronicle**\n\n· a quiet week told' } }) : null;
      const SHEET7 = '100000000000000307';
      dbHandle.prepare("INSERT OR REPLACE INTO characters (guild_id, user_id, str, con, dex, wis, lck, hp_current, rerolls_current, approval_state, approval_requested_at) VALUES ('G1', ?, 3, 3, 3, 3, 3, 10, 0, 'pending', ?)").run(SHEET7, Date.parse('2026-10-20T12:00:00Z'));
      dbHandle.prepare("INSERT OR REPLACE INTO char_pages (guild_id, user_id, thread_id, url, title, at) VALUES ('G1', ?, 'PAGE7', NULL, 'x', ?)").run(SHEET7, Date.now());
      dbHandle.prepare("INSERT OR REPLACE INTO lore (guild_id, user_id, body, state, submitted_at, msg_id, ch_id) VALUES ('G1', 'U3', 'A lore', 'pending', ?, 'LOREMSG', 'LORECH')").run(Date.parse('2026-11-15T12:00:00Z'));
      dbHandle.prepare("UPDATE guild_config SET forums_split_at=NULL, gm_daily_day=NULL, gm_daily_thread=NULL, gm_daily_listed=NULL WHERE guild_id='G1'").run();
      const at = (iso) => () => Date.parse(iso);
      Date.now = at('2026-11-18T06:30:00Z');
      const realTimeoutF = globalThis.setTimeout; globalThis.setTimeout = (fn, ms, ...a) => setImmediate(() => fn(...a));
      for (const fn of listeners.clientReady || listeners.ready || []) await fn().catch(e => loggedR.push('ready: ' + e.message));
      await (lastClient?.mendDone || null);
      globalThis.setTimeout = realTimeoutF;
      const inF = (f) => threads.filter(t => t.parentId === f?.id && !deleted.includes(t.id));
      const textIn = (t) => (t ? sent.filter(x => x.channel === t.id && !deleted.includes(x.msg.id)).map(x => x.content).join('\n') : '');
      const day3 = inF(fDY).find(t => t.name === '[03/11/2026] [WEEK 45] Tuesday 3rd of November 2026 · Daily');
      const day3Text = textIn(day3);
      ok('the old Deploy mends leave gm-updates for gm-daily, a thread a day with each report beneath, oldest first; the originals go',
        !!day3 && day3Text.indexOf('first of the third') > 0 && day3Text.indexOf('second of the third') > day3Text.indexOf('first of the third')
          && deleted.includes(mendA?.id) && deleted.includes(mendB?.id) && day3.archived === true,
        `${day3?.name} · ${flat1(day3Text).slice(0, 160)}`);
      ok('a Deploy mend someone has written in stays in gm-updates', !!mendC && !deleted.includes(mendC.id), `${mendC?.id}`);
      const taleMoved = inF(fCH).find(t => t.name === taleA?.name);
      ok('the Weekly chronicles leave updates for chronicle; updates keeps What\'s new alone', !!taleMoved && deleted.includes(taleA?.id) && /a quiet week told/.test(textIn(taleMoved)) && !inF(fUP).some(t => / · Weekly chronicle$/.test(t.name)), `${taleMoved?.name}`);
      ok('gm-digest is renamed gm-weekly in place, its about line rewritten', fWK?.name === 'gm-weekly' && /A thread a week/.test(fWK?.topic || ''), `${fWK?.name} · ${fWK?.topic}`);
      const day18 = inF(fDY).find(t => t.id === cfgF().gm_daily_thread);
      const day18Mend = sent.filter(x => x.channel === day18?.id && /^\u{1F527} \*\*Deploy mend\*\*/u.test(x.content)).pop()?.content || '';
      ok('a restart before eight opens the day\u2019s thread in gm-daily, the list to come at eight, its report beneath \u2014 the move among what it says',
        !!day18 && /^\[18\/11\/2026\] .* · Daily$/.test(day18.name) && /lands here at 08:00/.test(day18._starter?.content || '') && /old Deploy mend threads? moved into gm-daily/.test(day18Mend)
          && /Weekly chronicle threads? moved into chronicle/.test(day18Mend) && /gm-digest is gm-weekly now/.test(day18Mend) && /left where it was/.test(day18Mend) && !cfgF().gm_daily_listed,
        `${day18?.name} · head ${flat1(day18?._starter?.content).slice(0, 80)} · mend ${flat1(day18Mend).slice(0, 240)}`);

      // 7 · gm-daily at eight, once a day (the sheet's page set again: the boot's mend walked the pages)
      dbHandle.prepare("INSERT OR REPLACE INTO char_pages (guild_id, user_id, thread_id, url, title, at) VALUES ('G1', ?, 'PAGE7', NULL, 'x', ?)").run(SHEET7, Date.now());
      Date.now = at('2026-11-18T08:05:00Z');
      await tickR();
      const head18 = day18?._starter?.content || '';
      ok('at eight the day\u2019s list fills the head of the day\u2019s thread \u2014 each thing with the date it has stood since and a link \u2014 the restart report still beneath',
        /The day \u2014 waiting on a GM/.test(head18) && new RegExp(`<@${SHEET7}>\u2019s sheet[^·\\n]* · since <t:\\d+:d> · \\[jump\\]\\(https://discord\\.com/channels/G1/PAGE7\\)`).test(head18)
          && /Lore/.test(head18) && cfgF().gm_daily_listed === '2026-11-18' && !!day18Mend,
        flat1(head18).slice(0, 260));
      const dailyN = inF(fDY).length;
      await tickR();
      ok('the day\u2019s list is written once', inF(fDY).length === dailyN && cfgF().gm_daily_thread === day18?.id, `${inF(fDY).length} vs ${dailyN}`);
      Date.now = at('2026-11-19T09:00:00Z');
      await tickR();
      const day19 = inF(fDY).find(t => /^\[19\/11\/2026\] .* · Daily$/.test(t.name));
      ok('the next day, a new thread headed with that day\u2019s list', !!day19 && /The day \u2014 waiting on a GM/.test(day19._starter?.content || '') && cfgF().gm_daily_listed === '2026-11-19', day19?.name || 'none');

      // 8 · gm-weekly: the week, then the whole list with dates and links
      dbHandle.prepare("UPDATE guild_config SET gm_digest_at=0 WHERE guild_id='G1'").run();
      await tickR();
      const wk = inF(fWK).filter(t => / · Weekly digest$/.test(t.name)).sort((a, b) => Number(a.id) - Number(b.id)).pop();
      const wkText = textIn(wk);
      ok('gm-weekly: everything waiting on a GM, each with its date and a link', !!wk && /Weekly digest \u2014 waiting on a GM/.test(wkText) && /since <t:\d+:d> · \[jump\]/.test(wkText) && /Character sheets/.test(wkText), flat1(wkText).slice(0, 200));

      // 9 · gm-monthly on the 1st, from eight
      dbHandle.prepare("INSERT OR REPLACE INTO quests (guild_id, number, name, status, kind, created_at, stage_at, elapsed_ms, gm_id) VALUES ('G1', 991, 'Month Road', 'completed', 'quest', ?, ?, 7200000, 'U1')").run(Date.parse('2026-11-09T12:00:00Z'), Date.parse('2026-11-10T12:00:00Z'));
      dbHandle.prepare("INSERT INTO feedback_log (guild_id, user_id, room, scale, body, quest_number, at) VALUES ('G1', 'U2', 'general', 8, 'good', 991, ?)").run(Date.parse('2026-11-12T12:00:00Z'));
      dbHandle.prepare("INSERT OR IGNORE INTO subject_titles (guild_id, subject_id, title, source, granted_by, at) VALUES ('G1', 'U2', 'Month-hero', 'probe', 'U1', ?)").run(Date.parse('2026-11-13T12:00:00Z'));
      dbHandle.prepare("UPDATE guild_config SET gm_monthly_month='2026-10' WHERE guild_id='G1'").run();
      Date.now = at('2026-12-01T07:00:00Z');
      const monthsN = inF(fMO).length;
      await tickR();
      ok('gm-monthly waits for eight on the 1st', inF(fMO).length === monthsN, `${inF(fMO).length} vs ${monthsN}`);
      Date.now = at('2026-12-01T08:30:00Z');
      await tickR();
      const mo = inF(fMO).filter(t => / · Monthly \u2014 November 2026$/.test(t.name)).pop();
      const moText = textIn(mo);
      ok('on the 1st, gm-monthly tells the month gone: runs and hours by GM, reviews and their average, campaigns, quiet players, titles and merits, the fallen, activities, command use',
        !!mo && /\*\*Runs\*\* \u2014 \d+ runs? finished/.test(moText) && /<@U1> \u2014 \d+ runs?, \d+h \d\dm/.test(moText) && /\*\*Reviews\*\* \u2014 \d+, averaging \*\*\d+\.\d\/10\*\*/.test(moText)
          && /\*\*Campaigns\*\*/.test(moText) && /\*\*Players quiet thirty days\*\*/.test(moText) && /Month-hero/.test(moText) && /\*\*The fallen\*\*/.test(moText) && /\*\*Activities\*\*/.test(moText) && /\*\*Command use\*\*/.test(moText),
        `${mo?.name} · ${flat1(moText).slice(0, 300)}`);
      ok('\u2026then everything still waiting from before the month, oldest first, with its date and a link',
        /Still waiting from before November 2026/.test(moText) && new RegExp(`<@${SHEET7}>\u2019s sheet[^·\\n]* · since <t:\\d+:d> · \\[jump\\]`).test(moText.slice(moText.indexOf('Still waiting'))) && !/<@U3>\u2019s lore/.test(moText.slice(moText.indexOf('Still waiting'))),
        flat1(moText.slice(moText.indexOf('Still waiting'))).slice(0, 240));
      // Counted against what is there already: a walk run in December finds
      // November told once by the real clock before this one sets it back.
      const moN = inF(fMO).filter(t => / · Monthly \u2014 November 2026$/.test(t.name)).length;
      await tickR();
      ok('the month is told once', moN >= 1 && inF(fMO).filter(t => / · Monthly \u2014 November 2026$/.test(t.name)).length === moN, `${moN} then ${inF(fMO).length}`);
      Date.now = realNowR;

      // 10 · /gm queue and /gm check stalled: dates and links
      const qR = await fire({ commandName: 'gm', options: { _sub: 'queue' }, userId: 'U1', channel: chR });
      ok('/gm queue gives each thing waiting its date and a link \u2014 a sheet to its character page, lore to its queue post',
        new RegExp(`<@${SHEET7}>\u2019s sheet[^·\\n]* · since <t:\\d+:d> · \\[jump\\]\\(https://discord\\.com/channels/G1/PAGE7\\)`).test(saidOf(qR)) && /<@U3>\u2019s lore · since <t:\d+:d> · \[jump\]\(https:\/\/discord\.com\/channels\/G1\/LORECH\/LOREMSG\)/.test(saidOf(qR)),
        flat1(saidOf(qR)).slice(0, 260));
      dbHandle.prepare("DELETE FROM characters WHERE guild_id='G1' AND user_id IN (?, ?)").run(SHEET7, RPL);
      dbHandle.prepare("DELETE FROM char_pages WHERE guild_id='G1' AND user_id=?").run(SHEET7);
      dbHandle.prepare("DELETE FROM lore WHERE guild_id='G1' AND msg_id='LOREMSG'").run();
      dbHandle.prepare("UPDATE quests SET status='completed' WHERE guild_id='G1' AND number=990").run();
    } finally {
      Date.now = realNowR;
      guild.members.fetch = realFetchR;
      delete process.env.DDICE_SCROLL_FILE_MAX;
    }
    const threwR = loggedR.filter(l => /ReferenceError|TypeError|is not a function|Cannot read|is not defined|SqliteError|no such column/.test(l));
    console.error = realErrR;
    ok('nothing in the R walk threw', threwR.length === 0, threwR.slice(0, 3).join('\n        '));
  }

  // ── Build S (2026-11-17): /narrate — live narration as Narration, kept in
  // the story as prose or under the heading a server asks for; /edit and a
  // deletion reach the story; /dd's box and no cut ──
  if (dbHandle) {
    const realErrS = console.error; const loggedS = [];
    console.error = (...a) => { loggedS.push(a.map(x => (x && x.stack) ? x.stack.split('\n').slice(0, 2).join(' | ') : String(x)).join(' ')); };
    const realFetchS = guild.members.fetch;
    try {
      const saidOf = (r) => (r?.replies || []).map(x => x.content || '').join('\n');
      const modalOf = (r) => (r?.replies || []).find(x => x.modal) || null;
      const settle = async () => { for (let i = 0; i < 80; i++) await new Promise(r => setImmediate(r)); };
      const sinceIn = (cid, n) => sent.slice(n).filter(x => x.channel === cid).map(x => x.msg);
      const idsOf = (m) => (m?.components || []).flatMap(row => ((row._d || row).components || []).map(b => (b._d || b).customId || ''));
      const segsOf = (row) => { try { return JSON.parse(row?.parts || 'null'); } catch { return null; } };
      const woven = (buf) => { try { const b = Buffer.from(buf); return JSON.parse(b.slice(b.indexOf('DDICESCROLLv1') + 13).toString('utf8')); } catch { return null; } };
      const filesOf = (r) => (r?.replies || []).flatMap(x => x.files || []);
      const flatS = (t) => String(t || '').replace(/\s+/g, ' ');
      const chS = new FakeChannel('CS1', 0, 's-walk', guild); chS.guildId = 'G1'; channelsById.set('CS1', chS);
      const tS = Date.now() - 600000;
      dbHandle.prepare("INSERT OR REPLACE INTO quests (guild_id, number, name, status, kind, created_at, run_channel_id, gm_id, started_at, record_all, paused) VALUES ('G1', 992, 'Narrow Road', 'active', 'quest', ?, 'CS1', 'U1', ?, 0, 0)").run(tS, tS);
      const evS = (kind) => dbHandle.prepare("SELECT * FROM quest_events WHERE guild_id='G1' AND number=992 AND kind=? ORDER BY id").all(kind);
      // The every-leaf walk pressed the toggle on; the server's default is off.
      dbHandle.prepare("UPDATE guild_config SET narrator_heading=0 WHERE guild_id='G1'").run();
      const PLS = '100000000000000401';
      guild.members.fetch = async (uid) => { const mb = await realFetchS(uid); if (uid === PLS) { mb.permissions = { has: () => false }; mb.roles = { cache: new Map() }; } return mb; };
      const plainS = { id: PLS, displayName: `user${PLS}`, roles: { cache: new Map() }, permissions: { has: () => false } };

      // 1 · the box
      const mN = modalOf(await fire({ commandName: 'narrate', options: {}, userId: 'U1', channel: chS }));
      ok('/narrate bare opens the box: Narration and a To picker', mN?.modal === 'narrateform' && 'text' in (mN.modalFields || {}) && 'to' in (mN.modalFields || {}), JSON.stringify(mN));

      // 2 · text: posts as Narration, Reply under it, on the record though the run records no talk
      let before = sent.length;
      const nar1 = await fire({ commandName: 'narrate', options: { text: 'The rain thickens as the gate groans open.' }, userId: 'U1', channel: chS });
      const line1 = sinceIn('CS1', before).find(m => m.webhookId);
      const row1 = evS('narration').pop();
      ok('/narrate text: posts at once as Narration, with Reply and GM under it like a /rp line',
        line1?.author?.username === 'Narration' && line1?.content === 'The rain thickens as the gate groans open.' && idsOf(line1).includes('rpreply') && idsOf(line1).includes('rpnpc') && /Narrated\./.test(saidOf(nar1)),
        `${line1?.author?.username} · ${JSON.stringify(line1?.content)} · ${idsOf(line1)} · ${saidOf(nar1)}`);
      ok('in a run’s room it goes on the record as narration, with its post — though the run records no talk',
        !!row1 && row1.msg_id === String(line1?.id) && segsOf(row1)?.who === 'Narration' && JSON.stringify(segsOf(row1)?.segs) === JSON.stringify([{ k: 'p', t: 'The rain thickens as the gate groans open.' }]) && /Kept in the story of \*\*/.test(saidOf(nar1)),
        `${row1?.msg_id} vs ${line1?.id} · ${row1?.parts} · ${saidOf(nar1)}`);

      // 3 · the box: paragraphs and a ping
      before = sent.length;
      await fire({ isModal: true, customId: 'narrateform', fields: { text: 'Beyond it, the courtyard lies silent.\n\nThen a bell.' }, users: { to: ['U2'] }, userId: 'U1', channel: chS });
      const line2 = sinceIn('CS1', before).find(m => m.webhookId);
      const row2 = evS('narration').pop();
      ok('the box keeps its paragraphs and pings the one picked under them; the record keeps the paragraphs, not the ping',
        line2?.content === 'Beyond it, the courtyard lies silent.\n\nThen a bell.\n\n<@U2>' && (line2?.allowedMentions?.users || []).includes('U2')
          && JSON.stringify(segsOf(row2)?.segs) === JSON.stringify([{ k: 'p', t: 'Beyond it, the courtyard lies silent.' }, { k: 'p', t: 'Then a bell.' }]),
        `${JSON.stringify(line2?.content)} · ${JSON.stringify(line2?.allowedMentions)} · ${row2?.parts}`);

      // 4 · only GMs; to: alone; to: completes
      const refused = await fire({ commandName: 'narrate', options: { text: 'Mine now.' }, userId: PLS, member: plainS, channel: chS });
      const toAlone = await fire({ commandName: 'narrate', options: { to: '@someone' }, userId: 'U1', channel: chS });
      ok('only GMs narrate; to: alone asks for the words', /Only GMs narrate/.test(saidOf(refused)) && /Nothing to narrate/.test(saidOf(toAlone)), `${saidOf(refused)} · ${saidOf(toAlone)}`);
      const acN = (await fire({ commandName: 'narrate', isAutocomplete: true, options: { _focused: 'to', _focusedValue: '' }, userId: 'U1', channel: chS })).replies.find(r => r.autocomplete);
      ok('/narrate to: completes as /rp’s does', Array.isArray(acN?.autocomplete), JSON.stringify(acN).slice(0, 120));

      // 5 · the story: prose on its own; the heading when asked
      before = sent.length;
      await fire({ isModal: true, customId: 'rpform', fields: { action: '', speech: 'Hold the line.', raw: '' }, userId: 'U1', channel: chS });
      const lineRpS = sinceIn('CS1', before).find(m => m.webhookId);
      const body1 = woven(filesOf(await fire({ commandName: 'session', options: { _sub: 'summary' }, userId: 'U1', channel: chS }))[0]?.a)?.body || '';
      ok('in the story, narration stands on its own as prose — no name over it — a blank line about each paragraph',
        /\n\nThe rain thickens as the gate groans open\.\n\nBeyond it, the courtyard lies silent\.\n\nThen a bell\.\n\n\d+h \d\dm - /.test(body1) && !/- Narration/.test(body1),
        flatS(body1).slice(0, 400));
      const tog0 = await fire({ commandName: 'config', options: { _group: 'mechanics', _sub: 'narrator' }, userId: 'U1', channel: chS });
      const tog1 = await fire({ commandName: 'config', options: { _group: 'mechanics', _sub: 'narrator', enabled: true }, userId: 'U1', channel: chS });
      const body2 = woven(filesOf(await fire({ commandName: 'session', options: { _sub: 'summary' }, userId: 'U1', channel: chS }))[0]?.a)?.body || '';
      ok('/config mechanics narrator: bare, it says how it stands; enabled:true puts "time - Narration" over it, like any speaker',
        /stands on its own/.test(saidOf(tog0)) && /heading on/.test(saidOf(tog1)) && Number(dbHandle.prepare("SELECT narrator_heading FROM guild_config WHERE guild_id='G1'").get()?.narrator_heading) === 1
          && /\n\n\d+h \d\dm - Narration\nThe rain thickens as the gate groans open\.\nBeyond it, the courtyard lies silent\.\nThen a bell\.\n\n/.test(body2),
        `${saidOf(tog0)} · ${saidOf(tog1)} · ${flatS(body2).slice(0, 300)}`);
      await fire({ commandName: 'config', options: { _group: 'mechanics', _sub: 'narrator', enabled: false }, userId: 'U1', channel: chS });

      // 6 · /edit reaches the story
      await fire({ isModal: true, customId: `botedit:CS1:${line2?.id}`, fields: { text: 'Beyond it, the courtyard lies empty.\n\nThen a bell, twice.\n\n<@100000000000000402>' }, userId: 'U1', channel: chS });
      const row2b = dbHandle.prepare('SELECT * FROM quest_events WHERE id=?').get(row2?.id);
      ok('an /edit of a narration reaches the story: its paragraphs as they read now, the names pinged under them left out',
        String(sentById.get(line2?.id)?.content || '').startsWith('Beyond it, the courtyard lies empty.') && JSON.stringify(segsOf(row2b)?.segs) === JSON.stringify([{ k: 'p', t: 'Beyond it, the courtyard lies empty.' }, { k: 'p', t: 'Then a bell, twice.' }])
          && row2b?.text === 'Beyond it, the courtyard lies empty. Then a bell, twice.',
        `${row2b?.text} · ${row2b?.parts}`);
      await fire({ isModal: true, customId: `botedit:CS1:${lineRpS?.id}`, fields: { text: '"Hold the line, all of you."' }, userId: 'U1', channel: chS });
      const rowRpS = dbHandle.prepare("SELECT * FROM quest_events WHERE guild_id='G1' AND number=992 AND kind='rp' AND msg_id=?").get(String(lineRpS?.id));
      ok('an /edit of an /rp line reaches the story too, under the same name', JSON.stringify(segsOf(rowRpS)?.segs) === JSON.stringify([{ k: 's', t: 'Hold the line, all of you.' }]) && !!segsOf(rowRpS)?.who, String(rowRpS?.parts));

      // 7 · a take-down and a deletion leave the story
      if (!dbHandle.prepare("SELECT 1 FROM npcs WHERE guild_id='G1' AND name='Dockmaster'").get()) await fire({ commandName: 'npc', options: { _sub: 'create', name: 'Dockmaster', str: 2 }, userId: 'U1' });
      before = sent.length;
      await fire({ commandName: 'npc', options: { _sub: 'say', name: 'Dockmaster', speech: 'Mind the gate.' }, userId: 'U1', channel: chS });
      const lineNpcS = sinceIn('CS1', before).find(m => m.webhookId);
      const rowNpcS = dbHandle.prepare("SELECT * FROM quest_events WHERE guild_id='G1' AND number=992 AND kind='rp' AND msg_id=?").get(String(lineNpcS?.id));
      const down = await fire({ commandName: 'edit', options: { link: `https://discord.com/channels/G1/CS1/${lineNpcS?.id}`, delete: true }, userId: 'U1', channel: chS });
      const rowNpcS2 = rowNpcS ? dbHandle.prepare('SELECT * FROM quest_events WHERE id=?').get(rowNpcS.id) : null;
      ok('an NPC’s line keeps its post on the record; /edit delete:true takes it out of the story', !!rowNpcS && rowNpcS.gone !== 1 && rowNpcS2?.gone === 1 && /Taken down/.test(saidOf(down)),
        `${rowNpcS?.msg_id} · gone ${rowNpcS2?.gone} · ${saidOf(down)}`);
      for (const fn of listeners.raw || []) fn({ t: 'MESSAGE_DELETE', d: { id: String(line1?.id), channel_id: 'CS1', guild_id: 'G1' } });
      await settle();
      const row1b = dbHandle.prepare('SELECT * FROM quest_events WHERE id=?').get(row1?.id);
      const body3 = woven(filesOf(await fire({ commandName: 'session', options: { _sub: 'summary' }, userId: 'U1', channel: chS }))[0]?.a)?.body || '';
      ok('a narration deleted in Discord itself leaves the story; what was edited reads as edited',
        row1b?.gone === 1 && !/The rain thickens/.test(body3) && !/Mind the gate/.test(body3) && /the courtyard lies empty/.test(body3) && /Hold the line, all of you\./.test(body3),
        `gone ${row1b?.gone} · ${flatS(body3).slice(0, 300)}`);

      // 8 · a long one goes in parts, one post on the record
      const longN = Array.from({ length: 6 }, (_, k) => `Paragraph ${k + 1}: ` + 'The wind keeps on across the moor, and nothing answers it. '.repeat(10).trim()).join('\n\n');
      before = sent.length;
      await fire({ isModal: true, customId: 'narrateform', fields: { text: longN }, users: { to: [] }, userId: 'U1', channel: chS });
      const partsN = sinceIn('CS1', before).filter(m => m.webhookId);
      const rowL = evS('narration').pop();
      ok('a long narration goes on in the next message, every part as Narration; the record keeps it whole, with its first part',
        partsN.length >= 2 && partsN.every(m => m.author?.username === 'Narration' && m.content.length <= 2000) && rowL?.msg_id === String(partsN[0]?.id) && segsOf(rowL)?.segs?.length === 6,
        `${partsN.length} parts · ${partsN.map(m => m.content.length)} · ${rowL?.msg_id} vs ${partsN[0]?.id} · ${segsOf(rowL)?.segs?.length}`);

      // 9 · /dd: the box, what the command named carried into it, no cut
      const DDC = '100000000000000501';
      const chDd = new FakeChannel(DDC, 0, 'announcements', guild); chDd.guildId = 'G1'; channelsById.set(DDC, chDd);
      const mDd = modalOf(await fire({ commandName: 'dd', options: { header: 'Hear ye', channels: `<#${DDC}>` }, userId: 'U1', channel: chS }));
      ok('/dd with message: blank opens a box — Message, Header (what was typed rides in it) and someone to address; the channels named wait for it',
        mDd?.modal === 'ddform:p' && mDd.modalFields?.header === 'Hear ye' && 'message' in (mDd.modalFields || {}) && 'user' in (mDd.modalFields || {}), JSON.stringify(mDd));
      const longDd = 'Hear this, all of you. '.repeat(110).trim();
      before = sent.length;
      const ddSay = await fire({ isModal: true, customId: 'ddform:p', fields: { message: longDd, header: 'Hear ye' }, users: { user: [] }, userId: 'U1', channel: chS });
      const ddMsgs = sinceIn(DDC, before);
      ok('the box speaks where the command said, however long — the rest goes on in the next message, nothing cut',
        ddMsgs.length >= 2 && ddMsgs[0].content.startsWith('**Hear ye**\n') && flatS(ddMsgs.map(m => m.content).join('\n')).includes(longDd) && /Said in <#/.test(saidOf(ddSay)) && sinceIn('CS1', before).length === 0,
        `${ddMsgs.length} · ${ddMsgs.map(m => m.content.length)} · ${saidOf(ddSay)}`);
      const ddLost = await fire({ isModal: true, customId: 'ddform:p', fields: { message: 'Lost?' }, users: { user: [] }, userId: 'U5', channel: chS });
      ok('a box whose channels were lost to a restart says so rather than speak here', /Run `\/dd` again/.test(saidOf(ddLost)), saidOf(ddLost));
      before = sent.length;
      const ddSlash = await fire({ commandName: 'dd', options: { message: longDd }, userId: 'U1', channel: chS });
      ok('/dd message: no longer stops at 1,800 — every word goes, in parts', sinceIn('CS1', before).length >= 2 && flatS(sinceIn('CS1', before).map(m => m.content).join('\n')).includes(longDd),
        `${sinceIn('CS1', before).length} · ${saidOf(ddSlash)}`);
      dbHandle.prepare("UPDATE quests SET status='completed' WHERE guild_id='G1' AND number=992").run();
    } finally {
      guild.members.fetch = realFetchS;
    }
    const threwS = loggedS.filter(l => /ReferenceError|TypeError|is not a function|Cannot read|is not defined|SqliteError|no such column/.test(l));
    console.error = realErrS;
    ok('nothing in the S walk threw', threwS.length === 0, threwS.slice(0, 3).join('\n        '));
  }

  // ── Build T (2026-11-17): the command books posted once — recorded the
  // moment they are out; every earlier copy of the bot's own cleared, on
  // each post and once a start ──
  if (dbHandle) {
    const realErrT = console.error; const loggedT = [];
    console.error = (...a) => { loggedT.push(a.map(x => (x && x.stack) ? x.stack.split('\n').slice(0, 2).join(' | ') : String(x)).join(' ')); };
    const realFetchT = globalThis.fetch;
    const cfgT0 = dbHandle.prepare("SELECT docs_channel, docs_repo, docs_player_channel, docs_msg_id, docs_player_msg_id, docs_sha FROM guild_config WHERE guild_id='G1'").get() || {};
    try {
      globalThis.fetch = async (url, opts = {}) => {
        if (!/raw\.githubusercontent\.com\/owner\/books\//.test(String(url))) return { ok: false, status: 599, headers: { get: () => null } };
        if (opts.method === 'HEAD') return { ok: true, status: 200, headers: { get: (k) => (k === 'etag' ? '"probe-v2"' : null) } };
        return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => new TextEncoder().encode('%PDF-1.4 probe').buffer };
      };
      const chD = new FakeChannel('CD1', 0, 'ddice-pdf', guild); channelsById.set('CD1', chD);
      const chP = new FakeChannel('CP1', 0, 'player-pdf', guild); channelsById.set('CP1', chP);
      const head = '\u{1F4DA} **Command reference updated** — a new build.\n_Latest build from `owner/books`. The previous post has been removed._';
      const orphanA = await chD.send({ content: head });
      const recB = await chD.send({ content: head });
      const notice = await chD.send({ content: '\u{1F4DA} _Reading the command books again — whatever was wrong has cleared._' });
      const userMsg = { id: nextId(), content: '**Command reference updated** — my own notes', channelId: 'CD1', author: { id: 'U2' }, delete: async () => { deleted.push(userMsg.id); } };
      sent.push({ channel: 'CD1', content: userMsg.content, msg: userMsg }); sentById.set(userMsg.id, userMsg);
      const pHead = '\u{1F4D8} **Player command reference** — latest version.';
      const orphanP = await chP.send({ content: pHead });
      const recQ = await chP.send({ content: pHead });
      dbHandle.prepare("UPDATE guild_config SET docs_channel='CD1', docs_repo='owner/books', docs_player_channel='CP1', docs_msg_id=?, docs_player_msg_id=?, docs_sha='old' WHERE guild_id='G1'").run(recB.id, recQ.id);

      // 1 · a new post: recorded, and every earlier copy of the bot's own cleared
      let before = sent.length;
      const push = await fire({ commandName: 'config', options: { _group: 'channels', _sub: 'docs', push: true }, userId: 'U1', channel: chD });
      const newD = sent.slice(before).filter(x => x.channel === 'CD1').map(x => x.msg).find(m => /Command reference updated/.test(m.content));
      const newP = sent.slice(before).filter(x => x.channel === 'CP1').map(x => x.msg).find(m => /Player command reference/.test(m.content));
      const cfgT = dbHandle.prepare("SELECT docs_msg_id, docs_player_msg_id, docs_sha FROM guild_config WHERE guild_id='G1'").get();
      ok('a new post of the books is recorded, and every earlier copy of the bot’s own goes — the one on record and the one never recorded',
        !!newD && cfgT?.docs_msg_id === newD.id && deleted.includes(recB.id) && deleted.includes(orphanA.id) && /CD1/.test(JSON.stringify((push.replies || []).map(r => r.content || ''))),
        `${newD?.id} vs ${cfgT?.docs_msg_id} · B gone ${deleted.includes(recB.id)} · A gone ${deleted.includes(orphanA.id)} · ${JSON.stringify((push.replies || []).map(r => r.content || '')).slice(0, 160)}`);
      ok('…and nothing else: the bot’s other notices and anyone else’s words stay', !deleted.includes(notice.id) && !deleted.includes(userMsg.id), `${deleted.includes(notice.id)} ${deleted.includes(userMsg.id)}`);
      ok('the player copy the same way', !!newP && cfgT?.docs_player_msg_id === newP.id && deleted.includes(recQ.id) && deleted.includes(orphanP.id),
        `${newP?.id} vs ${cfgT?.docs_player_msg_id} · Q gone ${deleted.includes(recQ.id)} · P gone ${deleted.includes(orphanP.id)}`);

      // 2 · a start clears what an interrupted post left, against the post on record; a newer copy wins
      const orphanD = await chD.send({ content: head });
      const recE = await chD.send({ content: head });
      const newerF = await chD.send({ content: head });
      dbHandle.prepare("UPDATE guild_config SET docs_msg_id=? WHERE guild_id='G1'").run(recE.id);
      before = sent.length;
      for (const fn of listeners.clientReady || listeners.ready || []) await fn().catch(() => {});
      await (lastClient?.mendDone || null);
      const mended = sent.slice(before).map(x => x.content).join('\n');
      ok('a start clears every older copy of the books against the post on record, and says so in the Deploy mend; a newer copy is left',
        deleted.includes(orphanD.id) && deleted.includes(newD.id) && !deleted.includes(recE.id) && !deleted.includes(newerF.id) && /\d+ earlier cop(?:y|ies) of the command books cleared/.test(mended),
        `D ${deleted.includes(orphanD.id)} · C ${deleted.includes(newD.id)} · E ${deleted.includes(recE.id)} · F ${deleted.includes(newerF.id)} · ${(mended.match(/[^\n]*command books cleared[^\n]*/) || [''])[0]}`);
    } finally {
      globalThis.fetch = realFetchT;
      dbHandle.prepare("UPDATE guild_config SET docs_channel=?, docs_repo=?, docs_player_channel=?, docs_msg_id=?, docs_player_msg_id=?, docs_sha=? WHERE guild_id='G1'")
        .run(cfgT0.docs_channel ?? null, cfgT0.docs_repo ?? null, cfgT0.docs_player_channel ?? null, cfgT0.docs_msg_id ?? null, cfgT0.docs_player_msg_id ?? null, cfgT0.docs_sha ?? null);
    }
    const threwT = loggedT.filter(l => /ReferenceError|TypeError|is not a function|Cannot read|is not defined|SqliteError|no such column/.test(l));
    console.error = realErrT;
    ok('nothing in the T walk threw', threwT.length === 0, threwT.slice(0, 3).join('\n        '));
  }

  // ── Build U (2026-11-23): every roll in the story — the dice, the bonus,
  // advantage, the outcome — coloured as the game's lines; a hidden DC kept
  // off the buttons and out of the room's recap; Reroll and Keep on planted
  // and group rolls and for NPCs on a called check; ✍️ RP on every
  // roleplay line ──
  if (dbHandle) {
    const realErrU = console.error; const loggedU = [];
    console.error = (...a) => { loggedU.push(a.map(x => (x && x.stack) ? x.stack.split('\n').slice(0, 2).join(' | ') : String(x)).join(' ')); };
    const realFetchU = guild.members.fetch;
    const realRandU = Math.random;
    try {
      const saidOf = (r) => (r?.replies || []).map(x => x.content || '').join('\n');
      const modalOf = (r) => (r?.replies || []).find(x => x.modal)?.modal || null;
      const idsOf = (m) => (m?.components || []).flatMap(row => ((row._d || row).components || []).map(b => (b._d || b).customId || ''));
      const idsIn = (r) => (r?.replies || []).flatMap(x => idsOf(x));
      const settle = async () => { for (let i = 0; i < 80; i++) await new Promise(r => setImmediate(r)); };
      const sinceIn = (cid, n) => sent.slice(n).filter(x => x.channel === cid).map(x => x.msg);
      const woven = (buf) => { try { const b = Buffer.from(buf); return JSON.parse(b.slice(b.indexOf('DDICESCROLLv1') + 13).toString('utf8')); } catch { return null; } };
      const filesOf = (r) => (r?.replies || []).flatMap(x => x.files || []);
      const flatU = (t) => String(t || '').replace(/\s+/g, ' ');
      const withDice = async (nats, fn) => {
        const q = nats.map(n => (n - 0.5) / 20);
        Math.random = () => (q.length ? q.shift() : 0.525);
        try { const r = await fn(); await settle(); return r; } finally { Math.random = realRandU; }
      };
      const UA = '100000000000000601', UB = '100000000000000602';
      const plainU = (id) => ({ id, displayName: `user${id}`, roles: { cache: new Map() }, permissions: { has: () => false } });
      guild.members.fetch = async (uid) => { const mb = await realFetchU(uid); if (uid === UA || uid === UB) { mb.permissions = { has: () => false }; mb.roles = { cache: new Map() }; } return mb; };
      const putCharU = (id, { str = 4, dex = 3, rr = 0 } = {}) => dbHandle.prepare("INSERT OR REPLACE INTO characters (guild_id, user_id, str, con, dex, wis, lck, hp_current, rerolls_current) VALUES ('G1', ?, ?, 5, ?, 3, 1, 12, ?)").run(id, str, dex, rr);
      const putNpcU = (name, { str = 5, dex = 3, rr = 0 } = {}) => dbHandle.prepare("INSERT OR REPLACE INTO npcs (guild_id, name, str, con, dex, wis, lck, hp_current, rerolls_current) VALUES ('G1', ?, ?, 4, ?, 1, 2, 8, ?)").run(name, str, dex, rr);
      putCharU(UA); putCharU(UB);
      putNpcU('Uhollow'); putNpcU('Utank', { rr: 2 });
      dbHandle.prepare("UPDATE guild_config SET npc_stats_visible=0, npc_special=0 WHERE guild_id='G1'").run();
      const chU = new FakeChannel('CU1', 0, 'u-walk', guild); chU.guildId = 'G1'; channelsById.set('CU1', chU);
      const tU = Date.now() - 600000;
      dbHandle.prepare("INSERT OR REPLACE INTO quests (guild_id, number, name, status, kind, created_at, run_channel_id, gm_id, started_at, record_all, paused) VALUES ('G1', 993, 'Abyss Road', 'active', 'quest', ?, 'CU1', 'U1', ?, 0, 0)").run(tU, tU);
      const evU = (kind = null) => dbHandle.prepare(`SELECT * FROM quest_events WHERE guild_id='G1' AND number=993${kind ? ' AND kind=?' : ''} ORDER BY id`).all(...(kind ? [kind] : []));
      const partsOf = (row) => { try { return JSON.parse(row?.parts || 'null'); } catch { return null; } };
      const asGmU = (o) => fire({ channel: chU, userId: 'U1', ...o });
      const asPlU = (uid, o) => fire({ channel: chU, userId: uid, member: plainU(uid), ...o });
      const fightU = () => dbHandle.prepare("SELECT * FROM fights WHERE guild_id='G1' AND channel_id='CU1'").get();
      const storyU = async () => woven(filesOf(await asGmU({ commandName: 'session', options: { _sub: 'summary' } }))[0]?.a)?.body || '';

      // 1 · a fight form's words, the roll they come with under them, the
      // NPC's answer with its bonus kept from the story, what it came to
      await asGmU({ commandName: 'fight', options: { _sub: 'start', players: `<@${UA}>`, npcs: 'Uhollow', manual: true } });
      const ordU = JSON.parse(fightU()?.turn_order || '[]');
      dbHandle.prepare("UPDATE fights SET turn_index=?, phase='attack', current_target=NULL, atk_kind=NULL, pend=NULL WHERE guild_id='G1' AND channel_id='CU1'").run(Math.max(0, ordU.indexOf(UA)));
      const formU = modalOf(await asPlU(UA, { isButton: true, customId: 'fatk:str', message: { id: nextId(), content: 'x', components: [] } }));
      const n0 = evU().length;
      await withDice([17], () => asPlU(UA, { isModal: true, customId: formU || 'frp:none', fields: { action: 'swings low', speech: 'Down you go', raw: '' } }));
      const defForm = modalOf(await asGmU({ commandName: 'fight', options: { _sub: 'def', stat: 'str', npc: 'Uhollow' } }));
      const defU = await withDice([11], () => asGmU({ isModal: true, customId: defForm || 'frp:none', fields: { action: 'raises its shield', speech: '', raw: '' } }));
      const resU = await withDice([10], () => asGmU({ commandName: 'fight', options: { _sub: 'resolve' } }));
      const rows1 = evU().slice(n0);
      const rp1 = rows1.find(r => r.kind === 'rp' && partsOf(r)?.who);
      const atk1 = rows1.find(r => r.kind === 'dice' && partsOf(r)?.dice?.who === `user${UA}`);
      const def1 = rows1.find(r => r.kind === 'dice' && partsOf(r)?.dice?.who === 'Uhollow');
      const rpN1 = rows1.find(r => r.kind === 'rp' && partsOf(r)?.who === 'Uhollow');
      const out1 = rows1.find(r => r.kind === 'dice' && Array.isArray(partsOf(r)?.out));
      const dA = partsOf(atk1)?.dice || {}, dD = partsOf(def1)?.dice || {};
      ok('a fight form’s words go in, and the roll they come with rides under them: who, what, the bonus and the dice',
        /^frp:/.test(formU || '') && !!rp1 && !!atk1 && partsOf(atk1)?.rp === rp1.id && dA.label === 'Attacks Uhollow with STR' && dA.bonus === 4 && dA.total === 21 && dA.nat === 17
          && JSON.stringify(dA.kept) === '[17]' && dA.mode === 'normal' && dA.npc === false && rows1.indexOf(rp1) < rows1.indexOf(atk1),
        `${formU} · ${rows1.map(r => `${r.kind}:${flatU(r.text).slice(0, 60)}`).join(' | ')} · ${JSON.stringify(partsOf(atk1)).slice(0, 220)}`);
      ok('the NPC’s answer is a dice line too — its bonus kept for the record and left out of the story while NPC stats are hidden — and what the exchange came to follows, its HP by word alone',
        !!def1 && dD.npc === true && dD.hide === true && dD.bonus === 5 && dD.total === 16 && /Uhollow: Defends with STR — 1d20\+5 → \[11\] = 16/.test(def1.text) && !!rpN1 && partsOf(def1)?.rp === rpN1.id
          && !!out1 && rows1.indexOf(def1) < rows1.indexOf(out1) && /Uhollow/.test(out1.text) && !/Uhollow HP:/.test(out1.text) && /hits/.test(out1.text),
        `${def1?.text} · ${JSON.stringify(dD).slice(0, 160)} · ${out1?.text} · def: ${flatU(saidOf(defU)).slice(0, 160)} · res: ${flatU(saidOf(resU)).slice(0, 300)}`);
      const body1 = await storyU();
      ok('the story prints the roll under the words, the NPC’s without its bonus, and the outcome after them',
        new RegExp(`- user${UA}\\nswings low\\n“Down you go”\\nAttacks Uhollow with STR — 1d20\\+4 → \\[17\\] = 21\\n`).test(body1)
          && /- Uhollow\nraises its shield\nDefends with STR — 1d20 → \[11\] = 16/.test(body1) && !/1d20\+5/.test(body1) && /hits \*?\*?Uhollow|hits Uhollow/.test(body1.replace(/\*/g, '')),
        flatU(body1).slice(0, 600));
      ok('the timeline and the hourly recap leave the dice out; the dice lines are not counted as beats',
        !/Defends with STR — 1d20/.test(saidOf(await asGmU({ commandName: 'quest', options: { _sub: 'timeline', number: 993 } }))),
        flatU(saidOf(await asGmU({ commandName: 'quest', options: { _sub: 'timeline', number: 993 } }))).slice(0, 200));

      // 2 · a natural 20 and a natural 1 are said so; a roll's own label
      await withDice([20], () => asPlU(UB, { commandName: 'roll', options: { stat: 'str' } }));
      await withDice([1], () => asPlU(UB, { commandName: 'roll', options: { dice: '1d20', label: 'luck' } }));
      const n20 = evU('dice').filter(r => partsOf(r)?.dice?.nat === 20).pop(), n1 = evU('dice').filter(r => partsOf(r)?.dice?.nat === 1).pop();
      const body2 = await storyU();
      ok('a natural 20 and a natural 1 are kept and said; a stat roll is labelled by its stat, a typed label kept',
        !!n20 && !!n1 && /STR — 1d20\+4 → \[20\] = 24 — natural 20/.test(n20.text) && /luck — 1d20 → \[1\] = 1 — natural 1/.test(n1.text)
          && /STR — 1d20\+4 → \[20\] = 24 — natural 20/.test(body2) && /luck — 1d20 → \[1\] = 1 — natural 1/.test(body2),
        `${n20?.text} · ${n1?.text}`);

      // 3 · a secret /gm dc: the number kept off the button, out of the
      // room's recap and the story; the record knows it
      const dcAsk = await asGmU({ commandName: 'gm', options: { _sub: 'dc', stat: 'str', dc: 15, target: UB, secret: true } });
      const dcCard = dcAsk.replies.find(x => idsOf(x).some(id => id.startsWith(`dcroll:${UB}:`)));
      const dcId = dcCard ? idsOf(dcCard).find(id => id.startsWith(`dcroll:${UB}:`)) : '';
      const slot = dcId.split(':')[3] || '';
      const hid = dbHandle.prepare("SELECT dc FROM hidden_dcs WHERE guild_id='G1' AND token=?").get(slot.slice(1));
      const nDc = evU().length;
      const dcMsg = dcCard ? { id: nextId(), content: dcCard.content || '', components: dcCard.components.map(r => ({ components: ((r._d || r).components || []).map(b => ({ customId: (b._d || b).customId, label: (b._d || b).label, style: (b._d || b).style, disabled: false })) })) } : null;
      const dcPress = dcCard ? await withDice([16], () => asPlU(UB, { isButton: true, customId: dcId, message: dcMsg })) : null;
      const dcRows = evU().slice(nDc);
      const recapDc = dcRows.find(r => r.kind === 'roll'), diceDc = dcRows.find(r => r.kind === 'dice');
      const body3 = await storyU();
      ok('a secret DC rides the button as a token, never its number; the bot keeps the number and the GM alone is told it',
        /^s[a-z0-9]+$/.test(slot) && hid?.dc === 15 && !dcId.includes(':15:') && /DC \?\?\?/.test(dcCard?.content || '') && /The DC is \*\*15\*\*/.test(saidOf(dcAsk)),
        `${dcId} · ${JSON.stringify(hid)} · ${flatU(saidOf(dcAsk)).slice(0, 200)}`);
      ok('the press reads it back: the verdict lands; the recap’s line says “a hidden DC”, the story “hidden DC”, the record the number',
        /Success|Fail/.test(saidOf(dcPress)) && !!recapDc && /vs a hidden DC — (passed|failed)/.test(recapDc.text) && !/15/.test(recapDc.text.replace(/^[^:]*:/, '')) && partsOf(recapDc)?.recap === 1
          && !!diceDc && partsOf(diceDc)?.dice?.dcHidden === true && partsOf(diceDc)?.dice?.dc === 15 && /vs DC 15 \(hidden\)/.test(diceDc.text)
          && /STR check — 1d20\+4 → \[16\] = 20 vs hidden DC — passed/.test(body3) && !/vs DC 15/.test(body3) && !/vs a hidden DC/.test(body3),
        `${flatU(saidOf(dcPress)).slice(0, 160)} · ${recapDc?.text} ${recapDc?.parts} · ${diceDc?.text}`);

      // 4 · /button roll secret:true; a press with a token waits, a reroll
      // lands it with both throws in the story; a GM may keep for them
      let before = sent.length;
      const plantU = await asGmU({ commandName: 'button', options: { _sub: 'roll', stat: 'str', dc: 12, secret: true } });
      const plantedU = sinceIn('CU1', before).find(m => idsOf(m).some(id => /^btnchk:/.test(id)));
      const plId = plantedU ? idsOf(plantedU).find(id => /^btnchk:/.test(id)) : '';
      ok('/button roll secret:true: the card and the button say “hidden DC”, the id carries a token, the GM alone is told the number',
        /^btnchk:str:s[a-z0-9]+:0:any$/.test(plId) && /hidden DC/.test(plantedU?.content || '') && !/12/.test(plantedU?.content || '') && /The DC is \*\*12\*\*/.test(saidOf(plantU)) && plantU.replies[0]?.ephemeral === true,
        `${plId} · ${plantedU?.content} · ${saidOf(plantU)}`);
      const plB = await withDice([5], () => asPlU(UB, { isButton: true, customId: plId, message: plantedU }));
      ok('pressed without a token it lands at once: a hidden DC, never its number',
        /vs a \*\*hidden DC\*\*/.test(saidOf(plB)) && /\*\*Failed\.\*\*/.test(saidOf(plB)) && !/12/.test(saidOf(plB).replace(/\[\d+\]/g, '')) && !idsIn(plB).some(id => /^rhold:/.test(id)),
        flatU(saidOf(plB)));
      putCharU(UA, { rr: 1 });
      const plA = await withDice([3], () => asPlU(UA, { isButton: true, customId: plId, message: plantedU }));
      const rrId = idsIn(plA).find(id => /^rhold:rr:/.test(id));
      const nPl = evU().length;
      const plA2 = rrId ? await withDice([15], () => asPlU(UA, { isButton: true, customId: rrId, message: plA.replies[0] })) : null;
      const plRows = evU().slice(nPl);
      const plDice = plRows.find(r => r.kind === 'dice');
      const tokA = dbHandle.prepare("SELECT rerolls_current FROM characters WHERE guild_id='G1' AND user_id=?").get(UA)?.rerolls_current;
      ok('with a token in hand the press waits — 🔁 Reroll or ✅ Keep — and a reroll spends it and lands with both throws in the story',
        /Nothing lands yet/.test(saidOf(plA)) && !!rrId && idsIn(plA).some(id => /^rhold:keep:/.test(id)) && /rerolls \*\(reroll\)\*/.test(saidOf(plA2)) && /\*\*Passed\.\*\*/.test(saidOf(plA2))
          && tokA === 0 && !!plDice && /STR — 1d20\+4 → \[3\] = 7, rerolled → \[15\] = 19 vs DC 12 \(hidden\) — passed/.test(plDice.text) && plRows.some(r => r.kind === 'roll' && partsOf(r)?.recap === 1 && /a hidden DC/.test(r.text)),
        `${flatU(saidOf(plA)).slice(0, 160)} · ${flatU(saidOf(plA2)).slice(0, 200)} · tok ${tokA} · ${plDice?.text}`);
      putCharU(UA, { rr: 1 });
      const plA3 = await withDice([9], () => asPlU(UA, { isButton: true, customId: plId, message: plantedU }));
      const keepId = idsIn(plA3).find(id => /^rhold:keep:/.test(id));
      const notYours = keepId ? await asPlU(UB, { isButton: true, customId: keepId, message: plA3.replies[0] }) : null;
      const gmKeep = keepId ? await asGmU({ isButton: true, customId: keepId, message: plA3.replies[0] }) : null;
      const lateKeep = keepId ? await asPlU(UA, { isButton: true, customId: keepId, message: plA3.replies[0] }) : null;
      ok('a roll waiting is its roller’s to throw again; a GM may keep it for them; once landed it stays landed',
        /not yours to keep/.test(saidOf(notYours)) && /keeps the roll/.test(saidOf(gmKeep)) && /\*\*Passed\.\*\*/.test(saidOf(gmKeep)) && /landed already/.test(saidOf(lateKeep)),
        `${flatU(saidOf(notYours))} · ${flatU(saidOf(gmKeep)).slice(0, 160)} · ${flatU(saidOf(lateKeep))}`);

      // 5 · a group roll with a token waits; Call it keeps the waiting
      putCharU(UA, { rr: 1 });
      before = sent.length;
      await asGmU({ commandName: 'button', options: { _sub: 'group', stat: 'str', dc: 10, reason: 'The ford' } });
      const grpU = sinceIn('CU1', before).find(m => idsOf(m).includes('grproll'));
      grpU.edit = async (o) => { if (o?.content) grpU.content = o.content; return grpU; };
      const gA = grpU ? await withDice([12], () => asPlU(UA, { isButton: true, customId: 'grproll', message: grpU })) : null;
      const gRow = dbHandle.prepare("SELECT * FROM group_check_rolls WHERE guild_id='G1' AND message_id=? AND user_id=?").get(grpU?.id, UA);
      const gKeepId = idsIn(gA).find(id => /^rhold:keep:/.test(id));
      const nG = evU().length;
      const gClose = await asGmU({ isButton: true, customId: 'grpclose', message: grpU });
      const gRow2 = dbHandle.prepare("SELECT * FROM group_check_rolls WHERE guild_id='G1' AND message_id=? AND user_id=?").get(grpU?.id, UA);
      const gLate = gKeepId ? await asPlU(UA, { isButton: true, customId: gKeepId, message: gA.replies[1] || gA.replies[0] }) : null;
      const gRows = evU().slice(nG);
      ok('a group roll with a token in hand waits — ⏳ on the board, its own Reroll and Keep — and Call it lets it stand, into the story with the call',
        gRow?.held === 1 && /⏳/.test(saidOf(gA)) && /may reroll/.test(saidOf(gA)) && !!gKeepId && gRow2?.held === 0 && /made it/.test(saidOf(gClose))
          && /landed already/.test(saidOf(gLate)) && gRows.some(r => r.kind === 'dice' && /Group check \(STR\) — 1d20\+4 → \[12\] = 16 vs DC 10 — passed/.test(r.text))
          && gRows.some(r => r.kind === 'dice' && /Group check \(STR vs DC 10\) called — 1 of 1 made it/.test(r.text)),
        `held ${gRow?.held}→${gRow2?.held} · ${flatU(saidOf(gA)).slice(0, 200)} · ${flatU(saidOf(gClose)).slice(0, 120)} · ${flatU(saidOf(gLate))} · ${gRows.map(r => r.text).join(' | ')}`);

      // 6 · NPCs on a called check: one with a token waits on a GM, one
      // without lands at once; a GM's reroll spends the NPC's own token
      const nNpc = evU().length;
      const npcAsk = await withDice([4, 13], () => asGmU({ commandName: 'gm', options: { _sub: 'dc', stat: 'str', dc: 10, npcs: 'Utank, Uhollow' } }));
      const holdMsg = npcAsk.replies.find(x => idsOf(x).some(id => /^rhold:rrn:/.test(id)));
      const rrnId = holdMsg ? idsOf(holdMsg).find(id => /^rhold:rrn:/.test(id)) : '';
      const plTry = rrnId ? await asPlU(UB, { isButton: true, customId: rrnId, message: holdMsg }) : null;
      const npcRr = rrnId ? await withDice([18], () => asGmU({ isButton: true, customId: rrnId, message: holdMsg })) : null;
      const npcRows = evU().slice(nNpc).filter(r => r.kind === 'dice');
      const tankTok = dbHandle.prepare("SELECT rerolls_current FROM npcs WHERE guild_id='G1' AND name='Utank'").get()?.rerolls_current;
      ok('an NPC with a token waits on a GM’s 🔁 or ✅; one without lands on the card at once',
        /Utank\*\* — [^\n]*\n⏳ _Nothing lands yet/.test(saidOf(npcAsk)) && /Uhollow\*\* — [^\n]*\n(✅|❌|🌟|💀)/.test(saidOf(npcAsk)) && !!rrnId && idsOf(holdMsg).some(id => /^rhold:keep:/.test(id))
          && npcRows.some(r => /^Uhollow: STR check — 1d20\+5 → \[13\] = 18 vs DC 10 — passed/.test(r.text)) && /a GM’s to reroll or keep/.test(saidOf(plTry)),
        `${flatU(saidOf(npcAsk)).slice(0, 400)} · ${idsOf(holdMsg)} · ${flatU(saidOf(plTry))}`);
      ok('a GM’s reroll spends the NPC’s own token, once, and the check lands — both throws in the story',
        tankTok === 1 && /rolls again \*\(reroll\)\*/.test(saidOf(npcRr)) && /Utank\*\* — /.test(saidOf(npcRr))
          && npcRows.some(r => /^Utank: STR check — 1d20\+5 → \[4\] = 9, rerolled → \[18\] = 23 vs DC 10 — passed/.test(r.text)),
        `tok ${tankTok} · ${flatU(saidOf(npcRr)).slice(0, 300)} · ${npcRows.map(r => r.text).join(' | ')}`);

      // 7 · ✍️ RP leads every roleplay row and opens the roleplay box
      before = sent.length;
      await asPlU(UA, { commandName: 'rp', options: { speech: 'Onward.' } });
      await asGmU({ commandName: 'npc', options: { _sub: 'say', name: 'Uhollow', speech: 'You will not pass.' } });
      await asGmU({ commandName: 'narrate', options: { text: 'The bridge sways.' } });
      const lines7 = sinceIn('CU1', before).filter(m => idsOf(m).length);
      const rpOpen = await asPlU(UB, { isButton: true, customId: 'rpnew', message: lines7[0] });
      ok('✍️ RP comes first under an /rp line, an NPC’s line and a narration, before Reply and GM; it opens the roleplay box, not a reply',
        lines7.length >= 3 && lines7.every(m => idsOf(m)[0] === 'rpnew' && idsOf(m).some(id => /reply/.test(id))) && modalOf(rpOpen) === 'rpform',
        `${lines7.map(m => idsOf(m).join(',')).join(' | ')} · ${modalOf(rpOpen)}`);

      // 8 · the printed story: the game's lines in blue, a 20 green, a 1 red
      const sumU = await asGmU({ commandName: 'session', options: { _sub: 'summary' } });
      const pdfU = filesOf(sumU)[0]?.a ? Buffer.from(filesOf(sumU)[0].a) : null;
      const zlib = require('zlib');
      let opsU = '';
      if (pdfU) {
        const s = pdfU.toString('latin1');
        for (const m of s.matchAll(/<<\/Filter\/FlateDecode\/Length (\d+)>>\nstream\n/g)) {
          const start = m.index + m[0].length;
          try { opsU += zlib.inflateSync(pdfU.slice(start, start + Number(m[1]))).toString('latin1') + '\n'; } catch {}
        }
      }
      ok('the printed story carries the game’s lines in blue, a natural 20’s in green and a natural 1’s in red',
        /0\.122 0\.306 0\.612 rg/.test(opsU) && /0\.110 0\.451 0\.169 rg/.test(opsU) && /0\.651 0\.110 0\.110 rg/.test(opsU),
        `${pdfU ? pdfU.length : 0} bytes · ${(opsU.match(/[\d.]+ [\d.]+ [\d.]+ rg/g) || []).slice(0, 12).join(' / ')}`);
      // DDICE_PROBE_STORY=<dir> keeps the walk's printed story and its rows, to look at.
      if (process.env.DDICE_PROBE_STORY && pdfU) {
        try { require('fs').writeFileSync(require('path').join(process.env.DDICE_PROBE_STORY, 'u-walk-story.pdf'), pdfU);
          require('fs').writeFileSync(require('path').join(process.env.DDICE_PROBE_STORY, 'u-walk-events.json'), JSON.stringify(evU(), null, 1)); } catch {}
      }
      dbHandle.prepare("UPDATE quests SET status='completed' WHERE guild_id='G1' AND number=993").run();
      dbHandle.prepare("UPDATE fights SET state='idle', turn_order='[]', pend=NULL WHERE guild_id='G1' AND channel_id='CU1'").run();
    } finally {
      guild.members.fetch = realFetchU;
      Math.random = realRandU;
    }
    const threwU = loggedU.filter(l => /ReferenceError|TypeError|is not a function|Cannot read|is not defined|SqliteError|no such column/.test(l));
    console.error = realErrU;
    ok('nothing in the U walk threw', threwU.length === 0, threwU.slice(0, 3).join('\n        '));
  }

  // ── Build U · the run clock (2026-11-23): an instance opens held and
  // starts on /run time start; pause, resume, wind-down and the end land on
  // the quarter-hour; adjust, show and list; a fight or an initiative called
  // before the start asks first; start refuses a run going; a paused run
  // records no press ──
  if (dbHandle) {
    const realErrR = console.error; const loggedR = [];
    console.error = (...a) => { loggedR.push(a.map(x => (x && x.stack) ? x.stack.split('\n').slice(0, 2).join(' | ') : String(x)).join(' ')); };
    const realFetchR = guild.members.fetch;
    const spinWas = dbHandle.prepare("SELECT quest_spinoff FROM guild_config WHERE guild_id='G1'").get()?.quest_spinoff ?? 0;
    try {
      const saidOf = (r) => (r?.replies || []).map(x => x.content || '').join('\n');
      const idsOf = (m) => (m?.components || []).flatMap(row => ((row._d || row).components || []).map(b => (b._d || b).customId || ''));
      const idsIn = (r) => (r?.replies || []).flatMap(x => idsOf(x));
      const settle = async () => { for (let i = 0; i < 80; i++) await new Promise(r => setImmediate(r)); };
      const sinceIn = (cid, n) => sent.slice(n).filter(x => x.channel === cid).map(x => x.msg);
      const flatR = (t) => String(t || '').replace(/\s+/g, ' ');
      const M = 60000;
      const chR = new FakeChannel('CR1', 0, 'r-walk', guild); chR.guildId = 'G1'; channelsById.set('CR1', chR);
      const chR2 = new FakeChannel('CR2', 0, 'r-paused', guild); chR2.guildId = 'G1'; channelsById.set('CR2', chR2);
      const PL = '100000000000000603';
      const plainR = { id: PL, displayName: `user${PL}`, roles: { cache: new Map() }, permissions: { has: () => false } };
      guild.members.fetch = async (uid) => { const mb = await realFetchR(uid); if (uid === PL) { mb.permissions = { has: () => false }; mb.roles = { cache: new Map() }; } return mb; };
      dbHandle.prepare("INSERT OR REPLACE INTO characters (guild_id, user_id, str, con, dex, wis, lck, hp_current, rerolls_current) VALUES ('G1', ?, 4, 5, 3, 3, 2, 10, 0)").run(PL);
      dbHandle.prepare("UPDATE characters SET rerolls_current=0 WHERE guild_id='G1' AND user_id='U2'").run();
      dbHandle.prepare("INSERT OR REPLACE INTO npcs (guild_id, name, str, con, dex, wis, lck, hp_current, rerolls_current) VALUES ('G1', 'Rgob', 3, 4, 2, 1, 1, 6, 0)").run();
      dbHandle.prepare("UPDATE guild_config SET quest_spinoff=0, npc_special=0 WHERE guild_id='G1'").run();
      const asGm = (o, ch = chR) => fire({ channel: ch, userId: 'U1', ...o });
      const runT = (sub, opts = {}, ch = chR, as = 'U1') => fire({ channel: ch, userId: as, ...(as === PL ? { member: plainR } : {}), commandName: 'run', options: { _group: 'time', _sub: sub, ...opts } });
      const press = (ch, uid, id, msg = null) => fire({ channel: ch, userId: uid, isButton: true, customId: id, message: msg || { id: nextId(), content: '', components: [], edit: async () => {} } });
      const qr = (n) => dbHandle.prepare("SELECT * FROM quests WHERE guild_id='G1' AND number=?").get(n);
      const evR = (n) => dbHandle.prepare("SELECT kind, text, at_ms FROM quest_events WHERE guild_id='G1' AND number=? ORDER BY id").all(n);
      const fightIn = (cid) => dbHandle.prepare("SELECT state, turn_order FROM fights WHERE guild_id='G1' AND channel_id=?").get(cid);
      const openHeld = async (options, users) => {
        // Build V: /instance asks, step by step; the roster comes last.
        const w = await walkInstance({ ...instanceWalkArgs(options), userId: 'U1', channel: chR });
        const r0 = w.last;
        const menu = (r0.replies[0]?.components || [])[0]?._d?.components?.[0]?._d || {};
        const key = String(menu.customId || '').split(':')[1];
        if (!key) return { r0, r2: null, row: null, room: null };
        await fire({ channel: chR, userId: 'U1', isSelect: true, customId: menu.customId, values: users, message: { id: nextId(), content: 'x', components: [] } });
        const r2 = await fire({ channel: chR, userId: 'U1', isButton: true, customId: `encgo:${key}`, message: { id: nextId(), content: 'x', components: [] } });
        // Numbers fill gaps, so the run is found by its name, not as the highest.
        const row = dbHandle.prepare("SELECT * FROM quests WHERE guild_id='G1' AND name=? ORDER BY created_at DESC, number DESC LIMIT 1").get(options.name);
        return { r0, r2, row, room: row?.run_thread_id ? channelsById.get(row.run_thread_id) || null : null };
      };

      // 1 · opened held
      let n0 = sent.length;
      const h = await openHeld({ name: 'Held Gate', merits: 1 }, ['U2', PL]);
      const N = h.row?.number;
      const cardH = h.room ? sent.slice(n0).filter(x => x.channel === h.room.id).map(x => x.content).join('\n') : '';
      ok('an instance opens held: seated and roomed, the clock at nought and stopped, nothing on its record; its card, its pointer and its GM say so',
        !!h.room && h.row?.unstarted === 1 && h.row?.paused === 1 && !h.row?.started_at && Number(h.row?.elapsed_ms) === 0 && evR(N).length === 0
          && /Not started\*\* — the clock and the record wait for `\/run time start`/.test(cardH) && /Its clock waits/.test(saidOf(h.r2))
          && sent.slice(n0).some(x => x.channel === 'CR1' && /is open — <#/.test(x.content)),
        `${JSON.stringify({ u: h.row?.unstarted, p: h.row?.paused, s: h.row?.started_at, e: h.row?.elapsed_ms, ev: evR(N).length })} · ${flatR(cardH).slice(0, 160)} · ${flatR(saidOf(h.r2)).slice(0, 300)}`);

      // 2 · before the start: the clock's leaves refuse; a seat is not on the record
      const pz = await runT('pause', {}, h.room), rs = await runT('resume', {}, h.room);
      const wd = await runT('winddown', {}, h.room), en = await runT('end', { summary: 'x' }, h.room);
      await asGm({ commandName: 'session', options: { _sub: 'add', user: 'U1' } }, h.room);
      const seatU1 = dbHandle.prepare("SELECT state FROM quest_members WHERE guild_id='G1' AND number=? AND user_id='U1'").get(N)?.state;
      const nt = await asGm({ commandName: 'session', options: { _sub: 'note', text: 'Early word' } }, h.room);
      ok('before the start: pause, resume, wind-down, end and a note refuse and point at /run time start; a seat added is not on the record',
        /has not started — `\/run time start` starts its clock/.test(saidOf(pz)) && /has not started/.test(saidOf(rs))
          && /has not started — nothing is recorded until `\/run time start`/.test(saidOf(nt))
          && /has not started — there is nothing to wind down/.test(saidOf(wd)) && /never started — `\/run time start` starts it/.test(saidOf(en))
          && qr(N)?.status === 'active' && qr(N)?.unstarted === 1 && evR(N).length === 0 && seatU1 === 'party',
        `${[pz, rs, wd, en, nt].map(r => flatR(saidOf(r)).slice(0, 60)).join(' | ')} · seat ${seatU1} · ev ${evR(N).length}`);

      // 3 · a fight called in its room asks first
      const ask1 = await asGm({ commandName: 'fight', options: { _sub: 'start', players: `<@${PL}>`, npcs: 'Rgob' } }, h.room);
      const go1 = idsIn(ask1).find(id => id.startsWith('offrec:go:')), no1 = idsIn(ask1).find(id => id.startsWith('offrec:no:'));
      const notMine = no1 ? await press(h.room, 'U2', no1) : { replies: [] };
      const denied = no1 ? await press(h.room, 'U1', no1) : { replies: [] };
      const lapsed = go1 ? await press(h.room, 'U1', go1) : { replies: [] };
      const fNo = fightIn(h.room?.id);
      ok('a fight called in a run’s room before the start asks whoever called it; another’s press is refused; Deny calls it off, and its Confirm lapses with it',
        !!go1 && !!no1 && ask1.replies[0]?.ephemeral === true && /has not started — nothing here is recorded until `\/run time start`\. Go ahead off the record\?/.test(saidOf(ask1))
          && /not yours/.test(saidOf(notMine)) && /Called off/.test(saidOf(denied)) && /lapsed/.test(saidOf(lapsed)) && (!fNo || fNo.state === 'idle'),
        `${flatR(saidOf(ask1)).slice(0, 100)} · ${flatR(saidOf(notMine))} · ${flatR(saidOf(denied))} · ${flatR(saidOf(lapsed))} · ${JSON.stringify(fNo || {})}`);
      const ask2 = await asGm({ commandName: 'fight', options: { _sub: 'start', players: `<@${PL}>`, npcs: 'Rgob', manual: true } }, h.room);
      const go2 = idsIn(ask2).find(id => id.startsWith('offrec:go:'));
      const conf = go2 ? await press(h.room, 'U1', go2) : { replies: [] };
      await settle();
      const fOn = fightIn(h.room?.id);
      ok('Confirm goes ahead off the record: the fight runs with the options as typed, and nothing reaches the run’s record',
        /Going ahead off the record/.test(saidOf(conf)) && fOn?.state === 'active' && (fOn?.turn_order || '').includes(PL) && /Rgob/.test(fOn?.turn_order || '') && evR(N).length === 0,
        `${flatR(saidOf(conf)).slice(0, 140)} · ${JSON.stringify(fOn || {}).slice(0, 140)} · ev ${evR(N).length}`);
      // Off the record is a fight like any other: its turn clock runs.
      const tickClk = async () => { for (const t of ticks.filter(t => /turnClockTick/.test(String(t.fn)))) { try { await t.fn(); } catch (e) { loggedR.push(`tick: ${e.message}`); } } await settle(); };
      await asGm({ commandName: 'session', options: { _sub: 'clock', remind: 3, skip: 20 } }, h.room);
      dbHandle.prepare("UPDATE fights SET last_at=?, nudged=0, clock_idle=0 WHERE guild_id='G1' AND channel_id=?").run(Date.now() - 5 * M, h.room?.id);
      n0 = sent.length;
      await tickClk();
      const nudgeR = sinceIn(h.room?.id, n0).find(m => /3 minutes quiet/.test(m.content || ''));
      ok('a fight played off the record keeps its turn clock: a quiet turn is reminded, and nothing reaches the record',
        !!nudgeR && nudgeR.content.includes(`<@${PL}>`) && evR(N).length === 0, `${flatR(nudgeR?.content).slice(0, 140)} · ev ${evR(N).length}`);
      dbHandle.prepare("DELETE FROM turn_clocks WHERE guild_id='G1' AND channel_id=?").run(h.room?.id);
      dbHandle.prepare("DELETE FROM fights WHERE guild_id='G1' AND channel_id=?").run(h.room?.id);

      // 4 · /initiative, /session initiative and /fight auto ask as well
      const ini = await asGm({ commandName: 'initiative', options: { players: `<@${PL}>`, npcs: 'Rgob', signup: false } }, h.room);
      const sini = await asGm({ commandName: 'session', options: { _sub: 'initiative', npcs: 'Rgob' } }, h.room);
      const fa = await asGm({ commandName: 'fight', options: { _sub: 'auto', mode: 'full', players: `<@${PL}>`, npcs: 'Rgob' } }, h.room);
      ok('/initiative, /session initiative and /fight auto ask first in a room not yet started',
        [ini, sini, fa].every(r => idsIn(r).some(id => id.startsWith('offrec:go:'))) && (!fightIn(h.room?.id) || fightIn(h.room?.id).state === 'idle'),
        [ini, sini, fa].map(r => flatR(saidOf(r)).slice(0, 50)).join(' | '));
      const goI = idsIn(ini).find(id => id.startsWith('offrec:go:'));
      const confI = goI ? await press(h.room, 'U1', goI) : { replies: [] };
      await settle();
      const ordI = dbHandle.prepare("SELECT state, entrants FROM turn_orders WHERE guild_id='G1' AND channel_id=?").get(h.room?.id);
      ok('Confirm on /initiative sets the order off the record, with the options as typed, its answer following the press',
        /Going ahead off the record/.test(saidOf(confI)) && /Rolled — the order is set/.test(saidOf(confI)) && ordI?.state === 'running'
          && (ordI?.entrants || '').includes(PL) && /Rgob/.test(ordI?.entrants || '') && evR(N).length === 0,
        `${flatR(saidOf(confI)).slice(0, 200)} · ${JSON.stringify(ordI || {}).slice(0, 160)} · ev ${evR(N).length}`);
      dbHandle.prepare("DELETE FROM turn_orders WHERE guild_id='G1' AND channel_id=?").run(h.room?.id);

      // 5 · the start, by name from elsewhere
      n0 = sent.length;
      const st = await runT('start', { name: String(N) });
      const rowS = qr(N);
      ok('/run time start: the clock runs from nought, the record opens with its first line, the room is told and the GM answered privately',
        rowS?.unstarted === 0 && rowS?.paused === 0 && !!rowS?.started_at && Number(rowS?.elapsed_ms) === 0
          && evR(N).length === 1 && evR(N)[0].kind === 'start' && evR(N)[0].text === 'Encounter begins — 3 in it'
          && sent.slice(n0).some(x => x.channel === h.room?.id && /begins — the clock is running and the record is on/.test(x.content))
          && st.replies[0]?.ephemeral === true,
        `${JSON.stringify({ u: rowS?.unstarted, p: rowS?.paused, e: rowS?.elapsed_ms })} · ${JSON.stringify(evR(N))} · ${flatR(saidOf(st)).slice(0, 100)}`);
      const st2 = await runT('start', {}, h.room);
      const askAfter = await asGm({ commandName: 'initiative', options: { npcs: 'Rgob', signup: false } }, h.room);
      ok('once started, start refuses and nothing asks any more', /already running/.test(saidOf(st2)) && !idsIn(askAfter).some(id => id.startsWith('offrec:')),
        `${flatR(saidOf(st2))} · ${flatR(saidOf(askAfter)).slice(0, 80)}`);

      // 6 · the quarter-hour
      dbHandle.prepare("UPDATE quests SET started_at=? WHERE guild_id='G1' AND number=?").run(Date.now() - 7 * M, N);
      const p1 = await runT('pause', {}, h.room);
      const e1 = Number(qr(N)?.elapsed_ms);
      dbHandle.prepare("UPDATE quests SET elapsed_ms=? WHERE guild_id='G1' AND number=?").run(20 * M, N);
      const r1 = await runT('resume', {}, h.room);
      const rowR = qr(N);
      ok('pause and resume land the clock forward on the quarter-hour: 0h 07m pauses at 0h 15m, 0h 20m resumes at 0h 30m',
        e1 === 15 * M && /paused at \*\*0h 15m\*\*/.test(saidOf(p1)) && Number(rowR?.elapsed_ms) === 30 * M && rowR?.paused === 0 && /resumed at \*\*0h 30m\*\*/.test(saidOf(r1)),
        `${e1 / M}m · ${flatR(saidOf(p1))} · ${Number(rowR?.elapsed_ms) / M}m · ${flatR(saidOf(r1))}`);

      // 7 · adjust
      dbHandle.prepare("UPDATE quests SET paused=1, started_at=NULL, elapsed_ms=? WHERE guild_id='G1' AND number=?").run(30 * M, N);
      const a1 = await runT('adjust', { by: '+30m' }, h.room); const v1 = Number(qr(N)?.elapsed_ms);
      const a2 = await runT('adjust', { by: '-2h' }, h.room); const v2 = Number(qr(N)?.elapsed_ms);
      const a3 = await runT('adjust', { by: '7m' }, h.room);
      const aPl = await runT('adjust', { by: '+15m' }, h.room, PL);
      ok('adjust moves the clock in quarter-hour steps and never below nought, noted on the record; seven minutes is refused, and so is a player',
        v1 === 60 * M && /now \*\*1h 00m\*\*/.test(saidOf(a1)) && v2 === 0 && /stops at nought/.test(saidOf(a2)) && /steps of 15 minutes/.test(saidOf(a3))
          && /Only GMs keep a run/.test(saidOf(aPl)) && evR(N).some(e => /^Clock corrected \+0h 30m — now 1h 00m$/.test(e.text)),
        `${v1 / M} ${v2 / M} · ${flatR(saidOf(a1))} · ${flatR(saidOf(a2))} · ${flatR(saidOf(a3))} · ${flatR(saidOf(aPl))}`);

      // 8 · show and list are anyone's
      dbHandle.prepare("UPDATE quests SET paused=0, started_at=?, elapsed_ms=0 WHERE guild_id='G1' AND number=?").run(Date.now() - 67 * M, N);
      const sh = await runT('show', {}, h.room, PL);
      const ls = await runT('list', {}, chR, PL);
      ok('/run time show and list are open to everyone and say the clock in words',
        /running, \*\*1h 07m\*\*/.test(saidOf(sh)) && /Runs going now/.test(saidOf(ls)) && saidOf(ls).includes('Held Gate') && /running, \*\*1h 07m\*\*/.test(saidOf(ls)),
        `${flatR(saidOf(sh))} · ${flatR(saidOf(ls)).slice(0, 160)}`);

      // 9 · wind-down stops the clock; resume brings it back on the mark
      const w1 = await runT('winddown', {}, h.room);
      await settle();
      const rowW = qr(N);
      const pW = await runT('pause', {}, h.room), wW = await runT('winddown', {}, h.room);
      ok('wind-down stops the clock forward on the quarter-hour and says so; pause and a second wind-down refuse',
        rowW?.winding_down === 1 && rowW?.paused === 1 && !rowW?.started_at && Number(rowW?.elapsed_ms) === 75 * M
          && /the clock stopped at \*\*1h 15m\*\*/.test(saidOf(w1)) && /later with `\/run time end`/.test(saidOf(w1))
          && /its clock has stopped already/.test(saidOf(pW)) && /already winding down/.test(saidOf(wW)),
        `${JSON.stringify({ w: rowW?.winding_down, p: rowW?.paused, e: Number(rowW?.elapsed_ms) / M })} · ${flatR(saidOf(w1)).slice(0, 120)} · ${flatR(saidOf(pW))} · ${flatR(saidOf(wW))}`);
      n0 = sent.length;
      const rW = await runT('resume', {}, h.room);
      const rowB = qr(N);
      ok('resume takes a wound-down run back to running from its mark, and the room is told',
        rowB?.winding_down === 0 && rowB?.paused === 0 && Number(rowB?.elapsed_ms) === 75 * M && /running again at \*\*1h 15m\*\*/.test(saidOf(rW))
          && sent.slice(n0).some(x => x.channel === h.room?.id && /running again at \*\*1h 15m\*\*/.test(x.content)),
        `${JSON.stringify({ w: rowB?.winding_down, p: rowB?.paused, e: Number(rowB?.elapsed_ms) / M })} · ${flatR(saidOf(rW))}`);

      // 10 · the end lands on the quarter-hour too
      dbHandle.prepare("UPDATE quests SET started_at=?, elapsed_ms=? WHERE guild_id='G1' AND number=?").run(Date.now() - 1 * M, 75 * M, N);
      const e2 = (await endViaCard({ channel: h.room, userId: 'U1', commandName: 'run', options: { _group: 'time', _sub: 'end' } }, { summary: 'The gate held.' })).done;
      await settle();
      const rowE = qr(N);
      ok('the end lands the clock forward on the quarter-hour: 1h 16m ends at 1h 30m',
        rowE?.status === 'completed' && Number(rowE?.elapsed_ms) === 90 * M && /Ran for \*\*1h 30m\*\*/.test(saidOf(e2)),
        `${rowE?.status} ${Number(rowE?.elapsed_ms) / M}m · ${flatR(saidOf(e2)).slice(0, 120)}`);

      // 11 · an older quest waits at its played time and starts from it
      const lgR = await openHeld({ name: 'Toll Road', as: 'legacy', played: '6h10m' }, ['U2']);
      const NL = lgR.row?.number;
      await runT('start', { name: String(NL) });
      ok('an older quest waits at its played time and starts from it, forward on the quarter-hour, its first line saying so',
        Number(lgR.row?.elapsed_ms) === 370 * M && lgR.row?.unstarted === 1 && Number(qr(NL)?.elapsed_ms) === 375 * M && qr(NL)?.unstarted === 0
          && evR(NL).some(e => e.kind === 'start' && e.text === 'Picked up from before the bot, 6h 10m already played — 1 in it'),
        `${Number(lgR.row?.elapsed_ms) / M} → ${Number(qr(NL)?.elapsed_ms) / M} · ${JSON.stringify(evR(NL))}`);

      // 12 · the ready card's Start, for a run opened ahead
      const rd = await openHeld({ name: 'Ready Rock' }, ['U2']);
      const NR = rd.row?.number;
      const card = await runT('ready', {}, rd.room);
      const cardMsg = { id: nextId(), content: card.replies[0]?.content || '', components: card.replies[0]?.components || [], edit: async () => {} };
      const tick = await press(rd.room, 'U2', `qready:${NR}`, cardMsg);
      const startId = idsIn(tick).find(id => id.startsWith('qstart:'));
      const pressStart = startId ? await press(rd.room, 'U1', startId) : { replies: [] };
      ok('the ready card offers ▶️ Start once all have ticked on a run opened ahead, and the GM’s press starts it',
        idsIn(card).includes(`qready:${NR}`) && startId === `qstart:${NR}` && qr(NR)?.unstarted === 0 && qr(NR)?.paused === 0 && /begins — the clock is running/.test(saidOf(pressStart)),
        `${idsIn(card)} · ${startId} · ${qr(NR)?.unstarted} · ${flatR(saidOf(pressStart)).slice(0, 100)}`);

      // 13 · start refuses a run going, and its record is kept
      dbHandle.prepare("DELETE FROM quest_events WHERE guild_id='G1' AND number IN (995, 996)").run();
      dbHandle.prepare("DELETE FROM quest_members WHERE guild_id='G1' AND number IN (995, 996)").run();
      dbHandle.prepare("INSERT OR REPLACE INTO quests (guild_id, number, name, status, kind, created_at, run_channel_id, gm_id, started_at) VALUES ('G1', 995, 'Busy Road', 'active', 'quest', 0, 'CR9', 'U1', ?)").run(Date.now() - 30 * M);
      dbHandle.prepare("INSERT OR REPLACE INTO quest_members (guild_id, number, user_id, state) VALUES ('G1', 995, 'U2', 'party')").run();
      dbHandle.prepare("INSERT INTO quest_events (guild_id, number, at_ms, kind, text, wall_at) VALUES ('G1', 995, 60000, 'note', 'Kept', ?)").run(Date.now());
      const sg = await runT('start', { name: '995' });
      ok('start on a run already going refuses, and its record is kept', /already running/.test(saidOf(sg)) && evR(995).some(e => e.text === 'Kept') && !!qr(995)?.started_at,
        `${flatR(saidOf(sg))} · ${JSON.stringify(evR(995))}`);

      // 14 · a paused run records no button press
      dbHandle.prepare("INSERT OR REPLACE INTO quests (guild_id, number, name, status, kind, created_at, run_channel_id, gm_id, started_at, paused, elapsed_ms) VALUES ('G1', 996, 'Quiet Cellar', 'active', 'quest', 0, 'CR2', 'U1', NULL, 1, ?)").run(15 * M);
      n0 = sent.length;
      await asGm({ commandName: 'button', options: { _sub: 'roll', stat: 'str', dc: 5 } }, chR2);
      const planted = sinceIn('CR2', n0).find(m => idsOf(m).some(id => /^btnchk:/.test(id)));
      const plId = planted ? idsOf(planted).find(id => /^btnchk:/.test(id)) : '';
      const pr = plId ? await fire({ channel: chR2, userId: 'U2', isButton: true, customId: plId, message: planted }) : { replies: [] };
      ok('a press on a planted button in a paused run’s room lands, and nothing reaches its record',
        !!plId && /STR|str/.test(saidOf(pr)) && evR(996).length === 0, `${plId} · ${flatR(saidOf(pr)).slice(0, 100)} · ${JSON.stringify(evR(996))}`);
    } finally {
      guild.members.fetch = realFetchR;
      dbHandle.prepare("UPDATE guild_config SET quest_spinoff=? WHERE guild_id='G1'").run(spinWas);
    }
    const threwR = loggedR.filter(l => /ReferenceError|TypeError|is not a function|Cannot read|is not defined|SqliteError|no such column/.test(l));
    console.error = realErrR;
    ok('nothing in the run-clock walk threw', threwR.length === 0, threwR.slice(0, 3).join('\n        '));
  }

  // ── Build V (2026-12-07): /instance asks what the run is, button by
  // button; nothing is taken from the room; a chapter of either kind;
  // /scene; no shared room without a forum; the end card on /run time end
  // and on the wind-down — who is paid, the rewards, the summary, Confirm ──
  if (dbHandle) {
    const realErrV = console.error; const loggedV = [];
    console.error = (...a) => { loggedV.push(a.map(x => (x && x.stack) ? x.stack.split('\n').slice(0, 2).join(' | ') : String(x)).join(' ')); };
    const realFetchV = guild.members.fetch;
    const forumWas = dbHandle.prepare("SELECT quest_instance_forum FROM guild_config WHERE guild_id='G1'").get()?.quest_instance_forum ?? null;
    try {
      const saidOf = (r) => (r?.replies || []).map(x => x.content || '').join('\n');
      const flat = (t) => String(t || '').replace(/\s+/g, ' ');
      const msg = () => ({ id: nextId(), content: 'x', components: [] });
      const modalOf = (r) => (r?.replies || []).find(x => x.modal)?.modal || null;
      const optsOf = (r, re) => { for (const x of r?.replies || []) for (const row of x.components || []) for (const c of ((row._d || row).components || [])) { const d = c._d || c; if (re.test(d.customId || '')) return d.options || []; } return []; };
      const labelsOf = (r) => (r?.replies || []).flatMap(x => (x.components || []).flatMap(row => ((row._d || row).components || []).map(c => (c._d || c).label || '')));
      const chV = new FakeChannel('CV1', 0, 'v-walk', guild); chV.guildId = 'G1'; channelsById.set('CV1', chV);
      if (!channelsById.get('FORUM1')) channelsById.set('FORUM1', new FakeChannel('FORUM1', 15, 'quest-instances', guild));
      dbHandle.prepare("UPDATE guild_config SET quest_instance_forum='FORUM1' WHERE guild_id='G1'").run();
      const PV = '100000000000000701', PV2 = '100000000000000702', PLV = '100000000000000703';
      const nm1 = `user${PV}`, nm2 = `user${PV2}`;
      const plainV = { id: PLV, roles: { cache: new Map() }, permissions: { has: () => false } };
      guild.members.fetch = async (uid) => { const mb = await realFetchV(uid); if (uid === PLV) { mb.permissions = { has: () => false }; mb.roles = { cache: new Map() }; } return mb; };
      for (const u of [PV, PV2, PLV]) dbHandle.prepare("INSERT OR REPLACE INTO characters (guild_id, user_id, str, con, dex, wis, lck, hp_current, rerolls_current, merits) VALUES ('G1', ?, 3, 3, 3, 3, 3, 9, 0, 0)").run(u);
      const qv = (n) => dbHandle.prepare("SELECT * FROM quests WHERE guild_id='G1' AND number=?").get(n);
      const byName = (name) => dbHandle.prepare("SELECT * FROM quests WHERE guild_id='G1' AND name=? ORDER BY created_at DESC, number DESC LIMIT 1").get(name);
      const meritsOf = (u) => dbHandle.prepare("SELECT merits FROM characters WHERE guild_id='G1' AND user_id=?").get(u)?.merits ?? 0;
      const titled = (u, t) => !!dbHandle.prepare("SELECT 1 FROM subject_titles WHERE guild_id='G1' AND subject_id=? AND title=?").get(u, t);
      const gm = (o, ch = chV) => fire({ channel: ch, userId: 'U1', ...o });
      const runT = (sub, opts = {}, ch = chV) => gm({ commandName: 'run', options: { _group: 'time', _sub: sub, ...opts } }, ch);
      const pressV = (id, ch = chV, as = 'U1') => fire({ channel: ch, userId: as, ...(as === PLV ? { member: plainV } : {}), isButton: true, customId: id, message: msg() });
      const formV = (id, fields, ch = chV) => fire({ channel: ch, userId: 'U1', isModal: true, fromMessage: true, customId: id, fields, message: msg() });
      const openV = async (args, users, at = chV) => {
        const w = await walkInstance({ ...args, userId: 'U1', channel: at });
        const key = w.sel.split(':')[1];
        if (!key) return { w, row: null, room: null, open: null };
        await fire({ channel: at, userId: 'U1', isSelect: true, customId: w.sel, values: users, message: msg() });
        const open = await fire({ channel: at, userId: 'U1', isButton: true, customId: `encgo:${key}`, message: msg() });
        const row = byName(args.options.name || args.options.preset);
        return { w, row, room: row?.run_thread_id ? channelsById.get(row.run_thread_id) || null : null, open };
      };
      const cardIn = (room) => room ? sent.filter(x => x.channel === room.id).map(x => x.content).join('\n') : '';

      // 1 · typed alone, it asks
      const noName = await gm({ commandName: 'instance', options: {} });
      const badScene = await gm({ commandName: 'instance', options: { name: 'X', preset: 'No Such Scene' } });
      const plainI = await fire({ channel: chV, userId: PLV, member: plainV, commandName: 'instance', options: { name: 'X' } });
      const ask = await gm({ commandName: 'instance', options: { name: 'Quick Look' } });
      const askIds = idsInR(ask);
      const askKey = (askIds.find(id => id.startsWith('ins:')) || '').split(':')[1];
      const otherPress = askKey ? await pressV(`ins:${askKey}:kind:encounter`, chV, 'U2') : { replies: [] };
      const cancelI = askKey ? await pressV(`encno:${askKey}`) : { replies: [] };
      const lapsedI = askKey ? await pressV(`ins:${askKey}:alone`) : { replies: [] };
      ok('/instance typed alone asks what the run is, privately, with Cancel; it needs a name or a scene; a player is refused; the draft is its GM’s, and a cancelled one has gone',
        ask.replies[0]?.ephemeral === true && /What is it\?/.test(saidOf(ask)) && askIds.includes(`ins:${askKey}:kind:encounter`) && askIds.includes(`ins:${askKey}:kind:legacy`) && askIds.includes(`encno:${askKey}`)
          && /Name it with `name:`/.test(saidOf(noName)) && /No scene called \*\*No Such Scene\*\*/.test(saidOf(badScene)) && /Only GMs open instances/.test(saidOf(plainI))
          && /not yours/.test(saidOf(otherPress)) && /Nothing opened/.test(saidOf(cancelI)) && /draft has gone/.test(saidOf(lapsedI)),
        [ask, noName, badScene, plainI, otherPress, cancelI, lapsedI].map(r => flat(saidOf(r)).slice(0, 50)).join(' | '));

      // 1b · open with nobody: the GM is told how to seat them; the clock waits for one
      const em = await openV({ options: { name: 'Empty Ford' } }, []);
      const emSeatsBefore = em.row ? dbHandle.prepare("SELECT COUNT(*) AS c FROM quest_members WHERE guild_id='G1' AND number=?").get(em.row.number).c : -1;
      const emStart = em.row ? await runT('start', {}, em.room) : { replies: [] };
      if (em.row) await gm({ commandName: 'session', options: { _sub: 'add', user: PV } }, em.room);
      const emStart2 = em.row ? await runT('start', {}, em.room) : { replies: [] };
      ok('Open needs nobody ticked: the run opens empty and held, its card says nobody yet, the GM is told how to seat players; the clock waits for one, then starts',
        !!em.row && emSeatsBefore === 0 && em.row.unstarted === 1 && /In it: nobody yet/.test(cardIn(em.room))
          && /nobody is seated yet/.test(saidOf(em.open)) && new RegExp(`Seat players: \`/session add user:@Players\` in <#${em.room?.id}>, or from anywhere with \`name:Empty Ford\``).test(saidOf(em.open))
          && /once someone is seated/.test(saidOf(em.open)) && /Nobody is seated/.test(saidOf(emStart)) && /begins — the clock is running/.test(saidOf(emStart2)) && qv(em.row.number)?.unstarted === 0,
        `${emSeatsBefore} · ${flat(saidOf(em.open)).slice(0, 300)} · ${flat(saidOf(emStart)).slice(0, 80)} · ${flat(saidOf(emStart2)).slice(0, 80)}`);
      const pk = await openV({ options: { name: 'Seated Ford' } }, [PV]);
      ok('opened with players ticked, the GM is told how to seat the rest', /with 1 in it/.test(saidOf(pk.open)) && /Seat players: `\/session add user:@Players`/.test(saidOf(pk.open)), flat(saidOf(pk.open)).slice(0, 200));

      // 2 · standalone, and said so
      const sa = await openV({ options: { name: 'Lone Hill' } }, [PV]);
      const saSteps = sa.w.steps.map(saidOf);
      const cardSA = cardIn(sa.room);
      ok('an encounter opened standalone says so from the choice on, in its room’s card and in the list; merits left blank are settled at the end',
        /Standalone, or part of a campaign\?/.test(saSteps[1]) && /· standalone/.test(saSteps[2]) && /rewards settled at the end/.test(saSteps[2])
          && sa.row?.instance_kind === 'encounter' && !sa.row?.campaign_id && sa.row?.part == null && Number(sa.row?.merit_reward) === 0
          && /_Standalone\._/.test(cardSA) && /Rewards are settled at the end/.test(cardSA) && /^🎯 /.test(sa.room?.name || ''),
        `${saSteps.map(t => flat(t).slice(0, 70)).join(' | ')} · ${JSON.stringify({ k: sa.row?.instance_kind, c: sa.row?.campaign_id, p: sa.row?.part, m: sa.row?.merit_reward })} · ${flat(cardSA).slice(0, 160)}`);
      await runT('start', { name: String(sa.row?.number) });
      const lsV = await runT('list');
      ok('/run time list says a standalone run is standalone', /Lone Hill\*\* — _standalone_/.test(saidOf(lsV)), flat(saidOf(lsV)).slice(0, 300));

      // 3 · a campaign: no chapters yet, straight to Part 1; then the room's campaign leads the list, offered, never assumed
      await gm({ commandName: 'campaign', options: { _sub: 'create', name: 'Ashen Road' } });
      const c1 = await openV({ options: { name: 'Ash One' }, campaign: 'Ashen Road' }, [PV]);
      ok('a campaign with no chapters yet goes straight to Part 1; the chapter wears the book and says its part',
        c1.row?.instance_kind === 'chapter' && c1.row?.part === 1 && !!c1.row?.campaign_id && !c1.w.steps.flatMap(r => idsInR(r)).some(id => /:ppick$/.test(id))
          && /^📖 /.test(c1.room?.name || '') && /Part 1 of \*\*Ashen Road\*\*/.test(cardIn(c1.room)),
        `${JSON.stringify({ k: c1.row?.instance_kind, p: c1.row?.part })} · ${c1.room?.name} · ${flat(cardIn(c1.room)).slice(0, 120)}`);
      await gm({ commandName: 'campaign', options: { _sub: 'create', name: 'Bright Coast' } });
      const loneHere = await openV({ options: { name: 'Hill Wolves' } }, [PV], c1.room);
      const c2 = await openV({ options: { name: 'Ash Two' }, campaign: 'Ashen Road', part: 'new' }, [PV], c1.room);
      const campOpts = optsOf(c2.w.steps[2], /:cpick$/), partOpts = optsOf(c2.w.steps[3], /:ppick$/);
      ok('opened in a campaign run’s room, a run takes nothing from it: it stands alone unless the campaign is picked, and the room’s campaign leads the list',
        !!loneHere.row && !loneHere.row.campaign_id && loneHere.row.part == null && !/Ashen Road/.test(saidOf(c2.w.steps[1]))
          && campOpts[0]?.label === 'Ashen Road' && /This room/.test(campOpts[0]?.description || '') && campOpts.some(o => o.label === 'Bright Coast')
          && partOpts[0]?.value === 'new' && /Part 2 — a new chapter/.test(partOpts[0]?.label || '') && partOpts.some(o => o.value === '1' && /Part 1 · Ash One/.test(o.label))
          && c2.row?.part === 2 && /Part 2 of \*\*Ashen Road\*\*/.test(saidOf(c2.w.last)),
        `${JSON.stringify(loneHere.row && { c: loneHere.row.campaign_id, p: loneHere.row.part })} · ${JSON.stringify(campOpts.map(o => [o.label, o.description]))} · ${JSON.stringify(partOpts.map(o => [o.label, o.value]))} · p${c2.row?.part}`);
      const again = await walkInstance({ options: { name: 'Ash One Again' }, campaign: 'Ashen Road', part: 1, userId: 'U1', channel: chV });
      ok('picking a chapter already told is another session of it, and says so', /Part 1 \(again — another session of it\) of \*\*Ashen Road\*\*/.test(saidOf(again.last)), flat(saidOf(again.last)).slice(0, 160));

      // 4 · an older quest as a chapter: the book, its part, from before the bot
      const oa = await openV({ options: { name: 'Old Ash' }, kind: 'legacy', campaign: 'Ashen Road', part: 'new', since: '03/08', played: '1h30m' }, [PV]);
      await runT('start', { name: String(oa.row?.number) });
      const oaStart = dbHandle.prepare("SELECT text FROM quest_events WHERE guild_id='G1' AND number=? AND kind='start'").get(oa.row?.number)?.text;
      ok('a quest from before the bot can be a chapter: the book on its room, its part, when it began and the time played; its first line says it',
        oa.row?.instance_kind === 'legacy' && oa.row?.part === 3 && !!oa.row?.campaign_id && oa.row?.legacy_since === '03/08' && Number(oa.row?.played_ms) === 90 * 60000 && Number(oa.row?.merit_reward) === 0
          && /^📖 /.test(oa.room?.name || '') && /Part 3 of \*\*Ashen Road\*\* · picked up from before the bot · begun 03\/08 · 1h 30m played before/.test(cardIn(oa.room))
          && oaStart === 'Part 3, picked up from before the bot (begun 03/08), 1h 30m already played — 1 in it',
        `${JSON.stringify({ k: oa.row?.instance_kind, p: oa.row?.part, s: oa.row?.legacy_since, pl: oa.row?.played_ms })} · ${oa.room?.name} · ${flat(cardIn(oa.room)).slice(0, 160)} · ${oaStart}`);

      // 5 · /scene
      const scSave = await gm({ commandName: 'scene', options: { _sub: 'save', name: 'Wolf Pack', merits: 2 } });
      const scPlain = await fire({ channel: chV, userId: PLV, member: plainV, commandName: 'scene', options: { _sub: 'save', name: 'Nope' } });
      const scList = await fire({ channel: chV, userId: PLV, member: plainV, commandName: 'scene', options: { _sub: 'list' } });
      const wp = await openV({ options: { preset: 'Wolf Pack' } }, [PV]);
      const wpL = await openV({ options: { name: 'Old Wolves', preset: 'Wolf Pack' }, kind: 'legacy' }, [PV]);
      const scRm = await gm({ commandName: 'scene', options: { _sub: 'remove', name: 'Wolf Pack' } });
      ok('/scene keeps the saved scenes — a GM saves and removes, anyone lists; /instance preset: opens one with its merits, which an older quest does not take',
        /Scene \*\*Wolf Pack\*\* saved — `\/instance preset:Wolf Pack` opens it/.test(saidOf(scSave)) && /Only GMs keep scenes/.test(saidOf(scPlain)) && /Wolf Pack\*\* — 2 merits/.test(saidOf(scList))
          && Number(wp.row?.merit_reward) === 2 && wp.row?.name === 'Wolf Pack' && Number(wpL.row?.merit_reward) === 0 && /Forgot \*\*Wolf Pack\*\*/.test(saidOf(scRm)),
        `${flat(saidOf(scSave)).slice(0, 80)} · ${flat(saidOf(scList)).slice(0, 80)} · ${wp.row?.merit_reward}/${wpL.row?.merit_reward}`);

      // 6 · no forum: never in another run's room; a forum that makes no room opens nothing there
      dbHandle.prepare("UPDATE guild_config SET quest_instance_forum=NULL WHERE guild_id='G1'").run();
      const nf1 = await gm({ commandName: 'instance', options: { name: 'Intruder' } }, sa.room);
      const nf2 = await gm({ commandName: 'instance', options: { name: 'Fine Here' } });
      const notForum = new FakeChannel('NF1', 0, 'not-a-forum', guild); channelsById.set('NF1', notForum);
      dbHandle.prepare("UPDATE guild_config SET quest_instance_forum='NF1' WHERE guild_id='G1'").run();
      const rb = await openV({ options: { name: 'Rolled Back' } }, [PV], sa.room);
      dbHandle.prepare("UPDATE guild_config SET quest_instance_forum='FORUM1' WHERE guild_id='G1'").run();
      ok('with no instance forum, /instance is refused in another run’s room — they would share its record — and asks anywhere else; a forum that makes no room opens nothing there',
        /share its record/.test(saidOf(nf1)) && /Lone Hill/.test(saidOf(nf1)) && /What is it\?/.test(saidOf(nf2)) && !byName('Rolled Back') && /Nothing opened/.test(saidOf(rb.open)) && /share its record/.test(saidOf(rb.open)),
        `${flat(saidOf(nf1)).slice(0, 100)} · ${flat(saidOf(nf2)).slice(0, 60)} · ${flat(saidOf(rb.open)).slice(0, 160)}`);

      // 7 · /campaign add makes a chapter of an encounter or an older quest; remove stands it alone
      const addE = await gm({ commandName: 'campaign', options: { _sub: 'add', campaign: 'Bright Coast', quest: loneHere.row?.number } });
      const addL = await gm({ commandName: 'campaign', options: { _sub: 'add', campaign: 'Bright Coast', quest: wpL.row?.number } });
      const rowE = qv(loneHere.row?.number), rowL = qv(wpL.row?.number);
      const remL = await gm({ commandName: 'campaign', options: { _sub: 'remove', quest: wpL.row?.number } });
      const rowL2 = qv(wpL.row?.number);
      ok('/campaign add makes an encounter or an older quest a chapter — the next part — and remove stands it alone again, an older quest still one',
        rowE?.instance_kind === 'chapter' && rowE?.part === 1 && /Part 1 of \*\*Bright Coast\*\*/.test(saidOf(addE))
          && rowL?.instance_kind === 'legacy' && rowL?.part === 2 && /Part 2 of \*\*Bright Coast\*\*/.test(saidOf(addL))
          && rowL2?.instance_kind === 'legacy' && rowL2?.part == null && !rowL2?.campaign_id && /stands alone again/.test(saidOf(remL)),
        `${JSON.stringify([rowE?.instance_kind, rowE?.part, rowL?.instance_kind, rowL?.part, rowL2?.instance_kind, rowL2?.part])} · ${flat(saidOf(remL)).slice(0, 60)}`);

      // 8 · the end card
      const n = sa.row?.number;
      await gm({ commandName: 'session', options: { _sub: 'add', user: PV2 } }, sa.room);
      const e1 = await runT('end', {}, sa.room);
      const order1 = idsInR(e1).filter(id => /^rend:(ok|rw|sum|no):/.test(id));
      const who1 = optsOf(e1, /^rend:who:/);
      ok('/run time end answers privately with the end card and pays nothing yet: merits not set, so Set rewards leads; everyone in it is ticked to be paid',
        e1.i.deferred === true && /nothing is paid until you confirm/.test(saidOf(e1)) && /Merits: \*\*not set yet\*\*/.test(saidOf(e1))
          && order1[0] === `rend:rw:${n}:e` && order1[1] === `rend:ok:${n}:e` && labelsOf(e1).includes('✏️ Set rewards')
          && who1.length === 2 && who1.every(o => o.default === true) && qv(n)?.status === 'active',
        `${flat(saidOf(e1)).slice(0, 200)} · ${order1} · ${JSON.stringify(who1.map(o => [o.value, o.default]))}`);
      const wh = await fire({ channel: sa.room, userId: 'U1', isSelect: true, customId: `rend:who:${n}:e`, values: [PV], message: msg() });
      const rwOpen = await pressV(`rend:rw:${n}:e`, sa.room);
      const rwBad = await formV(`rendf:rw:${n}:e`, { merits: 'lots', rewards: '', title: '' }, sa.room);
      const rwOk = await formV(`rendf:rw:${n}:e`, { merits: '4', rewards: 'A wolf pelt', title: 'Hill-walker' }, sa.room);
      const sumOpen = await pressV(`rend:sum:${n}:e`, sa.room);
      const sumNone = await formV(`rendf:sum:${n}:e`, { summary: '' }, sa.room);
      const plainOk = await pressV(`rend:ok:${n}:e`, sa.room, PLV);
      const cancelE = await pressV(`rend:no:${n}:e`, sa.room);
      let kept = {}; try { kept = JSON.parse(qv(n)?.settle || '{}'); } catch {}
      ok('the card leaves someone out, takes its rewards from the form — a bad number refused — and empties the summary; a player cannot press it; Cancel ends nothing and keeps all of it on the run',
        new RegExp(`Paid: ${nm1} — not ${nm2}`).test(saidOf(wh)) && modalOf(rwOpen) === `rendf:rw:${n}:e` && /Merits are a whole number/.test(saidOf(rwBad))
          && /\*\*4\*\* merits each/.test(saidOf(rwOk)) && /A wolf pelt/.test(saidOf(rwOk)) && /Title: \*\*Hill-walker\*\*/.test(saidOf(rwOk)) && idsInR(rwOk).filter(id => /^rend:(ok|rw)/.test(id))[0] === `rend:ok:${n}:e`
          && modalOf(sumOpen) === `rendf:sum:${n}:e` && /No summary/.test(saidOf(sumNone)) && /Only a GM settles/.test(saidOf(plainOk)) && /Not ended — what you set is kept/.test(saidOf(cancelE))
          && kept.merits === 4 && kept.title === 'Hill-walker' && kept.rewards === 'A wolf pelt' && kept.noSummary === true && (kept.unpaid || []).includes(PV2) && qv(n)?.status === 'active',
        `${flat(saidOf(wh)).slice(0, 120)} · ${flat(saidOf(rwBad)).slice(0, 60)} · ${JSON.stringify(kept)}`);
      const b1 = meritsOf(PV), b2 = meritsOf(PV2);
      const e2 = await runT('end', {}, sa.room);
      const conf = await pressV(`rend:ok:${n}:e`, sa.room);
      let snapV = null; try { snapV = JSON.parse(qv(n)?.completion_snapshot || 'null'); } catch {}
      ok('the card comes back as it was left; Confirm pays and titles only those ticked, says who was not paid, and keeps everyone on the record',
        /\*\*4\*\* merits each/.test(saidOf(e2)) && new RegExp(`— not ${nm2}`).test(saidOf(e2)) && /No summary/.test(saidOf(e2))
          && qv(n)?.status === 'completed' && Number(qv(n)?.merit_reward) === 4 && qv(n)?.rewards === 'A wolf pelt'
          && meritsOf(PV) === b1 + 4 && meritsOf(PV2) === b2 && titled(PV, 'Hill-walker') && !titled(PV2, 'Hill-walker')
          && new RegExp(`Not paid: ${nm2}`).test(saidOf(conf)) && /has ended and paid out/.test(saidOf(conf)) && JSON.stringify(snapV?.party) === JSON.stringify([PV])
          && !!dbHandle.prepare("SELECT 1 FROM quest_summaries WHERE guild_id='G1' AND number=? AND user_id=?").get(n, PV2),
        `${qv(n)?.status} · ${meritsOf(PV) - b1}/${meritsOf(PV2) - b2} · ${flat(saidOf(conf)).slice(0, 200)} · ${JSON.stringify(snapV?.party)}`);
      const reo = await fire({ channel: sa.room, userId: 'U1', isButton: true, customId: `qreopen:${n}`, message: { id: nextId(), content: '', components: [], edit: async () => {} } });
      ok('↩️ Reopen takes back exactly what was paid', meritsOf(PV) === b1 && meritsOf(PV2) === b2 && !titled(PV, 'Hill-walker') && qv(n)?.status === 'active',
        `${meritsOf(PV) - b1}/${meritsOf(PV2) - b2} · ${qv(n)?.status} · ${flat(saidOf(reo)).slice(0, 80)}`);

      // 9 · the wind-down's card: Later keeps; Pay & end now pays; the campaign counts what was paid
      const n1 = c1.row?.number;
      await runT('start', { name: String(n1) });
      await gm({ commandName: 'session', options: { _sub: 'add', user: PV2 } }, c1.room);
      const pv1 = meritsOf(PV), pv2 = meritsOf(PV2);
      const wdv = await runT('winddown', {}, c1.room);
      const later = await pressV(`rend:no:${n1}:w`, c1.room);
      await fire({ channel: c1.room, userId: 'U1', isSelect: true, customId: `rend:who:${n1}:w`, values: [PV], message: msg() });
      await formV(`rendf:rw:${n1}:w`, { merits: '1', rewards: '', title: '' }, c1.room);
      const endW = await runT('end', {}, c1.room);
      const payNow = await pressV(`rend:ok:${n1}:w`, c1.room);
      const campShow = await gm({ commandName: 'campaign', options: { _sub: 'show', campaign: 'Ashen Road' } });
      ok('/run time winddown answers with the same card — ✅ Pay & end now, ⏳ Later — what is set there waits for /run time end, and Pay & end now pays; the campaign card counts the merits paid, not the seats',
        /is winding down — the clock stopped at/.test(saidOf(wdv)) && labelsOf(wdv).includes('✅ Pay & end now') && labelsOf(wdv).includes('⏳ Later') && /Later, then/.test(saidOf(later))
          && /\*\*1\*\* merit each/.test(saidOf(endW)) && qv(n1)?.status === 'completed' && meritsOf(PV) === pv1 + 1 && meritsOf(PV2) === pv2
          && /\*\*1\*\* merits paid/.test(saidOf(campShow)) && /Old Ash 📖 Part 3/.test(saidOf(campShow)),
        `${flat(saidOf(wdv)).slice(0, 120)} · ${labelsOf(wdv)} · ${flat(saidOf(endW)).slice(0, 120)} · ${qv(n1)?.status} · ${flat(saidOf(campShow)).slice(0, 300)}`);

      // 10 · nobody in it: nothing to pay
      dbHandle.prepare("INSERT OR REPLACE INTO quests (guild_id, number, name, status, kind, created_at, run_channel_id, gm_id, started_at) VALUES ('G1', 997, 'Empty Hall', 'active', 'quest', 0, 'CV9', 'U1', ?)").run(Date.now());
      dbHandle.prepare("DELETE FROM quest_members WHERE guild_id='G1' AND number=997").run();
      const empty = await runT('end', { name: '997' });
      ok('/run time end on a run with nobody in it says there is nobody to pay', /Nobody is in \*\*#997-Empty Hall\*\* to pay/.test(saidOf(empty)), flat(saidOf(empty)).slice(0, 120));
      dbHandle.prepare("UPDATE quests SET status='completed' WHERE guild_id='G1' AND number=997").run();
    } finally {
      guild.members.fetch = realFetchV;
      dbHandle.prepare("UPDATE guild_config SET quest_instance_forum=? WHERE guild_id='G1'").run(forumWas);
    }
    const threwV = loggedV.filter(l => /ReferenceError|TypeError|is not a function|Cannot read|is not defined|SqliteError|no such column/.test(l));
    console.error = realErrV;
    ok('nothing in the V walk threw', threwV.length === 0, threwV.slice(0, 3).join('\n        '));
  }

  // ── No button, modal or select id throws on a junk payload ──────────
  {
    const realErrJ = console.error; const loggedJ = [];
    console.error = (...a) => { loggedJ.push(a.map(x => (x && x.stack) ? x.stack.split('\n').slice(0, 2).join(' | ') : String(x)).join(' ')); };
    const bad = []; const ids = new Set();
    for (const m of src.matchAll(/setCustomId\(`?([a-zA-Z]+)[:`']/g)) ids.add(m[1]);
    for (const id of ids) {
      for (const shape of [{ isButton: true }, { isModal: true, fields: {} }, { isSelect: true, values: ['U2'] }]) {
        loggedJ.length = 0;
        const r = await fire({ ...shape, customId: `${id}:probe:1:2`, message: { id: nextId(), content: 'x', components: [], edit: async () => {} } }).catch(e => ({ replies: [{ content: 'THREW ' + e.message }] }));
        const said = r.replies.map(x => x.content || '').join(' ');
        const threw = loggedJ.find(l => /ReferenceError|TypeError|is not a function|Cannot read|is not defined/.test(l));
        if (threw || /hit an error|Something went wrong|^THREW/.test(said)) bad.push(`${id} (${Object.keys(shape)[0]}): ${(threw || said).replace(/\s+/g, ' ').slice(0, 110)}`);
      }
    }
    console.error = realErrJ;
    ok(`no button, modal or select id throws on a junk payload (${ids.size} ids × 3 lanes)`, bad.length === 0, bad.join('\n        '));
  }

  ok('no interaction was acknowledged twice anywhere in this run', doubleAcks.length === 0, doubleAcks.join('\n        '));

  report();
})().catch(e => {
  console.log(`${C.red}probe crashed${C.off}\n${e.stack}`);
  process.exit(1);
});

// The shim records the handle index.js opened, so probes can query the
// very same database the bot is using.
function findDb() { return lastDb; }
// Reaching into the loaded module: index.js keeps everything at module
// scope, so the probe drives it through the same interaction handler the
// gateway would — no exports needed.
function dbRun(sql) { try { lastDb.prepare(sql).run(); } catch (e) { /* probe-only */ } }
function setConfigProbe(key, val) {
  try {
    lastDb.prepare(`INSERT INTO guild_config (guild_id, ${key}) VALUES ('G1', ?)
                    ON CONFLICT(guild_id) DO UPDATE SET ${key}=excluded.${key}`).run(val);
  } catch (e) { /* probe-only */ }
}
function countBotMessages(thread) {
  return sent.filter(x => x.channel === thread.id).length;
}
// The mender is reached the way a GM would reach it: /gm check run.
async function callEnsureCharPage(g2, uid) {
  const r = await fire({ commandName: 'gm', options: { _group: 'check', _sub: 'run' }, userId: uid });
  return r.replies.length > 0;
}
function tableCounts(db) {
  const out = {};
  for (const r of db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()) {
    try { out[r.name] = db.prepare(`SELECT COUNT(*) AS c FROM ${r.name}`).get().c; } catch {}
  }
  return out;
}
function diffCounts(a, b) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter(k => a[k] !== b[k]).map(k => `${k}: ${a[k]}→${b[k]}`).join(', ');
}

function report() {
  // index.js sets intervals that would hold the process open forever.
  const total = pass + failures.length;
  console.log('');
  if (!failures.length) console.log(`${C.grn}all green${C.off} — ${total} probes`);
  else console.log(`${C.red}${failures.length} failed${C.off} of ${total} probes`);
  console.log('');
  process.exit(failures.length ? 1 : 0);
}
