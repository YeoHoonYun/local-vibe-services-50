const BRIEF = {
  statuses: ['lead', 'qualified', 'customer'],
  transitions: {
    lead: ['qualified'],
    qualified: ['customer'],
    customer: []
  },
  fields: [
    { key: 'email', type: 'email', label: '이메일', required: true },
    { key: 'value', type: 'number', label: '예상거래액', required: true, min: 0 }
  ],
  table_prefix: 's06_'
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
        const { results } = await env.DB.prepare(`SELECT status, data FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(identity).all();
        const summary = { total: results.length, by_status: {}, numeric_totals: {} };
        results.forEach(row => {
          summary.by_status[row.status] = (summary.by_status[row.status] || 0) + 1;
          const data = JSON.parse(row.data);
          BRIEF.fields.filter(f => f.type === 'number').forEach(f => {
            summary.numeric_totals[f.key] = (summary.numeric_totals[f.key] || 0) + Number(data[f.key] || 0);
          });
        });
        return new Response(JSON.stringify(summary), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/export.csv') {
        const { results } = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(identity).all();
        const headers = ['id', 'title', 'status', ...BRIEF.fields.map(f => f.key)];
        const rows = results.map(r => {
          const data = JSON.parse(r.data);
          return [r.id, r.title, r.status, ...BRIEF.fields.map(f => data[f.key])].map(v => `"${String(v || '').replace(/"/g, '""')}"`);
        });
        const csv = [headers.join(','), ...rows.map(r => r.join(','))].join('\n');
        return new Response(csv, { headers: { 'Content-Type': 'text/csv; charset=utf-8' } });
      }

      if (path === '/api/items' && method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 50);
        const offset = parseInt(url.searchParams.get('offset') || '0');

        let sql = `SELECT * FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`;
        const params = [identity];
        if (q) { sql += ` AND (title LIKE ? OR data LIKE ?)`; params.push(`%${q}%`, `%${q}%`); }
        if (status) { sql += ` AND status = ?`; params.push(status); }
        
        const { results: items } = await env.DB.prepare(sql).bind(...params).all();
        const total = items.length; // Simplified for pagination
        const sliced = items.slice(offset, offset + limit).map(r => ({ ...r, data: JSON.parse(r.data) }));
        return new Response(JSON.stringify({ items: sliced, total }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/items' && method === 'POST') {
        const body = await request.json();
        const { title, data } = body;
        if (!title || title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Invalid title' }), { status: 400 });
        
        const parsedData = {};
        for (const field of BRIEF.fields) {
          const val = data?.[field.key];
          if (field.required && (val === undefined || val === '')) return new Response(JSON.stringify({ error: `${field.label} is required` }), { status: 400 });
          if (field.type === 'email') {
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val)) return new Response(JSON.stringify({ error: 'Invalid email' }), { status: 400 });
          }
          if (field.type === 'number') {
            const num = Number(val);
            if (isNaN(num) || num < (field.min || 0)) return new Response(JSON.stringify({ error: 'Invalid number' }), { status: 400 });
          }
          parsedData[field.key] = val;
        }

        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const status = BRIEF.statuses[0];
        const record = { id, owner_id: identity, title, status, data: JSON.stringify(parsedData), created_at: now, updated_at: now };
        
        await env.DB.batch([
          env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).bind(record.id, record.owner_id, record.title, record.status, record.data, record.created_at, record.updated_at),
          env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), record.id, identity, 'CREATE', now)
        ]);

        return new Response(JSON.stringify({ item: { ...record, data: parsedData } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      const idMatch = path.match(/^\/api\/items\/([^/]+)(.*)$/);
      if (idMatch) {
        const id = idMatch[1];
        const subPath = idMatch[2];
        const { results } = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity).all();
        if (results.length === 0) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
        const record = results[0];

        if (subPath === '/audit' && method === 'GET') {
          const { results: events } = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC`).bind(id, identity).all();
          return new Response(JSON.stringify({ events }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (subPath === '/transition' && method === 'POST') {
          const { status } = await request.json();
          const allowed = BRIEF.transitions[record.status] || [];
          if (!allowed.includes(status)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });
          
          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare(`UPDATE ${BRIEF.table_prefix}records SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?`).bind(status, now, id, identity),
            env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), id, identity, `TRANSITION_TO_${status}`, now)
          ]);
          
          const { results: updated } = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity).all();
          return new Response(JSON.stringify({ item: { ...updated[0], data: JSON.parse(updated[0].data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (subPath === '' && method === 'GET') {
          return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (subPath === '' && method === 'PATCH') {
          const body = await request.json();
          if (body.status) return new Response(JSON.stringify({ error: 'Direct status change forbidden' }), { status: 400 });
          
          const updatedTitle = body.title !== undefined ? body.title : record.title;
          if (updatedTitle.length < 1 || updatedTitle.length > 100) return new Response(JSON.stringify({ error: 'Invalid title' }), { status: 400 });
          
          const currentData = JSON.parse(record.data);
          const newData = { ...currentData, ...body.data };
          for (const field of BRIEF.fields) {
            const val = newData[field.key];
            if (field.required && (val === undefined || val === '')) return new Response(JSON.stringify({ error: `${field.label} is required` }), { status: 400 });
            if (field.type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val)) return new Response(JSON.stringify({ error: 'Invalid email' }), { status: 400 });
            if (field.type === 'number' && (isNaN(Number(val)) || Number(val) < (field.min || 0))) return new Response(JSON.stringify({ error: 'Invalid number' }), { status: 400 });
          }

          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare(`UPDATE ${BRIEF.table_prefix}records SET title = ?, data = ?, updated_at = ? WHERE id = ? AND owner_id = ?`).bind(updatedTitle, JSON.stringify(newData), now, id, identity),
            env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), id, identity, 'UPDATE', now)
          ]);
          
          return new Response(JSON.stringify({ item: { id, owner_id: identity, title: updatedTitle, status: record.status, data: newData, updated_at: now } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (subPath === '' && method === 'DELETE') {
          await env.DB.batch([
            env.DB.prepare(`DELETE FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity),
            env.DB.prepare(`DELETE FROM ${BRIEF.table_prefix}audit WHERE record_id = ? AND owner_id = ?`).bind(id, identity)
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