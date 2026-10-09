// specs/errors.md: real violations of every mapped kind against the fixture
// database — unique (single, compound, primary key), foreign key (missing
// parent, referenced parent), not-null, check, exclusion, a data exception,
// a serialization failure across two connections, and the not-found cases —
// outside and inside $transaction, and through a MutationStream. Everything
// else passes through as the driver's error.
import { test } from '../runtime.ts';
import { rmSync } from 'node:fs';
import postgres from 'postgres';
import {
  CheckViolationError,
  ConcurrencyError,
  ConnectionError,
  CosmoError,
  createClient,
  DatabaseError,
  DataError,
  ExclusionViolationError,
  ForeignKeyError,
  NotFoundError,
  NotNullViolationError,
  SchemaDriftError,
  UniqueViolationError,
  ViewNotPopulatedError,
} from '../../src/mod.ts';
import {
  assert,
  CACHE_OPTIONS,
  generateFixtureArtifacts,
  readFixtureSql,
  readSeedSql,
  withDatabase,
} from './util.ts';
import { assertSame } from './asserts.ts';

// deno-lint-ignore no-explicit-any
type Loose = any;

const CUSTOM = {
  user: {
    resolvers: {
      totalFBFriends: { resolve: (rows: Loose[]) => rows.map(() => 0) },
      mutualFriends: { resolve: (rows: Loose[]) => rows.map(() => 0) },
    },
  },
  place: {
    expressions: {
      distance: { sql: (s: Loose) => s`0` },
      nameLength: { sql: (s: Loose) => s`length(name)` },
    },
  },
};

/** Run `fn`, return what it threw (fail when it did not throw). */
async function thrown(fn: () => Promise<unknown>): Promise<Loose> {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected an error, got none');
}

test('errors: typed database errors', async (t) => {
  await withDatabase(
    'errors',
    `${readFixtureSql()}\n${readSeedSql()}`,
    async (url) => {
      const { dir, metadata } = await generateFixtureArtifacts(url);
      const admin = postgres(url, { prepare: false });
      const sql = postgres(url, { max: 1 });
      const client: Loose = createClient({
        cache: CACHE_OPTIONS,
        connection: sql,
        metadata,
        defaultLang: 'en',
        custom: CUSTOM as Loose,
      });
      const newUser = (email: string, extra: Loose = {}) => ({
        name: 'N',
        email,
        tags: [],
        settings: {},
        ...extra,
      });

      await t.step('unique: single column', async () => {
        const error = await thrown(() =>
          client.user.create({ data: newUser('alice@example.com') })
        );
        assert(error instanceof UniqueViolationError, 'class');
        assert(error instanceof DatabaseError, 'DatabaseError');
        assert(error instanceof CosmoError, 'CosmoError');
        assertSame(error.code, '23505', 'code');
        assertSame(error.model, 'user', 'model');
        assertSame(error.table, 'users', 'table');
        assertSame(error.schema, 'public', 'schema');
        assertSame(error.constraint, 'users_email_key', 'constraint');
        assertSame(error.columns, ['email'], 'columns');
        assertSame(error.props, ['email'], 'props');
        assertSame(error.group, 'email', 'group');
        assertSame(error.primaryKey, false, 'primaryKey');
        assertSame((error.cause as Loose).code, '23505', 'cause is the driver');
        assertSame(
          error.message,
          'cosmo: user.email must be unique (constraint users_email_key)',
          'message',
        );
      });

      await t.step('unique: compound group and primary key', async () => {
        const compound = await thrown(() =>
          client.video.create({
            data: { authorId: 1, title: 'Sailing boats', url: 'u', meta: {} },
          })
        );
        assert(compound instanceof UniqueViolationError, 'class');
        assertSame(compound.props, ['authorId', 'title'], 'props');
        assertSame(compound.group, 'authorTitle', 'group label');
        assertSame(compound.constraint, 'author_title', 'constraint');
        assert(
          compound.message.includes('must be unique together'),
          'together wording',
        );
        const pk = await thrown(() =>
          client.profile.create({ data: { id: 1, age: 1 } })
        );
        assert(pk instanceof UniqueViolationError, 'pk class');
        assertSame(pk.primaryKey, true, 'primaryKey');
        assertSame(pk.group, undefined, 'no group');
        assertSame(pk.constraint, 'profiles_pkey', 'constraint');
      });

      await t.step('unique: a column in two groups (B49)', async () => {
        await client.ticket.create({
          data: { workspaceId: 1, number: 1, slug: 'first', title: 'First' },
        });
        // workspaceId belongs to both compound constraints; before B49 the
        // artifact recorded this one as `['number']`, so the group matcher
        // (which needs every column) named nothing.
        const compound = await thrown(() =>
          client.ticket.create({
            data: { workspaceId: 1, number: 1, slug: 'second', title: 'Two' },
          })
        );
        assert(compound instanceof UniqueViolationError, 'class');
        assertSame(compound.props, ['workspaceId', 'number'], 'props');
        assertSame(compound.group, 'ticketWorkspaceNumber', 'group label');
        assertSame(
          compound.constraint,
          'ticket_workspace_number',
          'constraint',
        );
        // slug carries '' beside the compound label, and the singleton group
        // it names still resolves.
        const single = await thrown(() =>
          client.ticket.create({
            data: { workspaceId: 2, number: 1, slug: 'first', title: 'Three' },
          })
        );
        assert(single instanceof UniqueViolationError, 'single class');
        assertSame(single.props, ['slug'], 'single props');
        assertSame(single.group, 'slug', 'single group label');
      });

      await t.step(
        'foreign key: missing parent, referenced parent',
        async () => {
          const missing = await thrown(() =>
            client.video.create({
              data: { authorId: 999, title: 't', url: 'u', meta: {} },
            })
          );
          assert(missing instanceof ForeignKeyError, 'class');
          assertSame(missing.kind, 'missing', 'kind');
          assertSame(missing.model, 'video', 'child model');
          assertSame(missing.props, ['authorId'], 'props');
          assertSame(missing.relation, 'Author', 'belongsTo relation');
          assertSame(
            missing.message,
            'cosmo: video.authorId references a user row that does not exist (constraint videos_author_id_fkey)',
            'message',
          );
          // Hard-deleting a user with children: the server names the child
          // table; the parent's key columns come from the detail.
          const referenced = await thrown(() =>
            client.user.delete({ where: { id: 1 }, force: true })
          );
          assert(referenced instanceof ForeignKeyError, 'referenced class');
          assertSame(referenced.kind, 'referenced', 'kind');
          assertSame(referenced.columns, ['id'], 'parent key columns');
          assertSame(referenced.props, [], 'not the child props');
          assert(typeof referenced.model === 'string', 'child model named');
          assert(
            referenced.message.startsWith(
              'cosmo: the row is still referenced by',
            ),
            'message',
          );
        },
      );

      await t.step('not-null, check, exclusion, data', async () => {
        const notNull = await thrown(() =>
          client.user.create({
            data: { email: 'nn@example.com', tags: [], settings: {} },
          })
        );
        assert(notNull instanceof NotNullViolationError, 'class');
        assertSame([notNull.column, notNull.prop], ['name', 'name'], 'column');
        assertSame(notNull.message, 'cosmo: user.name must not be null', 'msg');

        await admin.unsafe(
          `ALTER TABLE labels ADD CONSTRAINT labels_name_check CHECK (name <> 'bad'),
             ADD CONSTRAINT labels_name_excl EXCLUDE USING btree (lower(name) WITH =)`,
        );
        const check = await thrown(() =>
          client.label.create({ data: { name: 'bad' } })
        );
        assert(check instanceof CheckViolationError, 'check class');
        assertSame(check.model, 'label', 'model');
        assertSame(check.constraint, 'labels_name_check', 'constraint');
        assertSame(
          check.message,
          'cosmo: check constraint "labels_name_check" violated on label',
          'check message',
        );
        await client.label.create({ data: { name: 'Mixed' } });
        const exclusion = await thrown(() =>
          client.label.create({ data: { name: 'MIXED' } })
        );
        assert(exclusion instanceof ExclusionViolationError, 'exclusion class');
        assertSame(exclusion.constraint, 'labels_name_excl', 'constraint');

        // smallint out of range (a varchar(n) overflow would be truncated by
        // the compiler's explicit cast, not rejected).
        const data = await thrown(() =>
          client.user.create({
            data: newUser('range@example.com', { tiny: 40000 }),
          })
        );
        assert(data instanceof DataError, 'data class');
        assertSame(data.code, '22003', 'code');
        // B372: the statement, and the one payload column of the type the
        // server named.
        assertSame([data.model, data.verb], ['user', 'create'], 'statement');
        assertSame(
          data.message,
          'cosmo: user.create: invalid data for user.tiny (smallint) — value "40000" is out of range for type smallint (SQLSTATE 22003)',
          'msg',
        );
      });

      await t.step(
        'ON DELETE RESTRICT is a referenced key (B367)',
        async () => {
          await admin.unsafe(`
          alter table videos drop constraint videos_author_id_fkey,
            add constraint videos_author_id_fkey foreign key (author_id)
              references users (id) on delete restrict;
        `);
          const author = await client.user.create({
            data: newUser('restrict@example.com'),
          });
          await client.video.create({
            data: { authorId: author.id, title: 't', url: 'u', meta: {} },
          });
          const restrict = await thrown(() =>
            client.user.delete({ where: { id: author.id }, force: true })
          );
          assert(
            restrict instanceof ForeignKeyError,
            `a ForeignKeyError, got ${restrict?.constructor?.name}`,
          );
          assertSame(
            [restrict.code, restrict.kind, restrict.model, restrict.relation],
            ['23001', 'referenced', 'video', 'Author'],
            'fields',
          );
          assertSame(
            restrict.message,
            'cosmo: the row is still referenced by video.Author (constraint videos_author_id_fkey)',
            'message',
          );
          await admin.unsafe(`
          alter table videos drop constraint videos_author_id_fkey,
            add constraint videos_author_id_fkey foreign key (author_id)
              references users (id);
        `);
        },
      );

      // B371: every failure a query raises carries the frames of the code
      // that awaited it — a refusal (raised while the query compiles), a
      // pass-through (the driver's own error, which gains model and verb), a
      // timeout (built where the statement was awaited, not in the timer).
      await t.step('an error stack reaches the caller (B371)', async () => {
        await admin.unsafe(`
          create function labels_raise() returns trigger language plpgsql as $$
          begin
            if new.name = 'raise' then
              raise exception 'labels refuse %', new.name using errcode = 'P0001';
            end if;
            return new;
          end $$;
          create trigger labels_raise before insert on labels
            for each row execute function labels_raise();
        `);
        const timed: Loose = createClient({
          cache: CACHE_OPTIONS,
          connection: url,
          metadata,
          defaultLang: 'en',
          custom: CUSTOM as Loose,
          queryTimeout: 100,
        } as Loose);
        async function refusingHandler() {
          return await client.label.findMany({ where: { nope: 1 } });
        }
        async function raisingHandler() {
          return await client.label.create({ data: { name: 'raise' } });
        }
        async function slowHandler() {
          return await timed.label.findMany({
            where: {
              $sql: (_c: Loose, s: Loose) => s`pg_sleep(1) is not null`,
            },
          });
        }
        const refusal = await thrown(refusingHandler);
        assert(refusal instanceof CosmoError, 'a refusal');
        assert(
          String(refusal.stack).includes('refusingHandler'),
          `the refusal's stack names the caller: ${refusal.stack}`,
        );
        const raised = await thrown(raisingHandler);
        assertSame(raised.name, 'PostgresError', "the driver's class");
        assertSame(
          [raised.code, raised.model, raised.verb],
          ['P0001', 'label', 'create'],
          'the statement',
        );
        assert(
          String(raised.stack).includes('raisingHandler'),
          `the pass-through's stack names the caller: ${raised.stack}`,
        );
        const slow = await thrown(slowHandler);
        assertSame(slow.name, 'QueryTimeoutError', 'a timeout');
        assert(
          String(slow.stack).includes('slowHandler'),
          `the timeout's stack names the caller: ${slow.stack}`,
        );
        await timed.$disconnect();
        await admin.unsafe(`
          drop trigger labels_raise on labels;
          drop function labels_raise();
        `);
      });

      await t.step('not found: singular mutation and connect', async () => {
        const update = await thrown(() =>
          client.label.update({ where: { id: 999 }, data: { name: 'z' } })
        );
        assert(update instanceof NotFoundError, 'class');
        assert(!(update instanceof DatabaseError), 'not a DatabaseError');
        assertSame([update.model, update.verb], ['label', 'update'], 'fields');
        const connect = await thrown(() =>
          client.video.create({
            data: {
              title: 'c',
              url: 'u',
              meta: {},
              Author: { connect: { where: { id: 999 } } },
            },
          })
        );
        assert(connect instanceof NotFoundError, 'connect class');
        assertSame([connect.model, connect.verb], ['video', 'connect'], 'f');
      });

      await t.step(
        "unlisted codes pass through; drifted identifiers are cosmo's",
        async () => {
          // Raw SQL keeps the driver's error: the identifiers are the
          // caller's own (specs/errors.md non-goals).
          const raw = await thrown(() =>
            client.$execute`select * from no_such_table`
          );
          assert(raw.name === 'PostgresError', 'driver error');
          assertSame(raw.code, '42P01', 'code');
          // Inside a cosmo query the identifiers come from the artifact, so
          // 42703 means drift and is mapped (specs/errors.md "Schema
          // drift"); the dedicated step at the end of this file covers the
          // resolution rules.
          await admin.unsafe(`ALTER TABLE labels RENAME COLUMN name TO label`);
          const drift = await thrown(() => client.label.findMany());
          assert(drift instanceof SchemaDriftError, 'a SchemaDriftError');
          assertSame(drift.code, '42703', 'code');
          assertSame(drift.model, 'label', 'the model');
          assertSame(drift.prop, 'name', 'the property the artifact declares');
          await admin.unsafe(`ALTER TABLE labels RENAME COLUMN label TO name`);
        },
      );

      await t.step(
        'a connection failure is a ConnectionError at the call site (B298)',
        async () => {
          // Nothing listens on port 1: the socket is refused at once.
          const dead: Loose = createClient({
            connection: url.replace(/:\d+\//, ':1/'),
            metadata,
            defaultLang: 'en',
            custom: CUSTOM as Loose,
          });
          async function listHandler() {
            return await dead.label.findMany();
          }
          try {
            const error: Loose = await thrown(listHandler);
            const classes = [ConnectionError, DatabaseError].map((c) =>
              error instanceof c
            );
            assertSame(classes, [true, true], `class: ${error}`);
            assertSame(error.code, 'ECONNREFUSED', 'the errno');
            assertSame(error.cause.code, 'ECONNREFUSED', 'the driver error');
            assert(
              error.message.startsWith(
                'cosmo: label.findMany: the connection failed — ',
              ),
              error.message,
            );
            assert(error.stack.includes('listHandler'), error.stack);
          } finally {
            await dead.$disconnect();
          }
        },
      );

      await t.step(
        "a server's refusal at connection start is a ConnectionError (B414)",
        async () => {
          const role = 'cosmo_e2e_errors_capped';
          await admin.unsafe(`DROP ROLE IF EXISTS ${role}`);
          await admin.unsafe(
            `CREATE ROLE ${role} LOGIN PASSWORD 'capped' CONNECTION LIMIT 0`,
          );
          const at = (user: string, db?: string) => {
            const target = new URL(url);
            target.username = user.split(':')[0];
            if (user.includes(':')) target.password = user.split(':')[1];
            if (db !== undefined) target.pathname = `/${db}`;
            return target.toString();
          };
          const original = new URL(url);
          const cases: [string, string, string][] = [
            [
              'no such database',
              at(original.username, 'cosmo_e2e_none'),
              '3D000',
            ],
            ['a refused login', at(`${original.username}:wrong`), '28P01'],
            ['too many connections', at(`${role}:capped`), '53300'],
          ];
          try {
            for (const [label, target, code] of cases) {
              const refused: Loose = createClient({
                connection: target,
                metadata,
                defaultLang: 'en',
                custom: CUSTOM as Loose,
              });
              try {
                const error: Loose = await thrown(() =>
                  refused.label.findMany()
                );
                assert(error instanceof ConnectionError, `${label}: ${error}`);
                assertSame(error.code, code, `${label}: the SQLSTATE`);
                assertSame(
                  (error.cause as Loose).code,
                  code,
                  `${label}: the cause`,
                );
                assertSame(error.retryable, false, `${label}: nothing ran`);
                assertSame(
                  [error.model, error.verb],
                  ['label', 'findMany'],
                  `${label}: the call`,
                );
                assert(
                  error.message.startsWith(
                    'cosmo: label.findMany: the server refused the connection — ',
                  ) && error.message.endsWith(`(SQLSTATE ${code})`),
                  error.message,
                );
                const tx: Loose = await thrown(() =>
                  refused.$transaction(async (t: Loose) =>
                    await t.label.findMany()
                  )
                );
                assert(
                  tx instanceof ConnectionError && tx.code === code &&
                    tx.retryable === false,
                  `${label} in a transaction: ${tx}`,
                );
              } finally {
                await refused.$disconnect();
              }
            }
          } finally {
            await admin.unsafe(`DROP ROLE IF EXISTS ${role}`);
          }
        },
      );

      await t.step('inside $transaction: callback, batch, manual', async () => {
        const callback = await thrown(() =>
          client.$transaction(async (tx: Loose) => {
            await tx.label.create({ data: { name: 'in-tx' } });
            await tx.user.create({ data: newUser('bob@example.com') });
          })
        );
        assert(callback instanceof UniqueViolationError, 'callback mapped');
        assertSame(
          await client.label.count({ where: { name: 'in-tx' } }),
          0,
          'rolled back',
        );
        const batch = await thrown(() =>
          client.$transaction([
            client.label.create({ data: { name: 'in-batch' } }),
            client.user.create({ data: newUser('bob@example.com') }),
          ])
        );
        assert(batch instanceof UniqueViolationError, 'batch mapped');
        const manual = await client.$transaction();
        const inManual = await thrown(() =>
          manual.user.create({ data: newUser('bob@example.com') })
        );
        assert(inManual instanceof UniqueViolationError, 'manual mapped');
        await manual.$rollback();
        // The caller's own error passes through the callback form untouched.
        const own = new Error('mine');
        const rethrown = await thrown(() =>
          client.$transaction(() => Promise.reject(own))
        );
        assert(rethrown === own, 'caller error identity kept');
      });

      await t.step(
        'COMMIT-time failures are mapped on the way out',
        async () => {
          // A deferred constraint raises at COMMIT, after every statement in
          // the body succeeded — the one place `sql.begin` itself fails.
          await admin.unsafe(
            `CREATE TABLE deferred_pairs (k int,
             CONSTRAINT deferred_pairs_k UNIQUE (k) DEFERRABLE INITIALLY DEFERRED)`,
          );
          const callback = await thrown(() =>
            client.$transaction(async (tx: Loose) => {
              await tx.$execute`insert into deferred_pairs values (1), (1)`;
            })
          );
          assert(callback instanceof UniqueViolationError, 'callback COMMIT');
          assertSame(callback.table, 'deferred_pairs', 'table outside models');
          assertSame(callback.model, undefined, 'no model');
          const manual = await client.$transaction();
          await manual.$execute`insert into deferred_pairs values (2), (2)`;
          const commit = await thrown(() => manual.$commit());
          assert(commit instanceof UniqueViolationError, 'manual $commit');
        },
      );

      await t.step('serialization failure is a ConcurrencyError', async () => {
        // Write skew: two serializable transactions each read the same
        // predicate, then each insert into it. SSI aborts one of them — at
        // its insert or at its COMMIT; both surface as ConcurrencyError.
        const other = postgres(url, { max: 1 });
        const second: Loose = createClient({
          cache: CACHE_OPTIONS,
          connection: other,
          metadata,
          defaultLang: 'en',
          custom: CUSTOM as Loose,
        });
        const a = await client.$transaction({ isolationLevel: 'serializable' });
        const b = await second.$transaction({ isolationLevel: 'serializable' });
        await a.label.count({ where: { name: { like: 'ser%' } } });
        await b.label.count({ where: { name: { like: 'ser%' } } });
        const errors: unknown[] = [];
        for (
          const [tx, name] of [[a, 'ser-a'], [b, 'ser-b']] as [Loose, string][]
        ) {
          try {
            await tx.label.create({ data: { name } });
            await tx.$commit();
          } catch (error) {
            errors.push(error);
            await tx.$rollback().catch(() => {});
          }
        }
        assertSame(errors.length, 1, 'exactly one transaction failed');
        const [failure] = errors as Loose[];
        assert(failure instanceof ConcurrencyError, 'class');
        assertSame(failure.code, '40001', 'code');
        assertSame(failure.retryable, true, 'retryable');
        assert(failure.message.includes('serialization failure'), 'wording');
        await second.$disconnect();
        await other.end();
      });

      await t.step('MutationStream rows carry mapped errors', async () => {
        const stream = client.label.createMany({
          data: [{ name: 'ok-stream' }, { name: 'bad' }],
          stream: true,
        });
        const failure = await new Promise<Loose>((resolve) => {
          stream.on('error', (error: Loose, index: number) => {
            resolve({ error, index });
          });
        });
        assert(failure.error instanceof CheckViolationError, 'row error class');
        assertSame(failure.index, 1, 'row index');
        await new Promise<void>((resolve) => stream.on('finish', resolve));
      });

      // Last: the schema moves under the running client
      // (specs/errors.md "Schema drift"). Everything above ran against the
      // whole fixture; these two statements take a column and a table away.
      await t.step(
        'schema drift: the artifact names what is gone',
        async () => {
          // `parent_id` is a comments-only column name in this fixture, so the
          // resolution is unambiguous both ways round; `content`, which
          // articles' shadow table also has, is the ambiguous case the unit
          // suite pins.
          await admin`alter table comments drop column parent_id`;
          const caught = async (run: () => Promise<unknown>) => {
            try {
              await run();
            } catch (error) {
              return error as Loose;
            }
            throw new Error('expected a failure');
          };

          const direct = await caught(() =>
            client.comment.findMany({ where: { id: 1 } })
          );
          assert(
            direct instanceof SchemaDriftError,
            `a SchemaDriftError, got ${direct?.constructor?.name}`,
          );
          assertSame(direct.code, '42703', 'the SQLSTATE');
          assertSame(direct.model, 'comment', 'the model');
          assertSame(direct.prop, 'parentId', 'the property');
          assertSame(direct.column, 'parent_id', 'the database column');
          assert(
            direct.message.includes('comment.parentId'),
            `the message names it, got ${direct.message}`,
          );
          assert(
            direct.message.includes('cosmo pull') &&
              direct.message.includes('cosmo generate'),
            'and carries the hint',
          );

          // Through an include the column belongs to another model than the
          // op's, and the alias in the server's message (`t1`) names nothing:
          // the artifact is what resolves it.
          const included = await caught(() =>
            client.user.findMany({
              where: { id: 1 },
              include: { Comments: true },
            })
          );
          assert(
            included instanceof SchemaDriftError,
            `include: a SchemaDriftError, got ${included?.constructor?.name}`,
          );
          assertSame(included.model, 'comment', "the include's model");
          assertSame(
            included.prop,
            'parentId',
            'resolved through the artifact',
          );

          // A table that is gone entirely.
          await admin`drop table page_views`;
          const table = await caught(() => client.pageView.findMany({}));
          assert(
            table instanceof SchemaDriftError,
            `42P01: a SchemaDriftError, got ${table?.constructor?.name}`,
          );
          assertSame(table.code, '42P01', 'the SQLSTATE');
          assertSame(table.relation, 'public.page_views', 'the relation');
          assertSame(table.model, 'pageView', 'resolved to its model');

          // Raw SQL is the caller's own identifiers: it keeps the driver's
          // error, exactly as specs/errors.md says.
          const raw = await caught(() =>
            client.$execute`select gone from users`
          );
          assert(
            !(raw instanceof CosmoError),
            `$execute passes through, got ${raw?.constructor?.name}`,
          );
          assertSame(raw.code, '42703', "the driver's own error");
        },
      );

      await t.step(
        "a column type cosmo's SQL cannot run against is drift (B389)",
        async () => {
          const caught = async (run: () => Promise<unknown>) => {
            try {
              await run();
            } catch (error) {
              return error as Loose;
            }
            throw new Error('expected a failure');
          };
          // A pool with connections to spare: the catalog is read only
          // through one idle right now (a wait could be on the failed
          // transaction's own connection).
          const wide: Loose = createClient({
            connection: postgres(url, { max: 3 }),
            metadata,
            defaultLang: 'en',
            custom: CUSTOM as Loose,
          });
          await Promise.all([1, 2, 3].map(() => wide.ticket.count()));
          // Before the change, a 42883 that is nobody's drift — a function
          // the caller's `$sql` names — passes through as it came.
          const own = await caught(() =>
            wide.ticket.findMany({
              where: {
                $sql: (col: Loose, s: Loose) => s`nosuch(${col('id')})`,
              },
            })
          );
          assert(
            !(own instanceof CosmoError),
            `no drift, the driver's error: ${own?.constructor?.name}`,
          );
          assertSame(own.code, '42883', 'its code');
          await admin`
            alter table tickets alter column number type text using number::text
          `;
          try {
            // `sum(text)` does not exist.
            const summed = await caught(() =>
              wide.ticket.aggregate({ _sum: { number: true } })
            );
            assert(
              summed instanceof SchemaDriftError,
              `a SchemaDriftError, got ${summed?.constructor?.name}: ${summed}`,
            );
            assertSame(summed.code, '42883', 'the SQLSTATE');
            assertSame(summed.model, 'ticket', 'the model');
            assertSame(summed.prop, 'number', 'the property');
            assertSame(summed.column, 'number', 'the column');
            assert(
              summed.message.includes(
                'ticket.number is text in the database, integer in the metadata artifact',
              ) && summed.message.includes('cosmo pull'),
              summed.message,
            );
            // A write — `text + integer` — inside a transaction, whose
            // connection the failure aborted: the catalog is read on the
            // pool, through a connection the transaction does not hold.
            const written = await caught(() =>
              wide.$transaction((tx: Loose) =>
                tx.ticket.updateMany({
                  where: {},
                  data: { number: { increment: 1 } },
                })
              )
            );
            assert(
              written instanceof SchemaDriftError,
              `in a transaction: ${written?.constructor?.name}: ${written}`,
            );
            // A pool of one inside a transaction has no connection to read
            // it through: the error passes through rather than wait.
            const held = await caught(() =>
              client.$transaction((tx: Loose) =>
                tx.ticket.aggregate({ _sum: { number: true } })
              )
            );
            assert(
              !(held instanceof CosmoError) && held.code === '42883',
              `no idle connection, as it came: ${held}`,
            );
            // A live query's read hears the same class (beside the stream's
            // own complaint: this database has no publication).
            const live = wide.ticket.aggregate({
              _sum: { number: true },
              subscribe: true,
            });
            const heard: Loose[] = [];
            await new Promise<void>((resolve) => {
              const done = setTimeout(resolve, 3000);
              live.on('error', (error: Loose) => {
                heard.push(error);
                if (error instanceof SchemaDriftError) {
                  clearTimeout(done);
                  resolve();
                }
              });
            });
            live.destroy();
            assert(
              heard.some((error) => error.prop === 'number'),
              `live: ${heard.join(' | ')}`,
            );
          } finally {
            await admin`
              alter table tickets alter column number type integer
                using number::integer
            `;
            await wide.$disconnect();
          }
        },
      );

      await t.step(
        'an unpopulated materialized view names $refresh (B118)',
        async () => {
          await admin.unsafe(`
            drop materialized view trending_articles;
            create materialized view trending_articles as
              select id as article_id, slug from articles with no data;
          `);
          const error = await thrown(() => client.trendingArticle.findMany());
          assert(
            error instanceof ViewNotPopulatedError,
            `a ViewNotPopulatedError, got ${error?.constructor?.name}`,
          );
          assert(error instanceof DatabaseError, 'a DatabaseError');
          assertSame(error.code, '55000', 'the SQLSTATE');
          assertSame(error.model, 'trendingArticle', 'the model');
          assertSame(
            (error.cause as Loose)?.code,
            '55000',
            "the driver's error as cause",
          );
          assert(
            error.message.includes('client.trendingArticle.$refresh()'),
            `the message names the fix, got ${error.message}`,
          );
          await client.trendingArticle.$refresh();
          assert(
            (await client.trendingArticle.findMany()).length > 0,
            'rows after the refresh',
          );
        },
      );

      await client.$disconnect();
      await sql.end();
      await admin.end();
      rmSync(dir, { recursive: true });
    },
  );
});
