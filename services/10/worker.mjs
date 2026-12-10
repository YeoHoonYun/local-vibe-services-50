const BRIEF = {
  statuses: ['new', 'reviewed', 'accepted'],
  transitions: {
    'new': ['reviewed'],
    'reviewed': ['accepted'],
    'accepted': []
  },
  fields: [
    { key: 'category', type: 'text', label: '분류', required: true },
    { key: 'votes', type: 'number', label: '투표수', required: true, min: 0 }
  ]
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
        return new Response(JSON.stringify({ id: identity }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/items' && request.method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 50);
        const offset = parseInt(url.searchParams.get('offset') || '0');

        let sql = 'SELECT * FROM s10_records WHERE owner_id = ?';
        const params = [identity];

        if (q) {
          sql += ' AND (title LIKE ? OR data LIKE ?)';
          params.push(`%${q}%`, `%${q}%`);
        }
        if (status) {
          sql += ' AND status = ?';
          params.push(status);
        }

        sql += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
        params.push(limit, offset);

        const { results } = await env.DB.prepare(sql).bind(...params).all();
        const total = await env.DB.prepare('SELECT count(*) as count FROM s10_records WHERE owner_id = ?').bind(identity).first();

        return new Response(JSON.stringify({
          items: results.map(r => ({ ...r, data: JSON.parse(r.data) })),
          total: total.count
        }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/items' && request.method === 'POST') {
        const body = await request.json();
        const { title, data } = body;

        if (!title || title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Invalid title length (1-100)' }), { status: 400 });
        if (!data || typeof data !== 'object') return new Response(JSON.stringify({ error: 'Invalid data object' }), { status: 400 });

        for (const f of BRIEF.fields) {
          const val = data[f.key];
          if (f.required && (val === undefined || val === '')) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
          if (f.type === 'number') {
            const n = Number(val);
            if (isNaN(n)) return new Response(JSON.stringify({ error: `${f.label} must be a number` }), { status: 400 });
            if (f.min !== undefined && n < f.min) return new Response(JSON.stringify({ error: `${f.label} must be at least ${f.min}` }), { status: 400 });
          }
        }

        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const status = BRIEF.statuses[0];
        const dataStr = JSON.stringify(data);

        await env.DB.batch([
          env.DB.prepare('INSERT INTO s10_records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, identity, title, status, dataStr, now, now),
          env.DB.prepare('INSERT INTO s10_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, identity, 'CREATE', now)
        ]);

        return new Response(JSON.stringify({ item: { id, owner_id: identity, title, status, data, created_at: now, updated_at: now } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      const idMatch = path.match(/^\/api\/items\/([^/]+)$/);
      if (idMatch) {
        const id = idMatch[1];
        const record = await env.DB.prepare('SELECT * FROM s10_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });

        if (request.method === 'GET') {
          return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (request.method === 'PATCH') {
          const body = await request.json();
          if (body.status) return new Response(JSON.stringify({ error: 'Status cannot be changed via PATCH' }), { status: 400 });

          const title = body.title !== undefined ? body.title : record.title;
          let data = JSON.parse(record.data);
          if (body.data) data = { ...data, ...body.data };

          if (title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Invalid title length' }), { status: 400 });
          for (const f of BRIEF.fields) {
            const val = data[f.key];
            if (f.required && (val === undefined || val === '')) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
            if (f.type === 'number') {
              const n = Number(val);
              if (isNaN(n) || (f.min !== undefined && n < f.min)) return new Response(JSON.stringify({ error: `Invalid ${f.label}` }), { status: 400 });
            }
          }

          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare('UPDATE s10_records SET title = ?, data = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(title, JSON.stringify(data), now, id, identity),
            env.DB.prepare('INSERT INTO s10_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, identity, 'UPDATE', now)
          ]);

          return new Response(JSON.stringify({ item: { id, owner_id: identity, title, status: record.status, data, created_at: record.created_at, updated_at: now } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (request.method === 'DELETE') {
          await env.DB.batch([
            env.DB.prepare('DELETE FROM s10_records WHERE id = ? AND owner_id = ?').bind(id, identity),
            env.DB.prepare('DELETE FROM s10_audit WHERE record_id = ? AND owner_id = ?').bind(id, identity)
          ]);
          return new Response(JSON.stringify({ deleted: true }), { headers: { 'Content-Type': 'application/json' } });
        }
      }

      const transMatch = path.match(/^\/api\/items\/([^/]+)\/transition$/);
      if (transMatch) {
        const id = transMatch[1];
        const body = await request.json();
        const newStatus = body.status;

        const record = await env.DB.prepare('SELECT * FROM s10_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });

        const allowed = BRIEF.transitions[record.status] || [];
        if (!allowed.includes(newStatus)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });

        const now = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare('UPDATE s10_records SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(newStatus, now, id, identity),
          env.DB.prepare('INSERT INTO s10_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, identity, `TRANSITION_${newStatus.toUpperCase()}`, now)
        ]);

        const updated = await env.DB.prepare('SELECT * FROM s10_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
      }

      const auditMatch = path.match(/^\/api\/items\/([^/]+)\/audit$/);
      if (auditMatch) {
        const id = auditMatch[1];
        const record = await env.DB.prepare('SELECT 1 FROM s10_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
        const { results } = await env.DB.prepare('SELECT * FROM s10_audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at ASC').bind(id, identity).all();
        return new Response(JSON.stringify({ events: results }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/summary') {
        const { results } = await env.DB.prepare('SELECT status, count(*) as count FROM s10_records WHERE owner_id = ? GROUP BY status').bind(identity).all();
        const total = await env.DB.prepare('SELECT count(*) as count FROM s10_records WHERE owner_id = ?').bind(identity).first();
        
        const byStatus = {};
        results.forEach(r => byStatus[r.status] = r.count);

        const numericTotals = {};
        for (const f of BRIEF.fields.filter(f => f.type === 'number')) {
          const res = await env.DB.prepare(`SELECT SUM(CAST(json_extract(data, '$.${f.key}') AS REAL)) as sum FROM s10_records WHERE owner_id = ?`).bind(identity).first();
          numericTotals[f.key] = res.sum || 0;
        }

        return new Response(JSON.stringify({ total: total.count, by_status: byStatus, numeric_totals: numericTotals }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/export.csv') {
        const { results } = await env.DB.prepare('SELECT * FROM s10_records WHERE owner_id = ?').bind(identity).all();
        if (results.length === 0) return new Response('', { status: 204 });

        const headers = ['id', 'title', 'status', ...BRIEF.fields.map(f => f.key)];
        const csvRows = [headers.join(',')];

        results.forEach(r => {
          const data = JSON.parse(r.data);
          const row = [r.id, r.title, r.status, ...BRIEF.fields.map(f => data[f.key])];
          csvRows.push(row.map(v => `"${String(v || '').replace(/"/g, '""')}"`).join(','));
        });

        return new Response(csvRows.join('\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8' } });
      }

      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    } catch (e) {
      return new Response(JSON.stringify({ error: 'Internal Server Error' }), { status: 500 });
    }
  }
};