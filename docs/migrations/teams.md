# Migrations: Working as a team

Part of [Migrations](README.md).

## Working as a team

Two branches that each add a model meet in four files: the entry file you edit,
and three that cosmo writes — `models.base.ts`, `models.base.meta.json` and
`cosmo.metadata.json` (its `sourceHash` line conflicts on every such merge).
Merge the files you own by hand: the SQL files and the entry file. Resolve the
generated ones by regenerating, never by hand:

```sh
git checkout --theirs models.base.ts models.base.meta.json cosmo.metadata.json
cosmo migrate --no-pull       # applies the other branch's files to your database
cosmo pull                    # rewrites the base file from the database
cosmo generate                # rewrites the artifact from the merged entry file
```

To keep diffs and merge tools out of them, mark them generated:

```gitattributes
src/models.base.ts           linguist-generated=true eol=lf
src/models.base.meta.json    linguist-generated=true eol=lf
src/cosmo.metadata.json      linguist-generated=true eol=lf
src/cosmo.metadata.ts        eol=lf
```

`eol=lf` keeps the generated files byte-identical to what `cosmo generate`
writes on every machine. cosmo compares with line endings normalised anyway — a
CRLF checkout (Git for Windows' default) of a current artifact passes
`generate --check` — but a diff tool or a formatter may not.

**A late merge.** A migration is named by when it was created, not by when it
merges. When an older branch's file lands after a newer one deployed, it sorts
before an applied migration, and every environment that ran the newer one
refuses it as `out-of-order`. Before merging, rename it to now — `git mv`, the
same body under a later timestamp:

```sh
git mv migrations/20261001090000_tags.sql migrations/20261006120000_tags.sql
```

A database that already applied it under the old name (yours) sees the same body
under a new name and moves the ledger row (`renamed`), running nothing.
`--allow-out-of-order` is for the other case: the file already deployed
somewhere under its old name.

**One dev database, several branches.** Switch branches against a database that
ran the other branch's migrations, and its tables are in the database but not in
your files. `migrate` notices — the ledger holds files this checkout lacks
(`missing`) — and does not pull them into your base file:

```
cosmo migrate: the database has migrations this checkout lacks (20261005090000_tags.sql); not pulling — `cosmo migrate reset` rebuilds it from this checkout's files
```

`cosmo pull` says the same and pulls anyway. `cosmo migrate reset` puts the
database back in step with the branch: it drops every schema (or, with
`--database`, the database itself), applies every file of this checkout, pulls,
and runs the seed when `cosmo.json` names one. It refuses a database that is not
on this machine, or whose ledger another project shares, without `--force`.
There are no down migrations; reset is the way back.

## CI

```sh
cosmo migrate status          # exit 1 if anything is pending or modified
cosmo migrate --dry-run       # validates every file, prints the plan, applies nothing
cosmo migrate                 # apply (a deploy step)
cosmo generate --check        # the artifact matches the models
```

A pull request's job runs the history against a fresh database and holds the
committed files to it. `migrate` re-pulls the base file, so a stale or
hand-resolved base file shows up as a diff, by name:

```sh
createdb app_ci
DATABASE_URL=postgres://…/app_ci cosmo migrate
cosmo generate --check
git diff --exit-code          # the base file the migrations produce is the one committed
```

Only a check's finding exits 1. A usage or `cosmo.json` mistake exits 2, a
database that cannot be reached exits 3, and a command that ran and failed exits
4, so a script can branch on what happened
([specs/cli.md "Exit codes"](../../specs/cli.md)):

```sh
cosmo migrate status
case $? in
  0) echo "up to date" ;;
  1) cosmo migrate ;;           # pending files: apply them
  *) exit 1 ;;                  # the check itself could not run
esac
```

`status` and `--dry-run` both run the full file validation, so a broken
migration file fails a pull request before it reaches a database.

A migration and the build that reads it are two deploys, and they can land in
either order. `client.$verify()` is the check for that
([Errors](../errors/asking-first.md#asking-first-instead-of-finding-out)): one
catalog statement that says whether this build's artifact matches the database
it just connected to, which is worth awaiting at boot or in a readiness probe
when a release migrates.
