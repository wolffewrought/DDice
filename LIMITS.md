# DDice — Hard Limits Reference

Every ceiling future development can run into, with where the bot stands today
(2026-08-10, suite 595 — rebuilt; see HANDOFF.md §7.4). **Bold** rows are at or within one step of the wall.

## 1 · Command surface (Discord application commands)

| Limit | Value | DDice today |
|---|---|---|
| Global slash commands per app | 100 | 11 |
| **Subcommands + groups per command** | **25** | **measured 2026-08-10: npc 24 · quest 23** — both within two of the wall; the next leaf on either must join a group. config 2 · gm 14 · char 8 · fight 17 · standing 3 groups |
| Subcommands per group | 25 | largest group: standing merit 9 |
| Options per (sub)command | 25 | largest: /quest create ~10 |
| Choices per option | 25 | largest: Knight order 9 |
| **Combined chars per command** (all names + descriptions + choice values, serialized) | **~8000** | **measured 2026-08-10:** config 5266 · gm 5168 · char 4691 · quest 4176 · npc 3740 · fight 3087 — grown since 2026-08-06 but all still under two thirds. `verify.js` measures this every run and prints the table; count the text a human wrote, **not** `JSON.stringify` length, which reads roughly three times high |
| Command / subcommand / option name | 32 chars, `a-z0-9-_`, no spaces | why `/gm test` is a group, not a name |
| Option & choice descriptions | 100 chars | several sit near it |

**Consequences already live:** none — every crowded command has been folded
(config → channels/mechanics groups, quest → run group, fight → act menu).
New verbs join their group; the wall is history until a single group nears 25.

## 2 · Interactions, modals, autocomplete

| Limit | Value | DDice today |
|---|---|---|
| First response window | 3 s | deferReply used on slow paths (gm heal, questplanning setup) |
| Interaction token life / followups | 15 min | long loops must finish inside it |
| **Modal rows** | **5** | **quest create & edit use 5/5** — a sixth field is impossible; numbers can never join the modal, which is why they ride the customId / stay slash-side |
| Modal TextInput value | 4000 chars | **SHARP EDGE:** edit prefill slices legacy text >4000 to fit — saving then truncates it. Inline-authored objectives/lore longer than 4000 lose the tail on a modal edit. Activity scripts: the whole-script box opens only when the source fits; longer ones edit scene by scene (a block over 4000 is refused, not sliced), or as a file |
| Modal title / input label | 45 chars | edit title sliced |
| Modal placeholder | 100 chars | |
| showModal rules | must be the FIRST response; cannot defer-then-show; cannot show from a modal submit | activity + quest modals comply |
| Modal label components (discord.js 14.22+) | 5 per modal; a label wraps one text input or select; old action-row modals still accepted | two boxes use the label style, both able to reach **5/5**: `/npc say` (action, speech, To picker of 25, Groups when there are any, Interaction when there are activities) and `/rp` (action, speech, Roll, Dice, and a GM's To picker); `package.json` floor `^14.27.0`, `engines` node >=20 |
| **customId** | **100 chars** | activity ids carry the run key beside the presser (`storyrr:<uid>:<rk>:<scene>:<stat>:<next>:<n>`), so a scene name over ~20 characters risks the ceiling; the shelf and NPC buttons use ten-hex keys instead of names |
| **customId (gm dc)** | **100 chars** | **BREACHED by `/gm dc`:** `dcroll:` carries twelve fields including two free-text options, so a long `on_fail`/`on_success` overflows and the reply throws — and a colon inside either shifts every field in the `split(':')`. See HANDOFF.md §7.1. Elsewhere fine: `questcreate:m:p:h:style` well under, values never contain `:` (styleParts.join defends) |
| Autocomplete | ≤25 suggestions · 3 s · name ≤100 · string value ≤100 | quest-number branch slices 25; suggestion source query LIMIT 100 |
| Select menu options | 25 | the shelf's Edit-scene pick lists the first 25 scenes; `/activity edit scene:` reaches the rest; the NPC box's Groups list shows the first 25 orders and associations with someone living (orders first); its To picker and the GM's /rp picker take 25 people |
| Mentions per message | 100 users in `allowedMentions` | `ADDRESS_CAP` 50 on one NPC or GM /rp line, the rest named back to the GM as not pinged |
| Story scroll | 150 events, 12000 characters | a recorded run's table talk shares them with every other beat — a long recorded session is cut at the cap; the GM record only counts talk |
| Forum tags | 20 | the activity shelf asks for nine and only adds what fits; NPC pages the categories |

## 3 · Messages, embeds, components

| Limit | Value | DDice today |
|---|---|---|
| Message content | 2000 chars | replyLong/sendLong chunk; roster starter sliced |
| Embed totals | 6000 all · 4096 description · 256 title · 25 fields · 1024/field | roll cards & quest embeds comfortable |
| Action rows per message | 5 | activity CHOICE scenes: more than five choices is refused by the parser (2026-10-20); practice adds a second row of force buttons; the board holds 25 Play buttons at most |
| Buttons per row / label | 5 / 80 chars | |
| Reactions, attachments | 20 each | backup exports single-file |

## 4 · Threads & forums

| Limit | Value | DDice today |
|---|---|---|
| **Available tags per forum** | **20** | pipeline claims 6; a GM's own tags share the pool — `ensurePlanTags` will fail to add missing ones past 20 |
| **Applied tags per thread** | **5** | `syncPlanStage` slices to 5 — a GM with 4+ hand tags can silently push the stage tag out |
| Thread name | 100 chars | sliced everywhere |
| Auto-archive | 10080 min max (7 d) | used everywhere; wakeThread compensates |
| Active threads per guild | 1000 | thread-per-quest + books + audit books + char pages all share this pool — a very large old server could approach it; archived threads don't count |
| Forum pinned posts | historically 1 per forum | six books all call `.pin()` catch-guarded — **verify live which actually pin; ordering may need the index books unpinned** |
| Starter message | shares thread id in forums | load-bearing: quest post plumbing depends on it |

## 5 · Webhooks (NPC voices)

| Limit | Value | DDice today |
|---|---|---|
| **Webhooks per channel** | **15** | per-channel NPC webhooks — a channel where 15+ distinct NPCs have spoken hits the wall unless the bot reuses one webhook per channel (it should; verify before adding per-NPC webhooks) |
| Webhook name | 1–80, no "discord"/"clyde" | NPC named "Discord Devil" would fail — no guard today |
| Webhook posts | ~30/min/channel bucket | rapid `[ACTIVITY]` AS-scenes or npc say bursts can throttle |

## 6 · Rate limits & registration

| Limit | Value | DDice today |
|---|---|---|
| Global REST | 50 req/s | sequential awaits keep us far under |
| **thread.setName** | **~2 per 10 min per thread** | quest edit renames two threads per save — fine once, but repeated renames of the SAME quest inside 10 min silently fail (catch-guarded). Don't build anything that renames threads on a timer |
| channel.edit family | similar tight buckets | tag syncs are setAppliedTags (same family) — batched, low frequency |
| Guild command registration | 200 create actions/day/guild | one PUT per restart = one action; many restarts/day still fine |
| messages.delete/send in book moves | normal buckets | delete-and-repost per stage change is 2 calls — fine |
| Initiative turns (2026-11-07) | normal buckets | one send per turn, one edit of the order card, a button strip on the card before; a reminder once a turn — far inside the buckets |
| GM run archive header | normal buckets | edited at run start, pause, resume, finish and hourly; the thread name is set only when it changes (see thread.setName) |

## 7 · Data & files

| Limit | Value | DDice today |
|---|---|---|
| SQLite row / TEXT | 1 GB theoretical | JSON columns (grapples, effect_state, party, books map) tiny |
| better-sqlite3 | synchronous | long loops (gm heal global) block the event loop briefly — acceptable at current server sizes |
| quest_runs / quest_events growth | unbounded | history renders all runs via replyLong; fine to thousands. `/quest start` wipes prior events per run |
| fetchBytes cap | 512 KB | activity file: route; larger scripts refused |
| Attachment upload (bot) | 25 MB (boost-dependent) | DB backups: watch the .db size on old servers |
| index.js | ~892 KB, single file | node fine; the real coupled wall is §1's 8000-char command JSON, not file size |

## 8 · Build & test pipeline (self-imposed)

| Limit | Where | Note |
|---|---|---|
| Test stub validations | verify.js §3 | throws on >25 options, missing descriptions, required-after-optional, over-long customIds and labels; supports subcommand groups — new Discord builder features must be taught to the stub first |
| PDF table cells | make_pdfs.py table renderer | **no markup** — `<b>` renders literally (fixed once already); bold only in `p`/`note` |
| PDF code-row widths | manual `\n` wraps ~52 chars | rows must be pre-wrapped or they overflow the column |
| Duplicate-block scanner | verify.js §2.1 | fires at ~256 identical chars — shared helpers required (questTextRow exists for this reason) |
| Scanners need node internals | verify.js | run with `node --expose-internals`; it parses with node's bundled acorn, and the sandbox has no network to fetch one |
| Verify loop | verify.js | parse → 4 scanners → 3 harnesses, one file. ERROR fails; WARN needs a human. The twelve standing warnings are listed in HANDOFF.md §6 |
| Patch discipline | house rule | exact-string anchors + count asserts + write-at-end; a failed assert persists nothing |

## At the ceiling right now
1. **Quest modals — 5/5 rows.** Text fields are full; anything new rides options or customId.
   The `/npc say` box and a GM's `/rp` box can reach 5/5 labels too (2026-11-06).
2. **Applied forum tags — 5/thread** with GM hand-tags competing.
3. **`/npc` 24/25 and `/quest` 23/25 leaves.** The next subcommand on either
   must join a group. config and gm are already folded.

## Sharp edges to remember
- A `customId` built from user text must budget the 100-char ceiling *and* exclude `:`.
- A message's buttons are kept by an edit only because the edit sends content alone; `/edit` relies on it for lines carrying Reply, GM or Interaction.
- Thread renames are near-once-per-10-min; never automate them.
- Forum pin behaviour across six books needs one live verification.
- Typing holds a turn only through the `GuildMessageTyping` intent (not privileged). A modal sends no typing: the press that opened a fight form holds the turn, and fifteen minutes inside an open form the clock acts.
- The turn clock acts on the second while the bot is up (a wake set after each minute tick for the next mark inside the minute); after an outage every quiet turn is acted on at the first tick, one step each.
- `characters` has no name column: a 5e export carries the name, an import ignores it.
- `/rp roll:` answers a called check only on a plain ability; a skill or a saving-throw card is answered by its own button.
- The 🎭 GM answer box has no Interaction pick: the NPC's default activity button rides under the answer.
- A held roll is run again from what was asked, not from the moment: a typed `rra` rerolls whatever roll is last by the time it is allowed, and a denied fight command answers in the channel (what would have been the player's alone is said aloud to them).
- `/roll action:` ignores `mode:` (the fight bridge reads `roll:`), so it is never held — and never rolls with advantage either; since build Q it says so.
- An allowed Roll that opens a form stays live until the form comes back or the ten minutes run out; a form opened in time still rolls with advantage after the button has gone.
- A feint's or a deception's price in a fight is the fight's flag: it waits for the fighter's next fight roll, and goes with the fight if it ends first. Outside a fight it shares the sheet's one mark with a GM's 🔼 or 🔽: whichever is set later stands. An NPC's sheet mark is the same one slot.
- The Break free and Stay buttons go from the hold card once it is answered — remembered in memory, so a card from before a restart keeps them, and a late press is told no hold is waiting. A reroll of the hold's roll changes the total to beat; a 20 is read at the answer, and a 1 slips the hold at once.
- In a fight a feint re-arms on your own turn's action (an attack, a grab, a disarm, Maintain, Escape), flat or not; a defence roll does not, flat or not. A retrieval is no roll and re-arms nothing.
- A 5e skill check or saving throw does not strip the stat for a flat mark (a 5e sheet only gets one from a GM's check outcome).
- A custom `/roll` standing in for a fight roll counts its first die as the natural, read against 20 whatever the dice: a d100 that shows 20 is a natural 20, and lands whatever the totals.
- `/deception`'s form lives an hour, kept in `deception_forms` as well as memory; a submit after that says it has expired.
- `/fight rr` of a flat attack that carried a banked +2 reads it from the numbers: with a stat of exactly 2 it labels the reroll as an honest roll (the total is right either way).
- A natural on initiative marks the fighter's first turn, whenever it comes: one downed before it keeps the mark until their turn does come round; one who re-joins rolls afresh and keeps only the new roll's mark.
- A skip — `/fight skip`, `/gm override skip`, the clock's — is the whole turn: a natural 20's second action goes with it. The clock's attack for a quiet fighter is one of the two.
- Out of combat, `back` does not give back a natural 20's second Done or a natural 1's roleplay turn once spent.
- A level initiative follows the moment each roll was made; an order rolled before 2026-11-10 carries no moments, so a newcomer level with someone in it goes after them.
- A called fight's card stays open until Begin, Cancel or `/fight end` — or a day with nobody touching it, when it lapses — and no other fight starts in that channel meanwhile. With sign-ups open it never begins on its own.
- A called fight's Add NPCs takes NPCs only: a name with no NPC behind it is left out (an initiative order takes it, at d20 + 0).

- (build P, 2026-11-17) A roll waiting on Reroll or Keep holds the exchange: nothing lands, and the turn clock keeps it at its skip mark. A GM's Resolve keeps every open roll; a player's keeps only their own.
- (build P) A called check or a `/deception` held for Reroll/Keep lives in `roll_holds` for a week; it has no clock — a GM's Keep lands it.
- (build P) A `/gm effect` in the air holds no turn: the holder's turn passes when it lands, and only if it is still their turn then. Players' Defend uses their best defence stat, chosen for them.
- (build P) An NPC's own move picked by the auto-pilot goes through the players' runner; if the runner declines it, the NPC strikes or defends as ever.
- (build P) A player's Disarm and Deflect still work on NPCs only; an NPC's work on anyone.
- (build P) `/help category:rules` now prints the whole table across several private messages — it had been cut at 1,900 characters.

- (build Q, 2026-11-17) A post over 2,000 goes as several messages, lines whole where they fit, a longer one broken at a space; the buttons and files ride the last part. An edit cannot grow into a second message: one over 2,000 keeps its start and its foot and loses the middle (`fitEditText`).
- (build Q) A post's parts are known for 90 days (`post_parts`); after that `/edit` treats a part as a line of its own. A post in more than five parts opens five at a time, from the part picked. A part someone has deleted stops the parts form; a GM can take the rest down.
- (build Q) `/timer` rings in the channel it was set in; with that channel gone it rings nowhere. One due while the bot was away rings at boot, marked late (over 15 seconds). Its card says when it rang or who called it off.
- (build Q) The wind-down's hours are run time from the log (pauses excluded), not the wall clock; a run with nothing logged still shows its quiet hours.
- (build Q) 5e moves: the other side of a contest is rolled by the bot (the grip, the escape's holder); an NPC's skills are its ability modifiers alone. A hold only marks them held: the bot has no movement to stop. A feint's advantage waits for the feinter's next attack on that target, and goes with the fight if it ends first.
- (build Q) An NPC whose name holds "discord" or "clyde" speaks with a hair space after that word's first letter; copying its name out of Discord carries the hair space.

- (build R, 2026-11-17) The story is printed in DejaVu Sans (Latin, Greek, Cyrillic): a character it lacks prints as "?", and emoji are left out.
- (build R) Talk cut before build R is read back from the run's thread once, 150 lines a print at most (the rest the next time); a deleted or unreachable message keeps its cut line, marked so it is not asked for again.
- (build R) Raw reads every `*…*` as an action, so emphasis inside a sentence (`I *really* think so`) splits it into lines; two stars are bold, not an action; a straight `"` opens speech only at the start of a word.
- (build R) A `to:` choice holds 100 characters, Discord's ceiling: past that, type the rest by hand.
- (build R) gm-daily's list heads its thread in one message: when a restart opened the thread early, what will not fit in the head follows beneath the restart reports.
- (build R) gm-monthly's command use is the lifetime counts less the last report's; the first report counts from the beginning.
- (build R) A since-date where none was kept: an applicant from before build R takes the quest's creation, a run winding down takes its last activity, a draft takes when it was last written.
- (build S, 2026-11-17) Narration speaks through the channel's shared webhook as "Narration" with the bot's picture; where no webhook can be had, the bot says it with "📜 **Narration**" on top.
- (build S) `/edit` reaches the story only for lines posted from build S on: older `/rp` and NPC lines carry no post on the record and keep their first wording in the story.
- (build S) An edit that leaves a line no words — only the names pinged — takes it out of the story; a line taken out never comes back.
- (build S) A post in parts that loses a part in Discord itself keeps the words of the parts left, read again a moment after the deletion.
- (build S) What `/dd` named (channels, a person) waits for its box an hour, in memory: after a restart the box asks for `/dd` again.
- (build S) `/config` is at 6,599 of the builders' 6,600 tripwire (Discord's wall is 8,000): the next setting needs its channels group moved out, or the tripwire raised.
- (build T, 2026-11-17) The command books' sweep reads a channel's last fifty messages: a stray copy further back stays until someone deletes it.
- (build U, 2026-11-23) A hidden DC is kept 60 days (`hidden_dcs`): a button pressed after that refuses and asks for the check to be called again. A card from before build U carries its number in the button, as ever.
- (build U) A planted roll, a group roll or an NPC's called check held for Reroll or Keep has no clock: nothing lands until someone presses — a GM's Keep, or Call it for a group. The hold lives a week in `roll_holds`; one never answered never lands.
- (build U) The story's outcome lines are read off the settled card's words (`storyOutcomeOf`): a card worded a new way may let a line through, or leave one out.
- (build U) A post and its rolls stay on one page up to a whole page (44 lines); a longer block starts where it falls and runs on. A roll rides under a post only when it was made with it (a fight form, an `/rp` line, a stat roll answering a check there); a roll made apart stands as its own line.
- (build U) Only a roll of one d20 has a natural, at advantage or not: several dice, or any other die, print blue whatever they show.
- (build U) Rolls made before build U are not in the story; a fight before it shows what was logged then (an NPC's card).
- (build U) `/fight log scroll:true` prints in ink: the colours are the story's and the GM record's alone.
- (build U) Old roleplay lines keep the buttons they were posted with; ✍️ RP is on lines posted from build U on.
- (build U · `/run time`) An instance opens held: nothing is recorded, no time check or recap posts, and its party is not held out of a rest until `/run time start`. A held run never nags as idle; `/quest delete` drops one never started.
- (build U · `/run time`) The off-the-record warning lives in memory: its ✅ Confirm and ✖️ Deny lapse after 15 minutes and on a restart, and only whoever called the command may press them. On Confirm the command runs as typed and answers through follow-ups to the press; a step that opens a form cannot run from it.
- (build U · `/run time`) The run clock lands forward on the quarter-hour at start, pause, resume, wind-down and the end, so each pause, wind-down and end can add up to 14 minutes to what was played; `adjust by:` takes only whole quarter-hours and stops at nought. Wind-down stops the clock; `/run time resume` sets it going again.
- (build U · `/run time`) Runs already going when build U landed keep their clocks as they were; the quarter-hour applies from their next pause, resume, wind-down or end.
- (build V) `/instance`'s steps live in memory: a draft lapses fifteen minutes after its last press, and on a restart — the press says so, and `/instance` starts again. The campaign list shows the newest 25 open campaigns (the room's first); the chapter list the latest 24 parts, with the next.
- (build V) An older quest's form is optional and only reached by its button — Skip opens nothing; a time played that does not read is refused on the step, nothing else lost.
- (build V) The end card's terms are kept on the run, so two GMs see the same card; the last to set a thing wins. Who is paid is a dropdown of at most 25 — a bigger party is all paid. A run with nobody in it cannot be ended — `/quest delete` drops it.
- (build V) A title is typed in the end card's form; the form has no autocomplete, so it is not offered existing titles.
- (build V) Merits left blank on `/instance` are stored as 0 until the end card sets them; a board quest with no merits set shows **not set yet** on its card too.
