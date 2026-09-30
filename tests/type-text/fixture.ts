// What a user reads: the diagnostics and hover text `type_text_test.ts` pins
// (backlog B174, B175). NOT type-clean on purpose — every `// ERROR <name>`
// line below is a mistake, and the test asserts what the checker says about
// it. Checked only through the compiler API, never by `deno task check`.
import type { Models } from '../models.ts';
import type { Client } from '../../src/mod.ts';

declare const client: Client<Models>;

export async function read() {
  const HOVER_findMany = await client.user.findMany();
  const HOVER_include = await client.user.findMany({
    include: { Articles: true },
  });
  const HOVER_omit = await client.user.findMany({ omit: { email: true } });
  return [HOVER_findMany, HOVER_include, HOVER_omit];
}

export async function mistakes() {
  // ERROR update_not_unique
  await client.user.update({ where: { name: 'x' }, data: {} });
  // ERROR if_version_no_column
  await client.user.update({ where: { id: 1 }, data: {}, ifVersion: 1 });
  // ERROR with_deleted_no_column
  await client.user.findMany({ withDeleted: true });
  // ERROR custom_in_data
  await client.user.update({ where: { id: 1 }, data: { totalFBFriends: 1 } });
  // ERROR generated_in_data
  await client.invoice.update({ where: { id: 1 }, data: { total: '1' } });
  // ERROR number_column_string
  await client.user.findMany({ where: { id: '1' } });
}
