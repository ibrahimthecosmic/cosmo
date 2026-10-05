// Tenant scopes (specs/tenant-scopes.md, B260).
//
// Claim measured: `$scope` is called once per request, and costs what a
// `$transaction` client's build costs — both are one `buildBaseClient` (a
// model client per model) plus the members a client has beyond its models;
// no statement, no connection. "scope" is that build alone; "scope + query"
// is a request's first statement on it, a statement-cache hit, beside the
// same shape on `$unscoped`, a client built once — the gap is what a scope
// per request adds.
import { createClient } from '../src/mod.ts';
import { TENANT_METADATA } from '../tests/unit/tenant_fixture.ts';

type Rec = Record<string, unknown>;

// Nothing connects: createClient opens no connection, and toSQL compiles
// without one.
// deno-lint-ignore no-explicit-any
const db: any = createClient({
  connection: 'postgres://bench:bench@127.0.0.1:1/bench',
  metadata: TENANT_METADATA,
});

const QUERY: Rec = { where: { title: 'invoice' }, orderBy: { id: 'asc' } };
// Warm the statement cache: the bench reads hits, as a request would.
db.$scope({ workspaceId: 7 }).task.findMany(QUERY).toSQL();
db.$unscoped.task.findMany(QUERY).toSQL();

let tenant = 2;

Deno.bench({ name: 'scope', group: 'tenant', baseline: true }, () => {
  db.$scope({ workspaceId: tenant++ });
});

Deno.bench({ name: 'scope + query', group: 'tenant' }, () => {
  db.$scope({ workspaceId: tenant++ }).task.findMany(QUERY).toSQL();
});

Deno.bench({ name: 'unscoped query', group: 'tenant' }, () => {
  db.$unscoped.task.findMany(QUERY).toSQL();
});
