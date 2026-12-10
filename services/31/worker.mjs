const BRIEF = {
  statuses: ['available', 'assigned', 'retired'],
  transitions: {
    available: ['assigned'],
    assigned: ['retired'],
    retired: []
  },
  fields: [
    { key: 'serial', type: 'text', label: '일련번호', required: true },
    { key: 'cost', type: 'number', label: '취득가격', required: true, min: 0 }
  ],
  unique_fields: ['serial'],
  table_prefix: 's31_'
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const identity = request.headers.get('oai-authenticated-user-id');

    if (path === '/') {
      return new Response(env.UI_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }

    if (!identity) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
    }

    try {
      if (path === '/api/me') {
        return new Response(JSON.stringify({ id: identity }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/items' && request.method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 50);
        const offset = parseInt(url.searchParams.get('offset') || '0');

        let sql = `SELECT * FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`;
        const params = [identity];

        if (q) {
          sql += ` AND (title LIKE ? OR data LIKE ?)`;
          params.push(`%${q}%`, `%${q}%`);
        }
        if (status) {
          sql += ` AND status = ?`;
          params.push(status);
        }

        const totalRes = await env.DB.prepare(`SELECT COUNT(*) as count FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(identity).first();
        sql += ` ORDER BY created_at DESC LIMIT ? OFFSET ?`;
        params.push(limit, offset);

        const { results } = await env.DB.prepare(sql).bind(...params).all();
        return new Response(JSON.stringify({
          items: results.map(r => ({ ...r, data: JSON.parse(r.data) })),
          total: totalRes.count
        }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/items' && request.method === 'POST') {
        const body = await request.json();
        const { title, data } = body;
        if (!title || title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Invalid title length (1-100)' }), { status: 400 });
        if (!data || typeof data !== 'object') return new Response(JSON.stringify({ error: 'Data object required' }), { status: 400 });

        for (const f of BRIEF.fields) {
          const val = data[f.key];
          if (f.required && (val === undefined || val === '')) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
          if (f.type === 'number' && isNaN(Number(val))) return new Response(JSON.stringify({ error: `${f.label} must be a number` }), { status: 400 });
          if (f.min !== undefined && Number(val) < f.min) return new Response(JSON.stringify({ error: `${f.label} must be at least ${f.min}` }), { status: 400 });
        }

        for (const uf of BRIEF.unique_fields) {
          const existing = await env.DB.prepare(`SELECT id FROM ${BRIEF.table_prefix}records WHERE owner_id = ? AND JSON_EXTRACT(data, '$.${uf}') = ?`).bind(identity, data[uf]).first();
          if (existing) return new Response(JSON.stringify({ error: `${uf} must be unique` }), { status: 409 });
        }

        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const status = BRIEF.statuses[0];
        const dataStr = JSON.stringify(data);

        await env.DB.batch([
          env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).bind(id, identity, title, status, dataStr, now, now),
          env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), id, identity, 'CREATED', now)
        ]);

        return new Response(JSON.stringify({ item: { id, owner_id: identity, title, status, data, created_at: now, updated_at: now } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      const idMatch = path.match(/^\/api\/items\/([^/]+)$/);
      const subMatch = path.match(/^\/api\/items\/([^/]+)\/([^/]+)$/);

      if (idMatch) {
        const id = idMatch[1];
        const record = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });

        if (request.method === 'GET') {
          return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (request.method === 'PATCH') {
          const body = await request.json();
          const { title, data: newData } = body;
          let updatedTitle = record.title;
          let updatedData = JSON.parse(record.data);

          if (title !== undefined) {
            if (title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Invalid title length' }), { status: 400 });
            updatedTitle = title;
          }
          if (body.status !== undefined) return new Response(JSON.stringify({ error: 'Status cannot be updated via PATCH' }), { status: 400 });
          if (newData) {
            if ('status' in newData) return new Response(JSON.stringify({ error: 'Status cannot be updated via PATCH' }), { status: 400 });
            for (const [k, v] of Object.entries(newData)) {
              const field = BRIEF.fields.find(f => f.key === k);
              if (!field) continue;
              if (field.type === 'number' && isNaN(Number(v))) return new Response(JSON.stringify({ error: `${field.label} must be a number` }), { status: 400 });
              if (field.min !== undefined && Number(v) < field.min) return new Response(JSON.stringify({ error: `${field.label} must be at least ${field.min}` }), { status: 400 });
              updatedData[k] = v;
            }
            for (const uf of BRIEF.unique_fields) {
              const existing = await env.DB.prepare(`SELECT id FROM ${BRIEF.table_prefix}records WHERE owner_id = ? AND JSON_EXTRACT(data, '$.${uf}') = ? AND id != ?`).bind(identity, updatedData[uf], id).first();
              if (existing) return new Response(JSON.stringify({ error: `${uf} must be unique` }), { status: 409 });
            }
          }

          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare(`UPDATE ${BRIEF.table_prefix}records SET title = ?, data = ?, updated_at = ? WHERE id = ? AND owner_id = ?`).bind(updatedTitle, JSON.stringify(updatedData), now, id, identity),
            env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), id, identity, 'UPDATED', now)
          ]);

          return new Response(JSON.stringify({ item: { id, owner_id: identity, title: updatedTitle, status: record.status, data: updatedData, created_at: record.created_at, updated_at: now } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (request.method === 'DELETE') {
          await env.DB.batch([
            env.DB.prepare(`DELETE FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity),
            env.DB.prepare(`DELETE FROM ${BRIEF.table_prefix}audit WHERE record_id = ? AND owner_id = ?`).bind(id, identity)
          ]);
          return new Response(JSON.stringify({ deleted: true }), { headers: { 'Content-Type': 'application/json' } });
        }
      }

      if (subMatch) {
        const [_, id, sub] = subMatch;
        const record = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });

        if (sub === 'audit') {
          const { results } = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC`).bind(id, identity).all();
          return new Response(JSON.stringify({ events: results }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (sub === 'transition' && request.method === 'POST') {
          const { status } = await request.json();
          const allowed = BRIEF.transitions[record.status] || [];
          if (!allowed.includes(status)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });

          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare(`UPDATE ${BRIEF.table_prefix}records SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?`).bind(status, now, id, identity),
            env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), id, identity, `TRANSITION_TO_${status.toUpperCase()}`, now)
          ]);

          const updated = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }
      }

      if (path === '/api/summary') {
        const { results: rows } = await env.DB.prepare(`SELECT status, COUNT(*) as count FROM ${BRIEF.table_prefix}records WHERE owner_id = ? GROUP BY status`).bind(identity).all();
        const { results: totalRow } = await env.DB.prepare(`SELECT COUNT(*) as total FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(identity).all();
        
        const byStatus = {};
        rows.forEach(r => byStatus[r.status] = r.count);

        const numericTotals = {};
        for (const f of BRIEF.fields.filter(f => f.type === 'number')) {
          const { results: sumRow } = await env.DB.prepare(`SELECT SUM(CAST(JSON_EXTRACT(data, '$.${f.key}') AS REAL)) as sum FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(identity).all();
          numericTotals[f.key] = sumRow[0]?.sum || 0;
        }

        return new Response(JSON.stringify({ total: totalRow[0].total, by_status: byStatus, numeric_totals: numericTotals }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/export.csv') {
        const { results } = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(identity).all();
        const headers = ['id', 'title', 'status', ...BRIEF.fields.map(f => f.key)];
        const csvRows = [headers.join(',')];

        results.forEach(r => {
          const data = JSON.parse(r.data);
          const row = [r.id, r.title, r.status, ...BRIEF.fields.map(f => data[f.key])];
          csvRows.push(row.map(v => `"${String(v || '').replace(/"/g, '""')}"`).join(','));
        });

        return new Response(csvRows.join('\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename=export.csv' } });
      }

      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    } catch (e) {
      return new Response(JSON.stringify({ error: 'Internal Server Error' }), { status: 500 });
    }
  }
};