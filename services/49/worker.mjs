const BRIEF = {
  statuses: ['queued', 'running', 'completed'],
  transitions: {
    'queued': ['running'],
    'running': ['completed'],
    'completed': []
  },
  fields: [
    { key: 'agent', type: 'text', label: '담당에이전트', required: true },
    { key: 'duration', type: 'number', label: '소요시간', required: true, min: 0 }
  ]
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace('/' + (url.pathname.split('/')[1] || ''), '').replace(/^\\/, '');
    const fullPath = url.pathname;

    if (fullPath === '/') {
      return new Response(env.UI_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }

    if (!fullPath.startsWith('/api/')) {
      return new Response('Not Found', { status: 404 });
    }

    const ownerId = request.headers.get('oai-authenticated-user-id');
    if (!ownerId) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });

    try {
      // GET /api/me
      if (fullPath === '/api/me') {
        return new Response(JSON.stringify({ id: ownerId }), { headers: { 'Content-Type': 'application/json' } });
      }

      // GET /api/summary
      if (fullPath === '/api/summary') {
        const { results: rows } = await env.DB.prepare('SELECT status, data FROM s49_records WHERE owner_id = ?').bind(ownerId).all();
        const summary = { total: rows.length, by_status: {}, numeric_totals: {} };
        rows.forEach(row => {
          summary.by_status[row.status] = (summary.by_status[row.status] || 0) + 1;
          const data = JSON.parse(row.data);
          BRIEF.fields.filter(f => f.type === 'number').forEach(f => {
            summary.numeric_totals[f.key] = (summary.numeric_totals[f.key] || 0) + Number(data[f.key] || 0);
          });
        });
        return new Response(JSON.stringify(summary), { headers: { 'Content-Type': 'application/json' } });
      }

      // GET /api/export.csv
      if (fullPath === '/api/export.csv') {
        const { results: rows } = await env.DB.prepare('SELECT * FROM s49_records WHERE owner_id = ?').bind(ownerId).all();
        const fieldKeys = BRIEF.fields.map(f => f.key);
        const headers = ['id', 'title', 'status', ...fieldKeys];
        const csvRows = [headers.join(',')];
        
        rows.forEach(row => {
          const data = JSON.parse(row.data);
          const values = [row.id, row.title, row.status, ...fieldKeys.map(k => data[k])];
          csvRows.push(values.map(v => `"${String(v || '').replace(/"/g, '""')}"`).join(','));
        });
        return new Response(csvRows.join('\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8' } });
      }

      // GET /api/items
      if (fullPath === '/api/items' && request.method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 50);
        const offset = parseInt(url.searchParams.get('offset') || '0');

        let sql = 'SELECT * FROM s49_records WHERE owner_id = ?';
        const params = [ownerId];
        if (q) { sql += ' AND (title LIKE ? OR data LIKE ?)'; params.push(`%${q}%`, `%${q}%`); }
        if (status) { sql += ' AND status = ?'; params.push(status); }
        
        const totalRes = await env.DB.prepare(`SELECT count(*) as count FROM s49_records WHERE owner_id = ?` + (q ? ' AND (title LIKE ? OR data LIKE ?)' : '') + (status ? ' AND status = ?' : '')).bind(ownerId, ...(q ? [`%${q}%`, `%${q}%`] : []), ...(status ? [status] : [])).first();
        
        sql += ` LIMIT ${limit} OFFSET ${offset}`;
        const { results: rows } = await env.DB.prepare(sql).bind(...params).all();
        
        return new Response(JSON.stringify({
          items: rows.map(r => ({ ...r, data: JSON.parse(r.data) })),
          total: totalRes.count
        }), { headers: { 'Content-Type': 'application/json' } });
      }

      // POST /api/items
      if (fullPath === '/api/items' && request.method === 'POST') {
        const body = await request.json();
        const { title, data } = body;
        if (!title || title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Invalid title' }), { status: 400 });
        
        const parsedData = {};
        for (const field of BRIEF.fields) {
          const val = data[field.key];
          if (field.required && (val === undefined || val === '')) return new Response(JSON.stringify({ error: `${field.label} is required` }), { status: 400 });
          if (field.type === 'number') {
            const num = Number(val);
            if (isNaN(num) || num < (field.min || 0)) return new Response(JSON.stringify({ error: `${field.label} must be a positive number` }), { status: 400 });
            parsedData[field.key] = num;
          } else {
            parsedData[field.key] = String(val);
          }
        }

        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const status = BRIEF.statuses[0];
        
        await env.DB.batch([
          env.DB.prepare('INSERT INTO s49_records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, ownerId, title, status, JSON.stringify(parsedData), now, now),
          env.DB.prepare('INSERT INTO s49_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, ownerId, 'created', now)
        ]);

        return new Response(JSON.stringify({ item: { id, owner_id: ownerId, title, status, data: parsedData, created_at: now, updated_at: now } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      // Dynamic routes /api/items/:id/...
      const itemMatch = fullPath.match(/^\/api\/items\/([^/]+)(.*)$/);
      if (itemMatch) {
        const id = itemMatch[1];
        const subPath = itemMatch[2];
        
        const record = await env.DB.prepare('SELECT * FROM s49_records WHERE id = ? AND owner_id = ?').bind(id, ownerId).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });

        if (subPath === '/audit' && request.method === 'GET') {
          const { results: rows } = await env.DB.prepare('SELECT * FROM s49_audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC').bind(id, ownerId).all();
          return new Response(JSON.stringify({ events: rows }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (subPath === '/transition' && request.method === 'POST') {
          const { status } = await request.json();
          const allowed = BRIEF.transitions[record.status] || [];
          if (!allowed.includes(status)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });
          
          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare('UPDATE s49_records SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(status, now, id, ownerId),
            env.DB.prepare('INSERT INTO s49_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, ownerId, `transition to ${status}`, now)
          ]);
          
          const updated = await env.DB.prepare('SELECT * FROM s49_records WHERE id = ? AND owner_id = ?').bind(id, ownerId).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (request.method === 'GET') {
          return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (request.method === 'PATCH') {
          const body = await request.json();
          if (body.status) return new Response(JSON.stringify({ error: 'Status cannot be changed via PATCH' }), { status: 400 });
          
          const currentData = JSON.parse(record.data);
          const newData = { ...currentData, ...body.data };
          const updatedTitle = body.title || record.title;
          
          if (updatedTitle.length < 1 || updatedTitle.length > 100) return new Response(JSON.stringify({ error: 'Invalid title' }), { status: 400 });
          
          for (const field of BRIEF.fields) {
            const val = newData[field.key];
            if (field.required && (val === undefined || val === '')) return new Response(JSON.stringify({ error: `${field.label} is required` }), { status: 400 });
            if (field.type === 'number') {
              const num = Number(val);
              if (isNaN(num) || num < (field.min || 0)) return new Response(JSON.stringify({ error: `${field.label} must be a positive number` }), { status: 400 });
              newData[field.key] = num;
            } else {
              newData[field.key] = String(val);
            }
          }

          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare('UPDATE s49_records SET title = ?, data = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(updatedTitle, JSON.stringify(newData), now, id, ownerId),
            env.DB.prepare('INSERT INTO s49_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, ownerId, 'updated', now)
          ]);

          const updated = await env.DB.prepare('SELECT * FROM s49_records WHERE id = ? AND owner_id = ?').bind(id, ownerId).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (request.method === 'DELETE') {
          await env.DB.batch([
            env.DB.prepare('DELETE FROM s49_records WHERE id = ? AND owner_id = ?').bind(id, ownerId),
            env.DB.prepare('DELETE FROM s49_audit WHERE record_id = ? AND owner_id = ?').bind(id, ownerId)
          ]);
          return new Response(JSON.stringify({ deleted: true }), { headers: { 'Content-Type': 'application/json' } });
        }
      }

      return new Response('Not Found', { status: 404 });
    } catch (e) {
      return new Response(JSON.stringify({ error: 'Internal Server Error' }), { status: 500 });
    }
  }
};