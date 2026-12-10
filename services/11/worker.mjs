const BRIEF = {
  statuses: ['draft', 'review', 'published'],
  transitions: {
    draft: ['review'],
    review: ['published'],
    published: []
  },
  fields: [
    { key: 'slug', type: 'text', label: '문서주소', required: true },
    { key: 'body', type: 'text', label: '본문', required: true }
  ],
  unique_fields: ['slug']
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
      // GET /api/me
      if (path === '/api/me' && method === 'GET') {
        return new Response(JSON.stringify({ id: owner_id }), { headers: { 'Content-Type': 'application/json' } });
      }

      // GET /api/summary
      if (path === '/api/summary' && method === 'GET') {
        const { results: rows } = await env.DB.prepare('SELECT status, data FROM s11_records WHERE owner_id = ?').bind(owner_id).all();
        const by_status = {};
        const numeric_totals = {};
        rows.forEach(r => {
          by_status[r.status] = (by_status[r.status] || 0) + 1;
          const data = JSON.parse(r.data);
          for (const key in data) {
            if (typeof data[key] === 'number') {
              numeric_totals[key] = (numeric_totals[key] || 0) + data[key];
            }
          }
        });
        return new Response(JSON.stringify({ total: rows.length, by_status, numeric_totals }), { headers: { 'Content-Type': 'application/json' } });
      }

      // GET /api/export.csv
      if (path === '/api/export.csv' && method === 'GET') {
        const { results: rows } = await env.DB.prepare('SELECT * FROM s11_records WHERE owner_id = ?').bind(owner_id).all();
        const headers = ['id', 'title', 'status', ...BRIEF.fields.map(f => f.key)];
        const csvRows = [headers.join(',')];
        
        rows.forEach(r => {
          const data = JSON.parse(r.data);
          const row = [r.id, r.title, r.status, ...BRIEF.fields.map(f => data[f.key])].map(v => `"${(v || '').toString().replace(/"/g, '""')}"`);
          csvRows.push(row.join(','));
        });
        return new Response(csvRows.join('\n'), { headers: { 'Content-Type': 'text/csv' } });
      }

      // GET /api/items (list)
      if (path === '/api/items' && method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 50);
        const offset = parseInt(url.searchParams.get('offset') || '0');

        let sql = 'SELECT * FROM s11_records WHERE owner_id = ?';
        const params = [owner_id];

        if (q) {
          sql += ' AND (title LIKE ? OR data LIKE ?)';
          params.push(`%${q}%`, `%${q}%`);
        }
        if (status) {
          sql += ' AND status = ?';
          params.push(status);
        }

        let totalSql = 'SELECT count(*) as count FROM s11_records WHERE owner_id = ?';
        const totalParams = [owner_id];
        if (q) {
          totalSql += ' AND (title LIKE ? OR data LIKE ?)';
          totalParams.push(`%${q}%`, `%${q}%`);
        }
        if (status) {
          totalSql += ' AND status = ?';
          totalParams.push(status);
        }
        const totalRes = await env.DB.prepare(totalSql).bind(...totalParams).first();
        const total = totalRes ? totalRes.count : 0;

        sql += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
        params.push(limit, offset);

        const { results: rows } = await env.DB.prepare(sql).bind(...params).all();
        const items = (rows || []).map(r => ({ ...r, data: JSON.parse(r.data) }));
        return new Response(JSON.stringify({ items, total }), { headers: { 'Content-Type': 'application/json' } });
      }

      // POST /api/items (create)
      if (path === '/api/items' && method === 'POST') {
        const { title, data } = await request.json();
        if (!title || title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Invalid title' }), { status: 400 });
        
        for (const f of BRIEF.fields) {
          if (f.required && !data[f.key]) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
        }

        for (const uf of BRIEF.unique_fields) {
          const existing = await env.DB.prepare('SELECT id FROM s11_records WHERE owner_id = ? AND JSON_EXTRACT(data, ?) = ?').bind(owner_id, `$.${uf}`, data[uf]).first();
          if (existing) return new Response(JSON.stringify({ error: 'Duplicate unique field' }), { status: 409 });
        }

        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const status = BRIEF.statuses[0];
        const record = { id, owner_id, title, status, data: JSON.stringify(data), created_at: now, updated_at: now };

        await env.DB.batch([
          env.DB.prepare('INSERT INTO s11_records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(record.id, record.owner_id, record.title, record.status, record.data, record.created_at, record.updated_at),
          env.DB.prepare('INSERT INTO s11_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, owner_id, 'CREATE', now)
        ]);

        return new Response(JSON.stringify({ item: { id, owner_id, title, status, data, created_at: now, updated_at: now } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      // Handle /api/items/:id routes
      const itemMatch = path.match(/^\/api\/items\/([^/]+)(.*)$/);
      if (itemMatch) {
        const id = itemMatch[1];
        const subPath = itemMatch[2];

        const existing = await env.DB.prepare('SELECT * FROM s11_records WHERE id = ? AND owner_id = ?').bind(id, owner_id).first();
        if (!existing) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });

        if (subPath === '/audit' && method === 'GET') {
          const { results: rows } = await env.DB.prepare('SELECT * FROM s11_audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC').bind(id, owner_id).all();
          return new Response(JSON.stringify({ events: rows || [] }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (subPath === '/transition' && method === 'POST') {
          const { status } = await request.json();
          const currentStatus = existing.status;
          const allowed = BRIEF.transitions[currentStatus] || [];
          if (!allowed.includes(status)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });

          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare('UPDATE s11_records SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(status, now, id, owner_id),
            env.DB.prepare('INSERT INTO s11_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, owner_id, `TRANSITION:${currentStatus}->${status}`, now)
          ]);

          const updated = await env.DB.prepare('SELECT * FROM s11_records WHERE id = ? AND owner_id = ?').bind(id, owner_id).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'GET') {
          return new Response(JSON.stringify({ item: { ...existing, data: JSON.parse(existing.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'PATCH') {
          const body = await request.json();
          if (body.status) return new Response(JSON.stringify({ error: 'Status cannot be changed via PATCH' }), { status: 400 });
          const { title, data: newData } = body;
          if (title && (title.length < 1 || title.length > 100)) return new Response(JSON.stringify({ error: 'Invalid title' }), { status: 400 });
          
          let currentData = JSON.parse(existing.data);
          if (newData) {
            const mergedData = { ...currentData, ...newData };
            for (const f of BRIEF.fields) {
              if (f.required && !mergedData[f.key]) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
            }
            for (const uf of BRIEF.unique_fields) {
              if (newData[uf] && newData[uf] !== currentData[uf]) {
                const dup = await env.DB.prepare('SELECT id FROM s11_records WHERE owner_id = ? AND JSON_EXTRACT(data, ?) = ? AND id != ?').bind(owner_id, `$.${uf}`, newData[uf], id).first();
                if (dup) return new Response(JSON.stringify({ error: 'Duplicate unique field' }), { status: 409 });
              }
            }
            currentData = mergedData;
          }

          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare('UPDATE s11_records SET title = ?, data = ?, updated_at = ? WHERE id = ?').bind(title || existing.title, JSON.stringify(currentData), now, id),
            env.DB.prepare('INSERT INTO s11_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, owner_id, 'UPDATE', now)
          ]);

          const updated = await env.DB.prepare('SELECT * FROM s11_records WHERE id = ? AND owner_id = ?').bind(id, owner_id).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'DELETE') {
          await env.DB.batch([
            env.DB.prepare('DELETE FROM s11_records WHERE id = ? AND owner_id = ?').bind(id, owner_id),
            env.DB.prepare('DELETE FROM s11_audit WHERE record_id = ? AND owner_id = ?').bind(id, owner_id)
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