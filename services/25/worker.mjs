const BRIEF = {
  statuses: ['requested', 'approved', 'returned'],
  transitions: {
    'requested': ['approved'],
    'approved': ['returned'],
    'returned': []
  },
  fields: [
    { key: 'equipment', type: 'text', label: '장비명', required: true },
    { key: 'quantity', type: 'number', label: '대여수량', required: true, min: 1 }
  ]
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const userId = request.headers.get('oai-authenticated-user-id');

    if (path === '/') {
      return new Response(env.UI_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }

    if (!userId) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
    }

    try {
      if (path === '/api/me') {
        return new Response(JSON.stringify({ id: userId }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/summary') {
        const records = await env.DB.prepare('SELECT status, data FROM s25_records WHERE owner_id = ?').bind(userId).all();
        const summary = { total: records.results.length, by_status: {}, numeric_totals: {} };
        records.results.forEach(r => {
          summary.by_status[r.status] = (summary.by_status[r.status] || 0) + 1;
          const data = JSON.parse(r.data);
          BRIEF.fields.filter(f => f.type === 'number').forEach(f => {
            summary.numeric_totals[f.key] = (summary.numeric_totals[f.key] || 0) + (Number(data[f.key]) || 0);
          });
        });
        return new Response(JSON.stringify(summary), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/export.csv') {
        const records = await env.DB.prepare('SELECT * FROM s25_records WHERE owner_id = ?').bind(userId).all();
        const rows = records.results;
        if (rows.length === 0) return new Response('id,title,status', { headers: { 'Content-Type': 'text/csv' } });
        
        const dataKeys = BRIEF.fields.map(f => f.key);
        const header = ['id', 'title', 'status', ...dataKeys].join(',');
        const csv = rows.map(r => {
          const d = JSON.parse(r.data);
          const vals = [r.id, r.title, r.status, ...dataKeys.map(k => d[k])];
          return vals.map(v => `"${(v || '').toString().replace(/"/g, '""')}"`).join(',');
        }).join('\n');
        
        return new Response(header + '\n' + csv, { headers: { 'Content-Type': 'text/csv' } });
      }

      if (path === '/api/items' && method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 50);
        const offset = parseInt(url.searchParams.get('offset') || '0');

        let sql = 'SELECT * FROM s25_records WHERE owner_id = ?';
        const params = [userId];
        if (q) { sql += ' AND (title LIKE ? OR data LIKE ?)'; params.push(`%${q}%`, `%${q}%`); }
        if (status) { sql += ' AND status = ?'; params.push(status); }
        
        const totalRes = await env.DB.prepare(`SELECT COUNT(*) as count FROM s25_records WHERE owner_id = ? ${q ? 'AND (title LIKE ? OR data LIKE ?)' : ''} ${status ? 'AND status = ?' : ''}`).bind(...(params.slice(0, q ? 3 : 1).concat(status ? [status] : []))).first();
        
        sql += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
        params.push(limit, offset);
        
        const items = await env.DB.prepare(sql).bind(...params).all();
        return new Response(JSON.stringify({
          items: items.results.map(r => ({ ...r, data: JSON.parse(r.data) })),
          total: totalRes.count
        }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/items' && method === 'POST') {
        const body = await request.json();
        const { title, data } = body;
        if (!title || title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Invalid title' }), { status: 400 });
        
        for (const f of BRIEF.fields) {
          const val = data[f.key];
          if (f.required && (val === undefined || val === '')) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
          if (f.type === 'number' && (isNaN(val) || val < (f.min || -Infinity))) return new Response(JSON.stringify({ error: `${f.label} must be a number >= ${f.min}` }), { status: 400 });
        }

        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const status = BRIEF.statuses[0];
        const dataStr = JSON.stringify(data);

        await env.DB.batch([
          env.DB.prepare('INSERT INTO s25_records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, userId, title, status, dataStr, now, now),
          env.DB.prepare('INSERT INTO s25_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, userId, 'created', now)
        ]);

        return new Response(JSON.stringify({ item: { id, owner_id: userId, title, status, data, created_at: now, updated_at: now } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      const idMatch = path.match(/^\/api\/items\/([^/]+)$/);
      const auditMatch = path.match(/^\/api\/items\/([^/]+)\/audit$/);
      const transMatch = path.match(/^\/api\/items\/([^/]+)\/transition$/);

      if (auditMatch) {
        const id = auditMatch[1];
        const record = await env.DB.prepare('SELECT 1 FROM s25_records WHERE id = ? AND owner_id = ?').bind(id, userId).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
        const events = await env.DB.prepare('SELECT * FROM s25_audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC').bind(id, userId).all();
        return new Response(JSON.stringify({ events: events.results }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (transMatch && method === 'POST') {
        const id = transMatch[1];
        const { status } = await request.json();
        const current = await env.DB.prepare('SELECT status FROM s25_records WHERE id = ? AND owner_id = ?').bind(id, userId).first();
        if (!current) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
        
        if (!BRIEF.transitions[current.status]?.includes(status)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });

        const now = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare('UPDATE s25_records SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(status, now, id, userId),
          env.DB.prepare('INSERT INTO s25_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, userId, `transition to ${status}`, now)
        ]);

        const updated = await env.DB.prepare('SELECT * FROM s25_records WHERE id = ? AND owner_id = ?').bind(id, userId).first();
        return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (idMatch) {
        const id = idMatch[1];
        if (method === 'GET') {
          const item = await env.DB.prepare('SELECT * FROM s25_records WHERE id = ? AND owner_id = ?').bind(id, userId).first();
          if (!item) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
          return new Response(JSON.stringify({ item: { ...item, data: JSON.parse(item.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }
        if (method === 'PATCH') {
          const body = await request.json();
          if (body.status) return new Response(JSON.stringify({ error: 'Status cannot be changed via PATCH' }), { status: 400 });
          const { title, data } = body;
          const current = await env.DB.prepare('SELECT * FROM s25_records WHERE id = ? AND owner_id = ?').bind(id, userId).first();
          if (!current) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
          
          const updatedTitle = title || current.title;
          const updatedData = { ...JSON.parse(current.data), ...data };
          
          if (updatedTitle.length < 1 || updatedTitle.length > 100) return new Response(JSON.stringify({ error: 'Invalid title' }), { status: 400 });
          for (const f of BRIEF.fields) {
            const val = updatedData[f.key];
            if (f.required && (val === undefined || val === '')) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
            if (f.type === 'number' && (isNaN(val) || val < (f.min || -Infinity))) return new Response(JSON.stringify({ error: `${f.label} must be a number >= ${f.min}` }), { status: 400 });
          }

          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare('UPDATE s25_records SET title = ?, data = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(updatedTitle, JSON.stringify(updatedData), now, id, userId),
            env.DB.prepare('INSERT INTO s25_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, userId, 'edited', now)
          ]);

          const result = await env.DB.prepare('SELECT * FROM s25_records WHERE id = ? AND owner_id = ?').bind(id, userId).first();
          return new Response(JSON.stringify({ item: { ...result, data: JSON.parse(result.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }
        if (method === 'DELETE') {
          const item = await env.DB.prepare('SELECT 1 FROM s25_records WHERE id = ? AND owner_id = ?').bind(id, userId).first();
          if (!item) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
          await env.DB.prepare('DELETE FROM s25_records WHERE id = ? AND owner_id = ?').bind(id, userId).run();
          await env.DB.prepare('DELETE FROM s25_audit WHERE record_id = ? AND owner_id = ?').bind(id, userId).run();
          return new Response(JSON.stringify({ deleted: true }), { headers: { 'Content-Type': 'application/json' } });
        }
      }

      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    } catch (e) {
      return new Response(JSON.stringify({ error: 'Internal Server Error' }), { status: 500 });
    }
  }
};