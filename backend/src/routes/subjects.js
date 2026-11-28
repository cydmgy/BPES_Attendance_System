// /api/subjects — Subject management
const express = require('express');
const router = express.Router();
const supabase = require('../supabase');
const auth = require('../middleware/auth');
const adminOnly = require('../middleware/adminOnly');
const { cleanSubjectBody } = require('../utils/subject');
const { logAudit } = require('../utils/audit');
const { isUuid } = require('../utils/schedule');
const { hasHistory, isArchivedRow, restoreRoute } = require('../utils/archive');

const DUPLICATE = 'A subject with that name already exists. If it is not listed, tick Show archived and restore it.';

// GET /api/subjects — list active subjects (?include_archived=1 lists everyone)
router.get('/', auth, async (req, res) => {
  try {
    let query = supabase
      .from('subjects')
      .select('*')
      .order('name', { ascending: true });
    if (req.query.include_archived !== '1') query = query.is('archived_at', null);
    const { data, error } = await query;

    if (error) throw error;
    return res.json({ subjects: data || [] });
  } catch (err) {
    console.error('[GET /subjects]', err);
    return res.status(500).json({ error: 'Failed to fetch subjects' });
  }
});

// POST /api/subjects — create a subject (admin)
router.post('/', auth, adminOnly, async (req, res) => {
  try {
    const clean = cleanSubjectBody(req.body, { partial: false });
    if (!clean.ok) return res.status(400).json({ error: clean.error });

    const { data, error } = await supabase.from('subjects').insert(clean.fields).select().single();
    if (error) {
      if (error.code === '23505') return res.status(409).json({ error: DUPLICATE });
      throw error;
    }
    await logAudit(req, { action: 'create', entity: 'subject', entityId: data.id, summary: `Created subject "${data.name}"` });
    return res.status(201).json({ message: 'Subject created', subject: data });
  } catch (err) {
    console.error('[POST /subjects]', err);
    return res.status(500).json({ error: 'Failed to create subject' });
  }
});

// PUT /api/subjects/:id — update a subject (admin)
router.put('/:id', auth, adminOnly, async (req, res) => {
  try {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: 'Subject not found' });
    const clean = cleanSubjectBody(req.body, { partial: true });
    if (!clean.ok) return res.status(400).json({ error: clean.error });
    if (await isArchivedRow(supabase, 'subjects', req.params.id)) return res.status(409).json({ error: 'This subject is archived: restore it first' });

    const { data, error } = await supabase
      .from('subjects')
      .update(clean.fields)
      .eq('id', req.params.id)
      .select('*')
      .maybeSingle();

    if (error) {
      if (error.code === '23505') return res.status(409).json({ error: DUPLICATE });
      throw error;
    }
    if (!data) return res.status(404).json({ error: 'Subject not found' });
    await logAudit(req, { action: 'update', entity: 'subject', entityId: data.id, summary: `Updated subject "${data.name}"` });
    return res.json({ message: 'Subject updated', subject: data });
  } catch (err) {
    console.error('[PUT /subjects/:id]', err);
    return res.status(500).json({ error: 'Failed to update subject' });
  }
});

// DELETE /api/subjects/:id — delete a subject (admin). One that schedules or leave requests ever used is
// archived, because the foreign keys cascade and would wipe them.
router.delete('/:id', auth, adminOnly, async (req, res) => {
  try {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: 'Subject not found' });
    const id = req.params.id;
    const { count: active, error: cErr } = await supabase.from('schedules')
      .select('id', { count: 'exact', head: true }).eq('subject_id', id).eq('status', 'active');
    if (cErr) throw cErr;
    if (active > 0) return res.status(409).json({ error: 'Subject is in use by active schedules: archive them first' });

    if (await hasHistory(supabase, [['schedules', 'subject_id'], ['leave_requests', 'subject_id']], id)) {
      const { data: done, error: archErr } = await supabase.from('subjects')
        .update({ archived_at: new Date().toISOString() }).eq('id', id).select('name');
      if (archErr) throw archErr;
      if (!done?.length) return res.status(404).json({ error: 'Subject not found' });
      await logAudit(req, { action: 'archive', entity: 'subject', entityId: id, summary: `Archived subject "${done[0].name}"` });
      return res.json({ success: true, archived: true, message: 'Subject archived (it has history)' });
    }

    const { data: gone, error } = await supabase.from('subjects').delete().eq('id', id).select('name');
    if (error) throw error;
    if (!gone?.length) return res.status(404).json({ error: 'Subject not found' });
    await logAudit(req, { action: 'delete', entity: 'subject', entityId: id, summary: `Deleted subject "${gone[0].name}"` });
    return res.json({ success: true, archived: false, message: 'Subject deleted successfully' });
  } catch (err) {
    console.error('[DELETE /subjects/:id]', err);
    return res.status(500).json({ error: 'Failed to delete subject' });
  }
});

// POST /api/subjects/:id/restore
router.post('/:id/restore', auth, adminOnly, restoreRoute({ table: 'subjects', entity: 'subject', nameColumn: 'name' }));

module.exports = router;
