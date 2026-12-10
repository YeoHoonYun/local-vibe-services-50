const BRIEF = {
  statuses: ['reported', 'reviewing', 'resolved'],
  transitions: {
    'reported': ['reviewing'],
    'reviewing': ['resolved'],
    'resolved': []
  },
  fields: [
    { key: 'target_url', type: 'url', label: '대상주소', required: true },
    { key: 'reason', type: 'text', label: '신고사유', required: true }
  ]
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
      if (path === '/api/me') {
        return new Response(JSON.stringify({ id: owner_id }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/summary') {
        const stats = await env.DB.prepare(`SELECT status, count(*) as count FROM s38_records WHERE owner_id = ? GROUP BY status`).bind(owner_id).all();
        const total = await env.DB.prepare(`SELECT count(*) as count FROM s38_records WHERE owner_id = ?`).bind(owner_id).first();
        const records = await env.DB.prepare(`SELECT data FROM s38_records WHERE owner_id = ?`).bind(owner_id).all();
        const by_status = {};
        stats.results.forEach(r => by_status[r.status] = r.count);
        const numeric_totals = {};
        records.results.forEach(r => {
          const d = JSON.parse(r.data);
          for (const k in d) if (typeof d[k] === 'number') numeric_totals[k] = (numeric_totals[k] || 0) + d[k];
        });
        return new Response(JSON.stringify({ total: total.count || 0, by_status, numeric_totals }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/export.csv') {
        const records = await env.DB.prepare(`SELECT * FROM s38_records WHERE owner_id = ?`).bind(owner_id).all();
        const rows = records.results;
        if (rows.length === 0) return new Response('id,title,status,target_url,reason', { headers: { 'Content-Type': 'text/csv' } });
        
        const headers = ['id', 'title', 'status', ...BRIEF.fields.map(f => f.key)];
        const csvContent = [headers.join(','), ...rows.map(r => {
          const d = JSON.parse(r.data);
          return [r.id, r.title, r.status, ...BRIEF.fields.map(f => `"${(d[f.key] || '').replace(/"/g, '""')}"`)].join(',');
        })].join('\n');
        return new Response(csvContent, { headers: { 'Content-Type': 'text/csv' } });
      }

      if (path === '/api/items' && method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 50);
        const offset = parseInt(url.searchParams.get('offset') || '0');

        let sql = `SELECT * FROM s38_records WHERE owner_id = ?`;
        const params = [owner_id];

        if (q) {
          sql += ` AND (title LIKE ? OR data LIKE ?)`;
          params.push(`%${q}%`, `%${q}%`);
        }
        if (status) {
          sql += ` AND status = ?`;
          params.push(status);
        }

        const totalParams = [owner_id, ... (q ? [`%${q}%`, `%${q}%`] : []), ... (status ? [status] : [])];
        const totalRes = await env.DB.prepare(`SELECT count(*) as count FROM s38_records WHERE owner_id = ? ${q ? ' AND (title LIKE ? OR data LIKE ?)' : ''} ${status ? ' AND status = ?' : ''}`).bind(...totalParams).first();
        sql += ` LIMIT ? OFFSET ?`;
        params.push(limit, offset);

        const itemsRes = await env.DB.prepare(sql).bind(...params).all();
        const items = itemsRes.results.map(r => ({ ...r, data: JSON.parse(r.data) }));
        return new Response(JSON.stringify({ items, total: totalRes.count || 0 }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/items' && method === 'POST') {
        const body = await request.json();
        const { title, data } = body;
        if (!title || title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Invalid title' }), { status: 400 });
        
        const parsedData = {};
        for (const f of BRIEF.fields) {
          const val = data?.[f.key];
          if (f.required && !val) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
          if (f.type === 'url' && val && !/^https?:\/\/[^\s]+$/.test(val)) return new Response(JSON.stringify({ error: 'Invalid URL' }), { status: 400 });
          parsedData[f.key] = val || '';
        }

        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const status = BRIEF.statuses[0];
        
        await env.DB.batch([
          env.DB.prepare(`INSERT INTO s38_records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).bind(id, owner_id, title, status, JSON.stringify(parsedData), now, now),
          env.DB.prepare(`INSERT INTO s38_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), id, owner_id, 'created', now)
        ]);

        return new Response(JSON.stringify({ item: { id, owner_id, title, status, data: parsedData, created_at: now, updated_at: now } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      const idMatch = path.match(/^\/api\/items\/([^/]+)(.*)$/);
      if (idMatch) {
        const id = idMatch[1];
        const subPath = idMatch[2];
        const record = await env.DB.prepare(`SELECT * FROM s38_records WHERE id = ? AND owner_id = ?`).bind(id, owner_id).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
        const item = { ...record, data: JSON.parse(record.data) };

        if (subPath === '/audit' && method === 'GET') {
          const audits = await env.DB.prepare(`SELECT * FROM s38_audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC`).bind(id, owner_id).all();
          return new Response(JSON.stringify({ events: audits.results }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (subPath === '/transition' && method === 'POST') {
          const body = await request.json();
          const newStatus = body.status;
          const allowed = BRIEF.transitions[item.status] || [];
          if (!allowed.includes(newStatus)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });
          
          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare(`UPDATE s38_records SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?`).bind(newStatus, now, id, owner_id),
            env.DB.prepare(`INSERT INTO s38_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), id, owner_id, `transition to ${newStatus}`, now)
          ]);
          
          const updated = await env.DB.prepare(`SELECT * FROM s38_records WHERE id = ? AND owner_id = ?`).bind(id, owner_id).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'GET') {
          return new Response(JSON.stringify({ item }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'PATCH') {
          const body = await request.json();
          if (body.status) return new Response(JSON.stringify({ error: 'Direct status change forbidden' }), { status: 400 });
          
          const title = body.title !== undefined ? body.title : item.title;
          if (title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Invalid title' }), { status: 400 });

          const newData = { ...item.data, ...(body.data || {}) };
          for (const f of BRIEF.fields) {
            const val = newData[f.key];
            if (f.required && !val) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
            if (f.type === 'url' && val && !/^https?:\/\/[^\s]+$/.test(val)) return new Response(JSON.stringify({ error: 'Invalid URL' }), { status: 400 });
          }

          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare(`UPDATE s38_records SET title = ?, data = ?, updated_at = ? WHERE id = ? AND owner_id = ?`).bind(title, JSON.stringify(newData), now, id, owner_id),
            env.DB.prepare(`INSERT INTO s38_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), id, owner_id, 'edited', now)
          ]);

          return new Response(JSON.stringify({ item: { id, owner_id, title, status: item.status, data: newData, created_at: item.created_at, updated_at: now } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'DELETE') {
          await env.DB.batch([
            env.DB.prepare(`DELETE FROM s38_records WHERE id = ? AND owner_id = ?`).bind(id, owner_id),
            env.DB.prepare(`DELETE FROM s38_audit WHERE record_id = ? AND owner_id = ?`).bind(id, owner_id)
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