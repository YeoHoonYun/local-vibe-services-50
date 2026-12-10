const BRIEF = {
  statuses: ['draft', 'open', 'completed'],
  transitions: {
    'draft': ['open'],
    'open': ['completed'],
    'completed': []
  },
  fields: [
    { key: 'location', type: 'text', label: '장소', required: true },
    { key: 'capacity', type: 'number', label: '정원', required: true, min: 1 }
  ]
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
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

      if (path === '/api/items' && method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 50);
        const offset = parseInt(url.searchParams.get('offset') || '0');

        let sql = 'SELECT * FROM s23_records WHERE owner_id = ?';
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
        const total = await env.DB.prepare('SELECT count(*) as count FROM s23_records WHERE owner_id = ?').bind(identity).first();

        return new Response(JSON.stringify({
          items: results.map(r => ({ ...r, data: JSON.parse(r.data) })),
          total: total.count
        }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/items' && method === 'POST') {
        const body = await request.json();
        const { title, data } = body;

        if (!title || title.length < 1 || title.length > 100) {
          return new Response(JSON.stringify({ error: 'Title must be 1-100 chars' }), { status: 400 });
        }

        if (!data || typeof data !== 'object') {
          return new Response(JSON.stringify({ error: 'Data object required' }), { status: 400 });
        }

        for (const f of BRIEF.fields) {
          const val = data[f.key];
          if (f.required && (val === undefined || val === '')) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
          if (f.type === 'number') {
            const num = Number(val);
            if (isNaN(num) || (f.min !== undefined && num < f.min)) return new Response(JSON.stringify({ error: `${f.label} must be a number >= ${f.min}` }), { status: 400 });
          }
        }

        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const status = BRIEF.statuses[0];
        const dataStr = JSON.stringify(data);

        await env.DB.batch([
          env.DB.prepare('INSERT INTO s23_records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, identity, title, status, dataStr, now, now),
          env.DB.prepare('INSERT INTO s23_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, identity, 'CREATE', now)
        ]);

        return new Response(JSON.stringify({ item: { id, owner_id: identity, title, status, data, created_at: now, updated_at: now } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      if (path.startsWith('/api/items/')) {
        const parts = path.split('/');
        const id = parts[3];

        if (path === `/api/items/${id}/audit` && method === 'GET') {
          const record = await env.DB.prepare('SELECT id FROM s23_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
          if (!record) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
          const { results } = await env.DB.prepare('SELECT * FROM s23_audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC').bind(id, identity).all();
          return new Response(JSON.stringify({ events: results }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (path === `/api/items/${id}/transition` && method === 'POST') {
          const { status } = await request.json();
          const record = await env.DB.prepare('SELECT status FROM s23_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
          if (!record) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });

          const allowed = BRIEF.transitions[record.status] || [];
          if (!allowed.includes(status)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });

          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare('UPDATE s23_records SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(status, now, id, identity),
            env.DB.prepare('INSERT INTO s23_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, identity, `TRANSITION_${status}`, now)
          ]);

          const updated = await env.DB.prepare('SELECT * FROM s23_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'GET') {
          const record = await env.DB.prepare('SELECT * FROM s23_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
          if (!record) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
          return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'PATCH') {
          const body = await request.json();
          if (body.status) return new Response(JSON.stringify({ error: 'Status cannot be changed via PATCH' }), { status: 400 });

          const record = await env.DB.prepare('SELECT * FROM s23_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
          if (!record) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });

          let title = body.title ?? record.title;
          if (title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Title length 1-100' }), { status: 400 });

          let data = { ...JSON.parse(record.data), ...body.data };
          for (const f of BRIEF.fields) {
            const val = data[f.key];
            if (f.required && (val === undefined || val === '')) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
            if (f.type === 'number') {
              const num = Number(val);
              if (isNaN(num) || (f.min !== undefined && num < f.min)) return new Response(JSON.stringify({ error: `${f.label} must be a number >= ${f.min}` }), { status: 400 });
            }
          }

          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare('UPDATE s23_records SET title = ?, data = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(title, JSON.stringify(data), now, id, identity),
            env.DB.prepare('INSERT INTO s23_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, identity, 'UPDATE', now)
          ]);

          return new Response(JSON.stringify({ item: { id, owner_id: identity, title, status: record.status, data, created_at: record.created_at, updated_at: now } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'DELETE') {
          const record = await env.DB.prepare('SELECT id FROM s23_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
          if (!record) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });

          await env.DB.batch([
            env.DB.prepare('DELETE FROM s23_records WHERE id = ? AND owner_id = ?').bind(id, identity),
            env.DB.prepare('DELETE FROM s23_audit WHERE record_id = ?').bind(id)
          ]);
          return new Response(JSON.stringify({ deleted: true }), { headers: { 'Content-Type': 'application/json' } });
        }
      }

      if (path === '/api/summary' && method === 'GET') {
        const { results: items } = await env.DB.prepare('SELECT status, data FROM s23_records WHERE owner_id = ?').bind(identity).all();
        const summary = { total: items.length, by_status: {}, numeric_totals: {} };
        
        items.forEach(r => {
          summary.by_status[r.status] = (summary.by_status[r.status] || 0) + 1;
          const data = JSON.parse(r.data);
          BRIEF.fields.filter(f => f.type === 'number').forEach(f => {
            summary.numeric_totals[f.key] = (summary.numeric_totals[f.key] || 0) + (Number(data[f.key]) || 0);
          });
        });
        return new Response(JSON.stringify(summary), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/export.csv' && method === 'GET') {
        const { results: items } = await env.DB.prepare('SELECT * FROM s23_records WHERE owner_id = ?').bind(identity).all();
        const fieldKeys = BRIEF.fields.map(f => f.key);
        const headers = ['id', 'title', 'status', ...fieldKeys];
        
        const csvRows = [headers.join(',')];
        items.forEach(r => {
          const data = JSON.parse(r.data);
          const row = [r.id, r.title, r.status, ...fieldKeys.map(k => data[k])].map(v => `"${String(v || '').replace(/"/g, '""')}"`);
          csvRows.push(row.join(','));
        });

        return new Response(csvRows.join('\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename=export.csv' } });
      }

      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    } catch (e) {
      return new Response(JSON.stringify({ error: 'Internal Server Error' }), { status: 500 });
    }
  }
};