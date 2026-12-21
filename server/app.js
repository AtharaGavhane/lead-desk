import express from 'express';
import { createMailer } from './lib/mailer.js';
import { leadScope } from './lib/access.js';
import { runDigest, istDateString } from './lib/digest.js';

const TEAMS = ['sales', 'accounts'];

export function createApp({ db, mailer = createMailer(db), clock = () => new Date() } = {}) {
  const app = express();
  app.use(express.json());
  const inFlight = new Map();

  function currentUser(req) {
    const id = Number(req.get('x-user-id'));
    if (!id) return null;
    return db.prepare('SELECT * FROM users WHERE id = ?').get(id) ?? null;
  }

  function requireUser(req, res, next) {
    const user = currentUser(req);
    if (!user) return res.status(401).json({ error: 'Not signed in' });
    req.user = user;
    next();
  }

  app.get('/api/health', (req, res) => res.json({ ok: true }));

  app.get('/api/users', (req, res) => {
    res.json(db.prepare('SELECT id, name, role, team FROM users ORDER BY id').all());
  });

  app.post('/api/leads', async (req, res) => {
    const { name, email, phone, message, team, submission_id } = req.body ?? {};
    if (!name?.trim() || !email?.includes('@') || !message?.trim()) {
      return res.status(400).json({ error: 'Name, a valid email and a message are required' });
    }
    const subId = submission_id ? String(submission_id).trim() : null;
    if (subId) {
      const existing = db.prepare('SELECT id FROM leads WHERE submission_id = ?').get(subId);
      if (existing) return res.status(200).json({ id: Number(existing.id), duplicate: true });
      if (inFlight.has(subId)) {
        const existingId = await inFlight.get(subId);
        return res.status(200).json({ id: existingId, duplicate: true });
      }
    }
    const leadTeam = TEAMS.includes(team) ? team : 'sales';
    const work = (async () => {
      const createdAt = clock().toISOString();
      let leadId;
      try {
        const result = db.prepare('INSERT INTO leads (name, email, phone, message, team, submission_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(name.trim(), email.trim(), phone ?? null, message.trim(), leadTeam, subId, createdAt);
        leadId = Number(result.lastInsertRowid);
      } catch (err) {
        if (subId && String(err.message).includes('UNIQUE')) {
          const row = db.prepare('SELECT id FROM leads WHERE submission_id = ?').get(subId);
          if (row) return Number(row.id);
        }
        throw err;
      }
      await mailer.send({
        to: email.trim(),
        subject: 'Thanks for your enquiry',
        body: `Hi ${name.trim()}, thanks for getting in touch. Our ${leadTeam} team will reply shortly.`,
      });
      return leadId;
    })();
    if (subId) inFlight.set(subId, work);
    try {
      const id = await work;
      res.status(201).json({ id });
    } finally {
      if (subId) inFlight.delete(subId);
    }
  });

  app.get('/api/stats', (req, res) => {
    const ymd = istDateString(clock());
    const start = new Date(`${ymd}T00:00:00.000+05:30`).toISOString();
    const end = new Date(`${ymd}T23:59:59.999+05:30`).toISOString();
    const { count } = db.prepare('SELECT COUNT(*) AS count FROM leads WHERE created_at >= ? AND created_at <= ?').get(start, end);
    res.json({ leadsToday: count });
  });

  app.get('/api/leads', requireUser, (req, res) => {
    const scope = leadScope(req.user);
    const rows = db.prepare(`SELECT leads.*, users.name AS owner_name, COUNT(notes.id) AS notes_count FROM leads LEFT JOIN users ON users.id = leads.owner_id LEFT JOIN notes ON notes.lead_id = leads.id WHERE ${scope.where} GROUP BY leads.id ORDER BY leads.created_at DESC`).all(...scope.params);
    res.json(rows);
  });

  app.get('/api/leads/:id', requireUser, (req, res) => {
    const scope = leadScope(req.user);
    const lead = db.prepare(`SELECT * FROM leads WHERE id = ? AND (${scope.where})`).get(Number(req.params.id), ...scope.params);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    const notes = db.prepare(`SELECT notes.id, COALESCE(notes.content, notes.body) AS text, notes.created_at, users.name AS author FROM notes JOIN users ON users.id = notes.author_id WHERE notes.lead_id = ? ORDER BY notes.created_at`).all(lead.id);
    res.json({ ...lead, notes });
  });

  app.post('/api/leads/:id/notes', requireUser, (req, res) => {
    const text = req.body?.text?.trim();
    if (!text) return res.status(400).json({ error: 'Note text is required' });
    const scope = leadScope(req.user);
    const lead = db.prepare(`SELECT id FROM leads WHERE id = ? AND (${scope.where})`).get(Number(req.params.id), ...scope.params);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    const result = db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)').run(lead.id, req.user.id, text, text);
    res.status(201).json({ id: Number(result.lastInsertRowid) });
  });

  app.post('/api/internal/digest', async (req, res) => {
    res.json(await runDigest(db, mailer, clock()));
  });

  return app;
}
