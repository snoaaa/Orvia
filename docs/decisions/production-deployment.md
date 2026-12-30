# Production deployment (VPS + Cloudflare domain)

## Hostnames

- API: **https://orvia-api.kelingumaaliasn2k.com** → VPS nginx → `127.0.0.1:8084` (`orvia-api` Docker container)
- Web portal: **https://orvia.kelingumaaliasn2k.com** → VPS nginx → `/var/www/orvia-web`
- Legacy hostnames kept: `https://orvia-api.141.95.162.141.sslip.io`, `https://orvia.141.95.162.141.sslip.io`
- DNS (Cloudflare, `kelingumaaliasn2k.com`): A records `orvia-api` and `orvia` → `141.95.162.141`,
  **DNS only** (grey cloud) so certbot HTTP-01 validation keeps working.
  Do not reuse `api.kelingumaaliasn2k.com` (finflow) or `aliasform.kelingumaaliasn2k.com` (other app).

TLS: Let's Encrypt certificate `orvia-api.kelingumaaliasn2k.com` covering both hostnames
(certbot 4.0.0, `certbot --nginx`, auto-renew). nginx sites:
`/etc/nginx/sites-available/orvia-api-domain` and `/etc/nginx/sites-available/orvia-web-domain`.

## Backend (`/opt/orvia-api` on the VPS)

- Source synced from the local `develop` branch (`git archive develop api`), previous source kept in
  `/opt/orvia-api/api.backup-<timestamp>`; image rebuilt with `docker compose build`; container recreated with
  `docker compose up -d --force-recreate orvia-api`.
- Database migrations run with `docker compose run --rm --no-deps --entrypoint npm orvia-api run db:migrate`
  (uses `DATABASE_ADMIN_URL`, then re-applies `scripts/db-harden.ts`). Applied in this deployment:
  `20261229010000_client_request_id`, `20261230000000_sync_feeds`, `20261230010000_sync_access_item`,
  `20261231000000_ar_assistance`.
- `CORS_ORIGINS` = `https://orvia.141.95.162.141.sslip.io,https://orvia.kelingumaaliasn2k.com`.
- AR vision env vars (`AR_VISION_*`) are not set in production → markerless recognition answers
  `not_configured`; QR markers, manual fiche selection, reference images and RAG evidence work.
- Verified after deploy: `/health` 200 (both domains), AR tables + `ar:use`/`ar:manage` role links present,
  admin login 200, `GET /ar/fiches` / `GET /ar/interventions` 200, `/ar/assist` fiche + RAG evidence returns
  the handbook passage.

## Web portal

- `web/src/environments/environment.prod.ts` → `apiUrl = https://orvia-api.kelingumaaliasn2k.com`.
- Build `npx ng build`, upload `web/dist/web/browser` and extract to `/var/www/orvia-web` (previous build kept
  in `/var/www/orvia-web.backup-<timestamp>`). Both `/admin/ar/*` pages and the school details page
  (`/admin/schools/:id`) are in the deployed bundle.

## Production test data

- Platform admin: `admin@wamdp.platform` (password = `PLATFORM_ADMIN_PASSWORD` in `/opt/orvia-api/.env`).
- `kelinguma@gmail.com` invited as **STUDENT @ Orvia Academy** (Google login; activates on first sign-in).
- Published demo AR fiche **Campus welcome point** in *Orvia Campus Guide* (marker `ar-3db1aa5fc3`,
  two steps with markers, evidence linked to *Orvia Institutional Handbook*).

## Invitation emails (Resend)

The backend sends invitation emails automatically when `RESEND_API_KEY` and `MAIL_FROM` are set
(`api/src/mail/mail.service.ts`, HTTP call to Resend, no extra npm dependency):

- invited administrator (`authProvider: local`): email with the one-time `/admin/set-first-password/<token>`
  link (built from `WEB_APP_URL`, 24 h expiry), in English and French;
- invited Google user (student/staff/parent): informational email asking them to sign in with Google
  in the mobile app;
- `POST /identity/users/:id/resend-invite` (`users:invite`, school-scoped) creates a fresh 24 h token
  (invalidating older unused ones) and re-sends the email. A Google invitee gets the info email again.
- When mail is not configured the API answers `inviteEmailSent: false`, logs a warning and the portal
  keeps showing the copyable setup link (manual fallback). Provider errors are logged, never fail the invite.

Resend setup:

1. Create an account at https://resend.com and add the domain `kelingumaaliasn2k.com`.
2. Add the DNS records Resend shows (DKIM `resend._domainkey` TXT and the `send` subdomain MX/SPF
   records) in Cloudflare DNS; wait until the domain is Verified.
3. Create an API key (Sending access) and put in `/opt/orvia-api/.env`:
   `RESEND_API_KEY=re_...`, `MAIL_FROM="Orvia <no-reply@kelingumaaliasn2k.com>"`,
   `WEB_APP_URL=https://orvia.kelingumaaliasn2k.com`, then
   `cd /opt/orvia-api && sudo docker compose up -d --force-recreate orvia-api`.

## Mobile build

- `mobile/eas.json` (preview + production) points to `https://orvia-api.kelingumaaliasn2k.com`
  (preview fallback ALT: sslip.io API). `mobile/app.json` version `1.0.7`, versionCode `7`.
- Signing keystore (EAS `Build Credentials 0BL6uwxQfx`) SHA-1
  `1F:60:56:ED:2D:EA:4F:15:10:2C:18:1C:2F:0F:E6:E1:9F:1B:62:BC` — register it in the Google Cloud Android
  OAuth client for package `com.orvia.mobileapp` or Google Sign-In silently cancels after account selection.
- EAS free-plan Android build quota was exhausted on 2026-12-30 (resets 2027-01-01); the 1.0.7 APK is built
  once the quota resets (or on an upgraded plan). A build from another Expo account uses a different keystore
  → its SHA-1 must also be registered in Google Cloud.
