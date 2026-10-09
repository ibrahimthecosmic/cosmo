# Custom columns: Custom columns and live queries

Part of [Custom columns](README.md).

## Custom columns and live queries

App resolvers **re-run on every refresh** of a subscription that selects them. A
resolver backed by an external API therefore pays one call per refresh per
subscription; the throttle window is the lever (`subscribe: { throttle }`, per
client or per subscription).

```ts
const avatars = client.author.findMany({
  select: { name: true, avatarUrl: true },
  subscribe: { throttle: 5000 },
});
avatars.on('data', ({ data }) => data.map((a) => a.avatarUrl));
avatars.destroy();
await client.$disconnect();
```
