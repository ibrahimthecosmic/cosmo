// Multi-tenancy, by hand.
//
// cosmo has no RLS or session-context story (specs/README.md cuts it), so every
// tenant boundary in this app is a `where` some call site remembered to write.
// This module is where that remembering is concentrated, and it exists to
// answer one question honestly: how much can the type layer help?
//
// Two shapes are used below, and the app uses both on purpose:
//
//   A. Rooted at the tenant row — `workspace.findOne({ include: { Tasks } })`.
//      Nothing can escape the workspace, because the join is the scope. No
//      call site can forget it.
//   B. Rooted at the tenant's rows — `task.findMany({ where: scope.task(…) })`.
//      Needed the moment you want paging, aggregates or a live query over the
//      tasks themselves, and every one of those call sites carries the scope.
//
// The first attempt at B was one generic helper, `scoped<K extends TenantModel>
// (workspaceId, where)`. It does not work: `K` appears only in the return type,
// so TypeScript has no inference site and falls back to the constraint — every
// call produced a `Where` for the *union* of the tenant models, and every query
// it was handed failed to type-check. What follows is the shape that does work:
// one bound function per model, each naming its own model once.
import type { ClientModel, Where } from 'cosmo';
import type { Models } from './models.ts';

export type TaskWhere = Where<ClientModel<Models, 'task'>>;
export type LabelWhere = Where<ClientModel<Models, 'label'>>;
export type MembershipWhere = Where<ClientModel<Models, 'membership'>>;

/** The tenant boundary as a value. The scope comes last in each spread, so
 * a caller's `workspaceId` cannot overwrite it — which is the whole point:
 * the `Omit` only guards a typed caller, and a `where` built from request
 * JSON is exactly what is not typed. (In `{ workspaceId, ...where }` the
 * caller's key would win.) A caller's `OR` / `NOT` cannot widen it either:
 * top-level keys are ANDed. */
export function workspaceScope(workspaceId: number): {
  task: (where?: Omit<TaskWhere, 'workspaceId'>) => TaskWhere;
  label: (where?: Omit<LabelWhere, 'workspaceId'>) => LabelWhere;
  membership: (
    where?: Omit<MembershipWhere, 'workspaceId'>,
  ) => MembershipWhere;
} {
  return {
    task: (where) => ({ ...where, workspaceId }),
    label: (where) => ({ ...where, workspaceId }),
    membership: (where) => ({ ...where, workspaceId }),
  };
}

export type Scope = ReturnType<typeof workspaceScope>;

/** The authorization half: which workspace this request may touch at all. */
export interface Session {
  userId: number;
  email: string;
  workspaceId: number;
  workspaceSlug: string;
  role: string;
  scope: Scope;
}
