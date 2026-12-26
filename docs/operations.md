# Operations

The things the owner of an installation does by hand, on a Mac that is logged in and on a tailnet. [The design note](design.md) lists what the product does not do.

## Names used below

| Placeholder | Meaning |
|---|---|
| `<host>.<tailnet>.ts.net` | The Mac's Tailscale name. |
| `<home>` | The data home, `~/.health-hub` unless you chose another. It holds `health.db`, `backups/`, `logs/`, `auth/` and `watch-spool/`. |
| `<release>` | An immutable checkout of one commit, such as `~/.local/opt/health-hub/releases/<commit>`, outside any development checkout. |
| `<node>` | The absolute path of the Node that `mise.toml` pins: in `<release>`, `mise install` installs the pinned Node 24 and Bun 1.4.5, and `mise which node` prints the path. `package.json` accepts Node 24.10 or later, below 25. |
| `<port>` | The service's loopback port, such as `8787`. The receiver always uses `127.0.0.1:8788`. |
| `<service>`, `<receiver>`, `<import>`, `<backup>` | Your four LaunchAgent labels, such as `dev.health-hub.service`. |

Define `hh` in the shell you work in, pointing at the release you mean to use:

```sh
hh() { HEALTH_HUB_HOME=<home> <node> <release>/src/hh.ts "$@"; }
```

`tailscale` below is the Tailscale CLI; in the Mac app it is `/Applications/Tailscale.app/Contents/MacOS/Tailscale`.

## 1. Install or reinstall the service

### Stage a release

1. `git -C <checkout> fetch origin`, then `git -C <checkout> worktree add --detach <release> <commit>`.
2. In `<release>`: `mise install`, then `mise exec -- bun install --frozen-lockfile` and `mise exec -- bun run typecheck`. Both finish without errors. Run Bun through `mise exec --` unless mise's shims are on your PATH.
3. In `<release>`, from a shell with the ordinary umask 022: `HEALTH_HUB_HOME="$(mktemp -d)" mise exec -- bun run test`. You should see `fail 0`. Under umask 077 one receiver permission test fails; that is the test's own fixture, not the release.

### Create the archive (new installation only)

1. `hh init --time-zone <IANA zone> --day-start-hour 4`. You should see `Initialized <home>/health.db`. The day start cannot be changed later. `--vocabulary <file>` replaces the starter vocabulary.
2. If you see `Database already initialized`, this is an existing archive: upgrade it ([section 5](#5-upgrade-to-a-new-release-and-roll-back)) or restore it ([section 6](#6-back-up-restore-and-prove-the-off-site-copy)), never initialize it again.

### Enroll the owner and the assistants

1. Make the approval secret: `openssl rand -hex 32 | pbcopy`, paste it into your password manager, then clear the clipboard. It must be 64 lowercase hex digits.
2. In a local Terminal, `hh auth enroll-owner` and paste the secret at both hidden prompts. You should see `Owner enrolled. Previous grants and pending approvals were revoked.`
3. For each assistant, in a local Terminal: `hh auth add-client <client-id> --redirect-uri <uri> --ceiling write`. Use `--ceiling read` for a read-only assistant. It prints the client secret once; save it with the client ID in your password manager. Redirect URIs:
   - Claude: `https://claude.ai/api/mcp/auth_callback`.
   - ChatGPT: the production redirect shown in the plugin settings, normally `https://chatgpt.com/connector_platform_oauth_redirect`.

   If you see `Client enrollment displays its secret only on a local terminal`, rerun it in Terminal without redirecting its output. A lost client secret cannot be shown again; add a client with a new ID.

### Install the LaunchAgents

1. Write `~/Library/LaunchAgents/<service>.plist` (mode 0600):

   ```xml
   <?xml version="1.0" encoding="UTF-8"?>
   <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
   <plist version="1.0">
   <dict>
     <key>Label</key><string><service></string>
     <key>ProgramArguments</key>
     <array><string><node></string><string><release>/src/serve.ts</string></array>
     <key>WorkingDirectory</key><string><release></string>
     <key>EnvironmentVariables</key>
     <dict>
       <key>PATH</key><string>/usr/bin:/bin</string>
       <key>HEALTH_HUB_HOME</key><string><home></string>
       <key>HEALTH_HUB_PORT</key><string><port></string>
       <key>HEALTH_HUB_ISSUER</key><string>https://<host>.<tailnet>.ts.net</string>
     </dict>
     <key>RunAtLoad</key><true/>
     <key>KeepAlive</key><true/>
     <key>ThrottleInterval</key><integer>10</integer>
     <key>StandardOutPath</key><string><home>/logs/service-launchd.log</string>
     <key>StandardErrorPath</key><string><home>/logs/service-launchd.log</string>
   </dict>
   </plist>
   ```

   Use absolute paths everywhere; `~` is not expanded.

2. Write the other three the same way, with these differences:

   | Agent | Program arguments after `<node>` | Environment | Schedule and logs |
   |---|---|---|---|
   | `<receiver>` | `<release>/src/watch-receiver.ts` | `PATH`, `HEALTH_HUB_HOME` (required, no default) | `RunAtLoad`, `KeepAlive`, `ThrottleInterval` 10; stdout and stderr to `<home>/logs/watch-receiver.log` |
   | `<import>` | `<release>/src/hh.ts`, `import`, `<release>/src/adapters/watch.ts` | `PATH`, `HEALTH_HUB_HOME` | `RunAtLoad`, `StartInterval` 7200; stdout to `/dev/null`, stderr to `<home>/logs/watch-import.log` |
   | `<backup>` | `<release>/src/hh.ts`, `nightly-backup` | `PATH`, `HEALTH_HUB_HOME`, and `HEALTH_HUB_BACKUP_CONFIG` once off-site backup is set up | `RunAtLoad`, `StartCalendarInterval` Hour 5 Minute 30; stdout and stderr to `<home>/logs/nightly-backup-launchd.log` |

   Install the import only after the phone is paired ([section 2](#2-pair-or-re-pair-the-phone)), and the receiver only once `<home>/auth/watch-hmac` exists.
3. Check each file with `plutil -lint ~/Library/LaunchAgents/<label>.plist`; you should see `OK`.
4. Load each with `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/<label>.plist`.
5. If the service exits, its launchd log says `health-hub: service startup failed. Check the public HTTPS origin, loopback port, archive and private OAuth enrollment.` Startup stops when `HEALTH_HUB_PORT` is missing or invalid, `HEALTH_HUB_ISSUER` is not a bare `https://` origin (no path, port or trailing slash, not localhost), the owner is not enrolled, the archive is missing or has pending migrations, a data-home permission is wrong, or the port is in use. An issuer that is well formed but names the wrong host starts normally; every request through Funnel then gets `400`, because its Host does not match the issuer.

### Publish and check

1. On the Mac: `curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: <host>.<tailnet>.ts.net' http://127.0.0.1:<port>/.well-known/oauth-authorization-server`. You should see `200`. A `400` means the Host does not match the issuer.
2. `tailscale funnel --bg --https=443 http://127.0.0.1:<port>`. If Tailscale asks to enable Funnel for the tailnet, review the policy change and grant it to this machine only. Its certificate makes the hostname public.
3. `tailscale serve --bg --https=9443 http://127.0.0.1:8788`. Port 9443 is outside the ports Funnel can publish, so the receiver stays on the tailnet.
4. `tailscale funnel status` should show 443 with Funnel on, pointing at `<port>`, and 9443 as tailnet only, pointing at 8788.
5. From a device off the tailnet (a phone on mobile data with Tailscale disconnected):
   - `curl -s -D - -o /dev/null -X POST https://<host>.<tailnet>.ts.net/mcp` shows `401` and `WWW-Authenticate: Bearer resource_metadata="https://<host>.<tailnet>.ts.net/.well-known/oauth-protected-resource/mcp"`.
   - `curl -s -o /dev/null -w '%{http_code}\n' -X POST https://<host>.<tailnet>.ts.net/watch` shows `404`.
   - `https://<host>.<tailnet>.ts.net:9443/watch` does not connect.

   If any of these differ, take the 443 publication down with `tailscale funnel --https=443 off` until it is fixed.
6. If the hostname or tailnet changes, update `HEALTH_HUB_ISSUER`, reload the service, connect each assistant again ([section 3](#3-connect-an-assistant)) and change the phone's webhook address ([section 2](#2-pair-or-re-pair-the-phone)).

### After a restart

1. Nothing runs until you unlock the Mac and log in. For a planned restart on a FileVault Mac, `sudo fdesetup authrestart` unlocks the disk once, but the jobs still wait for login.
2. Make sure Tailscale opens at login (macOS Login Items). Both publications come back with it.
3. After login: `launchctl print gui/$(id -u)/<service> | grep 'state ='` shows `running` (same for `<receiver>`), `tailscale funnel status` matches step 4 above, and the public 401 check passes. The backup and import run once at login.

## 2. Pair or re-pair the phone

The phone app is Life Dashboard Companion ("Health Data for Home Assistant" on the Play Store), checked at version 1.36.0.

1. On the Mac, create the signing key once. This refuses to overwrite an existing key; if one exists, use it.

   ```sh
   ( umask 077; set -C; mkdir -p <home>/auth && openssl rand -hex 32 > <home>/auth/watch-hmac )
   ```

2. Load the receiver ([section 1](#install-the-launchagents)) and publish 9443. On the phone, sign in to the same tailnet in Tailscale and leave it connected. Keep every health data type off for now.
3. In the app's first-launch wizard, set **Webhook URL** to `https://<host>.<tailnet>.ts.net:9443/watch` and tap **Send Test Ping**. It gets **401**: the wizard cannot sign. The line `"reason":"signature_missing"` in `<home>/logs/watch-receiver.log` shows the ping reached the receiver. Finish the wizard.
4. Copy the key privately: `pbcopy < <home>/auth/watch-hmac`, paste it into a concealed password-manager field you can open on the phone, and clear both clipboards afterwards. Keep it out of chat, terminal output and logs.
5. In **Health**, open the webhook address, paste the key into **HMAC signing secret (optional)**, leave **Generate** alone and tap **Save**. Then reopen the address and tap **Send test**. Testing before saving still gives 401.
6. Working looks like: the app accepts the test, and `hh doctor` shows `Watch spool: <n> final file(s)` with a newer time (an identical repeat adds nothing). If it fails, read the refusal line ([section 8](#8-logs-and-refused-deliveries)).
7. Disconnect the phone from Tailscale and send the test over mobile data: it must not connect. Reconnect.
8. Allow the watch's writing app to share with Health Connect. Leave the app's **Receive**, **Screen Time** and any other destination off. In **Health > What to send** turn on **Steps**, **Total Calories**, **Exercise Sessions**, **Weight** (only if a scale writes it), **Resting Heart Rate**, **Heart Rate Variability**, **Respiratory Rate**, **VO2 Max** and **Sleep**, grant their reads and background reading, and leave everything else off.
9. In **Health > More > Advanced** turn on **Record metadata in payload** and keep **Daily totals in payload** on. In **Data resolution** choose **Every record** for Heart Rate Variability and Respiratory Rate.
10. Tap **Sync Now**, then turn on an hourly schedule. Load the import job ([section 1](#install-the-launchagents)). Later, with the app closed, check that a delivery arrived on its own schedule: `hh doctor`'s spool count has grown.

**A new key** for the same app: replace the key ([section 7](#7-rotate-the-approval-secret-and-the-phones-key)), then repeat steps 4–6. **A new hostname**: in **Health**, open the webhook address, change it to `https://<new host>.<tailnet>.ts.net:9443/watch`, paste the signing key into **HMAC signing secret (optional)** again (the app resets a destination's secret when its host changes), tap **Save**, then **Send test**. **After reinstalling the app**, keep the old deliveries apart from the new ones before any new delivery arrives:

1. Stop `<import>` ([section 4](#4-stop-and-resume-the-service-and-jobs)) and `launchctl bootout gui/$(id -u)/<receiver>`.
2. Move the spool out of the data home, keeping it private: `mv <home>/watch-spool ~/health-hub-spool-<date>`.
3. Load `<receiver>` again (it creates an empty spool), pair as above, then load `<import>`. Records already imported stay.

## 3. Connect an assistant

1. In the assistant, add a custom MCP connector with URL `https://<host>.<tailnet>.ts.net/mcp`, OAuth, and the client ID and secret from [section 1](#enroll-the-owner-and-the-assistants). In Claude this is under **Customize > Connectors**, using the option for your own OAuth client; in ChatGPT on the web, **Plugins > Add > Add custom MCP server**, then create, install and select the plugin in a chat. Ask for `health.read health.write offline_access` if the form has a scope field.
2. Connect. A page titled **Approve health-hub access** opens, showing the client, the exact redirect, the tool permissions, offline renewal and `Approval requests expire after 5 minutes.`
3. Paste the approval secret and press **Approve**. The assistant should report a connection.
4. `hh auth grants` lists one grant for that client with its expiry.

An access token lasts 30 minutes. If the approval included offline renewal (the page shows it; ask for `offline_access`), the assistant renews it on its own and each renewal gives the connection another 90 days, so a connection left unused for 90 days expires and needs a fresh approval. Without offline renewal, access ends when the access token expires.

When it does not work:

- **The page says "This approval request has expired"**: start the connection again from the assistant and approve within five minutes. Approve one connection per browser at a time.
- **Approve returns a short `{"retry_after_ms": …}` page**: the secret was wrong or entered within a second of a previous try. Go back, wait a second and enter it again.
- **The assistant shows an error after you approved, or `hh auth grants` is empty**: remove the assistant's saved account for this server (disconnect it), then use plain **Connect**. Never use **Reconnect** on the old entry: it redeems the code more than once and the server cancels the new grant. In `<home>/logs/operations.log` this shows as a `/token` line with result `200` followed by `400`s.
- **A working connection starts asking to sign in or its calls fail with 401**: the service did not accept the access token, whether it was missing, expired, revoked or issued for another address. If renewal does not fix it on its own, disconnect and **Connect** as above.
- ChatGPT may ask you to allow each write, including previews, in every new conversation.

To take access away: `hh auth grants`, then `hh auth revoke <grant-id>` (write `hh auth revoke -- <grant-id>` if the ID starts with `-`). To make an assistant read-only: `hh auth set-ceiling <client-id> --ceiling read`, which also removes its grants that could write; it then needs a new approval.

## 4. Stop and resume the service and jobs

Stop before `hh migrate`, `hh restore` or a release switch; neither command checks for other processes. If you skip it, a write made during a migration is lost if the migration is rolled back, and a write made during a restore lands in the database that gets replaced.

1. For `<import>` and `<backup>`: `launchctl print gui/$(id -u)/<label> | grep 'state ='` until it shows `not running`. `bootout` kills a running job, so wait.
2. `launchctl bootout gui/$(id -u)/<import>`, then `<backup>`, then `<service>`.
3. `lsof -nP -iTCP:<port> -sTCP:LISTEN` prints nothing once the service has exited. Make sure no `hh` command you started yourself is still running.
4. The receiver needs no database and can keep accepting deliveries. Stop it (`launchctl bootout gui/$(id -u)/<receiver>`) only to change its release.

Resume with `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/<label>.plist` for the service (and receiver, if stopped), then the import and backup, which each run once on load. If bootstrap answers `Bootstrap failed: 5: Input/output error` right after a bootout, the old process has not exited yet: wait a few seconds and repeat.

To import now without stopping anything: `launchctl kickstart gui/$(id -u)/<import>`. launchd starts no second run if one is already going; the result goes to `<home>/logs/watch-import.log`. To preview without writing: `hh import <release>/src/adapters/watch.ts --dry-run`; its last line has `"outcome":"preview-only"` and the counts. The spool `<home>/watch-spool/raw` must exist first (the receiver creates it when it first starts); without it the run ends with `"outcome":"failed"`, `"phase":"scan"` and an `ENOENT` reason.

## 5. Upgrade to a new release and roll back

1. Stage the new release ([section 1](#stage-a-release)) and point `hh` at it.
2. `hh doctor`. You should see `Database checks passed`, or `Finding: Pending migrations: <names>. Run hh migrate.` It exits 0 either way, so read the output.
3. Stop the service and jobs ([section 4](#4-stop-and-resume-the-service-and-jobs)).
4. If migrations are pending: `hh migrate`. You should see `Applied <n> migration(s)`. It first writes and verifies `<home>/backups/pre-migrate-<time>.db`. A failure before that point (such as `Applied migration … does not match the repository filename or checksum`, or snapshot row counts that differ because something is writing) leaves the database untouched. A failure after it puts the snapshot back and ends with `Restored pre-migrate snapshot <file>`, keeping the half-migrated database in `<home>/backups/replaced-<time>/`. If putting it back fails too, the message starts `Migration failed and could not restore <file>`; leave everything stopped. Then `hh doctor` must print `Database checks passed`.
5. Point each plist at the new release: its working directory, its entry point and, for `<import>`, the adapter path. Then check that each file still parses and is still mode 0600:

   ```sh
   R=<release>; A=~/Library/LaunchAgents; pb=/usr/libexec/PlistBuddy
   $pb -c "Set :WorkingDirectory $R" -c "Set :ProgramArguments:1 $R/src/serve.ts" $A/<service>.plist
   $pb -c "Set :WorkingDirectory $R" -c "Set :ProgramArguments:1 $R/src/watch-receiver.ts" $A/<receiver>.plist
   $pb -c "Set :WorkingDirectory $R" -c "Set :ProgramArguments:1 $R/src/hh.ts" -c "Set :ProgramArguments:3 $R/src/adapters/watch.ts" $A/<import>.plist
   $pb -c "Set :WorkingDirectory $R" -c "Set :ProgramArguments:1 $R/src/hh.ts" $A/<backup>.plist
   plutil -lint $A/<service>.plist $A/<receiver>.plist $A/<import>.plist $A/<backup>.plist
   stat -f '%Lp %N' $A/<service>.plist $A/<receiver>.plist $A/<import>.plist $A/<backup>.plist
   ```

   Each file shows `OK`, then `600`. Note the time with `date -u +%Y-%m-%dT%H:%M:%SZ`, stop the receiver, then resume everything ([section 4](#4-stop-and-resume-the-service-and-jobs)). The log lines below carry a `time` field in the same UTC form; only lines stamped after the time you noted belong to this restart. Confirm launchd loaded the new paths: for each label, `launchctl print gui/$(id -u)/<label> | grep 'working directory ='` shows `<release>`, and `launchctl print gui/$(id -u)/<label> | grep -F <old release>` prints nothing, where `<old release>` is the one you are leaving. Confirm the running processes use it too: `lsof -a -d cwd -Fn -p "$(lsof -nP -t -iTCP:<port> -sTCP:LISTEN)"` ends with `n<release>`, and the same with `8788` for the receiver.

   A successful start writes nothing to `service-launchd.log`, so judge it by the listeners and their logs instead. The loopback discovery check ([section 1](#publish-and-check)) shows `200` and adds a line to `<home>/logs/operations.log` with `"operation":"/.well-known/oauth-authorization-server"` and `"result":"200"`. `curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:8788/watch` shows `401` and adds a `"reason":"signature_missing"` line to `<home>/logs/watch-receiver.log`, not to `operations.log`. No `operations.log` line stamped after the time you noted has a `5xx` result: `grep '"result":"5' <home>/logs/operations.log` also prints older lines, so compare each match's `time`. The status there is written as a string, `"result":"401"`, unlike the number in the receiver's `"status":401`; a check that compares it as a number sees a failure that is not there.

   Loading `<backup>` starts a backup run at once, and with off-site configured its check against the remote can take a few minutes, longer than the other checks. While `launchctl print gui/$(id -u)/<backup> | grep 'state ='` shows `running` it is working, not hung: leave it loaded. It has finished when that shows `not running` and the newest line in `<home>/logs/nightly.log` stamped after the time you noted is `nightly-offsite` with `"result":"already-completed"` or `nightly-offsite-retention` with `"result":"completed"` (without off-site, `nightly-local` with `"result":"verified"` or `"already-completed"`). A `"result":"failed"` line means the run failed.

   If you start an import by hand right after resuming (`launchctl kickstart gui/$(id -u)/<import>`), launchd may hold the job back for some seconds after its run at load, so the command can seem to hang or time out while the import runs and finishes normally. Do not judge the import by the command's return: read the newest `watch_import` line in `<home>/logs/watch-import.log`, whose `started_at` (UTC) is after your command and whose `outcome` is `preview-only` or `committed`, not `failed`.
6. Check: the loopback discovery `200` and the public `401` ([section 1](#publish-and-check)); `hh auth grants` lists the same grants; the phone's **Send test** is accepted; `hh doctor` passes; and one real read through the connected assistant (ask it for today's overview) works. The other checks can all pass while authenticated tool calls fail.
7. Keep the previous release directory until you are satisfied.

**Roll back.** If no migration ran, point the plists back at the previous release and restart: step 5's commands with `R=<previous release>`, stopping first as in step 3. If migrations ran, the previous release refuses every command that opens the live database, `hh restore` and `hh auth` included (`Database was migrated by newer code`); it can still print help and verify an older snapshot file. With everything stopped, run the **new** release's `hh restore <home>/backups/pre-migrate-<time>.db`: it prints `Restored …` and `Pending migrations: …`; do not migrate. Point the plists back at the previous release, check that its `hh doctor` prints `Database checks passed`, and restart. The migrated database moves to `<home>/backups/replaced-<time>/health.db`; anything written after the migration exists only there and has to be entered again.

**New starter vocabulary.** An upgrade never changes an existing archive's vocabulary. After any pending migrations, `hh vocabulary add <release>/vocabulary/starter.json` adds missing metrics, event kinds and meal slots in one transaction while the service and jobs keep running. It prints JSON listing each key added or skipped; existing definitions are left unchanged. If it refuses because a new key or alias collides with an existing one, nothing is added: run it on a copy of the file without the conflicting entry. To give an existing metric the starter's new aliases or conversions, have the assistant add them with `define`.

## 6. Back up, restore, and prove the off-site copy

### Nightly and manual snapshots

The nightly job writes and verifies `<home>/backups/daily-<UTC time>.db` at 05:30 and again at login if that run was missed. It keeps the 14 newest dailies and the first of each month locally; the off-site copy instead keeps the newest snapshot of each of the last 14 days that have one and the newest of every month; real imports keep their 20 newest `pre-import-*` snapshots and migrations their `pre-migrate-*` for 90 days. Each run adds lines to `<home>/logs/nightly.log`: `nightly-local` with `verified` or `already-completed`, and with off-site configured `nightly-offsite` (`saved` with a `snapshot_id`) and `nightly-offsite-retention`.

For a snapshot by hand: `hh backup` prints the new file's path; `hh verify <file>` prints `Verified <file>`.

### Set up the off-site copy

1. Install restic and rclone.
2. Create an rclone remote with the narrowest access the provider offers (for Google Drive, access only to files rclone creates), keeping its configuration private: `RCLONE_CONFIG=<home>/auth/rclone.conf rclone config`, then `chmod 600 <home>/auth/rclone.conf`.
3. Make the repository password: `( umask 077; set -C; openssl rand -hex 32 > <home>/auth/restic-password )`. Copy it into your password manager with the remote and folder names. Without it the off-site copy cannot be read. Keep what you need to reach the remote (the account and how to sign in to it) somewhere other than this Mac as well.
4. `RCLONE_CONFIG=<home>/auth/rclone.conf restic -r rclone:<remote>:<folder> --password-file <home>/auth/restic-password init`. Use a repository that holds nothing but this journal's backups: the nightly retention prunes the whole repository.
5. Write `<home>/auth/offsite-backup.json` (mode 0600) with exactly these keys, all paths absolute:

   ```json
   {
     "repository": "rclone:<remote>:<folder>",
     "restic": "<absolute path of restic>",
     "rclone": "<absolute path of rclone>",
     "rclone_config": "<home>/auth/rclone.conf",
     "password_file": "<home>/auth/restic-password",
     "extra_directories": ["<optional absolute directory>"]
   }
   ```

6. Add `HEALTH_HUB_BACKUP_CONFIG` = that file's path to `<backup>`'s environment, wait until the job is not running, bootout and bootstrap it. `<home>/logs/nightly.log` should gain `nightly-offsite` with `"result":"saved"` and then `nightly-offsite-retention` with `"result":"completed"`.

Only the verified daily snapshot and any `extra_directories` leave the Mac. Grants, client secrets, the approval verifier, the phone key, the spool and the logs stay local: keep the directories that hold them out of `extra_directories`, and do not put the live database, its `-wal` and `-shm` files or other snapshot folders there. Losing the Mac loses deliveries not yet imported.

### Prove the off-site copy can be recovered

Do this once after setup and again after any change of destination.

1. `export RCLONE_CONFIG=<home>/auth/rclone.conf`, then `restic -r rclone:<remote>:<folder> --password-file <home>/auth/restic-password snapshots` and note the newest ID.
2. `T="$(mktemp -d)"`, then `restic -r rclone:<remote>:<folder> --password-file <home>/auth/restic-password restore <id> --target "$T/files"`.
3. `find "$T/files" -name 'daily-*.db'` finds one file. Nothing under `$T/files` is an `auth/` directory.
4. `HEALTH_HUB_HOME="$T/home" <node> <release>/src/hh.ts restore <that file>` prints `Restored …`; if it also prints `Pending migrations`, run the same command with `migrate`. Then the same with `doctor` prints `Database checks passed`.
5. `sqlite3 "$T/home/health.db" "SELECT max(day), count(*) FROM event"` shows the newest day and the number of events you expect at the time of that snapshot.
6. Delete `$T`.

### Restore a snapshot over the live archive

1. Stop the service and jobs ([section 4](#4-stop-and-resume-the-service-and-jobs)).
2. `hh restore <file>`. You should see `Restored <file>`. The previous `health.db` moves to `<home>/backups/replaced-<time>/`, with its `-wal` and `-shm` files only if they exist; with everything stopped they normally do not, and that `health.db` holds the latest rows. If it prints `Pending migrations`, run `hh migrate`.
3. `hh doctor` prints `Database checks passed`. Resume.

If the copy fails verification (for example `hh: file is not a database`), nothing is moved. If a later step fails, the previous database is moved back and the error is printed. If moving it back also fails, the message starts `Restore failed and could not move back <home>/backups/replaced-<time>`, and the previous database is in that directory. A command killed partway can leave a `health.db.restoring-*` file or `backups/.backup-*` directory; `hh doctor` names it as `safe to delete when no hh command is running`.

**On a new Mac**, install as in [section 1](#1-install-or-reinstall-the-service) but restore the off-site daily instead of running `hh init`; then enroll the owner and the clients again, make a new phone key and pair the phone, because none of that is in the backup.

## 7. Rotate the approval secret and the phone's key

**Approval secret.**

1. Make a new secret as in [section 1](#enroll-the-owner-and-the-assistants) and run `hh auth enroll-owner` with it. Reusing the old one is refused with `Use a newly generated approval secret for recovery.`
2. Enrollment revokes every grant and pending approval at once; the service keeps running. Connect each assistant again ([section 3](#3-connect-an-assistant)), disconnecting its old account first.

**Phone signing key.**

1. Replace the key in one step; the receiver reads it on every delivery, so it needs no restart:

   ```sh
   ( umask 077; openssl rand -hex 32 > <home>/auth/watch-hmac.new && mv <home>/auth/watch-hmac.new <home>/auth/watch-hmac )
   ```

2. Until the phone has the new key, its deliveries get 401 (`signature_mismatch`) and wait in its queue.
3. Copy the key to the phone, **Save** and **Send test** as in [section 2](#2-pair-or-re-pair-the-phone), steps 4–6.

## 8. Logs and refused deliveries

| File under `<home>/logs/` | Written by | Holds |
|---|---|---|
| `operations.log` | the service | One JSON line per request: `operation` (the known path, `auth` or `interaction` for an approval step, otherwise `unknown-route`), `run_id`, `time`, `count`, `duration_ms` and `result` (the status, or `disconnected`); `/token` lines add `grant_type` and any `oauth_error`, `/mcp` lines the `tool`. Five 5 MiB generations. |
| `nightly.log` | the nightly job | One JSON line per stage and result. Five 5 MiB generations. |
| `watch-receiver.log` | the receiver's stderr | Startup errors and one line per refused delivery. Accepted deliveries are not logged. |
| `watch-import.log` | the import's stderr | Per run, a `watch_mapper` count summary and a `watch_import` outcome (`preview-only`, `committed` or `failed`) with refusal and conflict counts by reason. Not rotated; it grows slowly. |
| `service-launchd.log`, `nightly-backup-launchd.log` | launchd | Whatever the paths in your plists name: startup failures and thrown errors. |

A refused delivery looks like this, with the time in UTC:

```json
{"time":"2026-12-10T01:10:53.453Z","method":"POST","path":"/watch","status":401,"reason":"signature_missing"}
```

| Reason | Status | Usually means |
|---|---|---|
| `signature_missing` | 401 | An unsigned request: the wizard's test ping, or **Send test** before **Save**. |
| `signature_mismatch` | 401 | The phone's key differs from `<home>/auth/watch-hmac`; paste it again and **Save**. The line adds the body length and a few header values. |
| `signature_malformed`, `signature_duplicate` | 401 | The signature header is not one `sha256=` plus 64 lowercase hex digits. |
| `path_not_found`, `method_not_allowed` | 404, 405 | The webhook URL's path is not exactly `/watch`, or not a POST. |
| `receiver_busy` | 429 | Two deliveries were already in progress; the phone retries. |
| `key_unavailable` | 503 | The key file is missing, not mode 0600, not yours, or not 64 lowercase hex digits. `hh doctor --fix` sets the modes of the paths hh manages (the data home, `backups/`, `logs/`, the databases, `auth/`, and once the spool exists the key and the spool); it does not change ownership, replace something of the wrong type or touch other files such as the rclone and restic files. |
| `storage_error` | 503 | The spool could not be written; check disk space and `hh doctor`. |

Other reasons (`receive_timeout`, `body_too_large`, `invalid_http`, …) name what was wrong with the request. A 401, 404 or 405 stalls the phone's queue until fixed; deliveries then resume in order.

When nights are missing: check the latest `health_connect` run in `overview` (or the last outcome in `watch-import.log`), then whether `hh doctor`'s spool count grows. If it does not, look at the app's **Logs** and the writing app's records in Health Connect, and use **Sync Now**. For a gap older than ordinary sync covers, use the app's **Send history** while the records are still on the phone, after granting the app permission to read older history; without it the backfill comes back short without saying so.
