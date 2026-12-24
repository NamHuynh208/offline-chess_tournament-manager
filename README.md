# USCC Tournament Manager

A web app that helps chess arbiters record and publish tournament results alongside Swiss-Manager. Arbiters enter scores at the board on a phone, players confirm them, and official results appear on the projector automatically. The interface is in Vietnamese.

**Live demo:** https://giaidau.namprojects.site/demo (made-up tournaments, no account needed; your changes are visible only to you).

## Key features

- **Results entered at the board**: find a game by board number, name or starting number; players confirm on the arbiter's phone; an offline queue keeps entry working without a connection.
- **Projector view**: shows all 40 boards on one page, updates without reloading, and displays only official scores.
- **Works with Swiss-Manager**: imports player lists and pairings (XML/XLS) with a preview step, exports results to XML and Excel.
- **Data safety**: three roles, an audit log, and protection against overwrites when several arbiters edit the same game.

**Tech stack:** Next.js 15, React 19, TypeScript, Prisma, SQLite, Tailwind CSS 4, Playwright. Deployed with PM2 and Nginx on Ubuntu.

## Run locally

```bash
npm ci
cp .env.example .env
npx prisma migrate deploy
npm run db:seed
npm run dev
```

Open http://localhost:3000. If no passwords are set in `.env`, the seed command prints random ones to the console once.

Terms used below: **technical arbiter** = `TECHNICAL_ARBITER`, who runs the tournament; **recording arbiter** = `RECORDING_ARBITER`, who enters results.

## Acceptance testing: 10 PRD criteria

```bash
npm ci
npx playwright install chromium
npm test
npm run lint
npm run test:acceptance
```

- `test:acceptance` runs `npm run build` first, then starts a production server on a temporary port, applies migrations to a temporary SQLite DB and creates 2 test accounts with random passwords. It never reads or writes tournament data in the dev DB.
- `tests/acceptance/prd.spec.ts` has 21 tests (10 PRD criteria plus regressions): finding all 40 boards by number/prefix/name, account and permission management, real UI exports, offline and audit, a projector with 40–43 boards, responsive layout, and desktop/mobile screenshots. No skips or expected failures.
- Criterion 6 measures the time from the start of confirmation until the score is in the projector DOM, without a reload. It also checks the dashboard, permissions, connection loss, resync, pagination and carousel.
- XML is compared byte by byte over HTTP. The current XLS file says round 1; the dataset for most tests overrides it to round 2, and only the XML test uses round 1. Do not edit the expected sample files.
- Output: `test-results/acceptance.json`, `playwright-report/index.html`, plus server logs and screenshots/traces on failure. View with `npx playwright show-report`.
- Criterion 10 uses the real form on `/technical`: name, times in the tournament's timezone, venue, number of rounds, organizer, logo URL and color; it saves, reloads, and updates an open projector without a reload.
- Rerun the whole suite through the runner; never point tests at a server or DB in use. The temporary DB is deleted afterwards. Reports may contain test data and test session cookies, so do not publish them.

## DB updates and API contract

```bash
npx prisma migrate deploy
npx prisma generate
```

- Migration `20261027180000_result_version_audit_context` adds `Match.resultVersion` and `AuditLog.tournamentId/roundNumber/board`, and backfills logs still linked to a game. Logs that lost their `matchId` before the migration cannot be tied to a tournament with certainty, so they are kept as they are, neither deleted nor guessed.
- Board actions require `expectedVersion` (from `match.resultVersion`) for entering, confirming, disputing or requesting an exception. Entering, editing, cancelling or reopening increases the version; White/Black confirmation does not. A wrong or missing version returns 409 with the latest game. Old offline queue items without a version are safely rejected and must be checked and confirmed again.
- Importing players (XML) and pairings (XLS): call Preview, then send back its `previewToken` with the same file and parameters on Commit. A missing or wrong token, or a changed DB snapshot, returns 409 and requires a new Preview. The HMAC token is bound to the file contents and a snapshot of the whole tournament; changes in another round also require a new Preview, to put data safety first.
- A game change and its AuditLog entry share one transaction; imports use a Serializable transaction and check the snapshot before writing.
- Migration `20261028010000_tournament_approval_cascade`: the `Tournament.requireTechnicalApproval` flag defaults to false; cascading FKs AuditLog → Tournament and Match → Player allow clean tournament deletion, while AuditLog → Match stays SetNull for re-imports. A unit test upgrades an old populated DB and checks that no results or logs are lost, the default is false, and deletion stays in scope.
- `DELETE /api/tournaments/[id]` is for technical arbiters only: JSON `{ "confirmName": "Exact tournament name" }`. It permanently deletes the tournament's players, rounds, boards, imports and audit entries, and keeps accounts and other tournaments. The UI requires typing the exact name and has a Cancel button; afterwards it selects a remaining tournament or returns to the first-tournament screen. Back up first if you need the history.

## Tournament management and publication approval

- The `/technical` header lets you select a tournament, create one (**+ Tạo giải mới**), configure it (**Cấu hình / Sửa giải**, which jumps to the form on the page) and delete it (**Xoá giải đấu**). The empty state has a button for the first tournament. No curl is needed.
- **Export results** (*Xuất kết quả*): choose a round to export Swiss-Manager XML for it; choosing the whole tournament gives a separate XML button per round. Excel follows the same scope and includes only OFFICIAL results by default; a reconciliation option adds sheets for results awaiting confirmation or in dispute. The export scope does not depend on the active tab; XML always contains OFFICIAL results only.
- In the create/edit form, the option **technical arbiter approves before results reach the projector** is **off** by default: once confirmed, a result is OFFICIAL immediately, as the PRD specifies.
- When it is on, a result confirmed by both players stays `AWAITING_CONFIRMATION` and is not shown on the projector or in the official XML. The phone says it is waiting for the technical arbiter; the dashboard lists the board under **Cần xử lý** (Needs action), with buttons to approve one board or all fully confirmed boards.
- Only technical arbiters can approve publication, and only for fully confirmed, undisputed boards. It uses expectedUpdatedAt and writes an `APPROVE_PUBLICATION` action in the same transaction. Bulk approval covers only boards that were fully confirmed when the button was clicked, with an audit entry for each; on a conflict or network error it stops and reports how many were approved, without overwriting newer results.
- Exception approval still needs a reason and becomes OFFICIAL immediately. A BYE imported from pairings is a technical arbiter exception, so it stays official without faking Black's confirmation. Changing the option does not withdraw existing OFFICIAL results or publish waiting boards; fully confirmed boards can still be approved from the dashboard after the flag is turned off.
- After an update, reload the site on every arbiter's device to get the new configuration and UI. The server always reads the real flag from the DB, never from a phone or offline data, and rechecks the configuration version inside the transaction.

## User guide

### Managing arbiter accounts

- Account management at `/technical/users` (**Quản lý tài khoản** in the header) is for `ADMIN` only. Admins can search, create accounts, edit names and roles, lock/unlock and reset passwords, including their own.
- New usernames are lowercased, 3–40 characters from `a-z`, `0-9`, `.`, `_`, `-`; existing usernames cannot be changed, to avoid identity mix-ups. New passwords need at least 12 characters and at most 72 UTF-8 bytes, entered twice. Leave both fields empty when editing to keep the old password.
- Every save requires the **current password of the signed-in admin**, not that of the account being edited. The server rechecks the role and session inside the transaction, prevents overwriting a newer version, and blocks locking or demoting the last active admin.
- Accounts are never deleted: lock one to stop access while keeping its audit log and entered results. Each change increases `User.sessionVersion` and revokes old cookies on the next request; unlocking does not revive old sessions. Editing your own account sends you back to login. Changing a password through the seed environment variables also revokes sessions.
- Migration `20261028020000_user_session_version` adds a default version of 0 and deletes no users, passwords or tournament data. After deploying, every old cookie without a version must log in again once. Check and sync the offline queue before changing roles or passwords during play.
- `GET/POST /api/users` and `PATCH /api/users/[id]` are for admins only; there is no public registration. Only public fields are returned, never passwordHash. The audit actions `CREATE_USER/UPDATE_USER/CHANGE_PASSWORD` store the acting account and a snapshot of the target account, never passwords or hashes. Send new passwords to arbiters through a private channel; the UI cannot show them again.

### Interface and projector

- The whole system uses the Apple/system font stack, font smoothing and -0.011em tracking. SF Pro is not downloaded or bundled; other devices use their available fallback font. Cards, buttons, inputs and modals have slight 2–4px corners; only the White/Black piece markers stay round for recognition.
- The projector has a white/light gray background, dark text and the tournament's accent color, with black or white score text depending on contrast. The 100dvh frame never scrolls; the grid divides the height evenly and scales text by the number of rows and columns. Long names take up to 2 lines, with the full name in a tooltip.
- The control bar can be hidden. It offers Auto/16:9/16:10/4:3 ratios (fitted to the remaining area without stretching or cropping), 75–125% scale, splitting into 1–4 pages or 10/16/20/24/30/40 boards per page, 1–4 columns, a fixed page or automatic paging every 5/10/15/20 seconds, and fullscreen (Fullscreen API/F11).
- Settings are stored per tournament in localStorage, including round, page, display size and hidden controls. Choosing a fixed page turns off automatic paging; if the number of boards drops, the current page is clamped. Invalid storage is validated with a fallback, and if storage is blocked the current session still works.
- The default is **40 boards per page, 2 columns, no automatic paging**, to show a whole round; settings already saved on a device are kept. Fit mode shrinks text to match the number of boards and columns; choose fewer boards or enable scrolling to keep the text size. Only OFFICIAL scores are shown, and starting points look lighter than official scores.
- The Apple-style light design is documented in PRODUCT.md and DESIGN.md, with the actual tokens in globals.css. Technical arbiters have two workspaces: **Kết quả & công bố** (Results & publication) and **Thiết lập & bốc thăm** (Setup & pairings). After creating a tournament you go straight to importing pairings.
- On `/record`, type `12` to search by board or starting number (board 12 comes first), `Bàn 12`/`ban12`/`#12` for board 12 only, or `STT 12` for the starting number. Names work with or without diacritics; a button clears the search and filters.

## Ubuntu deployment: PM2 + Nginx

### 1. Prepare the server

- Node.js **>=20.20.2**, with Node 20/22 supported; use an LTS release that still gets security fixes when exposed to the Internet. Use a normal deploy account and do not run the app as root. `iron-session` is pinned to **8.0.4** (`cookie` 0.7.x), so the Node >=22 requirement of version 9 does not apply.
- Point the DNS A record (and AAAA for IPv6) of `giaidau.namprojects.site` to the server; open firewall ports 80/443, not 3005.
- Install the tools:

```bash
sudo apt update
sudo apt install -y nginx sqlite3 curl git python3 certbot python3-certbot-nginx
npm install -g pm2
```

Clone the repository to, for example, `/srv/giaidau/app` (writable by the deploy account). If you use an archive instead of Git, do not include `.env`, `node_modules`, `.next`, the DB, test reports or `.git`; install dependencies and build directly on Ubuntu.

### 2. Server-only configuration

Create a data folder **outside the repository**, such as `/srv/giaidau/data`, owned by the deploy account. Create `/srv/giaidau/app/.env`:

```dotenv
DATABASE_URL="file:/srv/giaidau/data/production.db"
SESSION_SECRET="REPLACE_WITH_A_RANDOM_STRING_OF_AT_LEAST_32_CHARS"
NODE_ENV="production"
TZ="Asia/Ho_Chi_Minh"
SEED_ADMIN_PASSWORD=""
SEED_ARBITER_PASSWORD=""
SEED_DEFAULT_TOURNAMENT="false"
```

Generate the secret with `node -e "console.log(require('node:crypto').randomBytes(48).toString('hex'))"`, replace the placeholder, then run `chmod 600 .env`. Do not commit `.env` or use sample passwords. Keep the secret the same across deployments so existing sessions stay valid.

The script uses only `.env`; do not add `.env.local`, `.env.production` or `.env.production.local`, because the Prisma CLI and Next may read different settings. Do not export old DATABASE_URL/SESSION_SECRET variables in the shell when deploying (environment variables override the file).

### 3. Deploy

```bash
cd /srv/giaidau/app
bash -n deploy.sh
bash deploy.sh
# Later deployments, if the repo is clean and has an upstream:
bash deploy.sh --pull
```

`deploy.sh` locks against concurrent deployments, optionally runs `git pull --ff-only`, checks the environment, stops the current process, backs up SQLite with `.backup`, then runs `npm ci --include=dev`, `prisma generate`, `prisma migrate deploy`, `npm run build` and `pm2 startOrReload ... --env production --update-env`. Finally it checks `/login` and runs `pm2 save`. It does not reseed accounts or roll back the DB on failure.

**There is downtime while installing and building**: this is a safe in-place deployment for a single SQLite process, not a zero-downtime one. Run it outside playing hours. If something fails after the app is stopped, it stays stopped so you can fix it, and never runs incompatible code and schema. Backups are in `/srv/giaidau/data/backups`; you need your own retention and off-server policy, because the script never deletes backups.

The first time, set strong passwords for `SEED_ADMIN_PASSWORD` and `SEED_ARBITER_PASSWORD` in `.env` and run `npm run db:seed` once from the app folder. If they are missing or empty, the seed **does not stop**: new accounts get their own random passwords (printed with a warning on the console; keep that log private), and existing accounts keep their passwords and roles. If you set explicit passwords and seed again, the matching accounts are updated. There is no shared fixed password.

`SEED_DEFAULT_TOURNAMENT="true"` creates one sample 7-round tournament and does not duplicate it on later runs. By default none is created; technical arbiters can create the first one at `/technical` and go straight to importing pairings. The dropdown on `/record` prefers the latest tournament in progress (by start/end date if set) and falls back to the latest one.

PM2 runs **one fork** and Next binds to `127.0.0.1:3005`. Non-sensitive production variables are in `ecosystem.config.js`; deployment loads the secret and DB settings from `.env`. View logs with `pm2 logs uscc-giaidau --lines 100`. To start on reboot, run `pm2 startup`, run the exact sudo command it prints, then `pm2 save` with the same deploy account. PM2 may store the environment in `~/.pm2/dump.pm2`; protect that folder and keep it out of Git.

The current schema is **SQLite**. Changing DATABASE_URL alone does not move it to PostgreSQL: you must change the provider and prepare and test separate PostgreSQL migrations first. Keeping the DB outside the checkout is recommended. If the server already uses `DATABASE_URL="file:./prod.db"`, keep it: Prisma reads it as `prisma/prod.db`, and the deploy script resolves the right path for the backup without switching to a new, empty DB.

### Updating from an archive while keeping the server DB

On the development machine:
```bash
npm run package:deploy
scp giaidau-deploy.tar.gz USER@VM_IP:/tmp/giaidau-deploy.tar.gz
```

The packaging script uses cross-platform tar with an allowlist of sources and checks the archive before finishing. It contains no real `.env`, `*.db`/journal/WAL/SHM files, backups, dependencies, builds, Git data or test reports. The server's `prod.db` is not in the archive and is not overwritten on extraction. The dev dependency `tar` makes this command work on both Windows and Ubuntu.

On a server that already has the app and script:
```bash
cd /srv/giaidau/app
bash scripts/redeploy-server.sh /tmp/giaidau-deploy.tar.gz
```

If an older server does not have this script, copy the new `scripts/redeploy-server.sh` into its scripts folder first. The script checks the archive with Python 3 (blocking DBs/secrets, path traversal and symlinks), stops PM2, runs `tar -xzvf`, then calls `deploy.sh` for the same sequence of `npm ci`, Prisma generate/migrate deploy, build, PM2 reload/start and health check. It does not delete, reset or seed the DB or overwrite `.env`, and it backs up SQLite before migrating. Downtime is the same as with a Git deployment, with no automatic rollback on failure.

### 4. Nginx and HTTPS

```bash
sudo cp nginx-giaidau.conf /etc/nginx/sites-available/giaidau.namprojects.site
sudo ln -s /etc/nginx/sites-available/giaidau.namprojects.site /etc/nginx/sites-enabled/giaidau.namprojects.site
sudo nginx -t
sudo systemctl reload nginx
sudo certbot --nginx -d giaidau.namprojects.site --redirect
sudo nginx -t
sudo systemctl reload nginx
```

The symlink command is needed only the first time. The configuration file contains a `map`, so it must be included at the `http {}` level (as Ubuntu's default `sites-enabled` does), not pasted inside another `server {}`. Certbot adds the HTTPS certificate and redirects HTTP to HTTPS. **Enable HTTPS before logging in to production**, because the session cookie has the `Secure` flag.

The configuration sets `client_max_body_size 20M`, `proxy_buffering off`, `proxy_read_timeout 86400s`, HTTP/1.1 and the Upgrade header for WebSocket. Proxy responses are not cached or gzipped, to support SSE streams. The timeout is the time without data and does not guarantee a permanent connection; any future SSE/WebSocket still needs heartbeats, reconnection and a check of CDN/load balancer timeouts. The app currently uses **2-second polling**; the proxy configuration does not add SSE/WebSocket endpoints by itself.

**The app's file limit is still 5 MiB**, set in `src/lib/imports.ts`; allowing 20 MiB request bodies in Nginx does not make the app accept 20 MiB files.

Check after deploying:

```bash
curl -I http://127.0.0.1:3005/login
curl -I https://giaidau.namprojects.site/login
pm2 status
sudo certbot renew --dry-run
```

### 5. Public demo at `/demo` (optional)

`scripts/demo` runs a second copy of the app under `/demo` with made-up tournaments, so anyone can try it without an account. It is a separate process with its own random secret and never uses the real database. Visitors are signed in automatically; the first change a visitor makes creates a private SQLite copy, removed after 2 idle hours or 24 hours in total. File uploads and account changes are refused.

Install it in **its own folder without a `.env`**, from the same archive:

```bash
mkdir -p /srv/giaidau-demo
tar -xzf /tmp/giaidau-deploy.tar.gz -C /srv/giaidau-demo
bash /srv/giaidau-demo/scripts/demo/deploy.sh
```

The script installs, builds and starts the PM2 process `uscc-giaidau-demo` on `127.0.0.1:3006`; the sample data is created at startup, with dates relative to today. Then add the `limit_req_zone` line and the `/demo` location from `nginx-giaidau.conf` to the live Nginx site and reload it. Run the same `tar` and `deploy.sh` commands to update. To check it locally: `npm run test:demo`.

Before opening it to the Internet, address login rate limiting and the dependency warnings noted in memory. When the schema or confirmation API changes, ask arbiters to reload the site and check the offline queue before play starts.
