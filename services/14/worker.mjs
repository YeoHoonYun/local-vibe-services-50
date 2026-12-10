const BRIEF = {
  statuses: ['new', 'approved', 'archived'],
  transitions: {
    'new': ['approved'],
    'approved': ['archived'],
    'archived': []
  },
  fields: [
    { key: 'asset_url', type: 'url', label: '자산주소', required: true },
    { key: 'kind', type: 'text', label: '종류', required: true }
  ],
  table_prefix: 's14_'
};

const validateUrl = (url) => {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch { return false; }
};

const generateId = () => crypto.randomUUID();
const now = () => new Date().toISOString();

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const owner_id = request.headers.get('oai-authenticated-user-id');

    if (path === '/') {
      return new Response(env.UI_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }

    if (!owner_id) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });

    try {
      // GET /api/me
      if (path === '/api/me') {
        return new Response(JSON.stringify({ id: owner_id }), { status: 200 });
      }

      // GET /api/summary
      if (path === '/api/summary') {
        const records = await env.DB.prepare(`SELECT status, data FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(owner_id).all();
        const summary = { total: records.results.length, by_status: {}, numeric_totals: {} };
        records.results.forEach(r => {
          summary.by_status[r.status] = (summary.by_status[r.status] || 0) + 1;
          const d = JSON.parse(r.data);
          BRIEF.fields.forEach(f => {
            if (f.type === 'number') {
              const val = parseFloat(d[f.key]);
              if (!isNaN(val) && isFinite(val)) {
                summary.numeric_totals[f.key] = (summary.numeric_totals[f.key] || 0) + val;
              }
            }
          });
        });
        return new Response(JSON.stringify(summary), { status: 200 });
      }

      // GET /api/export.csv
      if (path === '/api/export.csv') {
        const records = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(owner_id).all();
        const dataRows = records.results.map(r => JSON.parse(r.data));
        const allKeys = BRIEF.fields.map(f => f.key);
        const headers = ['id', 'title', 'status', ...allKeys];
        const csvRows = [headers.join(',')];
        
        records.results.forEach(r => {
          const d = JSON.parse(r.data);
          const row = [r.id, r.title, r.status, ...allKeys.map(k => `"${(d[k] || '').toString().replace(/"/g, '""')}"`)];
          csvRows.push(row.join(','));
        });
        return new Response(csvRows.join('\n'), { headers: { 'Content-Type': 'text/csv' } });
      }

      // GET /api/items
      if (path === '/api/items' && request.method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 50);
        const offset = parseInt(url.searchParams.get('offset') || '0');

        let sql = `SELECT * FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`;
        const params = [owner_id];

        if (q) {
          sql += ` AND (title LIKE ? OR data LIKE ?)`;
          params.push(`%${q}%`, `%${q}%`);
        }
        if (status) {
          sql += ` AND status = ?`;
          params.push(status);
        }

        const totalRes = await env.DB.prepare(`SELECT count(*) as count FROM ${BRIEF.table_prefix}records WHERE owner_id = ?${q ? ' AND (title LIKE ? OR data LIKE ?)' : ''}${status ? ' AND status = ?' : ''}`).bind(owner_id, ...(q ? [`%${q}%`, `%${q}%`] : []), ...(status ? [status] : [])).first();
        sql += ` ORDER BY created_at DESC LIMIT ? OFFSET ?`;
        params.push(limit, offset);

        const itemsRes = await env.DB.prepare(sql).bind(...params).all();
        const items = itemsRes.results.map(r => ({ ...r, data: JSON.parse(r.data) }));
        return new Response(JSON.stringify({ items, total: totalRes.count }), { status: 200 });
      }

      // POST /api/items
      if (path === '/api/items' && request.method === 'POST') {
        const body = await request.json();
        const { title, data } = body;
        if (!title || title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Invalid title' }), { status: 400 });
        
        const parsedData = {};
        for (const f of BRIEF.fields) {
          const val = data?.[f.key];
          if (f.required && !val) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
          if (f.type === 'url' && val && !validateUrl(val)) return new Response(JSON.stringify({ error: 'Invalid URL' }), { status: 400 });
          parsedData[f.key] = val || '';
        }

        const id = generateId();
        const created = now();
        const record = { id, owner_id, title, status: BRIEF.statuses[0], data: JSON.stringify(parsedData), created_at: created, updated_at: created };
        
        await env.DB.batch([
          env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?,?,?,?,?,?,?)`).bind(id, owner_id, title, record.status, record.data, created, created),
          env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?,?,?,?,?)`).bind(generateId(), id, owner_id, 'CREATE', created)
        ]);

        return new Response(JSON.stringify({ item: { ...record, data: parsedData } }), { status: 201 });
      }

      // Match /api/items/:id routes
      const itemMatch = path.match(/^\/api\/items\/([^/]+)(.*)$/);
      if (itemMatch) {
        const id = itemMatch[1];
        const subPath = itemMatch[2];

        const record = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, owner_id).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });

        if (subPath === '/audit' && request.method === 'GET') {
          const audits = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC`).bind(id, owner_id).all();
          return new Response(JSON.stringify({ events: audits.results }), { status: 200 });
        }

        if (subPath === '/transition' && request.method === 'POST') {
          const { status } = await request.json();
          const currentStatus = record.status;
          const allowed = BRIEF.transitions[currentStatus] || [];
          if (!allowed.includes(status)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });

          const updated = now();
          await env.DB.batch([
            env.DB.prepare(`UPDATE ${BRIEF.table_prefix}records SET status = ?, updated_at = ? WHERE id = ?`).bind(status, updated, id),
            env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?,?,?,?,?)`).bind(generateId(), id, owner_id, `TRANSITION to ${status}`, updated)
          ]);
          const updatedRec = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ?`).bind(id).first();
          return new Response(JSON.stringify({ item: { ...updatedRec, data: JSON.parse(updatedRec.data) } }), { status: 200 });
        }

        if (request.method === 'GET') {
          return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }), { status: 200 });
        }

        if (request.method === 'PATCH') {
          const body = await request.json();
          if (body.status) return new Response(JSON.stringify({ error: 'Direct status change forbidden' }), { status: 400 });
          
          const updatedData = { ...JSON.parse(record.data), ...body.data };
          for (const f of BRIEF.fields) {
            const val = updatedData[f.key];
            if (f.required && !val) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
            if (f.type === 'url' && val && !validateUrl(val)) return new Response(JSON.stringify({ error: 'Invalid URL' }), { status: 400 });
          }

          const updated = now();
          await env.DB.batch([
            env.DB.prepare(`UPDATE ${BRIEF.table_prefix}records SET title = COALESCE(?, title), data = ?, updated_at = ? WHERE id = ?`).bind(body.title, JSON.stringify(updatedData), updated, id),
            env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?,?,?,?,?)`).bind(generateId(), id, owner_id, 'UPDATE', updated)
          ]);
          const updatedRec = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ?`).bind(id).first();
          return new Response(JSON.stringify({ item: { ...updatedRec, data: JSON.parse(updatedRec.data) } }), { status: 200 });
        }

        if (request.method === 'DELETE') {
          await env.DB.batch([
            env.DB.prepare(`DELETE FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, owner_id),
            env.DB.prepare(`DELETE FROM ${BRIEF.table_prefix}audit WHERE record_id = ? AND owner_id = ?`).bind(id, owner_id)
          ]);
          return new Response(JSON.stringify({ deleted: true }), { status: 200 });
        }
      }

      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    } catch (e) {
      return new Response(JSON.stringify({ error: 'Internal Server Error' }), { status: 500 });
    }
  }
};