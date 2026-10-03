// Postgres beyond plain tables (the thirteenth assessment round,
// 2026-10-02): domain filters (B248) and a domain over an enum (B262),
// soft delete's partial uniques (B251),
// inheritance children and the publication (B250), the messages a partition
// or a trigger produced (B252), live queries through partition retention
// (B247) and over plain views (B257).
import { test } from '../runtime.ts';
import { readFileSync, rmSync } from 'node:fs';
import postgres from 'postgres';
import { createClient } from '../../src/mod.ts';
import { installPartitionMarks } from '../../src/cli/marks.ts';
import { unguarded } from '../../src/cli/session.ts';
import {
  ADMIN_URL,
  assert,
  assertContains,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  runCli,
  withDatabase,
} from './util.ts';
import { assertSame, assertThrows } from './asserts.ts';
import { join } from 'node:path';

// deno-lint-ignore no-explicit-any
type Loose = any;

const SCHEMA = `
create domain email_addr as text check (value ~ '@');
create domain seat_count as int check (value > 0);
create domain later_day as date check (value > '2000-01-01');
create table accounts (
  id serial primary key,
  email email_addr not null,
  seats seat_count not null default 1,
  since later_day not null default '2026-01-01',
  plan text not null default 'free',
  deleted_at timestamptz
);
create unique index accounts_email_live on accounts (email)
  where deleted_at is null;
insert into accounts (email, seats, plan) values
  ('a@x.io', 1, 'free'), ('b@x.io', 3, 'pro');
create view active_accounts as
  select id, email, plan from accounts where plan <> 'free';
create view active_pro as select * from active_accounts where plan = 'pro';
create type tier as enum ('basic', 'pro', 'team');
create domain account_tier as tier;
create domain paid_tier as account_tier;
create table members (
  id int primary key,
  tier account_tier not null,
  wanted paid_tier
);
create index on members (tier);
insert into members values
  (1, 'basic', 'pro'), (2, 'pro', 'pro'), (3, 'team', null), (4, 'pro', 'team');
create table badges (id int primary key, member_id int not null references members);
insert into badges values (10, 3), (11, 1), (12, 4), (13, 2);
create table plain_rows (n int);
create view plain_view as select n from plain_rows;
create view plain_view2 as select n * 2 as m from plain_rows;
create table keyed_rows (id int primary key, v text);
create view keyed_view as select id, v from keyed_rows;

create table events (
  id bigserial,
  at date not null,
  kind text not null,
  primary key (id, at)
) partition by range (at);
create table events_2026_09 partition of events
  for values from ('2026-09-01') to ('2026-10-01');
create table events_2026_10 partition of events
  for values from ('2026-10-01') to ('2026-11-01');
create table events_default partition of events default;
insert into events (at, kind) values
  ('2026-09-03', 'a'), ('2026-10-03', 'b'), ('2027-05-01', 'c');
create table docs (
  id serial,
  tenant text not null,
  body text,
  primary key (id, tenant)
) partition by list (tenant);
create table docs_a partition of docs for values in ('a');

create table vehicles (id serial primary key, name text not null);
create table cars (doors int) inherits (vehicles);
insert into cars (name, doors) values ('mini', 3);

create table notes (id serial primary key, body text not null);
create function quiet() returns trigger language plpgsql as $$
begin
  if new.body = 'quiet' then return null; end if;
  return new;
end $$;
create trigger notes_quiet before insert or update on notes
  for each row execute function quiet();
insert into notes (body) values ('loud');
`;

const entry = (importSource: string) => `
import type { DeletedAt, ModelEntry, View } from '${importSource}';
import type {
  AccountsBase,
  ActiveAccountsBase,
  BadgesBase,
  ActiveProBase,
  DocsBase,
  EventsBase,
  KeyedViewBase,
  MembersBase,
  NotesBase,
  PlainView2Base,
  PlainViewBase,
  VehiclesBase,
} from './models.base.ts';
export interface Account extends AccountsBase {
  deletedAt: DeletedAt<Date>;
}
export interface ActiveAccount extends ActiveAccountsBase {}
export interface ActivePro extends ActiveProBase {}
export interface PlainView extends PlainViewBase {}
export interface PlainView2 extends PlainView2Base {}
export interface KeyedView extends KeyedViewBase {}
export interface Event extends EventsBase {}
export interface Doc extends DocsBase {}
export interface Vehicle extends VehiclesBase {}
export interface Note extends NotesBase {}
export interface Member extends MembersBase {}
export interface Badge extends BadgesBase {}
export type Models = {
  account: ModelEntry<Account>;
  activeAccount: ModelEntry<View<ActiveAccount>>;
  activePro: ModelEntry<View<ActivePro>>;
  plainView: ModelEntry<View<PlainView>>;
  plainView2: ModelEntry<View<PlainView2>>;
  keyedView: ModelEntry<View<KeyedView>>;
  event: ModelEntry<Event>;
  doc: ModelEntry<Doc>;
  vehicle: ModelEntry<Vehicle>;
  note: ModelEntry<Note>;
  member: ModelEntry<Member>;
  badge: ModelEntry<Badge>;
};
`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A live surface's data, and a wait for a value. */
function live(sub: Loose) {
  const seen: Loose[] = [];
  const errors: Error[] = [];
  sub.on('data', (value: Loose) => seen.push(value));
  sub.on('error', (error: Error) => errors.push(error));
  return {
    sub,
    async until(expected: unknown, what: string) {
      for (let tries = 0; tries < 400; tries++) {
        if (errors.length > 0) throw errors[0];
        if (seen.length > 0 && seen[seen.length - 1] === expected) return;
        await sleep(20);
      }
      throw new Error(
        `timed out waiting for ${what} = ${expected}; saw ${
          JSON.stringify(seen)
        }`,
      );
    },
  };
}

test('beyond plain tables: domains, partial uniques, inheritance, partitions, views', async (t) => {
  await withDatabase('beyond', SCHEMA, async (url) => {
    const { dir, metadata, metadataPath } = await generateFixtureArtifacts(
      url,
      entry,
    );
    const setup = await runCli([
      'subscription-setup',
      '--url',
      url,
      '--publication',
      'cosmo',
      '--metadata',
      metadataPath,
    ]);
    assert(setup.code === 0, `subscription-setup failed: ${setup.err}`);
    const admin = postgres(url, { prepare: false, onnotice: () => {} });
    const client: Loose = createClient({
      cache: CACHE_OPTIONS,
      connection: url,
      metadata,
      subscribe: { throttle: 20 },
    } as never);
    try {
      await t.step(
        'B248: a domain filter list is cast to its base',
        async () => {
          const emails = (rows: Loose[]) => rows.map((row: Loose) => row.email);
          assertSame(
            emails(
              await client.account.findMany({
                where: { email: { in: ['nope', 'a@x.io'] } },
              }),
            ),
            ['a@x.io'],
            'a malformed element matches nothing',
          );
          assertSame(
            emails(
              await client.account.findMany({
                where: { email: { notIn: ['nope'] } },
                orderBy: { id: 'asc' },
              }),
            ),
            ['a@x.io', 'b@x.io'],
            'and excludes nothing',
          );
          assertSame(
            emails(
              await client.account.findMany({
                where: { seats: { in: [0, 3] } },
              }),
            ),
            ['b@x.io'],
            'an int domain the same',
          );
          assertSame(
            (await client.account.findMany({
              where: { since: { gt: '1990-01-01' } },
            })).length,
            2,
            'a date domain compares a value its check refuses',
          );
          await assertThrows(
            () => client.account.create({ data: { email: 'nope' } }),
            'email_addr_check',
            'writes keep the domain check',
          );
        },
      );

      await t.step(
        'B262: a domain over an enum compares as its enum',
        async () => {
          const ids = (rows: Loose[]) => rows.map((row: Loose) => row.id);
          const find = async (where: Loose, extra: Loose = {}) =>
            ids(
              await client.member.findMany({
                where,
                orderBy: { id: 'asc' },
                ...extra,
              }),
            );
          assertSame(
            metadata.models.member.columns.tier.decode,
            'enum:tier',
            'the column decodes as its enum',
          );
          assertSame(await find({ tier: 'pro' }), [2, 4], 'the shorthand');
          assertSame(await find({ tier: { neq: 'pro' } }), [1, 3], 'neq');
          assertSame(
            await find({ tier: { in: ['basic', 'team'] } }),
            [1, 3],
            'in',
          );
          assertSame(
            await find({ tier: { notIn: ['basic'] } }),
            [2, 3, 4],
            'notIn',
          );
          assertSame(
            await find({ wanted: 'team' }),
            [4],
            'a domain over the domain',
          );
          assertSame(
            await find({ tier: { $ref: 'wanted' } }),
            [2],
            'against a column of a domain over it',
          );
          assertSame(
            await find({ wanted: { eq: { $ref: 'tier', nullsEqual: true } } }),
            [2],
            'null-safe',
          );
          assertSame(
            await client.member.aggregate({
              _min: { tier: true },
              _max: { wanted: true },
            }),
            { _min: { tier: 'basic' }, _max: { wanted: 'team' } },
            'its min and max order as the enum',
          );
          assertSame(
            await find({}, {
              orderBy: { tier: 'asc' },
              cursor: { id: 2 },
              take: 3,
            }),
            [2, 4, 3],
            'a cursor walks it',
          );
          assertSame(
            ids(
              await client.badge.findMany({
                orderBy: { Member: { tier: 'desc' } },
                cursor: { id: 13 },
                take: 3,
              }),
            ),
            [13, 12, 11],
            'and through a to-one relation',
          );
          const pro = live(
            client.member.count({ where: { tier: 'pro' }, subscribe: true }),
          );
          await pro.until(2, 'the initial live count');
          assertSame(
            await client.member.updateMany({
              where: { tier: 'basic' },
              data: { tier: 'pro' },
            }),
            1,
            'a write filters on it',
          );
          await pro.until(3, 'the change reaches the live count');
          pro.sub.destroy();
        },
      );

      await t.step(
        'B251: a partial unique is unique among live rows',
        async () => {
          const base = readFileSync(join(dir, 'models.base.ts'), 'utf8');
          assertContains(base, 'email: Unique<');
          assertSame(
            metadata.models.account.liveUniques,
            ['email'],
            'the artifact records it live-scoped',
          );
          await client.account.update({
            where: { email: 'a@x.io' },
            data: { plan: 'team' },
          });
          await client.account.delete({ where: { email: 'a@x.io' } });
          await client.account.create({ data: { email: 'a@x.io' } });
          await client.account.delete({ where: { email: 'a@x.io' } });
          for (
            const [label, run] of [
              ['update withDeleted', () =>
                client.account.update({
                  where: { email: 'a@x.io' },
                  withDeleted: true,
                  data: { plan: 'x' },
                })],
              ['delete onlyDeleted', () =>
                client.account.delete({
                  where: { email: 'a@x.io' },
                  onlyDeleted: true,
                })],
              [
                'restore',
                () => client.account.restore({ where: { email: 'a@x.io' } }),
              ],
            ] as [string, () => Promise<unknown>][]
          ) {
            await assertThrows(
              run,
              '`email` is unique among live rows only (a partial index WHERE deleted_at IS NULL)',
              label,
            );
          }
          const restored = await client.account.restore({
            where: { id: 1 },
            select: { email: true },
          });
          assertSame(
            restored.email,
            'a@x.io',
            'by the primary key it restores',
          );
          // A bulk upsert on it conflicts with the live row alone.
          const count = await client.account.createMany({
            data: [{ email: 'a@x.io', plan: 'pro' }, {
              email: 'c@x.io',
              plan: 'pro',
            }],
            onConflict: { target: 'email', update: 'all' },
          });
          assertSame(count, 2, 'one updated, one inserted');
          const rows = await admin`
          select email, plan, deleted_at is null as live from accounts
          where email in ('a@x.io', 'c@x.io') order by id`;
          assertSame(
            rows.map((row) => [row.email, row.plan, row.live]),
            [['a@x.io', 'pro', true], ['a@x.io', 'free', false], [
              'c@x.io',
              'pro',
              true,
            ]],
            'the deleted twin untouched',
          );
        },
      );

      await t.step(
        'B250: inheritance children stay out of the publication',
        async () => {
          assertContains(
            setup.out,
            'public.vehicles: inheritance child public.cars is not published',
          );
          const published = await admin`
          select c.relname from pg_publication_rel r
          join pg_class c on c.oid = r.prrelid
          join pg_publication p on p.oid = r.prpubid
          where p.pubname = 'cosmo' order by 1`;
          assert(
            !published.some((row) => row.relname === 'cars'),
            'cars is not a member',
          );
          await admin`update cars set doors = 5`;
          await admin`alter publication cosmo add table cars`;
          try {
            await assertThrows(
              () =>
                client.vehicle.update({
                  where: { id: 1 },
                  data: { name: 'cooper' },
                }),
              'table "cars" is in a publication that publishes updates but has no replica identity',
              'the 55000 names the table and the fix',
            );
            await assertThrows(
              () => client.vehicle.delete({ where: { id: 1 } }),
              'publishes deletes but has no replica identity, so Postgres refuses every DELETE',
              'and a delete',
            );
          } finally {
            await admin`alter publication cosmo drop table cars`;
          }
        },
      );

      await t.step('B252: messages that name the cause', async () => {
        await assertThrows(
          () => client.doc.create({ data: { tenant: 'c', body: 'x' } }),
          'no partition of relation "docs" found for row (SQLSTATE 23514)',
          'a row no partition takes',
        );
        await assertThrows(
          () => client.note.create({ data: { body: 'quiet' } }),
          'note.create inserted no row — a BEFORE INSERT trigger on its table returned NULL',
          'a create a trigger suppressed',
        );
        await assertThrows(
          () =>
            client.note.update({ where: { id: 1 }, data: { body: 'quiet' } }),
          'note.update matched its row but wrote none — a BEFORE trigger',
          'an update a trigger suppressed',
        );
        await assertThrows(
          () => client.note.update({ where: { id: 99 }, data: { body: 'x' } }),
          'note.update matched no row (missing',
          'a plain miss is still a miss',
        );
      });

      await t.step(
        'B247: partition retention reaches a live query',
        async () => {
          assertContains(setup.out, 'public.__cosmo_marks → created');
          const count = live(client.event.count({ subscribe: true }));
          await count.until(3, 'the initial count');
          await admin.unsafe(`create table events_2026_11 partition of events
          for values from ('2026-11-01') to ('2026-12-01')`);
          await admin`insert into events (at, kind) values ('2026-11-03', 'd')`;
          await count.until(4, 'an insert into a new partition');
          await admin`truncate events_2026_09`;
          await count.until(3, 'a leaf truncated');
          await admin`truncate events_2026_11`;
          await count.until(2, 'a leaf created after setup, truncated');
          await admin.unsafe(
            'alter table events detach partition events_default',
          );
          await count.until(1, 'the default detached');
          await admin.unsafe(
            'alter table events attach partition events_default default',
          );
          await count.until(2, 'and attached again');
          await admin.unsafe('drop table events_2026_10');
          await count.until(1, 'a leaf dropped');
          count.sub.destroy();
          // A re-run finds everything installed.
          const again = await runCli([
            'subscription-setup',
            '--url',
            url,
            '--publication',
            'cosmo',
            '--metadata',
            metadataPath,
          ]);
          assert(again.code === 0, `re-run failed: ${again.err}`);
          assert(
            !again.out.includes('__cosmo_marks → created') &&
              !again.out.includes('event triggers'),
            `a re-run installs nothing:\n${again.out}`,
          );
        },
      );

      await t.step(
        'B257: a live query on a view follows its base tables',
        async () => {
          assertSame(
            metadata.models.activePro.reads,
            [{ schema: 'public', table: 'accounts' }],
            'through a nested view, the base table',
          );
          assertContains(
            setup.out,
            'public.plain_rows: a view reads it, but it has no replica identity',
          );
          const pro = live(client.activePro.count({ subscribe: true }));
          await pro.until(3, 'the initial count');
          await admin`update accounts set plan = 'pro' where email = 'b@x.io' and plan <> 'pro'`;
          await admin`update accounts set plan = 'free' where email = 'c@x.io'`;
          await pro.until(2, 'a base-table write');
          pro.sub.destroy();
          const keyed = live(client.keyedView.count({ subscribe: true }));
          await keyed.until(0, 'the keyed view');
          await admin`insert into keyed_rows values (1, 'x')`;
          await keyed.until(
            1,
            'a table no model covers, published for the view',
          );
          keyed.sub.destroy();
        },
      );
    } finally {
      await client.$disconnect();
      await admin.end();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const ROLE = 'cosmo_e2e_marks_role';

test('beyond plain tables: partition marks without a superuser', async () => {
  await withDatabase('beyond_role', undefined, async (url) => {
    const admin = postgres(url, { prepare: false, onnotice: () => {} });
    await admin.unsafe(`drop role if exists ${ROLE}`);
    await admin.unsafe(`create role ${ROLE} login password 'marks'`);
    await admin.unsafe(`grant create on schema public to ${ROLE}`);
    const asRole = postgres(
      url.replace(/\/\/[^@]*@/, `//${ROLE}:marks@`),
      { prepare: false, onnotice: () => {} },
    );
    try {
      await asRole.unsafe(`create table parts (
          id int, at date not null, primary key (id, at)
        ) partition by range (at);
        create table parts_1 partition of parts
          for values from ('2026-01-01') to ('2027-01-01')`);
      const metadata = {
        models: {
          part: { kind: 'partitionedTable', schema: 'public', table: 'parts' },
          ghost: { kind: 'partitionedTable', schema: 'public', table: 'ghost' },
        },
      } as never;
      const run = async (on: postgres.Sql) => {
        const lines: string[] = [];
        await installPartitionMarks(
          on,
          unguarded,
          metadata,
          (line) => lines.push(line),
        );
        return lines.join('\n');
      };
      const first = await run(asRole);
      assertContains(first, 'TRUNCATE mark trigger → 1 partition');
      assertContains(
        first,
        'partition DDL marks not installed — creating an event trigger takes a superuser',
      );
      // A superuser adds the event triggers; the role's next run is quiet.
      assertContains(await run(admin), 'partition DDL marks → event triggers');
      const again = await run(asRole);
      assert(!again.includes('not installed'), `quiet re-run: ${again}`);
    } finally {
      await asRole.end();
      await admin.unsafe(`drop owned by ${ROLE}`).catch(() => {});
      await admin.end();
    }
  });
  const cluster = postgres(ADMIN_URL, { prepare: false, onnotice: () => {} });
  await cluster.unsafe(`drop role if exists ${ROLE}`);
  await cluster.end();
});

test('beyond plain tables: a partial unique on another column is left out', async () => {
  await withDatabase(
    'beyond_partial',
    `create table archived (
       id serial primary key,
       code text not null,
       archived_at timestamptz
     );
     create unique index archived_code_live on archived (code)
       where archived_at is null;`,
    async (url) => {
      const { dir, metadataPath } = await generateFixtureArtifacts(
        url,
        (importSource) => `
import type { ModelEntry } from '${importSource}';
import type { ArchivedBase } from './models.base.ts';
export interface Archived extends ArchivedBase {}
export type Models = { archived: ModelEntry<Archived> };
`,
      );
      try {
        const again = await runCli([
          'generate',
          '--base',
          join(dir, 'models.base.ts'),
          '--entry',
          join(dir, 'models.ts'),
          '--metadata',
          metadataPath,
        ]);
        assert(again.code === 0, `generate: ${again.err}`);
        assertContains(
          again.err,
          'is a partial index (WHERE archived_at IS NULL), so its key repeats among the other rows — left out of the artifact; tag archivedAt `DeletedAt`',
        );
        const { metadata } = await import(`file://${metadataPath}`);
        assertSame(
          [
            metadata.models.archived.uniques,
            metadata.models.archived.liveUniques,
          ],
          [{}, undefined],
          'no group recorded',
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
