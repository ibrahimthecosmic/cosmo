// cosmo entry file — user-owned. `cosmo pull` appends stubs for new tables
// but never edits existing lines; every model gets its public name and the
// semantics the database cannot know here.
import type {
  Auto,
  BelongsTo,
  DeletedAt,
  HasMany,
  I18nTable,
  Json,
  ModelEntry,
} from 'cosmo';
import type { AuthorsBase, CommentsBase, PostsBase } from './models.base.ts';

// Relations in the base file point at the *Base interfaces. Redeclare the ones
// that target an extended model so its authored members (here: Post's
// translated columns, narrowed JSON and soft-delete marker) are visible
// through `include` and nested writes.
export interface Author extends AuthorsBase {
  Posts: HasMany<Post, 'Author'>;
}

export interface Comment extends CommentsBase {
  Post: BelongsTo<Post, 'id', 'Comments', Comment, 'postId'>;
}

export interface Post extends PostsBase {
  // Narrow the JSONB column to its real shape.
  meta: Auto<Json<{ readingMinutes?: number; cover?: string }>>;
  // Elect the column as the soft-delete marker: deleted rows are excluded by
  // default, `delete` sets it, `restore` clears it (specs/soft-delete.md).
  deletedAt: DeletedAt<Date>;
  // Translated columns are declared on the parent; they live in `posts_i18n`.
  title: string;
  body: string;
}
export type PostI18n = I18nTable<Post, 'title' | 'body', 'postId'>;

export type Models = {
  author: ModelEntry<Author>;
  comment: ModelEntry<Comment>;
  post: ModelEntry<Post, PostI18n>;
};
