// /api/sections — homeroom sections (admin-managed). A section's home room is where its schedules are held.
const express = require('express');
const router = express.Router();
const supabase = require('../supabase');
const auth = require('../middleware/auth');
const adminOnly = require('../middleware/adminOnly');
const { isUuid } = require('../utils/schedule');
const { parseGradeLevel } = require('../utils/section');
const { logAudit } = require('../utils/audit');
const { teachesSection } = require('../utils/access');
const { maskLrnFor } = require('../utils/mask');
const { hasHistory, isArchivedRow, restoreRoute } = require('../utils/archive');

const SELECT = 'id, section_name, grade_level, home_room_id, created_at, archived_at, rooms:home_room_id(id, name)';
const DUPLICATE = 'A section with that name already exists. If it is not listed, tick Show archived and restore it.';

// GET /api/sections — active sections (?include_archived=1 lists everyone)
router.get('/', auth, async (req, res) => {
  try {
    let query = supabase.from('sections').select(SELECT).order('section_name');
    if (req.query.include_archived !== '1') query = query.is('archived_at', null);
    const { data, error } = await query;
    if (error) throw error;
    return res.json({ sections: data || [] });
  } catch (err) {
    console.error('[GET /sections]', err);
    return res.status(500).json({ error: 'Failed to fetch sections' });
  }
});

// GET /api/sections/:id/students — names only, for the admin or a teacher who teaches the section
router.get('/:id/students', auth, async (req, res) => {
  try {
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'Invalid section id' });
    if (req.user.role !== 'admin' && !(req.user.instructor_id && await teachesSection(req.user.instructor_id, req.params.id))) {
      return res.status(403).json({ error: 'Not your section' });
    }
    const { data, error } = await supabase.from('students')
      .select('id, full_name, student_id').eq('section_id', req.params.id).is('archived_at', null).order('full_name');
    if (error) throw error;
    return res.json((data || []).map(s => ({ ...s, student_id: maskLrnFor(req, s.student_id) })));
  } catch (err) {
    console.error('[GET /sections/:id/students]', err);
    return res.status(500).json({ error: 'Failed to fetch roster' });
  }
});

// POST /api/sections { section_name, home_room_id?, grade_level? (1-6) }
router.post('/', auth, adminOnly, async (req, res) => {
  try {
    const name = String(req.body.section_name ?? '').trim();
    const roomId = req.body.home_room_id || null;
    if (!name || name.length > 50) return res.status(400).json({ error: 'Section name is required (max 50 characters)' });
    if (roomId && !isUuid(roomId)) return res.status(400).json({ error: 'Invalid home room' });
    const grade = parseGradeLevel(req.body.grade_level);
    if (grade === undefined) return res.status(400).json({ error: 'Grade level must be a whole number from 1 to 6' });
    if (roomId && await isArchivedRow(supabase, 'rooms', roomId)) return res.status(400).json({ error: 'That room is archived' });

    const { data, error } = await supabase
      .from('sections').insert({ section_name: name, home_room_id: roomId, grade_level: grade }).select(SELECT).single();
    if (error?.code === '23505') return res.status(409).json({ error: DUPLICATE });
    if (error?.code === '23503') return res.status(400).json({ error: 'Home room does not exist' });
    if (error) throw error;
    await logAudit(req, { action: 'create', entity: 'section', entityId: data.id, summary: `Created section "${data.section_name}"` });
    return res.status(201).json({ section: data });
  } catch (err) {
    console.error('[POST /sections]', err);
    return res.status(500).json({ error: 'Failed to create section' });
  }
});

// PUT /api/sections/:id { section_name?, home_room_id?, grade_level? }
router.put('/:id', auth, adminOnly, async (req, res) => {
  try {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: 'Section not found' });
    const { data: current } = await supabase.from('sections').select('id, home_room_id').eq('id', req.params.id).maybeSingle();
    if (!current) return res.status(404).json({ error: 'Section not found' });

    const updates = {};
    if (req.body.section_name !== undefined) {
      const name = String(req.body.section_name).trim();
      if (!name || name.length > 50) return res.status(400).json({ error: 'Section name is required (max 50 characters)' });
      updates.section_name = name;
    }
    if (req.body.grade_level !== undefined) {
      const grade = parseGradeLevel(req.body.grade_level);
      if (grade === undefined) return res.status(400).json({ error: 'Grade level must be a whole number from 1 to 6' });
      updates.grade_level = grade;
    }
    if (req.body.home_room_id !== undefined) {
      const roomId = req.body.home_room_id || null;
      if (roomId && !isUuid(roomId)) return res.status(400).json({ error: 'Invalid home room' });
      if (roomId !== current.home_room_id) {
        if (roomId && await isArchivedRow(supabase, 'rooms', roomId)) return res.status(400).json({ error: 'That room is archived' });
        // Schedules copy the home room when created, so moving it under live schedules would orphan them.
        const { count, error: cErr } = await supabase.from('schedules')
          .select('id', { count: 'exact', head: true }).eq('section_id', current.id).eq('status', 'active');
        if (cErr) throw cErr;
        if (count > 0) return res.status(409).json({ error: 'Archive or delete this section\'s schedules before changing its home room' });
        updates.home_room_id = roomId;
      }
    }
    if (!Object.keys(updates).length) return res.status(400).json({ error: 'No update fields provided' });
    if (await isArchivedRow(supabase, 'sections', current.id)) return res.status(409).json({ error: 'This section is archived: restore it first' });

    const { data, error } = await supabase.from('sections').update(updates).eq('id', current.id).select(SELECT).single();
    if (error?.code === '23505') return res.status(409).json({ error: DUPLICATE });
    if (error?.code === '23503') return res.status(400).json({ error: 'Home room does not exist' });
    if (error) throw error;

    await logAudit(req, { action: 'update', entity: 'section', entityId: data.id, summary: `Updated section "${data.section_name}"` });
    return res.json({ section: data });
  } catch (err) {
    console.error('[PUT /sections/:id]', err);
    return res.status(500).json({ error: 'Failed to update section' });
  }
});

// DELETE /api/sections/:id — delete a section with no history; archive one that has any
router.delete('/:id', auth, adminOnly, async (req, res) => {
  try {
    const id = req.params.id;
    if (!isUuid(id)) return res.status(404).json({ error: 'Section not found' });
    const { count: students, error: stErr } = await supabase.from('students')
      .select('id', { count: 'exact', head: true }).eq('section_id', id).is('archived_at', null);
    if (stErr) throw stErr;
    if (students > 0) return res.status(409).json({ error: 'Section has enrolled students: delete them first' });
    const { count: active, error: schErr } = await supabase.from('schedules')
      .select('id', { count: 'exact', head: true }).eq('section_id', id).eq('status', 'active');
    if (schErr) throw schErr;
    if (active > 0) return res.status(409).json({ error: 'Archive this section\'s schedules first' });

    const refs = [['schedules', 'section_id'], ['students', 'section_id'], ['daily_presence', 'section_id']];
    if (await hasHistory(supabase, refs, id)) {
      const { data: done, error: archErr } = await supabase.from('sections')
        .update({ archived_at: new Date().toISOString() }).eq('id', id).select('section_name');
      if (archErr) throw archErr;
      if (!done?.length) return res.status(404).json({ error: 'Section not found' });
      await logAudit(req, { action: 'archive', entity: 'section', entityId: id, summary: `Archived section "${done[0].section_name}"` });
      return res.json({ success: true, archived: true, message: 'Section archived (it has history)' });
    }

    const { data: gone, error } = await supabase.from('sections').delete().eq('id', id).select('section_name');
    if (error?.code === '23503') return res.status(409).json({ error: 'Section has class session history and cannot be deleted' });
    if (error) throw error;
    if (!gone?.length) return res.status(404).json({ error: 'Section not found' });
    await logAudit(req, { action: 'delete', entity: 'section', entityId: id, summary: `Deleted section "${gone[0].section_name}"` });
    return res.json({ success: true, archived: false, message: 'Section deleted' });
  } catch (err) {
    console.error('[DELETE /sections/:id]', err);
    return res.status(500).json({ error: 'Failed to delete section' });
  }
});

// POST /api/sections/:id/restore — an archived home room is dropped rather than brought back
router.post('/:id/restore', auth, adminOnly, restoreRoute({
  table: 'sections',
  entity: 'section',
  nameColumn: 'section_name',
  prepare: async id => {
    const { data, error } = await supabase.from('sections').select('home_room_id').eq('id', id).maybeSingle();
    if (error) throw error;
    const dropRoom = data?.home_room_id && await isArchivedRow(supabase, 'rooms', data.home_room_id);
    return dropRoom ? { set: { home_room_id: null } } : {};
  },
}));

module.exports = router;
