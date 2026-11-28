// Archive instead of delete: a row with history gets archived_at, one without is deleted.
const supabase = require('../supabase');
const { logAudit } = require('./audit');
const { isUuid } = require('./schedule');

// True if any [table, column] ref points at this id. Throws on any failed lookup: it must not read as "no history".
async function hasHistory(client, refs, id) {
  const results = await Promise.all(refs.map(([table, column]) => client.from(table).select(column).eq(column, id).limit(1)));
  const failed = results.find(r => r.error);
  if (failed) throw failed.error;
  return results.some(r => r.data?.length);
}

// False for an unknown id (the foreign key handles that).
async function isArchivedRow(client, table, id) {
  const { data, error } = await client.from(table).select('archived_at').eq('id', id).maybeSingle();
  if (error) throw error;
  return !!data?.archived_at;
}

// Handler for POST /:id/restore (fine on a row that is not archived).
// prepare: async id => ({ error?: string, set?: object }): error refuses with 409, set adds columns to the update.
function restoreRoute({ table, entity, nameColumn, prepare }) {
  const label = entity[0].toUpperCase() + entity.slice(1);
  return async (req, res) => {
    try {
      const { id } = req.params;
      if (!isUuid(id)) return res.status(404).json({ error: `${label} not found` });
      const extra = prepare ? await prepare(id) : {};
      if (extra.error) return res.status(409).json({ error: extra.error });
      const { data, error } = await supabase.from(table)
        .update({ archived_at: null, ...extra.set }).eq('id', id).select(nameColumn);
      if (error) throw error;
      if (!data?.length) return res.status(404).json({ error: `${label} not found` });
      await logAudit(req, { action: 'restore', entity, entityId: id, summary: `Restored ${entity} "${data[0][nameColumn]}"` });
      return res.json({ success: true });
    } catch (err) {
      console.error(`[POST /${table}/:id/restore]`, err);
      return res.status(500).json({ error: `Failed to restore ${entity}` });
    }
  };
}

module.exports = { hasHistory, isArchivedRow, restoreRoute };
