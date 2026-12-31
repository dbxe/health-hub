# health-hub: design note

## What this is

Health-hub is a health journal for one person, kept on one machine. It has no interface of its own: an AI assistant connects over the Model Context Protocol and calls its tools. The assistant reads meal photos and lab reports and makes estimates; the service validates, converts, stores and answers. The journal's records are in one SQLite database, `health.db`, in the data home (`$HEALTH_HUB_HOME`, default `~/.health-hub/`); sign-in state is in a separate `auth/authorization.db`, and phone deliveries, the phone's signing key, logs, backups and optional configuration are separate files there.

- **The service** (`src/serve.ts`, `src/http/`) serves the tools and OAuth sign-in on loopback; Tailscale Funnel publishes it. The tools are in `src/tools.ts`; writes, reads and queries are in `src/core.ts`, `src/nutrition.ts` and `src/query.ts`; storage, migrations and checks are in `src/db.ts`. `src/server.ts` serves the same tools over stdio for local use.
- **The phone receiver** (`src/watch-receiver.ts`, `src/watch-spool.ts`) accepts signed deliveries from the phone over private tailnet HTTPS and keeps each body in the spool.
- **The scheduled import** (`hh import src/adapters/watch.ts`, with `src/adapters/`, `src/import-adapter.ts` and `src/ingest.ts`) turns the spool into records every two hours.
- **The nightly backup** (`hh nightly-backup`, `src/nightly-backup.ts`) takes a verified local snapshot and, when configured, an encrypted off-site copy through restic.
- **`hh`** (`src/hh.ts`) runs maintenance and owner enrollment.

[Operations](operations.md) covers running an installation; [the guide](guide.md) covers day-to-day use.

## Stated limits

- Deleting a record leaves a tombstone: the row, its change-log entries and every snapshot that holds it keep the data, and nothing erases it for good.
- Once any record, even a deleted one, refers to a metric, its category, unit, value type, daily reducer and existing conversions are fixed; a wrong meaning is fixed by defining a new metric, and no command merges two metrics.
- Text results such as "negative" are stored and read but never aggregated.
- A unit with no conversion is refused, and no food converts between mass and volume.
- A basis says how a value was obtained; no record carries a numeric confidence or an uncertainty range.
- The hour at which a journal day starts is chosen at `hh init` and cannot be changed later.
- A time given without an offset and without a named zone is read in the zone that is current now, never in the zone that was current at that time, so a past trip's offset-less times need their zone named; the current zone can only be set for a day within one day of today.
- A record known only by its day never satisfies a time-of-day condition.
- A night belongs to the day it started, which can place naps, split nights and travel days on an unexpected day.
- The same metric arriving from two sources on one day is counted from both; `query` warns but nothing deduplicates or prefers a source.
- Standing supplements count only on days with food logged and only in nutrient totals reduced by sum; there are no per-day doses, adherence records or checks for a supplement already logged as a food.
- Targets are daily; there are no weekly targets.
- A food backfill cannot be undone in one step; a backfill of a line without a stored weight uses the serving's current size even if it changed since logging; recipes keep their ingredients until edited.
- When two writers correct the same record, the later write wins without a stale-edit check.
- Statistics are descriptive (counts, central values, spread and Spearman's rho), with no significance tests, causal claims or plausibility warnings.
- The service does not read photos or PDFs, store documents, look up foods online, keep high-frequency samples or strength sets, or send reminders or anything else unprompted.
- Two lab analytes that share a printed name but differ in specimen or method are told apart only by the assistant defining a separate metric.
- Deleting a record at the source does not delete it here; the phone's deletion notices are counted and ignored.
- A night that the phone later rewrites under a new ID appears twice until one is deleted by hand.
- `hh migrate` and `hh restore` do not detect a running service or import, and `hh` assumes one maintenance command at a time with nothing else changing the data home while it runs.
- `hh` recognises its files by name, so a file of your own in `backups/` named like a snapshot can be pruned.
- `hh doctor` runs SQLite's integrity and foreign-key checks, the schema invariants and file-mode checks, lists leftover staging files and the spool's size, and exits 0 even when it prints findings such as pending migrations.
- Nothing alerts the owner when the phone stops delivering, Tailscale is down, the service is unreachable or a backup fails.
- After a cold restart nothing runs until the owner unlocks the Mac and logs in, because every job is a per-user LaunchAgent.
- The service does not protect its availability against a flood of public traffic, though a flood discloses nothing and gains no access.
- Anything running as the owner's macOS user can read the archive and the service's secrets, and revoking a grant does not recall records an assistant has already read.
- No command rotates the service's token-signing and cookie keys or changes or removes a client and its secret; `hh auth enroll-owner` replaces only the approval secret.
- An assistant that presents an authorization code or refresh token it already used, while that code or token is still within its lifetime (for example after losing the reply to a renewal and retrying), cancels its grant and needs a fresh approval; after the lifetime the request is simply refused.
- The phone app holds up to 700 undelivered payloads and can drop the oldest during a long outage; a 401 or 404 from the receiver stalls its queue until corrected.
- The spool keeps every delivered body until removed by hand; files whose names are not delivery files are ignored, but one unsafe or damaged delivery file, or an unsafe spool directory, stops every later import until it is repaired.
- The spool cannot tell two installations of the phone app apart.
- The watch import takes sleep and workouts only from the writer `com.fitbit.FitbitMobile`, counts any session shorter than three hours as a nap, and excludes readings without a civil offset, which includes the app's hourly heart-rate-variability and respiration packets.
- Imported workouts include walks the watch detected on its own; nothing records intent or intensity.
- If a person edits a night's times, its stage minutes still come from the interval the watch reported.
- A day's step and energy totals cover the phone's midnight-to-midnight day, cannot be split at a different day start, and today's total can still grow.
- Heart rate variability and respiratory readings are kept as sent, on the day of their own timestamp; no night average is computed, and a day with several readings answers with the last one unless another reducer is asked for.
- A journal upgraded from a version that computed night averages can keep one beside the plain readings when its night's deliveries contradict each other, when someone edited the average or later restores a deleted night, or when the spool was moved away (the readings it replaced then stay missing too); the assistant can delete a leftover one, and later imports do not bring it back. If the spool still holds a night but not its readings, the next import removes that night's average and puts nothing in its place.

## Why it is this way

- **Meaning is data, structure is code.** A new kind of measurement or session is a vocabulary entry, not a table, so another person's devices need no schema change; core code names only the `meal` event kind.
- **Logged meals are frozen.** An intake keeps the nutrients it had when logged, split by basis, with a gap marker where a part was unknown; editing a food changes future logs only, and past lines change only through an explicit amendment or backfill, so history never shifts silently.
- **Unknown is not zero.** A total built from parts that lacked a value is reported as incomplete rather than summed as if complete.
- **The change log and request keys are never pruned.** The change log is how a mistake is found and undone in a later conversation, and a retry stays safe however late it arrives.
- **A request key hashes the arguments as sent.** `"now"` is hashed as the text `now`, so a late retry of the same call matches the first one and returns its result instead of being refused.
- **Through tools, a known source key never updates anything.** Re-entering a lab report with the same accession returns the existing draw or refuses; only adapters update by key.
- **The current zone only takes effect from about now.** A version that scheduled zones by date failed review twice (it refused same-day eastward travel and could leave no current zone), and nothing else reads a zone history.
- **The day start is fixed** because every stored record's day depends on it; changing it would mean recomputing every day in one step.
- **`node:sqlite`, not `bun:sqlite`.** On macOS `bun:sqlite` uses Apple's system SQLite, whose version follows macOS and whose build options differ; Node bundles its own SQLite, so one Node release means one SQLite everywhere. Bun only installs packages.
- **How `hh migrate` rebuilds tables.** SQLite's procedure for a change that rebuilds a table needs foreign-key enforcement off, and `PRAGMA foreign_keys` does nothing inside a transaction, so the runner owns both and a migration file may contain neither. For each pending file it runs, in order: `PRAGMA foreign_keys = OFF` outside any transaction; `BEGIN IMMEDIATE`; the file; `PRAGMA foreign_key_check`, which must return no rows; the `schema_migration` row; `COMMIT`; `PRAGMA foreign_keys = ON`. Before the first file it writes a pre-migrate snapshot and refuses to go on unless the snapshot verifies and its row counts equal the live database's (unequal counts mean something is writing). After the last file it reruns the integrity, foreign-key and invariant checks and requires the row counts of `event`, `observation`, `intake`, `food`, `context_item` and `change_log` to be unchanged, which catches a rebuild that silently drops historical rows; any failure after the snapshot puts it back, and if putting it back fails the command says so.
- **The phone goes through a private receiver.** The receiver is a separate process with no database, so deliveries keep arriving while the database is offline for maintenance; it listens on loopback port 8788, and Tailscale Serve forwards to it from port 9443, outside the ports Funnel can publish, so it is never public.
- **The spool is kept whole** because it is the only copy of what the phone sent, so a corrected mapping can be applied to all of it.
- **A nap is an attribute, not a kind.** A session that a later revision moves across the three-hour line keeps the same event and ID, with only `nap` recomputed.
- **The service trusts its configured origin, not request headers.** The issuer and resource are configured, incoming forwarded headers are discarded, and Host must match, so no header can make the service believe it is somewhere else.
- **A repeated authorization code or spent refresh token cancels the grant** while it is still within its lifetime, following [RFC 6749 section 4.1.2](https://www.rfc-editor.org/rfc/rfc6749.html#section-4.1.2) on code reuse; after that it is only refused. This is why an assistant's Reconnect on a stale entry, which redeems a code more than once, ends with no connection.
