const BRIEF = {
  statuses: ['draft', 'ordered', 'received'],
  transitions: {
    draft: ['ordered'],
    ordered: ['received'],
    received: []
  },
  fields: [
    { key: 'supplier', type: 'text', label: '공급사', required: true },
    { key: 'amount', type: 'number', label: '발주금액', required: true, min: 0 }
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

      if (path === '/api/summary') {
        const rows = await env.DB.prepare('SELECT status, data FROM s18_records WHERE owner_id = ?').bind(identity).all();
        const summary = { total: rows.results.length, by_status: {}, numeric_totals: { amount: 0 } };
        rows.results.forEach(row => {
          summary.by_status[row.status] = (summary.by_status[row.status] || 0) + 1;
          const data = JSON.parse(row.data);
          if (typeof data.amount === 'number') summary.numeric_totals.amount += data.amount;
        });
        return new Response(JSON.stringify(summary), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/export.csv') {
        const rows = await env.DB.prepare('SELECT * FROM s18_records WHERE owner_id = ?').bind(identity).all();
        const dataRows = rows.results.map(r => JSON.parse(r.data));
        const keys = BRIEF.fields.map(f => f.key);
        const header = ['id', 'title', 'status', ...keys].join(',');
        const csv = rows.results.map(r => {
          const d = JSON.parse(r.data);
          const vals = [r.id, r.title, r.status, ...keys.map(k => d[k])].map(v => `"${String(v || '').replace(/"/g, '""')}"`);
          return vals.join(',');
        }).join('\n');
        return new Response(header + '\n' + csv, { headers: { 'Content-Type': 'text/csv; charset=utf-8' } });
      }

      if (path === '/api/items' && method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 50);
        const offset = parseInt(url.searchParams.get('offset') || '0');

        let sql = 'SELECT * FROM s18_records WHERE owner_id = ?';
        const params = [identity];
        if (q) { sql += ' AND (title LIKE ? OR data LIKE ?)'; params.push(`%${q}%`, `%${q}%`); }
        if (status) { sql += ' AND status = ?'; params.push(status); }
        
        const totalRes = await env.DB.prepare(`SELECT COUNT(*) as count FROM s18_records WHERE owner_id = ?${q ? ' AND (title LIKE ? OR data LIKE ?)' : ''}${status ? ' AND status = ?' : ''}`).bind(...params).first();
        const itemsRes = await env.DB.prepare(`${sql} LIMIT ? OFFSET ?`).bind(...params, limit, offset).all();

        return new Response(JSON.stringify({
          items: itemsRes.results.map(r => ({ ...r, data: JSON.parse(r.data) })),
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
          if (f.type === 'number' && isNaN(val)) return new Response(JSON.stringify({ error: `${f.label} must be a number` }), { status: 400 });
          if (f.type === 'number' && f.min !== undefined && val < f.min) return new Response(JSON.stringify({ error: `${f.label} too low` }), { status: 400 });
        }

        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const status = BRIEF.statuses[0];
        
        await env.DB.batch([
          env.DB.prepare('INSERT INTO s18_records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, identity, title, status, JSON.stringify(data), now, now),
          env.DB.prepare('INSERT INTO s18_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, identity, 'created', now)
        ]);

        return new Response(JSON.stringify({ item: { id, owner_id: identity, title, status, data, created_at: now, updated_at: now } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      const idMatch = path.match(/^\/api\/items\/([^/]+)$/);
      if (idMatch) {
        const id = idMatch[1];
        const record = await env.DB.prepare('SELECT * FROM s18_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });

        if (method === 'GET') {
          return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'PATCH') {
          const body = await request.json();
          if (body.status) return new Response(JSON.stringify({ error: 'Direct status change forbidden' }), { status: 400 });
          
          const updatedTitle = body.title !== undefined ? body.title : record.title;
          if (updatedTitle.length < 1 || updatedTitle.length > 100) return new Response(JSON.stringify({ error: 'Invalid title' }), { status: 400 });
          
          const currentData = JSON.parse(record.data);
          const updatedData = { ...currentData, ...body.data };
          for (const f of BRIEF.fields) {
            const val = updatedData[f.key];
            if (f.required && (val === undefined || val === '')) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
            if (f.type === 'number' && isNaN(val)) return new Response(JSON.stringify({ error: `${f.label} must be a number` }), { status: 400 });
          }

          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare('UPDATE s18_records SET title = ?, data = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(updatedTitle, JSON.stringify(updatedData), now, id, identity),
            env.DB.prepare('INSERT INTO s18_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, identity, 'updated', now)
          ]);
          
          return new Response(JSON.stringify({ item: { id, owner_id: identity, title: updatedTitle, status: record.status, data: updatedData, created_at: record.created_at, updated_at: now } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'DELETE') {
          await env.DB.prepare('DELETE FROM s18_records WHERE id = ? AND owner_id = ?').bind(id, identity).run();
          await env.DB.prepare('DELETE FROM s18_audit WHERE record_id = ?').bind(id).run();
          return new Response(JSON.stringify({ deleted: true }), { headers: { 'Content-Type': 'application/json' } });
        }
      }

      const transMatch = path.match(/^\/api\/items\/([^/]+)\/transition$/);
      if (transMatch && method === 'POST') {
        const id = transMatch[1];
        const { status: newStatus } = await request.json();
        const record = await env.DB.prepare('SELECT * FROM s18_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });

        const allowed = BRIEF.transitions[record.status] || [];
        if (!allowed.includes(newStatus)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });

        const now = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare('UPDATE s18_records SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(newStatus, now, id, identity),
          env.DB.prepare('INSERT INTO s18_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, identity, `transitioned to ${newStatus}`, now)
        ]);

        const updated = await env.DB.prepare('SELECT * FROM s18_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
      }

      const auditMatch = path.match(/^\/api\/items\/([^/]+)\/audit$/);
      if (auditMatch && method === 'GET') {
        const id = auditMatch[1];
        const record = await env.DB.prepare('SELECT 1 FROM s18_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
        const events = await env.DB.prepare('SELECT * FROM s18_audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC').bind(id, identity).all();
        return new Response(JSON.stringify({ events: events.results }), { headers: { 'Content-Type': 'application/json' } });
      }

    } catch (e) {
      return new Response(JSON.stringify({ error: 'Internal Server Error' }), { status: 500 });
    }

    return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
  }
};