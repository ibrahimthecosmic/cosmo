// Multi-tenancy through tenant scopes (docs/tenancy.md).
//
// `cosmo.json#tenantKey` names `workspace_id`, and `cosmo pull` tags it on
// every table that carries it. Those models leave the root client: `task`,
// `label`, `membership`, `comment` and `taskLabel` are reachable only through
// `client.$scope({ workspaceId })`, which ANDs the tenant into every read and
// write and stamps it on every create, or through `client.$unscoped` (the
// seed). A route that forgets the tenant does not compile.
//
// This file used to hold one bound `where` helper per model — the boundary as
// a value every call site had to remember to spread. The session now carries a
// scoped client instead, and the call sites carry nothing.
import type { ScopedClient } from 'cosmo';
import type { Models } from './models.ts';

/** The authorization half: which workspace this request may touch at all,
 * and the client that can touch only it. */
export interface Session {
  userId: number;
  email: string;
  workspaceId: number;
  workspaceSlug: string;
  role: string;
  db: ScopedClient<Models>;
}
