# DDice — Handover

Everything a fresh session needs to work on this bot without reconstructing
it first. Written 2026-08-10. Keep it in the repo: the sandbox that builds
this file is wiped between sessions, so anything not committed is lost.

---

## 1 · What this is

A Discord bot for running tabletop campaigns. One file, `index.js`, about
1.2 MB and 19,900 lines. Node 22, discord.js 14, better-sqlite3, deployed on
Railway with auto-deploy from GitHub (`wolffewrought/DDice`, branch `main`).

Sixteen slash commands, 203 subcommands. Two rulesets behind one seam:
**Knightfall** (five stats, opposed rolls) and **D&D 5e** (SRD only, six
abilities, AC, proficiency). A server picks one with
`/config channels ruleset system:` and cannot change it once sheets exist.

Working on a phone: `index.js` goes to GitHub by hand, Railway deploys it.

---

## 2 · Getting a session started

The sandbox starts empty every time. Upload the repo zip, then:

```bash
mkdir -p /home/claude/ddice && cd /home/claude/work
unzip -o /mnt/user-data/uploads/DDice-main.zip
cd DDice-main && for f in index.js verify.js make_pdfs.py LIMITS.md \
  HANDOFF.md package.json nixpacks.toml README.md; do cp "$f" /home/claude/ddice/; done
cd /home/claude/ddice && node --expose-internals verify.js
```

`sh` here has no brace expansion — `cp {a,b}` fails with "cannot stat".
Use the loop above.

---

## 3 · The verify loop

**Run it before delivering anything.** One file, one command:

```bash
node --expose-internals verify.js        # everything
node --expose-internals verify.js scan   # scanners only
node --expose-internals verify.js test   # harnesses only
node --expose-internals verify.js -v     # list every warning
```

Green means every assertion passed (1526 as of 2026-12-07, build V) and no
scanner found an ERROR. Then run the probe: `node --experimental-sqlite
probe.js` (515 probes: the fight, encounter, override, autocomplete and
every-leaf walks, the GM-gate walk, chat shorthands, scheduled ticks,
junk-id lanes, SQL compile, forum seeding and sweep, one NPC one page, the
A2 walk, the undo walk, the C walk, the D walk (activities: parser,
drafts, shelf, board, party, writer, NPC mentions), the H walk (instances
and sessions, recording, `to:` groups, /rp rolls and called checks, Reply
and the jump header, /edit on roleplay lines), the I walk (as:, played:,
part:, several dice, talk edits, transcripts, the run archive, answering as
an NPC, a 5e guild end to end), the J walk (initiative and the turn clock),
the K walk (held advantage, auto Heroes), the L walk (the naturals on the
specials, a kept hold's answer, the trick's price, stray NPC sheets; and
L2's slipped holds, a defensive feint of 1, `/deception` refused in a
fight, the reroll's words, a cleared exchange; M's attacking 20), the P,
Q, R, S, T, U and V walks, the run-clock walk, and a double-ack check). The probe carries a paper-thin fake
`@napi-rs/canvas` since A2 (text measures by length, drawing is a no-op, a
buffer comes back) so the parchment paths run end to end; verify.js keeps
the canvas absent on purpose, which is the other path.

`--expose-internals` is not decoration: the scanners parse real JavaScript
with node's bundled acorn at `internal/deps/acorn/acorn/dist/acorn`. There is
no network in the sandbox, so npm cannot supply a parser.

`verify.js` sits beside `index.js` and reads it from there. It has eight parts:

| Part | What it does |
|---|---|
| **structure** | A function or top-level binding declared twice (the second silently wins). A repeated object key. A call to a helper that no longer exists. Dead helpers, duplicated 256-char literals, async functions that neither await nor delegate. |
| **wiring** | A command or subcommand registered but never routed. A customId built but not dispatched, or dispatched but never built. An option read that no command declares. |
| **limits** | Every Discord ceiling in LIMITS.md §1–§3 checkable without a network call, plus the per-command character budget, printed every run. |
| **rulesets** | 5e code reachable on a Knightfall server: an ungated entry point, a hard-coded `RULES_DND5E`, a ruleset read bypassing `rulesFor()`. |
| **stubs + loader** | Fake discord.js, better-sqlite3, dotenv and canvas, installed by a require hook, then `index.js` executed for real against them. The discord.js half validates: it refuses anything the real API would refuse, at build time, naming the command. Teach it a new builder method before `index.js` uses one. |
| **harnesses** | `builders` (shape and ceilings, via the stub), `rules` (arithmetic of both damage models, 5e modifiers, `chunkLines`), `pins` (named regressions with the story attached). |
| **scopes** | What the bag-of-names scanners cannot see. Scope-aware: an identifier read where no enclosing scope declares it (a ReferenceError the moment the line runs); a local never read; a call that leaves out a parameter the body reads unguarded. Per-command: an option read in a handler that none of the commands routed to it declares; a group or subcommand compared under a dispatch block that the command does not register; an autocomplete option no branch answers. SQL against the schema: a column no table has, a dynamic-UPDATE key that is not a column, a table nothing queries. Comments naming identifiers that are gone. Added 2026-10-11 after one pass found eight bugs every global check had passed for weeks. |
| **docs** | Every `/command sub [leaf]` named in HELP_CATEGORIES and in make_pdfs.py (read from beside index.js) must be a leaf the command registers — grouped leaves under their group, top-level leaves bare. `doc-names-unknown-command` is an ERROR: a reader typing it gets a command Discord has never heard of. Option names (`name:`) and `/`-lists are skipped; DOC_PROSE is the stoplist. Added 2026-10-11 after seven wrong commands were found in the books by hand. |

### Severity means something

ERROR fails the run and is provably wrong. WARN reports and does not fail:
it needs a human. Do not silence a WARN to get a green run — the fourteen
standing ones are all correct-by-design and are listed in §6.

## 4 · House conventions

- **Patch with Python, not by hand.** Exact-string anchors, a count assert
  per anchor, write at the end. A failed assert persists nothing. Editing a
  1.2 MB file by eye is how functions get clobbered.
- **Deliver only what changed.** Code-only turn: `index.js` alone. Content
  change: the PDFs too. Never zips. Build scripts (`make_pdfs.py`) only when
  asked.
- **PDFs:** six books — Knightfall and DnD5e, each in Player / GameMaster,
  plus the two Examples books. Since 2026-10-11 the Game Master's edition
  carries the table's half as well as the GM's; the Parchment edition (the
  same pages under another cover) was retired 2026-10-14 with T (§10n). Build
  with `DDICE_PDF_OUT=<dir> python3 make_pdfs.py`; the default writes to
  /mnt/user-data/outputs.
- **Ask before architectural changes.** Questions first, build after.
- **Every write is proposed and waits for T's "Build"** (T, 2026-10-13:
  "always plan first before building and always ask me to build — always").
  Diagnosis and reads are free; nothing else is. A direct ask is still a
  plan to confirm, not a licence to build.
- **Plain language in user-facing text.** Every refusal explains what to do
  instead.
- **Ask whether the last build was pushed before writing a CHANGELOG entry**
  (T, 2026-10-13). What's new is dated by key and posted on the boot that
  carries it, so an entry for a build T never deployed would announce
  changes the server does not have. If the previous build is still unpushed,
  the new work joins that entry under its key; only a deployed build earns a
  new date.

### The fall-through convention

The last subcommand in a handler is often reached without a comparison:

```js
if (sub === 'list') { … return …; }

// clean
const quests = …
```

This is deliberate and correct. The wiring scanner cannot distinguish it from a
genuinely unrouted subcommand, which is why `unrouted-subcommand` is a WARN.
Both `/gm test clean` and `duelok` work this way.

---

## 5 · Architecture notes

**The ruleset seam.** `RULESETS = { knightfall, dnd5e }`, read through
`rulesFor(gid)`, which defaults to Knightfall and survives a guild with no
config row yet. Each ruleset answers the same keys: `statBonus`, `hpStat`,
`maxHp`, `damage`, `defence`, `profBonus`, `gates`, `vocabulary`. Add a key
to one and you must add it to the other — a missing key reads `undefined`
and changes behaviour without throwing. `audit_rulesets.py` reports parity.

Gate 5e-only handlers on **capability**, not id: `rules.defence !== 'ac'`
reads better than `rules.id !== 'dnd5e'` and survives a third ruleset.
`handle5eStatus` is the model.

**Knightfall damage is a four-rung ladder.** One for a hit, one more for a
natural maximum, one more for the defender's natural 1, and one more again
for both at once. The pair beats the sum of its parts; that fourth rung is
easy to tidy away by accident and `rulestest.js` pins it.

**Colliding leaf names are fine where the group is read.** `/char show`
exists in both `view` and `profile`; `/standing view` in both `renown` and
`merit`. Safe because both commands call `getSubcommandGroup(false)` and
route on it first. A command that collides without reading the group would
send both leaves to whichever branch is written first.

**Dispatch:** `interactionCreate` handles autocomplete, modal submits, the
fight target select, buttons (via `routeButton`, inside a try that logs the
customId), then chat input commands.

**The file is laid out by family (2026-10-11).** Twenty parts, each under
a double-rule banner, listed in the header at the top of index.js:
PRELUDE · DATABASE · CORE · DICE · RULESETS · CONFIG · CHARACTERS · NPCS ·
WEAPONS · FIGHT · QUESTS · ACTIVITIES · D&D 5E · SCHEDULES · SETUP · GM
TOOLS · COMMANDS · HELP · DISPATCH · BOOT. Data layer, then rendering,
then the command handler, inside each part. New code goes in its family;
a helper used by several goes in CORE. The re-lay was done statement by
statement from the AST (every top-level statement kept byte-for-byte, the
multiset checked before and after) with a TDZ pass proving no module-level
read of a const precedes its declaration; the old sub-banners travelled
with the statement beneath them.

---

## 6 · Standing warnings — all correct, do not "fix"

| Warning | Why it is fine |
|---|---|
| structure · `buildMemorial`, `renderDuel` neither await nor delegate | Both build strings. Harmless. |
| wiring · `/gm clean`, `/npc clear` never compared | `/gm test clean` falls through, §4; `/npc temp clear` is compared as the composed `tempclear`. The seven `/gm check` leaves used to sit here too; the scanner now reads `opt('leaf')` as a compare. |
| wiring · `/config` channels group, `/npc manage` never compared | The leaves route by name; the group is not consulted (the mechanics group is now compared by the autocomplete lane, which is why it dropped off). |
| habits · three triplicated strings | Always the three most-repeated literals left; a rolling list, not a defect. |
| limits · `/npc` at 24/25, `/quest` at 23/25 | Real headroom warning. See §7. |
| limits · two modals at 5/5 rows | LIMITS.md §2. No sixth field is possible. |
| limits · two descriptions at 95 and 98 of 100 chars | Real headroom warning; both still fit. |
| limits · `/config` serializes to ~6,599 of 8,000 | Real headroom warning since build S: the narrator toggle took `/config` to 6,599, one under the builders' 6,600 tripwire, with its descriptions trimmed to fit. The next setting trips both; the tripwire's own note says `/config`'s channels group moves out to a command of its own then — T's call. |
| rulesets · `handleLibrary` ungated | See §7.3 — a judgement call, not a breach. |

---

## 7 · Open items

**1. FIXED — `/gm dc` free text moved onto the card row.** The customId now
carries ten numeric/short tokens; `on_fail` and `on_success` live in
`dc_cards.s_mark` / `f_mark`, keyed by the card's message and read on press.
A card older than the weekly prune loses its marks — the same graceful dark
a pressed button always had after a restart. Pinned so the text cannot creep
back into the id.

**2. `/npc` is at 24 of 25 leaves, `/quest` at 23.** The next subcommand on
either must join a group, as `/config` and `/gm` already do.

**3. FIXED (build Q) — `/library` is refused off 5e.** The picker already hid
it; `handleLibrary` now refuses on a Knightfall server and says why.

**4. The test suite is a rebuild, not the original.** The pre-2026-08-10
suite (~2,500 assertions) lived only in a sandbox and is gone. What exists
now is 962 assertions covering structure, registration and ruleset
arithmetic. Behavioural coverage of quests, fights, the audit ledger and the
quiz system has not been re-accumulated. Add pins to the relevant harness in `verify.js` as each area is touched rather than attempting one large rebuild. (Build Q's probe walk added the question bank, the audit books' routing, rests and lore.)

---

## 7b · NPC forum layout

The NPC forum folds **by category**: one thread per category, named after it
and carrying it as the applied tag, with every NPC in that category as a
single message inside. `npc_category_threads` maps `(guild_id, category)` to
a thread; `npc_pages` keeps its `(guild_id, name)` key, but `thread_id` now
points at the category thread and `message_id` at that NPC's own entry.

Three rules hold it together, and each fails quietly if it goes:

- **Home is: first assigned category, else the coloured order on the sheet,
  else Uncategorised.** The order fallback means knights file under their
  colour automatically; a deliberate category assignment always outranks
  it, so splitting a shared pile like "Knights" into the coloured threads
  is one `categorydelete` — the orphans re-home to their orders. Both
  forums pre-create a thread per category AND per known order
  (`knownOrders` = distinct `npcs.order_name` ∪ `npc_orders` prefixes —
  data-driven, so a D&D server never grows knight threads and order threads
  carry no forum tag, protecting the 20-tag ceiling).
- **Within categories, home is the first one assigned**, by `rowid`, not alphabetical —
  "designate them an enemy" is a decision and later categories are additions
  to it. An NPC in several still lists them all on their entry.
- **A moved NPC leaves the old thread before joining the new one.** Skip that
  and they stand in two threads at once, one of them stale.
- **Deleting an NPC deletes their message, never the thread.** The thread
  belongs to the category and the other NPCs are still in it.

`rebuildNpcForum` lays the whole forum out again and closes any per-NPC
threads the old layout left behind. It runs on `/config channels npcforum
channel:#…` (which defers first — the pass can outrun three seconds on a
large roster) and on `/gm check build:true`, so a server that adopts an
existing forum during setup gets it laid out rather than left half-migrated.

It is safe to run repeatedly, and that rests on one thing: **it must never
clear `npc_pages` first.** An early version did, which made every NPC look
new, so the second run posted a fresh entry beside the existing one and
orphaned it — the whole forum duplicated, silently. `mirrorNpcSheet` already
moves entries correctly on its own; the rebuild just walks the roster.

Uncategorised NPCs go to a single `Uncategorised` thread.

### The portrait forum mirrors it

`npc-portraits` (config key `npc_channel_id`) is laid out to match: the same
categories, the same thread names, the same tags. A GM hunting for a face
looks where they look for the statblock. `npc_portrait_threads` is its own
table — a category has a thread in each forum and they are not the same
thread — and `ensureCategoryThread` picks between them on a `kind` argument
resolved through the `NPC_THREAD_TABLES` whitelist, never from user input.

`ensurePortraitThreads` runs on `/npc categorycreate`, inside
`rebuildNpcForum`, and on `/config channels npcchannel` when it is pointed at
a forum — the manual set lays the threads out on the spot. That handler
accepts a forum or a plain text channel; `isTextBased()` is false for forums,
and the original text-only guard shipped a full day rejecting the intended
channel while `build:true` wrote the same config without complaint. If a
config subcommand's channel guard predates a type conversion, check it.

Three things to know if you touch the upload path:

- **Uploads land in threads, not the forum.** The handler accepts
  `message.channel.parentId === bankId` as well as a direct channel match.
  Only the parentId form fires for a forum bank.
- **Which thread does not matter.** The caption names the NPC; being
  forgiving beats refusing a portrait posted one thread over.
- **A text channel is still a valid bank.** Servers set one before this was
  a forum. `ensurePortraitThreads` returns 0 unless the channel is a forum
  (type 15), and captioned uploads in a text channel work as they always did.

Also fixed there: the handler used to answer *every* image posted anywhere on
the server with a warning when no bank was set, and then `return` — which
swallowed the rest of `messageCreate` for any message carrying an attachment.
It now stays silent outside the bank.

## 7m · Character forum mirrors the NPC forum (2026-08-13)

`ensureCharPage` upgraded to mirror-grade: one thread per character
(existing lore threads upgraded IN PLACE — starter becomes the living
sheet via `charPageBody`, posts below never touched), tags = the eight
colour orders + three classes + `Fallen` (12/20; Kalidale is a force and
Siege Knight a class, per T — neither is an order tag), thread renames
with the player. Every sheet edit re-mirrors through the stats handler's
`done()`; kill/revive re-mirror at dispatch so the Fallen tag follows the
deed; `/gm check build:true` sweeps every character as the manual twin.
`charThreadMigration` (`char_threads_1`) drags all existing characters in
on first boot, born with the v2 discipline: counts, honest flag, first
error named on a vacuous run.

Four-block threads (T-directed): starter = sheet (event-live via done()/
kill/revive), then bot-owned **Inventory · Lore (approved) · Dice** blocks,
ids in char_pages (inv/lore/rolls_msg_id), contents hash-compared
(block_hashes JSON) so unchanged blocks cost zero API traffic. The hourly
sweep (`startCharBlockSweep`, first pass 90s after boot) is the only thing
that touches Dice — the chatty source — answering T's strain question with
a hybrid: rare things live, frequent things batched. ensureCharPage grew a
scope param ('sheet' default for hooks, 'all' for migration/build/sweep). The Dice block
walks the fixed ladder d2/4/6/8/10/12/20 in T's order (unrolled dice say
so; exotic sides append), each row: rolls · average · nat 1 × / nat MAX ×.

## 7n · The rest storm (2026-08-13, live)

The autorest tick's fired branch ran the rest, announced, logged — and
never wrote `last_run`. The advance almost certainly lived inside the old
rest block the resource-mirror rewrite replaced; the excision span
swallowed it. Once the 12h schedule fell due, every 10-minute tick refired
and re-announced forever. Fixed: `upsertSchedule({ last_run })` immediately
after `runAutoRest`, BEFORE the announcement so a failed announce can't
refire; pinned with the ordering. Live mitigation until deploy:
`/gm autorest action:pause` (or `resume`, which resets the clock).

Five-block order (T): Sheet (starter) · Inventory · Lore · **Standing**
(merits/renown totals + last 8 renown_log lines) · Dice; standing_msg_id
joined char_pages. **GM sheets are private by absence** — forums cannot
hide a thread, so a GM's character simply has none (existing thread deleted
on next touch; demotion/promotion self-heals). **Hero** joined the tag
canon (13/20), applied from characters.is_hero. GM privacy upgraded from
absence to LOCATION: `gm_char_forum` (config `gmcharforum`, SETUP_PLAN
`gm-character-sheets` #18 under the GM category, inheriting its perms).
ensureCharPage routes by role; a thread in the wrong forum after
promotion/demotion is deleted and rebuilt where they belong. No GM forum
set → absence, exactly as before.

All-automatic on push (T): `forumSetupMigration` (`gm_forum_lock_1`) births
gm-character-sheets under the GM category wherever it exists and locks the
player forum staff-only (deny @everyone SendMessagesInThreads/Create*,
allow gm_role_id; skipped with a log if no gm role — Discord cannot let a
bot grant itself permissions). A sixth **notice** block ends every thread
with T's exact wording ("…contact a Moderator or Expeditioner. Thank
you!"); notice_msg_id joined char_pages. New-server arrival now audits the
bot's own permissions and names anything missing in the greeting; existing
servers are never audited unprompted — build:true remains their lever.

## 8e · Two quest logs, two audiences (2026-08-16)

Per T: the auto summary (timings, events, payouts) now posts to a NEW
GM-only channel `gm-quest-log` (quest_log_gm, plan gm:true);
`quest-chronicle` stays player-facing and carries the GM's OWN telling.
`complete` gained `summary:`; `/quest run log number: text:` writes or
rewrites afterwards — postQuestTale edits the existing post in place
(found via the stored url) rather than stacking tellings, and UPDATEs
quest_summaries.url so every participant's record points at the tale.
Records prefer taleUrl, falling back to the GM summary only if no tale
exists. The completion reply nudges for a tale when none was given.

### 8e addendum · chronicle as a per-player forum (2026-08-16)

quest-chronicle is now a FORUM with one thread per adventurer
(chronicle_threads ledger; thread named after them and renamed if they
rename). A tale is MIRRORED into the thread of everyone who was there —
each copy located via that player's own quest_summaries.url and edited in
place on a rewrite, so retelling never stacks; every record links that
player's own copy. 150ms paced. Cost accepted knowingly: a six-player
quest stores six copies, which is what makes each thread readable alone.

## 10zzzzzzz · Build V: /instance asks what the run is; nothing from the room; a chapter of either kind; /scene; the end card (2026-12-07)

After build U (pushed as `d8d2b54`). Its What's new has its own key, `2026-12-07`; if it goes out on a later day, move the key to that day.

T asked (2026-12-07): a random instance opened in a campaign quest's room was being joined to that campaign — it should stand alone. Then: `/instance` typed alone, asking with buttons — encounter or quest; standalone or part of a campaign; the campaign; the chapter — the same for a quest from before the bot; a private confirmation at the end to confirm or tweak the rewards, on the wind-down too; rewards left blank at the start settled at the end. One build.

- **`/instance` typed alone** (`handleEncounter`). Options: `name`, `merits`, `preset`, `record`, `quest` (adopt, unchanged). `as:`, `campaign:`, `part:`, `started:`, `played:` are gone — buttons ask them, in one ephemeral message stepped by `instanceStepView(gid, guild, p, key, note)`: `kind` (`ins:<key>:kind:encounter|legacy`), `where` (`ins:<key>:alone|camp`; the campaign button disabled, labelled "No campaigns yet", when none is open), `camp` (select `ins:<key>:cpick`; `openCampaigns(gid, roomCampaignId)` — open campaigns, the room's first), `part` (select `ins:<key>:ppick`: `➕ Part N — a new chapter` (`new`, numbered at open) then `campaignChapters()` — one line per part, its latest session; a campaign with none skips to Part 1), `form` for an older quest (`ins:<key>:form` → modal `insf:<key>` with `since` and `played`; `ins:<key>:skip`), then the roster (`encpick`/`encgo`/`encno`, unchanged). `handleInstanceStep` takes the presses, picks and the form; the draft (`pendingEncounters`, 15 minutes from the last press, lost on a restart) is its GM's. `instanceHead(gid, p)` is the headline every step carries; `instanceMerits(p)` — typed wins, an older quest pays only what is typed, a scene's merits otherwise, null = settled on the end card (stored as 0).
- **Nothing from the room.** The old block that took `campaignOfQuest()` of the run whose room `/instance` was typed in is gone; that campaign is only `roomCampaignId`, listed first. A standalone run's `instanceAside()` is `standalone` (an older quest: `standalone · picked up from before the bot …`), so its card, its room's first post and `/run time list` say it; the archive head says `, standalone`.
- **A chapter of either kind.** `isChapterRun(q)` = an instance with a part in a campaign; `instanceIcon` gives it 📖 whatever its `instance_kind`. An encounter chapter is `instance_kind='chapter'` as before; an older quest made a chapter stays `'legacy'` with `part` and `campaign_id`. `nextChapterPart`/`chapterPartTaken` count `kind='encounter' AND part IS NOT NULL`. `instanceStartWords` for an older-quest chapter: `Part N, picked up from before the bot …`. `/campaign add` on an instance makes it a chapter (`part:` or the next; an encounter becomes `'chapter'`), never an unnumbered "part of"; `/campaign remove` clears the part and stands it alone (`'chapter'` back to `'encounter'`, `'legacy'` stays). Encounters linked without a part before build V stay as they are.
- **Open with nobody ticked** (T, 2026-12-07, after the first cut of V). `encgo` no longer refuses an empty roster: the run opens empty and held, its card says `In it: nobody yet`, and `/run time start` waits for one (`Nobody is seated`). Either way the GM's line after Open says how to seat players — `🪑 Seat players: /session add user:@Players in <#room>, or from anywhere with name:<its name> · /session kick takes one out` — and, empty, that the clock starts once someone is seated.
- **`/scene save|list|remove`** (`handleScene`) — the old `/instance preset` group, moved out because Discord cannot run a command that has subcommands. `/instance preset:` opens one.
- **No shared room.** With no instance forum, `/instance` in a room where `liveRunInRoom(gid, cid)` finds a live run is refused (`noSharedRoomWords`). With a forum set but no room made, `openEncounter` finds the same and deletes the row it just made (`deleteQuest`) instead of landing in the other run's room; `archiveHeaderTouch` now runs after that check.
- **The end card** (`offerEndCard`, `endCardView`, `handleEndCard`). `/run time end` (any run) and `/run time winddown` answer the GM privately — deferred, then the card: the time (`quarterUp`), who is in it (party and departed), merits each (or **not set yet**), other rewards, a title, who is paid, the summary (`endCardSummary`: the GM's, none, or `draftEndingFromLog`). Components: select `rend:who:<n>:<e|w>` (everyone ≤ 25, ticked by default) and `rend:ok|rw|sum|no:<n>:<e|w>`; ✏️ **Set rewards** leads while the merits are not set. Forms `rendf:rw` (merits — a whole number or blank for none — other rewards, title) and `rendf:sum` (blank = no summary). Everything set goes into `quests.settle` (JSON: `merits`, `rewards`, `title`, `unpaid`, `summary`, `noSummary`) as it is set — `runSettle`/`saveSettle` — so the card comes back as it was left, through a restart and from the wind-down to the end; Cancel/Later only close the card. Confirm writes `merit_reward`/`rewards` onto the run, then `handleQuest(answerByFollowUps(press), { sub: 'complete', …, summary, title, unpaid })`. `answerByFollowUps` is the follow-up proxy `replayAsSlash` now builds on. `summary:` and `title:` are off `/run time end` (and their autocomplete); the old drafted-summary card (`offerDraftedEnding`, `handleSessionEnd`, `pendingEndings`) is gone, its ids answer that the draft has gone.
- **The completion pays those left in.** `paid = party − forced.unpaid`: merits, the title and its character pages go to `paid`; the snapshot's `party` is `paid`, so ↩️ Reopen takes back exactly that; `_Not paid: …_` on the card; the record (`quest_summaries`, `quest_runs`, the story) keeps everyone. The campaign card counts merits paid from the snapshot. The completion's own option reads (`title`, `summary`) are gone — the card is the only road. The "No tale written yet" hint names `/quest run log`.

**Tests.** verify: a `build V` harness (16) — `isChapterRun`, `instanceIcon`, `instanceAside`, `instanceMerits`, the older-quest chapter's first line, `runSettle`, `answerByFollowUps`, the `/instance` and `/scene` builders, the routes, nothing taken from the room, no shared room, the chapter numbering and `/campaign add|remove`, the end card on end and wind-down, the completion's `paid`, an empty roster allowed and the seat prompt; pins moved (thirty-three commands, the title and tale from the card, the drafted summary on the card, `/instance`'s kinds, the help families, the ordinary completion by way of the card, the room's campaign offered, `played:`'s refusal now the form's); 1,526 green, 18 warnings. probe: `walkInstance` (the steps, from the old typed options through `instanceWalkArgs`) and `endViaCard` (the card, the summary form, Confirm) carry every earlier walk across; the H walk's §11 tests the card; the month-told-once check counts against what is there (a December run finds November told by the real clock). The V walk (19): the ask and its refusals, Open with nobody (the card, the seat prompt, the start waiting for one) and with someone (the prompt for the rest), standalone said everywhere, straight to Part 1, the room's campaign offered not assumed, another session of a part, an older quest as a chapter and its first line, `/scene`, no shared room (refused; rolled back), `/campaign add|remove` on both kinds, the end card (Set rewards leads; who is paid; the form and a bad number; no summary; a player refused; Cancel keeps; the card as left; Confirm pays and titles the ticked, notes the rest, keeps the record; Reopen takes back what was paid), the wind-down card (Later keeps, Pay & end now pays; the campaign counts merits paid), nobody to pay, nothing thrown; 515 green.

## 10zzzzzz · Build U: every roll in the story, in colour and on whole pages; hidden DCs kept; rerolls on buttons; ✍️ RP (2026-11-23)

After build T (pushed as `d49f351`). Its What's new has its own key, `2026-11-23`; if it goes out on a later day, move the key to that day.

T asked (2026-11-18 to 23, from a screenshot of a story PDF): the dice blue; a page never to cut an action in two, only roleplay longer than a page running on; the `????` gone; a hidden-HP NPC by its word alone; a natural 1's roll line red and a natural 20's green, the name leading it in ink; every mechanic in the story — grapple, feint, disarm, deflect, custom GM checks — with the stat bonus and advantage shown. Then `/button roll` with a hidden DC, rerolls on buttons for a token (GMs for NPCs), and an RP button first on every roleplay row. One build.

- **Every public roll into the story.** Fight rolls had not reached the story since build R (only an NPC's fight card slipped in, as speech). A new event kind, `dice` (`QUEST_EVENT_ICON.dice` 🎲): `parts.dice` = `{ who, uid, npc, hide, label, n, sides, bonus, mode, kept, dropped, total, nat, flat, dc, dcHidden, passed, note, first }`, `parts.rp` = the row id of the post the roll rides under, `parts.out` = outcome lines. `logQuestEvent` now returns the row id and `noteQuestActivity` `{ [quest number]: id }`. Two doors, the audit's own: `recordRoll` → `storyRollFromRecord` (every human or runner roll; `story: false` skips it — the presses that note their own dice once they land — and `story: { label, who, flat, mode, dc, dcHidden, passed, note, first, rp }` hints it; the post link also comes from `interaction.ddiceRpLinks`, set when a fight form's words are logged), and `mirrorAutoRoll` → `storyRollFromAuto` (the bot's rolls; `demo…` and `GM check…` skipped — `landNpcCheck` notes those). `storyGmRoll` takes `/gm roll` and `gmr`, never a secret one. `noteStoryDice` writes the row on every active run of the room (`${who}: ${storyDiceText(d, { full: true })}`, the GM record's line). Labels: `storyLabelOf` reads the audit's context (Attacks X with STR, Defends with DEX, Grapples X, Feints at X, Reads the feint, Resists the grapple, Keeps the hold on X, Breaks against the hold, Tries to break free, Deflects X's blow, Disarms X, Rerolls; heals, effects, deception, activities, initiative, a GM's correction, `/npc roll`, 5e skills and saves, success checks), `storyAutoLabel`, `storyRollLabel`; `storyNameOf` and `storyNpcOf` find who rolled. `storyDiceOf` reads the dice from a result or a hand-built line (`[17, ~~9~~]`); `storyDiceText(d, { full })` writes `Attacks Hollow with STR — 1d20+3, advantage → [17, 9] = 20 vs DC 12 — passed — natural 20`, a reroll as `[4] = 7, rerolled → [15] = 18`. Without `full` (the story) an NPC's bonus is left out when `hide` (NPC stats hidden) and a hidden DC reads `vs hidden DC`; `full` (the record) shows the bonus and `vs DC 14 (hidden)`.
- **Outcomes.** `settleExchange` → `noteStoryOutcome(gid, cid, storyOutcomeOf(r.lines, fightPend(fight).words))`: the settled card's lines up to the turn handover (`\n🎯 **`), less the words block, rules, `-#` hints, anything in backticks, ⏳ lines, the title and the total lines, the mask's ` 🎭`. `/fight auto` notes its outcome; the 5e strike against AC now `recordRoll`s (it never reached the audit) and notes `landedAc` before `offerDefRp`. Lines that only repeated a roll for the recap — break free / keeps held, both disarm lines, the grapple-defence seize, the `/rp` roll, heal's roll, button presses, a called check's — carry `parts.recap: 1` (`recapOnly(e)`): the hourly recap keeps them; the story, the GM record, the completion's `logged` and the archive backfill skip them. The recap, `beatN`, `hourBlocks` and the timeline skip `dice`.
- **The printer.** `PSCROLL_TINT` (blue `0.122 0.306 0.612`, red `0.651 0.110 0.110`, green `0.110 0.451 0.169`): a run may carry `c`, `scrollWrap` keeps it, the sheet sets `rg` before each `Tj`. `scrollInked(runs, faces)` drops what the three faces cannot draw (build R's `?`), so the `─` rules and `????` are gone and a hidden-HP NPC's heart line leaves its word. Each paragraph names a `block`: in `storyParas` a post with its rolls (`s<n>`), each line, each narration paragraph; `printScroll` gives the rest one each (`p<n>`). `scrollSheets` ends a sheet at the start of the block that would cross it when that block fits a whole sheet (44 lines); a longer one starts where it falls. `scrollPartCuts` cuts a story in parts between blocks. `storyEntries` hangs a `dice` row on the post `parts.rp` names (`rolls`), else it stands as `time - **Who**: …`; `{ out }` lines are blue; `roll`, `combat` and `turn` rows are blue, a `roll` row's leading name in bold ink (`named`), and an old run's fight-card line the same. The tint: a natural 20 green, a 1 red, the rest blue; only that roll's line. `recordParas` tints the GM record's 🎲 ⚔ 🔄 lines after their time. `/fight log scroll:true` stays in ink (T's choice for now).
- **Hidden DCs.** Table `hidden_dcs(guild_id, token, dc, at)`, pruned past `HIDDEN_DC_DAYS` (60). `hideDc(gid, dc)` → `s<token>`, the DC slot on a secret `/gm dc` button and on `/button roll secret:true`; `dcSlotOf(gid, slot)` reads it back (`lost` when pruned — `HIDDEN_DC_LOST`); `dcPressParams(customId, gid)` adds `dcLost`, and a lost press refuses. An older card's number reads as ever. The recap line says `vs a hidden DC`, the story `vs hidden DC`. This closed a leak: a secret `/gm dc`'s DC went into the recap and the story, both of which players see.
- **`/button roll secret:true`** (needs `dc:`): the button reads `… vs hidden DC`, the card `against a **hidden DC**`, the GM is told `🤫 The DC is **n** — only you see this.`
- **Rerolls on buttons.** `roll_holds` kinds `planted`, `group` and `npccheck` join `check` and `deception`. Planted: `pressPlanted` (recordRoll with `story: false`; a token in hand → a hold, else `plantedLines` then `notePlanted` — `logButtonPress(…, { recap: true })` and the story's dice), `plantedDiceRoll`, `plantedVs`, `plantedHead`; the press first reads `dcSlotOf`. Group: `group_check_rolls.held` (its ALTER below the last CREATE); a held roll shows ⏳ _(may reroll)_ and is not counted; `landGroupHold` (its row first, sync) → `groupHoldLines` → `noteGroupHold` (`landGroupRoll` and the card's body). Call it runs `takeGroupHolds` before it closes, then lands what waited. `handleRollHoldButton` serves them all: a reroll keeps `v.first` for the story; a GM's Keep keeps every open roll.
- **NPCs on a called check.** `postDcCheck`: an NPC with `rerolls_current > 0` is held (⏳ on the card), the rest land through `landNpcCheck` (its band, the flavour, the sanction, the mark and damage, `noteCheckStory`). The held go into an `npccheck` hold, posted with `npcHoldText` and `npcHoldRows` (`rhold:rrn:<token>:<i>` per NPC, `rhold:keep:<token>`), GM only; `rrn` spends that NPC's token once and keeps its first throw; they land together once none is open. `rollCalledCheck` no longer logs (and is no longer async); `settleCalledCheck(…, { rp, first, story })` logs the recap line and the story's dice; the `/rp` stat roll that answers a check rides under its post.
- **✍️ RP.** `rpNewButton()` (`rpnew`, Secondary) leads `rpLineRow()` and `npcInteractRow()`; `handleRpNewButton` → `rpModal({ gid, gm })` (a GM's with the To picker). `RP_BUTTON_RE` takes `rpnew`, so `/edit` still lists such a line as words. The React reply under an outcome now carries `rpLineRow()`. Lines posted before keep their rows.
- **Docs.** `/help` (Getting Started, Fights' React, Quest Board's story line, NPCs' row, GM's called check and `/gm dc`, Table Tools' `/rp`, `/button roll`, `/button group`, `/narrate`, `/edit`), the rules table's `reroll-keep`, the books (the naturals note, One Reroll Per Roll, React, Roleplay on the Record, the Chronicle, a story note under Ending a Run, Calling for a Check, Buttons and Targets, the NPC row, Narration, Fixing What Was Said; the Examples' Roleplay, Narrating, Buttons and the group check, Wrapping up), What's new `2026-11-23`.

- **`/run time` — the run's clock in one place** (T, 2026-11-23, folded into build U). A new command, `/run`, group `time`: `start`, `pause`, `resume`, `winddown`, `end [summary:] [title:]`, `ready`, `adjust by:`, `show`, each with `name:` and `run:` (blank in the run's own room, found as `/session` finds it), and `list`. `handleRunTime` routes: a board listing named from outside goes to `handleQuest` for `start` (and `ready` while open), as `/quest run start` did; the rest resolve the run and hand `start`, `pause`, `resume`, `winddown` and `ready` to `handleQuest(… { group: 'run' })`; `end` goes to `complete` with a summary, else `offerDraftedEnding`. `show` and `list` are anyone's (`runClockWords`, `runTimeList`), the rest a GM's. Removed: `/session pause|resume|complete`, `/quest run start|pause|resume|ready|winddown|complete`, `/instance list` (and the autocomplete branches that served them). `/timer` is untouched.
- **An instance opens held.** Column `quests.unstarted`; `isUnstarted(q)` = active and `unstarted=1`. `openEncounter` writes `started_at: null, paused: 1, unstarted: 1` and logs nothing; its card says `⏸️ **Not started**`, its GM `⏸️ Its clock waits`. `startUnstartedRun` clears it: the clock runs from its banked time (a legacy run's played time) forward on the quarter-hour, and the record opens with `instanceStartWords` (the line the open used to write). `seatOnInstance` writes no seat note while held, and `/session note` refuses; `questBusyUsers` skips held runs (no rest hold); a held run holds no turn clock (`fightClockTick` and `orderClockTick` hold for `q.paused && !isUnstarted(q)`), so a fight or an order played off the record ticks as anywhere; `/quest run start` on a run already going refuses (it used to `clearQuestEvents`). Pause, resume, wind-down and end refuse before the start. The badge, the card, the book, the timeline, the campaign mark, the standing list and the busy list say not started.
- **The quarter-hour.** `quarterUp(ms)` (`QUARTER_MS`) on start, pause, resume, wind-down and the end. Wind-down now stops the clock (`paused: 1`, `elapsed_ms` banked) and `resume` takes a wound-down run back (`winding_down: 0`, the room told); the `resume` option on wind-down is gone. `runTimeAdjust` moves the clock by whole quarter-hours, never below nought (`clamped`), shifting `last_tick_ms` and `last_recap_ms` with it and noting `Clock corrected …` on the record (not while held).
- **Off the record.** `offRecordGate(interaction, cmd)` in `/fight start`, `/fight auto` (not a demo, not a fight going), `/initiative` and `/session initiative`: in the room of a held run (`unstartedRunIn`) the caller gets an ephemeral warning with `offrec:go:<token>` ✅ Confirm and `offrec:no:<token>` ✖️ Deny (`offRecordAsks`, in memory, 15 minutes). Confirm replays the command as typed: `saveSlashOptions` keeps the leaves, `replayAsSlash` dresses the press as the slash command (`slashOptionsShim`; replies become follow-ups, `ddiceOffRecordOk` skips the gate). The warning never starts the run.
- **Fixes on the way.** `logButtonPress` skips a paused run (`COALESCE(paused,0)=0`). The rest's `who` view names only the runs that hold people (not winding down, not held); the GM archive header and `/quest delete`'s warning say not started and winding down. Every live string naming the old commands now names `/run time` (the idle nag, the drafted ending, the party-full line, the room's intro, the test quest's Try line, the reopened run).

**Tests.** verify: a `build U` harness (28) — the dice read from results and from hand-built lines, a flat d20, the NPC's bonus both ways, a hidden DC both ways, the naturals, the outcome off a card, the labels, recap-only rows, the story's layout and tints, blocks and sheets, part cuts, the inked faces, the printed colours, the record's tints, the two doors, every settle path, the filters, the hidden-DC table, the holds, the RP row; pins moved for `/edit`'s `RP_BUTTON_RE`, the verdict helper, the planted press (stateless but for `hidden_dcs`), `logButtonPress`'s options, the check button's args, the group tally (`!r.held`), the target's words, the `/rp` roll, the timeline, the week's dice count, the talk filters, the bold-and-italic runs and narration's filter; 1,480 green, 18 warnings. probe: the U walk (17) — a fight form's words with its roll under them, the NPC's answer (bonus kept for the record, out of the story), the printed story, the timeline and recap without dice, the naturals and labels, a secret `/gm dc` (token on the button, the number told to the GM alone, the press read back), `/button roll secret:true` (the card, a press without a token, a hold, a reroll with both throws in the story, a GM's Keep), a group hold and Call it, NPC holds (a GM's reroll on the NPC's token), the RP row, the printed tints, nothing thrown. `/run time`: a `build U · /run time` harness (24) — the builder, `quarterUp`, `isUnstarted`, `runClockWords`, `instanceStartWords`, the replay's options and answers, the gates, the held open, the refusals, wind-down and resume, `adjust`, the ready card, the not-started words, the note refused and the turn clock not held before the start, no live word naming a removed command; pins moved (thirty-two commands, the ready check, the roster label, the held instance, the quarter-hour, the help families); 1,508 green, 18 warnings. The run-clock walk (20) — a held open (card, pointer, GM), the refusals before the start (a note among them) and an unrecorded seat, the fight ask (another's press, Deny, a lapsed Confirm), Confirm with the options as typed and nothing on the record, its turn clock reminding a quiet turn, `/initiative`, `/session initiative` and `/fight auto` asking, Confirm on `/initiative` setting the order with its answer following the press, the start from elsewhere and its first line, start refused once going, pause and resume on the quarter-hour, `adjust` (up, down to nought, 7m refused, a player refused, the note), `show` and `list` for a player, wind-down and its refusals, resume from wind-down, the end on the quarter-hour, a legacy run started from its played time, the ready card's Start on a held run, start refused on a running quest with its record kept, a paused run's planted press unrecorded, nothing thrown. Earlier walks moved onto `/run time` (the fake's `options.data`; the H walk's instances start as they open); 496 green. The planted-button probe of the D walk presses Keep when its roll is held.

## 10zzzzz · Build T: the command books posted once (2026-11-17)

After build S (pushed as `a90ca2c`). Its What's new lines join the `2026-11-17` entry; if it goes out on a later day, move them to that day's key.

T found the books posted twice in ddice-pdf after build S went out: build R's at 19:59 and build S's at 21:21. The 19:59 post went up within a minute of build R's push — before build R could be running — so it was build Q's 15-minute check (`startDocsWatch`) landing in the deploy window: it posted build R's books, and the deploy stopped the process before `publishDocs` recorded the post. Build R's first check then posted and recorded its own; build S replaced that one. The unrecorded post had nothing pointing at it.

- `publishDocs` records `docs_msg_id` / `docs_sha` the moment the post is sent, before touching the old one; the player copy records `docs_player_msg_id` the same way.
- `clearOldDocsPosts(client, channel, keepId, re)`: the bot's own posts matching `DOCS_POST_RE` (“**Command reference updated**”) or `DOCS_PLAYER_POST_RE` (“**Player command reference**”), older than the one kept (by snowflake — a newer copy wins), among the channel's last fifty messages, deleted. Called after every post, for both channels.
- `clearOldDocsCopies(client, gid)` runs once a start in `bootMend`, against the posts on record; how many it cleared joins the day's Deploy mend in gm-daily. Build T's own first start clears the 19:59 copy.
- Docs: `/help` (config channels), the GM books' Publishing These Books note, What's new.

**Tests.** verify: a `build T` harness (4 pins); 1,452 green, 18 warnings. probe: the T walk (5) — a push records the new post and clears the copy on record and the one never recorded, leaves the bot's other notices and anyone else's words, the player copy the same; a start clears older copies against the post on record, says so in the Deploy mend, and leaves a newer one; 459 green.

## 10zzzz · Build S: /narrate, the story follows /edit, /dd's box (2026-11-17)

After build R (pushed as `a119e6b`). Its What's new lines join the `2026-11-17` entry again; if it goes out on a later day, move them to that day's key.

- **`/narrate`** (GM): `text:` and `to:` (completed by `addresseeChoices`, as on `/rp` and `/npc say`), or bare for `narrateModal()` (`narrateform`: Narration, `RP_BOX_MAX`; To, a user picker of 25). `handleNarrate` / `handleNarrateModal` → `sendNarration` (deferred) → `postNarration`: through `npcWebhookIn(chan, gid, NARRATION_NAME, the bot's avatar)`, `rpLineRow()` under it (Reply and GM), `@Name` resolved as in an NPC's line, the picked pinged in a last paragraph; no webhook, the bot says it with `📜 **Narration**` on top (`NARRATION_HEAD_RE`). Logged with `noteQuestActivity(…, 'narration', narrationBeat(paras), gm, { msgId: first part, parts: { who: 'Narration', segs: narrationParas(…) }, whole: 1 })` — every paragraph a `p` seg, kept whole — on any run whose room it is, `record_all` or not (a paused run records nothing, as ever). `QUEST_EVENT_ICON.narration` is 📜.
- **The story.** `storyEntries` turns a narration into `{ narr: true, segs }`; `storyParas(entries, { narrator })` prints it as prose with a blank line about each paragraph, or — `guild_config.narrator_heading` = 1, set by `/config mechanics narrator enabled:` — under `time - **Narration**` like a speaker (one heading for a run of narration, its paragraphs running on). `runStoryScroll` reads the setting. The previously-on and summary drafts, the campaign recap, the hourly recap, the hour blocks, the timeline and the GM record carry narration.
- **Gone is gone, whatever the line.** `quest_events.gone` now marks any line taken back, not talk alone: the story, the record, the recaps, the drafts and the timeline skip it.
- **A recorded line follows its post.** `/rp` lines (`postRpLine`) and NPC words (`postAsNpc`, now logging once posted, through `noteNpcSpeech(…, msgId)`) keep their first part's id in `msg_id`, as narration does. `followLineIntoRecord(guild, gid, headId, contents, { rp })` reads the post again (`lineSegsNow`: narration — the name line and the pings under it out; an `/rp` line — `rpPartsOf` words, the pings under them out; an NPC's — the reply link and the pings out) and rewrites the row; no words left, it is gone; a gone row is never brought back. Called by `saveBotEdit`, `saveBotEditParts` (every part as it reads now) and `deleteBotLine` (`markLineGone` when every part came down). `noteLinesGone` follows `MESSAGE_DELETE` / `_BULK` from the gateway: a single post gone, or a post in parts read again from the parts left.
- **`/dd`.** `message:` optional; bare, `ddModal({ header, carried })` (Message, `RP_BOX_MAX`; Header, prefilled; Address, a user picker of one). What the command named (channels, the person) waits in `ddPending` (an hour) under `ddform:p`; lost to a restart, the box says so rather than speak here. `handleDd(interaction, given)` serves both; the 1,800 cut is gone (the length net splits), and the answer is deferred while it posts.
- **Docs.** `/help` (Roleplay, Table Tools, config), the books (Speaking as the Bot, a new Narration section, Fixing What Was Said; the player's Reply paragraph and `/edit`; the examples' Roleplay and a new Narrating the scene), What's new.

**Tests.** verify: a `build S` harness (15) — narration's words, the story both ways, a line read back, the wiring; pins moved for the count (31 commands), `/dd`, `to:`, the label count (12), gone lines, the recap, the fight-card log; 1,448 green, 18 warnings (the new one is `/config` at 6,599, §6). probe: the S walk (18) — the box, a post as Narration with Reply, the record with recording off, paragraphs and a ping, the GM gate, `to:` completion, the story both ways and the toggle, `/edit` on a narration and an `/rp` line, a take-down and a gateway deletion, a long narration in parts, `/dd`'s box, its carried channels, a lost box and the uncut slash; 454 green.

## 10zzz · Build R: every word in the story, the Raw box, the forums split (2026-11-17)

One combined build after build Q (pushed as `cdc8585`). Its What's new lines join the `2026-11-17` entry again (Q's, pushed today); if it goes out on a later day, move them to that day's key — a key dated ahead of the push would sit above the day's threads and be re-posted by the tidy pass until the dates catch up.

- **The record keeps every word, in its parts.** `quest_events.parts` (JSON `{ who, segs: [{ k: 'a'|'s'|'p', t }] }`) and `quest_events.whole` (1 talk kept uncut; -1 talk from before that could not be read again; NULL talk from before build R, cut at 300). `logQuestEvent(…, { msgId, parts, whole })`; `noteQuestActivity(…, opts)` passes them on. `cleanTalk(guild, content, { keepLines })` no longer cuts. `recordRoomTalk` and `noteTalkEdited` keep the parts. `mendCutTalk(client, gid, quest)` reads each line that may have been cut (300 said characters or more) back from the run's thread once, 150 a call, before every story is printed: `runSoFarFile` (summary, wind-down), the completion, the archive backfill.
- **Raw.** `rpSegments(text)`: `*…*`, `***…***`, `_…_` at a word's edge are actions; `"…"` (only from a word's start), `“…”`, `„…“` are speech; the rest are plain lines; `**…**` stays in the words; a mark opened at a word's start and never closed runs to its line's end. `formSegments({ action, speech, raw })` (the Action box's own marks dropped, the Speech box's quotes dropped), `segsToPost(segs, { quote, gap })` (a card's words close, `\n`; a said line `\n\n` — T's three blocks of 2026-10-24), `segsBeat` (the old log text), `segsLines` (`BOT_LINE_RE` per line), `segsForLog` (mentions named). Boxes: `rawLabel()` in `rpModal` (a GM's has it where Dice was), `npcSayModal` and `npcAnswerModal` (both lost the Groups select; `expandGroupPick` still reads a pick from a box opened before); `rpRows()`/`rowField()` in `fightRpModal`, the target's strike (`tgtrp`) and `initRpModal`. `rpWords`/`rpFormSegs` read all three boxes. `composeNpcSay({ …, segs })`; `/npc say raw:` posts as typed and its record is parsed; its 1,800 cap is gone (the length net splits). `postAsNpc(…, { beat })` logs only when handed parts, so a fight card in an NPC's name is no longer logged as its speech. `addresseeChoices(guild, gid, typed)` completes `to:` on `/npc say` and `/rp`: orders, groups, then people from the cache and `members.search` (given 1.5 s); the piece after the last comma.
- **The printed scroll.** `SCROLL_FONT_Z`: DejaVu Sans, Bold and Oblique, Latin + Greek + Cyrillic, no hinting, zlib'd and base64 (~104 KB). `ttfFace` reads head/hhea/maxp/hmtx/cmap (format 4)/post; `scrollPdf` writes Type0/CIDFontType2 Identity-H faces with ToUnicode, the speckle once as a Form XObject (`/ca 0.06`), one radial shading for the burnt corners (each kept to its half of the sheet), the gold rules and diamonds as paths, the text via `faceHex`. `scrollWrap`, `scrollSheets` (a heading never left alone at a sheet's foot), `printScroll({ title, paras, stem })` → `[{ pdf, name, part, of }]`, split by lines into numbered parts while any file passes `SCROLL_FILE_MAX` (7.5 MB; `DDICE_SCROLL_FILE_MAX` overrides it for the tests). `scrollRuns` (bold and italic marks to runs), `scrollClean`, `scrollParasOf`, `scrollPlain` (the woven text), `scrollFileBatches` (a message's attachments ≤ 9 MB, the rest following), `scrollFileName` (the heading as typed; the stem without what a file name cannot hold, spaces as dashes). No canvas anywhere in it. `scrollBookFitting`, `STORY_BEATS_MAX` and `SCROLL_BODY_MAX` are gone; `renderScrollBook` stays for the activity shelf.
- **Rule 1.** `storyEntries(events, nameOf)` — parts first; `oldStoryEntry` takes old lines apart (talk through `rpSegments`; a player's `action · “speech”`; an NPC's whole post in curly quotes, the pings after it dropped; an old fight card logged as an NPC's speech becomes a line) — and `storyParas` (heading `time - ` + the bold name, a blank line at each change, lines as `time - text`). `runStoryScroll(…, { sofar, filename, nameOf })` → `{ pdf, name, files }`; `runRecordScroll` and `/fight log scroll:true` print the same way. `makeTextPdf` runs onto further pages (the fallback and the career PDFs).
- **filename:** on `/session summary` and `/fight log` (with `scroll:true`).
- **Completion and archive.** The story's parts hang on the card (`storyBatches`, the rest as follow-ups); no corrected transcript; `archiveFinishedRun(…, { storyFiles, recordFile, talk: { raw } })`.
- **Forums.** Plan: `chronicle_forum` (players), `gm_daily_forum`, `gm_digest_forum` named gm-weekly, `gm_monthly_forum`. Config: `gm_daily_day/thread/listed`, `gm_monthly_month`, `gm_monthly_counts`, `forums_split_at`. `dailyThread` (one maker at a time), `postDailyList` (08:00 UK; an early thread's head edited, the overflow beneath), `postRestartReport` (the Deploy mend, beneath). `postMonthly`/`monthlyLines` (`lastMonth`, `ukMidnight`, `ukDayKey`, `ukHour`, `lastSeenAt`; command use is the difference from the last report's counts). `postWeekTale` → chronicle. `postWeeklyDigest`: the activities, then the waiting list. `splitUpdateForums`, once: renames gm-digest, rewrites gm-updates' about line, moves the bot-only Deploy mends a day a thread (archived) and the Weekly chronicles (`allDatedThreads` pages the archive; `botOnlyMessages`), a day already moved (by title) not moved twice; it waits until both new forums exist.
- **The waiting list.** `WAITING_KINDS`, `QUEUE_KINDS`, `waitingItems(gid)` (`{ kind, label, since, url }`), `waitingLine`, `waitingLines`; `stalledReport` is the kinds outside the queue. Behind `/gm queue`, `/gm check stalled`, gm-daily, gm-weekly and gm-monthly. New since-dates: `quest_members.state_at`, `quests.winding_at`, `stories.draft_at`.

**Tests.** verify: a `build R` harness (24) — the parser, the story by rule 1, the printed file and its parts, the names, the waiting line, the UK clock, the wiring; 1,426 green. probe: the Build R walk (30 probes, `Date.now` stubbed for the forums: a restart at 06:30, the list at 08:05, the next day, the 1st at 07:00 and 08:30); FakeChannel learned `edit` and `setArchived`; 436 green.

## 10zz · Build Q: /timer, 4,000 boxes and posts in parts, the wind-down post, 5e moves (2026-11-17)

One combined build. Its What's new lines join today's entry, `2026-11-17` (build P's, already pushed): a second push in a day grows the day's entry, and `growChangelog` re-posts the thread whole, or adds "Added since this was posted" where someone has written in it. A new key would have to be tomorrow's date — a thread dated tomorrow sits above today's Deploy mend, and the tidy pass re-posts it on every boot until the dates catch up.

- **The 2,000 net.** `POST_MAX`/`POST_CUT`; `splitLongLine` (breaks at spaces, re-wraps `*…*`/`_…_`), `chunkText` (fills, closes and reopens code fences), `fitPayloads(payload, { mode })` (`send`: buttons/files on the last part, reply on the first; `edit`: the first part clears old rows; `update`: the card keeps them). `installLengthNet(require('discord.js'))` wraps every channel class's `send` and `Message.prototype.edit` at load; `armLength(interaction)` wraps `reply`/`editReply`/`followUp`/`update` per interaction (ephemeral parts stay ephemeral). An edit cannot grow: `fitEditText` keeps the start and the foot (a card's verdict) and loses the middle. NPC webhooks are split by hand in the voice. `sendLong`/`replyLong` put rows on the last part.
- **Posts in parts.** Table `post_parts(guild_id, channel_id, part_id, head_id, idx, at)` (pruned at 90 days); `notePostParts`, `postPartsOf`. `/edit` and Edit (DDice) on a part open `openPartsEditModal` (`boteditp:<ch>:<head>:<start>`, five parts a form via `partsWindow`), saved by `saveBotEditParts`; `deleteBotLine` takes every part. `/rp` builds its parts with `partsWithTail` (the roll whole at the foot of the last).
- **4,000 boxes.** `RP_BOX_MAX` on every roleplay box (fight forms, `/rp`, targets, NPC say/answer, `/deception`); `italicLines`/`withWords` mark each line. The run log keeps every word (`rpBeatText`); `questEventLine` shows 300 (`EVENT_LINE_MAX`). Story caps: `STORY_BEATS_MAX` 400, `SCROLL_BODY_MAX` 40,000; `scrollBookFitting` re-renders at JPEG 75/60, then trims, to stay under 7.5 MB.
- **Standard face.** The run's story, the GM run record and `/fight log scroll:true` render with `family = 'standard'` (parchment kept); the scroll font is for `/gm scroll` and the parchment sheet.
- **Wind-down post.** `hourBlocks(events, nowMs)` (quiet hours run together, the last hour "so far", `remind`/`recap`/`talk` left out) and `postWindDown` (hours, then `runSoFarFile` — shared with `/session summary` — and `fbq:<n>`). The GM is answered first, then it posts; a resume posts only the line.
- **Review.** `reviewRefusal(gid, uid, run)` — party or departed, one `feedback_log` row each — on the press and on the submit.
- **Instances' clock.** `questTick` no longer `continue`s for encounters after the idle nag: recap and time check as a quest.
- **Clock on the second.** `nextClockMark` (fights: auto restart, remind, skip; orders: remind, skip, within the next minute) and `setClockWake`, called at the end of every `turnClockTick`. `DDICE_PRECISE_TIMERS=0` turns the wakes (and timer wakes) off — the probe sets it and walks the ticks by hand.
- **/timer.** Table `gm_timers`; `/timer set|list|cancel` (GM), autocomplete on `number`; card `timerCard` with `tmr:cancel:<id>`; `armTimer` (setTimeout), `ringTimer` (claimed by one UPDATE, so the wake, the tick and the boot never double-ring; late past 15 s), `ringDueTimers` in the minute tick, `armTimers` at boot.
- **Fight fixes.** `stripHoldCard`/`rememberHoldCard`/`dropButtons` (Break free and Stay go once answered; in memory). A disarmed holder's turn rows carry Release (`fightAnswerRows('retrieve', { holding })`). `fight_calls.touched_at` + `lapseFightCalls` (a day). `/library` gated to 5e at run time. `MODE_NOT_A_FIGHT_MOVE` on `/roll action:` with `mode:`. `/deception` forms in `deception_forms` for an hour (`keepDeceptionForm`/`takeDeceptionForm`). `voiceName`/`unvoiceName` — a hair space after the d of "discord" and the c of "clyde" in a webhook name, stripped wherever a name is read back.
- **5e moves.** `fiveMoves(gid)`, `skill5e`, `bestSkill5e` (Athletics/Acrobatics), `attackBonus5e`. Grapple/save/escape: Athletics against the better skill, strictly higher, no naturals, no wounds, no strain, no Maintain (refused), holder may strike the captive, `turnRowsFor` gives the holder `['atk','release']`. Disarm: attack roll against the better skill (`pend.g5` names it). Feint: Deception against Insight; taken in sets `feintEdge:<target>` on the feinter, spent by the next attack on them — by hand, by the auto-pilot or by the clock (`feintEdgeOn`, `autoRoll(…, 'feint')`). Deflect, Disarm-as-answer and Grapple-as-defence refused with `NOT_ON_5E_ANSWER`. Held fighters swing as ever on 5e in every strike path. `defStatLabel` shows AC as "AC" (it read "undefined" in the exchange), the fight log neither tallies AC as a defence roll nor shows its `[0]`.

**Tests.** verify: a `build Q` harness (33) over the net's pure parts, the voices, the hours, the timer card, AC's label and the pins; 1,402 green. probe: the Build Q section (31 probes; FakeChannel throws over 2,000 like Discord, records `allowedMentions`; the fake canvas records fonts); 405 green.

## 10z · Build P: Reroll/Keep, sides and the cast, NPC moves, /gm effect, /health (2026-11-17)

One combined build. In order of the code:

- **Pending exchange.** Every fight roll is stored first (`fights.pend` holds who kept, what the bot threw, an answer's kind and words) and lands through one door, `settleExchange` → `landExchange`, shared by `/fight resolve`, the auto-pilot and the clock. `rollOpen`/`openRolls` say who may still throw again (a token in hand, not kept, not the bot's, not a custom roll, not an auto-piloted NPC). `finishRoll` shows a roll and waits, or lands it. The special moves split into a runner (rolls, `storeAnswer`) and a `settle*` (lands): Deflect, Disarm both ways, Grapple-as-defence, Escape. `atk_kind` gains `disarm` and `escape` for own-turn moves whose second roll is the bot's (`pend.db`).
- **Reroll/Keep.** `/fight rr [npc:]` rewritten; `/fight keep [npc:]`; buttons `frr`, `fkeep`, `frrn:atk|def` (a GM choosing between two NPC rolls). Resolve is GM-only when `fightHasNpc`. `fightWaitingOn` has `keep` (with `ids`) and a `gm` flag on resolve; the clock reminds with the pair and keeps on timeout.
- **React.** `offerDefRp` adds `fdrp:<fid>` under each landed exchange (on the end card for the last blow); the form posts words and strips the button.
- **Sides & cast.** `fights.sides` (`ally`), `foesOf`, `fightWinners`, `dropFighter`; `quests.npc_cast` with `/session npcs`; `npcs.reveal` per-NPC HP visibility.
- **NPC moves.** `actorId` through every runner; `npc:` on every `/fight act`; `fnact:<move>` buttons and the `fightactn:` picker; `autoPilotHand` lets the auto-pilot drive a runner (its whispers kept, its public lines posted; `recordRoll` files it as the bot). `autoNpcMove`/`autoNpcAnswer` at `getNpcSpecialChance` (`/config mechanics npcspecial`, default 33). `autoChainBusy` keeps one chain a fight.
- **/gm effect.** Table `gm_effects`; buttons `gfx:use|def|land|drop`, select `gfx:pick`; `gfxLand` wounds, drops, passes the holder's turn.
- **Away from fights.** `roll_holds` + `rhold:rr|keep` for called checks and `/deception` (`landDeception`).
- **HP.** `/health adjust` (GM), `/heal`; `!hp` gone, `!heal`/`!h` point to `/heal`.
- **Fixes found in the audit:** forfeit skipped a turn; `auto_npc` never reset by `standDownFight`; the picker read a non-existent `fight.practice`; a grappler NPC on auto with nobody else to fight stalled; `/help category:rules` was cut at 1,900 chars.

**Tests.** probe: Build P section, probes 1–24 (fragments in the session scratchpad are disposable; the assembled section is in probe.js). Probes set `npc_special=0` globally (direct `UPDATE guild_config` — `setConfigProbe` does not reach that column) except the dedicated auto-move probe.

## 10y · Initiative: naturals first and last, two actions and a roleplay turn, the players' own rolls (2026-11-10, build O)

T asked (10 Nov): "If a player gets a nat 20 initiative + dex then they are
first in turn and get a extra action (extra attack in combat)", multiple 20s
by DEX then "chronological order of who rolled the nat 20s", nat 1s last
and "lose a turn (same in combat)", several 1s lower DEX lower and on one
DEX "the player who rolled the first nat 1 ... will be the last". Then:
"Give the option for the bot to roll for everyone, manual rolling and also
for people to apply to a initiative group"; /initiative and /session
initiative both stay; "Equal rolls follow the chronological method";
"Knightfall should use the dex modifier too" (the DEX stat as it stands,
`statBonusOf`); "for those that get a skipped turn give them the role play
button instead of taking an action". What was built:

**One rule.** `rollStamp()` (monotonic ms) stamps every roll `at`;
`initiativeCompare` bands 20s (DEX desc, then earliest), the rest (total
desc, then earliest), 1s (DEX desc, then LATEST first — the first to roll a
1 sits lowest); `sortInitiative(list, nameOf)` sorts and returns the
`⏱️` lines for level groups. `settleInitiativeTies` and its rerolls are
gone. Used by `/fight start`, a called fight's Begin, `/fight auto` (both
modes), `/fight auto mode:Demo` (the compare alone) and an order's
`settleTurnOrder`; a running order's joiner is spliced in by the compare.

**The fight's naturals** live in `effect_state`: `initiativeFlags` writes
`extraAction` (20) / `rpTurn` (1) at the start; `setInitiativeFlag` on
`/fight add` and `/fight addnpc` (placement stays next/last).
`keepTurnForExtra` sits at the top of `passTurn`, before the strain in both
of `resolveExchange`'s turn ends (not when `midAction` — a 5e fighter's
swings before the last) and in the deflect path: it consumes the flag and
re-announces the same fighter (`announceNextTurn(..., { again: true })`
skips `tickConditions`), no strain. `rpTurnOf` / `rpTurnRefusal`:
`turnRowsFor` gives Roleplay alone (`fact:roleplay`, `fnroleplay` for a
GM's NPC; before the disarmed check), every own-turn runner, the typed
`/fight atk`, the custom `/roll fight:true`, the pickers and the router
refuse it first. `roleplayTurn(guild, gid, cid, actorId, deliver, flavour)`
consumes it, re-arms the once-a-round answers, takes `disarmed` with it
("the lost turn goes to retrieving"), notes the quest, `passTurn`s (strain
lands). Reached by `runFightRoleplay` (`/fight act action:Roleplay`, `/roll
action:Roleplay`, the form `frp` kind `roleplay`), the auto-pilot and
`clockStrike`. Skips (`gmSkipTurn`, `/fight skip`, `clockSkipFight`)
consume both flags — a skip is the whole turn; `/fight skip` now also
counts a disarmed fighter's skip as the retrieval (`SKIPPED_RETRIEVAL`,
shared) as the other two did. The clock's reminder says a roleplay turn
"passes". `/fight auto mode:Full` keeps `extraLeft`/`rpLeft` sets; its
round count (`exchanges`) now counts turns. `fighterStateLine` shows both
marks; the start's first line (`firstTurnPrompt`) says them, and a 1 first
in line gets its button on the start card. `startFightFromInits` is the
shared start (hp/rr state, sort, lines, the clean row with the flags).

**A called fight.** Table `fight_calls` (state open|begun|cancelled,
roll_mode, open, floor_hp, entrants with roll/dex/total/at, card_msg_id,
created_at = the buttons' stamp). `/fight start roll:Players` (any player
named) or `signup:true` → `openFightCall` (deferred; downed left out; NPCs
rolled at once with Players; the players to roll and an open card's run
party pinged). Card `fightCallView`: Join/Leave when open, 🎲 Roll with
Players, Add NPCs (`fcallnpc`, `initNpcModal(..., { fight: true })`, NPCs
only — a bare name is left out, the downed too), Begin, Cancel.
`handleFightCallButton`: Join checks sheet/approval/fallen/floor
(`fightJoinRefusal`) and rolls with Players (`rollEntrant` with the
interaction → `recordRoll` as the player's); Roll; named-only, the last
roll calls `beginFightCall`. Begin/Cancel are a GM's or the caller's.
`beginFightCall` closes the call before any await (deferUpdate), re-reads
the room after `partitionDowned`, reopens on failure, rolls the rest
(`mirrorAutoRoll`), starts, edits the card, posts the order. `/fight start`
and npconly refuse while a call is open; `/fight end` calls it off; the
temp sweep spares its NPCs (`orderNpcNames`). `manual:` with `roll:`/
`signup:` is refused.

**Out of combat.** `turn_orders.roll_mode` and `.open` (ALTERs, old rows
= bot/open). `/initiative` (new top level, 27 commands) and `/session
initiative` share `handleSessionInitiative` and the same options (written
out twice — the scope scanner reads options in the builder). Closed + bot
→ `settleTurnOrder` at once (no card to join). Players: names/NPCs rolled
at once, `init:roll`, Join rolls you; closed, the last roll →
`closeInitiative`. Entries carry `at`, `x2` (20) and `rp` (1).
`advanceTurnOrder`: a `done` on `x2` keeps the turn (new key, "first
action is done — a second follows"); any other move spends both flags;
`how: 'rp'` with `words`. The turn card and the reminder show 🎭 Roleplay
(`init:rp:<key>`) in place of Done; Done on an rp turn opens the same form
(`initRpModal` → `initrp:<key>` → `handleInitRpModal`); `/session turn
action:next` passes it as `rp`. The order card marks naturals and keeps
"d20 + DEX, highest first".

**Words.** RULES `initiative`; `/help` (/fight start, roll:Players and
signup:true, Roleplay, /initiative and /session initiative, /session turn
add); the `2026-11-10` changelog entry gained four GM lines and two
player lines at its head (a key must never be later than the deploy: a
`2026-11-11` entry broke the probe's gm-updates order on the 10th; if this
goes out on the 11th, `growChangelog` re-posts the 10/11 thread whole). Books: Knightfall fight part (the start rows,
`/fight add`, the Roleplay rows, the buttons row, How a Fight Runs and its
new initiative table, compacted so it does not split on the Player
book's page); both systems' quest parts (players' Taking Turns, GM's
Initiative and the Turn Clock, its code rows); 5e's Saves, Skills and
Initiative; both Examples books. All six PDFs move.

**Tests.** verify: a `build O` harness (sorter units, flags, tags, the
rule text, the keep/rp/call pins), the reworded tie and initiative pins,
27 commands. probe: the C walk's tie probe rewritten (level total, no
rerolls), the J walk's order check follows the rule, and the O walk
(12): the start's order and marks; two actions (grab then strike); the
roleplay turn (refusals, the form, typed, the strain); skips; the clock
and the auto-pilot passing it; joiners; the auto-pilot's two swings; a
called fight with Players (the last roll begins it) and with sign-ups;
`/fight end` on a call; `/initiative` with Players and only those named
(two Dones, Roleplay, round two clean); a joiner's place; closed + bot.

**Not built (said, not asked):** `/help category:rules` slices the table
at 1900 characters, so most of it (this rule included) never shows.

## 10x · The special moves' carry-overs, Disarm both ways, the disarmed turn, /deception's form (2026-11-10, build N)

T queued these over 9–10 Nov while M was out ("Hold this build theres other
stuff to work on"), then said "But yes build" and "Also audit then push once
done". What he asked for, as built:

**The grab's naturals carry over.** `resolveGrappleSave`: a grab of 1 sets
the grappler's `flatDef`; a save of 20 that holds (the grab not a 20) sets
the grappler's `flatAtk` and banks the saver +2 (`bankRiposte`). Both apply
when both are rolled, as an exchange's 1 and 20 do.

**A grapple answers a strike.** `runFightGrappleDef` (players; STR 4+; vs any
ordinary strike, PvP too): 1d20+STR against the attack, ties to the attack,
a 20 holds whatever the totals and banks +2, a 1 never holds. Seized: no
damage, `gmap[attacker] = defender`, and the striker's turn ends through
`passTurn(..., { strain: false })` — the hold is new, its wounds starting
once the grappler's own turn has come round (T: "damage does not start until
the defender grapplers attack comes around"). Short of it the defence is
written to the exchange and `resolveExchange(..., { forceHit: true })` lands
the blow — 1, a defending 1 adding its point ("regular crit"), an attack of
1 still fumbling. `defGrappleRefusal` is the one list of no's: a natural 20,
a grab, a feint, a kept hold (T: "Always prioritise any of the Attack that
is a special move"), from a hold, while holding someone, on a striker already
held. Routing: `/fight act action:Grapple` (and `/roll action:Grapple`) with
a strike pending on you is this; a target picked on the attack picker is
always the grab; the defence row carries 🤼 Grapple (frp kind `grappledef`).

**Deflect.** A successful deflection sets `disarmed` on the NPC ("Lose its
next turn to retrieve"); a 20 also banks +2 with `rbFlat`, riding the
deflector's flat next attack (T: "It adds a +2 on the flat if a nat 20
deflect").

**A riposte that rides a flat roll.** `bankRiposte(gid, cid, fid, { onFlat })`
writes `rollBonus: 2` (+ `rbFlat`). `consumeAtkBonus(..., { flat })` spends a
riposte on a flat attack only when `rbFlat` is set; any other waits for an
honest swing, as before. The three attack sites (hand, auto-pilot, clock)
pass `{ flat }` and add the bonus outside the flat zero. The auto card and
the clock line show "+2 riposte"; `/fight rr` reads a flat +2 from the
numbers (`flatRip`).

**Disarm, reworked** (T: "Disarm can only be used on npcs, it is a DEX roll,
4+ Dex is required to disarm, a weapon is not needed"). `hasBladeEquipped`
is gone. Against a strike (`runFightDisarm`, once a round, never a 20):
exceed the attack and the NPC is `disarmed`; a 20 disarms whatever, wounds 1
and banks +2 with `rbFlat`; a 1 fails for 2 and disarms the DISARMER; a plain
miss lands for 1. On your own turn (`runFightDisarmAttack`, NPC targets only,
picker `fightact:disarm:*` lists the armed NPCs, frp kind `disarmatk`): your
1d20+DEX against the NPC's 1d20 + the better of STR and DEX (a tie goes to
the signature stat), rolled by the bot with its signature advantage, its
flatDef / fooled / sheet mark clamping it, no naturals on its die, ties to
the NPC; 20 → disarmed + 1 wound; 1 → you take 2 and are disarmed; a miss →
nothing; the turn passes. After ANY disarm the disarmer's very next roll is
flat: `markDisarmUsed` now marks `fooled` (was `flatDef`), and the attacking
one calls `setFooled`. `npc:` on Disarm is refused — NPCs never disarm.

**The disarmed turn.** `disarmedOf(fight, fid)`; `disarmedRefusal(npcName)`.
Refused before any flat is spent: `runFightAttack` (the old `retrievalTurn`
call there, and in `runFightGrapple`, spent the owed flat and then lost it
to the retrieval — both removed), `runFightGrapple`, `runFightFeint`,
`runFightMaintain`, `runFightEscape` (own turn; the Break free answer to a
kept hold is not a turn and stays open), `runFightDisarmAttack`, the typed
`/fight atk` (with the Retrieve button), a custom `/roll fight:true`, and the
pickers. `turnRowsFor(gid, fight, fid, { auto })` is now the one door for a
turn's buttons (announceNextTurn and the undo redraw): a disarmed player gets
🫴 Retrieve alone (`fact:retrieve` → form → `runFightRetrieve`), a GM's NPC
🎭 Retrieve (`fnretrieve`, GM-gated); the turn line's hint says so.
`retrievalTurn(..., flavour)` re-arms `deflected`/`disarmUsed`, leaves owed
flats for the next real roll, notes the quest, and the auto-pilot now
delivers through `sendLong` so the next turn's buttons ride along. A GM skip
or the clock's skip of a disarmed fighter consumes the flag ("the skipped
turn goes to retrieving their weapon"). `/fight act action:Retrieve` (and
`/roll action:Retrieve`) typed without words opens the form; `npc:` for GMs.

**One answer per strike** (audit). A second `/fight def` — or a deflect,
disarm, defensive feint or defensive grapple after one — replaced the cast
defence for nothing; the custom `/roll fight:true` already refused it.
`ALREADY_ANSWERED` now refuses all of them, and the `fdef:` buttons, before
anything is spent (the feint routing's check sits before the deception is
spent). `/fight rr` is the reroll.

**/deception** (T's version: "A nat 1 deception is a auto fail"; "Call
tricks as deception...drop it and allow for multiple rp deception").
`deceptionParties` checks everything, then a form (`decept:<token>`,
`pendingDeceptions`, 15 minutes): claim (shown), plan ("kept hidden",
printed after the outcome), speech (optional). The totals decide, ties to
the mark; only the deceiver's 1 counts (auto-fail, price flat at
disadvantage); no 20s, no insight naturals. No cooldown: `/deception` neither
reads nor spends `deception_spent` — one feint per honest roll stays the
feint's. `target_npc:` makes an NPC the mark (bot insight, mirrored);
`npc:` lets a GM lie as an NPC (card to the channel, ephemeral ack, refused
NPC-on-NPC and below WIS 4). Options `claim:`/`flavour:` removed (check.js
baseline re-saved). Quest log: a `roll` event.

**NPC flat marks.** `npcs.next_mark` (migration). `consumeFlatMark` reads it
for `npc:` ids; `setFlatMark` writes either sheet; `chargeTrick` uses it
outside a fight. Spent by the NPC's next roll anywhere: `/npc roll` (a d20
stat roll: the stat stripped, flatdis at disadvantage, the label says so), a
GM's called check, and every fight path — the auto-pilot's attack, hold
break, grab save and insight now read it too. `fighterStateLine` shows an
NPC's mark.

**Words.** RULES `grapple`, `feint` (a deception in a fight), `deflect-disarm`,
`attack-nat20` (+ "grappled"), new `deception`, `disarmed`, `defence-once`;
`/help`; both Knightfall Commands books (the rows, a defensive-grapple row,
Retrieve rows for both, a GM `/deception npc:` row, the naturals table and
its note, the buttons row); the `2026-11-10` changelog entry. "Trick" left
the bot's words (the posted changelog keeps its own). The Examples and 5e
books did not move.

**Tests.** verify: a `build N` harness (12 pins) and the reworded L pins.
probe: test 11 (deflect/disarm against a strike) and 12 (/deception) rewritten,
12b (NPCs either side, the checks before the form), 17 reworded, and 20–25:
the grab's carry-overs; the defensive grapple (no wound at the striker's turn
end, the wound when its own turn ends, the button and form, a 20, a miss, a
1, refusals); one answer per strike; Disarm on your turn (win, tie, 20, 1,
the picker, PvP refused); the disarmed turn (refusals keep the owed flat,
Retrieve by button, a GM's 🎭 Retrieve, a skip, the auto-pilot); a riposte on
a flat attack.

**Not built (said, not asked):** the 5e grapple/deception raw-score fix; the
auto-pilot swinging at its own captive.

## 10w · An attacking 20 always lands (2026-11-09, build M)

L2 was pushed (and the `2026-11-09` entry posted) when T sent a screenshot
of a natural 20 for 23 blocked by a 19 for 24: "An Attackers nat 20 will
always auto succeed regardless of stat bonus and follow through the the
crit damage". The bot had never ruled so — his August doc made a 1 fail and
a defending 20 parry; 12 Oct made twenty-meets-twenty land; an attacking 20
otherwise only paid its +1 when the totals let it through, and the books
said as much. The plan he said Build to:

**The rule.** The Knightfall `damage`: `const hit = atkNat === atkSides ||
atkRoll >= defRoll;` (the clash is a case of it). Every hit decision runs
through `resolveDamage` — the exchange, the auto rounds, the NPC reroll
check — so all of them follow. The ladder is unchanged: 2, or 4 against a
defending 1; a defending 20 still banks its +2. 5e already hit on a 20.

**Nothing turns it.** Deflect already refused a 20; `runFightDisarm`
refuses it the same way (before the bar, the blade and `disarmUsed`), and
the feint routing refuses a defensive feint against a pending plain attack
of 20 before the trick is spent. The NPC reroll windows (the manual
auto-pilot's `tryReroll` check and the full-auto round's) skip a defence
against a 20 unless it is a 1, which adds a point.

**The card.** The exchange says "A natural 20 — the blow lands whatever the
totals" when the 20 carried a blow the totals would have stopped (not on a
clash, a forced feint or a 5e AC); the full-auto round prefixes its hit line
the same way.

**Words.** RULES `attack-nat20`; `/help`'s Disarm and defensive feint
lines; the books' damage table (the 20's row, "blocked — unless the attack
is a natural 20"), a critical-effects row, the Disarm rows and the feint
row; the Examples books' fighting paragraph. The `2026-11-09` entry gained
a GM line and a player line at its head: `growChangelog` adds them beneath
the posted thread ("Added since this was posted") or re-posts it.

**The book builder.** An `h2` whose next two items are a `p` and a
`table` asks `CondPageBreak(150)` instead of 92: the new crit row pushed
"Naturals on the Special Moves" and its "read before the totals:" to the
foot of a Player-book page with the table overleaf. Only the Knightfall
Commands books moved.

**Tests.** verify: three model cases (a 20 under the totals lands for 2,
against a defending 1 for 4, a 19 under them misses), a pin for the rule,
the refusals, both reroll windows and both card lines, the rules text; the
hit pin reread. probe: a crow's 20 for 21 against a 19 for 24 lands for 2
with the card's line; Disarm and a defensive feint against a 20 refused,
nothing spent.

## 10v · L2: a hold of 1 slips; a defensive feint of 1; /deception away from a fight; the price re-arms (2026-11-09, build L2)

T answered the four calls L left open (keep the captive's flat after a hold
of 20 and Stay — "they're still able to attack whilst grappled"; a hold of 1
"instantly releases and their next roll is flat with disadvantage"; "a nat 1
feint is a auto fail with the flat disadvantage"; a feint of 20 against an
insight of 1 deals 4), asked for an audit and a wording pass ("for feints its
clear that there are combat feints and outside of combat they're deception
rolls"), then said yes to refusing `/deception` mid-fight and to the price's
flat roll re-arming the trick. The plan he said Build to:

**A hold of 1 slips.** `slipHold(gid, cid, holderId, captiveId, holderName,
capName)` deletes the grapple and sets the holder's `fooled` + `fooledDis`
(their very next roll, flat at disadvantage), returning the line. Three
callers: `runFightMaintain` (a kept hold of 1 never reaches `phase:
'defend'` — the turn passes from the holder at once, nothing to answer, no
wound); `runFightEscape` (the hold's 1 frees the captive before their break
is rolled, so no flat they owe is spent); `resolveBreakFree` (`slipped =
fight.atk_nat === 1` — a hold rerolled into a 1 slips at once; the `/fight
rr` path calls it straight away). `settleBreak` lost `holdNat`.

**A defensive feint of 1.** `resolveExchange` peeks the defender's
`feintDef` before the damage: `forced = forceHit || (feintDefPending &&
fight.def_nat === 1)` — the ladder reads `max(atk, def)`, so the blow lands
whatever the totals, the defending 1 adding its own; an attack of 1 still
fumbles. The card: "the read fails outright and the blow lands, whatever the
totals".

**`/deception` away from a fight.** Refused (before any roll or spend) when
the user or their target is in this channel's active fight, pointing to
Feint; the fooled branch writes only the sheet's `'flat'` now. Description:
"Try to deceive someone, away from a fight (in one, feint)". A feint
pressed against a kept hold was spending the trick (`feintDef`,
`feintUsed`, `deception_spent`) and then being refused by `/fight def`; it
is refused first now.

**The price re-arms.** `noteHonestRoll` runs on the flat roll too: the
typed roll, `/roll stat:`, a scene's roll, `/rp`'s stat roll, and now a
called stat check (it re-armed nothing before). In a fight, the fighter's
own turn's action re-arms as before (`clearRoundFlag`); a defence roll does
not.

**The audit.** `/fight rr` names its roll (`the grapple` / `the feint` /
`the hold` / `attack` / `the defensive feint` / `defence`) and points at
the answer owed (the save, the insight, Break free or Stay) — `/fight
resolve` only when both rolls are in, else "Waiting on X's defence"; a hold
rerolled into a 20 says the break will be flat. A pending kind and the
reroll flags were left on the row by `standDownFight`, a kick, a forfeit and
three fight starts (manual, initiative, npconly), and the auto-pilot's swing
and a custom `/roll` attack never cleared them: a grapple left pending when a
fight ended met the next fight's first auto swing, and the player's defence
was refused as a grapple. All of them spread `FRESH_EXCHANGE` now (the swing
and the custom roll set `atk_kind: null` and both reroll flags).

**Words.** RULES: `damage` says a wound is 1 damage, 1 HP; `grapple` says a
captive can still attack anyone, the grappler included (it said "anyone but
your grappler" — the code never barred it; only the grappler cannot strike
their captive); `grapple-hold` the slip; `feint` opens "A feint is the trick
in a fight; away from one, the same trick is `/deception`", with the
defensive feint of 1 and the re-arm. `/help`, both Knightfall Commands books
(the rows, the damage table's wound row, the naturals table and its note)
and the `2026-11-09` changelog entry (not yet posted anywhere) say the same.
The book builder's `code_block` adds `('NOSPLIT', (0,r), (1,r+1))` to every
command whose description runs beneath it: a page break between the two left
twelve commands alone at a page's foot (GM book 8, Player book 1, 5e GM
book 3); the Examples books and the 5e Player book had none. The house
placeholders now hold in `/help`'s and the GM books' `audience:` examples
(`@Artorius @Meliora @GMs`, was `@Ari @Bo @Guards`) and in two form hints (the
called check's targets box, the GM bar's fight form: `@Artorius @Meliora`,
`Hollow, Hollow tank`). The `2026-10-15` changelog entry keeps its quote;
error messages and the `teams:` option still say Goblin, Orc and `@a @b`.

**Tests.** verify: pins for the re-arm, the slip, the forced blow, the
refusal, the reroll's words, the cleared exchange, the feint against a
hold; the stand-down and feint pins reread; the build L harness checks the
new rules text. probe: the escape's hold of 1 slips (a tie keeps the hold,
tested apart); a defensive feint of 1 against a weak swing lands for 2, an
attack of 1 still fumbles; the flat roll re-arms `/deception` and a second
lie with no roll between is refused; a kept hold of 1; a hold rerolled into
a 1, a grab's and an attack's reroll words; `/deception` refused to both
sides of a fight and the feint against a hold; a kick and a fight's end
clearing the exchange.

## 10u · The naturals on every special; a kept hold is answered; the price of a trick (2026-11-09, build L)

A new changelog entry (`2026-11-09`): build K went to GitHub main with the
`2026-10-15` entry (Railway's build failed on their outage, so the server
was still on 6 Nov when L was written). T asked that grapple, feint,
deflect and disarm "can still nat 20 and nat 1", then settled the rules over
four messages; the plan he said Build to:

**Grapple.** STR 4+ (`RULES_KNIGHTFALL.gates.grapple`; 5e has none), asked
in `runFightGrapple` before any penalty is spent. `resolveGrappleSave`:
`grappled = aNat === 1 ? false : aNat === 20 ? true : nat === 20 ? false :
atk_roll >= total`. A grab of 20 deals 2 wounds on landing; a knockout from
them ends the fight (`knockoutFromSpecial`, no hold set). A new hold clears
the captive's `holdPaid`.

**Held: one wound a round.** `applyTurnEndStrain` consumes `holdPaid` first:
paid, the turn's end says so and costs nothing; else 1 wound ("strain" is
"wound" in every string now). `failBreakout` takes the round's wound at once
(sets `holdPaid`), a further failure that round 1 more, a natural 1 two.
`settleBreak` is the one break: `free = nat === 20 || (nat !== 1 && total >
holdTotal)`; a break of 20 sets the holder's `flatAtk` (a hold of 1 slips
before it is reached: §10v).
`passTurn(guild, gid, cid, hpState, order, roster, floor, lines, actorId)`
ends a turn properly (the wound, then the next standing fighter after the
actor in the roster as it began) and is now used by the save, the insight's
miss, escape, disarm, a kept hold's answer, `gmSkipTurn` (which returns
`{ name, lines, nextF, ended, announce }` — its lines used to be dropped,
the next turn's ping with them; both callers post them), `retrievalTurn` and
`/fight skip` (which also left a stale `atk_kind`). `clockSkipFight` runs
`applyTurnEndStrain` for the skipped fighter itself.

**A kept hold is answered.** `runFightMaintain` (still a player holder's,
by the 🤜 button and form) rolls the holder's STR — their own flat, rider
and marks spent, `clearRoundFlag` as any turn's action — and leaves the
fight in `phase: 'defend'`, `atk_kind: 'hold'`, `current_target` the captive,
`atk_roll` the hold. The captive answers with `fbreak` / `fstay` (router:
the captive, or a GM for an NPC; forms `breakfree` / `stay`), or `/fight
act action:Escape` / `action:Stay` (new choice on `/fight act` and `/roll
action:`). `runFightEscape` hands a pending hold to `runFightBreakFree`
(flat when `fight.atk_nat === 20`); `runFightStay`; both through
`resolveBreakFree(guild, gid, cid, fight, { roll, flavour })`, which ends the
holder's turn. A stay after a hold of 20 sets the captive's `fooled`; a
hold of 1 slips (§10v). The turn clock: a quiet captive stays (`clockDefend`'s
hold branch; the reminder says so); an NPC on auto always struggles
(`autoNpcDefend`'s hold branch). Escape on the captive's own turn rolls the
hold first, so a hold of 20 makes that break flat. The status board, the
rewind's turn prompt, `/fight def`, deflect, disarm, `/roll fight:true` and
the attack refusals all know `'hold'`.

**Feint and /deception.** `resolveFeintInsight`: `fooled = fNat === 1 ?
false : fNat === 20 ? true : nat === 20 ? false : nat === 1 ? true : atk_roll
> total`; fooled → the target's `fooled`, and `resolveExchange(...,
{ forceHit: true })` (the damage ladder reads `max(atk_roll, def_roll)` so a
feint of 20 or an insight of 1 lands whatever the totals, crits as ever).
`handleDeception`: the same naturals; both rolls now spend a flat mark
(`flatMe`, `flatThem`); its roll line is no longer `lines[3]`. The price:
`chargeTrick(gid, cid, fid, botched)` — in a live fight here the fighter's
`fooled` (+ `fooledDis` after a 1), NPCs included; else the sheet's
`next_mark` `'flat'` / `'flatdis'` — on every feint, defensive feint and
deception, landed or not. It replaced the feinter's `flatDef`; a defensive
feint that makes the blow miss sets the attacker's `fooled` (was
`flatAtk`), unless its own die was a 1 (which forces the blow: §10v).
Inspiration refuses over `'flatdis'` as over `'flat'`.

**The rider.** `consumeFooled` returns `'dis'` when `fooledDis` rode with
`fooled` (cleared together); `consumeFlatMark` returns `'dis'` for
`'flatdis'`; `flatMode(flat, mode)` gives `'dis'` / `'normal'` / the mode, and
every fight path applies it before `applyNextMark` (a GM's mark outranks,
as before). `autoRoll(mod, 'dis')`, `autoEdge`, `autoTag`, `autoDice` carry
it through the auto-pilot, the clock and the cards. Fixed on the way: the
defence path spent a GM's mark and then ignored it on a flat defence; the
auto-pilot's NPC swing ignored a hold and `flatAtk` (a disarm of 20 now sets
one on an NPC); its card printed the stat on a flat roll; `/roll stat:`, an
activity scene's roll and a called check let a sheet's flat mark pass.

**Deflect and disarm.** Deflect: `deflected = nat === 20 || (nat !== 1 &&
total > atk_roll)`; 2 into the named enemy on a 20; 2 to the deflector and
their `flatDef` on a 1 (the usual `flatAtk` stands). Disarm: a 20 sets the
attacker's `flatAtk` and deals 1 (knockout handled), no `disarmed`; a 1 deals
the usual 1 and sets the disarmer's `flatAtk` (the usual `flatDef` stands).

**Stray sheets.** `applyNextMark`, `deceptionSpent`, `spendDeception`,
`noteHonestRoll`, `consumeFlatMark` tested `'npc_'`; fighters are `'npc:'`,
so `spendDeception` wrote a `characters` row for every NPC that feinted and
the mend gave it a page named "Unknown". They use `isNpcFighter` now;
`purgeStrayNpcSheets` (in `mendEverything`, before the pages) deletes such
rows and their page threads; the pages loop skips NPC ids. The dice-health
report reads `npc:` tallies again.

**Also.** `runAutoNpcChain` continues after a defence that settles itself
(a save, an insight, a break) instead of stopping until the clock's pickup.
A save, insight or break that ends a fight announces it (the old LIMITS
line about a feint's end is gone).

**Tests.** verify: the `build L` harness (`flatMode`, `autoRoll` at
disadvantage, `autoTag`/`autoDice`, the bar, the rules text); pins for the
bar, the grab, the wound, every turn's end, the kept hold, the feint, the
price, deception, deflect, disarm, the rider, the ends announced, the stray
sheets and the flat mark on `/roll`, scenes and called checks; eight older
pins reread (the hold rules, the state line, the wound line, Maintain, `/rp`,
the hold order, the auto count, the GM skip, the called check). probe: the
grapple form walk gives its grappler STR 5; the L walk — the bar; the
grab's naturals; Maintain, Break free and a second failure; a GM's skip and
breaking out first; a hold of 20 and Stay; the escape's naturals; the clock's
reminder and stay; an NPC captive on auto and the chain going on; the
feint's naturals and the price biting; a defensive feint; deflect and disarm
naturals and an NPC's flat swing; `/deception` and `/roll`; an NPC feint and
the mend's purge; a clock-skipped held turn.

## 10t · A player's own advantage waits on a GM; auto Heroes (2026-11-08, build K)

Same unpushed update again (H, I and K all ride the `2026-10-15` entry).
T: "Players are abusing the ability to use advantage during fights … hold
the command for approval from GMs and ping the GMs to confirm or deny … if
there is no reply within 5 minutes then a message is sent to the players
that they can not roll with either advantage or disadvantage without GM
approval." Asked, T chose: **every player roll**; on allow **the player
presses Roll**; on deny **it rolls plain at once**. Then a screenshot of an
auto fight between two Heroes: the STR Hero's card read `⭐ (signature
advantage) → [15]` (two dice thrown, one shown) and the WIS Hero never got
advantage at all (the auto-pilot only picks STR or DEX).

**The hold.** Table `mode_holds` (id, guild, channel, user, `who`, `via`
slash|typed, `mode`, `payload` JSON, `src_msg_id`, `card_msg_id`,
`go_msg_id`, `state` pending → allowed → rolling → used | denied | lapsed |
expired | moot, `decided_by`, times); `guild_config.adv_approval` (NULL/1
on, 0 off; `/config mechanics advapproval`). `holdWanted(guild, gid, uid,
mode)`: adv/dis, switched on, not a GM. Gates, each after its own checks
and before anything is spent: `handleRoll` (typed — `holdWanted` awaited
first so validation → spending stays await-free; `allowed` param for the
replay; the invalid-notation refusal moved above the signature block),
`handleRollSlash` (not into a fight that is not waiting on them),
`handle5eCheck`, and `handleFight` before the feint's switch (which spends
the trick) via `gateFightRoll`: an `npc:` or a fight not waiting on them →
`withPlainMode` (the branch refuses as it stands; the mode reads normal so
a race can never roll it unasked); atk/def without `stat:` refused (the
stat buttons drop the mode). Only a typed command is gated: a button, the
`fighttarget` picker and the `frp:` form carry what was already allowed.

`snapHeldSlash` keeps the command by name (`HELD_OPTS`: /fight's and
/roll's options share names and types); `heldOptions` reads it back. The
card (`postHeldCard`, channel.send, GM roles pinged, under the message for
a typed roll): `advok:<id>` / `advno:<id>`, GMs only; `moveHeld(id, from,
to)` is the only writer, so two GMs or a GM and the tick settle it once.
Allow → `go_msg_id` message pinging the player with `advgo:<id>` (theirs;
ten minutes) → `goHeldRoll` runs the command on that press through
`heldInteraction` (a Proxy: the snapshot's options, `heldMode`, chat-input
shape, everything else the real press — so forms and pickers open for the
player). A form keeps the press alive (state back to allowed) and carries
`heldId` in its stash; its submit `settleHeldRoll`s. Deny →
`runHeldPlain`: typed through `heldMessage` (an adapter replying under the
original message), slash through `plainInteraction` (channel adapter:
ephemeral answers said aloud to the player, `heldMode.noForm`, so
`typedForm` skips the forms; a picker for several foes is posted for them
— the select checks the presser). Lapse at 5 minutes (`lapseHeld`), expiry
of an unpressed Roll at 10 (`expireHeld`): an unref'd timer each, and
`heldRollTick` on the turn clock's tick for after a restart; rolling left
by a crash is spent after ten, settled rows pruned after 30 days.
`heldStillStands`: a fight move only while the fight still waits on them
(else `moot`). The fight clock and the order clock stamp and skip while the
one they wait on has a pending hold. 5e `/dnd inspiration use:true` sets
`next_mark: 'adv'` (cancels a 'dis', refused over 'adv' or 'flat') instead
of telling the player to pick advantage, which would now wait.

**Auto Heroes.** `autoFightStat(stats, allowed, prefer, signature)`: a
stated preference first, then a live signature (`hasSignatureAdvantage`)
where the weapon allows it and it is within `SIGNATURE_EDGE` (3 — two d20s
average 13.8 against 10.5) of the best; `chooseAutoStat` passes it, so the
full auto fight, the NPC auto-pilot and the turn clock all reach for it.
`autoFightCard`'s last parameter is the roll itself (`{ adv, dropped }`):
`[15, ~~8~~]`; `mirrorAutoRoll` takes a whole roll in the `nat` slot and
keeps both dice (thirteen callers). Seven fight ability lines printed
`[15~~8~~]` (a struck 158): the comma is in.

**Tests.** verify: `Proxy`/`Reflect` join the structure scanner's globals;
the form pins read `typedForm`; four pins (the gates and their order, the
hold's plumbing, inspiration, auto dice and signature); the `build K`
harness (the signature edge, weapons, preference; the snapshot read back
whole and plain; the card's words; the plain wrapper). probe: the K walk —
/roll held, one at a time, GM-only answers, the player's Roll; a fight
(stat named, clock waiting, denied plain with no form); allowed with the
defence form, dismissed and reopened, submit; typed `stra` denied under
its message; lapse; expiry; GM and switch; 5e inspiration and a held
skill; an auto fight of two Heroes.

## 10s · as:, several dice, 5e everywhere, the talk twice, answering as an NPC, the run archive; initiative and the turn clock (2026-11-07, build I)

Same unpushed update as 10q and 10r: T had not pushed build H, so the
changelog bullets went into the same `2026-10-15` entry (What's new posts
an entry again whole once it gains lines). T asked whether an instance can
be tied into a campaign and why `/instance start` said `kind:` — renamed
**`as:`** (no "renamed" note: H was never live). Then six: advantage on
several dice; "make sure that for that system dnd 5e stats are used for
that framework as a whole"; "a corrected version and a raw version" of
the recorded talk; "reply as an npc"; `/campaign add part:`; and "can GM
ran quests be logged in a thread along with their summary pdfs" — every
kind of run, with its runtime ("including the time total for instances
currently being ran"). Before the push T added the turn order: "named as
initiative … buttons to apply for players … a GM presses the close
button then the bot rolls initiative and shows the turn order"; under
`/session`; server defaults "a 5 minute reminder and a 15 minute turn
skip"; "both button and typing" stop the skip; a Done button; in fights
"auto roll to the last enemy or to the lowest hp enemy", a toggle against
skipping; picked from the extras offered: **Round counter**; and "every
fight" runs on the clock. Commands stay 26; /session has 12 leaves.

**played:** (`parsePlayedMs`: `6h`, `2h30m`, `90m`, `1.5h`, `2:30`, a
thousand hours at most, else null and refused) on `as:legacy` banks into
`elapsed_ms` and is kept apart in `quests.played_ms` for the record's
"(+N before the bot)". `/instance list` shows `questElapsed` beside each.

**/campaign add part:** an instance only (a board quest is refused);
sets `instance_kind='chapter'`, `part`; a part already given is allowed
and said. `remove` on a chapter makes it an encounter again.

**Several dice.** `rollSetTwice` — `rollAdvantage`/`rollDisadvantage`
call it when `dice > 1`: the whole set twice, the better (worse) sum kept,
`{ multi, keptSet, droppedSet }`; `detectCrit` reads no critical off a
multi roll; `buildRollLine` writes `[kept] ~~[dropped]~~`. `rollForRp`
spends a mark on dice as on a stat.

**5e everywhere.** On a 5e server every shared system reads the six
abilities and adds modifiers, never scores: typed rolls (`int`, `r cha`,
`?wis 12`), `/roll`, `/gm reroll`, targets, planted and group checks,
activities (`[CHECK]` words), initiative, the auto-pilot
(`autoAtkBonus5e`: statblock attack, else modifier + proficiency, against
AC). `/gm dc` takes the six and the eighteen skills in one list
(`SKILL_KEYS_5E` rides button ids without spaces), `save:true`,
proficiency where the sheet has it; `parseDcLine` reads `stealth 14`,
`dex save 13`; sanctions `cha+1`. The pickers: `commandJsonFor(gid,
json)` rewrites each command's stat choices as `registerSlashCommands`
sends them per guild (Knightfall's five become the six; never Luck).
Character pages, the sheet-summary paste, `/char set`, export/import
(`SYSTEM:dnd5e`, INT, CHA, LEVEL, AC, SAVES, SKILLS, weapon dice;
`validateImportedSheet`/`validateImportedNpc` per system). Two real bugs
the 5e probe walk found: `upsertChar`'s INSERT kept only the five
Knightfall columns, so `/dnd create` lost INT, CHA, class, level and
proficiencies — it inserts the base row then UPDATEs the rest, filtered
by `charColumns()` (PRAGMA); the import approval deferred twice. And
`createTarget` lacked `guild_id`, so a 5e target card showed Knightfall
stats. Still Knightfall-shaped on 5e: grapple, feint, deflect, disarm
(LIMITS).

**The talk, twice.** `quest_events` gains `msg_id`, `first_text`,
`gone`; `recordRoomTalk` writes `msg_id` and the line through
`cleanTalk` (mentions named, never carried). A `raw` listener (before
`messageCreate`) follows MESSAGE_UPDATE → `noteTalkEdited` (first wording
kept once) and MESSAGE_DELETE/_BULK → `noteTalkGone` — raw, so a message
from before a restart is followed. `runTranscripts`: corrected (as the
thread reads now) and raw (as first typed, `↳ edited to:` and
`↳ deleted` under the line). At completion the corrected one rides with
the story for everyone; the raw one goes to the run archive, or the GM
quest log when there is none. Talk left the story scroll (it spent the
150 beats) and is counted there instead.

**Answering as an NPC.** `rpLineRow` is Reply + `rpnpc` 🎭 GM. A GM's
press → `npcAnswerModal` (`npcans:<cid>:<mid>`): who answers
(`npcAnswerOptions`: NPCs whose webhook lines are in the channel's cached
messages first, then the rest, living, 25), action, speech, To, Groups —
seven `addLabelComponents` with the speak-as box. `/npc say reply:` takes
a link (`parseMessageLink`; a bare id means this channel) →
`npcSayModal(npc, gid, { reply })` (`npcsayr:`). `replyHeaderAt` checks
the message is this server's; the answer carries the ↪ header.

**The GM run archive.** `guild_config.gm_run_archive` (a GM forum,
`SETUP_PLAN` key, `/config channels gmarchive`), `run_archive_threads`
(JSON gm → thread), `run_archive_backfilled`; quests `archive_gm`,
`archive_thread_id`, `archive_msg_id`. A thread per GM (`archiveGmOf`:
the run's GM, else the listing's); its starter is the header
(`runArchiveHeader`: runs and hours by kind, ▶️ what is running now with
its time, `-# Updated`), refreshed when a run starts, pauses, resumes or
finishes and hourly from `questTick`. `archiveFinishedRun` posts the run:
kind, campaign, part, ⏱️ runtime (+ before the bot), party, payout,
titles, the record text, the story and record PDFs and both transcripts;
`archiveReview` answers its post. `backfillRunArchive` files every run
already finished, oldest first, paced (`ARCHIVE_PACE_MS`, the probe sets
0), resumable, once (`startRunArchiveBackfill` on setup, mend, build and
boot). Restart's wipe nulls the maps.

**Initiative** (`/session initiative|turn|clock` route before
`handleSession` resolves a run: they belong to the channel). Table
`turn_orders` (one per channel: `state` signup|running|paused|ended,
`entrants` JSON {id, name, kind player|npc|name}, `order_json` with roll,
dex, total, `ties`, `turn_index`, `round`, `turn_started_at`,
`last_sign_at`, `reminded_at`, card/turn/remind message ids). The card
(`initSignupView`): `init:join|leave|npcs|close|cancel`; a run's party in
the room is pinged under it. NPCs: `initnpc` modal (the
`npcAnswerOptions` picker + a words field) and `npcs:` both go through
`resolveInitNpcs` — `X xN` via `summonSpec` (temp copies; existing
copies of the same names count), `category:`, an NPC by name, a library
monster stepped out once, else a `name:` entrant on d20 + 0. Close →
`closeInitiative`: re-reads the state before any await (two GMs roll it
once), d20 + `statBonusOf(dex)`, `settleInitiativeTies`, the card becomes
`initOrderView`, `postTurnCard`. Turn buttons carry `initTurnKey`
(`round.index`): `init:done|skip:<key>`, `init:pause`, `init:end`,
`init:resume` — every one carries the order's stamp (`orderStamp`:
`created_at`), the turn's add `-turn_seq` (`initTurnKey`), so add/remove
never stale the card in hand and another order's buttons do nothing;
`advanceTurnOrder` bumps `turn_seq`, reads, checks the key and writes before
awaiting, strips the old card and reminder (`stripButtons`), refreshes the
order card, posts the next with the lead line. Logged on the room's run
(`noteQuestActivity`, kind `turn`, icon 🔄): the order rolled, `Round N`,
GM skips, time-outs, joins, leaves, the end — not Dones. `/session turn`:
show (anyone), next (the turn's own or a GM), skip, back, pause, resume,
close, add (rolls, inserted by total, the current turn kept), remove,
end; `who:` autocompletes the order then living NPCs; GM actions are refused
before the answer where they can be, then deferred (public for pause, end
and a running order's add/remove) and the row read afresh. Only `<@id>`
mentions seat players (`mentionIds`): a role or a channel is nobody. An
order ends on its own only when its room is gone (10003/50001). The temp sweep
spares order NPCs (`orderNpcNames`) — and is case-blind now: it compared
stored names with lower-cased ones, so every capitalised temp fighting
elsewhere was swept when any fight ended (and `/npc temp list` never
showed _in a fight_).

**The turn clock** replaced `fightIdleTick` and `fightnudge`. Server:
`guild_config.turn_remind_min|turn_skip_min|turn_timeout` (NULL = 5, 15,
skip; `/config mechanics turnclock`, `reset:` nulls them and
`fight_nudge_min`); a server that had set fightnudge is read into it once
at load (remind = it, skip = max(15, it + 10); 0 = no clock). Channel:
`turn_clocks` (`/session clock`, or the options on `/session
initiative`), field by field over the server's (`turnClockFor`); skip
must exceed remind (`clockProblem`). `turnClockTick` (on the quest
interval, never overlapping): fights — `last_at` (every real
`upsertFight` stamps it, as before) against the clock; at remind,
`nudged=1` and one ping with `fclock:hold` (Resolve when both rolls are
in); at skip, `fightClockTimeout`: a defence is always rolled
(`clockDefend`: grapple save, feint insight, or best permitted defence,
flats honoured) and resolved; a resolve-wait resolves as it stands; an
attack is `clockStrike` (timeout auto: `clockTargetFor` — the fighter's
`fights.last_targets` entry, recorded by `upsertFight` whenever an attack
is declared, if standing and not their captive, else the lowest-HP foe of
the other side, else anyone; their `chooseAutoStat`, restrained /
off-balance / fooled flat, riposte, signature, 5e bonus vs AC) or
`clockSkipFight` (like /fight skip, `FRESH_EXCHANGE`, `announceNextTurn`);
the auto-pilot is kicked after. From the cold audit: `clockTargetFor`
reads the sides from `hp_state`'s keys too (downed fighters stay there),
so a fight that had both sides never sets a quiet fighter on a friend —
no foe standing, the turn is skipped; a duel falls back to anyone. Each
tick re-reads the fight, and every clock action carries `at` (the
`last_at` it read) and does nothing once it differs (`moved()` /
`unmoved()`), so a move made meanwhile stands and no mark is spent.
`fights.clock_idle` / `turn_orders.clock_idle` count the clock's own
moves in a row (`upsertFight` zeroes it on every real write and the
clock sets it after; a sign of life zeroes it); at `fightClockHands`
(standing fighters, players only under the auto-pilot) or the order's
length it stops and says so. Anything quiet `CLOCK_DORMANT_MS` (6 h) past
its mark is left alone, so fights abandoned before the clock don't wake
on deploy. An auto-pilot NPC quiet two minutes means a lost chain:
`runAutoNpcChain` takes it up. A fallen defender's exchange is called off
(`clockSkipFight` with a `lead`). Retrieval posts through `sendLong` so the
next turn keeps its ping and buttons. Orders — quiet since `max(turn_started_at,
last_sign_at)`; a fight in the room or a paused run there holds it
(last_sign_at bumped). Signs of life: `noteTurnLife(gid, cid, uid,
gmCheck)` from `messageCreate`, `raw` TYPING_START (intent
`GuildMessageTyping` added) and the top of `handleInteraction` (any press
or command, so opening a fight form holds the turn); an NPC's or a name's
turn takes a GM's sign (`memberLooksGm`, no fetch). Nothing acts sooner
than the minute tick.

**Cold audit** (two agents, one on the turn clock, one on the rest).
Besides the clock's fixes above: "Chad is here" no longer rolls CHA at
disadvantage on 5e (`/^chad(\s|$)/`); the archive remembers its forum
(`run_archive_forum`) so switching it off and on files nothing twice, the
quick-setup picker offers forums for it and passes `forced.channel`, a
GM's thread opens once at a time (`archiveThreadOpening`) and is made
again only when Discord says it is gone (10003) or sits in another
forum, the header is stamped as tried so a dead forum is retried hourly,
a run finished again after a reopen replaces its post, and the backfill
counts as done only when nothing failed; an NPC's answer is logged as its
words, not its jump header; `/quest run recap` and `/quest run timeline`
leave deleted talk out; a 5e auto-fight's initiative prints the modifier
it added; `npcCardFooter` on 5e shows HP, AC and the six; `/char set` on
5e refuses a player with no sheet (a bare row locked `/dnd create`);
`/feedback send quest:` reviews reach the archive; `played:` without
`as:legacy` is refused; the speak-as box defers before its fetches.

**Tests.** verify: pins for the clock, the targets, the signs of life,
the settings, initiative, the sweep; the label-modal count is nine; the
`build I` harness (played:, several dice, 5e parsers, export/import, the
picker) and the `build I · turns` harness (clock words and limits, turn
keys, the entrant merge, whom a fight waits on). probe: the I walk (as:,
played:, part:, several dice, talk edits and deletions, transcripts, the
archive and its backfill, reviews, answering as an NPC, a 5e guild end to
end) and the J walk (the call, the card, Close & roll, Done, keys, Skip,
the reminder, ✍️, typing, a message, a fight in the room, time-outs and
rounds, pause, /session turn, autocomplete, a fight on auto and on skip,
the last foe first, the order's temps surviving a fight's end, back, end,
the timeline); `/session turn` is open on purpose in the gate walk.

## 10r · /instance and /session; /rp rolls; Reply under every line (2026-11-06, build H)

Same unpushed update as 10q (T pushed through build G; the 15/10 What's
new thread exists, so the boot appends). T, planning: "Would it be
logical to change the /encounter function to /instance? So then quest
instances, adhoc encounters, preexisting quests that aren't in the bot
pipeline can be ran?" — legacy runs pay "if the gm designates it";
"Replace /encounter with instance"; the old by-name leaves were going to
fold under /instance until T asked "wouldn't having so many things be
umbrella under /instance be confusing?" and chose **/session** for them.
Then the table's asks: GMs pinging several players and whole groups from
the RP form; "can a gm start a thread for recording?"; "/rp roll"; "a
reply/interact/respond button … for anyone to reply to"; "can't all
responses contain the buttons in case multiple people respond"; a reply
that jumps to the original. Commands stay 26.

**/instance** (was /encounter; `handleEncounter`, dispatched on
`instance`). `start` takes `kind:` encounter|chapter|legacy, `part:`,
`started:`, `quest:`, `record:`; `list`; the `preset` group unchanged.
All three kinds are `kind='encounter'` rows — every query that knew an
encounter knows them — told apart by new columns `instance_kind`,
`part`, `legacy_since`, `record_all`. `INSTANCE_KINDS` (icon, noun,
"begins" words), `instanceKindOf`, `instanceIcon`, `instanceAside`
("Part 3 of **X**", "picked up from before the bot · begun 12/09") feed
the room name, its greeting, the card, the start log line, the campaign
card (`📖 Part N`), the roster pickers and `/gm roster`. A chapter needs a
campaign (`nextChapterPart` when `part:` is blank); a legacy run's merits
are `merits:` or 0, never a preset's. `quest:N` → `adoptRunningQuest`: an
active quest gets `openRunThread` if it has no room, and `record:` sets
`record_all` and tells the room. `record_all` → `recordRoomTalk`, first
thing in `messageCreate` for any guild message: rows whose
`run_channel_id` is this channel, active, recording, unpaused get an `rp`
event `Name: text`; `looksLikeTypedRoll` mirrors the typed parser's
words (and `[STORY]`/`[ACTIVITY]`), so rolls stay in the roll log.

**/session** (the old /instance, `handleSession`). Same leaves, plus
`complete summary: title:`. The pre-build audit found the by-name leaves
mostly broken, fixed here: 17 `requireQuest(interaction, gid)` calls in
`handleQuest` ignored the forced number (`forcedNum` now) — rally, note,
pause, resume and show answered "No quest #null"; `thread` fell through
to `/quest run thread`, which demands `number:` — `sessionThread` opens
the room itself; `resolveRun` said "no runs yet" for an encounter or an
active pre-pipeline listing — either is now its own run; inside a run's
thread with no `run:` the listing's newest active run was taken — now
the thread's own row (`hereRun` prefers active); approve on an *active*
listing under spin-off staged instead of seating (`quest.status !==
'active'` added to the staging test); add on an instance goes to
`seatOnInstance` (the old /encounter add body: sheet, pulse, the GM's
word) rather than approve; kick is `/quest` kick for every kind, so a
player taken out during the winding-down is `departed` and still paid
(the old /encounter remove deleted them). Everything but `show` is
GM-gated at the top. `complete` with no summary → `offerDraftedEnding`:
`draftEndingFromLog` (the recap's beats, seating notes filtered) with
`sessend:use|edit|none:<key>` (30 min, `pendingEndings`, the starting
GM only) and `sessendform:<key>` (prefilled); nothing logged → it just
completes. `encounterHere`/`encounterNoneHere` are gone (unused). The
`/session name:` autocomplete puts running ones first with their marks.

**to:** (`resolveAddressees`): mentions, `@Name`, a knight order
("White Knights", "White") or an association (`subject_assocs` name),
commas between; a bare word tries group/order first, `@word` a person
first; role mentions dropped. `orderMembers`/`groupMembers` give living
players only; `ADDRESS_CAP` 50 (postAsNpc's users cap rose from 20).
`addressNote` tells the GM which groups, the overflow and the misses.
The NPC box: To picker 3 → 25, and a `groups` StringSelect
(`addressableGroups`: orders then associations with someone living,
values `o:`/`g:`) when there are any — five labels at most with `offer`.
`/npc say to:` and `/rp to:` are string options now (no autocomplete, so
the client's mention popup still works in them).

**/rp** (`rpModal({ gid, gm, title, replyTo })`, label style now):
action, speech, `roll` (the ruleset's stats), `dice`, and for a GM `to`.
`postRpLine` validates first (`rpStatOf`, dice `^\d{1,2}d\d{1,3}([+-]\d{1,3})?$`),
gates rolls on `sheetGate`, then: a stat roll looks for an open card
(`findOpenDcCard`: last 50 messages, newest first, an enabled
`dcroll:<uid>:<stat>:` button). `runDcRollPress` was split into
`dcPressParams` / `rollCalledCheck` (roll + quest beat) /
`settleCalledCheck` (flavour, sanction, mark, damage, bind, book) /
`darkenButton`, used by the button and by /rp alike; /rp edits the card
message to darken. Otherwise `rollForRp` (consumeFlatMark,
applySignatureMode, noteHonestRoll, applyNextMark — what `handleRoll`
does; the bonus is `rulesFor(gid).statBonus`). Footer lines start 🎲/🎯;
the first ordinary roll is `saveRoll`ed so `rr` works (there is no
reroll button for typed rolls — T's "reroll button" became `rr`); each
roll is `recordRoll`ed after posting (audit link to the line) and a
`roll` beat; the words an `rp` beat.

**Reply everywhere.** `npc_lines` and the newest-only clearing are gone
(the CREATE is dropped; old databases keep an idle table). `/rp` lines
carry `rpreply` (`rpLineRow`); NPC lines keep Reply · GM · (Interaction).
Reply → `rpform:<messageId>`; `replyHeaderFor` fetches the line and
writes `-# ↪ replying to [Name](https://discord.com/channels/g/c/m)\n`
(`lineSpeaker`: the webhook's username, or the bot's `🎭 **Name**` line).

**/edit** (found by the audit: buttons on every line would have hidden
every roleplay line from it). `onlyRoleplayButtons` — at least one
button and all of them `npcreply|npcx|npctalk|rpreply` — lets the list,
the box and the take-down through; edits send content only, so rows
stay. A player's own line: `rpPartsOf` splits name line + reply header /
words / footer, the box shows the words, `joinRpParts` puts the rest
back.

**package.json** `"engines": { "node": ">=20" }`.

**Docs.** HELP: /rp (both), /npc say and its row, /edit, the quest
category's /instance (start, adopt + record, list, preset) and /session
lines, campaign; the rules `one-quest`, `encounter-idle`,
`encounter-seats`. Books: player Instances and /rp (rolls, Reply, the
jump link); GM /session rows, "Instances — Runs Opened Without the
Board", campaign, temps, NPC lines (to:, Groups, Reply), /edit; the
examples. Changelog: seven GM bullets and five player bullets in the
10-15 entry; two older bullets in that same entry renamed (`/instance
preset … npcs:`, `/session complete title:`), the Build F detail's
"newest line" sentence corrected. Older entries keep `/encounter` as
history — verify's taught-but-unregistered now skips entries before the
newest.

**Tests.** verify: the count pin (/instance and /session, no
/encounter), /edit's filter, the DC beat, /rp, the player edit, the box
(25, groups, five `addLabelComponents`), roster, /session forwarding, the
seat and end pins, the bound skip, the card-row marks; new pins for
/session's fixes, the drafted ending, /instance's kinds/adopt/record,
/rp rolls and the called check, Reply and the header, `to:`. probe: the
fake's `ActionRowBuilder` rows now read back like a fetched message's
(`components` → `{ customId, label, style, disabled }`) — only the new
code reads that shape; the encounter walk speaks /instance and /session
(add by name from elsewhere, kick in the room); the D walk's Reply ids
carry the line and `to:` is a mention string; the H walk (32 probes):
chapter needs a campaign and numbers 1, 2; legacy pays 0 and says so;
list; /session note/show/rally/pause/resume by name, a note in the room,
a plain player refused (show allowed); thread on a pre-pipeline run; add
seats rather than stages; adopt with record, typed talk kept, `r 1d20`
not, record off; `to:` with a person, an order, a group and a miss; the
box's Groups; every line keeps its row; /rp with stat + dice (STR is
`1d20+4`), `rr`, a player's `to:` refused, no To picker for a player, a
missing stat and bad dice refused; a stat roll answering a DC 30 card
(darkened, then the next roll ordinary); Reply on an /rp line and on an
NPC line with the jump header; /edit listing a Reply line and keeping
header and roll; a roll in a thread room as the bot's own post with
beats in the log; the drafted ending (edit → box → complete; nothing
logged → completes; Use → spent).

**Cold audit (a second agent, after the build; all fixed here, all pinned
or probed).** (1) A player's `/edit` cut the joined line at 2000, so long
words chopped the roll off, and the words could carry a typed 🎲 line of
their own — now `BOT_LINE_RE` (a line starting 🎲, 🎯 or ↪) is refused in
a player's edit and in a player's `/rp` words, and an edit too long for
the roll is refused, not cut. (2) Recorded talk went out again in the
hourly recap with live mentions (and the completion card without a GM
log channel) — talk is its own event kind `talk` (💬): the scroll keeps
it, the GM record counts it, the hourly recap skips it, the draft uses it
only when nothing else was logged; the recap and the card send with
`parse: []`; stored text is `cleanContent` with any mention left named
`@someone` and @everyone/@here defused. (3) DEX called checks never
resolved: `field.includes('d')` read `dex` as notation (older than this
build) — notation is `^\d*d\d+`; a notation that does not read now spends
no mark. (4) `to:` took a member by the start of a piece ("Gold Knights &
Aldric" pinged a member called Gold) — `memberNamedExactly` (whole name
only), "and"/"&" split a piece that is not itself a group, an order with
nobody living is said rather than claimed, dropped roles are owned up to.
(5) Stat shorthand (`str`, `dexa`, `?wis 12`) was recorded as talk —
`parseStatShorthand` joins the roll test, with sheet pastes. (6) Recording
a run with no thread recorded its whole shared channel — recording
matches `run_thread_id` only; adopt with `record:true` and no room
refuses to record; an instance opened in a plain channel is not recorded
and the GM is told. (7) `/rp` replied after every fetch — it defers once
validated and answers with `editReply`; adopt answers before announcing.
(8) A player could take down a rolled line and roll again — refused for
a non-GM when the line has a roll. (9) `/session` read
`interaction.channel?.id` (null in an uncached thread) — now
`interactionChannelId`. (10) Chapter numbers were fixed at draft time —
numbered as the chapter opens; an asked-for part already used says
"again — another session of it". (11) Advantage marks applied to `/rp`
dice — marks ride the stat (d20) roll only. (12) `/edit`'s dropdown
labelled every reply alike — labelled by the words, ↪ in front of a
reply. Smaller: the drafted summary is capped at the 1700 the GM sees;
the length reserve counts the bot's name line; the recording query is
prepared once; `to:` alone is refused (the box has its own pickers); the
GM's note lists at most eight misses; a mistyped `name:` in a shared
channel is an error, not that channel's newest run. Stale words fixed in
the 10-15 entry (the /rp detail, "up to three", the player /rp line) and
the GM book (/session leaves, the Interaction field, `record:`). Known,
left: deleting or editing a message does not take it out of the log; the
story scroll holds the first 150 events and 12000 characters, so a long
recorded session is cut there.

## 10q · Activities, written properly: the script kept, the shelf, the board, party runs, the writer; NPC mentions and Interact (2026-10-20, build D)

T, after "Plan don't build — explain how /activity works": "Is there a
better way at all to do this?" → seven suggestions → "what if there is a
forum where when a gm creates an activity a pdf and a text block is stored
for viewing and easy access to edit?" → the shelf → "Anything else that can
be done to help and guide gms" → twelve → "do all of them work together?"
→ eight more → "Anything else?" → thirteen more → "Also can npcs be able to
@players when a gm uses /npc say / Also can a 'interact' button appear on
all npc messages" → "Audit and build / Only send me 1 update to push".
Scope answered as *Everything*; the 2026-10-15 entry was not pushed, so
this folds into it. Pristine before D: `/tmp/claude-0/index.pre-d.js`
(verify/probe/make_pdfs/HANDOFF likewise, `.pre-d.`).

**The model.** The script is the truth and the rows are its cache. Three
slots on `stories`: `source` (live), `draft_source` + `draft_problems`,
`prev_source`. `saveActivity(gid, uid, text, { publish: 'auto'|'draft'|'now' })`
is the one door: strips code fences, expands `QUIZ FROM`, parses with
`{ gid }` (so `AS` names and titles can be checked), resolves `DC easy|…`
from the sheets, and then — problems → draft (a story row is created if
none, so the shelf can show it and the box can open it); good + `auto` +
runs live (`liveRunsOf`, practice excluded) → waiting draft, rows written
under `.draft.<name>` (`DRAFT_PREFIX`; names beginning `.` are refused;
`listStories` hides them) so Practice can play them; otherwise
`publishActivity`: prev ← old source (or `storyToText` of the rows for a
pre-D story), `saveStory` rows, the draft rows deleted, notes stored,
`queueActivityMirror`. The old `storeActivityScript` is gone; the three
routes call `saveActivity`. `sceneToText`/`storyToText` render rows back
to canonical grammar (used for pre-D scripts, and by `/activity set`, which
now does a dry `applySceneEdit({ dry: true })`, renders the changed row,
`replaceSceneBlock`s it into the script and saves that — rows never drift
from the text). `sceneBlockRange` finds a scene's lines; the Edit-scene box
is that block, the whole-script box the source when ≤ 4000.

**The parser.** `parseStoryScript(text, ctx)` collects `problems`
(`{ line, msg, fix }`) instead of returning at the first; `error` is
`problemsText(problems)` so the old callers (`/quiz start`, the demos)
still read it. `notes` come from `lintStory` (reachability from the first
scene, an `END` reachable, DC rolls missing `PASS`/`FAIL`, DC outside
5–25, one-choice scenes, long SAYs, flags tested but never set, a voice
that is not an NPC, a title nobody holds, > 150 scenes) and from the loop
(a line that fell to narration whose first word is uppercase and within
one edit of a keyword → *did you mean*; an arrow with no keyword). New
grammar: `#` comments; `ONCE per day|week`, `AVAILABLE days`, `REQUIRE
title:|merits>=|renown>=` above the first scene; `SET`/`UNSET`, `IF cond
-> scene` (flag, `not flag`, `tally|merits|renown op n`, `title:`), `NEXT
adv|dis`, `RANDOM -> a|b|c`, `IMAGE url`, `ROLL stat DC easy|normal|hard`
(`dcword`, provisional 10/13/16), `QID n` / `EXPLAIN` (emitted by the
QUIZ FROM expansion), `END … title: heal: quest: once`. The case rule
(after the audit): a keyword line in capitals must be well-formed —
`malformed()` raises a problem only when `upperStart` — and in lower case it
counts only when exact (`end`, `gain renown 1`, `set torch`, `if x -> y`,
`as Name` only when Name is an NPC here, `hint` only after `ASK`), so *As
the sun sets* and *Roll with it* stay narration; under `CHOICE`, any
`label -> scene` is a button unless it begins with a keyword in capitals
(the option check runs before the keyword checks). `isKeywordLine` (the
wordy set, now with EXPLAIN, QID, IMAGE) still drives the ONE OF
terminator and the before-first-SCENE check. Scene names over twenty
characters are a problem (the reroll id carries two beside two ids). `END TALLY` eats the word after
TALLY only when it is not a key (`merits:` was being swallowed). Choices
over five are a problem (a row holds five; `postScene` slices anyway).
`nearestWord` is a small Levenshtein with `d < word.length`.

**The engine.** Rows gained `image`, `logic` (JSON sets/unsets/ifs/
nextmode/random/dcword) and `grants` (title/heal/quest/once); the story
`cooldown`, `available`, `require_json`, `retired`, `notes`, `published_at`.
`advance(io, ctx, next, tallyState, gaAt, hops)` applies the arriving
scene's sets/unsets, stores `_next`, then routes: first matching IF, else
RANDOM — a routing scene's SAY is said on the way (`hops < 25`), the turn
counter is restored (nobody pressed), and the hop counts a step toward the
cap. `tally_state` carries `_flags` and `_next` beside the per-user pots.
`resolveActivityRoll(ctx, stat, flavour, io, rerolled, force)`: the tilt
is spent first; `force` (`nat1|nat20|pass|fail|partial|low|high`) builds a
fake result (`nat = need - mod` for pass, `-1` for fail; lowest/highest
range `lo - mod`) and is never recorded or logged. `payEnding` pays one
person: `once` checked against `story_claims`; merits; the tally; title via
`grantTitle`; heal via `getHealCharges`/`setHealCharges` up to
`heal_charges`; rewards. Practice/demo endings list what a real run would
pay and pay nothing. `logRun` writes `story_run_log` (start/roll+band/
pick/end+score/quit/expire/cap), skipped for practice and demos.

**Party runs.** `PARTY_KEY = 'party'`, one per channel: `members` JSON,
`turn`. `partyMembers`, `whoseTurn` (`members[turn % n]`), `tallyKeyOf`
(`'party'` for the pot). `activeSceneFor(interaction, owner, scene)`
returns `rk` (the run key) beside `uid` (the presser); every `setRun`/
`claimRun`/`releaseRun`/`endRun` in the engine uses `rk`. The reroll and
carry-on ids carry both: `storyrr:<uid>:<rk>:…`, `storygo:<uid>:<rk>:…`,
the ask modal `storyans:<owner>:<scene>`. The typed-roll route looks for
the party run when the typist has none of their own and it is their turn.
`startActivityRun` seeds the row; `/activity run party:` parses mentions
(the starter included, 2–8, every member with a sheet, one party per
channel). Endings pay every member; the cap and the ledger see them all.

**The shelf.** `activity_forum`; `activity_pages (name → thread_id,
head_id, text_ids JSON, file_id)`; `mirrorActivityPage` (in-flight map
like NPC pages): tags (`ensureActivityTags`, nine names), the head card
(`activityHeadLines` — state word, bits, author and published time, the
open/closed line, odds per DC roll via `passOdds`, endings, notes, draft
problems, `activityStatLines`) with `activityHeadRows` (`actv:<what>:<key>`
— `activityKey` is sha1 of the lowercased name, ten hex, resolved by
`storyByKey`), the script in `scriptCodeBlocks` edited in place / added /
dropped, the parchment via `activityFiles` (a `.txt`, and when the canvas
is there the `renderScrollBook` PDF with `DDICEACTIVITYv1{json}` after the
EOF; `extractActivityData` reads it back on `file:` and in the thread).
Adoption by name before creating; a GM-created starter post becomes the
thread (`head_id` null → the card is sent as the next message). `retireActivityPage`
posts a closing line, locks on delete/rename, archives. `mirrorDemoPages`
makes read-only threads for fishing, the quiz and the trial with a *Play
it here* button (`actv:demo:<which>`). `mendActivityPages` on boot and on
`/config channels activityshelf`: missing threads, demos, duplicates
folded (`botThreadsNamed`, foreign-message check) — Deploy mend lines.
`tryActivityShelfPost(message)` runs before the paste route: a GM's post in
a page's thread (text, `.txt`, PDF) is a resubmit (header prepended when
missing; a script naming another activity goes there and says so); a new
starter post in the forum is a create. `queueActivityMirror` debounces
1.5 s per activity, timers `unref`'d; the board redraws with it.

**The board.** `activity_board` + `activity_board_msg`; `redrawActivityBoard`
edits or posts and pins one message, ≤ 25 live activities, a
`actv:play:<key>` button each; the Play press runs `handleStory(…,{ sub:
'run', name, viaButton })` after the open/closed check. `/config mechanics
activities` redraws it. Retire/delete/publish all queue a redraw.

**Guidance.** `/activity grammar [topic]` prints `ACTIVITY_GRAMMAR`;
`create template:` prefills the box from `ACTIVITY_TEMPLATES` (five);
`DEMO_TRIAL` is *The Scribe's Trial*. The writer: `activity_drafts` per GM
(`scenes [{scene, block, top}]`, `pending`); `writerModal` (five boxes,
5/5 rows), `writerCompose` turns them into a block (extras split on ` · `,
`;` or newlines; TALLY/QUIZ/ONCE/AVAILABLE/REQUIRE hoisted to the top),
`handleWriterModal` recomputes pending from every `->` and `RANDOM`
target not yet written, parses what exists so far for problems in the
scene (dangling-arrow problems filtered), and offers `actvw:next:<scene>`
/ `actvw:done` / `actvw:drop`.

**Gates and figures.** `runGate(gid, uid, story)`: retired, draft-only,
REQUIRE, AVAILABLE (UTC weekday), ONCE (last start/end in the ledger;
"can go again in Hh Mm"). `/activity run` while mid-run re-posts the
scene. `expireIdleRuns` hourly from the quest tick (`ACTIVITY_IDLE_MS`
seven days, `last_at` stamped by `setRun`). `activityStats`/
`activityStatLines` (runs, players, finishes, quit scenes, rolls failing
≥ 60% with n ≥ 3); `/activity scores` (best `score` per player, `ORDER BY
MAX(score)` — verify's column scanner reads an alias as a column);
`activityDigestLines` in the GM digest; the chronicle's activities block
after the dice (only when the week had a story). `pruneLedgers` adds
`story_run_log` at ninety days. UNDO_SECTIONS: `sheets.only` gains
`merits`, `renown`; a `runs` section (story_runs by channel, skipping
`busy`, `last_at`).

**NPC.** `resolveNameMentions(guild, text)`: `@Name` tokens (up to three
words, longest first) against member nickname/displayName/globalName/
username from the cache and `guild.members.search`, right-to-left
replacement; `postAsNpc(channel, gid, name, content, { interact })` sends
`allowedMentions: { parse: [], users }` always, and the Interact row only
for `/npc say` (both routes) — fight cards keep theirs. The row:
`npcx:<npcKey>` (sha1 ten hex; `npcByKey`), `npctalk:<key>` when
`npcs.talk_activity` is set (`/npc edit talk:`, autocompleting, `none`
clears). `noteNpcLine` keeps the last line per channel in `npc_lines`;
the previous line's components are cleared through the bound hook's new
`edit` (`editMessage` with the thread id). A hook that refuses components
falls back to a plain send. `npcSayModal(npc)` (build E, below) is the one
label-style modal: three `LabelBuilder`s — action, speech, a
`UserSelectMenuBuilder` `to` (0–3) — via `addLabelComponents`; the submit
reads `fields.getSelectedUsers?.('to', false)` loosely, so a box opened
before the deploy still submits. `/npc say to:` puts the mention first.

**Build E — the To picker (2026-10-20, same unpushed update).** T:
"Do the drop down modal thing / I still haven't pushed out the update
either". The npm registry is unreachable from the sandbox (DNS refused,
proxy 403), so the library could not be installed to test; the discord.js
docs for 14.26/14.27 (`LabelBuilder.setUserSelectMenuComponent`,
`ModalBuilder.addLabelComponents`, `ModalSubmitFields.getSelectedUsers
(customId, required = false)`) and the current modals guide were read
instead. `package.json` is now a deliverable: `discord.js` floor raised
to `^14.27.0` (the screenshot showed `^14.14.1`; a lockfile, if the repo
has one, must be deleted or regenerated or `npm ci` refuses). The probe's
recorder learnt `addLabelComponents`/`setTextInputComponent`/
`setUserSelectMenuComponent` (flattened into `components` so `idsOf` and
the modal-field reader see one shape) and the fake interaction's
`fields.getSelectedUsers` reads `over.users`; two probes: the box has the
three fields, a pick leads the line and is pinged. verify counts label
components as rows (the 5-row scanner) and pins the box's shape as the
only label-style modal. The first real `/npc say` after deploy is the
test the sandbox cannot run; the fallback, if Discord refuses the box, is
the two-field action-row form from before this build (git history).

**Build F — the line's shape, Reply · GM · Interaction (2026-10-24, same
unpushed update; the 15/10 What's-new thread already exists, so the boot
appends).** T, from the table: "Action / Speech / Ping with breaks between
each section"; Imigun: "ping at the bottom, underneath the talking"; then
"a button for players to click on so they can reply"; "is the interact
button only seen by gms?" (no — buttons are for everyone; the press
decides); "Reply (players) / GM (for gms)"; "can a gm prompt when an
activity button is shown? Also can it renamed to interaction?".
`composeNpcSay({ action, speech, raw, to })` now joins three blocks with
a blank line and puts the addressed players last, never repeating
someone named inside the words — `/rp` lines share the blank line (the
probe's expectation moved); the audit mirror collapses blank lines in its
quote. `npcInteractRow(gid, npc, offer)`: `npcreply:<key>` (anyone → the
roleplay box titled as a reply; `handleNpcReplyButton`), `npcx:<key>`
(GM → speak-as; a player is told whose it is), and `npctalk:<npcKey>:
<activityKey>` only when an activity was offered on that line.
`offeredActivity(gid, npc, pick)`: the pick, else the NPC's `talk:`
default, `none|-|off` for nothing, and only a live non-demo activity.
The box gains a fourth label — a `StringSelectMenuBuilder` `offer`
(min 0, max 1) with *None* first and up to 24 live activities, the
`talk:` one pre-selected — present only when the server has activities;
read with `fields.getStringSelectValues?.('offer')` (an empty pick is
None; a box without the field offers the default). `/npc say offer:`
(autocompleting with `talk`'s list) is the command's form; a name that
is not a live activity is refused. `talk:` no longer puts a button on
every line. Probes: the row's three ids, GM/Reply by role, the line's
exact shape with a pick, `to:` under the words, `offer:` → Interaction →
the run, a bad `offer:`, the default pick and `offer:none`. verify: the
box pin (four fields, two `addLabelComponents` in the file), a pin on the
row and the composer, the `offer` id exempted like `to`.

**Build G — the class tag (2026-10-25, same unpushed update).** T: "When
I go to filter in the player sheets thread by class … those 3 don't
appear." `ensureCharPage` tagged from `ch.char_class` — the 5e class —
while a Knightfall sheet's class is `ch.class` (`/char create class:`),
so Vanguard/Defender/Siege Knight existed as forum tags and no thread
ever carried them; the page header had the same slip. Now
`ch.class || ch.char_class` in both places; the boot mend rewrites every
page, so the tags land on the next deploy. Probe: a plain-player U2 with
`class='Vanguard'` edits their order (a stat edit meets the budget rules
first) and the page's `appliedTags` resolve to Vanguard and Black Knight
— the fake forum now keeps `appliedTags` on `threads.create` and gives
new tags ids in `setAvailableTags`; the probe was confirmed to fail on
the pre-G file. verify pins the column and the header. One GM bullet and
one player bullet in the 10-15 entry.

**Removed.** The `/gm kill|revive|heal` stubs (builder, dispatcher, the
pins, the probe) — they never shipped; the changelog item says the three
moved and no more.

**Docs.** HELP activities and NPC lines; the GM book's activities chapter
(What Happens When You Save, The Shelf, The Board, Figures From Play, the
header lines, the table rows, DC by Intent, SET and IF, RANDOM/NEXT/IMAGE,
QUIZ FROM, END's new keys, The Writer); the player book (party runs, the
board, rules of their own); NPC say (`@Name`, `to:`, Interact, Talk); the
`/existence` paragraph. The book font has no emoji, so the Interact/Talk
buttons are named without them there.

**The cold audit.** A second agent read the diff and 10q cold and drove
the functions through its own harness; 26 findings, 24 taken, two left
(the writer's long reply; a member nicknamed "everyone" — users-only
makes it harmless). Fixed: any text a GM posted in a shelf thread was a
resubmit (chatter became the draft; a typed `wis` for a practice run in
the thread was swallowed) — now only a header, a `SCENE` line or a
`.txt`/`.md`/`.pdf` under 2 MB counts, and `fetchBytes`'s second argument
is a timeout, not a size cap, so size is checked first; the first scene
bypassed `advance`, so a script opening on `RANDOM`/`IF` threw in
`postScene` and its SET/NEXT/GAIN never applied — `arrive()` is split out
of `advance()` and `startActivityRun` returns `go()`, which arrives;
`postScene` ends a run that has nothing to ask instead of throwing; a
routing scene's GAIN was skipped (credited before the route now); Revert
discarded a waiting draft (refused while one waits); `/activity set`
spliced the live row into the draft text and `field:dc` was a no-op under
a DC word (reads the draft's rows, clears `dcword`); a draft held on
purpose was published by the next edit (held stays held); the mirror's
in-flight map dropped a second call (dirty flag, drawn again); `.draft.`
names were accepted by every `name:` option and listed by the `set`
autocomplete (refused; `listStories`); demo and `/quiz start` instance
stories reached the board, the mend and adoption-by-name (`isDemoStory`;
never adopt a demo's or an archived thread); the problem reply could pass
2000 characters and was public from the box (eight clipped problems,
ephemeral); `ensureActivityTags` dropped tag ids (kept, like
`ensurePlanTags`); Retire posted no closing line; `show script:true`
attached the files to every chunk; `/activity edit scene:` had no
autocomplete; `once` was claimed by an empty-handed ending and
`\bonce\b` was stripped from inside a title (claimed only when paying;
texts read first, `once` only as the last word or before a key); demo
runs logged rolls but no start/end (nothing now) and `/quiz start` runs
logged no start (they do); the one-choice note fired on the templates
(gone); Publish could say "published" over a re-expansion that failed
(says what happened); a party retry passed the turn (`keepTurn`);
`@Aldric's` did not resolve (possessive and closing quote stripped); undo
did not cover `story_claims`/`subject_titles` (two sections); the modal
user picker mixed component generations the sandbox cannot verify
(removed). And the parser's case rule, which had regressed lower-case
`end`/`gain`/`as` and turned keyword-led prose and choices into problems
(above).

**Tests.** verify: pins updated for the stubs, undo sections, the prune
list; the modal user-picker exemption. probe: the D walk — 66 probes
across the parser, drafts, the whole-script and scene boxes, the map, a
full run with Carry on, where-am-I, undo, scores, flags/IF/NEXT/title/
once/cooldown, edit-while-live → publish → revert, `set` through the
script, practice with a forced die, a party run (turns, refusal by name,
everyone paid), copy/rename/export/grammar/list, the writer end to end,
the shelf (card, blocks, file, demos, a thread post, the card redraw,
Edit scene → pick → box, Retire/Restore), the board (Play gated then
open), NPC mentions (`@Aldric`, users-only, `@everyone` left as text),
Interact for GM and player, `to:`, Talk, DC easy from the sheets, QUIZ
FROM the bank, the audit's guards (chatter in a thread, a script opening
on a fork with a paid routing GAIN, Revert with a draft, `set` on a draft,
Discard, demo rows off the board, a private problem reply, the reserved
name, the case rule), the tutorial. The fake webhook now carries `components`;
`guild.members.search` is stubbed in the walk; `setTimeout` is stubbed so
the mirror runs at once (with a `settle()` of setImmediate turns).

## 10p · Thirteen from the table: typed fights, ties, /rp, /existence (2026-10-15, build C)

T's screenshot (Percival: "it's forcing me to roll with stat"; the bot:
"Say who you are attacking — there is only Fenrir left"), Artorius's
"initiative rolls get rerolled when they match", T's "how do players make a
role play form appear? If there's none can it be /rp", then "Anything else
to fix or work on?" → eight suggestions → "All and fold in then audit" →
`/existence` chosen over `/life`. Pristine before C:
`/tmp/claude-0/index.pre-c.js` (verify/probe/make_pdfs/HANDOFF likewise).

**Typed fight commands (1, 2).** `stat:` is optional on `/fight atk` and
`/fight def`. In the branches, `typed = !(forced && typeof forced ===
'object')` — a button, a picker and a form all carry a forced object, a
slash command none. No stat → an ephemeral with the turn card's rows
(`fightAnswerRows`, escape/hold/atk as `announceNextTurn` chooses; the
defence set for def). One foe, or a named target, with no flavour → the
form (`openFightRp`); `flavour:` typed → the swing as before. Defence the
same, and `mode` now rides the form (`frp:` lane's `def` case passes
`p.mode`; the def branch reads `forcedOf(forced, 'mode')`). The old
"told whom it would have hit" refusal is gone.

**Initiative ties (3).** `settleInitiativeTies(inits, { gid, cid, nameOf })`
— groups by total; a group of two or more rerolls d20 + DEX (audited as
"initiative tie-break (round n)"), any still level roll again among
themselves (recursive, five rounds), each round told as a 🔁 line; the
final sort is by the original total, then each reroll round, then the
first die, so slots in the order never move between groups. Used by
`/fight start` and both `/fight auto` modes. Joiners are placed, not
rolled against anyone, so they are untouched.

**/rp (4) and the player's /edit (6).** `handleRp` → `rpModal()`
(`rpform`) or `postRpLine` → `composeNpcSay` for the shape, the name from
`getDisplayName` (the fake's `user.username` is `u1` for everyone — the
first probe run posted "u1: …"), the face from `displayAvatarURL`, sent
through `npcWebhookIn(chan, gid, name, face)` (the channel's shared hook;
a plain bot post with the name on top if no hook can be had), kept in
`rp_lines(guild_id, message_id, channel_id, user_id, at)`, chronicled as
`rp`. `/edit`: `gm` decides the list — everything the bot and its NPCs
said, or `rp_lines` of this user here; `mayEditLine(interaction, id)`
gates the pick, the save and the link path (`EDIT_NOT_YOURS`);
`delete:true` → the `editdel` dropdown → `deleteBotLine` (`msg.delete()`
or `hook.deleteMessage(id, threadId)`), audited "Taken down". The probe's
fake `WebhookClient.send` now lands a message in the hook's channel
(`hookHosts`) with `webhookId` set, so `/rp` lines can be read back,
edited and deleted in the fake; it learned `deleteMessage` too.

**fightnudge (5).** `guild_config.fight_nudge_min` (NULL = 10, 0 = off);
`fightNudgeMinutes(gid)`; `fightIdleTick` reads every un-nudged active
fight and applies each guild's minutes; the line says "N minutes quiet".
The leaf walk sets it to 0 (the fake's dummy int is the option's minimum),
so the A2 and C probes reset it before their ticks.

**Journal lanes (7).** `undoLanes` keyed `${gid}:${cid}`: the first frame
to open in a quiet moment snapshots and lends its label and actor,
`open++`; the LAST frame out diffs against that snapshot and writes one
entry for the whole spell. (The first draft had every close diff against
the previous close — chained, but chunked: the audit showed a `/fight
status` typed during an auto fight carving the fight's HP changes into an
entry with no fight row, which `gmUndo`'s ended-fight guard would not
see.) Handlers are not serialised — an auto fight holding a lane for a
minute would have blocked `/fight end`. The lane is dropped at nought so
ticks between spells are never attributed.

**Ready → Start (8).** The last `qready:` press replaces the button with
`qstart:<number>` (only when the quest is not already active); `qstart:`
is GM-gated and calls `handleQuest(interaction, { sub: 'start', group:
'run', number })` — the start branch now reads `forced.number`. Under
spin-off (on in the probe hall) that launches a run from the listing, as
the command does; the probe accepts either.

**/fight log scroll:true (9).** Same renderer as the run's story
(`renderScrollBook`, `embedScrollData`), titled by the fight's day, body =
the recap lines through `plain`; refused with a line when `hasCanvas()`
is false. The probe resolves and ends C1's fight first — the C8 one had
no exchange and the log answers "ended before any exchanges" for that.

**Dice of the week (10).** `week_dice(guild_id, user_id, at, nat, total)`
written by `recordRoll` for d20s with a `userId` (NPC/actor rolls skipped;
the chosen die of an advantage roll), pruned past fourteen days;
`weekTaleLines` adds the section after the fallen.

**Prune (11).** `pruneLedgers(gid)` — `rp_lines` 90 d, `week_dice` 14 d —
per guild in `bootMend` (a line in the Deploy mend) and in
`runSetupRepair` (a line in the Setup run reply). `button_presses` and
`group_check_rolls` were in the first draft and came out at the audit:
they are rules (the once-only gate, the tally of an open check), not
ledgers, and the journal reads only the day's of each. `roll_history`
turned out to be one row per hand (the reroll record), not a growing
ledger; `roll_tally` is lifetime by design. The What's new says so.

**/existence (12).** The three leaves lifted verbatim into a new top-level
builder; `/gm kill|revive|heal` are stubs ("Moved — use /existence …",
GM-gated so the gate walk still sees a refusal) that answer with the new
address — remove next build. The dispatcher's `/existence` branch carries
the `ensureCharPage` follow-ups kill and revive had; the npc autocomplete
accepts `existence`. Every `/gm kill|revive|heal` string in messages,
help, books and comments was swept (a pin forbids the old address outside
the three "moved" mentions). `/gm` fell 6310 → 5519; `/config` (5573) is
the largest now; the tripwire stays at 6400.

**Pins and probes.** Eleven pins for C plus the count (26), the Fallen tag
under `/existence`, the attack-row pin's typed-form rule, the edit pins'
remover. The C walk (eleven probes): bare/typed attack and defence with
forced dice, a forced two-way tie at 13 settling 18 vs 6, `/rp` inline and
by box with the chronicle beat, the plain player's `/edit` list, fix, link
refusal and delete (the fake guild answers admin for everyone, so
`members.fetch` is overridden for U3 as the gate walk does), fightnudge
0/5/show with the tick, the ready card's Start pressed, the fight log on
parchment after a resolve and a confirmed end, dice of the week in the
chronicle, a 100-day-old press pruned by `/gm check run`, `/existence`
heal/kill (through its memorial box)/revive and `/gm heal` answering
"has moved". A natural 20 on the undo walk's called check was a 5% flake
(a 20 passes any DC and costs nothing) — its die is forced now. 1147
assertions, 156 probes.

**The cold audit.** A second agent read the full diff with the spec and
no sight of the work (T: "then audit"). Twenty-two findings; fixed:
(1) `/rp` sent through the webhook with no `allowedMentions` — a webhook
is not bound by the poster's permissions, so any member could @everyone
through the bot; now `{ parse: [] }`, probed. (2) the prune took
`button_presses` and `group_check_rolls` — rules, not ledgers; removed.
(3) the chained journal chunked a long interaction's changes around a
bystander's press, defeating the ended-fight guard; one entry per spell
now. (4) typed attack/defence opened the form before the cheap refusals
(weapon, target standing, own captive), losing the words; `typedRefusal`
and the weapon check run first. (5) `/fight log scroll:true` rendered
before the ack; it defers. (6) tie lines could carry the start card past
2000 chars; `replyLong` when there are any. (7–9) `week_dice` counted a
GM's NPC rolls as the GM's, had no total for fight rolls, and took a 3d20
first die as a natural 20; `kind`/`actor` skipped, `total` passed from the
attack and defence rollers, multi-die skipped. (10) help and books said
the ready card always grows Start; it does when the run has not started
(an instance under spin-off is active from launch). (11) `qstart:`
stripped the button before refusals; the cheap ones run first. (12) the
Deploy mend did not say what was pruned; per-guild line now. (13) "Ten
quiet minutes" lingered in help §5 and the books. (14) a tie that
outlasts five rounds says the first die decided. (15) `npc:` with no stat
under auto-pilot got an empty button row; `auto: false` for the typed
case. (16) a player could rewrite the name line of a bot-posted `/rp`
line; the header is kept through their edit (`rpHeaderOf`/`rpBodyOf`).
(17) the delete dropdown lingered; it becomes the receipt. (18) a lone
d20 made a chronicle post; dice ride only when the week had a story.
(20) the changelog's `/gm` figure; (21) dead `FIGHT_IDLE_MS`; (22) the
`/edit` help tag and the webhook-gone refusal that told a player to use
`/npc say`. Left as nits: (19) a typed `target:` with no stat is dropped
before the buttons (the picker asks again). Verify, probe and the pins
were brought to the fixed shapes; a probe now reads the fake webhook's
`allowedMentions`.

## 10o · /gm undo — the channel's journal (2026-10-15, build B)

The last of T's list of twenty (§10m A1, §10n A2). T's ask, 14/10: "if a
player mistakenly resolves a round can a GM back track" and "if a GM keeps
rewinding the fight state then the bot can follow it, or if /gm undo just
rewinds the instance in general so that this can be used in a broader
sense". Built as the broader thing. Pristine before B:
`/tmp/claude-0/index.pre-b.js`.

**The journal.** `undo_journal(id, guild_id, channel_id, at, actor, label,
changes)`. The `interactionCreate` listener is now a bracket around
`handleInteraction` (the old body, renamed): `undoFrameOpen` reads the
channel's rewindable state before the handler, `undoFrameClose` reads it
again in `finally` and writes the difference — per section, the rows
created, deleted or changed, with `before` and `after` — under a label
(`undoLabel`: the slash path, or a button in words via `UNDO_WORDS`). Ten
rows per channel, a day at most. Autocomplete, DMs and the rewind itself
(`isUndoInteraction`: `/gm undo` and `gmbar:undo`) open no frame, so two
undos are two steps back and never a redo.

**What is read** — `UNDO_SECTIONS`: the channel's `fights` row less its
idle stamps (`last_at`, `nudged`); every sheet's and NPC's `hp_current`,
`rerolls_current`, `next_mark`, `deception_spent`, dying tallies and the
five stats (a called check's sanction moves a stat), `keepRows` so a sheet
made mid-step is never deleted by a rewind; `heal_charges`; this channel's
`temp_targets` and `group_checks`; and the day's `group_check_rolls`,
`button_presses` and `dc_cards` (`recent` bounds the three guild-wide
ledgers to the journal's own day — they pile up for months, and the read
happens twice an interaction). `undoPrepare` filters `only` lists to the
columns the table really has, once. Two interactions overlapping in one
channel can each see the other's partial changes; a rewind then lands on
the state before the earlier of them — acceptable for a GM's hand, noted
here rather than locked.

**The rewind.** `gmUndo(interaction, steps)`: GM-gated; the newest `steps`
rows (1–10); a row whose `fight` section ends in a state other than active,
or any fight row once the fight here is no longer active, stops the walk
with "The fight here has ended — it is not rewound"; otherwise each section
is written back by `undoRestoreSection` (created → deleted, deleted →
re-inserted, changed → only the columns that differed), the row leaves the
journal, and the table is told what moved (HP and rerolls on sheets and
NPCs, targets' swings and standing, group rolls withdrawn, presses
reopened, called checks withdrawn). Cards: a card the step made is deleted;
a reposted target card is taken down and the standing card re-drawn with
its buttons; a group check is re-drawn through `groupCheckBody`. Then, if
a fight was touched and still stands, `fightStatusLines` (the `/fight
status` body, now one renderer shared with the command) and
`fightTurnPrompt` (whose move it is, with their buttons — the defence
prompt if an attack is pending) are posted. `mirrorRoll(… kind: 'gms',
context: 'rewind')` carries it to the audit and `noteQuestActivity` to the
quest. `/gm bar` gained ⏪ Undo (one step). The `/gm` builder is at 6310;
the tripwire moved 6200→6400 with its reason in the pin (the only fold
left would rename commands, which is T's call).

**One update.** T pushes A1, A2 and B together (15/10, "combine the builds
so I can push out as 1 update"): the 14/10 and 15/10 What's new entries were
merged into one `2026-10-15` entry — 17 GM items and 12 player lines, in
build order — so the boot posts one thread per forum. Production had seen
neither key. (If a 14/10 thread ever does turn up on a server, it will be
an orphan the ledger ignores; nothing re-posts it.)

**Pins and probes.** Four pins (the bracket, the sections, the never-a-step
rule, the command) and the toolbar pin counts five buttons. The undo walk
(ten probes): an exchange with forced dice (attack nat 20, defence nat 1)
resolved, then `/gm undo` — HP back, the row back to the pre-resolve
defence phase, the status and the defence prompt with `fdef:` buttons
posted; `steps:2` back to a clean attack phase with no redo; a fight ended
through its confirm button refusing the rewind; a natural-1 strike's repost
taken down and the first card's buttons back; a group roll off the tally
and the card re-drawn; a once-only press reopened and pressed again; a
called check with `fail_damage:3` costing 3 HP and the rewind giving it
back; "Nothing to rewind here" in a quiet channel, the same from the
toolbar, a plain player refused (the fake guild answers admin for everyone,
so `members.fetch` is overridden for the call as the gate walk does), and
twelve plantings leaving ten rows. 1118 assertions, 145 probes.

## 10n · Reports, tools and the chronicle (2026-10-14, build A2)

The second half of T's list of twenty (§10m has the first; B, `/gm undo`,
is still to come). Nothing here changed a rule; everything is a new door
or a new report. Sandbox pristine before A2: `/tmp/claude-0/index.pre-a2.js`.

**Audiences (10).** `parseAudience(str)` reads `<@id>` and `<@&id>` into
`u:<id>` / `r:<id>` tokens; `audienceAllows(owner, interaction)` is the one
check (bare id = that user; `any`/empty = open; a list = user listed or
member holds a listed role); `audienceMentions(owner)` names them on the
card and `audienceMentionsAllowed(owner)` is the allowedMentions shape.
`/target create audience:` stores the list in `temp_targets.owner` (a lone
`for:` stays a bare id, the two combine); `/button roll audience:` cannot
ride a customId, so the id slot says `list` and the list sits in
`button_audience(guild_id, message_id, owners)`. The refusal text is
unchanged. Mentions are numeric in Discord and the parsers hold them to
that — the probe's mention-driven cases use numeric ids (the fake guild
answers any id).

**The GM toolbar (11).** `/gm bar` → `handleGmBar` posts `GM_BAR_TEXT` with
`gmBarRows()` (`gmbar:target|dc|fight|status`) and pins it
(`Promise.resolve().then(() => msg.pin())` so a message without `pin`
cannot throw). `pressGmBar(interaction, which)`: `dc` → `showDcForm`
(which now reads its options with `?.` guards — a button has none);
`target` → modal `gmbartgt` (name, a free `check` line parsed by
`finishGmBarTarget` — a 1–2 digit number is the DC, dice notation is dice,
the rest are stats through `parseTargetStats` — scene, hp, `for` mentions
through `parseAudience`) → `createTarget`; `fight` → modal `gmbarfight`
(players, npcs, practice yes/no) → `handleFight(interaction, { sub:
'start', players, npcs, practice })` — the start branch reads `practice`
off `forced` now; `status` → ephemeral: the fight and whose move with
`fightHpLine`, the standing targets, `stalledReport` (sync — the first
probe run caught `.catch` on it). The three forms gate on submit, as `/gm
dc` does. `/gm`'s builder is at 6196 of the 6200 tripwire after trimming
seven descriptions; B moved the tripwire to 6400 with its reason (§10o).
Undo joined the bar in B.

**The weekly chronicle (15).** `week_ledger(guild_id, at, kind, text)` keeps
what no table dates — `announceFightEnd` writes the victor's headline when
it carries 🏆; quests come from `quest_runs.completed_at`, titles from
`subject_titles.at`, the fallen from `characters.died_at` / `npcs.died_at`.
`weekTaleLines(guild, since)` builds the four sections; `postWeekTale`
stamps `guild_config.week_tale_at`, posts nothing on a quiet week, and
`questTick` calls it when seven days have passed (the first boot after this
update posts the last seven days). The thread is dated by its posting day
(`postDatedThread(…, 'Weekly chronicle', Date.now(), …)`) so the tidy pass
never has to move it; it is the sixth `postDatedThread` caller (pin
updated), and the probe's players'-forum count now filters to What's new.

**The story scroll (18).** `makeImagesPdf(pages)` is `makeImagePdf` over
several sheets; `renderScrollBook({family, title, body})` paginates the
scroll at the 2600-px sheet; `runStoryScroll(gid, quest, {runnerName,
partyNames, runMs, events, tale})` writes the body (run by / party / ran
for, then every beat but remind/recap as `0h 05m  text` with mentions and
markdown stripped, then the tale), weaves it with `embedScrollData` so
`/gm scroll file:` reads it back, and the completion handler hangs it on
the home-channel post or the reply (`files: storyFiles`, twice).
`hasCanvas()` asks once; without the module the card goes out bare and
nothing is logged.

**The ready check (19).** `quest_ready(guild_id, number, user_id, at)`;
`/quest run ready number:` wipes the rows and posts `questReadyCard` with
one `qready:<number>` button; a press by a seated player inserts and
`update`s the card, the last press mentions the GM; a stranger is told the
check is for the seated.

**Chronicle words (5), idle nudge (8), stalled targets (9), registration
(12), next steps (14).** The `frp:` lane and `strikeTarget` log the form's
words as an `rp` quest event (`who: action · “speech”`); Resolve logs its
What-happens. `fights.last_at` / `fights.nudged`: `upsertFight` stamps
every write except a `{nudged}`-only one; `fightIdleTick` (on the quest
clock's minute) pings the waited-on player, or the GM role for an NPC, once
per turn after `FIGHT_IDLE_MS`. `stalledReport` ends with targets standing
over a day. `registerSlashCommands` records `registerStatus` per guild;
`registerStatusLine(gid)` is the one line the Deploy mend and `/gm check
status` both carry. `/char create` replies end with `nextSteps`.

**Retired (20).** The Parchment editions: gone from `DOC_FILES` (six files),
from `make_pdfs.py`'s build loop (the `full` key stays known), and from the
book's own publishing paragraph. HANDOFF §4 updated.

**What's new.** The 2026-10-14 entry grew by eleven GM items and eight
player lines — the same key as A1, which the grow ledger re-posts whole.
The summary bullets of that entry run over one Discord message, so
`growChangelog`'s read-back of an un-ledgered thread now takes bullets from
every message up to **In detail** (it read only the first; a long day would
have been re-posted once for nothing).

Pins: one per item, plus the audience check (`audienceAllows` replaces the
bare-id test in the planted-button pin). Probe: the A2 walk (fourteen
probes) — audiences on a button and a target with numeric ids, the toolbar
and its three boxes, the ready check, the strike words in the timeline, the
completion scroll read back through its weave, the registration line, the
next-steps line, the stalled target, the chronicle and the nudge from the
ticks, run twice to prove once. The fake builder learned
`setChannelTypes` (the check report's pickers had been failing silently in
the fake) and fake interactions carry an `id` (the DC form keys its draft
by it). `/gm scroll` joined OPEN_ON_PURPOSE in the GM-gate walk — its window
opens before any await by design — with a new probe that its submit refuses
a plain player. 1112 assertions, 135 probes.

## 10m · Forms on every fight button, NPC turns by button, targets with hit points (2026-10-14, build A1)

T's evening of planning (19:01–19:28) produced a list of twenty; A1 is the
fight and target half, A2 the reports, tools and chronicle, B `/gm undo`.
Every write waited for "Build all" (19:28).

**The forms.** `pendingFightRp` (token → `{at, kind, …payload}`, pruned at
fifteen minutes) holds what a press decided, because an NPC fighter id
(`npc:Name`) does not fit a customId; `fightRpModal(token, {title, claim,
what})` builds the modal (`frp:<token>`; fields `action` Short 200 and
`speech` Paragraph 500, both optional; `claim` first for a feint; `what`
alone for Resolve); `openFightRp(interaction, kind, payload, opts)` stashes
and shows; `rpWords(interaction)` shapes the submit (`*action*` /
`“speech”`); `withWords(lines, flavour)` slips `_flavour_` after a runner's
header; `forcedOf(forced, key)` reads a forced field. The button lane
gates lightly (fight active; attack: your turn and phase attack; defence:
phase defend and you are the target; maintain: your turn and holding;
escape: held) and opens the form; `fatk:` with one foe standing goes
through the branch with `fromButton: true`, which opens the form instead of
the old "say who you are attacking" refusal, with several foes the picker
(`fighttarget:<encodeURIComponent(actorId)>:…`, the actor encoded since an
NPC's id carries a colon) and a pick with no flavour opens the form; the
`frp:` modal lane dispatches by kind to `handleFight` with `forced.flavour`
(and `targetId`, `npc`, `mode`, `feintText`), or to `runFightMaintain(
interaction, {flavour})` / `runFightRelease({…, flavour})`. Every branch
reads `forcedOf(forced, 'flavour')` before the option; Insight,
GrappleSave, Escape, Maintain and Release gained a `flavour` and show it;
the resolve branch splices `_what_` before the `🎯` hand-over line. The
old `grpfree` body (its own release) is gone: the press opens the form and
the one release path runs it, now logging to the quest.

**NPC turns.** `fightAnswerRows(kind, {forNpc, held, auto})`: for an NPC
it returns five `fnatk:<stat>` / `fndef:<stat>` 🎭 buttons unless the bot
is piloting (`auto`); the announcer gives an NPC's turn `atk` rows, the
three defence-prompt sites pass `auto`. The lane GM-gates them and walks
the same path with `forced.npc`. The picker's follow-up for a player used
to post without the defence buttons — fixed on the way.

**HP line and conditions.** `fightHpLine` lists every standing fighter's
HP (an NPC's only when `npcStatsVisible`), appended to the turn line
before the state line. Conditions live in `effect_state[fid].conditions`
`[{text, turns|null}]`: `/gm override condition user:|npc: text: [turns:]
[clear:]` (`gmCondition`), shown by `fighterStateLine`, ticked by
`tickConditions` when the fighter's turn is announced, lifted at 0 with
"🕒 X lifts from Y". Eight per fighter, text ≤60.

**Targets.** `hp` / `hp_left` columns; `createTarget(interaction, spec)`
is the one maker, used by the slash path and by `finishTargetWrite` (the
`write:true` box: `tgtwrite:<token>`, fields scene/success/fail, the rest
of the command stashed under the token); `woundTarget` takes one off and
re-edits the live card (`❤️ **N of M** left`), settling at 0;
`retireTarget` strikes through "retired by the GM"; `/target list` carries
`tgtretire:<message_id>` buttons; with `hp` and a DC the strike path
settles itself (pass → wound, fail → repost, no prompt); with `hp` and no
DC the verdict's pass wounds and only the last one beats.

**Found on the way.** Sixteen double-quoted `ALTER TABLE` lines sat above
the CREATE of their own tables; eight of those columns are not in the
CREATEs (`guild_config.lrest_*`/`srest_*`, `fights.rr_state`/`log_state`),
so a fresh database never had them and the first resolved exchange died in
`bumpFightLog` — the fight walk had never resolved one. Moved below the
last CREATE; verify's phantom pin and the probe's ALTER census read both
quote styles now.

Probe: the fight walk is a sequence — press, read the modal id back,
submit with words, check the words on the card and the buttons that
follow — for attack, defence, Resolve (the GM's words above the hand-over;
every fake member is an admin, so a "player's" press opens the form too),
feint (U1 given WIS 5 for the bar), grapple and Save, the three hold
refusals, a three-fighter picker-then-form, the NPC defence by 🎭 button,
the NPC attack by 🎭 button, conditions set/refused/ticked/cleared with the
HP line, hp targets with and without a DC, the retire button, the write
box. 1097 assertions, 120 probes.

## 10l · Update forums, dated threads, and the books re-laid as journeys (2026-10-11)

T: gm-quest-log is for quests, not for the bot's news; make the bot its own
forums, one dated thread per update, the back-catalogue too, and clear the
old posts. Then: plan the books by what a player and a GM actually do, in
order, with less empty space. Built after a "Build" on the full plan.

**Three forums, made on boot from SETUP_PLAN:** `updates` (open —
What's new for players), `gm-updates` (GM — What's new for GMs, and Deploy
mend), `gm-digest` (GM — the weekly digest, one thread per week). Config
columns `updates_forum`, `gm_updates_forum`, `gm_digest_forum`,
`updates_seeded_at`. Every post is a thread made by
`postDatedThread(client, forumId, kind, ms, lines)`, titled
`dateLine(ms) · kind`; the date line is T's spec, ISO weeks Monday-first
(week 53 when the year has one), calendar date in Europe/London:
`[11/10/2026] [WEEK 41] Sunday 11th of October 2026 · What's new`. Helpers
sit beside CHANGELOG: BOT_TZ, localDateParts (Intl parts), isoWeek,
ordinalDay, dateLine, mondayOf. `announceChangelog` posts oldest-first; on
the first boot with the forums (`!updates_seeded_at`) it seeds the whole
CHANGELOG, GM lines to gm-updates and player lines to updates, and
bootMend runs `sweepOldUpdatePosts` first — the bot's own What's new /
Deploy mend / Weekly digest posts in gm-quest-log and player-pdf, header-
matched, paged ten by a hundred, paced 1200 ms — and reports the count in
that boot's Deploy mend thread. Silent when a forum is missing: no
fallback to the old channels, by design. The digest in questTick is gated
on `gm_digest_forum` and titled by `mondayOf(now)`. Target-secret verdicts
go to the audit's `checks` shelf. Help and CHANGELOG say all of this.

**Also in the same build:** `summonSpec` clones an NPC of the name as temps
when the library has no such monster (Knightfall had no route at all);
`KNIGHTFALL_ONLY = ['duel','deception']` so `/standing` registers on 5e;
`/npc give|take|npclore` and `/config` gated; `/npc sheet` masks stats for
players unless npcstats is on; handleCheck's GM gate moved to the top; the
`/npc hero` stat path set `class: 'Hero'` (clobbering the class) — now the
flag; the `/char signature` refusal named a route that no longer exists.
Probe: strict fake interaction (a second reply/defer/update throws
InteractionAlreadyReplied, so a double ack is a failure), `messages.fetch`
history, ticks captured for the whole run, forum seeding and sweep walked
with a third boot.

**The books, re-laid.** make_pdfs.py no longer holds one flat CONTENT
list. `PARTS` bundles every item by subject (start, roll, roll-kf, roll2,
char, sheet, hp, fight, gmfight, quest, gmquest, standing, activities,
gmactivities, fallen, reference, reference-kf, feedback, setup, gmroll,
gmchar, gmhp, npcs, weapons, scrolls, keeping, rules5e, library5e);
`BOOKS` is the journey per edition — chapter title and the parts it binds,
in reading order — and `PART_SYSTEM` marks the Knightfall-only and 5e-only
parts. The player's journey: Start Here · Rolling Dice · [The Rules of 5e]
· Making Your Character · Your Sheet and Your Thread · HP, Healing and
Rest · Fighting · Quests · Standing · Activities and Quizzes · The Fallen ·
Reference. The GM's: Start Here · Setting Up · Rolling Dice (+ the GM's) ·
[The Rules of 5e] · Characters and Approvals · HP, Healing and Rest · NPCs
(+ The Library on 5e) · Weapons · Running Fights · Quests · Standing ·
Activities and Quizzes · Scrolls, the Bot's Voice, and Fixing What Was Said
· Keeping the Server · The Fallen · Reference — inside each chapter the
table's half first, then the GM's. `KEEP['gm']` is None: the GM book is the
whole thing, so Parchment is the same content under another cover (kept
because the bot publishes all eight; retire it only with T). The two
grab-bag blocks ('Config (Admin only)', 39 rows; 'For the GM', 81 rows)
were dealt out row by row. The 5e rules sat under aud gm, so the 5e player
book had none of them — now a shared part. New text: Start Here (how to
read, /help, the updates forum), Your Thread, the player's Quests chapter
(party thread, encounters, campaigns, chronicle and review), Titles &
Associations, Quizzes for players, Temporary NPCs — Enemies for One Fight,
Setting Up (the one-command setup, a table of every channel the plan
makes, mechanics), Updates and the Deploy Mend, Checks and Reports.

**Spacing:** a chapter starts where the last ended unless under a quarter
page remains (`CondPageBreak(doc.height/4)`); a heading needs 92 pt below
it, not the whole block (the old `KeepTogether([h2, block])` was the empty
space); a comment over 100 characters runs full-width under its command
instead of 15 lines in a 58 mm column; a run of spaces in a command may
break at its end. Player book 22 → 19 pages with more in it; GM 60 → 56.

**Stale text found by reading every page:** Hero as a class (three
places), `/gm check run:true` and friends (leaves, not flags), `/config
mechanics heal charges 3`, `/npc say text:`, two commands a row in NPC
Records, positional `/char profile save mysave`, "one run per channel",
"anyone can press", the Core/Knightfall/DnD5e module books that never
existed, What's new "to the GM log", the digest "in gm-quest-log", a
comment that read 'player'. DejaVu has no emoji and Serif lacks even ⚔ ⚖
❤, so every such glyph is stripped at generation (a five-hex `\u1f4aa`
had been printing Greek). The examples book had four temp-NPC rows
outside their tuple (silently dropped) and a `/library summon` that does
not exist on Knightfall.

**Addendum, same evening (T: "why aren't the posts in order"):** Discord
orders a forum by thread creation, never by title, and the seeding boot
had made its Deploy mend before the back-catalogue, so today's mend sat
at the bottom. Three changes: bootMend now runs announceChangelog, then
the digest seeding, then `tidyDatedForum` on both update forums, and
posts the Deploy mend LAST (the day's report tops the day's What's new);
`tidyDatedForum` reads the bot's own dated threads (`DATED_TITLE_RE`),
sorts by (date, What's new before Deploy mend), keeps the longest opening
run already in id order and re-posts the rest in order — content copied
message by message, the old thread deleted — skipping any thread someone
else has written in; `postWeeklyDigest(client, guild)` is the one digest
path, called by the tick weekly and by the first boot with the forum
(`gm_digest_seeded_at`), and a quiet week posts "Nothing is waiting"
rather than nothing. Probe: a misplaced Deploy mend planted before the
seeding boot must come back re-posted on top, gm-updates must read in
date order, gm-digest must hold one thread after the boot and two after
the tick. 1070 assertions, 64 probes.

**The cast (T, 18:05):** every placeholder in the books and in /help is now
one of four: `@Players` for a player slot, `@GMs` for a GM slot or the GM
role, and `@Artorius` / `@Meliora` (Zeus held in reserve) where an example
needs real people — the four two-person commands (`/fight start players:`,
`/fight order sequence:`, `teams:`, `/gm dc targets:`) and the worked
examples. `@a`, `@b`, `@user`, `@player`, `@p`, `@Bo`, `@them`, `@someone`,
`@friend`, `@rival`, `@Role` are gone; four /help lines that had the option
name missing (`merit add @user`) were fixed on the way.

**The enemies (T, 18:12):** every enemy in the books and /help is a
**Hollow** (the common foe) or a **Hollow tank** (the stat-block one that
speaks, rolls, holds a weapon and a class, and is the Hero-NPC example);
**Hollow Lieutenant** is the boss (the full stat block, the Hero-NPC with a
STR signature, the feints, the record with lore and loot); the tank is a
mute elite — hit points and reach, no class, no speech — and no Hollow ever
speaks or holds a knight class: the voice examples (`/npc say`, `AS` in an
activity, "speaks" on the timeline) are Garrick's. Hollow weapons are
Weaponised appendage, Claw and Talon, added to the server weapon list in
the Weapons chapter (NPC weapons sit on the same list). Mysterious
Stranger, not Mystery. /help's `/npc say` line named a `message:` option
that never existed — it is `speech:` / `action:`. The category is Hollows, the quest is Hollow Cave, the encounter scenes
are Hollows on the ridge / Ridge hollows. Friendly NPCs keep their names:
Garrick (now a Vendor, with Ally as his second tag) and Mystery Stranger
(was Mystery Figure). The 5e Library rows keep Goblin and Orc on purpose —
they are real SRD entries `/library srd` loads. Zeus joins the three
list-shaped fight rows and the group-check example. The 5e example
character is Artorius.

**What's new, in detail (T, 2026-10-12, 01:22, "clean slate"):** a GM
changelog entry is `{ line, detail }` — the line is the bullet in the
thread's starter message (what the forum card previews), the detail goes
beneath as `**In detail**`: the bullet again, then the paragraph as a
quote (`> `), packed so no block splits across a message
(`postChangelogDetail`). Player entries stay plain lines. All 25 GM items
back to 25/09 carry detail, written from the HANDOFF notes and checked
against the code (the roster picker's hundred and fifteen-minute draft,
the encounter add rules, the five-minute Reopen, the six quiet hours, the
red roster mark). A 2026-10-12 entry announces the shape. The one-time
re-seed: a boot with `updates_seeded_at` set and `gm_updates_reseeded_at`
unset wipes the bot's What's new threads in gm-updates (`wipeGmWhatsNew`,
active and archived — `datedThreadsOf` reads both now, for the tidy too),
calls `announceChangelog(client, guild, { gmAll: true })` which posts every
GM entry again oldest-first while the players' forum still gets only the
unseen, then sets the marker — after, so a boot that dies midway tries
again. The tidy pass then moves the three Deploy mends of 11/10 back below
the 11/10 What's new (re-posting the 12/10 one with them, by the suffix
rule), and today's mend goes up last. Tidy now deletes before it
re-creates, so a thread that will not go is reported, never doubled.
Probe: a fourth boot with two old-shape threads planted (one archived)
must come back with every What's new carrying In detail, the old ones
gone, the catalogue in order, the players' forum untouched. 1072
assertions, 68 probes.

**Natural 20 / natural 1 on every DC check (T, 2026-10-12, 17:25):**
`dcVerdict(nat, sides, total, dc)` is the one verdict — a d20's 20 passes
and 1 fails whatever the total, else total against DC, null with no DC —
read by rollDcCheck (`/gm dc`, planted stat buttons), the planted dice
button, the group check (which had judged on the total alone) and the
target strike. A target struck with a 20 is settled on the spot by
`settleTarget` (dead, button retired, quest log told) and a 1 holds, with
no GM prompt; anything else asks, with the buttons renamed earlier that
hour to **The player passes the check** / **The player fails the check**.
RULES gained `check-nat`, pinned to all four call sites. Probe: three
planted targets struck with Math.random forced to a 20, a 1 and an 11.
Changelog 2026-10-12 carries it for GMs and players. 1073 assertions, 71
probes.

**Twenty meets twenty (T, 2026-10-12, 17:36):** a natural 20 attack against
a natural 20 defence now lands whatever the totals — `clash` in the
Knightfall damage model, hit forced, the ladder paying the attacking 20's
+1 (so 2) — and the defender still banks the riposte. The auto fight had
been withholding that riposte on a mutual 20 (`d.nat === 20 && a.nat !==
20`) while the manual fight paid it; both pay it now, and verify pins
both sites. The manual card and the auto round say "Twenty meets
twenty!". The harness has the three new cases (lower attack lands for 2,
higher attack the same, a 19 against a defending 20 still parried). RULES
`defence-nat20` reworded; the books' damage table has the row. 1076
assertions.

**`/char set value:` autocompletes by field (T, 2026-10-12, 17:49):** the
value option was a bare text box whatever the field, so an emoji field had
nothing to pick. The autocomplete branch reads the chosen `field` from the
same interaction and answers with the orders, the classes, the server
weapon list (free text kept as the first choice), or the weapon emojis —
`WEAPON_EMOJI_CHOICES`, one frozen list now shared by the three pickers
that each carried a copy — plus the guild's custom emojis as `<:name:id>`;
a stat field echoes a typed number. Probed for all five field kinds. 72
probes.

**Lists everywhere (T, 2026-10-12, 17:54: "the dropdown must work for
everything that needs it"):** of 134 free-text string options, 27 had a
known set behind them and no list. All flagged `setAutocomplete(true)`
and answered at the top of the autocomplete lane by small shared helpers:
`acShape(names, {free, label})` (dedupe, filter, typed text first when a
new name is allowed) and `acLastOf(pool)` (comma lists: complete the last
item, keep the rest). Covered: `/activity set name|scene|value`,
`/char profile save|load slotname`, `/char weapon add|stats atk|def`,
`/char weaponemoji custom`, `/char tag custom emoji`, `/dnd create
saves|skills`, `/spell cast name` / `prepare add|drop`, `/standing rank
add name`, `title grant|revoke title`, `association add|remove group`
(revoke/remove read the subject from `user:`/`npc:` on the same
interaction), `/quest run complete title`, `/encounter end title`,
`/encounter preset save name|npcs`, `/config mechanics rest|autorest
hp|rerolls|heal`, `/gm search name`, `/gm backup auto channel`. The 107
left are prose, dice, mentions or new names by design. verify's
`autocomplete-unanswered` keeps every flag answered; the probe fires
thirteen with content. One standing warning cleared on the way (the
autocomplete lane now compares `/config`'s mechanics group) — 14 left.
73 probes.

**Recipe:** the re-lay was done by a script (relay_books.py, scratch) that
takes every original item and row by AST span and asserts each is used
exactly once or dropped with a written reason — 445 items whole, 156 rows
re-dealt, 29 items and 22 rows dropped. The docs scanner passed before and
after.

**Every NPC page twice (T, 2026-10-13, 19:15, screenshot):** the ready
handler had fired its five reshapes in parallel (`runRenameMigration`,
`npcThreadMigration`, `forumSetupMigration`, `bootMend`,
`charThreadMigration`), two of which write the NPC forum, and
`mirrorNpcSheet` trusted only its `npc_pages` row — so a row that was
missing or pointed at an unfetchable thread meant a fresh thread per
caller, and the boot made every page twice at the same minute. Three
guards, all pinned: the ready handler awaits the five in order inside
`client.mendDone`; `mirrorNpcSheet` is a per-`${gid}\0${name}` promise
lock over `mirrorNpcSheetNow` (a second caller in flight shares the first's
promise); and before creating, `mirrorNpcSheetNow` adopts the oldest
bot-owned thread with the exact name (`botThreadsNamed(client, forum)` —
active and archived, lowercase name → threads) and re-points the row. The
mend then runs `dedupeNpcPages(client, gid)` after the page loop: for each
NPC with two or more same-name bot threads it keeps the recorded one (else
the oldest), re-points the row, and deletes the rest unless someone other
than the bot has written in them — `N duplicate NPC page(s) removed` /
`duplicate NPC page left in place: name (someone wrote in the copy)` in
the Deploy mend. Probe: two `/npc manage sync` fired at once with no row
make one thread; a deleted row is re-adopted by name; three planted
copies (one archived, one with a GM's message) come back as one page plus
the written-in copy, both reported. Each probe was shown to fail with its
guard removed.

**Edit (DDice) on NPC speech (T, 19:17, "unable to"):** `ownWebhookFor`
only matched a stored `npc_webhooks` row for the host channel, so a line
said through a hook the table had forgotten (`cleanwebhooks` deletes
every non-shared row, a backup restore, a thread whose `parent` was not
cached so `webhookHost` returned null) was refused as "not mine" though
the hook was the bot's. `ownWebhookForAsync(client, gid, channel,
webhookId)` — used by both `openBotEdit` and `saveBotEdit` — tries the row,
then fetches the host (by `parentId` for a thread) and its webhooks and
accepts `h.id === webhookId && h.owner.id === bot && h.token`, storing it
as `\0hook:<id>` so the next edit is a row hit. A webhook message whose
hook is neither stored nor on the channel gets the honest answer: said
through a webhook the bot no longer holds, Discord lets nobody edit it,
delete and `/npc say` again. `openBotEdit` fetches the channel by
`channelId` when `interaction.channel` is null. Books and /help carry the
note. Probe: a forgotten hook opens the modal and the edit lands through
the remembered hook; another app's hook and a vanished hook are refused
with the remedy and nothing stored. CHANGELOG 2026-10-13 carries both for
GMs. 1079 assertions, 80 probes.

**`/edit` (T, 20:03–20:14):** T had been looking for Discord's own Edit on
an NPC line (there is none on a message you did not write); Apps → Edit
(DDice) works but is three taps on a phone, and a reply-triggered route
cannot be private (an ephemeral message only answers a press or a
command), so a reply would have left the table a button to see. `/edit`
is the private route: `handleEdit` reads the last hundred messages of the
channel or thread, keeps the bot's own and webhook lines with text and no
components, newest first, 25 at most, and answers ephemerally with a
`StringSelectMenu` (`editpick`, label `who: text` ≤100, 🎭 for NPC speech,
🎲 for the bot); `pickEditTarget` fetches the chosen message and calls
`openEditModal(interaction, msg, channel)` — the refusal chain and modal
lifted out of `openBotEdit`, which now only reads `targetMessage` and
delegates, so the context menu, the dropdown and `link:` (a message link
or id; another server's link refused) open the one `botedit:` modal and
the one `saveBotEdit` answers all three. A save whose modal came off the
dropdown (`interaction.isFromMessage()`) updates that ephemeral message to
"✅ Edited." instead of replying. The GM refusal is one constant
(`EDIT_GM_ONLY`) across the four gates. Twenty-four commands now; the
count pin says so. Probe: the list holds the bot and NPC lines, not a
player's nor a card with buttons, in id order; a pick opens the modal; a
save from the dropdown edits the line and swaps the dropdown for the
receipt; `link:` opens the modal directly and refuses a foreign server.
Books (GM chapter, GM examples) and /help carry it; the 2026-10-13
CHANGELOG entry absorbed it because T had not pushed the morning build —
hence the new house rule in §4. 1086 assertions, 85 probes.

**`/target` reworked (T, 20:31–20:38, four asks and a fifth):** a d20 by
default, every stat a button when none is named, an action/speech form on
every press, a fail brings the card back, and no DC means the GM calls
each blow (already so; now the card says it). The card is built by
`targetHead(t)` + `targetButtons(t)` (`postTargetCard`): `dice:` → one
`tgtatk` button; `stat:x` → `tgtatk:x` 🎲; a stat → `tgtatk:<stat>`; nothing
→ five `tgtatk:<stat>` buttons (`TARGET_STATS`). The press handler
(`tgtatk` or `tgtatk:*`) validates and opens a modal
`tgtrp:<message_id>:<stat|->` with `action` (Short, 200) and `speech`
(Paragraph, 500), both optional; the modal lane routes `tgtrp:` to
`strikeTarget(interaction, msgId, pick)`, the old press body moved there —
the stat pressed wins over the row's, a blank form is a plain swing, the
card shows `*action*` and `“speech”` above the roll line. `temp_targets`
gained `card_id` (the card now carrying the buttons) and `reason` (ALTERs
in the migration block, after the last CREATE); the row stays keyed by the
first card's id, `targetByCard(gid, cardId)` finds it from either, the
verdict buttons and the modal carry the stable id, `settleTarget` strikes
through the live card. `repostTarget(client, gid, t)` posts a fresh card,
moves `card_id`, and strips the old card's buttons with "↓ still stands —
continues below"; called on the GM's fail verdict and on a natural 1.
Probe: the form carries the words; nat 20 beats; nat 1 fails and re-posts
(new card has the button, old has none); the GM's fail re-posts and the
next swing lands on the new card with hits carried; a bare `/target
create` is a d20 with the five buttons and no DC; a stat press says "with
DEX" and asks; dice and flat targets get their one button. Pins updated
(the verdict id and settle call use `t.message_id`) and three added. Help,
both books (player Targets section, GM row, GM example) and the 13/10
entry (GM detail + a player line) updated. Found on the way: `/char
create` declared a `temp:` option nothing read (a stray of `/npc
create`'s); removed in the next build. 1089 assertions, 91 probes.

**`/target`, second pass (T, 21:11–21:33, planned line by line, built on
"Build"):** both verdict buttons open a *What happens?* form (`tgtnar:<id>:<1|0>`,
one Paragraph field `what`, optional, ≤1000) prefilled with
`success_text` / `fail_text` — two new columns set from `success_flavour:`
/ `fail_flavour:` on create — and `settleTargetVerdict(interaction, msgId,
fell)` does what the `tgtdie` press used to: the prompt is updated with the
verdict line and `*what*` beneath (`interaction.update` on the
from-message modal; a reply if that fails), the quest log gets the words,
a pass settles, a fail reposts. A natural 20 or 1 posts the matching
flavour on its own, since no form opens for it. Wording, T's: with a DC
the strike card says **The roll succeeds** / **The roll fails** (was
"telling blow" / "glances off"); naturals say **Roll critically succeeds**
/ **Roll critically fails**; verdicts **The player passes the check — Roll
succeeds** / **fails the check — Roll fails**; the prompt carries
`(swing N)`. `secret:` targets post `✅ **Roll succeeds.**` / `❌ **Roll
fails.**` + the words into the target's channel, since the prompt lives
in the checks shelf. `stat:` is now a free-text list with autocomplete
(`acLastOf(TARGET_STAT_CHOICES)`, Flat d20 first then the five);
`parseTargetStats` accepts labels, keys and full names, returns `[]` for
nothing and `null` for a stranger (refused with the list); the row stores
`x,str,dex`; `targetStatList(t)` is the list or all five; the card shows
one button per listed stat in the order typed (a single stat keeps the
long "Attack X — STR" label, several the short `💪 STR` style, Flat d20
`🎲`); the strike honours the pressed stat only if the card offers it. The
old `Flat d20` choice value `x` is kept as the flat token. `reposts`
column: `repostTarget` bumps it and the fresh card carries
`🔁 **Reposted N×** — M swings so far`. `targetById` and the two shared
refusals (`TARGET_GONE`, `targetFallen`) hoisted so the habits scanner
stays at eleven. Probe: the full walk — form words, nat 20 with flavour,
nat 1 with flavour and counter, the prompt naming the swing, a GM fail
with a prefilled form sent as is, the next swing on the new card, a GM
pass with the form cleared, the bare card, a `Flat d20, STR, dex` card
with three buttons in order and the flat swing, the autocomplete, the
refusal, dice, and a secret target whose words reach the players. The
fake modal now records prefilled values (`modalFields`). 1090 assertions,
98 probes.

**What's new grows (T, 22:28, screenshot: the 22:03 boot posted a Deploy
mend and no What's new):** `announceChangelog` announces a key once
(`changelog_seen`), so a second push on the same day — more lines under
the same key, exactly what folding a day's work into one entry produces —
said nothing. The §4 "ask whether pushed" rule only moves the problem; the
bot now handles it. Table `changelog_posted (guild_id, key, audience,
thread_id, lines JSON, at)` — `recordChangelogPost` written by
`postChangelogEntry` (which now takes `gid`) for each thread it makes.
`growChangelog(client, gid, forums)`, run by bootMend after
announceChangelog, walks every entry and audience: the row's thread, or —
no row, thread gone (a tidy re-post, the clean slate) — the thread by its
title via `datedThreadsOf`, its oldest message's `· ` bullets read back as
the record; `added` = current lines not in the record. A grown entry is
deleted and posted again whole through postChangelogEntry (delete before
create, as the tidy rule says; the forum then shows it on top and the
tidy pass keeps the Deploy mend above it); a thread someone else has
written in, or one that will not delete, stays and gets `**Added since
this was posted**` + the bullets + their In detail (GM) and the row is
brought up to date. Notes land in the Deploy mend: "gm-updates: What's
new 13/10 re-posted with 2 new line(s)" / "… gained 1 line(s) beneath —
someone has written in the thread". The 13/10 entry carries its own line,
so the first boot after this deploy re-posts the 13/10 threads with
`/edit`, `/target` and this. Probe: a fifth boot with the newest GM
thread shorn of its last bullet and its row, and the players' thread
shorn of a bullet but holding a GM's reply — the first comes back whole
with the ledger written, the second stays and gains the line beneath, the
Deploy mend names both. 1091 assertions, 101 probes.

**NaN (T, 23:25, screenshot "struck by Elara Haven for NaN") and `d20`
(00:14, "That expression no longer reads"):** `rollDcCheck` computed
`total = result.total + modifier`, and three callers never passed a
modifier — the target strike, the planted `btnchk` press and the group
check — so their totals were NaN: shown in the target prompt, stored in
`group_check_rolls`, and judged by `dcVerdict` as `NaN >= dc` = false, so
every such roll below a natural 20 read as a fail since `/gm dc` gained
`modifier:`. The roll line never showed it because `buildRollLine` reads
`result` and the `modifier ?` suffix is skipped for undefined. Fixed at
the source: `gmMode = 'normal', flat = false, modifier = 0` defaults in
the destructuring. Separately, the three creation checks accept
`\d{0,2}d…` while `parseNotation` demanded `(\d+)d`, so `dice:d20` posted
a card no press could roll; `parseNotation` now reads a missing count as
one die, everywhere notation is rolled. Pinned. Probe: the middling target
now asserts the real total in the prompt and "The roll succeeds" (the
expected total is read from U2's sheet, since the leaf walk changes it);
a `dice:d20` target rolls; a planted stat button says Passed; a group
check stores the total and a pass — all four shown to fail on the unfixed
roller. 1092 assertions, 104 probes.

## 10k · The dead-end pass: eight bugs, a scope scanner, a leaf walk, the re-lay (2026-10-11)

T: clean up, keep auditing, organise. A scope-aware pass over the whole
file, then a generic walk of every registered leaf, found what the
global checks had passed for weeks. All fixed, all now pinned, all now
caught by tooling that runs every time.

**Broken, every time, found by no-undef:** `/gm dc` read `hold`, `one`,
`skipFail` in postDcCheck without being passed them (card posted, then
threw; flavours, sanctions and the hold never saved). `/gm override skip`
called a `hpFloor()` that never existed and `resolveFighter` with the
wrong arity. `/npc temp keep|clear` gated on a `gm` nobody declared.
`/fight end`'s temp sweep read `guild` out of scope (swallowed). The
sheet refresh after every stat edit read `row.message_id` with no `row`
(swallowed; the hourly sweep hid it).

**Broken, found by per-command routing:** the title and association
groups were registered on /char and routed only under /standing — neither
path worked since 2026-08-19; the books said /standing, so they moved
there, with autocomplete for `npc:` and `group:` that never existed.
`/roll save:` and `/roll skill:` sat on `/gm roll`, which ignores them,
while handleRollSlash read them from /roll: the whole 5e check feature
unreachable. `/dnd condition npc:` autocomplete had no branch.

**Broken, found by the leaf walk:** `/npc reroll`, `/npc manage sync`,
`/npc manage create5e` lived in handlePr but only say|roll were routed
there — silent timeouts. `/npc temp list` called `.includes` on a Set.
Four migrations (weapon emoji flags, is_hero on both tables) ran ABOVE
their CREATE TABLE: fresh installs never got the columns, so /char hero,
/npc hero and every weapon-emoji write threw 'no such column'. (Live
databases had them, which is why T never saw it.)

**The temp-NPC sweep was dead three ways:** archiveFight's sweep ran
before the row went idle, so everyone in the fight counted as still
fighting; /fight end's sweep read `guild`; and no other ending swept at
all. Now `standDownFight(gid, cid, client, fields)` is the one way a
fight goes idle — six endings, one helper: idle + carried state cleared,
the bound DC check released, then the sweep. Pinned: exactly one
`state: 'idle'` in the file.

**Dead and gone:** quest_counter (a table nothing read), four autorest_*
columns, MSG_NO_ACCESS_FULL, a 50-line choice injector for a /pr command
that stopped existing, `pr_create`, two unreachable handleChar branches,
a `DELETE … name=?` on npc_webhooks (no such column, swallowed, the line
above did the job), the /gm check boolean shim from August, nine unused
locals, stale comments, the CHANGELOG line that still said /config rules.

**Deduped:** openFightTurn() replaces the eight-fold runner preamble;
withNpcStatOptions(s) builds the stat half of /npc create and edit (edit
had grown a 'Siege Knight' ORDER — a class); KNIGHT_ORDER_CHOICES feeds
four pickers; clearQuestEvents(); allChars(); MSG_APPROVALS_UNREACHABLE.

**Tooling:** verify.js gained the `scopes` scanner (§3 table). probe.js
gained the leaf walk: the fake REST captures what the ready path
registers, then every subcommand of every command is fired with a dummy
value in every option — a refusal passes, a throw or a silence fails.
The probe guild now sits in the bot's client (so the ready path runs for
it), fake threads are fetchable, Collections have find(), setTimeout is
flattened during the walk. Verify's tree reader follows builder helpers
(`s=>withX(s.setName…)`). 46 probes, 1066 assertions, 0 scopes warnings.

**Harness note:** patching with a greedy regex across parens corrupted
the file once this session (30 lines of handleConfig collapsed into one;
restored from the pristine copy by line). Keep the pristine copy before
a scripted patch, diff hunk sizes after, and never match `)*` greedily.

## 10j · Encounters: picked party, own thread, no Join (2026-10-08)

T, on seeing that an encounter ran wherever it was called: open it in the
instances forum, no Join button, GM seats by hand, and the players listed
while the GM sets it up.

`/encounter start name: [merits:] [campaign:] [preset:]` — the `players:`
option is gone. The reply is a private picker: `encounterRosterMenus()`
lists every living character as select options (label = display name,
description = HP · free / on #012 / resting / in a fight), up to four
lists of 25 (Discord: five rows, the fifth is the buttons), plus
**Open the encounter** / Cancel. The draft waits in `pendingEncounters`
(nonce-keyed, 15 min). `encpick:<key>:<i>` ticks a list (the headline
updates, the lists stay); `encgo:<key>` calls `openEncounter()`, which
creates the row, seats the party, and goes through the SAME
`openRunThread()` as a quest launch — now encounter-aware: thread named
`🎯 #013-Name`, starter worded as an encounter, the party pulled in
by mention. The card (merits, campaign, summoned monsters) is posted in
the thread; one pointer line lands where the command was run. No forum
set → runs where it was called, as before, and the GM is told why.
`encno:` cancels; nobody ticked refuses the press.

No `encjoin`/`encleave` anywhere. `/encounter add user:` and
`/encounter remove user:` (GM) resolve the encounter through
`encounterHere(gid, cid)`: the one running in this channel/thread, else
the only live (not winding-down) one, else the only active one; two and
none here refuses with `encounterNoneHere()` naming the ambiguity.
`encounterRoomSay()` speaks in the room: from inside it is the reply
itself, from elsewhere it lands in the room and the GM gets a private
line. `/encounter end` resolves the same way.

RULES gained `encounter-seats`; CHANGELOG 2026-10-08 (first boot posts
it). Books: the GM table now carries the whole /encounter family and a
/campaign row it never had; examples updated.

Probe: the fake forum `FORUM1` (type 15) is set as quest_instance_forum
before the encounter walk; `openEncounter()` helper in the probe drives
start → tick → press and returns the thread. Fake threads are now
registered in `channelsById` so `client.channels.fetch(threadId)` finds
them — before this, anything sent to a fetched thread was silently
dropped in the probe (a fidelity hole; real Discord never had it).
Walk is 44 probes; verify 1066.

Tool note for the next session: the harness converts `\uXXXX` in tool
input to the real character. index.js keeps four-hex escapes in strings,
so anchors on such lines must be rebuilt from chr(92) (see the esc()
trick in this session's patch script); `\u{...}` survives untouched.

## 10i · Final audit before the push (2026-09-29)

1060 assertions, 36 probes, 22 warnings — the three new ones since the
last push are two 5/5-row modals (the create-quest and feint modals,
full by design) and one async-no-await on renderDuel, pre-existing and
harmless. Cross-checked the batch's invariants by reading: the Reopen
snapshot stores the PAID party (party ∪ departed); addMerits accepts a
negative delta and books it as 'lost', so a reversal is visible; the
rehearsal proxy strips `ephemeral` before thread.send and its dummy is a
temp, so `/fight end` sweeps it; the usage bump is inside a try so it can
never break dispatch; changelog and digest write their seen-markers
BEFORE posting, so a crash mid-post cannot cause a double post next boot.
Baseline re-saved.

THIS PUSH CARRIES (held since 09-28): winding-down departed/exemption/
quarter-hour pause; Edit (DDice) incl. NPC speech; the final word at
archive; the clock on the record; Reopen; /gm check stalled|usage|
rehearse; encounter presets; the weekly digest; the changelog and deploy
report; /help rules; the upsertNpc insert fix (summon temp:true finally
works); the examples book's new GM sections.

After deploy: the first boot posts 'What's new' and a 'Deploy mend' line
to gm-quest-log. Summoned monsters that became permanent under the old
bug are still in the roster: `/npc delete` them by hand.

## 10h · Five more: changelog, deploy report, usage, rehearsal, rules (2026-09-29, NOT pushed)

Built in the order 4, 1, 5, 3, 2.

4. bootMend posts its mend summary to gm-quest-log ('Deploy mend — …').
1. CHANGELOG is data in the source (key, gm[], player[]); on boot,
entries newer than guild_config.changelog_seen post to the GM log and
the player docs channel. Every feature adds its line as it is built.
5. command_uses counts every chat command (group/leaf) on dispatch;
`/gm check usage` reports sixty days quietest-first and names anything
unused. REPORT ONLY — T was explicit; pinned that no delete path exists.
3. `/gm check rehearse` opens a private thread, seats the GM's own
character against a temp 'Sparring Dummy', and starts the fight through
handleFight with forced players/npcs (start now honours forced), auto
NPC on, via a proxy interaction that replies into the thread.
2. RULES: a table of eleven rule lines in player words; constants
(QUARTER_MS, ENCOUNTER_IDLE_MS) are read live. Printed by `/help
category:rules` — it first went under /config, which is ManageGuild-only
and so invisible to players; moved. HONEST SCOPE: the resolvers were NOT
refactored to read from RULES; instead verify.js pins each rule line to
the code that enforces it (attack-nat1 → fumble text, grapple-hold → the
three >= / > comparisons, one-quest → the two COALESCE clauses, pause/
idle → the constants), so a rule cannot change on one side only.

/gm budget: two new check leaves pushed it to 6256; tightened six
descriptions to 6175. 36 probes. Held.

## 10g · Five improvements, and the August bug they exposed (2026-09-29, NOT pushed)

T asked for all five suggestions.

1. **Reopen.** Completion stores a snapshot (party, merits, title, was-
winding, elapsed) and the completion card carries ↩️ Reopen for five
minutes: merits reversed, this run's titles revoked, status back to
active + winding_down so the party is free while the GM fixes it;
audited. The tale and review button stand — a second completion rewrites
the tale in place.
2. **/gm check stalled** — winding-down runs, quiet encounters, staged
parties never launched, campaigns idle a month, reviews this week.
3. **Encounter presets** — encounter_presets table; `preset save|list|
remove`; `start preset:` carries merits and summons `npcs:` ("Goblin x3,
Orc") as temps via summonSpec, the library summon's shape.
4. **Weekly digest** — stalledReport posted to gm-quest-log every seven
days (guild_config.gm_digest_at), GM roles pinged, silent when empty.
5. **Examples book** — GM sections for encounters, campaigns, wrapping up
(winddown, complete, Reopen, archive, stalled) and Edit (DDice).

THE WALK FOUND A SHIPPED BUG FROM AUGUST: upsertNpc on a NEW row wrote
only the base columns and dropped every other field — is_temp, max_hp,
AC, attack, damage. So `/library summon temp:true` has never made a temp
NPC (every summoned monster became a permanent roster entry with a forum
page) and lost its 5e block; `/npc create temp:true` only worked because
it calls upsertNpc twice. Fixed at the root: the insert now applies the
remaining fields. Pinned. 34 probes. Held.

## 10f · The clock on the record (2026-09-29, NOT pushed)

T asked whether the hourly quest time is logged for archival. It was, in
three places — recap/remind events on the timeline, the machine record
in gm-quest-log at completion, and elapsed_ms on the row — but
renderQuest never SHOWED it, so `/quest show` on an archived run had no
duration. Now: 'Ran for 6h 32m' on a finished run, 'Running for …' on a
live one, beside the final word. Pinned. Held.

## 10e · The final word at archive (2026-09-29, NOT pushed)

T wanted a GM-written summary before the final close-out. `/quest
archive number: [summary:]`: blank opens a modal (`questarch:<n>`) that
replays the archive with the text via forced {summary, skipSummary}.
Stored in quests.archive_summary with archived_at; logged as a note;
posted to the run's thread and gm-quest-log; shown on renderQuest as
'The final word'; the campaign card marks archived entries.

IMPORTANT DESIGN POINT: archive previously REFUSED completed quests. It
now shelves them, but keeps status='completed' — getPlayerCompletedQuests
and the merit/renown records read that status, and flipping it to
'archived' would have erased quests from every player's history. Open
quests are retired to 'archived' as before. Walked (29 probes). Held.

## 10d · Edit (DDice) reaches NPC speech (2026-09-29, NOT pushed)

T: how to edit what an NPC said. /npc say posts through a webhook the bot
owns, whose id and token are stored per host channel (npc_webhooks). So
a webhook message is 'ours' when its webhookId matches a stored hook —
`ownWebhookFor(gid, channel, webhookId)` builds a WebhookClient only on a
match, never for anyone else's hook. Open accepts such messages; save
routes through `hook.editMessage(id, { content, threadId })` (threads
need the threadId; webhook content caps at 2000). The 10b 'out of scope'
note is withdrawn. Walked: NPC speech opens and saves. 27 probes. Held.

## 10c · A lost edit, and a staging rule (2026-09-28)

While adding the Edit (DDice) row I found the books still described the
OLD /dd (`as:` voice, single channel). The 09-13 row edit was lost when
the sandbox reset on 09-25: the workspace was rebuilt from
/mnt/user-data/outputs, and make_pdfs.py had not been staged there since
before 09-13 (T's preference is not to ATTACH build files, and I had read
that as not staging them either). Re-applied. Rule from here: every file
I edit is copied to outputs as staging — the preference governs what is
attached in the reply, not what is kept safe.

## 10b · Edit (DDice) — a message context menu (2026-09-28, NOT pushed)

T asked for GMs to fix spelling in messages the bot sent. Built as a
MESSAGE CONTEXT-MENU command (ContextMenuCommandBuilder, type Message):
long-press → Apps → Edit (DDice). GM only; the bot's own messages only
(webhook NPC speech is a different mechanism, out of scope); a message
carrying buttons is refused, since its text is bot-managed. The modal
opens prefilled (TextInput.setValue, up to 4000), save edits in place,
and the roll-audit records before → after.

Both harnesses had to learn the builder: verify's stub gained
ContextMenuCommandBuilder/ApplicationCommandType and the wiring scan
looks context-menu names up separately; the probe's fake gained the
builder, isMessageContextMenuCommand, targetMessage and
TextInput.setValue. The walk found the last of those: the prefill threw
on the fake and my detector said SILENT before THREW, so detectors now
report a throw first. 25 probes. Held in the workspace.

## 10a · Winding down, finished properly (2026-09-28, NOT pushed)

T's screenshot: a GM kicked two players from a winding-down run so they
could join a new quest, and asked whether they could still be paid at
completion. Three changes, planned then built.

1. A kick from a run that is winding down marks the member 'departed'
rather than removing them; completion pays and chronicles party ∪
departed. questBusyUsers reads 'party' only, so the departed are free to
rest. /quest roster lists them under 'Departed — still paid'. A kick from
a LIVE run remains a real removal.
2. questAlreadyOn ignores winding-down runs, so a winding-down seat no
longer blocks another quest — removing the reason for the kick.
3. A pause rounds elapsed_ms UP to the quarter-hour (QUARTER_MS).
Completion still reports what the clock holds.

For the two already kicked from Sirens Redoubt (rows deleted by the old
kick): `/instance add` them back before completing; with (2) live there
is no clash prompt, and they are paid with everyone else. Walked under
the harness (23 probes). Held in the workspace at T's request.

## 9z · The empty room list (2026-09-25, live)

T: `/feedback send room:` listed nothing. Reproduced under the harness
first (an autocomplete probe, now permanent), THEN found: an older
branch for `/feedback category remove name:` was guarded on the COMMAND
ALONE — `if (commandName === 'feedback')` — so it claimed every /feedback
autocomplete and answered `room:` with the custom rooms only, of which T
has none. My new branch sat below it and never ran. Narrowed to the
option it was written for (`name`), and the room list now renders room
NAMES (feedbackTypes returns {name, about} objects; String() would have
printed [object Object]).

Pinned as a rule with teeth: no autocomplete branch may be guarded on a
command alone — the pin scans the autocomplete block, bounded at the
chat-command router (my first cut scanned too far and flagged the
router itself). 21 probes.

## 9y · /feedback send room: (2026-09-25)

T's screenshot: typing `/feedback send quest:` showed no rooms, only an
empty quest list. Nothing was broken — the rooms menu is the REPLY to a
bare `/feedback send` — but the option field looked like where rooms
should be, which is a fair expectation. Added `room:` with autocomplete
of the rooms; naming one skips the menu and opens the same modal the
picker does (`fbm:<room>:<quest>`), a wrong name refuses and points at
the menu. The quest list was also empty for T because it showed only
runs the user was ON; it now includes runs they RAN, since a GM reviewing
their own session is as valid as a player. Walked under the harness (20
probes). Books and help updated.

## 9x · The boot mender builds missing channels (2026-09-25)

T asked whether the campaigns forum would appear by itself. It would
not have: bootMend ran mendEverything, which filled threads, pages and
cards but never created a plan CHANNEL — only `/gm check build` did, and
even `/gm check run` merely said 'not set; /config channels X first'. That
contradicted the 09-20 promise that an update brings its own channels.

mendEverything now walks SETUP_PLAN and, for any entry with NO config,
calls setupOneChannel — adopt by name if a channel already exists, create
in the right category if not. Configured entries are never touched, so
the never-move guarantee stands (pinned: the mender body still contains
no setName/setParent/setPosition/setConfig; setupOneChannel owns those).
Categories are looked up, never created — an un-set-up server has none,
and bootMend skips those anyway. Config is re-read after building so the
campaign cards find the forum in the same boot. Pinned.

## 9w · The seat override (2026-09-25)

T: a GM's explicit add should be able to override one-quest-at-a-time,
with a double confirm so it cannot be a mistake. On a clash, approve now
replies with the clash named and two buttons — 'Seat them anyway'
(danger) and Cancel — instead of a flat refusal. The press replays the
same approve with `forced.overrideSeat`, so spin-off, staging and
announcements all happen as normal, and the roll-audit records who
overrode whom onto what. /instance add inherits it, being approve by
another name.

Caught before shipping, by re-reading against the 09-12 lesson: my first
cut called update() on the prompt and THEN handed to approve, whose bare
interaction.reply would have thrown on the second acknowledgement.
Removed; walked under the harness (prompt, press, row present). 19
probes.

## 9v · Encounters and campaigns (2026-09-24)

Planned first, built to T's decisions: encounters do NOT count toward one
quest at a time; an idle encounter is never ended for the GM — the room is
reminded with a GM ping every six quiet hours; campaign threads are
GM-only; a completion title for campaigns is undecided and left off.

DESIGN: no new machinery. An encounter is a quests row with kind=
'encounter' — created and started in one command, run_channel/thread set
to where it was called, party seated from `players:` plus an encjoin/
encleave button pair — so timelines, noteQuestActivity, chronicles,
rewards, reviews, winddown and rests all work untouched. `/encounter end`
is literally the ordinary completion via forced {sub:'complete', number,
summary, title}; requireQuest and the completion reads now honour forced
values. A campaign is the umbrella above listings: `campaigns` and
`campaign_notes` tables, quests.campaign_id (one campaign per quest; a
listing's runs follow it), a GM-only `campaigns` forum in SETUP_PLAN with
one thread per campaign carrying a live card (premise, situation,
entries with status, participants, merits paid, latest notes), refreshed
on every change and by the mender. An encounter started inside a
campaign run's thread joins the campaign unasked. Players get a public
view of `/campaign show`. Roster marks encounters distinctly.

THE PROBE EARNED ITS KEEP AGAIN: the button-reach probe caught me
admitting encjoin/encleave into the FIGHT gate, where nothing handled
them — a silent drop, 'didn't respond in time' in production. Fixed
before it ever shipped. A new encounter walk (create campaign, start,
join, show, end) runs under the harness end to end; fake members are
now admins so GM paths can be walked. 17 probes.

Ordering pin also fired correctly: I had put the two new CREATE TABLEs
below the ALTER block; moved into the schema block.

## 9u · /dd, plain (2026-09-13, pushed 2026-09-16)

T's three changes. `/dd message: [header:] [user:] [channels:]` — no
header unless the GM writes one (bold, above the words); the NPC voice and
its autocomplete removed entirely (`/npc say` remains the tool for a
faced character); `channels:` takes any number of channel mentions and
posts to each, replying with where it landed and where it could not.
Blank means the current channel. In-room the message is now ONLY the
words typed — anonymous — while the roll-audit still records the GM, the
rooms and the header. Help and books updated; pins rewritten.

## 9t · The fight walk: behaviour, not presence (2026-09-12)

T's criticism, and it was right: 'the parameters grow for checks but
simple stuff keeps falling through.' The assertion count measures
PRESENCE — regexes proving code exists. The last four bugs were all
BEHAVIOUR: a value never read, a double acknowledgement, a path skipping
a branch, a null stat. No presence check can see those. Only pressing the
buttons can.

So probe.js now walks a fight for real: two seeded characters, a seeded
active fight, and ELEVEN presses through the genuine interactionCreate
handler — attack button, the target picker it opens, the defence that
answers, both ability pickers, the feint modal, the grapple select, and
the hold/release/escape refusals. Strict detector: silence is a timeout,
the generic error reply is a throw, and so is ANYTHING logged to
console.error during the press (the listener swallows throws into a log
line, which is how the first version of this walk passed a broken press).
`-v` prints what each press actually said, so a refusal cannot pose as a
success.

ON ITS FIRST HONEST RUN IT FOUND TWO MORE BUGS in the same day's code:
(1) the attack branch never read forced.stat — only the defence branch
did — so every STR/CON/DEX/WIS/LCK attack button would have swung with no
stat, and its picker encoded 'stat:null'; (2) a plain attack never set
atk_kind, so it INHERITED a stale grapple kind and the defender was told
to Save against a grapple that was not one. Both fixed and pinned.

The lesson generalises: the static pins are a floor, not a ceiling. Every
button family the bot gains should get a walk here on the day it is
built. Baseline re-saved at 982 / 14.

## 9s · Audit of the ability-button fix (2026-09-12)

Two real findings in code written hours earlier, both from reading the
paths end to end rather than trusting green.

1. The grapple picker called `interaction.update()` to close itself and
THEN handed off to runFightGrapple, which replies — a second
acknowledgement, which throws. The attack picker avoids exactly this.
Removed the update; the runner's reply is public and the ephemeral
picker simply stays behind for the one who used it.

2. The feint modal called runFightFeint DIRECTLY, bypassing two rules the
slash branch enforces: one feint per fight, and the WIS bar to attempt
one. It now routes through handleFight with `forced.feintText`, and the
early 'a feint needs feint:' guard accepts the forced claim. The grapple
select was checked the same way and is safe — its branch holds no rules
of its own; all thirteen guards live in the runner.

Standing rule, now twice-learned: a button path must pass through the
SAME branch as the command, never straight to the runner, or the rules
that branch holds are silently skipped. Both pinned. Warnings 19,
unchanged and all documented.

## 9r · The ability buttons did nothing (2026-09-12, live)

T pressed Feint: 'DDice didn't respond in time'. Cause in handleFight's
third line: `if (sub === 'act') sub = interaction.options?.getString?.
('action')` — a button press has no `options`, so `sub` became undefined,
nothing matched, and the interaction timed out. My `forced.action` was
never read. Every one of the four ability buttons was dead on arrival.

Fixed three ways. (1) handleFight reads `forced.action` first. (2) A press
carries no target, so Grapple and Feint open an ephemeral picker of the
other fighters (`fightact:<which>:<actor>`); Grapple runs on selection,
Feint opens a modal for the claim (`fightfeint:<target>`) and runs on
submit. (3) Deflect and Disarm ANSWER an NPC's attack — on your own attack
turn they could only refuse — so they moved to the defence row and their
press names the pending attacker as its target; the three target-reading
branches now honour `forced.targetId`.

Lesson recorded: a button that calls a slash handler must supply EVERY
option that handler reads, or the handler must read `forced` for each.
The stat buttons worked only because `forced.stat` had been threaded by
hand. Pinned on the dispatch, the picker, the modal and the row split.

## 9q · Turn buttons made universal (2026-09-12, live)

T: no Maintain/Release on the grappler's turn. Cause: the announcer put
the rows on `nextF.answerRows` and each SENDER was expected to attach
them. Five did; six did not — resolveGrappleSave, runFightMaintain,
runFightDeflect, runFightDisarm, resolveFeintInsight, gmSkipTurn — and the
grapple resolution itself was one of them, so the very first turn after a
hold took had no buttons. Threading through callers is how this kept
breaking.

Now the announcer STASHES the rows in `pendingTurnRows` (keyed
guild:channel) and sendLong/replyLong CLAIM them when the chunk they are
posting carries the turn line and no rows were given explicitly. Every
fight path goes through one of those two helpers, so no sender can
forget again. The map entry is consumed on claim, so a stray claim cannot
attach stale rows to a later message. Pinned on the stash, the claim and
both helper sites.

## 9p · /help brought level with the books (2026-09-11)

T asked for language and content to match everywhere, including /help.
Extracted all 258 command forms from the builders and checked each
against HELP_CATEGORIES and make_pdfs.py. The books were near-complete
(seven rows added: check migrations, check pages, the three temp leaves,
feedback category list/remove). /help was badly behind — it knew nothing
of buttons, targets, group checks, /dd, feedback, the quest-run leaves
(note/pause/resume/log/recap/timeline/winddown), the /instance
translator, overrides, half the /gm check leaves, temp NPCs, the manage
fold, titles and associations, /fight add, or the fight buttons.

Added a new **Table Tools** page (buttons, targets, group checks, /dd,
feedback) and extended quests, gm, npc, progression and fight. The
progression choice was renamed 'Merits, Ranks & Titles'. Pinned by
FEATURE rather than wording, so help can be rephrased but not allowed to
forget.

Language pass: 'DM' (the GM running a particular quest) vs 'GM' (the
staff role) is a deliberate distinction and consistent; 'merit', 'sheet',
'reroll', 'NPC' and 'Game Master' are each used one way throughout; the
only US spellings are ReportLab API parameters. Rendered PDFs re-read:
clean.

## 9o · /fight add (2026-09-11)

T asked whether players can be added and removed mid-fight. Removal
existed (`/fight kick`); adding a PLAYER did not — only NPCs, via addnpc.
Built `/fight add user: [where:]` as addnpc's mirror: sheet checked,
fallen refused, HP taken from the sheet, initiative rolled for the record
and the quest log, no duplicates.

Placement is `next` (spliced straight after the current turn) or `last`.
I first wrote a 'by initiative' option, then found initiative rolls are
NOT stored once the order stands — there was nothing honest to slot a
newcomer among, and the option would have silently behaved as 'last'.
Replaced before shipping rather than offering a choice that lies.

## 9n · Reviews that remember their run (2026-09-07)

Planned with T first, then built to their three decisions: the button
appears at COMPLETION only; all GMs see reviews (they land in gm-feedback
anyway); the room picker stays, and `quest:` lists the player's OWN runs.

Reviews were cards only — posted and gone. New `feedback_log` table keeps
every one (room, score, words, optional run number). `/feedback send
quest:` autocompletes the runs this player was on, newest first, marking
any still running; the number rides the picker id (`fbcat:<n>`) and the
modal id (`fbm:<room>:<n>`), so the card carries 'Re: #002 The Falconer's
Promise Run 001' and the row carries the number. The completion button
now encodes the run NUMBER (`fbq:<n>`) rather than a URI-encoded tag, and
lands in the run's own THREAD (run_thread_id first, channel second).
renderQuest gained a Reviews section — count, average star, latest three
— so `/quest run show` reads how a run landed.

The probe caught a real one: my select-lane guard read `A && B || C`, so a
slash command with no customId reached `.startsWith` and threw. Static
checks passed; the runtime harness did not. Parenthesised, and the lane
pin updated to demand the wrapped form.

## 9m · Two bugs from one screenshot (2026-08-23)

1. `/instance complete` refused with 'No listing named ... #"#002-The
Falconer's Promise Run 001 Zeus..."'. resolveListingByName matched only an
EXACT listing name or a number, but the thing a GM copies is the run
THREAD's name. Now the number prefix and the ' Run NNN <gm>' suffix are
stripped, stray quotes dropped, and a near-match accepted when unambiguous.
Better still: `name:` became optional on all nine /instance leaves and the
RUN THREAD ITSELF stands in for it — a GM in the right room always meant
that room. Discord requires required options first, so two leaves had
their options reordered.

2. The recap read '· Merchant | Roland Vale speaks' twelve times, because
noteNpcSpeech logged only the speaker. It now carries the words (trimmed
to 120 chars), and the recap collapses consecutive identical beats with a
'(×3)' count.

NEAR-MISS worth recording: an aborted patch left `cleaned` referenced in
the error line while its declaration had been rolled back — a
ReferenceError on every failed lookup. Caught by reading the function
back rather than trusting the byte counts, which had looked fine.

## 9l · A third quest state: winding down (2026-08-22)

T asked whether a PAUSED quest lets its party heal. It does not — pause
stops the clock and the logging but leaves status='active', so the rest
still passes everyone over. Rather than change what pause means (a run
paused mid-fight overnight should NOT heal), T asked for a third state.

`quests.winding_down` (INTEGER, default 0) and `/quest run winddown
number: [resume:]`. The run stays active in every other respect — thread,
log, numbers, timeline — but questBusyUsers now excludes its party via
`COALESCE(q.winding_down, 0) = 0`, so they are healed by the next rest
while the GM settles rewards. Announced in the run thread both ways, and
completion clears the flag along with everything else.

The roster shows it distinctly: a winding-down run is listed with a
resting mark rather than counted as holding anyone, so 'who is free?'
stays truthful.

## 9k · One quest at a time, enforced (2026-08-22)

T asked how to take players off a deleted quest, and restated the rule
that a player may only be on one quest at a time.

Deletion was already correct: deleteQuest clears quest_members,
quest_events and quest_summaries before removing the row, so a deleted
quest releases its party. Anyone still held is on a quest that is ACTIVE,
not deleted — `/gm check roster` names it, `/quest party kick` frees one
player.

The RULE, though, was nowhere in the code. Nothing stopped a player being
seated on two live runs, which also held them out of rests twice over.
Now `questAlreadyOn(gid, uid, except)` answers with the offending quest,
and both seating paths respect it: `/quest party approve` refuses with the
clash named and the kick command to fix it; a launch leaves a clashing
player as an APPLICANT rather than seating them, and says so in the run
thread so the demotion is never silent. Applying stays free — a hand up
anywhere is fine; only the seat is exclusive.

## 9j · Books audited against the code (2026-08-22)

T asked whether the PDFs still match the commands and read properly.
Checked three ways.

CONSISTENCY: extracted all 146 command forms taught across the books and
looked each one up in index.js — every command name and every leaf name
resolves. Two apparent gaps ('leaderboard', 'pass') and two apparent
phantoms ('/mnt', '/usr') were all artefacts of my extraction: the first
pair are nested leaves my depth-check mis-read, the second pair are file
paths inside make_pdfs.py itself.

GRAMMAR: swept 397 printed rows and prose blocks for doubled words, double
spaces, space-before-punctuation, missing spaces after full stops,
unbalanced brackets and unclosed bold. Five hits, all false: brackets that
close through `+ GM +` concatenation, and a line-break marker read as a
space.

RENDERED OUTPUT: read all eight built PDFs back with pdftotext and
searched for unrendered ${placeholders}, raw \\uXXXX escapes, doubled
words and unclosed brackets. Clean — the one flag was a bracket wrapping
across a line in the extracted text, not in the page.

Verdict: books and code agree, and nothing reads wrongly. No changes made,
which is the right outcome for an audit that finds nothing.

## 9i · Audit: maintain never ended the turn (2026-08-22)

963 assertions, 13 probes, warnings 19 (all documented; /gm pages joined
the fall-through class, which is expected).

ONE REAL BUG, found by reading rather than trusting: `runFightMaintain`
rolled, judged and replied — and then RETURNED. It never spent the turn,
never applied the end-of-turn strain, and never advanced turn_index. A
grappler pressing 'Maintain the hold' would have stalled the fight on
their own turn and spared the captive their wound. Fixed by mirroring
Escape's closing sequence exactly (applyTurnEndStrain, nextStandingIndex,
announceNextTurn, the upsert, kickAutoIfNpcTurn), and pinned so the tail
cannot be lost again.

Everything else verified: maxHp/autoRoll/hasSignatureAdvantage/
fightTotalStr all called with their real signatures; showRoster is
GM-gated and defers before its per-player loop; /dd refuses a channel it
cannot speak in (a category, say); the rest returns all five buckets; the
autorest `who` view inherits /config's Discord-level ManageGuild gate,
like every sibling action.

## 9h · /gm check roster (2026-08-22)

T asked for one place to see every player and what is holding them.
`showRoster` lists each character with HP and their state: fallen, the
QUEST BY NUMBER AND NAME, and the FIGHT BY CHANNEL LINK — not merely 'on
a quest'. Green means free, red means the next rest will pass them over,
which ties this straight to the healing complaint that prompted it.
`busy:true` narrows it to those tied up. It reads the same tables
questBusyUsers and fightBusyUsers read, so the roster and the rest can
never disagree.

Budget note: /gm hit 6288 against the 6200 tripwire. Rather than raise the
line a second time, four wordy `check` descriptions were tightened — same
meaning, fewer characters — bringing it to 6183. The tripwire has now paid
for itself twice by forcing prose discipline instead of sprawl.

## 9g · Why some players were never healed (2026-08-22)

T: players not being healed though not in a quest or fight. Diagnosis:
runAutoRest has FIVE outcomes but only announced three. `died_at` skipped
silently — the fallen do not recover, which is correct, but nothing said
so — and anyone already at full HP/rerolls fell through without being
pushed to any bucket. From a player's chair both look identical to being
forgotten.

Now counted and said: 'Fallen, and beyond a rest's help: N — names' and
'Already whole, nothing to restore: N'.

The other half is worse and needed a tool: questBusyUsers and
fightBusyUsers exclude anyone in a quest with status='active' or a fight
with state='active' — and BOTH are indefinite. A run abandoned rather
than completed, or a fight never ended, holds its people out of every rest
forever. `/config mechanics autorest action:Who is excluded` now names
every excluded player with the reason, plus the quests and fights doing
the holding, and says how to release them.

## 9f · /dd speaks in the room (2026-08-22)

T: it should post wherever they type it, not DM players. Rewritten:
`/dd message: [as:] [user:] [channel:]` posts in the current channel (or
one you name) headed either 'The Game Masters' or a named NPC; `user:`
addresses someone by mention rather than writing to them privately. The
DM path is gone entirely.

Attribution flipped with it, deliberately: the old DM named the GM in its
footer for accountability, but a PUBLIC bot-voice message naming the GM
would defeat the whole point of speaking as the bot. So the room hears the
game; the roll-audit records who said it, where, and as whom. Hidden from
the table, never from the record — the same principle as `quiet:`, which
is now redundant and removed.

## 9e · Grapple buttons, corrected to T's intent (2026-08-22)

Two changes T asked for after seeing what I had built.

1. The Grapple button is hidden from a fighter who is themselves held —
no free hands to start one. Feint, Deflect and Disarm remain, since a
held fighter may still act (at a flat d20).

2. Maintaining a hold now COSTS A ROLL rather than being a declaration.
`runFightMaintain` rolls the holder 1d20+STR and the captive 1d20+STR;
ties keep the hold, matching Escape and the initial grapple, so a hold is
lost only by being beaten outright. Release remains free. The rule T's
document did not specify — what maintaining is compared against — was
decided as an opposed roll for consistency, and is stated in the reply so
the table can see the reasoning.

This changes the mechanic's feel: a grapple can now fail on the
GRAPPLER's turn with the captive doing nothing, which the previous rules
did not allow. Flagged to T at the time.

## 9d · Ability buttons, and the grappler's choice (2026-08-22)

The attack row gained a second line: Grapple · Feint · Deflect · Disarm —
the four abilities that START something. Save and Insight are ANSWERS and
stay on the cards that ask for them, which is why they are not here.
Presses route through handleFight with a forced sub/action, same as the
stat buttons, so no ability logic is duplicated.

Per T, a grappler now gets a choice on their turn: **Maintain the hold**
or **Release**. Maintain is a DECLARATION rather than a roll — the hold
already persists by rule, so the button says so plainly instead of
inventing a die. The captive gets **Break free (STR)** on their own turn.
announceNextTurn picks the rows by reading the grapple map: captive gets
escape+atk, holder gets hold+atk, everyone else atk; capped at Discord's
five rows.

## 9c · The attacker had no buttons (2026-08-22)

T's screenshot: a feint resolved, the turn passed, and nothing to press.
Cause, and it is older than any recent change: fightAnswerRows only ever
built rows for 'def', 'save', 'insight' and 'resolve'. There was no 'atk'
kind at all — a player could ANSWER a blow by tapping but never throw one.
Nobody noticed because attack turns usually follow a card that already
carried buttons.

Added: an 'atk' row (STR/CON/DEX/WIS/LCK) routed exactly like the defence
row, through handleFight with a forced sub. announceNextTurn now hangs the
appropriate rows on the fighter it returns (none for NPCs, none when auto
is on — those turns belong to a GM typing `npc:`), and all five fight
senders attach them: the 5e reply, the feint path, autoResolveExchange,
and both chan sends. Rest and quest senders deliberately untouched.

Sandbox note: /home/claude/ddice was wiped mid-session and rebuilt from
/mnt/user-data/outputs — which worked exactly because every file there is
current. Worth keeping that habit.

## 9b · Grapple audited against T's written rule (2026-08-22)

T supplied the canonical grapple text; compared clause by clause. Nine of
ten already matched: STR-only throughout, meets-or-exceeds succeeds,
immobile, 1 wound at end of turn regardless of action, acting at a flat
d20, grappler releases free and cannot strike the captive, GM discretion.
The tenth (escape vs a static Strength score) was resolved the other way
by T: d20+STR for ALL aspects, so the live opposed roll stands.

TIES KEEP THE HOLD, and T confirms that is intentional — a grapple is
meant to be able to kill. Recorded so nobody 'fixes' it later.

CORRECTION to my own reporting: I first told T the flat-d20 penalty was
unenforced. It is enforced — `restrained` zeroes statVal in runFightAttack
— and my probe had searched for the wrong helper name. A held fighter may
attack anyone except their grappler, at a flat d20, and still takes the
wound.

Built: the refusal a holder gets when striking their captive now carries a
Release button, walking the same path the command does (announce, quest
log, same rules). `/fight act action:Release` already found the captive
without a target. T: 'may come back to it later' — nothing further owed.

## 9a · Two examples books, published to their own channels (2026-08-21)

The Examples book split in two by AUDIENCE, using the existing ('aud', ...)
marker rather than a new mechanism: DDice-Examples-Player.pdf keeps dice,
characters, fighting, quests and feedback (7 pages); DDice-Examples-
GameMaster.pdf adds NPCs, buttons and targets, group checks, recaps and
titles (12 pages). Verified by reading the built PDFs back — '/npc say'
and '/button group' appear only in the GM one.

Both joined DOC_FILES, and docFilesFor now exempts anything starting
'DDice-Examples-' from the DnD5e/Knightfall prefix filter, since the pair
is system-free. publishDocs already split GM channel from player channel;
the player side now sends TWO files (commands + examples) instead of one.
Pinned all three facts.

NOTE for T: the books are fetched from GitHub by publishDocs, so both new
PDFs must be committed to the repo alongside index.js or the player
channel post will fail to find them.

## 8z · Rests land on the hour (2026-08-21)

T: the auto-rest should go off the nearest hour, not the minute the
schedule happened to be created. `floorHour(ms)` now floors BOTH sides of
every comparison and every write — the due check, the seeding write, the
advance after a rest fires, `resume`, and the 'next due' display, which
would otherwise promise a time the bot no longer keeps. A 12-hour rest set
at 14:37 now falls due at 02:00, and 14:00 thereafter.

Granularity worth knowing: the tick runs every 5 minutes, so a rest lands
between :00 and :04 rather than on the stroke. The rest-storm pin was
UPDATED to the aligned form rather than deleted, so it still guards the
clock-advance whose absence caused the 10-minute announcement spam.

## 8y · Audit after the clarity batch (2026-08-21)

946 assertions, 13 probes, warnings 19 — all previously documented.
Cross-checked the batch rather than trusting it: fighterStateLine guards a
missing fight, handles NPC fighters, parses effect_state defensively and
bounds its output; making announceNextTurn async propagated correctly —
both call sites await, including through the handOver arrow; the group
tally and the recap both cap their length and their item counts; three
database reads per turn announcement, which is nothing.

NEW PERMANENT RULE, born from my own near-miss: the habits scanner now
walks the AST for plain strings containing ${...} — a template literal
written with the wrong quotes, which prints the braces verbatim. I nearly
shipped exactly that in the disarm headline yesterday and caught it by
eye. The file is clean of them today (0 across 1.4MB), and none can be
added silently now. This is the second scanner rule this month written
from a mistake rather than a theory, which is the right way round.

### 8x addendum · every ability names both sides (2026-08-21)

Deception already read '**Deception** — A vs B'; the rest were bare nouns
('Disarming Attempt', 'Shield Deflection', 'Feint Resolved', 'Escape
Attempt') that made a busy channel unreadable. All four now name the doer
and the done-to, in Deception's shape: **Disarm** — A vs B, **Deflect** —
A shields against B, **Feint** — A vs B, **Escape** — A against B's hold.
Pinned positively (each new form present) AND negatively (no bare-noun
headline survives), so a future card cannot quietly regress to one.

## 8x · Fight state, said out loud (2026-08-21)

T: a grapple persists until released, escaped, or someone falls — so the
table should not have to remember it for five rounds. New
`fighterStateLine(guild, gid, cid, fid)` renders everything currently true
about a fighter and rides the TURN ANNOUNCEMENT, where people are already
looking: held by whom (with the consequences), holding whom (with the
release/no-strike rule), a pending flat-d20 defence, a banked +2 riposte,
a GM adjustment or forced stat, a feint they fell for, and any adv/dis/
flat mark on their sheet. Indented under the turn line so it reads as
context rather than noise.

Also: the end-of-turn strain now names the holder every round ('X is still
held by Y — 1 strain') instead of an anonymous 'the hold takes its toll',
and the disarm card titles itself with both sides ('Disarm — A vs B').
Note the near-miss: the disarm headline was inside SINGLE quotes, so the
names would have printed as literal ${actorName}; converted to a template
literal and eyeballed before pinning.

## 8w · [undefined, undefined] and a 14 that failed a DC 10 (2026-08-21)

T's screenshot: a WIS check vs DC 10 printed '1d20+5 (disadvantage) ->
[undefined, undefined] +5 = 14' and then 'Failed.'

Investigated by EXTRACTING the real functions (parseNotation, rollDie,
rollNotation, rollAdvantage/Disadvantage, buildRollLine, rollDcCheck) into
a scratch file and running them — the current path is correct in all three
modes and judges 14 vs 10 as a pass, so that card came from a build older
than the workspace. Rather than leave it at that, both symptoms are now
impossible by construction:

1. buildRollLine falls back to result.rolls when `chosen`/`dropped` are
absent, so a caller pairing an adv/dis MODE with a plain roll prints the
faces it actually rolled instead of a hole. Verified against exactly that
mismatched call.
2. rollDcCheck treats a non-finite DC as NO DC (passed = null) rather than
comparing against NaN, which is the only way a 14 can lose to a 10; and
`nat` falls back to rolls[0] so an absent `chosen` cannot silently skip
the crit rules.

Both pinned. Worth keeping the extraction trick: pulling functions out and
running them answered in two minutes what three rounds of reading could
not.

## 8v · Group checks and session recaps (2026-08-20)

Two RP tools T picked from six suggestions, both free of any external
service.

**`/button group stat:|dice: dc: reason:`** — one check the whole party
rolls. Everyone presses once (group_check_rolls enforces it), the message
itself is the scoreboard and re-renders on every press, and a GM-only
'Call it' closes the scene with a verdict counting passes against the DC
('4 of 6 made it. Most of the party is through.'). Nat 20s and 1s are
marked. Rides the shared rollDcCheck, so it cannot drift from /gm dc, and
presses log into the quest timeline like every other roll.

**`/quest run recap number: [post:]`** — drafts a 'previously on…' from
quest_events: the party by name, up to twelve roleplay/combat/note beats,
then how the rolls fell. DRAFTS, deliberately: it replies privately for
the GM to edit, and only reaches the party with post:true. It can only
know what was written down, which is itself an argument for logging.

Both documented in the GM books and in the Examples book.

## 8u · Plain language and the Examples book (2026-08-20)

Measured the books rather than guessing: Flesch reading ease across every
prose block, median 71.6 (plain English) but a tail at 40-58 — the 5e
rules paragraphs, which packed three ideas into one sentence. Rewrote the
four hardest into short sentences with one idea each (saving throws,
attacks, initiative, what a fight is). Median now 71.9 and the tail is
52+. The remaining hard blocks are 5e TERMINOLOGY, where the jargon is the
subject and simplifying it further would make it wrong.

New seventh book: **DDice-Examples.pdf** — a worked 'what you type / what
happens' pair for every part of the bot, written for a child: dice,
characters, fighting (including nat 1 and nat 20 in plain words), quests,
NPCs, buttons and targets, titles and groups, feedback. It reuses the
existing build() by swapping CONTENT, so it inherits the covers, contents
page and furniture for free; system-free, so one copy suits both
rulesets. Median reading ease in the low 80s.

## 8t · Audit: the fifth idle path (2026-08-20)

Sweeping the fight-effect fix rather than trusting it found a FIFTH
transition to idle — the quest-thread stand-down, which stands a fight
down when its run ends. It still left the carries behind, so the leak
survived in one lane after being fixed in four. Closed, and the pin now
counts every `state: 'idle'` declaration and demands an effect_state reset
inside the same upsert, so a sixth path cannot be added without one.

That is twice in one day a pin written by counting MATCHES rather than
DECLARATIONS would have passed a broken file. Worth remembering as a
habit: pin the property over every site, never over the sites you happen
to have found.

Everything else cross-checked clean: the Associations block is plumbed
through bodies/ids/order/seq/update//char show, rebuildCharPages routes,
the mend lock wraps the inner function, the stray sweep runs after the
ids are written, titles purge with their subject, /dd routes and
autocompletes. Warnings 19, all documented — nine are the fall-through
class from the folds, which the scanner cannot see through by design.

## 8s · Carried effects leaked between fights (2026-08-20, live)

T's screenshot: a practice bout began at 01:14, Fenrir had not attacked,
and at 01:17 his first defence rolled a FLAT d20 'fumbled last attack'.
The sanction was real — from an earlier brawl in the same channel.

Cause: effect_state lives on the fight ROW, which is reused per channel.
Two of the three start paths reset it; the third (practice bouts and
duels) did not, and NO end path cleared it at all — so carries survived
both the end of one fight and the start of the next. The books have
promised 'leaving a fight clears any pending effects' since the carries
were written; the code never did it.

Fixed at both ends: all four idle-transitions now write effect_state
'{}', and the third start path clears effect_state AND grapples like its
siblings. Pinned by counting declarations rather than blocks — the first
attempt matched only two of three start sites and would have passed a
broken file.

## 8r · /dd — a GM writing as the bot (2026-08-20)

T's reason, and a good one: when a GM also plays a character, a DM from
their personal account blurs the two and the player has to guess which is
speaking. `/dd user: message: [as:] [quiet:]` sends it through the bot
instead, headed either 'The Game Masters of <server>' or a named NPC
(`as:` autocompletes the roster). The footer names the GM who sent it
unless quiet:true, and the roll-audit book records sender, recipient,
voice and text EITHER WAY — an unattributable channel to players is a bad
thing to build, so quiet hides it from the player, never from the record.
Closed DMs are reported to the GM rather than swallowed. Commands 20->21.

## 8q · Titles and Associations split apart (2026-08-20)

T: they are meant to be separate. Two renderers now (`titlesOnly`,
`assocsOnly`) feeding two blocks — Titles and Associations — with
assocs_msg_id joining char_pages and the order becoming Sheet, Inventory,
Lore, Standing, Titles, Associations, Dice, Notice (eight blocks).
`titlesLine` survives for the NPC SHEET, which is a single message and
shows both together — splitting there would mean two messages per NPC for
no gain. /char show renders both, in order. Existing threads gain the new
block on the next mend; the order contract reshuffles them.

## 8p · /gm check pages — the blunt instrument (2026-08-20)

T's threads were still doubled after deploying the lock+stray fix. From
here I cannot tell whether the fix was actually live or whether the sweep
failed for a reason the code does not surface — so rather than guess a
third time, this adds a lever that REPORTS. `/gm check pages [user:]`
deletes every bot message in a character thread except the starter
(author-checked; players' posts are never touched), forgets the recorded
ids and hashes, and re-posts a clean set in order. It replies with counts
— pages rebuilt, blocks cleared, any that REFUSED to delete and why — so
a thread that will not clean tells us what is stopping it.

A probe for the stray sweep was attempted and abandoned: driving the
whole /gm check run path through the fake gateway needed more scaffolding
than the answer was worth. Noted as the honest limit of the probe harness
today — it can prove structure and idempotency, not yet whole workflows.

## 8o · The duplicate-block race (2026-08-19, live)

T's threads showed two of every block. Cause: adding `bootMend` put a
second mender on the same characters as the 90-second sweep. Both read
char_pages before either wrote it, both saw the new Titles block missing,
and both posted a full set — a textbook read-modify-write race, created
by me the same day the Titles block landed.

Two fixes. `charMendLocks` (an in-process Set keyed guild:user) admits one
mender per character; the loser returns 0 rather than queueing, because a
mend that just ran has nothing left to do. And a stray sweep: the char
forum is locked to players, so EVERY bot message in a thread is a block —
anything not currently recorded in char_pages, and not the starter, is a
leftover and is deleted (50-message window, 150ms paced). That clears the
duplicates already posted on T's server without anyone tidying by hand.
Both pinned.

## 8n · Audit: the deleteNpc scope bug (2026-08-19)

Three findings, all fixed.

**1. deleteNpc was reaching for `interaction`** — a variable never in its
scope (the function takes gid, name). The ReferenceError fell straight
into the surrounding try/catch, so the code after it never ran: an NPC's
forum thread AND their npc_pages row survived every deletion, and a
same-named replacement would adopt the orphaned thread. My edit had
landed in the helper instead of the handler weeks ago. Now takes an
optional `client`; all four callers thread one through (sweepTempNpcs
gained a client option so the fight-end sweep passes the guild's).
Pinned that the body contains no `interaction.` at all.

**2. Titles and associations were not purged with their subject** — only
the revoke commands deleted rows, so deleting a character or NPC left
theirs orphaned and inheritable by a same-named successor. Added to
purgeSubjectRecords, which both deletion paths already call.

**3. handleTitles fell through** on revoke/remove rather than naming the
leaves — the same smell fixed for /feedback send. Named explicitly;
unrouted-subcommand warnings 6→5.

## 8m · Mend on boot (2026-08-19)

Root cause of T's missing Titles block: `/gm check run` never rebuilt
character or NPC pages. The full-scope rebuild lived only in ANOTHER
function, so the lever a GM naturally reaches for after an update did the
forums and skipped the pages — new blocks could only arrive on the hourly
sweep. Now one `mendEverything(client, guild)` does the lot: forum
threads (approvals, feedback, quest books), every character page and NPC
page at full scope, and the permission sweep. `/gm check run` calls it and
reports what it did.

`bootMend(client)` runs it on EVERY boot for guilds that are already set
up — T's ask: an update should bring new threads, channels and features
into being by itself. Two guarantees, both pinned: it only ADDS (the body
contains no setPosition/setParent/setName/setConfig, so a quest board you
moved and renamed stays exactly where you put it), and a guild that has
never pointed the bot at anything is skipped entirely, so the bot never
conjures channels into a server that did not ask.

## 8l · Titles & Associations (2026-08-19)

Two tables keyed by FIGHTER ID (subject_titles, subject_assocs), so a
player and an NPC are recorded identically — bare user id, or npc:Name.
One renderer, `titlesLine(gid, sid)`, feeds all three surfaces: the
character thread's new block, the NPC page body, and /char show. Block
order is now Sheet · Inventory · Lore · Standing · **Titles** · Dice ·
Notice — titles sit beside Standing because both are what someone has
earned; titles_msg_id joined char_pages and the order-repair sequence.

Commands on /standing (which already held renown): `title grant|revoke|
list` and `association add|remove|list`, each taking `user:` OR `npc:`
and refusing both. `association list group:` inverts the question and
names everyone standing with a company. GM-gated for changes, open for
looking. `/quest run complete title:…` grants a title to every survivor,
stamped with the quest it came from.

Found while building: the quest completion's `summary:` option had been
LOST in an earlier rewrite — the handler read it, nothing declared it, so
a GM's telling could never be given at completion. Restored, and pinned
that the options the handler reads are actually declared.

## 8k · The /npc manage fold (2026-08-19)

/npc was at 23/25; folded to 18 by grouping the WORKSHOP verbs — copy ·
rename · export · import · sync · create5e — under `/npc manage`. The
principle, chosen deliberately: fold what is rare, keep what is daily.
say, show, list, hp, heal, roll, hero, edit and the rest stay one
keystroke away; only the things a GM does occasionally moved. Dispatch
unchanged (getSubcommand returns the leaf; names stay unique). 21 taught
strings regrammared across index.js and the books.

Pin replaced: '/npc is now the most crowded command' asserted a fact the
fold made false — it now reads 'no command is within two leaves of the
25 ceiling' (max is 22, /gm), which is the property actually worth
holding. A second pin keeps the daily verbs out of any group.

## 8j · Audit after the temp-NPC layer (2026-08-19)

892 assertions, 13 probes, warnings 19->18. One real finding, fixed: a
dead `handleNpcTemp()` — a superseded first draft of the temp group's
handler, 2091 bytes, never called because the live routing folds the
group into templist/tempkeep/tempclear and handles them inline. Two
truths in one file is how they drift; deleted, and the structure scanner
is clean of dead-function again.

Also noted, NOT acted on (T's call): **/npc sits at 23/25 leaves+groups**
— the same wall /gm and /quest already hit. The natural fold when it
comes is a `roster` group (list · show · copy · rename · delete) or a
`sheet` group (hp · heal · hero · edit). Deciding before the wall is
cheaper than deciding at it. The `library-ungated` warning is
pre-existing and documented in §6.

## 8i · The GM log tells the whole evening (2026-08-19)

T asked what reaches the quest summary; the honest answer was: NPC speech
(rp) and combat headlines did, via noteQuestActivity, but `/gm dc` — the
most-used tool at the table — did not, leaving silent stretches in the
GM log where the party had been rolling all evening. Now runDcRollPress
writes a 'roll' event (who, face, total vs DC, passed/failed) into every
active quest in that channel. Temporary NPCs joined too: `/library summon`
logs what stepped out of the library, and `/target` logs both the thing
standing up and the moment it falls (with its hit count). All go through
noteQuestActivity, so a PAUSED quest still records nothing — that
contract is unchanged. Pinned.

## 8h · The audit setup, ported from Sec-Track (2026-08-19)

Three tools, T's ask. The Sec-Track originals were browser-PWA specific,
so the ideas ported, not the code.

**probe.js** (`node --experimental-sqlite probe.js`) — the runtime half
verify.js never had. Loads index.js against a fake discord.js (builders
that record their own shape, channels that record what was sent) and a
REAL in-memory SQLite via node:sqlite behind a better-sqlite3 shim, then
drives the captured interactionCreate handler with synthetic commands and
presses. 13 probes: schema completeness, every ALTER lands, every emitted
BUTTON id reaches a handler (modal/select ids excluded by reading the
builder above each setCustomId), unknown command/button safety, migration
ledger completeness, and RESTART SURVIVAL — the ready path run twice with
table counts compared, which is precisely where the vacuous-migration bug
lived.

**FIRST RUN FOUND A REAL BUG:** 173 of 178 top-level schema ALTERs sat
ABOVE the CREATE TABLE block. On T's live database the columns exist (the
tables predated the statements), but on any FRESH install each ALTER fails
into its own catch and the column never appears — six of them (backup_*,
npcs.rerolls_current, fights.auto_npc) were in no CREATE either, so a new
server would query columns it did not have. All ALTERs moved below the
whole schema; pinned so it cannot regress.

**check.js** — runs both, compares against .check-baseline.json, prints
the DELTA: assertions/warnings/commands/customIds moved, and crucially
what DISAPPEARED (a pin, a table, a command, a migration flag). Absolute
health looks identical whether a pin is deleted or not; the delta does
not. `--save` accepts current state; commit the baseline with the source.

**verify.js gained a fifth scanner, `habits`** — the transferable layers
from audit.js: swallowed writes, drift (copy teaching an unregistered
command), stale grammar (pre-fold `check x:true` forms), and triplicated
long strings. Warnings 13→16, all three new ones triplicated-copy.

## 8g · /target — temporary targets (2026-08-16)

T's design, and a good one: no HP, no sheet, no roster entry — the GM's
verdict IS the death check. `/target create name: dice:|stat: dc: reason:
for: secret:` plants a message with an Attack button; temp_targets is
keyed by that message id, so the button carries no state and a restart
loses nothing. Each press rolls (rollNotation or the shared rollDcCheck),
posts publicly, bumps hits, logs into the quest timeline via
logButtonPress, then asks the GM — in-channel by default so the table
feels it, in quest_log_gm (falling back to roll-audit) when secret:true.
Option A-with-switch, chosen by T over DMs. 'It falls' disables the
target's own button (edited to a struck-through corpse line) and marks it
dead; 'It holds' leaves it standing. Only GMs may answer; a fallen target
refuses further swings; `for:` addresses it as buttons do.
Commands 19->20.

## 8f · /button — planted buttons (2026-08-16)

GM plants a button in a channel; anyone may press it. Three kinds:
`check` (stat or flat d20 vs DC, riding the shared rollDcCheck so it
cannot drift from /gm dc), `roll` (a validated dice expression), and
`feedback` (opens the exact picker /feedback send opens). Everything a
press needs is encoded in the customId — btnchk:<stat>:<dc>:<once>,
btnroll:<dice>:<once>, btnfb — so buttons survive restarts with no state
to lose; button_presses exists solely so `once:true` can hold a player to
a single go. Handlers live in routeButton per the lane discipline.
Commands 18→19. Extended same day: `for:@player` addresses a
check or roll button to one person — encoded as the customId's last
segment ('any' when open), enforced on press, and the planted message
mentions them. Note the near-miss caught in build: the first splice left
TWO allowedMentions keys in one send object, where the later would have
silently won and killed the mention. Then merged per T into ONE leaf
`/button roll` taking dice OR stat (never both, refused rather than
guessed), an optional dc, `reason` for flavour, then `for`/`once`/`label`
— T's order. Both kinds now carry the dc in the customId
(btnroll:<dice>:<dc>:<once>:<owner>). New: `logButtonPress` writes a
`roll` quest event when the press happens in an active quest's channel or
thread, so presses reach /quest timeline and the GM's completion log;
outside a quest nothing is written. QUEST_EVENT_ICON gained `roll`.

## 8d · Third-pass audit (2026-08-16)

Structural angles this time. No duplicate function or top-level const
declarations anywhere in 1.36MB (the silent-override class). 32 sites build
SQL with interpolated COLUMN names; every dynamic key traced to either an
internal constant or a Discord choice-constrained option (Discord validates
choices server-side), so no arbitrary column can reach a statement — and an
unknown key would throw loudly rather than corrupt. Process-level
unhandledRejection/uncaughtException nets present. Message ceilings hold:
feedback card worst case ~1830/2000, blocks capped 1900, modal inputs
1500. ONE finding fixed: stacked `/gm override interject` notes concatenated
unbounded into the exchange card — now capped at 200 chars, pinned.

Diminishing returns noted: three passes over the same batch; the next
audit should wait for new code rather than re-reading this one.

## 8c · Second-pass audit (2026-08-16)

Deeper sweep, different angles from 8b. Lane placement verified against
the loredoc lesson — fbq in routeButton, fbcat in the select lane (first
branch, reachable), fbm after isModalSubmit; no customId prefix emitted
more than twice. Migration flags all appear in the ledger (5/5). Permission
sweep covers what forums need (CreatePublicThreads, ManageThreads). One
real finding fixed: `/feedback send` was never compared — anything not in
the category group fell through to the picker, so a future leaf would have
silently opened it. Now named explicitly with an unknown-leaf refusal;
warnings 14→13. Everything else green.

## 8b · Feedback post-audit (2026-08-16)

Two of my own defects found by audit, both fixed. (1) The forum was built
but EMPTY on T's server: neither setup path called ensureFeedbackThreads.
Now called beside ensureApprovalThreads in both, outcome reported in run,
pinned at both sites. (2) The plan entry invented a `feedback_forum`
column plus a bridge, when siblings (approvals, roll-audit) declare
`json: 'forum'` and let the planner write the routes blob directly —
realigned to the idiom; the legacy column is still read once so anyone who
ran the interim build is carried over. Everything else verified clean:
three customIds round-trip, select menu within Discord's 25/100/100 caps,
slug collision guarded, built-ins unremovable, quest button id bounded at
80 chars, card sends to exactly one thread with mentions suppressed.

## 8a · Player feedback (2026-08-16)

`gm-feedback` forum (SETUP_PLAN, GM category — so players cannot see the
threads at all), one thread per room via the shared ensureForumThreads
mender: General · Quests · Encounters · System · Mechanics · DDice bot ·
GMs, plus custom rooms from `/feedback category add` (slug-keyed in
feedback_cats so renames keep thread ids; built-ins cannot be retired).
`/feedback send` → ephemeral category SELECT → modal (scale 1-10 +
prose) — Discord modals cannot hold dropdowns, hence the two-step. A
finished quest posts a feedback button (fbq:<questTag>) straight to the
same modal with the room pre-set to Quests and the run named on the card.
The card shows the author (T: GMs see who spoke) with a star bar; every
player-facing step is ephemeral (T: other players see nothing) — pinned
by reading whole reply statements, after a naive up-to-first-brace regex
gave three false positives on ${name} template holes. Commands 17->18.

## 7z · Post-batch audit (2026-08-15)

Clean. 826 assertions, 102 pins, four schema scans, config keys, 13
warnings (3 = check-fold artifacts, documented in 7x). Cross-checks:
healChannelPerms proven position-safe by scan (no setPosition/setParent/
position:, writes me.id only — T's explicit worry, now machine-enforced);
channelCreate watcher carries both guards; interject's three consumption
seams verified (stat in runFightAttack covering slash AND button replay,
plus the def handler; mode via next_mark; die guarded to cast rolls only);
new columns all defined before use. ONE open question left with T, not
changed: /gm reroll rewrites atk_nat/def_nat, so a rerolled roll discards
a GM's `interject die:` declaration — reroll currently wins.

## 7y · Channel permission sweep (2026-08-15)

`healChannelPerms(guild)` walks every non-category channel, computes the
bot's missing CHANNEL_PERMS, and writes its OWN overwrite where it holds
ManageRoles in that channel — granting only what it already holds
guild-wide (Discord's rule). Called by `/gm check run` and `/gm check
build`; `channelCreate` heals new channels at birth; `/gm check status`
audits read-only and names the gaps. 150ms paced. **Pinned: permissions
only — the heal never touches position or parent** (T asked explicitly
whether this would reorganise anything; it cannot). What code cannot do is
grant the bot permissions it lacks: blocked channels are named for T to
fix on the role. Recommended to T: hold the working set guild-wide on the
DDice role so new channels inherit and nothing needs healing.

## 7x · The /gm check fold (2026-08-15)

The prophesied fold, executed: check is a GROUP of seven leaves (status ·
run · build · restart · order · migrations · portraits). handleCheck gains
a two-line shim — `opt(name)` returns leaf===name when the group routed,
else the old boolean — so registrations still propagating keep working and
the handler bodies moved zero lines. Route: gmSub==='check' OR
group==='check'. Every taught string regrammared (14 in index, 6 PDF rows;
bare `/gm check` references now say `check status`). gm budget 6147/6200 —
breathing again. Warnings 10→13: three `unrouted-subcommand` on
build/restart/migrations are fold artifacts — they route through the
dynamic `opt()` comparison the scanner can't see; the warn class exists
exactly for human-confirmed fall-throughs, confirmed here.

## 7w · /gm override interject (2026-08-15)

T's ask: interrupt auto paths and bend a player's current-or-next roll.
One mechanism, no timing option: the adjustment (±10, sums, note joins)
is stored in effect_state as gmAdj and CONSUMED AT THE RESOLVER — the one
choke every path (manual, NPCs-only, full auto, feint) flows through — so
"current" and "next" collapse into "earliest unresolved roll". Applied to
atk_roll/def_roll by role, announced on the exchange card ("⚖️ GM
interjection: +2 to @X's roll — reason"), publicly announced at apply
time, roll-audited, cleared with the other effects on leaving. Budget pin
raised 6000→6200 for the leaf's legible prose (Discord wall is 8000);
pin's variable corrected to the local `budget` after two timeout scares
that were actually a ReferenceError plus sandbox slowness.

Extended same day per T: interject now wields THREE levers in any
combination — amount (as before), mode (adv/dis/flat, written to
characters.next_mark so the existing mark machinery consumes and speaks
it), and a FORCED STAT (effect_state.gmStat). The stat force is consumed
inside runFightAttack (covering the slash command AND the target-picker
button replay with one seam) and in-handler on the defence side; the roll
label says "⚖️ stat set to DEX by the GM". Honest boundary, documented:
amount can bend a pending roll; mode and stat bind the NEXT roll made — a
cast die keeps its shape. gm budget 6198/6200 after option prose — the fold of /gm check's options
into a group is now MANDATORY before the next /gm tenant.

Same day again: option order set to T's sequence (user · stat · amount ·
mode · die · note), and the **die declaration** added — `die:1-20` rewrites
a roll already on the table: fights keep natural and total apart until
resolve, so `delta = die - was` recomputes the total around the standing
modifier and the automatics (parry/fumble/crit damage) honor the declared
face. Refuses plainly when nothing is cast. This is the only lever that
touches a cast die; mode and stat still bind the next roll made.

## 7v · Combat automatics per T's rules doc (2026-08-15)

T's canonical doc (Atk Fumble / Crit Def) layered onto the original damage
table, superseding one interim turn: (1) nat-1 ATTACK fails automatically
(new — was totals-only) and still carries the flat-d20 next defence;
(2) nat-20 DEFENCE auto-parries UNLESS the attack was also a 20 (then
totals decide — the "unless" belongs to the PARRY, not the carry), and the
+2 riposte now banks on EVERY defending 20; (3) damage numbers untouched
(1 / +1 atk-20 / +1 def-1 / 4 both). The interim symmetric attacker-side
next-roll carry (built from T's earlier sentence, before the doc arrived)
was removed — an attacking 20 pays out as damage, not tempo. Carry key
renamed rollBonus with legacy atkBonus honoured mid-fight; consumption
stays at the two attack sites. New card voices: "turns the blow aside — a
perfect parry!" / "fumbles the attack — it fails outright!". Books' Fights
table rewritten to match.

## 7u · Approved docs land on the page (2026-08-14)

The Approve button stamped and DMed but wrote nothing — a player watched
the ✅ land and their page stayed "none approved yet" (Imigun). Now
approval parses the card's 🔗 line into characters.lore_doc_url and
re-mirrors scope 'all' immediately. Per T's shape: /char lore text stays a
SHORT INTRO; the doc gets its own titled "📄 Lore doc" section beneath,
inside the Lore block (no new message, order contract untouched). Newer
approvals replace the link; re-pressing an old card is idempotent — so
Imigun's existing approved card just needs one more press after deploy.

## 7t · Stale approval routes heal (2026-08-14, live)

"The Lore Docs thread is unreachable": approval_routes held a loredoc id
whose thread had since died — my handler only mended ABSENT keys, not dead
ones. Now absence and death heal identically: drop the stale key, run the
shared mender, re-resolve, retry once; only then error, and the error
names the GM lever (build:true). NOTE: other approval types share the
fetch-without-liveness pattern at their send sites; GM-facing, lower
stakes, left as-is — same recipe applies if one ever surfaces.

## 7s · Rank strip (2026-08-14)

rank_name had one writer (the claim button) and no eraser — a claimed rank
was permanent (Skol vs "Bingus"). `/standing rank strip user:` (GM) clears
the held title only; merits/renown untouched so re-claiming stays open;
sheet re-mirrors on the spot. Player-side self-unclaim deliberately not
added — offered, unconfirmed. NOTE for T: the 🏅 sheet line
is the merit RANK, not hero regalia — the two look alike and confused a
player; a distinct emoji for one of them is a one-line change if wanted.

## 7r · Button lane and block order (2026-08-14, live)

Two live defects. (1) 10062 "Unknown interaction" on sheetok: the approval
ok-paths (sheet/import/export) do thread builds, card edits and DMs before
speaking — past the 3s window. All three now defer-first with a respond()
helper (editReply-or-reply by ack state); reject paths stay un-acked for
their reason modals; loredocok defers via deferUpdate. NOTE: the failed
press had fully applied — only the final ephemeral confirmation died.
(2) "didn't respond in time" on Request lore update: the loredoc BUTTON
routes were filed under isModalSubmit, so presses never reached a handler.
Relocated into routeButton (modals stay in the modal lane), pinned.
Plus the order contract: block snowflake ids must ascend in
inv·lore·standing·rolls·notice order; a disordered thread (the mixed-era
births) has its BOT block messages cleared (author-checked) and re-sent in
sequence on the next sweep. Starter and player posts untouched.

## 7q · The seven-improvement batch (2026-08-13/14)

All landed workspace-only. (1) `/gm backup now verify:true`: snapshot →
read-only open → PRAGMA integrity_check → row counts vs live for eight
core tables. (2) `/gm check migrations:true`: the FLAGS ledger reads every
meta flag; each migration now stamps its counts INTO meta.v at set-time
(e.g. run_rename_2 = "3/3"), dead v1 flags shown retired. (3) PACE_MS=300
`pace()` between write-loop iterations in all three migrations + christen
loop; 150ms per block edit in the sweep. (4) `[char-sweep] N edit(s) · F
failed`, non-zero passes only. (5) Lore Docs cards carry GM-gated
✅ Approve / ❌ Deny (deny takes a reasoned modal `loredonm:uid:msgId`);
both stamp the card and DM the player, DM-closed noted on the card.
(7a) `/gm override skip` and `/gm dc hold` write roll-audit lines — the
standing debt is cleared. (6) The party fold: `/quest party
apply|withdraw|approve|kick` under one group ("Hands up, seats, and the
door"), quest 23→20 leaves, npc (22) now the most crowded; dispatch
unchanged because getSubcommand() returns the leaf and buttons + /instance
force sub names, both pinned. The quest near-wall warning retired:
warnings 11→10. Debt remaining: T's order:true → Keep screenshot (7b).

## 7p · Post-run audit (2026-08-13)

Sweep over everything since §7h: four permanent schema scans green, config
key cross-reference clean, warnings steady at 11 (all documented). New
features reconciled pairwise — sweep×GM-privacy (no churn after first
clear), lock×button (interactions bypass SendMessages, by design),
migration ordering, ruleset edges on charPageBody. ONE conflict found and
fixed: the notice's button "self-heal" was unreachable — the hash-skip
fired before the components check — so the notice is now exempt from the
early skip (one fetch per character per hour) and heals for real. /char
show gained all five aspects + page link; the Lore Docs approval tab and
request button shipped owner-gated through approvalDestination.

## 7l · Faces come from tags; the pipe retires (2026-08-12)

`sharedFaceLabelFor(gid, npc)`: sheet ORDER first (if it has a face), then
their assigned CATEGORIES in assignment order, first with a face wins;
`npcFace` = personal ?? that label's image. The `Order | Name` pipe tier is
deleted from the chain, the membership counters, the wearer-refresh loops
and the show line — a pipe in a name is just a name. Bare-caption uploads
now set CATEGORY faces through the same store (`npc_orders`, label-keyed):
order-membership checked first (the nine colours outrank a same-named
category), category members gate otherwise, and the refresh loop is
unified: everyone whose resolved label matches, personal faces untouched.
Unmatched captions refuse plainly without teaching the pipe. Docs updated
in BOTH places per T: /help npc section gained a Faces block; the PDF
'One Face for a Whole Order' section rewrote to tags-first. Deprecation
note: an NPC whose only shared-face claim was their pipe-name goes blank
until tagged or ordered.

Placement postmortem: both one-time migrations were first hooked beside
`startQuestClock(client)` on the assumption it sat in the ready handler —
it sits inside `registerSlashCommands`, so they rode registration
(flag-guarded, harmless, wrong). Rehomed into the real `client.on('ready')`
after the registration loop; pinned there. `startQuestClock`'s own odd home
is pre-existing and untouched. Cleanup is deliberately reachable by hand
too: `/gm check build:true` sweeps recorded pages-forum category threads
and mirrors every NPC, so a hiccuped migration is never a dead end.

Deploy postmortem (03:33, from T's Railway log): the "nothing happened"
scare was Railway's 15-minute build/queue — the new code went live AFTER
the screenshots (the `restored 49` autorest line is the resource mirror's
signature). Two fixes fell out anyway: both migrations now LOG success
("[run-rename] christened N", "[npc-threads] N built, M swept", "already
done" on the flag) because silent success was indistinguishable from
silent failure; and `buildFightRecap` no longer dies on a fighter who left
the server ('reading username of undefined', live crash in the log) — a
departed fighter is named "A departed adventurer". The ready handler is
now `client.once('clientReady')` per the deprecation in the same log.

The 03:33 run set both flags while achieving nothing — every failure was
swallowed, so the loops "completed". Migrations are now **v2 flags**
(`run_rename_2`, `npc_threads_2`; the v1 flags are ignored and honestly
dead) with a vacuity guard: the flag is set only when work was done or
there was truly none, otherwise the boot log prints
`[npc-threads] VACUOUS — 0/N built, flag NOT set · first error: <named>`.
The mirror is idempotent — a row pointing at a foreign (old category)
thread reads as "no thread yet", so re-running cannot duplicate and live
edits stop feeding the retired shape. Diagnosis of WHY 03:33 was vacuous is
deliberately deferred to the next boot's named error rather than guessed.

## 7k · Pages forum: one NPC, one thread, tags that filter (2026-08-12)

Discord tags stick to THREADS, so the old shape (thread per category, NPC
as a message) could never be tag-filtered. Restructure: the pages forum
holds one thread per NPC — thread name = NPC name, starter message = the
sheet (a forum starter shares its thread's id), appliedTags = their
categories (∩ forum tags, ≤5; forum carries ≤20 category tags via
ensureNpcTags, orders deliberately untagged). mirrorNpcSheet is the single
choke: creates the thread, edits the sheet in place, keeps name and tags in
step; assign/remove re-mirror on the spot; delete deletes the thread;
category rename renames the TAG in place (id kept — wearers follow free);
category delete retires the tag (Discord strips it from threads).
`npc_threads_1` migration on ready: per NPC, clear the stale npc_pages row
(it points into a category thread) then mirror; then the old pages-forum
category/order threads are deleted and npc_category_threads cleared. The
PORTRAIT forum is untouched — categories, coloured orders, captions all as
before. npc_category_threads lives on portrait-side only. Retired pin:
"a moved NPC leaves their old thread first" — nobody moves any more.

## 7j · /instance — one brain, two addresses (2026-08-12)

`/instance <verb> name: [run:] …` is a pure address translator: resolve the
listing by name (autocomplete shows "Name · #012", value IS the number, so
twins can't ambiguate; free-typed exact names accepted, ambiguity refused),
resolve the run by `run_seq` (blank = latest ACTIVE, else latest, else
"launch first"), then FORWARD into handleQuest with the run's number forced
— option names mirror /quest's own (`user`, `text`, `message`, `here`,
`force`) so the native reads inside the real handlers keep working. Verbs:
add(→approve)/kick/rally/note/pause/resume/complete/show/thread; every GM
gate is inherited, none reimplemented. Seventeen commands now; /instance
registers under both rulesets. Run naming locked at launch:
`<Quest name> Run 001 <GM display name>` (padded seq, first launch = 001,
questTag drops its dot-suffix — the name carries the convention, and the
thread wears it). A one-time christening (`meta.run_rename_1`, on ready)
sweeps every pre-existing instance: per adventure, runs renumber 001-up in
birth order, names recompose with the GM's display name, threads rename to
match, and the quest book resyncs. `/fight end all:true` (GM, confirm-gated)
ends every active fight on the server through the SAME closer as
single-end; every ended channel also releases any dc binds still holding
fighters there.

`/gm check order:true` now ASKS before it sorts: two buttons, owner-locked
to the GM who ran it — Apply plan order (the old behaviour, then report) or
Keep my layout (report only, via `observeSidebarOrder`, the applier's
observer twin that force-fetches the same entries and speaks the same
report language but never edits a channel). Hand-arranged servers are a
choice the bot respects; `build:true`/`restart:true` still position by
design. Discord ordering rule bit once: required options must
precede optional `run` in add/kick/note.

## 7i · Listings stage; launches birth (confirmed revision, 2026-08-12)

Under `questspinoff`, approving used to birth a run PER APPROVAL — two
presses made two half-empty instances, live. The confirmed model:
**apply → hands up · approve → staged on the listing · launch → one run.**
`spinOffRun` now carries an array of seats; `launchListing` (shared by
`/quest start` on a listing and the 🚀 button on its post, GM-gated,
label wearing the staged count) clones once, seats the whole group, opens
the thread with everyone mentioned in, starts the clone's clock, announces,
and leaves the listing clean and recruiting — launch CONSUMES the stage.
Un-approved applicants ride along as the run's applicants. Listings carry
no clock and render their ledger: `Runs so far: K · Staged: N`. Spin-off
OFF is untouched. `questApplyButton(number, gid)` grew the gid so the
button can know what it sits on; all three callers pass it.

## 7h · Full cross-reference audit (2026-08-12)

Mandated sweep after the phantom table: every reference must have a
definition. Verify now carries four ERROR-class schema scans permanently —
tables in any SQL verb (SQL-keyword-anchored, so log prose is not a table),
literal INSERT column lists, literal UPDATE SET columns, and object keys
into the two dynamic upserts. Dynamic `${}` SQL is skipped.

Six conflicts found and fixed, in order of teeth: **npcs never had
`rerolls_current`** — the resource mirror shipped writing to a phantom
column, backfill swallowed, first live spend would have crashed exactly
like the arena; the audit's first run caught its own author. One `FROM
chars` survivor meant a character count read 0 since it shipped. The
reroll backfill ran per-boot — spent pools would refill on every redeploy;
now once, behind `meta.npc_rr_backfill_1` (spent-to-zero and never-filled
are the same value, so the flag is the only honest guard). The heal grant
fired on any edit — a stat tweak refilled a spent healer; now only when
creation or the gate's own inputs (order/wis) move. And rename/delete
refuse while the NPC stands in an active fight, because fight state keys
by the name-derived fighter id and both would orphan it.

All eleven standing warnings re-reviewed: known, documented, none stale.
One is half-retired by side-effect: `library-ungated` (§7.3) no longer
reaches Knightfall players, since `/library` never registers on Knightfall
guilds — the runtime gate question remains open only for mixed edges.

## 7g · The phantom table (2026-08-12, live outage)

Twenty-one ALTERs targeted `chars`; the table is `characters`. "No such
table" was swallowed by their catch on every boot since the day each
shipped, so **none of those columns ever existed**: the entire 5e character
layer (int/cha, level, class, hit die, AC, proficiencies, hit dice, spell
slots, concentration, weapon dice, prepared spells, conditions, temp HP,
inspiration, damage type, resistances) and two Knightfall fields
(`next_mark`, `deception_spent`). Reads survived because `SELECT *` simply
omits missing columns — undefined reads as 0 — so features half-worked;
the first live WRITE to name one crashed the arena mid-exchange
(`no such column: death_success`). All corrected, and verify now carries an
ERROR-class scan: every `ALTER TABLE x` must name a table some
`CREATE TABLE IF NOT EXISTS x` defines. Anything 5e-side written before
this fix was never persisted — those fields silently stored nothing.

## 7f · NPC resource mirror + GM overrides (2026-08-11)

NPCs now mirror player sheets in full: **rerolls** (pool = LCK, stored in
`npcs.rerolls_current`), **heal charges** for White Knights with WIS ≥ 5
(same `heal_charges` table, keyed by fighter id, granted on create/edit),
and **rest refills all three** under the same schedule settings as
characters. Three silent faults died here: `/npc reroll` decremented the
LCK **stat** itself ("temporarily", said the comment) and nothing restored
it; the rest loop `continue`d past any full-HP NPC, so resources behind HP
never refilled; and every fight seeded reroll tokens fresh from LCK, so
spends evaporated at fight's end. A one-time startup backfill sets every
pool to full (`rerolls_current = lck WHERE rerolls_current = 0`), which
also quietly amnesties the eaten-LCK era. `heal_charges` joined the delete
purge list and the rename migration in the same stroke.

**Overrides.** `/gm override skip [reason]` passes the current turn by the
same clear-and-advance idiom the machine uses, announced as a ruling.
`/gm dc … hold:true` binds the check to the fight in that channel: the
named target's fight actions wait (a choke at the top of `handleFight`)
until the card is pressed; `skipfail:true` makes a failed bound check pass
their turn too — but only if it is genuinely their turn at resolution.
The bind lives on the `dc_cards` row and clears either way; a pruned card
simply stops holding. The planned `/gm check` fold did NOT trigger: the
batch landed at 5796/8000, under the 6000 margin, so the promise stays
armed for the actual trip rather than breaking `build:true` syntax early.

## 7e · /npc folded, /npc edit, ruleset-pure pickers (2026-08-10)

The six `category*` leaves folded into one `category` group (25 leaves →
20), and `/npc edit` took a freed slot (21). Leaf names inside the group
deliberately reuse top-level ones — dispatch reads
`getSubcommandGroup(false)` FIRST and prefixes it back onto the leaf, so
the six category branches run unchanged. `/npc create` now refuses an
existing name (pointing at edit and copy) and `/npc edit` refuses a missing
one; both share one body via a `wantsEdit` alias. `/quest` (23) inherited
the most-crowded seat; the fold arithmetic is pinned so it cannot silently
unfold.

`/npc rename name: to:` (leaf 22) migrates by mirroring deleteNpc's purge
list as UPDATEs — inventory, roll_tally, renown_log, lore, deaths,
quest_members, quest_summaries, history — under the fighter id, then the
name-keyed layer: npcs, category members, page map, portrait record. The
page entry rewrites in place, the portrait caption is edited to the new
name, and webhooks are cleared (they bake the display name in) to remake on
the next say. A case-variant of another NPC is refused; changing only this
NPC's own casing is allowed. **If purgeSubjectRecords gains a table, the
rename's list gains the row** — the pin holds the two in step. Note the
earlier claim that export→import could rename was wrong: import applies the
payload's embedded name.

Registration is ruleset-pure per guild: `DND5E_ONLY` (`dnd`, `spell`,
`library`) never registers on Knightfall guilds, `KNIGHTFALL_ONLY` (`duel`,
`deception`, `standing`) never on 5e guilds, and `/config channels ruleset`
re-registers so the picker flips with the setting. Subcommands register
with their command and cannot be hidden this way — runtime gates remain the
backstop for `/npc create5e` and kin. The per-guild choice-injection map
chains off the filtered list (`commands.map`, not `slashCommands.map`) or
the filter silently un-applies; pinned.

## 7d · Naming settled 2026-08-10

`/quest instance` already meant "run your own copy of a quest". The
subcommand that opens a thread for a started quest is therefore
**`/quest thread`**, not `/quest instance` — the forum is `quest-instances`
and this opens one thread inside it. The builders harness caught the clash;
without it, `/quest` would have carried two subcommands with one name and the
quest-copy feature would have died silently.

User-facing wording follows the channel: "party room" is now "quest thread"
throughout. Internal variable names (`const room = opened.thread`,
`born.room`) still say room and are invisible to users.

### `/gm check restart:true`

Tears down **everything the config points at** — all seventeen channels,
JSON-mapped forums included, plus the two DDice categories — then rebuilds
through the same `buildAllSetup` body that `build:true` uses. Scope is
deliberate and total: config at the moment of the confirm press decides the
list, regardless of who made the channels or what happened to them since.

Four guards, all pinned: it runs through `requestConfirm` with the cost
spelled out (**threads are unrecoverable — Discord has no undelete**; the DB
survives, the channels do not); it refuses to run from a channel on its own
teardown list, or the report would die mid-flight; it nulls every plan key
plus `docs_msg_id`/`docs_sha`/`quest_plan_tags` so the rebuild starts clean
instead of adopting ghost ids; and it wipes the derived maps (`npc_pages`,
both category-thread tables, `char_pages`, `npc_webhooks`) and nulls
per-quest thread references so nothing edits deleted threads. Quests,
sheets, rolls and history all stay.

### Sidebar order is enforced

**UNRESOLVED — under live investigation.** The plan order has failed to
land twice, two different ways: bulk `setPositions` over adopted channels
(18:36) and the per-channel edit walk over freshly-created channels after a
restart (21:21) produced the *same* systematic interleave — text channels at
every other slot among the forums, regardless of the numbers sent. Two
stories fit: the individual edits are being refused (Railway would show
`[setup] order <name> -> <pos>` lines), or Discord keeps **separate position
sequences per channel type** and merges them by raw value, in which case no
number assignment through these endpoints can force an arbitrary text/forum
interleave.

`applySidebarOrder` therefore now collects evidence instead of guessing:
every edit is verified against a `force: true` refetch, refusals are counted
and surfaced in the setup report, and **`/gm check order:true`** re-applies
the plan and prints wanted slot, type, raw position before → after per
channel, plus each category's raw sequences split by type. One screenshot of
that output settles which story is true. If it is the per-type model, the
plan must stop interleaving types within a category (the GM category already
complies: forums 7–14, texts 15–17) — reorder the open category to
forums-then-texts or texts-then-forums and the problem dissolves.

`run:true` still never touches positions. `lockPermissions` stays false
everywhere — re-parenting must never rewrite a channel's own overwrites.

### PDF source auto-seeded

`buildAllSetup` sets `docs_repo` to `wolffewrought/DDice` when nothing is
configured — the repo that ships all six books at its root — so the two PDF
channels fill themselves within the half hour instead of sitting empty until
someone finds `/config channels docs`. The watcher fires 30s after boot and
every 15 minutes; a fork overrides with `/config channels docs repo:`.

### Portrait migration — `/gm check portraits:true`

Moves every stored NPC face into its category thread in the portrait forum
and repoints the NPC row at the re-hosted copy, making the forum the
canonical host. Discord signs attachment URLs with an expiry now, so
recovery is tiered: stored URL first; failing that, walk the source
channel's history for the attachment id and take the freshly signed URL;
only when both fail is the NPC named on the lost list. Idempotent by
`npc_portrait_posts` — live posts kept, re-homed NPCs moved, hand-deleted
posts replaced. Reads the old channel, never writes to it.

Two live faults found on first real run, both fixed and pinned. The
kept-check originally sniffed the stored URL for the thread id and fell
through to a fresh post when the sniff failed — duplicating the same face
into the thread on every run. **The record is the truth now**: a live
recorded message is kept and merely repointed at its freshly signed
attachment URL; nothing is ever reposted while the recorded message stands.
And `npc_orders` keys prefixes case-sensitively while the wear-time lookup
is `COLLATE NOCASE`, so `Black knight` beside `Black Knight` was one face
with an arbitrary winner — serving the stale dead URL after a fresh upload.
`setOrderFace` now collapses case-variants before writing, and the
migration's verdict folds stale variants into their healthy sibling instead
of telling the GM to re-upload a face they just set.

An export/delete/import round trip exposed three linked faults, all fixed:
`npcFace` read the order only from a pipe in the *name*, never from the
sheet's `order_name` — so a plain-named White Knight never inherited the
White Knight face, and pipe-named NPCs only appeared to inherit because
their personal face masked the gap. The chain is now personal → sheet order
→ name prefix → blank. The export payload never carried `image_url`, so
import rebuilt NPCs faceless; it now travels as `image`, behind a validator
that accepts only Discord CDN attachment URLs (imports are typed by hand —
the field must not make the bot wear arbitrary links; old payloads without
it import fine, faceless as before). And the migration filtered on
`image_url` alone, skipping exactly the resurrection case — an NPC deleted
and re-imported while their portrait still stands in the forum. It now
includes record-holders and repoints them from the live post.

Setting an order face is a bare-name caption (`White Knight`, no pipe) on an
image in the portrait bank. The set path now agrees with the wear-chain:
membership counts the sheet's `order_name` as well as pipe names, and a set
refreshes the webhooks of every wearer without a personal face.

**Order faces are deliberately not migrated** — `npc_orders` holds the
shared portrait each coloured order wears, not gallery entries. The verdict
therefore checks them: "safe to delete the old channel" is only said when
the lost list is empty AND no order face points outside the forum;
otherwise the channel is called load-bearing and the leaning prefixes are
named (re-upload each as `Order | Name` in the forum to free it).

The `/gm` budget margin pin moved 5400 → 6000 when this option landed
(5482/8000). Next trip of that line, fold `/gm check`'s options into a
group instead of moving the line again.

### Live-fire: `/gm test forum`

The structural pins prove the code says the right things; only Discord
proves it does them. `/gm test forum` runs the whole lifecycle against the
real API with `[test]`-prefixed fixtures: two categories open threads in both
forums, two NPCs land as entries, one moves home (the entry must change
threads), one is deleted (entry gone, thread stays), a category is deleted
(thread closes), then everything tears itself down. Each step reports ✅/❌
inline. Run it on a test server after any forum-path change.

### Category rename

`/npc categoryrename name: to:` renames **in place** — three UPDATEs across
`npc_categories`, `npc_category_members` and both thread tables. In place
matters: membership **rowids decide every member's home category**, so
delete-and-recreate would silently re-home NPCs whose first category this
is. The Discord thread and the forum tag follow, best-effort — thread
renames are rate-limited to ~2 per 10 minutes, so a second rename inside
that window keeps the mapping and the name catches up on the next sweep.
Renaming onto an existing category is refused; merging is `/npc
categoryassign` plus deleting the empty one.

### Portrait discoverability

`portraitHint(gid, npcName)` closes the loop: every NPC creation reply ends
with where to post their face — the exact category thread if the bank is a
forum, the channel if not, the config command if nothing is set.

## 7c · Patching discipline

Use `patchlib.py`. The house rule is "a failed assert persists nothing", and
`io.open(path, 'w')` breaks it: the file is truncated the moment it opens, so
an encoding error raised mid-write leaves zero bytes. `node --check` passes
on an empty file, so the loop reports green over a destroyed source. That
happened on 2026-08-10 — a mistyped surrogate escape (`\uD83C\uDFAD`
instead of `\U0001F3AD`) wiped `index.js`, and only a staged copy in the
outputs directory saved it.

`patchlib.save()` encodes the whole string to bytes first, refuses anything
implausibly small, writes to a temp file and renames it into place. The
target is never open for writing until the bytes exist.

Two habits alongside it: prefer literal characters over escapes when
anchoring on emoji, and never treat a passing `node --check` as proof a file
survived — check its size.

## 8 · Fixed 2026-08-10

**`sendLong` was declared twice**, twelve lines apart. The second won and
had lost the first's `if (!target) return` guard and its `.catch()`. Call
sites were written against the tolerant version — one hands it the result of
`channels.fetch()` unchecked — so a deleted channel took down the whole
interaction. Merged: the rich signature keeps `files` and `opts`, and
regains the guard plus a `console.error` so failures are visible rather than
silent. Pinned in `structuretest.js`.

Also this session: the whole verify loop rebuilt from scratch after the
previous sandbox was lost, and this document written so it cannot happen
again. **Commit `verify.js` and `HANDOFF.md` to the repo.**
