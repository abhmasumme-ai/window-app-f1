# Deployment

This project uses a Windows desktop app and a separate public relay service. The relay serves the landing page and a separate Project Admin panel, validates app accounts against PostgreSQL, and provides REST/WebSocket endpoints. Project Admin accounts control the database, global token, and user access, and can also sign in to the desktop app with owner service keys. Managed accounts are regular users; Project Admin desktop sessions do not gain account self-service access. Project Admin credentials can also use the landing page's regular Log in form to obtain a short-lived, download-only installer token.

The examples in this guide target an Ubuntu 24.04 DigitalOcean Droplet with Caddy and PostgreSQL. They are templates, not a deployment to a live server. Replace every example domain and password before use.

## Test locally first

From the project directory on Windows:

```powershell
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
.\.venv\Scripts\python.exe .\desktop.py
```

The workspace launcher can start a local relay when its selected app config points to a loopback relay URL. The relay reads the workspace `.env`; `DATABASE_URL` must point to a reachable test database. Use the same test database for landing-page signup, Project Admin, and desktop login.

Open the landing page at `http://127.0.0.1:8443/` and the Project Admin panel at `http://127.0.0.1:8443/admin` when the configured local relay port is 8443. Sign in with the Project Admin credentials to configure the global EntitySports token before testing the desktop live feed. Do not use production credentials or a production database for local tests.

The desktop click limit is warning-only: each completed click is reported to the local monitor asynchronously. Reaching the limit or detecting a match mismatch logs a warning but does not block or cancel clicks; do not treat it as an enforcement control. Setting the limit to `0` disables the count threshold warning, but click observations continue.

## Droplet prerequisites

- Ubuntu 24.04 LTS and a domain whose DNS points to the Droplet.
- A PostgreSQL database reachable from the Droplet. A managed database is recommended; a local PostgreSQL service is also supported through `DATABASE_URL`.
- Caddy installed and allowed to receive inbound TCP traffic on ports 80 and 443.
- Port 8443 should remain bound to loopback and should not be exposed publicly.

Install Python tooling:

```sh
sudo apt update
sudo apt install -y python3 python3-venv python3-pip
```

Install Caddy using its official Ubuntu package repository.

Create a restricted service account and directories:

```sh
sudo useradd --system --home /opt/dms --create-home --shell /usr/sbin/nologin dms
sudo install -d -o dms -g dms /opt/dms/app /opt/dms/app/downloads
sudo install -d -o dms -g dms -m 700 /opt/dms/app/logs
sudo install -d -o dms -g dms -m 750 /var/lib/dms/landing-media
sudo install -d -o root -g dms -m 750 /etc/dms
```

Upload the relay application files to `/opt/dms/app`:

- `relay_server.py`, `auth_store.py`, and `entity_stream.py`
- `landing.html`, `landing.css`, `landing.js`, `landing-logo.png`, and `company-logo-mark.svg`
- `admin.html`, `admin.css`, and `admin.js`
- `requirements-relay.txt`
- The `deploy` directory containing the systemd and Caddy templates.

Do not upload `.env`, the local `config.json`, `.venv`, or local account/key files as part of the application bundle. Securely transfer `service_keys.json` to `/etc/dms/` for licensed clicker operations. Transfer `users.json` there only if legacy user-key authentication is still required; database-based app accounts do not use it.

The relay runs as the `dms` user and must be able to read these optional key files without being able to modify them. After securely transferring them, set root ownership with read-only access for the `dms` group:

```sh
sudo chown root:dms /etc/dms/service_keys.json
sudo chmod 640 /etc/dms/service_keys.json
# Only if legacy users.json authentication is enabled:
sudo chown root:dms /etc/dms/users.json
sudo chmod 640 /etc/dms/users.json
```

Install the relay's server-only dependencies:

```sh
sudo -u dms python3 -m venv /opt/dms/venv
sudo -u dms /opt/dms/venv/bin/pip install --upgrade pip
sudo -u dms /opt/dms/venv/bin/pip install -r /opt/dms/app/requirements-relay.txt
```

## Configure the relay

Copy `deploy/relay.env.example` to `/etc/dms/relay.env`, edit it, then secure it:

```sh
sudo install -o root -g root -m 600 deploy/relay.env.example /etc/dms/relay.env
sudoedit /etc/dms/relay.env
```

Set these values:

- `APP_ENV=production`
- `HOST=127.0.0.1` and `PORT=8443`
- `DATABASE_URL` for the PostgreSQL database. URL-encode special characters in the username or password.
- `ALLOWED_ORIGINS` to the exact HTTPS origin, for example `https://your-domain.example`; do not use `*` in production.
- `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURITY`, `SMTP_USERNAME`, `SMTP_PASSWORD`, and `SMTP_FROM` for outbound password-reset email. Use `SMTP_SECURITY=starttls` with port `587`, or `SMTP_SECURITY=ssl` with port `465`. Use the credentials for a mail provider or SMTP relay; never put these credentials in frontend files.
- `BOOTSTRAP_ADMIN_USERNAME`, `BOOTSTRAP_ADMIN_EMAIL`, and `BOOTSTRAP_ADMIN_PASSWORD` together for the initial Project Admin account. These legacy-compatible variable names now provision the separate Project Admin role. Use that account in the landing page's regular Log in form; the server recognizes the Project Admin role and issues a one-time installer-only token that expires after five minutes. The full Project Admin session is never sent to the landing page. The account password is stored as a hash in the database, and changing these environment values after the account has been created does not change its database password. Keep the `.env` private; these values are never exposed to the website.
- `ES_PUSH_ENABLED=0`; the desktop `main.py` process owns the EntitySports push connection.
- `ES_REST_TOKEN` if the relay's EntitySports REST match endpoints are required.
- `APP_INSTALLER_FILE` to the final Windows installer path.
- `LANDING_MEDIA_DIR=/var/lib/dms/landing-media` for uploaded landing-page logos, tutorial screenshots, payment QR images, and demo videos. Back up this directory and keep it on persistent storage.
- The default landing page walkthrough is `landing_media/d8db5a5b4451d9a8b45ecadac6c6db81.mp4`. If `LANDING_MEDIA_DIR` points outside the app directory, copy that file there with the same filename or the default video URL will return 404.
- Existing landing content is upgraded on first read only when its tutorial description and cards still match the old defaults; custom tutorial content and uploaded video URLs are preserved.
- `SERVICE_KEYS_FILE` to the securely provisioned service-key file for licensed clicker operations.
- `SERVICE_KEY_ENCRYPTION_KEY` to a persistent Fernet key. Generate one with
  `python3 -c 'from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())'`.
  Configure it before generating Project Admin keys or approving purchases. Keep it private and backed up; losing or changing it makes already-issued purchased or Project Admin service keys unreadable.
- `USERS_FILE` to a securely provisioned file only if legacy user-key authentication is still required.

The global EntitySports push token can be entered only from the Project Admin panel. An optional `ES_PUSH_TOKEN` environment value seeds the database only when that setting is empty; it is not required when the Project Admin panel is used.

The Project Admin panel includes a read-only VPS Relay Output viewer. It shows the last 300 application log lines and refreshes every five seconds; it does not execute shell commands or display system-wide/Caddy logs. The relay rotates its private log file at 2 MiB with three backups. The service unit allows writes only to `/opt/dms/app/logs`. To use this feature, deploy the updated `relay_server.py`, `admin.html`, `admin.css`, `admin.js`, and `deploy/dms-relay.service`; create the logs directory as shown above, then reload systemd and restart the service:

```sh
sudo systemctl daemon-reload
sudo systemctl restart dms-relay
sudo systemctl status dms-relay --no-pager -l
```

For Caddy, PostgreSQL, or other system-level output, continue using SSH with `journalctl`; those logs are intentionally not exposed in the web panel.

Managed desktop and landing-page accounts use only the `user` role. Project Admin is a separate role for `/admin` database controls and can also sign in to the desktop app. In Project Admin → User management, reveal/generate permanent, account-bound service keys for Delivery, Wicket, and Batsman; use each key in its matching desktop engine. These keys work only with the Project Admin desktop session. Regular users still receive category-specific keys only after Project Admin approves a paid plan. Project Admin also controls the global EntitySports token and managed users. On upgrade, if no Project Admin exists, the migration promotes the oldest active existing Admin account to Project Admin and revokes its old sessions; all remaining App Admin accounts are demoted to regular users.

Existing database users are migrated with no registered device and bind on their first successful desktop login after explicitly accepting the device-MAC notice. The schema migration revokes pre-feature sessions, so users and admins must sign in again after upgrading. On a device mismatch, the app provides a short-lived link to the landing page. After signing in to the same account, the user must confirm replacing the registered device; this one-time claim expires after 10 minutes and revokes desktop sessions on the previous device. Account owners can also delete their registered device from the landing page, allowing the next consented desktop login to register a device. Project Admin can clear, add, or replace a user's device from the Project Admin panel.

The MAC check is a device restriction, not tamper-proof identity: a determined user can spoof a MAC address, and network adapter changes may require device replacement. The app asks for consent before sending the MAC address to the relay; the relay records the consent timestamp. The public landing page cannot read a computer's MAC directly, so replacement uses the temporary claim created by the app instead of asking users to type a hardware address. Replacing a device revokes its relay sessions, but cannot immediately close an already-established direct EntitySports connection in a running desktop process; log out or close the old app to end that connection.

The relay's startup migration adds account profile images, subscription dates, device-MAC consent timestamps, one-time device claims, plan payment requests, and user-owned service keys. Project Admin can edit the landing-page text, feature cards, USD price matrix, payment methods, contact links, uploaded logo/video/images, and tutorial content/order. Public plan prices and order amounts are read from the same saved configuration; payment proof is still checked manually before keys are issued.

Password recovery is initiated from the landing-page Log in form or the desktop app's `Forgot password?` link. After an email address is submitted, the relay sends a six-digit code to the registered email. The user enters that code and a new password on the landing page. Codes expire after 10 minutes, allow up to five attempts per code, and are stored as hashes; each reset request allows at most three code emails. A successful confirmation changes the password and revokes existing sessions. Production startup requires the SMTP settings above. Configure an SMTP provider before deploying this feature; the relay does not send reset codes when SMTP is unavailable.

The initial default USD price matrix is:

| Service keys | 1 month | 3 months | 6 months | 12 months |
| --- | ---: | ---: | ---: | ---: |
| 1 | $120 | $300 | $650 | $1,100 |
| 2 | $220 | $600 | $1,300 | $2,200 |
| 3 | $300 | $800 | $1,500 | $2,800 |

Users select one different engine category per key, pay using an enabled Project Admin-configured payment method, and submit a transaction reference plus a JPEG, PNG, or WebP screenshot (up to 3 MiB). Project Admin manually reviews each request. Approval creates category-specific keys that are bound to the purchasing account and expire after the selected calendar-month duration; another account cannot use them. Keys are encrypted in PostgreSQL and shown only in that account's landing-page section. Set `SERVICE_KEY_ENCRYPTION_KEY` before approving payments; the same key must survive restarts. Payment screenshots and landing-page text/settings are stored in PostgreSQL. Uploaded landing media is stored under `LANDING_MEDIA_DIR` and must persist across deploys/restarts; uploads are limited to 5 MiB for images and 100 MiB for MP4/WebM videos. Payment providers are configuration links/instructions only; there is no automated gateway confirmation or webhook in this workflow.

The existing desktop account subscription display and legacy monthly/yearly subscription controls remain separate; this purchase flow grants service keys and does not change those legacy account dates. Profile images accept JPEG, PNG, or WebP up to 2 MiB and are stored in PostgreSQL. Deploy the updated `relay_server.py`, `auth_store.py`, `main.py`, landing-page files, and admin files to the relay separately from the Windows installer.

## Start the systemd service

Install and enable the provided unit:

```sh
sudo install -m 644 deploy/dms-relay.service /etc/systemd/system/dms-relay.service
sudo systemctl daemon-reload
sudo systemctl enable --now dms-relay
sudo systemctl status dms-relay
```

The production startup check refuses to run without `DATABASE_URL` or with wildcard/empty `ALLOWED_ORIGINS`.

## Configure HTTPS and WebSockets

Replace `your-domain.example` in `deploy/Caddyfile.example` with the real domain, then install it as `/etc/caddy/Caddyfile`:

```sh
sudo install -m 644 deploy/Caddyfile.example /etc/caddy/Caddyfile
sudoedit /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

Caddy obtains and renews TLS certificates automatically when DNS and ports 80/443 are correctly configured.

Caddy's reverse proxy supports WebSocket upgrades, including the relay's `/relay` endpoint. Verify the service:

```sh
curl --fail https://your-domain.example/health
```

The landing page and Project Admin panel should be available at `/` and `/admin`. To verify installer availability, sign in on the landing page with an account that has an active, approved service key; its Download section should report that the installer is ready. The `/api/app/download-info` endpoint requires that account's bearer token, so an unauthenticated request is expected to return `401`.

## Build and publish the Windows installer

Build the installer on Windows after the real domain and HTTPS endpoint are ready:

```powershell
.\build_installer.ps1 -RelayUrl "wss://your-domain.example/relay"
```

The installer is written to `downloads/DarkMullingSystemSetup.exe`. Upload it to the path configured by `APP_INSTALLER_FILE` on the Droplet, then restart the relay:

```sh
sudo systemctl restart dms-relay
```

The installer must be built with the hosted relay URL; a local `127.0.0.1` URL will not work for users' PCs.

## Secret handling

Keep `/etc/dms/relay.env`, `service_keys.json`, and any legacy `users.json` outside the public web root and restrict their file permissions. Never commit `.env`, `config.json`, user/key files, or credentials. Rotate any credential that has been exposed.

Because the selected direct-main design sends the global EntitySports token to the authenticated desktop process, a technically capable app user can extract that token from their own machine or network traffic. This design keeps the token out of the web UI but cannot make it secret from desktop users. If the EntitySports token must remain private, the relay must own the upstream WebSocket connection and forward only normalized match data instead.

