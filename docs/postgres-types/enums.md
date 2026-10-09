# Postgres types: Enums

Part of [Postgres types](README.md).

## Enums

The contract is [`specs/enums.md`](../../specs/enums.md). `Enum<T>` declares a
native `CREATE TYPE … AS ENUM` column over either spelling of a TS enum: a
`string` enum (`Enum<ArticleStatus>`) or a literal union
(`Enum<'happy' | 'grumpy'>`). Filtering is identity-only — an enum member is a
name, not a quantity or a text, so substring/pattern/comparison filters would be
bugs — and every value position is typed to the real member type, never widened
to `string`.

`pull` emits the enum's members as a TS union (or reuses a native TS enum where
one matches) alongside the base interface, in the enum's own declaration order,
and tags the column `Enum<T>` over it. The decode family is `enum:<name>`.

<!-- docs-check: no-run -->

```ts
import type { Enum } from 'cosmo';

type Mood = 'happy' | 'sad' | 'neutral';

interface Ticket {
  id: PKey<Auto<Numeric<number>>>;
  mood: Enum<Mood>;
}

declare const helpdesk: Client<{ ticket: ModelEntry<Ticket> }>;

await helpdesk.ticket.findMany({
  where: { mood: { in: ['happy', 'sad'] } },
});
await helpdesk.ticket.findMany({
  where: { mood: 'happy' }, // plain-member shorthand
  orderBy: { mood: 'asc' }, // Postgres declaration order, not alphabetical
});

await helpdesk.ticket.findMany({
  where: {
    // @ts-expect-error identity only — no substring/pattern operators
    mood: { contains: 'ha' },
  },
});
await helpdesk.ticket.findMany({
  where: {
    // @ts-expect-error members only — impossible in Postgres, rejected here too
    mood: 'furious',
  },
});
```

There are no comparison operators (`lt`/`gt`): Postgres does order enum members
by declaration position, and comparison filters would be implementable, but
"status < Published" is a riddle, not a query. `orderBy` covers the real need
(sorting), and `in` spells a range of members by naming them.
