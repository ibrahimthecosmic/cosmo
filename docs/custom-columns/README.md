# Custom columns

A custom column is one the database does not own. It is declared on the model
like any column, selectable like any column, and excluded from every payload.
Where its value comes from is configured once on the client, in one of two
flavours:

- **`Custom<T, Args>`**, an **app resolver**: your code runs after the query,
  once per query with every row. Never filterable or orderable, because the
  value does not exist in SQL.
- **`CustomSql<T, Args>`**, a **SQL expression**: a parameterised fragment
  interpolated into the statement. Selectable, filterable through the value
  type's operators, and orderable.

Both are strictly **opt-in**: a default read never runs a resolver or evaluates
an expression. This guide follows the blog example's `Author.avatarUrl` and
`Post.ageDays`; the contract is
[`specs/custom-columns.md`](../../specs/custom-columns.md).

## In this guide

- [Configuring](configuring.md) — also: Declaring · App resolvers
- [SQL expressions](sql-expressions.md)
- [Custom columns and live queries](live-queries.md)
