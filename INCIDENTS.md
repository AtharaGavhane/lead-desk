# Lead Desk Incident Post-Mortems

## 1. Late-Night / Early-Morning Leads Missing from Morning Summary
* **Root Cause:** In `server/lib/digest.js`, `digestWindow()` constructed the start boundary with `new Date(`${ymd}T00:00:00`)` without an explicit `+05:30` offset, whereas `end` included `+05:30`. When evaluated in UTC or non-IST environments, `start` resolved to `00:00Z` (`05:30 IST`), omitting leads created between `00:00 IST` and `05:30 IST`.
* **Fix:** Added explicit `.000+05:30` to `start` and standardized IST date calculation via `istDateString()`.

## 2. Dashboard "Leads Today" Counter Dropping to Zero in Production
* **Root Cause:** `server/app.js` stored `leadsToday` and `counterDay` in in-memory JavaScript variables. On AWS Lambda, horizontal scaling across multiple containers and cold starts after idle shutdown reset the counter to `0`.
* **Fix:** Replaced in-memory state in `GET /api/stats` with a direct SQLite `COUNT(*)` query bounded by the current IST day (`00:00:00.000+05:30` to `23:59:59.999+05:30`).

## 3. Slow Leads List Page with Hundreds of Leads
* **Root Cause:** `GET /api/leads` executed two separate SQL queries (`users` lookup and `notes` count) inside `leads.map(...)` for every lead (an N+1 pattern). Over a 10 ms hosted SQLite link, 400 leads required 801 round trips (>8 seconds).
* **Fix:** Replaced the per-row loop with a single `LEFT JOIN users` + `LEFT JOIN notes` + `GROUP BY leads.id` query.

## 4. Sales Manager Seeing Accounts Team Leads
* **Root Cause:** `leadScope()` in `server/lib/access.js` treated `manager` identically to `admin` (`where: "1 = 1"`), and `/api/leads/:id` plus `/api/leads/:id/notes` did not enforce `leadScope`.
* **Fix:** Scoped `manager` to `leads.team = ?` and enforced `leadScope` on single-lead detail and note creation endpoints.

## 5. Empty Notes After Database Migration 003
* **Root Cause:** `003_notes_content.sql` ran `UPDATE notes SET content = body WHERE content IS NOT NULL;` (inverted null check), leaving all pre-existing notes with `content = NULL` while `GET /api/leads/:id` selected `notes.content`.
* **Fix:** Added non-destructive migration `004_notes_backfill_and_submission_unique.sql` (`UPDATE notes SET content = body WHERE content IS NULL`) without modifying `003`, and added `COALESCE(notes.content, notes.body)` in `GET /api/leads/:id`.

## 6. Duplicate Thank-You Emails and Duplicate Leads on Double-Tap
* **Root Cause:** `EnquiryForm.jsx` did not disable the submit button while a request was in flight, and `POST /api/leads` sent the email before checking or enforcing uniqueness on `submission_id`.
* **Fix:** Added client-side submit locking in `EnquiryForm.jsx`, added a unique partial index on `leads(submission_id)` in migration `004`, and added in-flight deduplication plus database uniqueness checks before calling `mailer.send()`.
