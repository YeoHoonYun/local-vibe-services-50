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

    const brief = {
      statuses: ['draft', 'pending', 'approved'],
      transitions: {
        draft: ['pending'],
        pending: ['approved'],
        approved: []
      },
      fields: [
        { key: 'requester', type: 'text', label: '요청자', required: true },
        { key: 'amount', type: 'number', label: '요청금액', required: true, min: 0 }
      ]
    };

    try {
      // GET /api/me
      if (path === '/api/me' && method === 'GET') {
        return new Response(JSON.stringify({ id: identity }), { headers: { 'Content-Type': 'application/json' } });
      }

      // GET /api/summary
      if (path === '/api/summary' && method === 'GET') {
        const records = await env.DB.prepare('SELECT status, data FROM s05_records WHERE owner_id = ?').bind(identity).all();
        const by_status = {};
        let numeric_total = 0;
        records.results.forEach(r => {
          by_status[r.status] = (by_status[r.status] || 0) + 1;
          const data = JSON.parse(r.data);
          numeric_total += Number(data.amount || 0);
        });
        return new Response(JSON.stringify({ total: records.results.length, by_status, numeric_totals: { amount: numeric_total } }), { headers: { 'Content-Type': 'application/json' } });
      }

      // GET /api/export.csv
      if (path === '/api/export.csv' && method === 'GET') {
        const records = await env.DB.prepare('SELECT * FROM s05_records WHERE owner_id = ?').bind(identity).all();
        const headers = ['id', 'title', 'status', ...brief.fields.map(f => f.key)];
        const csvRows = [headers.join(',')];
        records.results.forEach(r => {
          const data = JSON.parse(r.data);
          const row = [r.id, r.title, r.status, ...brief.fields.map(f => data[f.key])].map(v => `"${String(v || '').replace(/"/g, '""')}"`);
          csvRows.push(row.join(','));
        });
        return new Response(csvRows.join('\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8' } });
      }

      // GET /api/items/:id/audit
      if (path.match(/^\/api\/items\/[^/]+\/audit$/) && method === 'GET') {
        const id = path.split('/')[3];
        const audits = await env.DB.prepare('SELECT * FROM s05_audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC').bind(id, identity).all();
        if (audits.results.length === 0) {
          const check = await env.DB.prepare('SELECT id FROM s05_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
          if (!check) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
        }
        return new Response(JSON.stringify({ events: audits.results }), { headers: { 'Content-Type': 'application/json' } });
      }

      // POST /api/items/:id/transition
      if (path.match(/^\/api\/items\/[^/]+\/transition$/) && method === 'POST') {
        const id = path.split('/')[3];
        const { status } = await request.json();
        const record = await env.DB.prepare('SELECT * FROM s05_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
        
        const allowed = brief.transitions[record.status] || [];
        if (!allowed.includes(status)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });

        const now = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare('UPDATE s05_records SET status = ?, updated_at = ? WHERE id = ?').bind(status, now, id),
          env.DB.prepare('INSERT INTO s05_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, identity, `transition to ${status}`, now)
        ]);
        const updated = await env.DB.prepare('SELECT * FROM s05_records WHERE id = ?').bind(id).first();
        return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
      }

      // GET /api/items/:id
      if (path.match(/^\/api\/items\/[^/]+$/) && method === 'GET') {
        const id = path.split('/')[3];
        const record = await env.DB.prepare('SELECT * FROM s05_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
        return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }), { headers: { 'Content-Type': 'application/json' } });
      }

      // PATCH /api/items/:id
      if (path.match(/^\/api\/items\/[^/]+$/) && method === 'PATCH') {
        const id = path.split('/')[3];
        const body = await request.json();
        if (body.status) return new Response(JSON.stringify({ error: 'Direct status change forbidden' }), { status: 400 });
        
        const record = await env.DB.prepare('SELECT * FROM s05_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });

        const currentData = JSON.parse(record.data);
        const newData = { ...currentData, ...body.data };
        
        for (const f of brief.fields) {
          if (f.required && (newData[f.key] === undefined || newData[f.key] === '')) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
          if (f.type === 'number' && isNaN(newData[f.key])) return new Response(JSON.stringify({ error: `${f.label} must be a number` }), { status: 400 });
          if (f.min !== undefined && newData[f.key] < f.min) return new Response(JSON.stringify({ error: `${f.label} must be at least ${f.min}` }), { status: 400 });
        }

        const now = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare('UPDATE s05_records SET title = ?, data = ?, updated_at = ? WHERE id = ?').bind(body.title || record.title, JSON.stringify(newData), now, id),
          env.DB.prepare('INSERT INTO s05_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, identity, 'updated', now)
        ]);
        const updated = await env.DB.prepare('SELECT * FROM s05_records WHERE id = ?').bind(id).first();
        return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
      }

      // DELETE /api/items/:id
      if (path.match(/^\/api\/items\/[^/]+$/) && method === 'DELETE') {
        const id = path.split('/')[3];
        const record = await env.DB.prepare('SELECT id FROM s05_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
        await env.DB.prepare('DELETE FROM s05_records WHERE id = ?').bind(id).run();
        return new Response(JSON.stringify({ deleted: true }), { headers: { 'Content-Type': 'application/json' } });
      }

      // GET /api/items
      if (path === '/api/items' && method === 'GET') {
        const { searchParams } = url;
        const q = searchParams.get('q') || '';
        const status = searchParams.get('status') || '';
        const limit = Math.min(parseInt(searchParams.get('limit') || '50'), 50);
        const offset = parseInt(searchParams.get('offset') || '0');

        let sql = 'SELECT * FROM s05_records WHERE owner_id = ?';
        const params = [identity];
        if (q) { sql += ' AND (title LIKE ? OR data LIKE ?)'; params.push(`%${q}%`, `%${q}%`); }
        if (status) { sql += ' AND status = ?'; params.push(status); }
        
        const totalRes = await env.DB.prepare(`SELECT count(*) as count FROM s05_records WHERE owner_id = ? ${q ? ' AND (title LIKE ? OR data LIKE ?)' : ''} ${status ? ' AND status = ?' : ''}`).bind(...params).first();
        
        sql += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
        params.push(limit, offset);
        
        const items = await env.DB.prepare(sql).bind(...params).all();
        return new Response(JSON.stringify({ 
          items: items.results.map(r => ({ ...r, data: JSON.parse(r.data) })), 
          total: totalRes.count 
        }), { headers: { 'Content-Type': 'application/json' } });
      }

      // POST /api/items
      if (path === '/api/items' && method === 'POST') {
        const { title, data } = await request.json();
        if (!title || title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Title must be 1-100 chars' }), { status: 400 });
        
        for (const f of brief.fields) {
          if (f.required && (data[f.key] === undefined || data[f.key] === '')) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
          if (f.type === 'number' && isNaN(data[f.key])) return new Response(JSON.stringify({ error: `${f.label} must be a number` }), { status: 400 });
          if (f.min !== undefined && data[f.key] < f.min) return new Response(JSON.stringify({ error: `${f.label} must be at least ${f.min}` }), { status: 400 });
        }

        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const status = brief.statuses[0];
        await env.DB.batch([
          env.DB.prepare('INSERT INTO s05_records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, identity, title, status, JSON.stringify(data), now, now),
          env.DB.prepare('INSERT INTO s05_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, identity, 'created', now)
        ]);
        return new Response(JSON.stringify({ item: { id, owner_id: identity, title, status, data, created_at: now, updated_at: now } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
    } catch (e) {
      return new Response(JSON.stringify({ error: 'Internal Server Error' }), { status: 500 });
    }
  }
};