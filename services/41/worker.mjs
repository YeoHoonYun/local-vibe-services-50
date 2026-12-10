const BRIEF = {
  statuses: ['new', 'reviewed', 'archived'],
  transitions: {
    'new': ['reviewed'],
    'reviewed': ['archived'],
    'archived': []
  },
  fields: [
    { key: 'url', type: 'url', label: '북마크주소', required: true },
    { key: 'tags', type: 'text', label: '태그', required: true }
  ]
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const ownerId = request.headers.get('oai-authenticated-user-id');

    if (path === '/') {
      return new Response(env.UI_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }

    if (!ownerId) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });

    try {
      if (path === '/api/me') {
        return new Response(JSON.stringify({ id: ownerId }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/summary') {
        const stats = await env.DB.prepare('SELECT status, count(*) as count FROM s41_records WHERE owner_id = ? GROUP BY status').bind(ownerId).all();
        const total = await env.DB.prepare('SELECT count(*) as count FROM s41_records WHERE owner_id = ?').bind(ownerId).first();
        const records = await env.DB.prepare('SELECT data FROM s41_records WHERE owner_id = ?').bind(ownerId).all();
        const byStatus = {};
        stats.results.forEach(r => byStatus[r.status] = r.count);
        const numeric_totals = {};
        BRIEF.fields.filter(f => f.type === 'number').forEach(f => {
          numeric_totals[f.key] = records.results.reduce((sum, r) => sum + (Number(JSON.parse(r.data)[f.key]) || 0), 0);
        });
        return new Response(JSON.stringify({ total: total.count, by_status: byStatus, numeric_totals }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/export.csv') {
        const records = await env.DB.prepare('SELECT * FROM s41_records WHERE owner_id = ?').bind(ownerId).all();
        const rows = records.results;
        if (rows.length === 0) return new Response('id,title,status,url,tags', { headers: { 'Content-Type': 'text/csv' } });
        const headers = ['id', 'title', 'status', ...BRIEF.fields.map(f => f.key)];
        const csv = [headers.join(','), ...rows.map(r => {
          const d = JSON.parse(r.data);
          return [r.id, r.title, r.status, ...BRIEF.fields.map(f => `"${(d[f.key] || '').replace(/"/g, '""')}"`)].join(',');
        })].join('\n');
        return new Response(csv, { headers: { 'Content-Type': 'text/csv' } });
      }

      if (path === '/api/items' && method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 50);
        const offset = parseInt(url.searchParams.get('offset') || '0');

        let sql = 'SELECT * FROM s41_records WHERE owner_id = ?';
        const params = [ownerId];
        if (q) { sql += ' AND (title LIKE ? OR data LIKE ?)'; params.push(`%${q}%`, `%${q}%`); }
        if (status) { sql += ' AND status = ?'; params.push(status); }
        sql += ' LIMIT ? OFFSET ?';
        params.push(limit, offset);

        const items = await env.DB.prepare(sql).bind(...params).all();
        const total = await env.DB.prepare('SELECT count(*) as count FROM s41_records WHERE owner_id = ?').bind(ownerId).first();
        
        return new Response(JSON.stringify({
          items: items.results.map(r => ({ id: r.id, owner_id: r.owner_id, title: r.title, status: r.status, data: JSON.parse(r.data), created_at: r.created_at, updated_at: r.updated_at })),
          total: total.count
        }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/items' && method === 'POST') {
        const body = await request.json();
        const { title, data } = body;
        if (!title || title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Invalid title' }), { status: 400 });
        if (!data) return new Response(JSON.stringify({ error: 'Data required' }), { status: 400 });

        for (const f of BRIEF.fields) {
          const val = data[f.key];
          if (f.required && !val) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
          if (f.type === 'url' && val) {
            try {
              const u = new URL(val);
              if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error();
            } catch { return new Response(JSON.stringify({ error: 'Invalid URL' }), { status: 400 }); }
          }
        }

        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const status = BRIEF.statuses[0];
        const recordData = JSON.stringify(data);

        await env.DB.batch([
          env.DB.prepare('INSERT INTO s41_records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, ownerId, title, status, recordData, now, now),
          env.DB.prepare('INSERT INTO s41_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, ownerId, 'created', now)
        ]);

        const created = { id, owner_id: ownerId, title, status, data, created_at: now, updated_at: now };
        return new Response(JSON.stringify({ item: created }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      const idMatch = path.match(/^\/api\/items\/([^/]+)(.*)$/);
      if (idMatch) {
        const id = idMatch[1];
        const subPath = idMatch[2];
        const existing = await env.DB.prepare('SELECT * FROM s41_records WHERE id = ? AND owner_id = ?').bind(id, ownerId).first();
        if (!existing) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });

        if (subPath === '/audit' && method === 'GET') {
          const audits = await env.DB.prepare('SELECT * FROM s41_audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC').bind(id, ownerId).all();
          return new Response(JSON.stringify({ events: audits.results }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (subPath === '/transition' && method === 'POST') {
          const { status } = await request.json();
          const currentStatus = existing.status;
          if (!BRIEF.transitions[currentStatus]?.includes(status)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });
          
          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare('UPDATE s41_records SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(status, now, id, ownerId),
            env.DB.prepare('INSERT INTO s41_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, ownerId, `transition to ${status}`, now)
          ]);
          const updated = await env.DB.prepare('SELECT * FROM s41_records WHERE id = ? AND owner_id = ?').bind(id, ownerId).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'GET') {
          return new Response(JSON.stringify({ item: { ...existing, data: JSON.parse(existing.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'PATCH') {
          const body = await request.json();
          if (body.status) return new Response(JSON.stringify({ error: 'Direct status change forbidden' }), { status: 400 });
          
          const title = body.title || existing.title;
          if (title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Invalid title' }), { status: 400 });
          
          const data = { ...JSON.parse(existing.data), ...body.data };
          for (const f of BRIEF.fields) {
            const val = data[f.key];
            if (f.required && !val) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
            if (f.type === 'url' && val) {
              try {
                const u = new URL(val);
                if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error();
              } catch { return new Response(JSON.stringify({ error: 'Invalid URL' }), { status: 400 }); }
            }
          }

          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare('UPDATE s41_records SET title = ?, data = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(title, JSON.stringify(data), now, id, ownerId),
            env.DB.prepare('INSERT INTO s41_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, ownerId, 'updated', now)
          ]);
          const updated = await env.DB.prepare('SELECT * FROM s41_records WHERE id = ? AND owner_id = ?').bind(id, ownerId).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'DELETE') {
          await env.DB.batch([
            env.DB.prepare('DELETE FROM s41_records WHERE id = ? AND owner_id = ?').bind(id, ownerId),
            env.DB.prepare('DELETE FROM s41_audit WHERE record_id = ? AND owner_id = ?').bind(id, ownerId)
          ]);
          return new Response(JSON.stringify({ deleted: true }), { headers: { 'Content-Type': 'application/json' } });
        }
      }

      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    } catch (e) {
      return new Response(JSON.stringify({ error: 'Internal Server Error' }), { status: 500 });
    }
  }
};