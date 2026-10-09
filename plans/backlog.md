# Backlog

Open items that are not milestone work: friction, gaps and ideas found while
using cosmo, with enough context to pick one up cold. Each item names where it
came from, what a user hits, and the candidate fix.

**When an item lands**, record what the build did in its entry (the commit, what
the fix turned out to be, what it found on the way), mark its heading
`(landed <date>)`, and move the entry — with its section intro, once the whole
section has landed — to the top of `plans/history/backlog-landed.md`. An item
decided against moves there too, with the reason in the entry and, where it
settles a contract, in the relevant spec. Numbering continues from the highest
B-number in the archive, or in this file (B423 at this writing).

Ordering within a section is by judged value, highest first. Assessment rounds
file their findings as one section each, newest first.

The twenty-fifth round (B404–B412) landed 2026-10-09, after the twenty-fourth
(B395–B402) and B403 (`LazyBytes`, requested), which landed the same day, the
twenty-third (B379–B394) and the twenty-second (B365–B378), which landed
2026-10-08, B364 (found building round 21), the twenty-first round (B353–B363),
the twentieth (B340–B352) and the nineteenth (B328–B339), which landed
2026-10-07, and the eighteenth (B318–B327), the seventeenth (B299–B310) and
B316/B317, the sixteenth (B290–B298), the fifteenth (B282–B289), the fourteenth
(B263–B278), the thirteenth (B244–B259, with B262), the twelfth (B233–B242, with
B243), the eleventh (B225–B232) and the tenth (B208–B224); all are archived in
`plans/history/backlog-landed.md`.

## The 1.0 surface swept again, formats that must last through 1.x, the upgrade to 1.0 executed, defaults and config fuzzed (assessment 2026-10-09, twenty-sixth round, the last before 1.0)

The round before 1.0 (the user's call, 2026-10-09: one last assessment, then
1.0). Each lens asks what becomes a breaking change once 1.0 ships, so every
item below is either cheap now and breaking later, or a promise
`docs/compatibility.md` would freeze unexamined. The lenses ran inline, with
Postgres 18 (`cosmo-postgis`, 5433) as the referee. Probes are in
`probe/round26/` (git-excluded): `surf/` (a schema with a `LazyBytes` and a
`Codec` column; `probe1.ts`–`probe4.ts`), `cli/` (`fuzz.mjs` with case files
`cases1.mjs`–`cases4.mjs`: each case runs the CLI in a fresh copy of the
project), `tasks/` and `blogup/` (the examples upgraded from v0.16.0). Scratch
databases are `cosmo_probe_r26_{a,s,c,t,b}`.

- **The 1.0 surface swept again** (`surf/probe1.ts`, `probe2.ts`). The last
  sweep was round 18; rounds 19–25 added `LazyBytes` / `BytesHandle`, `Codec` /
  `codecs`, `JsonNull`, `ConnectionError.retryable`, `BytesChangedError`, the
  `result-too-large` reason and `migrations.statementTimeout`. About 70 option
  and argument cases were run against each new surface and against the older
  options nested inside them.
  - **Held:** the top level and every `group()`-checked block (`connection`,
    `subscribe`, `cache`, `cache.reads`); the verbs' options, `stream`,
    `$disconnect` and `$transaction` (`retry` included); `codecs` entries'
    function checks and unknown names; `slice()` intake, which matches
    `Blob.slice` on `NaN`, strings, fractions and infinities as B412 intended;
    `JSON.stringify` of a handle (refused by name). Every type `pull` writes
    into a base file is on the covered public list, none of it machinery.
  - **The yield:** the option objects nested _inside_ a member that `options.ts`
    checks only as `'object'` (B413), and a covered key list with nothing
    holding it (B420).
- **Formats that must last through 1.x** (`blog/`, `surf/`). Everything 1.0
  writes that a 1.x process must read, or that two processes of different minors
  share: the artifact, the introspection cache, the ledger table, the
  publication's comment record, the relay wire, and the HA advertisement in
  `application_name`.
  - **Held:** the ledger. Inserts name their columns, reads go through
    `to_jsonb(l)`, and the `project` column arrived with
    `ADD COLUMN IF NOT
    EXISTS`, so a nullable column 1.x adds is invisible
    to 1.0. The artifact and cache gates refuse a newer version by name
    (`generate` on cache version 99: "upgrade cosmo to the release that wrote
    it"). The relay wire: the client ignores a frame type it does not know, the
    relay ignores unknown `hello` fields, and every frame a newer app may send
    (`register`, `register-delta`) or receive (`marks`) is negotiated through
    `hello`/`ready`, so an oversized transaction reaches a v0.16.0 app as the
    `m` change it already understands.
  - **The yield:** the publication record erases what a newer cosmo adds (B415),
    and the cross-process contracts are unwritten, one of them closed against
    growth (B416).
- **The upgrade to 1.0, done step by step** (`tasks/`, `blogup/`). Both examples
  went from v0.16.0 as committed to `main`'s build, following the `Unreleased`
  upgrading note literally: the old artifact first (format 3 reads;
  `generate --check` exits 1 and names `pull`), then `pull`, `generate`, `tsc`,
  `seed`, and the blog's whole script.
  - **Held:** both examples, every step, exit 0; the blog script ran end to end
    on the regenerated artifact. Of the `Changed` and `Fixed` entries since
    v0.16.0 that are absent from the upgrading prose, all but two are additions,
    message-only changes or fixes.
  - **The yield:** those two behaviour changes (B422).
- **Defaults and config fuzzed** (`cli/cases1.mjs`, `cases2.mjs`; about 120
  invocations). Malformed `cosmo.json` (types, empty strings, `__proto__`,
  duplicate keys, comments, out-of-range numbers), every command's flags with
  missing, empty, repeated and foreign values, and connection URLs.
  - **Held:** every structural error exits 2 and names the key, with no stack
    trace. Unknown keys and `Object.prototype` names are refused with the
    nearest key. Relay flags and durations are bounded. Credentials never appear
    in CLI output, `$metrics()`, the client's errors, or relay connection errors
    (`surf/probe3.ts`; secrets were the optional fifth lens, and nothing
    leaked).
  - **The yield:** usage errors that exit 4 or crash (B418), blank or oversized
    values read as something else (B419), the relay's priority range (B417), and
    connect-time refusals the CLI and client classify differently (B414).

**Settled 2026-10-09** (the user delegated both "to be settled alongside this
round"):

- **The policy lines in `docs/compatibility.md` stand as written.** A support
  window narrows only in a major and widens in any. Relation names stick to the
  committed cache (B318). The first has a consequence worth stating: Postgres 13
  (upstream end of life November 2025) and 14 (November 2026) stay inside 1.x's
  window, so dropping either one waits for 2.0. B421 gives the window the floors
  it lacks.
- **The exit rule:** this round is the last before 1.0. Its findings are built
  in one pass, the full gate runs, and 1.0.0 is cut straight from `0.17.0-dev`,
  with no v0.17.0 in between. That holds even though several items below break
  something (B413 and B419 refuse input that used to pass, and B414 would move a
  class), because 1.0 is the last point where that is free.

**Decided 2026-10-09** (the user delegated every choice, and settled macOS /
Windows themselves): build all eleven in one pass on one branch, in this order.
Wrong behaviour and the cross-version records come first, then the refusals,
then the page and the notes: B413, B415, B414, B419, B418, B417, B416, B420,
B421, B422, B423. B414 maps the connect-time refusals (option a). B416 writes
the proposed cross-version promise and makes the HA advertisement extensible.
B421 states Bun ≥ 1.4 and workerd from `compatibility_date` 2026-09-01, and
**takes macOS and Windows out of the 1.0 promise**. The user's call: "Shouldn't
promise, keep the jobs, we'll support macOS and Windows in the future". So
`os-smoke.yml` stays, and support arrives later as a widening, which the policy
allows in any minor. After the build, the gate, then the 1.0.0 release ritual.

### B413 — option objects nested inside a checked member still take any key: a `subscribe.relay` token typo connects with no token

- **Where from:** the 1.0 surface swept again (`surf/probe1.ts`, `probe2.ts`).
- **What a user hits:** `docs/compatibility.md` "Options" promises that "an
  option that is refused today (an unknown key at any depth, a wrong kind of
  value) stays refused". Every member below is accepted today, so 1.0 would
  freeze it open:
  - `subscribe.relay` is checked only as `'object'`. `{ url, tokn: 's' }`
    connects **with no token** (the relay answers 401 forever), `token: 5` and
    `matching: 'false'` (truthy) pass, and `url: null` throws a raw
    `TypeError: Cannot read properties of null (reading 'length')`.
  - `codecs['name']`: an unknown key beside `parse` / `serialize` is accepted.
  - `custom`: an unknown model key (`custom: { ownr: {} }`) and a field the
    model has no Custom column for (`custom: { owner: { bogus: fn } }`) are both
    accepted, where `scalars` and `codecs` refuse an unknown name.
  - `BytesHandle.stream({ chunk, bogus })` is accepted, and `stream(null)`
    throws a raw `TypeError` (`reading 'chunk'`). `bytes({ … })` ignores its
    argument.
- **Cause:** `options.ts` declares `relay`, `codecs`, `custom` and `scalars` as
  `'object'`, which checks the container only. `validateRelayOptions` reads
  `url` alone; `lazy-bytes.ts` reads `options.chunk` with no key check. B319
  closed the verbs' nested options, not these.
- **Candidate fix:** a `group()` for `subscribe.relay` (`url`: a string or a
  non-empty string list, `token`: string, `matching`: boolean), refused as
  `invalid-option` with the nearest name. A key check on each `codecs` entry
  (`parse`, `serialize`). `custom`: refuse a model key that is not a model and a
  field that is not that model's Custom column, as `scalars` and `codecs` do.
  `stream()`: refuse unknown keys and a non-object argument as `invalid-query`.
  A unit test per member, and a sweep test that walks the option schema with an
  unknown key at every depth, so the next nested member cannot ship open.

### B414 — a server that refuses the connection (too many connections, no such database, bad password) reaches the client as a raw `PostgresError`

- **Where from:** defaults and config fuzzed, followed into the client
  (`surf/probe4.ts`).
- **What a user hits:** one createClient, four ways to fail before the first
  statement:
  - `53300` too many connections (a role limit, `max_connections`, a pooler's
    cap) → `PostgresError`, `instanceof CosmoError` false, no `model` / `verb`;
  - `3D000` database does not exist → `PostgresError`;
  - `28P01` bad password → `PostgresError` (documented as a pass-through,
    `docs/errors.md` "What passes through");
  - `ECONNREFUSED` / `ENOTFOUND` → `ConnectionError`, `retryable: false`.

  The CLI reports all four as exit 3, "the database could not be reached". An
  app that alerts or backs off on `ConnectionError` misses `53300`, the capacity
  failure most likely to come and go. 1.0 covers "which failures map to which
  class", and B388/B389 moving a pass-through to a class needed an upgrading
  note — after 1.0 that move needs a major.
- **Candidate fix (decision needed):** **(a)** map a refusal at connection start
  to `ConnectionError`, which keeps the driver's error as `cause` and its
  SQLSTATE as `code`: `53300`, `3D000`, class `28`, and `57P03` (already
  mapped). `retryable` stays `false`, since no statement ran, so the class alone
  says "connect failed". The client and CLI then agree. **(b)** Freeze the
  pass-through, and write `53300` and `3D000` into "What passes through" beside
  `28000`. Recommendation: (a). The class is what code branches on, and `53300`
  is the case a retry loop or an alert is for.
- **Decided (2026-10-09, delegated by the user):** (a). `53300`, `3D000`, class
  `28` and the rest of a server's refusal at connection start are
  `ConnectionError`s with the driver's error as `cause` and its SQLSTATE as
  `code`, `retryable: false`, carrying `model` / `verb` like every mapped error.
  `docs/errors.md` moves `28000` out of "What passes through", the CHANGELOG's
  upgrading note names the class change (the B388/B389 precedent), and
  `specs/errors.md` maps the codes.

### B415 — `subscription-setup` rewrites the publication comment from scratch: a key a newer cosmo records there is erased by an older one

- **Where from:** formats that must last through 1.x (`blog/`, against
  `cosmo_probe_r26_a`).
- **What a user hits:** the publication's comment is the shared record of which
  project wants which table (B263). Set it to
  `{"cosmo.members":{…},"cosmo.future":{"x":1}}`, as a 1.x cosmo that records
  one more fact there would. `subscription-setup` on `main` then rewrites it to
  `{"cosmo.members":{…}}`, and `cosmo.future` is gone. Two apps on one database
  at different minors is exactly what the record is for, and `migrate`'s
  reconcile runs this on every deploy. The same run also printed
  `publication "cosmo" is up to date` while it rewrote the record (here the
  member list changed too).
- **Cause:** `subscription.ts#writeMembers` writes
  `JSON.stringify({ [MEMBERS_KEY]: members })`. `readMembers` parses the whole
  comment but returns only `cosmo.members`.
- **Candidate fix:** `readMembers` returns the parsed object, and `writeMembers`
  replaces `cosmo.members` in it, keeping every other key. A comment that is not
  cosmo's JSON is still replaced, with the existing line. Count a record rewrite
  as a change, so "up to date" is true. Pin: an e2e with a foreign key in the
  record that survives a reconcile that changes the member list.

### B416 — what a relay, its apps and an HA set promise each other across 1.x minors is unwritten, and the HA advertisement cannot grow

- **Where from:** formats that must last through 1.x (`src/client/relay.ts`,
  `src/relay/mod.ts`, `src/relay/preference.ts`).
- **What a user hits:** `cosmo relay` runs as its own deployment, so a fleet
  will run a relay and its apps, or two relays of an `--ha` set, at different
  1.x minors. `docs/compatibility.md` covers the CLI's commands and flags but
  says nothing on:
  - whether a 1.x app and a 1.y relay interoperate;
  - the relay's HTTP endpoints (`/healthz`, `/metrics` JSON, the Prometheus
    names such as `oversized_transactions_total`, `/v1/step-down`), which
    dashboards and alerts are built on;
  - whether HA peers of different minors recognise each other.

  The code already holds most of a sound rule (see the lens notes above). The
  exception is the HA advertisement, which is anchored
  (`/^cosmo-relay (leader|standby) p=… s=… id=…$/`). A 1.1 relay that adds a
  field to its label is not a peer to a 1.0 relay: preference and failback
  degrade silently across a rolling upgrade. And the label is already up to 53
  of `application_name`'s 63 bytes.
- **Candidate fix (decision needed):** write the rule into
  `docs/compatibility.md` "Where it runs" or a new "Between processes" section:
  - **Proposed:** a relay and an app of the same major interoperate in either
    order of upgrade. Frames and `hello` fields a minor adds are negotiated, an
    app ignores a frame type it does not know, and the subprotocol
    `cosmo-relay.1` changes only in a major. HA peers of the same major
    recognise each other. The relay's `/metrics` JSON and Prometheus names get
    `$metrics()`'s terms: a key or name may be added in any release, and an
    existing one keeps its meaning.
  - Then make `parseAdvertisement` accept trailing `key=value` fields, and
    shorten the fixed part (`cosmo-relay` → a shorter prefix only if decided
    now, since the prefix is the `LIKE` filter) so a minor has bytes to grow
    into.
  - Pins: a unit test that a label with an extra field parses, and that a
    `ready` with an unknown key and an unknown frame type are ignored.
- **Decided (2026-10-09, delegated by the user):** the proposed promise, in a
  new "Between processes" section of `docs/compatibility.md`: a relay and an app
  of the same major interoperate in either order of upgrade; what a minor adds
  to the wire is negotiated through `hello` / `ready`, an app ignores a frame
  type it does not know, and `cosmo-relay.1` changes only in a major; HA peers
  of the same major recognise each other; the relay's `/metrics` JSON and
  Prometheus names are covered on `$metrics()`'s terms (added in any release, an
  existing one keeps its meaning). The publication record (B415) is named there
  too: a cosmo keeps the keys of it that it does not know. `parseAdvertisement`
  accepts trailing `key=value` fields; the `cosmo-relay` prefix stays (it is the
  `LIKE` filter every released relay polls with), so the growth room is what the
  bounded priority (B417) leaves. Pins as listed.

### B417 — a relay `priority` past nine digits makes that relay invisible to its HA set

- **Where from:** defaults and config fuzzed (`cli/cases2.mjs`, then
  `preference.ts` directly).
- **What a user hits:** `relay.priority` and `--ha-priority` are documented as
  "any integer". `advertise({ priority: 1e9 })` writes `p=1000000000`, which
  `parseAdvertisement` rejects (`p=(-?\d{1,9})`). Priorities `1e9`, `2^40` and
  `-1e10` all advertise a label no peer parses, so the process drops out of its
  set's preference and failback without a word. `1e21` would advertise as
  `p=1e+21`.
- **Cause:** `config.ts` checks `Number.isInteger` only, and
  `main.ts#integerFlag` has no bound. The comment at `preference.ts` "the widest
  priority included" assumes a nine-digit range nothing enforces.
- **Candidate fix:** bound priority to ±999,999,999 in `config.ts` and the flag
  (exit 2, naming the range), and say so in `specs/relay-ha.md` and `--help`.

### B418 — usage errors that exit 4 or crash, where the CLI's exit-code table says 2

- **Where from:** defaults and config fuzzed (`cli/cases1.mjs`, `cases2.mjs`).
- **What a user hits:** 1.0 covers the exit codes (2 is "usage or configuration
  error"). Each of these is a usage error that exits 4, most with a raw runtime
  message:
  - `"url": "env:"` → exit 4 `cosmo: TypeError: Key is an empty string.`;
  - `"models": { "base": "" }` → exit 4
    `EISDIR: illegal operation on a directory`;
  - `migrate new ''`, `../x`, `a/b`, `add users`, `añadir` → exit 4
    `… is not a valid name`; `migrate new` with a 300-character name → exit 4
    raw `ENAMETOOLONG`;
  - `migrations.lockTimeout` / `migrations.statementTimeout` of `3e9` pass the
    config check (safe integer) and fail at the first file, after connecting,
    with the server's `invalid value for parameter "lock_timeout"` (exit 4).
    Every relay duration is bounded at 2,147,483,647 ms by the config check
    (B385); these two are not.

  Smaller: `cosmo --version x` ignores the stray positional, and
  `subscription-setup --drop-slot ""` exits 0 ("does not exist").
- **Candidate fix:** `env:` with an empty name, and an empty path in any
  path-valued key or flag, are `UsageError`s. `migrate new`'s name check throws
  `UsageError` and caps the name so the file name stays under 255 bytes. Bound
  `lockTimeout` and `statementTimeout` at `MAX_TIMER_MS` as the relay's
  durations are (Postgres's own cap is the same `INT_MAX`). Refuse a positional
  after `--version`, and an empty `--drop-slot`. Pins in `cli_test` /
  `config_test`.

### B419 — blank and oversized values the config takes and reads as something else: an empty `project` is an identity of its own

- **Where from:** defaults and config fuzzed (`cli/cases1.mjs`, `cases3.mjs`,
  `cases4.mjs`).
- **What a user hits:**
  - `"project": ""` is accepted and tags every ledger row `''`. That is not
    "unset": `ledger.ts#ownRows` compares against `project ?? null`. Delete the
    empty key, thinking it meant nothing, and every applied file reads as
    another project's, so `migrate` refuses them by name. `"project": "  "` is a
    third identity. The compatibility page calls `project` an identity, so 1.0
    would freeze all three as distinct.
  - `"migrations": { "dir": "" }` reads the project root as the migrations
    directory: `migrate status` exits 0 with "0 pending".
  - `"import": ""` / `generate --import ""` writes `from ''` into the generated
    module.
  - `"migrations": { "table": <64+ bytes> }` is accepted, and Postgres truncates
    it to 63. Two configs whose names differ after byte 63 share one ledger:
    `t×63+y` reads the history `t×70` applied as its own (`cases4.mjs`).
    Savepoint names are already refused past 63 bytes (B384).
- **Candidate fix:** refuse an empty or whitespace-only `project`, `import`,
  `migrations.dir` and every other string key that names something (exit 2,
  "leave it out for the default"). Refuse a `migrations.table` past 63 bytes.
  Pins in `config_test`.

### B420 — `docs/compatibility.md`'s `cosmo.json` key list misses `migrations.statementTimeout`, and no test holds the CLI's surface to the page

- **Where from:** the 1.0 surface swept again.
- **What a user hits:** "The CLI" lists the covered `cosmo.json` keys, and
  `migrations.statementTimeout` (B411, round 25) is not among them. 1.0 would
  ship a key the page leaves uncovered. The exports have
  `tests/unit/surface_test.ts`. The config keys (`config.ts#KEYS`), the
  commands, the flags (`main.ts`'s option table) and the exit codes have
  nothing: B411 added a key, and nothing failed.
- **Candidate fix:** list the key, and extend `surface_test` with
  `<!-- surface: cosmo.json keys -->`, `… cli commands`, `… cli flags` and
  `… exit codes` blocks, read from `KEYS` and the flag table, so adding any of
  them means editing the page in the same change. The relay block's keys are
  listed rather than covered as "the `relay` block".

### B421 — the support window has no floor for Bun or workerd, and "narrows only in a major" makes that a promise for every version

- **Where from:** the 1.0 surface swept again, settling the window policy
  (above).
- **What a user hits:** "Where it runs" says "the client on Bun and on workerd"
  with no version. CI runs `bun-version: latest` (`ci.yml`, two jobs) and
  wrangler `^4.130.0` (`tests/workers`, `compatibility_date: 2026-09-01`). With
  the policy settled, an unbounded window means every Bun and every workerd, and
  a later fix that needs a newer Bun would narrow it in a minor. Locally the
  suite runs on Bun 1.4.2 and workerd 1.20260908.1.
- **Candidate fix (decision needed: the floors):** state "Bun ≥ 1.4" and
  "workerd with a `compatibility_date` of 2026-09-01 or later (wrangler ≥
  4.130)", or whatever floor you choose. Pin one CI job of each to the floor
  (Bun `1.4.x`, wrangler at its exact floor) beside `latest`, as Node and Deno
  are pinned, and have a unit test hold the page's numbers to CI's.
- **Decided (2026-10-09):** the floors as proposed (delegated): Bun ≥ 1.4, and
  workerd with a `compatibility_date` of 2026-09-01 or later (wrangler ≥ 4.130).
  One CI job of each pinned to the floor beside `latest`, and a unit test
  holding the page to CI's numbers. **And, the user's own call, macOS and
  Windows leave the 1.0 promise.** "Where it runs" says Linux. A sentence says
  `os-smoke.yml` runs the unit suite and a CLI smoke on macOS and Windows and
  that they are not yet covered, and that a minor may cover them (a window
  widens in any release). The B352 entry in `CHANGELOG.md`'s `Unreleased`
  ("macOS and Windows are supported") is reworded to match. `os-smoke.yml` stays
  as it is.

### B422 — the upgrading note leaves out two behaviour changes: `23001` is now a class, and `retry` re-runs on a lost connection

- **Where from:** the upgrade to 1.0, done step by step (a script over
  `CHANGELOG.md`'s `Unreleased`: the B-numbers of `### Changed` and `### Fixed`
  against the upgrading prose).
- **What a user hits:** two changes to what working code observes are absent
  from the note, which is the one place a 0.16 user reads:
  - **B367:** `23001` (`ON DELETE RESTRICT`) is a
    `ForeignKeyError { kind: 'referenced' }`; it passed through as the driver's
    `PostgresError`. The note names B388 and B389, the same kind of move.
  - **B343:** `$transaction`'s `retry` now re-runs the callback on a
    `ConnectionError` with `retryable: true` as well as on a `ConcurrencyError`.
    A callback with an outside side effect (an email, a webhook) can run twice
    where it ran once.

  The rest of the entries absent from the note are additions, message-only
  changes, or fixes whose old behaviour nobody could rely on.
- **Candidate fix:** two sentences in the note.

### B423 — a `Codec` on a column with a default needs `Auto<Codec<…>>`, which the guide never shows, and the error is a raw assignability message

- **Where from:** the 1.0 surface swept again (building `surf/`).
- **What a user hits:** a `text` column with a `DEFAULT` pulls as
  `Auto<string>`. `labels: Codec<'csv', string[]>` in the entry fails
  `generate`'s type check with
  `Property '__auto' is missing in type 'String &
  CodecTag<"csv", string[], string>' but required in type 'AutoTag'`.
  `Auto<Codec<'csv', string[]>>` works. `docs/extensible-scalars.md` "Columns
  stored as an encoding" shows `Nullable<Codec<…>>` and no `Auto`.
- **Candidate fix:** one line and an example in the guide (a codec keeps the
  pulled wrappers outside it: `Auto<Codec<…>>`, `Nullable<Codec<…>>`), checked
  by `check:docs`.
