// Declaration emit (B228): a library exporting one helper per verb and option
// shape, compiled with `declaration: true`. Each helper's inferred type has to
// be writable into the emitted `.d.ts` through `import("cosmo")` alone — a
// type the barrel does not export fails the build with TS4023, and a deep
// path into the package (`cosmo/dist/types/…`) would tie the consumer's
// declarations to cosmo's file layout. run.ts checks both.
import { createClient } from 'cosmo';
import { metadata, type Models } from './cosmo.metadata.ts';
import { custom } from './custom.ts';

export const client = createClient<
  Models,
  { langs: 'en' | 'bn'; defaultLang: 'en' }
>({ connection: '', metadata, custom, defaultLang: 'en' });

export const listPosts = () =>
  client.post.findMany({ select: { id: true, title: true } });
export const withAuthor = () =>
  client.post.findMany({ include: { Author: true } });
export const one = (id: number) => client.post.findOne({ where: { id } });
export const counts = () =>
  client.post.findMany({
    select: { id: true, _count: { select: { Comments: true } } },
  });
export const page = () => client.post.findMany({ page: 1, pageSize: 10 });
export const grouped = () =>
  client.post.groupBy({ by: ['authorId'], _count: true });
export const created = () =>
  client.author.create({
    data: { email: 'x', name: 'y' },
    select: { id: true },
  });
export const stream = () => client.post.findMany({ stream: true });
// deno-lint-ignore require-await -- an async callback's emitted type is the point
export const tx = () => client.$transaction(async (t) => t.post.findMany({}));
export const translated = () => client.post.findMany({ lang: 'bn' });
export const updated = () =>
  client.post.update({ where: { id: 1 }, data: { title: 'x' } });
export const counted = () => client.post.count({ where: { id: 1 } });
export const streamedUpdate = () =>
  client.post.updateMany({
    where: { id: 1 },
    data: { title: 'x' },
    stream: true,
  });
export const live = () => client.post.findMany({ subscribe: true });
export const liveOne = () =>
  client.post.findOne({ where: { id: 1 }, subscribe: true });
export const liveIncluded = () =>
  client.author.findMany({ include: { Posts: true }, subscribe: true });
export const aggregated = () => client.post.aggregate({ _count: true });
export const deleted = () => client.comment.deleteMany({ where: { id: 1 } });
export const upserted = () =>
  client.author.upsert({
    where: { email: 'x' },
    create: { email: 'x', name: 'y' },
    update: { name: 'z' },
  });
export const manual = () => client.$transaction();

export type PostRow = Awaited<ReturnType<typeof listPosts>>[number];
