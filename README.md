# Shift Shaper

A very small volunteer shift sign-up. An admin defines one or more ranges, shares one link, and people pick their own slots. No accounts for anyone. Production is [shiftshaper.io](https://shiftshaper.io).

Stack: one Cloudflare Worker (TypeScript, no framework), D1 (SQLite) for storage, Resend for email, a cron trigger for reminders.

## How it works

**Admin** (`/`)
1. Name the sheet, set the timezone, add an optional note.
2. Add ranges. Each one has a start date and time, a finish date and time, and a slot length. Slots run back to back across that whole span, including overnight. Time left over at the end, shorter than one slot, is not a slot.
3. A live preview shows how many slots the ranges make. Create the sheet.
4. You get a public share link (`/s/<id>`) and a private admin link (`/a/<token>`). An optional recovery email receives that admin link when mail is configured.

**Volunteer** (`/s/<id>`)
1. See upcoming slots grouped by day. Taken slots show the first name used.
2. The first Take it asks for a name, and optionally an email and a reminder (2 hours or 1 day before). An email has to be confirmed from the link we send before a confirmation or reminder goes out. A later slot that starts exactly when a shift they still hold ends is taken with one click, using only that first name. If they skip a slot, Take it opens the form again, filled in from the first sign-up, and they can change any of it. Later edits do not replace what the first sign-up saved.
3. Cancel from the banner, from the sheet on the same device, or from the link in the email that asks you to confirm the address (`/c/<token>`).

**Admin view** (`/a/<token>`): see every slot with name, email and reminder choice, clear a sign-up, copy the share link, download a backup, replace the admin link, delete the sheet.

## Run locally

```bash
npm install
npm run db:local     # creates the tables in a local D1
npm run dev          # http://localhost:8787
```

Email is skipped locally unless you create a `.dev.vars` file containing `RESEND_API_KEY=...`.

## Deploy

Workers Builds runs `npx wrangler deploy`. The Worker in `wrangler.toml` stays named `shifty`, because that is the Worker already connected to this build, and the D1 database is named `shifty` so later deploys reuse it. Production `database_id` is left unset on purpose: a placeholder id makes the deploy fail. Branch builds run `npx wrangler preview` and use the separate `shifty-preview` database, which needs its `database_id` in the preview block. The public name and origin are the vars below.

- `APP_NAME` is `Shift Shaper`, shown in the page header.
- `BASE_URL` is `https://shiftshaper.io`. Reminder emails use it for cancel links.
- `MAIL_FROM` is `Shift Shaper <shifts@shiftshaper.io>`. That domain has to be verified in Resend.

Email (optional but needed for confirmations and reminders):

```bash
npx wrangler secret put RESEND_API_KEY
npx wrangler secret put TURNSTILE_SECRET
npx wrangler secret put CREATE_KEY
npx wrangler secret put RECOVERY_KEY
```

`TURNSTILE_SITE_KEY` is the public site key in `wrangler.toml`. `TURNSTILE_SECRET` is the matching Worker secret. `CREATE_KEY` and `RECOVERY_KEY` are optional. Without them, sheet creation stays open apart from the rate limit and Turnstile, and lost admin links cannot be recovered except from the recovery email saved on that sheet.

To deploy from your own machine: `npx wrangler login`, then `npm run deploy`.

## Design notes

- **No double-booking.** `claims.slot_id` is `UNIQUE`. Two people tapping the same slot at once: one insert wins, the other gets a 409 and a "someone just took that shift" message.
- **Times** are stored as UTC seconds. Each range is a start instant and a finish instant in the sheet's timezone, including daylight saving changes. Slots tile that span. Every viewer sees times in the sheet's timezone, and the page says which one.
- **Limits:** 10 ranges per sheet, 62 days per range, 1,500 slots per sheet.
- **Privacy.** Volunteers see first names on taken slots, never emails. Only the admin link shows emails. Page data is inserted with `textContent`, so a name can't inject HTML.
- **Admin link is the only credential.** Anyone who has it can manage the sheet. The database stores only a hash of that link. The admin page can replace the link. If `RECOVERY_KEY` is set, `POST /api/recover` with that key issues a new admin link for every sheet.
- **Reminders.** The cron runs every 15 minutes, sends anything due to a confirmed email, and only marks it sent after Resend accepts it, so a failed send retries on the next sweep.
- **Spam.** Writes are rate-limited. Sheet creation and claims also require Turnstile when `TURNSTILE_SECRET` is set. If `CREATE_KEY` is set, creating a sheet requires that key.

## API

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/api/preview` | Slot count and first slot for a set of ranges |
| POST | `/api/sheets` | Create a sheet, returns share and admin URLs |
| GET | `/api/s/:id` | Public sheet and upcoming slots |
| POST | `/api/s/:id/claim` | Take a slot (`slotId`, `name`, `email?`, `remind`) |
| GET | `/api/c/:token` | Details for a sign-up |
| POST | `/api/c/:token/cancel` | Cancel a sign-up |
| POST | `/api/v/:token/confirm` | Confirm the email on a sign-up |
| GET | `/api/a/:token` | Admin view with all sign-ups |
| POST | `/api/a/:token/clear` | Clear one sign-up (`slotId`) |
| POST | `/api/a/:token/rotate` | Replace the admin link |
| POST | `/api/a/:token/delete` | Delete the sheet |
| POST | `/api/recover` | Issue new admin links (`key`), only when `RECOVERY_KEY` is set |

The iMessage app can be another client of this same API.

## Not built yet

- SMS reminders (Twilio needs A2P 10DLC registration first).
- iMessage extension.
- Editing a sheet's ranges after creation.
- A "my shifts" view across devices.
- `.ics` download.

## What was tested

Run locally with `wrangler dev` and a local D1: create, claim, one-click next shift, cancel, admin replace-link and backup, hashed-token migration of older links, security headers, Turnstile rejection without a token, and the create rate limit. Real email delivery through Resend has not been tested.
