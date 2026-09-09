// cosmo entry file — user-owned. `cosmo pull` appends stubs for new tables
// but never edits existing lines; every model gets its public name and the
// semantics the database cannot know here.
import type {
  Auto,
  Custom,
  CustomSql,
  DeletedAt,
  Hidden,
  I18nTable,
  Json,
  ModelEntry,
  Nullable,
  UpdatedAt,
  Version,
} from 'cosmo';
import type { AuthorsBase, CommentsBase, PostsBase } from './models.base.ts';

// Relations in the base file point at the *Base interfaces; the client
// resolves each to the registered model that extends it, so Post's authored
// members below are visible through `include`, filters and nested writes on
// Author and Comment without any redeclaration here.
export interface Author extends AuthorsBase {
  // A column the database does not own: an app resolver computes it after
  // the query runs, once per query for every row (specs/custom-columns.md).
  // Opt-in — never part of a default read.
  avatarUrl: Custom<string>;
  // A column that is in the table but out of every default projection
  // (specs/hidden-columns.md): it filters, sorts and writes like any other,
  // and only a query that names it in `select` carries it.
  passwordHash: Nullable<Hidden<string>>;
}

export interface Comment extends CommentsBase {}

export interface Post extends PostsBase {
  // Narrow the JSONB column to its real shape.
  meta: Auto<Json<{ readingMinutes?: number; cover?: string }>>;
  // Elect the column as the soft-delete marker: deleted rows are excluded by
  // default, `delete` sets it, `restore` clears it (specs/soft-delete.md).
  deletedAt: DeletedAt<Date>;
  // Translated columns are declared on the parent; they live in `posts_i18n`.
  title: string;
  body: string;
  // A SQL expression with a parameter: selectable, filterable and orderable,
  // the `asOf` argument required at every use site.
  ageDays: CustomSql<number, { asOf: Date }>;
  // Columns cosmo maintains (specs/timestamps-versions.md): the stamp and the
  // counter move on every create and update cosmo compiles; `ifVersion` turns
  // the counter into an optimistic lock on the singular verbs.
  updatedAt: UpdatedAt<Date>;
  version: Version<number>;
}
export type PostI18n = I18nTable<Post, 'title' | 'body', 'postId'>;

export type Models = {
  author: ModelEntry<Author>;
  comment: ModelEntry<Comment>;
  post: ModelEntry<Post, PostI18n>;
};
