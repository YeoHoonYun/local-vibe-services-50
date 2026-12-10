const BRIEF = {
  statuses: ['open', 'answered', 'closed'],
  transitions: {
    'open': ['answered'],
    'answered': ['closed'],
    'closed': []
  },
  fields: [
    { key: 'category', type: 'text', label: '주제분류', required: true },
    { key: 'body', type: 'text', label: '본문', required: true }
  ],
  table_prefix: 's37_'
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const owner_id = request.headers.get('oai-authenticated-user-id');

    if (path === '/') {
      return new Response(env.UI_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }

    if (!owner_id) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
    }

    try {
      if (path === '/api/me') {
        return new Response(JSON.stringify({ id: owner_id }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/summary') {
        const total = await env.DB.prepare(`SELECT count(*) as count FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(owner_id).first();
        const byStatus = await env.DB.prepare(`SELECT status, count(*) as count FROM ${BRIEF.table_prefix}records WHERE owner_id = ? GROUP BY status`).bind(owner_id).all();
        const statusMap = {};
        byStatus.results.forEach(r => statusMap[r.status] = r.count);
        return new Response(JSON.stringify({ total: total.results ? total.results[0].count : total.count, by_status: statusMap, numeric_totals: {} }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/export.csv') {
        const items = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(owner_id).all();
        const rows = items.results || [];
        const headers = ['id', 'title', 'status', ...BRIEF.fields.map(f => f.key)];
        const csvContent = [headers.join(','), ...rows.map(r => {
          const d = JSON.parse(r.data);
          const vals = [r.id, r.title, r.status, ...BRIEF.fields.map(f => d[f.key])];
          return vals.map(v => `"${(v || '').toString().replace(/"/g, '""')}"`).join(',');
        })].join('\n');
        return new Response(csvContent, { headers: { 'Content-Type': 'text/csv; charset=utf-8' } });
      }

      if (path === '/api/items' && method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 50);
        const offset = parseInt(url.searchParams.get('offset') || '0');

        let sql = `SELECT * FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`;
        const params = [owner_id];
        if (q) { sql += ` AND (title LIKE ? OR data LIKE ?)`; params.push(`%${q}%`, `%${q}%`); }
        if (status) { sql += ` AND status = ?`; params.push(status); }
        
        const total = await env.DB.prepare(`SELECT count(*) as count FROM ${BRIEF.table_prefix}records WHERE owner_id = ? ${q ? ' AND (title LIKE ? OR data LIKE ?)' : ''} ${status ? ' AND status = ?' : ''}`).bind(...(q ? [owner_id, `%${q}%`, `%${q}%`, ...(status ? [status] : [])] : [owner_id, ...(status ? [status] : [])])).first();
        const items = await env.DB.prepare(`${sql} LIMIT ? OFFSET ?`).bind(...params, limit, offset).all();
        
        return new Response(JSON.stringify({
          items: (items.results || []).map(r => ({ ...r, data: JSON.parse(r.data) })),
          total: total.count || total.results?.[0]?.count || 0
        }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/items' && method === 'POST') {
        const { title, data } = await request.json();
        if (!title || title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Invalid title' }), { status: 400 });
        for (const f of BRIEF.fields) if (f.required && !data[f.key]) return new Response(JSON.stringify({ error: `Field ${f.label} is required` }), { status: 400 });

        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const status = BRIEF.statuses[0];
        const recordData = JSON.stringify(data);

        await env.DB.batch([
          env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).bind(id, owner_id, title, status, recordData, now, now),
          env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), id, owner_id, 'CREATE', now)
        ]);

        return new Response(JSON.stringify({ item: { id, owner_id, title, status, data, created_at: now, updated_at: now } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      const idMatch = path.match(/^\/api\/items\/([^/]+)(.*)$/);
      if (idMatch) {
        const id = idMatch[1];
        const subPath = idMatch[2];
        const record = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, owner_id).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });

        if (subPath === '/audit' && method === 'GET') {
          const audits = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC`).bind(id, owner_id).all();
          return new Response(JSON.stringify({ events: audits.results || [] }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (subPath === '/transition' && method === 'POST') {
          const { status } = await request.json();
          const currentStatus = record.status;
          if (!BRIEF.transitions[currentStatus]?.includes(status)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });
          
          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare(`UPDATE ${BRIEF.table_prefix}records SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?`).bind(status, now, id, owner_id),
            env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), id, owner_id, `TRANSITION:${currentStatus}->${status}`, now)
          ]);
          const updated = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, owner_id).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'GET') {
          return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'PATCH') {
          const { title, data: newData, status } = await request.json();
          if (status) return new Response(JSON.stringify({ error: 'Status cannot be updated via PATCH' }), { status: 400 });
          if (title && (title.length < 1 || title.length > 100)) return new Response(JSON.stringify({ error: 'Invalid title' }), { status: 400 });
          if (newData) {
            for (const f of BRIEF.fields) if (f.required && !newData[f.key]) return new Response(JSON.stringify({ error: `Field ${f.label} is required` }), { status: 400 });
          }
          
          const updatedTitle = title || record.title;
          const updatedData = JSON.stringify({ ...JSON.parse(record.data), ...newData });
          const now = new Date().toISOString();
          
          await env.DB.batch([
            env.DB.prepare(`UPDATE ${BRIEF.table_prefix}records SET title = ?, data = ?, updated_at = ? WHERE id = ? AND owner_id = ?`).bind(updatedTitle, updatedData, now, id, owner_id),
            env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), id, owner_id, 'UPDATE', now)
          ]);
          
          const updated = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, owner_id).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'DELETE') {
          await env.DB.batch([
            env.DB.prepare(`DELETE FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, owner_id),
            env.DB.prepare(`DELETE FROM ${BRIEF.table_prefix}audit WHERE record_id = ? AND owner_id = ?`).bind(id, owner_id)
          ]);
          return new Response(JSON.stringify({ deleted: true }), { headers: { 'Content-Type': 'application/json' } });
        }
      }

      return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
    } catch (e) {
      return new Response(JSON.stringify({ error: 'Internal Server Error' }), { status: 500 });
    }
  }
};