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
      statuses: ['requested', 'confirmed', 'completed'],
      transitions: {
        requested: ['confirmed'],
        confirmed: ['completed'],
        completed: []
      },
      fields: [
        { key: 'resource', type: 'text', label: '회의실', required: true },
        { key: 'start_date', type: 'date', label: '시작일', required: true }
      ]
    };

    try {
      if (path === '/api/me') {
        return new Response(JSON.stringify({ id: identity }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/summary') {
        const records = await env.DB.prepare('SELECT status FROM s21_records WHERE owner_id = ?').bind(identity).all();
        const by_status = {};
        records.results.forEach(r => by_status[r.status] = (by_status[r.status] || 0) + 1);
        return new Response(JSON.stringify({ total: records.results.length, by_status, numeric_totals: {} }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/export.csv') {
        const records = await env.DB.prepare('SELECT * FROM s21_records WHERE owner_id = ?').bind(identity).all();
        const rows = records.results;
        if (rows.length === 0) return new Response('id,title,status,resource,start_date', { headers: { 'Content-Type': 'text/csv' } });
        const headers = ['id', 'title', 'status', ...brief.fields.map(f => f.key)];
        const csv = [headers.join(','), ...rows.map(r => {
          const d = JSON.parse(r.data);
          return [r.id, r.title, r.status, ...brief.fields.map(f => `"${(d[f.key] || '').replace(/"/g, '""')}"`)].join(',');
        })].join('\n');
        return new Response(csv, { headers: { 'Content-Type': 'text/csv' } });
      }

      if (path === '/api/items' && method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 50);
        const offset = parseInt(url.searchParams.get('offset') || '0');

        let sql = 'SELECT * FROM s21_records WHERE owner_id = ?';
        const params = [identity];
        if (q) { sql += ' AND (title LIKE ? OR data LIKE ?)'; params.push(`%${q}%`, `%${q}%`); }
        if (status) { sql += ' AND status = ?'; params.push(status); }
        
        const totalRes = await env.DB.prepare(`SELECT count(*) as count FROM s21_records WHERE owner_id = ? ${q ? ' AND (title LIKE ? OR data LIKE ?)' : ''} ${status ? ' AND status = ?' : ''}`).bind(...params).first();
        
        sql += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
        params.push(limit, offset);
        const itemsRes = await env.DB.prepare(sql).bind(...params).all();

        return new Response(JSON.stringify({
          items: itemsRes.results.map(r => ({ ...r, data: JSON.parse(r.data) })),
          total: totalRes.count
        }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/items' && method === 'POST') {
        const body = await request.json();
        if (!body.title || body.title.length < 1 || body.title.length > 100) return new Response(JSON.stringify({ error: 'Invalid title' }), { status: 400 });
        if (!body.data) return new Response(JSON.stringify({ error: 'Data is required' }), { status: 400 });

        for (const f of brief.fields) {
          if (f.required && !body.data[f.key]) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
          if (f.type === 'date' && isNaN(Date.parse(body.data[f.key]))) return new Response(JSON.stringify({ error: 'Invalid date' }), { status: 400 });
        }

        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const status = brief.statuses[0];
        const record = { id, owner_id: identity, title: body.title, status, data: JSON.stringify(body.data), created_at: now, updated_at: now };
        
        await env.DB.batch([
          env.DB.prepare('INSERT INTO s21_records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(record.id, record.owner_id, record.title, record.status, record.data, record.created_at, record.updated_at),
          env.DB.prepare('INSERT INTO s21_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, identity, 'CREATED', now)
        ]);

        return new Response(JSON.stringify({ item: { ...record, data: body.data } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      const itemMatch = path.match(/^\/api\/items\/([^/]+)$/);
      if (itemMatch) {
        const id = itemMatch[1];
        const record = await env.DB.prepare('SELECT * FROM s21_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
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
          const newData = { ...currentData, ...body.data };
          for (const f of brief.fields) {
            if (f.required && !newData[f.key]) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
          }

          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare('UPDATE s21_records SET title = ?, data = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(updatedTitle, JSON.stringify(newData), now, id, identity),
            env.DB.prepare('INSERT INTO s21_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, identity, 'EDITED', now)
          ]);

          return new Response(JSON.stringify({ item: { id, owner_id: identity, title: updatedTitle, status: record.status, data: newData, created_at: record.created_at, updated_at: now } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'DELETE') {
          await env.DB.prepare('DELETE FROM s21_records WHERE id = ? AND owner_id = ?').bind(id, identity).run();
          await env.DB.prepare('DELETE FROM s21_audit WHERE record_id = ?').bind(id).run();
          return new Response(JSON.stringify({ deleted: true }), { headers: { 'Content-Type': 'application/json' } });
        }
      }

      const transitionMatch = path.match(/^\/api\/items\/([^/]+)\/transition$/);
      if (transitionMatch) {
        const id = transitionMatch[1];
        const body = await request.json();
        const record = await env.DB.prepare('SELECT * FROM s21_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });

        const allowed = brief.transitions[record.status] || [];
        if (!allowed.includes(body.status)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });

        const now = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare('UPDATE s21_records SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(body.status, now, id, identity),
          env.DB.prepare('INSERT INTO s21_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, identity, `TRANSITION_TO_${body.status.toUpperCase()}`, now)
        ]);

        const updated = await env.DB.prepare('SELECT * FROM s21_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
      }

      const auditMatch = path.match(/^\/api\/items\/([^/]+)\/audit$/);
      if (auditMatch) {
        const id = auditMatch[1];
        const record = await env.DB.prepare('SELECT id FROM s21_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
        const events = await env.DB.prepare('SELECT * FROM s21_audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at ASC').bind(id, identity).all();
        return new Response(JSON.stringify({ events: events.results }), { headers: { 'Content-Type': 'application/json' } });
      }

    } catch (e) {
      return new Response(JSON.stringify({ error: 'Internal Server Error' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
    }

    return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
  }
};