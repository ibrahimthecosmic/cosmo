# Security

## Reporting a vulnerability

Report it privately, through GitHub's private vulnerability reporting: the
repository's **Security** tab → **Report a vulnerability**. Please do not open a
public issue or pull request for it.

Say what an attacker can do and under which conditions, the cosmo version or
commit, and the smallest reproduction you have. The fix lands on `main` and in a
patch release; the advisory and the `CHANGELOG.md` entry credit you unless you
ask otherwise.

A vulnerability in the driver fork
([ibrahimthecosmic/postgres](https://github.com/ibrahimthecosmic/postgres)) can
be reported the same way on either repository.

## Supported versions

The latest 1.x release. A fix is not backported to an older tag.

## What counts

Input reaching the database as anything but a bound value or an identifier from
the generated artifact (the raw-SQL surfaces, `$sql` and `$raw`, run the SQL you
hand them, by design); a live query or a relay delivering a row to a subscriber
whose filter or tenant scope excludes it; the relay accepting a connection
without its token; a connection string's password reaching a log, an error
message or the terminal.
