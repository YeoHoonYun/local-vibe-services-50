const BRIEF = {
  statuses: ['draft', 'active', 'closed'],
  transitions: {
    draft: ['active'],
    active: ['closed'],
    closed: []
  },
  fields: [
    { key: 'counterparty', type: 'text', label: '계약상대', required: true },
    { key: 'amount', type: 'number', label: '계약금액', required: true, min: 0 }
  ],
  table_prefix: 's34_'
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const identity = request.headers.get('oai-authenticated-user-id');

    if (path === '/') {
      return new Response(env.UI_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }

    if (!identity) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });

    try {
      if (path === '/api/me') {
        return new Response(JSON.stringify({ id: identity }), { status: 200 });
      }

      if (path === '/api/summary') {
        const records = await env.DB.prepare(`SELECT status, data FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(identity).all();
        const summary = { total: records.results.length, by_status: {}, numeric_totals: {} };
        records.results.forEach(r => {
          summary.by_status[r.status] = (summary.by_status[r.status] || 0) + 1;
          const data = JSON.parse(r.data);
          BRIEF.fields.filter(f => f.type === 'number').forEach(f => {
            summary.numeric_totals[f.key] = (summary.numeric_totals[f.key] || 0) + (Number(data[f.key]) || 0);
          });
        });
        return new Response(JSON.stringify(summary));
      }

      if (path === '/api/export.csv') {
        const records = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(identity).all();
        const rows = records.results.map(r => {
          const data = JSON.parse(r.data);
          const line = [r.id, r.title, r.status];
          BRIEF.fields.forEach(f => line.push(data[f.key] ?? ''));
          return line.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',');
        });
        const headers = ['id', 'title', 'status', ...BRIEF.fields.map(f => f.key)].join(',');
        return new Response([headers, ...rows].join('\n'), { headers: { 'Content-Type': 'text/csv' } });
      }

      if (path === '/api/items' && request.method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 50);
        const offset = parseInt(url.searchParams.get('offset') || '0');

        let sql = `SELECT * FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`;
        const params = [identity];
        if (q) { sql += ` AND (title LIKE ? OR data LIKE ?)`; params.push(`%${q}%`, `%${q}%`); }
        if (status) { sql += ` AND status = ?`; params.push(status); }
        
        const totalRes = await env.DB.prepare(`SELECT COUNT(*) as count FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(identity).first();
        sql += ` ORDER BY created_at DESC LIMIT ? OFFSET ?`;
        params.push(limit, offset);

        const items = await env.DB.prepare(sql).bind(...params).all();
        return new Response(JSON.stringify({
          items: items.results.map(r => ({ ...r, data: JSON.parse(r.data) })),
          total: totalRes.count
        }));
      }

      if (path === '/api/items' && request.method === 'POST') {
        const { title, data } = await request.json();
        if (!title || title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Invalid title' }), { status: 400 });
        
        const parsedData = {};
        for (const f of BRIEF.fields) {
          const val = data[f.key];
          if (f.required && (val === undefined || val === '')) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
          if (f.type === 'number') {
            const n = Number(val);
            if (isNaN(n) || (f.min !== undefined && n < f.min)) return new Response(JSON.stringify({ error: `Invalid ${f.label}` }), { status: 400 });
            parsedData[f.key] = n;
          } else {
            parsedData[f.key] = String(val);
          }
        }

        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const record = { id, owner_id: identity, title, status: BRIEF.statuses[0], data: JSON.stringify(parsedData), created_at: now, updated_at: now };
        
        await env.DB.batch([
          env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?,?,?,?,?,?,?)`).bind(record.id, record.owner_id, record.title, record.status, record.data, record.created_at, record.updated_at),
          env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?,?,?,?,?)`).bind(crypto.randomUUID(), record.id, identity, 'CREATE', now)
        ]);

        return new Response(JSON.stringify({ item: { ...record, data: parsedData } }), { status: 201 });
      }

      const idMatch = path.match(/^\/api\/items\/([^/]+)(.*)$/);
      if (idMatch) {
        const id = idMatch[1];
        const subPath = idMatch[2];
        const existing = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity).first();
        if (!existing) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });

        if (subPath === '/audit' && request.method === 'GET') {
          const audits = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC`).bind(id, identity).all();
          return new Response(JSON.stringify({ events: audits.results }));
        }

        if (subPath === '/transition' && request.method === 'POST') {
          const { status } = await request.json();
          const allowed = BRIEF.transitions[existing.status] || [];
          if (!allowed.includes(status)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });
          
          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare(`UPDATE ${BRIEF.table_prefix}records SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?`).bind(status, now, id, identity),
            env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?,?,?,?,?)`).bind(crypto.randomUUID(), id, identity, `TRANSITION to ${status}`, now)
          ]);
          
          const updated = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }));
        }

        if (request.method === 'GET') {
          return new Response(JSON.stringify({ item: { ...existing, data: JSON.parse(existing.data) } }));
        }

        if (request.method === 'PATCH') {
          const body = await request.json();
          if (body.status) return new Response(JSON.stringify({ error: 'Status changes must use /transition' }), { status: 409 });
          const { title, data: newData } = body;
          if (title && (title.length < 1 || title.length > 100)) return new Response(JSON.stringify({ error: 'Invalid title' }), { status: 400 });
          
          let currentData = JSON.parse(existing.data);
          if (newData) {
            for (const f of BRIEF.fields) {
              if (newData[f.key] !== undefined) {
                const val = newData[f.key];
                if (f.type === 'number') {
                  const n = Number(val);
                  if (isNaN(n) || (f.min !== undefined && n < f.min)) return new Response(JSON.stringify({ error: `Invalid ${f.label}` }), { status: 400 });
                  currentData[f.key] = n;
                } else {
                  currentData[f.key] = String(val);
                }
              }
            }
          }

          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare(`UPDATE ${BRIEF.table_prefix}records SET title = COALESCE(?, title), data = ?, updated_at = ? WHERE id = ? AND owner_id = ?`).bind(title || null, JSON.stringify(currentData), now, id, identity),
            env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?,?,?,?,?)`).bind(crypto.randomUUID(), id, identity, 'UPDATE', now)
          ]);

          const updated = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }));
        }

        if (request.method === 'DELETE') {
          await env.DB.batch([
            env.DB.prepare(`DELETE FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity),
            env.DB.prepare(`DELETE FROM ${BRIEF.table_prefix}audit WHERE record_id = ? AND owner_id = ?`).bind(id, identity)
          ]);
          return new Response(JSON.stringify({ deleted: true }));
        }
      }

      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    } catch (e) {
      return new Response(JSON.stringify({ error: 'Internal Server Error' }), { status: 500 });
    }
  }
};