import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, addUser } from './helpers.js';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';

test('health check responds', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  await t.close();
});

test('enquiry form creates a lead and sends a thank-you email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Test Person', email: 'test@mail.example', message: 'Hello' },
  });
  assert.equal(res.status, 201);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  await t.close();
});

test('enquiry form rejects a missing email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', { method: 'POST', body: { name: 'A', message: 'Hi' } });
  assert.equal(res.status, 400);
  await t.close();
});

test('bug 1: morning IST digest includes early-morning and late-night IST leads from yesterday', async () => {
  const t = await startTestServer({ clock: () => new Date('2026-12-21T09:00:00.000+05:30') });
  t.db.prepare('INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)').run('Early IST', 'early@mail.example', 'Hi', new Date('2026-12-20T01:15:00.000+05:30').toISOString());
  t.db.prepare('INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)').run('Late IST', 'late@mail.example', 'Hi', new Date('2026-12-20T23:45:00.000+05:30').toISOString());
  const res = await t.request('/api/internal/digest', { method: 'POST' });
  assert.equal(res.status, 200);
  assert.equal(res.body.date, '2026-12-20');
  assert.equal(res.body.count, 2);
  await t.close();
});

test('bug 2: leadsToday stat persists across separate app/Lambda instances', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const fixedNow = () => new Date('2026-12-21T14:00:00.000+05:30');
  const app1 = createApp({ db, mailer: createMailer(db, { delayMs: 1 }), clock: fixedNow });
  const app2 = createApp({ db, mailer: createMailer(db, { delayMs: 1 }), clock: fixedNow });
  const s1 = await new Promise((r) => { const srv = app1.listen(0, () => r(srv)); });
  const s2 = await new Promise((r) => { const srv = app2.listen(0, () => r(srv)); });
  await fetch(`http://127.0.0.1:${s1.address().port}/api/leads`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Lambda User', email: 'l@mail.example', message: 'Test' }) });
  const statsRes = await fetch(`http://127.0.0.1:${s2.address().port}/api/stats`).then((r) => r.json());
  assert.equal(statsRes.leadsToday, 1);
  await new Promise((r) => s1.close(r));
  await new Promise((r) => s2.close(r));
});

test('bug 3: listing 400 leads executes in a single query without N+1 slowdown', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  const ins = t.db.prepare('INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)');
  for (let i = 0; i < 400; i++) ins.run(`Lead ${i}`, `l${i}@mail.example`, 'Msg', 'sales', 1);
  const start = performance.now();
  const res = await t.request('/api/leads', { userId: 1 });
  const elapsed = performance.now() - start;
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 400);
  assert.ok(elapsed < 500, `Expected <500ms, got ${elapsed}ms`);
  await t.close();
});

test('bug 4: sales manager only sees sales leads and cannot access accounts leads', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
  addUser(t.db, { id: 3, role: 'manager', team: 'accounts' });
  const sLead = await t.request('/api/leads', { method: 'POST', body: { name: 'Sales Lead', email: 's@mail.example', message: 'Hi', team: 'sales' } });
  const aLead = await t.request('/api/leads', { method: 'POST', body: { name: 'Accounts Lead', email: 'a@mail.example', message: 'Hi', team: 'accounts' } });
  const listRes = await t.request('/api/leads', { userId: 2 });
  assert.equal(listRes.body.length, 1);
  assert.equal(listRes.body[0].id, sLead.body.id);
  const detailRes = await t.request(`/api/leads/${aLead.body.id}`, { userId: 2 });
  assert.equal(detailRes.status, 404);
  await t.close();
});

test('bug 5: pre-migration notes with NULL content still render text properly', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  const lead = await t.request('/api/leads', { method: 'POST', body: { name: 'Note Lead', email: 'n@mail.example', message: 'Hi' } });
  t.db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, NULL)').run(lead.body.id, 1, 'Legacy note body');
  const detail = await t.request(`/api/leads/${lead.body.id}`, { userId: 1 });
  assert.equal(detail.body.notes.length, 1);
  assert.equal(detail.body.notes[0].text, 'Legacy note body');
  await t.close();
});

test('bug 6: duplicate submission_id sends only one email and creates one lead', async () => {
  const t = await startTestServer();
  const payload = { name: 'Double Tap', email: 'dt@mail.example', message: 'Help', submission_id: 'sub-12345' };
  const [r1, r2] = await Promise.all([
    t.request('/api/leads', { method: 'POST', body: payload }),
    t.request('/api/leads', { method: 'POST', body: payload }),
  ]);
  assert.ok([200, 201].includes(r1.status));
  assert.ok([200, 201].includes(r2.status));
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  await t.close();
});
