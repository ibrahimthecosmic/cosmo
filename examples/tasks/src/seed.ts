// The module `cosmo seed` runs (specs/seeding.md): the command supplies the
// connection and the artifact, builds the client and disconnects when `run`
// returns. Re-runnable by construction — `cosmo seed` keeps no ledger.
//
// The client is the root client, which has no tenant-scoped model on it
// (docs/tenancy.md): the reset and the new workspaces go through `$unscoped`,
// every tenant's rows through a `$scope` of its own.
//
//   pnpm run seed
import { defineSeed } from 'cosmo';
import type { Models } from './cosmo.metadata.ts';
import { custom } from './custom.ts';

const STATUSES = ['todo', 'doing', 'blocked', 'done'] as const;

export default defineSeed<Models>({
  options: { custom },
  run: async (client) => {
    // Start from empty, across every tenant. Tasks are soft-deletable, so
    // clearing them takes `withDeleted` + `force`; the FKs cascade to comments
    // and task_labels.
    const all = client.$unscoped;
    await all.task.deleteMany({ where: {}, withDeleted: true, force: true });
    await all.label.deleteMany({ where: {} });
    await all.membership.deleteMany({ where: {} });
    await all.workspace.deleteMany({ where: {} });
    await client.user.deleteMany({ where: {} });

    const emails = [
      'ada@example.tasks',
      'grace@example.tasks',
      'alan@example.tasks',
    ];
    // `createMany` resolves to a count — the row-returning bulk spelling is
    // `stream: true`, which is a statement per row (specs/mutations.md
    // non-goals). For three rows whose ids the rest of the seed needs, the
    // cheapest honest thing is one insert and one read back.
    await client.user.createMany({
      data: emails.map((email, i) => ({
        email,
        name: ['Ada', 'Grace', 'Alan'][i],
        passwordHash: 'x',
      })),
    });
    const users = await client.user.findMany({
      where: { email: { in: emails } },
      orderBy: { email: 'asc' },
    });
    const byEmail = new Map(users.map((u) => [u.email, u]));
    const user = (email: string) => {
      const found = byEmail.get(email);
      if (found === undefined) throw new Error(`seed: no user ${email}`);
      return found;
    };

    // Two tenants, so every read in this app has something it must not see.
    for (
      const [index, spec] of [
        { slug: 'acme', name: 'Acme', members: [emails[0], emails[1]] },
        { slug: 'globex', name: 'Globex', members: [emails[1], emails[2]] },
      ].entries()
    ) {
      // A new tenant root with its first rows: nested creates reach tenant
      // tables, which only `$unscoped` does from outside a scope.
      const workspace = await all.workspace.create({
        data: {
          slug: spec.slug,
          name: spec.name,
          Memberships: {
            create: {
              data: spec.members.map((email, i) => ({
                userId: user(email).id,
                role: i === 0 ? 'owner' : 'member',
              })),
            },
          },
          Labels: {
            create: {
              data: [
                { name: 'bug', color: '#c0392b' },
                { name: 'chore', color: '#7f8c8d' },
                { name: 'feature', color: '#2980b9' },
              ],
            },
          },
        },
        include: { Labels: true, Memberships: true },
      });

      // Everything else in this workspace is written through its scope, which
      // stamps `workspaceId` on every row.
      const scoped = client.$scope({ workspaceId: workspace.id });
      const now = Date.now();
      await scoped.task.createMany({
        data: Array.from({ length: 12 }, (_, n) => ({
          number: n + 1,
          title: `${spec.name} task ${n + 1}`,
          body: n % 3 === 0 ? null : `Something to do about ${spec.slug}.`,
          status: STATUSES[n % STATUSES.length],
          priority: (n % 3) + 1,
          // `: undefined` rather than `: null` — a nullable FK cannot be
          // written as null through the typed payload (see the README's
          // "What this found"), and omitting it means the same thing here.
          assigneeId: n % 2 === 0
            ? user(spec.members[(index + n) % spec.members.length]).id
            : undefined,
          // A third of them are already late, so `overdue` has something to say.
          dueAt: n % 3 === 0
            ? new Date(now - 86_400_000 * (n + 1))
            : new Date(now + 86_400_000 * (n + 1)),
        })),
      });

      // Labels on a few tasks and a comment on the first: the unique selectors
      // name `number` and `name` alone, and the scope completes them.
      for (const number of [1, 4, 7]) {
        await scoped.task.update({
          where: { number },
          data: {
            LabelsViaTaskLabels: { connect: { where: [{ name: 'bug' }] } },
          },
        });
      }
      await scoped.comment.create({
        data: {
          Task: { connect: { where: { number: 1 } } },
          authorId: user(spec.members[0]).id,
          body: `First look at ${spec.name} task 1.`,
        },
      });
    }

    const counts = await all.task.groupBy({
      by: ['workspaceId'],
      _count: true,
      orderBy: { workspaceId: 'asc' },
    });
    console.log(
      `seeded: ${counts.map((c) => `${c.workspaceId}=${c._count}`).join(' ')}`,
    );
  },
});
