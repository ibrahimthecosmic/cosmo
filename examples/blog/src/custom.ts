// Custom-column configuration (specs/custom-columns.md): the behaviour behind
// the `Custom` / `CustomSql` columns the entry file declares, kept next to the
// models and handed to `createClient` as `custom`. `define` types each block
// against its model — resolver rows are shaped by their own `deps`, expression
// arguments by the tag — so a wrong column name, value type or argument fails
// to compile here, not at the first query.
import { createHash } from 'node:crypto';
import { defineCustom } from 'cosmo';
import type { Models } from './models.ts';

const define = defineCustom<Models>();

export const custom = {
  author: define('author', {
    resolvers: {
      // An app resolver runs after the query, once per query with every row
      // — an external API would be called once here, not once per row.
      // values[i] belongs to rows[i].
      avatarUrl: {
        deps: { email: true },
        resolve: (rows) =>
          rows.map((row) =>
            `https://avatars.example/${
              createHash('sha256').update(row.email.trim().toLowerCase())
                .digest('hex')
            }`
          ),
      },
    },
  }),
  post: define('post', {
    expressions: {
      // A SQL expression is interpolated into the statement wherever the
      // column is used; it sees the model's own columns unqualified, and must
      // evaluate to the declared carrier (`::int` → number). `pure`: the text
      // never depends on `asOf`'s value, so `asOf` is bound as a parameter and
      // the compiled statement is cached like any other query's.
      ageDays: {
        pure: true,
        sql: (sql, { asOf }) =>
          sql`floor(extract(epoch from (${asOf}::timestamptz - created_at)) / 86400)::int`,
      },
    },
  }),
};
