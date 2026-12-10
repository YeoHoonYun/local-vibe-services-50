const BRIEF = {
  statuses: ['idea', 'writing', 'published'],
  transitions: {
    idea: ['writing'],
    writing: ['published'],
    published: []
  },
  fields: [
    { key: 'channel', type: 'text', label: '발행채널', required: true },
    { key: 'publish_date', type: 'date', label: '발행일', required: true }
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
        const results = await env.DB.prepare('SELECT status, COUNT(*) as count FROM s13_records WHERE owner_id = ? GROUP BY status').bind(identity).all();
        const total = await env.DB.prepare('SELECT COUNT(*) as count FROM s13_records WHERE owner_id = ?').bind(identity).first();
        const by_status = {};
        results.results.forEach(r => by_status[r.status] = r.count);
        return new Response(JSON.stringify({ total: total.count, by_status, numeric_totals: {} }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/export.csv') {
        const records = await env.DB.prepare('SELECT * FROM s13_records WHERE owner_id = ?').bind(identity).all();
        const rows = records.results;
        if (rows.length === 0) return new Response('id,title,status,channel,publish_date', { headers: { 'Content-Type': 'text/csv' } });
        
        const headers = ['id', 'title', 'status', ...BRIEF.fields.map(f => f.key)];
        const csvContent = [headers.join(',')];
        
        rows.forEach(r => {
          const data = JSON.parse(r.data);
          const row = [r.id, r.title, r.status, ...BRIEF.fields.map(f => data[f.key])];
          csvContent.push(row.map(v => `"${(v || '').toString().replace(/"/g, '""')}"`).join(','));
        });
        return new Response(csvContent.join('\n'), { headers: { 'Content-Type': 'text/csv' } });
      }

      if (path === '/api/items' && request.method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 50);
        const offset = parseInt(url.searchParams.get('offset') || '0');

        let sql = 'SELECT * FROM s13_records WHERE owner_id = ?';
        const params = [identity];
        if (q) { sql += ' AND (title LIKE ? OR data LIKE ?)'; params.push(`%${q}%`, `%${q}%`); }
        if (status) { sql += ' AND status = ?'; params.push(status); }
        
        const totalRes = await env.DB.prepare('SELECT COUNT(*) as count FROM s13_records WHERE owner_id = ?' + (q ? ' AND (title LIKE ? OR data LIKE ?)' : '') + (status ? ' AND status = ?' : '')).bind(...(q ? [identity, `%${q}%`, `%${q}%`, ...(status ? [status] : [])] : [identity, ...(status ? [status] : [])])).first();
        
        sql += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
        params.push(limit, offset);
        
        const itemsRes = await env.DB.prepare(sql).bind(...params).all();
        const items = itemsRes.results.map(r => ({ ...r, data: JSON.parse(r.data) }));
        return new Response(JSON.stringify({ items, total: totalRes.count }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/items' && request.method === 'POST') {
        const body = await request.json();
        const { title, data } = body;
        if (!title || title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Invalid title' }), { status: 400 });
        
        for (const f of BRIEF.fields) {
          if (f.required && !data[f.key]) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
          if (f.type === 'date' && isNaN(Date.parse(data[f.key]))) return new Response(JSON.stringify({ error: 'Invalid date' }), { status: 400 });
        }

        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const status = BRIEF.statuses[0];
        const dataStr = JSON.stringify(data);

        await env.DB.batch([
          env.DB.prepare('INSERT INTO s13_records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, identity, title, status, dataStr, now, now),
          env.DB.prepare('INSERT INTO s13_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, identity, 'created', now)
        ]);

        return new Response(JSON.stringify({ item: { id, owner_id: identity, title, status, data, created_at: now, updated_at: now } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      const itemMatch = path.match(/^\/api\/items\/([^/]+)$/);
      if (itemMatch) {
        const id = itemMatch[1];
        const record = await env.DB.prepare('SELECT * FROM s13_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });

        if (request.method === 'GET') {
          return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (request.method === 'PATCH') {
          const body = await request.json();
          if (body.status) return new Response(JSON.stringify({ error: 'Direct status change forbidden' }), { status: 400 });
          
          const title = body.title || record.title;
          if (title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Invalid title' }), { status: 400 });
          
          const data = { ...JSON.parse(record.data), ...body.data };
          for (const f of BRIEF.fields) {
            if (f.required && !data[f.key]) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
            if (f.type === 'date' && isNaN(Date.parse(data[f.key]))) return new Response(JSON.stringify({ error: 'Invalid date' }), { status: 400 });
          }

          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare('UPDATE s13_records SET title = ?, data = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(title, JSON.stringify(data), now, id, identity),
            env.DB.prepare('INSERT INTO s13_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, identity, 'edited', now)
          ]);

          return new Response(JSON.stringify({ item: { id, owner_id: identity, title, status: record.status, data, created_at: record.created_at, updated_at: now } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (request.method === 'DELETE') {
          await env.DB.prepare('DELETE FROM s13_records WHERE id = ? AND owner_id = ?').bind(id, identity).run();
          await env.DB.prepare('DELETE FROM s13_audit WHERE record_id = ?').bind(id).run();
          return new Response(JSON.stringify({ deleted: true }), { headers: { 'Content-Type': 'application/json' } });
        }
      }

      const transitionMatch = path.match(/^\/api\/items\/([^/]+)\/transition$/);
      if (transitionMatch) {
        const id = transitionMatch[1];
        const body = await request.json();
        const { status: newStatus } = body;
        
        const record = await env.DB.prepare('SELECT * FROM s13_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });

        const allowed = BRIEF.transitions[record.status] || [];
        if (!allowed.includes(newStatus)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });

        const now = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare('UPDATE s13_records SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(newStatus, now, id, identity),
          env.DB.prepare('INSERT INTO s13_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, identity, `transition_to_${newStatus}`, now)
        ]);

        const updated = await env.DB.prepare('SELECT * FROM s13_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
      }

      const auditMatch = path.match(/^\/api\/items\/([^/]+)\/audit$/);
      if (auditMatch) {
        const id = auditMatch[1];
        const record = await env.DB.prepare('SELECT 1 FROM s13_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
        const events = await env.DB.prepare('SELECT * FROM s13_audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC').bind(id, identity).all();
        return new Response(JSON.stringify({ events: events.results }), { headers: { 'Content-Type': 'application/json' } });
      }

      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    } catch (e) {
      return new Response(JSON.stringify({ error: 'Internal Server Error' }), { status: 500 });
    }
  }
};