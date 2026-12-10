const BRIEF = {
  statuses: ['draft', 'reviewed', 'published'],
  transitions: {
    draft: ['reviewed'],
    reviewed: ['published'],
    published: []
  },
  fields: [
    { key: 'endpoint', type: 'url', label: 'API주소', required: true },
    { key: 'method', type: 'text', label: 'HTTP메서드', required: true }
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

    if (!identity) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
    }

    try {
      if (path === '/api/me') {
        return new Response(JSON.stringify({ id: identity }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/summary') {
        const { results } = await env.DB.prepare('SELECT status, data FROM s45_records WHERE owner_id = ?').bind(identity).all();
        const summary = { total: results.length, by_status: {}, numeric_totals: {} };
        results.forEach(row => {
          summary.by_status[row.status] = (summary.by_status[row.status] || 0) + 1;
          const data = JSON.parse(row.data);
          for (const key in data) {
            if (typeof data[key] === 'number') {
              summary.numeric_totals[key] = (summary.numeric_totals[key] || 0) + data[key];
            }
          }
        });
        return new Response(JSON.stringify(summary), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/export.csv') {
        const { results } = await env.DB.prepare('SELECT * FROM s45_records WHERE owner_id = ?').bind(identity).all();
        if (results.length === 0) return new Response('id,title,status', { headers: { 'Content-Type': 'text/csv' } });
        const keys = BRIEF.fields.map(f => f.key);
        const header = ['id', 'title', 'status', ...keys].join(',');
        const rows = results.map(r => {
          const d = JSON.parse(r.data);
          const vals = [r.id, r.title, r.status, ...keys.map(k => d[k])].map(v => `"${String(v || '').replace(/"/g, '""')}"`);
          return vals.join(',');
        });
        return new Response([header, ...rows].join('\n'), { headers: { 'Content-Type': 'text/csv' } });
      }

      if (path === '/api/items' && request.method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 50);
        const offset = parseInt(url.searchParams.get('offset') || '0');

        let sql = 'SELECT * FROM s45_records WHERE owner_id = ?';
        const params = [identity];
        if (q) {
          sql += ' AND (title LIKE ? OR data LIKE ?)';
          params.push(`%${q}%`, `%${q}%`);
        }
        if (status) {
          sql += ' AND status = ?';
          params.push(status);
        }
        
        let countSql = 'SELECT count(*) as total FROM s45_records WHERE owner_id = ?';
        const countParams = [identity];
        if (q) {
          countSql += ' AND (title LIKE ? OR data LIKE ?)';
          countParams.push(`%${q}%`, `%${q}%`);
        }
        if (status) {
          countSql += ' AND status = ?';
          countParams.push(status);
        }
        const countRes = await env.DB.prepare(countSql).bind(...countParams).first();
        
        sql += ' LIMIT ? OFFSET ?';
        params.push(limit, offset);
        const { results } = await env.DB.prepare(sql).bind(...params).all();
        
        return new Response(JSON.stringify({
          items: results.map(r => ({ ...r, data: JSON.parse(r.data) })),
          total: countRes.total
        }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/items' && request.method === 'POST') {
        const { title, data } = await request.json();
        if (!title || title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Invalid title' }), { status: 400 });
        
        const parsedData = {};
        for (const field of BRIEF.fields) {
          const val = data[field.key];
          if (field.required && (val === undefined || val === null || val === '')) return new Response(JSON.stringify({ error: `${field.label} is required` }), { status: 400 });
          if (field.type === 'url') {
            try {
              const u = new URL(val);
              if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error();
            } catch (e) { return new Response(JSON.stringify({ error: 'Invalid URL' }), { status: 400 }); }
          }
          parsedData[field.key] = val;
        }

        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const status = BRIEF.statuses[0];
        
        await env.DB.batch([
          env.DB.prepare('INSERT INTO s45_records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, identity, title, status, JSON.stringify(parsedData), now, now),
          env.DB.prepare('INSERT INTO s45_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, identity, 'CREATE', now)
        ]);

        return new Response(JSON.stringify({ item: { id, owner_id: identity, title, status, data: parsedData, created_at: now, updated_at: now } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      const idMatch = path.match(/^\/api\/items\/([^/]+)(.*)$/);
      if (idMatch) {
        const id = idMatch[1];
        const subPath = idMatch[2];
        const record = await env.DB.prepare('SELECT * FROM s45_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });

        if (subPath === '/audit' && request.method === 'GET') {
          const { results } = await env.DB.prepare('SELECT * FROM s45_audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC').bind(id, identity).all();
          return new Response(JSON.stringify({ events: results }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (subPath === '/transition' && request.method === 'POST') {
          const { status } = await request.json();
          const allowed = BRIEF.transitions[record.status] || [];
          if (!allowed.includes(status)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });
          
          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare('UPDATE s45_records SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(status, now, id, identity),
            env.DB.prepare('INSERT INTO s45_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, identity, `TRANSITION_TO_${status.toUpperCase()}`, now)
          ]);
          
          const updated = await env.DB.prepare('SELECT * FROM s45_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (request.method === 'GET') {
          return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (request.method === 'PATCH') {
          const body = await request.json();
          if (body.status) return new Response(JSON.stringify({ error: 'Direct status change forbidden' }), { status: 400 });
          const { title, data } = body;
          
          const newTitle = title || record.title;
          if (newTitle.length < 1 || newTitle.length > 100) return new Response(JSON.stringify({ error: 'Invalid title' }), { status: 400 });
          
          const currentData = JSON.parse(record.data);
          const mergedData = { ...currentData, ...data };
          
          for (const field of BRIEF.fields) {
            const val = mergedData[field.key];
            if (field.required && (val === undefined || val === null || val === '')) return new Response(JSON.stringify({ error: `${field.label} is required` }), { status: 400 });
            if (field.type === 'url') {
              try {
                const u = new URL(val);
                if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error();
              } catch (e) { return new Response(JSON.stringify({ error: 'Invalid URL' }), { status: 400 }); }
            }
          }

          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare('UPDATE s45_records SET title = ?, data = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(newTitle, JSON.stringify(mergedData), now, id, identity),
            env.DB.prepare('INSERT INTO s45_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, identity, 'UPDATE', now)
          ]);

          const updated = await env.DB.prepare('SELECT * FROM s45_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (request.method === 'DELETE') {
          await env.DB.batch([
            env.DB.prepare('DELETE FROM s45_records WHERE id = ? AND owner_id = ?').bind(id, identity),
            env.DB.prepare('DELETE FROM s45_audit WHERE record_id = ? AND owner_id = ?').bind(id, identity)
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