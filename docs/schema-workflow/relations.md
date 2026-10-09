# The schema workflow: Declaring relations

Part of [The schema workflow](README.md).

## Declaring relations

`BelongsTo`, `HasOne` and `HasMany` are what `pull` already emits from foreign
keys (`Post.Author`/`Author.Posts` above), and `HasManyThrough` from a join
table (below); `HasOneThrough` and a hand-written `HasManyThrough` reach a
target through a join row, and a `BelongsTo` can carry an **opt-in discriminator
pair** for a polymorphic column — one FK, several possible target tables. None
of these exist in the blog's schema, so here's a schema of comparable shape
declaring one of each (`specs/polymorphic-relations.md` is the contract for the
last one):

```ts
import type {
  Auto,
  BelongsTo,
  Client,
  FKey,
  HasMany,
  HasManyThrough,
  HasOne,
  ModelEntry,
  Nullable,
  Numeric,
  PKey,
} from 'cosmo';

interface Writer {
  id: PKey<Auto<Numeric<number>>>;
  name: string;

  Profile: HasOne<Nullable<Profile>, 'Writer'>;
  Articles: HasMany<Article, 'Writer'>;
  // A self-through relation: friendship pairs writers with writers, through
  // the join row below, in each direction.
  Friends: HasManyThrough<
    Writer,
    'id',
    'FriendsReverse',
    Friendship,
    'writerId' | 'friendId'
  >;
  FriendsReverse: HasManyThrough<
    Writer,
    'id',
    'Friends',
    Friendship,
    'friendId' | 'writerId'
  >;
  Friendships: HasMany<Friendship, 'Writer'>;
  FriendshipsRef: HasMany<Friendship, 'Friend'>;
}

interface Profile {
  id: PKey<FKey<Numeric<number>>>;
  bio: Nullable<string>;
  Writer: BelongsTo<Writer, 'id', 'Profile', Profile, 'id'>;
}

interface Friendship {
  writerId: PKey<FKey<Numeric<number>>>;
  friendId: PKey<FKey<Numeric<number>>>;
  Writer: BelongsTo<Writer, 'id', 'Friendships', Friendship, 'writerId'>;
  Friend: BelongsTo<Writer, 'id', 'FriendshipsRef', Friendship, 'friendId'>;
}

interface Article {
  id: PKey<Auto<Numeric<number>>>;
  writerId: FKey<Numeric<number>>;
  title: string;
  Writer: BelongsTo<Writer, 'id', 'Articles', Article, 'writerId'>;
  Revisions: HasMany<Revision, 'Record'>;
}

interface Video {
  id: PKey<Auto<Numeric<number>>>;
  url: string;
  Revisions: HasMany<Revision, 'Record'>;
}

interface Note {
  id: PKey<Auto<Numeric<number>>>;
  body: string;
  Revisions: HasMany<Revision, 'Record'>;
}

interface Revision {
  id: PKey<Auto<Numeric<number>>>;
  entity: 'Article' | 'Video' | 'Note'; // the discriminator column
  createdAt: Auto<Date>;

  // `entity`'s value picks which of Article/Video/Note `Record` resolves to
  // on a fetched row — the two trailing params are the discriminator's
  // column and its value-to-model map.
  Record: BelongsTo<
    Article | Video | Note,
    'id',
    'Revisions',
    Revision,
    'id',
    'entity',
    { Article: Article; Video: Video; Note: Note }
  >;
}

declare const wiki: Client<{
  writer: ModelEntry<Writer>;
  profile: ModelEntry<Profile>;
  friendship: ModelEntry<Friendship>;
  article: ModelEntry<Article>;
  video: ModelEntry<Video>;
  note: ModelEntry<Note>;
  revision: ModelEntry<Revision>;
}>;
```

A fetched row's polymorphic relation narrows the ordinary TypeScript way once
both the discriminator column and the relation are read — `select`/`include`
authoring still only reaches the fields every possible target shares, since
there's no row yet to narrow against:

<!-- docs-check: no-run -->

```ts
const row = await wiki.revision.findOne({ include: { Record: true } });
if (row?.entity === 'Article') row.Record.title; // narrowed to Article
if (row?.entity === 'Video') row.Record.url;

if (row?.entity === 'Article') {
  // @ts-expect-error narrowed to Article — Video's field isn't visible here
  row.Record.url;
}

const withFriends = await wiki.writer.findMany({ include: { Friends: true } });
withFriends[0]?.Friends[0]?.name;
```

`HasOneThrough` follows the same four-parameter shape as `HasManyThrough` above
(target, target's key, the reverse relation name, the join model, the join
model's own key(s)) for a to-one reach through a join row — the blog has neither
a through relation nor a polymorphic one, so both are left to this synthetic
schema; see `specs/polymorphic-relations.md` for the write-side rules (a nested
`create`/`connect` through the inverse stamps or checks the discriminator) and
its edge cases (query-authoring narrowing stays out of scope; write-side
`entity`/`Record` agreement is unenforced).

### Join tables `pull` finds

A table whose key is two foreign keys (or that carries the pair as a unique key,
with a surrogate id) is a join table, and `pull` emits a `HasManyThrough` across
it on both sides, named `<Target>Via<JoinTable>`: `task_labels` between `tasks`
and `labels` gives `Task.LabelsViaTaskLabels` and `Label.TasksViaTaskLabels`.
The long name is on purpose — two join tables between the same pair would
otherwise collide — and it is stable across pulls.

For a shorter name, keep the pulled relation and declare yours beside it in the
entry file, with the same parameters as the pulled one (copy them from the base
file):

<!-- docs-check: skip -->

```ts
export interface Task extends TasksBase {
  Labels: HasManyThrough<
    LabelsBase,
    'id',
    'TasksViaTaskLabels',
    TaskLabelsBase,
    'taskId' | 'labelId'
  >;
}
```

Both names then read and write the same rows. `Omit`-ting the pulled relation
instead (`extends Omit<TasksBase, 'LabelsViaTaskLabels'>`) is not supported: an
entry extends its base whole, and `generate` says so.
