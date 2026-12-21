# AI Assistance Transcript Log

- **Tool Used:** Google Gemini
* **Scope:** Repository architecture review, root-cause diagnosis of all 6 production incidents (`digest.js`, `app.js`, `access.js`, `003_notes_content.sql`, `EnquiryForm.jsx`), authoring non-destructive migration `004_notes_backfill_and_submission_unique.sql`, writing 6 automated regression tests in `test/leads.test.js`, and documenting incident post-mortems in `INCIDENTS.md`.
* **Verification:** All 9 `node --test` suites, database migrations (`npm run migrate`), and Vite frontend production builds (`npm run build`) verified locally before pushing to GitHub.
