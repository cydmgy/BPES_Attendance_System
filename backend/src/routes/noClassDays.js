// /api/no-class-days — days with no classes (holidays, suspensions). Cancels that day's open sessions.
const express = require('express');
const router = express.Router();
const supabase = require('../supabase');
const auth = require('../middleware/auth');
const adminOnly = require('../middleware/adminOnly');
const { localDateStr } = require('../utils/time');
const { parseNoClassDay } = require('../utils/noClassDay');
const { logAudit } = require('../utils/audit');

// GET /api/no-class-days -> { days: [{ day, reason }] } from today forward
router.get('/', auth, async (req, res) => {
  try {
    const { data, error } = await supabase.from('no_class_days')
      .select('day, reason').gte('day', localDateStr()).order('day');
    if (error) throw error;
    return res.json({ days: data || [] });
  } catch (err) {
    console.error('[GET /no-class-days]', err);
    return res.status(500).json({ error: 'Failed to fetch no-class days' });
  }
});

// POST /api/no-class-days { day, reason, until? } — idempotent; until makes an inclusive range (max 31 days).
// Cancels every unfinished session on those dates
router.post('/', auth, adminOnly, async (req, res) => {
  try {
    const parsed = parseNoClassDay(req.body, localDateStr());
    if (parsed.error) return res.status(400).json({ error: parsed.error });

    const { error } = await supabase.from('no_class_days').upsert(parsed.days.map((day) => ({ day, reason: parsed.reason })), { onConflict: 'day' });
    if (error) throw error;
    // Sessions may already exist for future days (generated ahead), so cancel for any posted date.
    const { error: cErr } = await supabase.from('class_sessions').update({ status: 'cancelled' })
      .gte('session_date', parsed.day).lte('session_date', parsed.until).not('status', 'in', '(closed,cancelled)');
    if (cErr) throw cErr;
    await logAudit(req, { action: 'create', entity: 'no_class_day', entityId: parsed.day, summary: `Set no-class day ${parsed.day}${parsed.until !== parsed.day ? " to " + parsed.until : ""}: ${parsed.reason}` });
    return res.status(201).json({ day: parsed });
  } catch (err) {
    console.error('[POST /no-class-days]', err);
    return res.status(500).json({ error: 'Failed to save no-class day' });
  }
});

// DELETE /api/no-class-days/:day — does not un-cancel sessions
router.delete('/:day', auth, adminOnly, async (req, res) => {
  try {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(req.params.day)) return res.status(400).json({ error: 'day must be YYYY-MM-DD' });
    const { error } = await supabase.from('no_class_days').delete().eq('day', req.params.day);
    if (error?.code === '22007' || error?.code === '22008') return res.status(400).json({ error: 'Invalid day' });
    if (error) throw error;
    await logAudit(req, { action: 'delete', entity: 'no_class_day', entityId: req.params.day, summary: `Removed no-class day ${req.params.day}` });
    return res.json({ success: true });
  } catch (err) {
    console.error('[DELETE /no-class-days/:day]', err);
    return res.status(500).json({ error: 'Failed to delete no-class day' });
  }
});

module.exports = router;
