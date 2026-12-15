// /api/students — CRUD for student management
// GET    /api/students         — list all students (excludes sensitive pin)
// POST   /api/students         — register new student
// GET    /api/students/:id     — get one student + guardians
// PUT    /api/students/:id     — update student info (partial safe update)
// DELETE /api/students/:id     — delete student (archive one with history)
// POST   /api/students/:id/restore — bring an archived student back

const express = require('express');
const router = express.Router();
const supabase = require('../supabase');
const auth = require('../middleware/auth');
const adminOnly = require('../middleware/adminOnly');
const { orSafe } = require('../utils/filter');
const { hashPassword } = require('./auth');
const { normalizeUid, uidInUse } = require('../utils/uid');
const { sectionFields, withSectionName } = require('../utils/section');
const { BUCKET: AVATAR_BUCKET } = require('../utils/avatar');
const { logAudit } = require('../utils/audit');
const { defaultStudentPassword } = require('../utils/password');
const { hasHistory, isArchivedRow, restoreRoute } = require('../utils/archive');
const { cleanStr, cleanInt, LRN_RE, PHONE_RE } = require('../utils/validate');
const { isUuid } = require('../utils/schedule');
const { seal } = require('../utils/seal');
const { maskUid, maskPhone, maskLrn } = require('../utils/mask');

const RELATIONSHIPS = ['Mother', 'Father', 'Guardian', 'Sibling']; // the enrollment form's list
const BAD_UID = { error: 'RFID card must be text of 40 characters or fewer' };
const badUid = raw => raw !== undefined && raw !== null && (typeof raw !== 'string' || raw.length > 40);
const SAFE_STUDENT_COLUMNS = 'id, rfid_uid, student_id, full_name, course, year_level, section_id, created_at, archived_at, sections(section_name)';

// GET /api/students — list active students (with optional search; ?include_archived=1 lists everyone). Admin only: it carries card numbers and guardian phones.
router.get('/', auth, adminOnly, seal, async (req, res) => {
  try {
    const { search, course, year_level, section_id } = req.query;
    if (cleanInt(year_level, { min: 1, max: 6, optional: true }) === null) return res.status(400).json({ error: 'year_level must be a whole number from 1 to 6' });
    if (section_id !== undefined && !isUuid(section_id)) return res.status(400).json({ error: 'section_id is not valid' });

    let query = supabase
      .from('students')
      .select(`${SAFE_STUDENT_COLUMNS}, guardians(id, full_name, phone_number, relationship)`)
      .order('full_name', { ascending: true });

    if (req.query.include_archived !== '1') query = query.is('archived_at', null);
    const text = search ? String(search).slice(0, 40).trim() : '';
    if (text) {
      const q = orSafe(text);
      // cards are stored as "F3:06:24:38", so raw hex also searches the colon form
      const hex = /^[0-9a-f]{2,}$/i.test(text) ? `,rfid_uid.ilike.%${orSafe(normalizeUid(text).colon)}%` : '';
      query = query.or(`full_name.ilike.%${q}%,student_id.ilike.%${q}%,rfid_uid.ilike.%${q}%${hex}`);
    }
    if (course)      query = query.eq('course', course);
    if (year_level)  query = query.eq('year_level', parseInt(year_level, 10));
    if (section_id)  query = query.eq('section_id', section_id);

    const { data, error } = await query;
    if (error) throw error;

    return res.json({ students: (data || []).map(s => ({
      ...withSectionName(s),
      student_id: maskLrn(s.student_id),
      rfid_uid: maskUid(s.rfid_uid),
      guardians: (s.guardians || []).map(g => ({ ...g, phone_number: maskPhone(g.phone_number) })),
    })) });
  } catch (err) {
    console.error('[GET /students]', err);
    return res.status(500).json({ error: 'Failed to fetch students' });
  }
});

// POST /api/students — register a new student (link RFID UID to student profile + optional guardian)
router.post('/', auth, adminOnly, async (req, res) => {
  try {
    const { rfid_uid, student_id, full_name, course, year_level, section, section_id, guardian } = req.body || {};

    const sid = cleanStr(student_id, { max: 20 });
    const name = cleanStr(full_name, { max: 100 });
    if (!sid || !name) return res.status(400).json({ error: 'student_id (max 20) and full_name (max 100) are required' });
    if (!LRN_RE.test(sid)) return res.status(400).json({ error: 'Student ID may only contain letters, digits and dashes' });
    const courseClean = cleanStr(course, { max: 100, optional: true });
    const yearClean = cleanInt(year_level, { min: 1, max: 6, optional: true });
    if (courseClean === null || yearClean === null) return res.status(400).json({ error: 'Course must be 100 characters or fewer and year level a whole number from 1 to 6' });
    if (guardian !== undefined && guardian !== null && (typeof guardian !== 'object' || Array.isArray(guardian))) return res.status(400).json({ error: 'Guardian is not valid' });
    const gName = cleanStr(guardian?.full_name, { max: 100, optional: true });
    const gPhone = cleanStr(guardian?.phone_number, { max: 20, optional: true });
    if (gName === null || gPhone === null || (gPhone && !PHONE_RE.test(gPhone))) {
      return res.status(400).json({ error: 'Guardian name must be 100 characters or fewer and the phone number 20 or fewer (digits, + - ( ) and spaces)' });
    }
    if (badUid(rfid_uid)) return res.status(400).json(BAD_UID);

    // Accounts only come from card enrollment: no card, no account.
    const formattedRfid = normalizeUid(rfid_uid ?? '').colon;
    if (!formattedRfid) {
      return res.status(400).json({ error: 'An RFID card is required: a student account is created together with its card' });
    }
    if (await uidInUse(supabase, 'instructors', formattedRfid)) {
      return res.status(409).json({ error: 'RFID UID already exists' });
    }
    const sec = await sectionFields(supabase, { section_id, section });
    if (!sec?.section_id) return res.status(400).json({ error: 'A valid section is required' });
    const relationship = String(guardian?.relationship || 'Guardian').trim();
    if (!RELATIONSHIPS.includes(relationship)) return res.status(400).json({ error: `Guardian relationship must be one of: ${RELATIONSHIPS.join(', ')}` });
    let tempPassword;
    try { tempPassword = defaultStudentPassword(name, sid); }
    catch (e) { return res.status(400).json({ error: 'Student ID (at least 4 characters) and a surname are needed to build the default password' }); }

    const newStudentData = {
      ...sec,
      rfid_uid: formattedRfid,
      student_id: sid,
      full_name: name,
      course: courseClean ?? 'Elementary',
      year_level: yearClean ?? 1,
      pin: await hashPassword(tempPassword),
      must_change_password: true,
      password_changed_at: null,
    };

    const { data, error } = await supabase
      .from('students')
      .insert(newStudentData)
      .select(SAFE_STUDENT_COLUMNS)
      .single();

    if (error) {
      if (error.code === '23505') {
        const field = error.message.includes('rfid_uid') ? 'RFID UID' : 'Student ID';
        return res.status(409).json({ error: `${field} already exists. If the student is not listed, tick Show archived and restore them.` });
      }
      if (error.code === '22001') return res.status(400).json({ error: 'A value is too long' });
      throw error;
    }

    let guardianSaved = true;
    // If guardian info was submitted, insert record into guardians table
    if (gName || gPhone) {
      // supabase-js resolves with { error } (a query builder has no .catch), so check it
      const { error: gErr } = await supabase.from('guardians').insert({
        student_id: data.id,
        full_name: gName || '',
        phone_number: gPhone || '',
        relationship
      });
      if (gErr) { console.warn('[POST /students] Failed to insert guardian record:', gErr.message); guardianSaved = false; }
    }

    await logAudit(req, { action: 'create', entity: 'student', entityId: data.id, summary: `Created student "${data.full_name}"` });
    return res.status(201).json({ student: withSectionName(data), temp_password: tempPassword, ...(guardianSaved ? {} : { guardian_saved: false }) });
  } catch (err) {
    console.error('[POST /students]', err);
    return res.status(500).json({ error: 'Failed to register student' });
  }
});

// GET /api/students/:id — get a single student + their guardians
router.get('/:id', auth, seal, async (req, res) => {
  try {
    // Only an admin or the student themselves
    if (req.user?.role !== 'admin' && req.user?.id !== req.params.id) {
      return res.status(403).json({ error: 'Access denied: can only view your own student profile' });
    }

    const { data: student, error } = await supabase
      .from('students')
      .select(`
        ${SAFE_STUDENT_COLUMNS},
        guardians(id, full_name, phone_number, relationship)
      `)
      .eq('id', req.params.id)
      .single();

    if (error || !student) {
      return res.status(404).json({ error: 'Student not found' });
    }

    const out = withSectionName(student);
    out.guardians = (student.guardians || []).map(g => ({ ...g, phone_number: maskPhone(g.phone_number) }));
    if (req.user.role === 'admin') { out.student_id = maskLrn(student.student_id); out.rfid_uid = maskUid(student.rfid_uid); } // the owning student sees their own in full
    return res.json({ student: out });
  } catch (err) {
    console.error('[GET /students/:id]', err);
    return res.status(500).json({ error: 'Failed to fetch student' });
  }
});

// GET /api/students/:id/reveal — admin sees the full card number and guardian phones (audited)
router.get('/:id/reveal', auth, adminOnly, seal, async (req, res) => {
  if (!isUuid(req.params.id)) return res.status(404).json({ error: 'Student not found' });
  try {
    const { data, error } = await supabase.from('students').select('full_name, student_id, rfid_uid, guardians(id, phone_number)').eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Student not found' });
    await logAudit(req, { action: 'reveal', entity: 'student', entityId: req.params.id, summary: `Revealed LRN, card and guardian phones of student "${data.full_name}"` });
    return res.json({ student_id: data.student_id, rfid_uid: data.rfid_uid, guardians: data.guardians || [] });
  } catch (err) {
    console.error('[GET /students/:id/reveal]', err);
    return res.status(500).json({ error: 'Failed to reveal student details' });
  }
});

// PUT /api/students/:id — update student info (partial safe update)
router.put('/:id', auth, adminOnly, async (req, res) => {
  try {
    const { rfid_uid, student_id, full_name, course, year_level, section, section_id } = req.body || {};

    const updates = {};
    if (badUid(rfid_uid)) return res.status(400).json(BAD_UID);
    if (student_id !== undefined) {
      updates.student_id = cleanStr(student_id, { max: 20 });
      if (!updates.student_id || !LRN_RE.test(updates.student_id)) return res.status(400).json({ error: 'Student ID is required (max 20 characters: letters, digits and dashes)' });
    }
    if (full_name !== undefined) {
      updates.full_name = cleanStr(full_name, { max: 100 });
      if (!updates.full_name) return res.status(400).json({ error: 'Name is required (max 100 characters)' });
    }
    if (course !== undefined) {
      updates.course = cleanStr(course, { max: 100 });
      if (!updates.course) return res.status(400).json({ error: 'Course is required (max 100 characters)' });
    }
    if (year_level !== undefined) {
      updates.year_level = cleanInt(year_level, { min: 1, max: 6 });
      if (updates.year_level === null) return res.status(400).json({ error: 'Year level must be a whole number from 1 to 6' });
    }
    if (rfid_uid !== undefined) {
      updates.rfid_uid = normalizeUid(rfid_uid ?? '').colon;
      if (!updates.rfid_uid) return res.status(400).json({ error: 'A student must keep an RFID card' });
      if (await uidInUse(supabase, 'instructors', updates.rfid_uid)) {
        return res.status(409).json({ error: 'RFID UID already exists' });
      }
    }
    if (section !== undefined || section_id !== undefined) {
      const sec = await sectionFields(supabase, { section_id, section });
      if (!sec?.section_id) return res.status(400).json({ error: 'A valid section is required' });
      Object.assign(updates, sec);
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ error: 'No valid update fields provided' });
    }
    if (await isArchivedRow(supabase, 'students', req.params.id)) return res.status(409).json({ error: 'This student is archived: restore them first' });

    const { data, error } = await supabase
      .from('students')
      .update(updates)
      .eq('id', req.params.id)
      .select(SAFE_STUDENT_COLUMNS)
      .maybeSingle();

    if (error) {
      if (error.code === '23505') {
        const field = error.message.includes('rfid_uid') ? 'RFID UID' : 'Student ID';
        return res.status(409).json({ error: `${field} already exists. If the student is not listed, tick Show archived and restore them.` });
      }
      if (error.code === '22001') return res.status(400).json({ error: 'A value is too long' });
      throw error;
    }
    if (!data) return res.status(404).json({ error: 'Student not found' });

    await logAudit(req, { action: 'update', entity: 'student', entityId: data.id, summary: `Updated student "${data.full_name}"` });
    return res.json({ student: withSectionName(data) });
  } catch (err) {
    console.error('[PUT /students/:id]', err);
    return res.status(500).json({ error: 'Failed to update student' });
  }
});

// PUT /api/students/:id/password — admin sets a new password; the student must change it at next login
router.put('/:id/password', auth, adminOnly, async (req, res) => {
  try {
    const pw = cleanStr((req.body || {}).new_password, { min: 4, max: 128 });
    if (!pw) return res.status(400).json({ error: 'The new password must be 4 to 128 characters' });
    if (await isArchivedRow(supabase, 'students', req.params.id)) return res.status(409).json({ error: 'This student is archived: restore them first' });

    const { data, error } = await supabase
      .from('students')
      .update({ pin: await hashPassword(pw), must_change_password: true, password_changed_at: null })
      .eq('id', req.params.id)
      .select('id, full_name')
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Student not found' });

    await logAudit(req, { action: 'reset_password', entity: 'student', entityId: data.id, summary: `Reset password of student "${data.full_name}"` });
    return res.json({ success: true });
  } catch (err) {
    console.error('[PUT /students/:id/password]', err);
    return res.status(500).json({ error: 'Failed to set password' });
  }
});

// DELETE /api/students/:id — Remove a student with no history; archive one who has any (card and LRN stay reserved)
router.delete('/:id', auth, adminOnly, async (req, res) => {
  try {
    // Deleting would null the student on their logs and erase leave and check-in history
    const id = req.params.id;
    const refs = [['attendance_logs', 'student_id'], ['leave_requests', 'student_id'], ['daily_presence', 'student_id']];
    if (await hasHistory(supabase, refs, id)) {
      const { data: done, error: archErr } = await supabase.from('students')
        .update({ archived_at: new Date().toISOString() }).eq('id', id).select('full_name');
      if (archErr) throw archErr;
      if (!done?.length) return res.status(404).json({ error: 'Student not found' });
      await logAudit(req, { action: 'archive', entity: 'student', entityId: id, summary: `Archived student "${done[0].full_name}"` });
      return res.json({ success: true, archived: true, message: 'Student archived (they have attendance history)' });
    }

    const { data: gone, error } = await supabase
      .from('students')
      .delete()
      .eq('id', req.params.id)
      .select('full_name, avatar_path');

    if (error) throw error;
    if (!gone?.length) return res.status(404).json({ error: 'Student not found' });

    // Orphan cleanup only: the row is already gone, so a storage failure must not fail the request
    if (gone[0].avatar_path) await supabase.storage.from(AVATAR_BUCKET).remove([gone[0].avatar_path]).catch(() => {});

    await logAudit(req, { action: 'delete', entity: 'student', entityId: req.params.id, summary: `Deleted student "${gone[0].full_name}"` });
    return res.json({ success: true, archived: false, message: 'Student deleted' });
  } catch (err) {
    console.error('[DELETE /students/:id]', err);
    return res.status(500).json({ error: 'Failed to delete student' });
  }
});

// POST /api/students/:id/restore — not while their section is archived
router.post('/:id/restore', auth, adminOnly, restoreRoute({
  table: 'students',
  entity: 'student',
  nameColumn: 'full_name',
  prepare: async id => {
    const { data, error } = await supabase.from('students').select('section_id').eq('id', id).maybeSingle();
    if (error) throw error;
    const blocked = data?.section_id && await isArchivedRow(supabase, 'sections', data.section_id);
    return blocked ? { error: "Restore this student's section first" } : {};
  },
}));

module.exports = router;
