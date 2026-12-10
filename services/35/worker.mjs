const BRIEF = {
  statuses: ['draft', 'submitted', 'approved'],
  transitions: {
    'draft': ['submitted'],
    'submitted': ['approved'],
    'approved': []
  },
  fields: [
    { key: 'category', type: 'text', label: '비용분류', required: true },
    { key: 'amount', type: 'number', label: '신청금액', required: true, min: 0 }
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
        const records = await env.DB.prepare('SELECT status, data FROM s35_records WHERE owner_id = ?').bind(userId).all();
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
        const records = await env.DB.prepare('SELECT * FROM s35_records WHERE owner_id = ?').bind(userId).all();
        const fieldKeys = BRIEF.fields.map(f => f.key);
        const headers = ['id', 'title', 'status', ...fieldKeys];
        const rows = records.results.map(r => {
          const data = JSON.parse(r.data);
          return headers.map(h => {
            let val = h === 'id' ? r.id : h === 'title' ? r.title : h === 'status' ? r.status : data[h];
            if (typeof val === 'string') return `"${val.replace(/"/g, '""')}"`;
            return val;
          }).join(',');
        });
        return new Response([headers.join(','), ...rows].join('\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8' } });
      }

      if (path === '/api/items' && method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 50);
        const offset = parseInt(url.searchParams.get('offset') || '0');

        let sql = 'SELECT * FROM s35_records WHERE owner_id = ?';
        const params = [userId];
        if (q) { sql += ' AND (title LIKE ? OR data LIKE ?)'; params.push(`%${q}%`, `%${q}%`); }
        if (status) { sql += ' AND status = ?'; params.push(status); }
        
        const totalRes = await env.DB.prepare(`SELECT count(*) as count FROM s35_records WHERE owner_id = ? ${q ? ' AND (title LIKE ? OR data LIKE ?)' : ''} ${status ? ' AND status = ?' : ''}`).bind(...params).first();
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
        
        const parsedData = {};
        for (const f of BRIEF.fields) {
          const val = data[f.key];
          if (f.required && (val === undefined || val === '')) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
          if (f.type === 'number') {
            const num = Number(val);
            if (isNaN(num) || (f.min !== undefined && num < f.min)) return new Response(JSON.stringify({ error: `Invalid ${f.label}` }), { status: 400 });
            parsedData[f.key] = num;
          } else {
            parsedData[f.key] = String(val);
          }
        }

        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const status = BRIEF.statuses[0];
        
        await env.DB.batch([
          env.DB.prepare('INSERT INTO s35_records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, userId, title, status, JSON.stringify(parsedData), now, now),
          env.DB.prepare('INSERT INTO s35_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, userId, 'created', now)
        ]);

        return new Response(JSON.stringify({ item: { id, owner_id: userId, title, status, data: parsedData, created_at: now, updated_at: now } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      const idMatch = path.match(/^\/api\/items\/([^/]+)(.*)$/);
      if (idMatch) {
        const id = idMatch[1];
        const subPath = idMatch[2];
        const record = await env.DB.prepare('SELECT * FROM s35_records WHERE id = ? AND owner_id = ?').bind(id, userId).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });

        if (subPath === '/audit' && method === 'GET') {
          const audits = await env.DB.prepare('SELECT * FROM s35_audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC').bind(id, userId).all();
          return new Response(JSON.stringify({ events: audits.results }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (subPath === '/transition' && method === 'POST') {
          const { status } = await request.json();
          const currentStatus = record.status;
          if (!BRIEF.transitions[currentStatus]?.includes(status)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });
          
          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare('UPDATE s35_records SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(status, now, id, userId),
            env.DB.prepare('INSERT INTO s35_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, userId, `transition to ${status}`, now)
          ]);
          
          const updated = await env.DB.prepare('SELECT * FROM s35_records WHERE id = ? AND owner_id = ?').bind(id, userId).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'GET') {
          return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'PATCH') {
          const body = await request.json();
          if (body.status) return new Response(JSON.stringify({ error: 'Direct status change forbidden' }), { status: 400 });
          
          const title = body.title !== undefined ? body.title : record.title;
          if (title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Invalid title' }), { status: 400 });
          
          const currentData = JSON.parse(record.data);
          const newData = { ...currentData, ...body.data };
          for (const f of BRIEF.fields) {
            const val = newData[f.key];
            if (f.required && (val === undefined || val === '')) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
            if (f.type === 'number') {
              const num = Number(val);
              if (isNaN(num) || (f.min !== undefined && num < f.min)) return new Response(JSON.stringify({ error: `Invalid ${f.label}` }), { status: 400 });
              newData[f.key] = num;
            } else {
              newData[f.key] = String(val);
            }
          }

          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare('UPDATE s35_records SET title = ?, data = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(title, JSON.stringify(newData), now, id, userId),
            env.DB.prepare('INSERT INTO s35_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, userId, 'edited', now)
          ]);

          return new Response(JSON.stringify({ item: { id, owner_id: userId, title, status: record.status, data: newData, created_at: record.created_at, updated_at: now } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'DELETE') {
          await env.DB.batch([
            env.DB.prepare('DELETE FROM s35_records WHERE id = ? AND owner_id = ?').bind(id, userId),
            env.DB.prepare('DELETE FROM s35_audit WHERE record_id = ? AND owner_id = ?').bind(id, userId)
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