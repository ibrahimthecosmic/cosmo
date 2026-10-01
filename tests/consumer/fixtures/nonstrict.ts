// A project with `strictNullChecks` off (B227). cosmo's types cannot work
// there, so `createClient` refuses the setting by name and hands back an
// untyped client: run.ts expects exactly one error, the one naming the fix,
// and none from the lines that use the client.
import { createClient } from 'cosmo';
import { metadata, type Models } from './cosmo.metadata.ts';

const client = createClient<Models>({ connection: '', metadata });
const rows = await client.post.findMany({ select: { id: true, title: true } });
export const first: number = rows[0].id;
export const one = await client.post.findOne({ where: { id: 1 } });
