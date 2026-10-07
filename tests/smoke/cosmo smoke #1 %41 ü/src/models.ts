// The smoke project's entry file (B352), as `cosmo pull` scaffolds it: the
// relations come with the base interfaces.
import type { ModelEntry } from '../../../../src/mod.ts';
import type { AuthorsBase, PostsBase } from './models.base.ts';

// Models entry: author: ModelEntry<Author>
export interface Author extends AuthorsBase {}

// Models entry: post: ModelEntry<Post>
export interface Post extends PostsBase {}

export type Models = {
  author: ModelEntry<Author>;
  post: ModelEntry<Post>;
};
