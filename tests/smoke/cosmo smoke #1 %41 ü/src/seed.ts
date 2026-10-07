// The module `cosmo seed` runs in the smoke (B352): a write through a
// relation and a read back, so the client the command builds has run.
import { defineSeed } from '../../../../src/mod.ts';
import type { Models } from './cosmo.metadata.ts';

export default defineSeed<Models>({
  run: async (client) => {
    await client.author.deleteMany({ where: {} });
    await client.author.create({
      data: {
        name: 'Ada',
        email: 'ada@example.com',
        Posts: {
          create: { data: [{ title: 'Hello', body: 'From every OS' }] },
        },
      },
    });
    const [post] = await client.post.findMany({ include: { Author: true } });
    if (post?.Author.name !== 'Ada' || post.titleLength !== 5) {
      throw new Error(`the seed read back ${JSON.stringify(post)}`);
    }
  },
});
