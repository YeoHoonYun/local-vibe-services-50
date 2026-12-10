const BRIEF = {
  statuses: ['new', 'processing', 'completed'],
  transitions: {
    'new': ['processing'],
    'processing': ['completed'],
    'completed': []
  },
  fields: [
    { key: 'quantity', type: 'number', label: '수량', required: true, min: 1 },
    { key: 'unit_price', type: 'number', label: '단가', required: true, min: 0 }
  ],
  computed: { field: 'total', multiply: ['quantity', 'unit_price'] },
  table_prefix: 's17_'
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

    if (!identity) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });

    try {
      if (path === '/api/me') {
        return new Response(JSON.stringify({ id: identity }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/items' && method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 50);
        const offset = parseInt(url.searchParams.get('offset') || '0');

        let sql = `SELECT * FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`;
        const params = [identity];

        if (q) {
          sql += ` AND (title LIKE ? OR data LIKE ?)`;
          params.push(`%${q}%`, `%${q}%`);
        }
        if (status) {
          sql += ` AND status = ?`;
          params.push(status);
        }

        const totalRes = await env.DB.prepare(`SELECT COUNT(*) as count FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(identity).first();
        sql += ` ORDER BY created_at DESC LIMIT ? OFFSET ?`;
        params.push(limit, offset);

        const { results } = await env.DB.prepare(sql).bind(...params).all();
        return new Response(JSON.stringify({
          items: results.map(r => ({ ...r, data: JSON.parse(r.data) })),
          total: totalRes.count
        }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/items' && method === 'POST') {
        const body = await request.json();
        const { title, data } = body;
        if (!title || title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Invalid title' }), { status: 400 });
        if (!data || typeof data !== 'object') return new Response(JSON.stringify({ error: 'Invalid data' }), { status: 400 });

        const processedData = {};
        for (const f of BRIEF.fields) {
          const val = data[f.key];
          if (f.required && (val === undefined || val === null || val === '')) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
          if (f.type === 'number') {
            const num = Number(val);
            if (isNaN(num) || (f.min !== undefined && num < f.min)) return new Response(JSON.stringify({ error: `${f.label} must be a number >= ${f.min}` }), { status: 400 });
            processedData[f.key] = num;
          } else {
            processedData[f.key] = String(val);
          }
        }

        if (BRIEF.computed) {
          const { field, multiply } = BRIEF.computed;
          processedData[field] = multiply.reduce((acc, key) => acc * (processedData[key] || 0), 1);
        }

        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const record = {
          id,
          owner_id: identity,
          title,
          status: BRIEF.statuses[0],
          data: JSON.stringify(processedData),
          created_at: now,
          updated_at: now
        };

        await env.DB.batch([
          env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).bind(record.id, record.owner_id, record.title, record.status, record.data, record.created_at, record.updated_at),
          env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), record.id, identity, 'CREATE', now)
        ]);

        return new Response(JSON.stringify({ item: { ...record, data: processedData } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      const idMatch = path.match(/^\/api\/items\/([^/]+)$/);
      if (idMatch) {
        const id = idMatch[1];
        const record = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });

        if (method === 'GET') {
          return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'PATCH') {
          const body = await request.json();
          const { title, data: newData } = body;
          if (body.status) return new Response(JSON.stringify({ error: 'Direct status change forbidden' }), { status: 400 });

          let updatedTitle = title || record.title;
          if (updatedTitle.length < 1 || updatedTitle.length > 100) return new Response(JSON.stringify({ error: 'Invalid title' }), { status: 400 });

          const currentData = JSON.parse(record.data);
          const mergedData = { ...currentData, ...newData };
          const processedData = {};

          for (const f of BRIEF.fields) {
            const val = mergedData[f.key];
            if (f.required && (val === undefined || val === null || val === '')) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
            if (f.type === 'number') {
              const num = Number(val);
              if (isNaN(num) || (f.min !== undefined && num < f.min)) return new Response(JSON.stringify({ error: `${f.label} must be a number >= ${f.min}` }), { status: 400 });
              processedData[f.key] = num;
            } else {
              processedData[f.key] = String(val);
            }
          }

          if (BRIEF.computed) {
            const { field, multiply } = BRIEF.computed;
            processedData[field] = multiply.reduce((acc, key) => acc * (processedData[key] || 0), 1);
          }

          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare(`UPDATE ${BRIEF.table_prefix}records SET title = ?, data = ?, updated_at = ? WHERE id = ? AND owner_id = ?`).bind(updatedTitle, JSON.stringify(processedData), now, id, identity),
            env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), id, identity, 'UPDATE', now)
          ]);

          const updated = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity).first();
          return new Response(JSON.stringify({ item: { ...updated, data: processedData } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'DELETE') {
          await env.DB.prepare(`DELETE FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity).run();
          return new Response(JSON.stringify({ deleted: true }), { headers: { 'Content-Type': 'application/json' } });
        }
      }

      const transitionMatch = path.match(/^\/api\/items\/([^/]+)\/transition$/);
      if (transitionMatch) {
        const id = transitionMatch[1];
        const body = await request.json();
        const { status: nextStatus } = body;

        const record = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });

        const allowed = BRIEF.transitions[record.status] || [];
        if (!allowed.includes(nextStatus)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });

        const now = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare(`UPDATE ${BRIEF.table_prefix}records SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?`).bind(nextStatus, now, id, identity),
          env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), id, identity, `TRANSITION_${nextStatus.toUpperCase()}`, now)
        ]);

        const updated = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity).first();
        return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
      }

      const auditMatch = path.match(/^\/api\/items\/([^/]+)\/audit$/);
      if (auditMatch) {
        const id = auditMatch[1];
        const record = await env.DB.prepare(`SELECT id FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
        const { results } = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at ASC`).bind(id, identity).all();
        return new Response(JSON.stringify({ events: results }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/summary' && method === 'GET') {
        const { results: statusCounts } = await env.DB.prepare(`SELECT status, COUNT(*) as count FROM ${BRIEF.table_prefix}records WHERE owner_id = ? GROUP BY status`).bind(identity).all();
        const { results: totalRes } = await env.DB.prepare(`SELECT COUNT(*) as total FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(identity).all();
        
        const by_status = {};
        statusCounts.forEach(r => by_status[r.status] = r.count);

        const numeric_totals = {};
        const allRecords = await env.DB.prepare(`SELECT data FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(identity).all();
        allRecords.results.forEach(r => {
          const d = JSON.parse(r.data);
          for (const f of BRIEF.fields) {
            if (f.type === 'number') numeric_totals[f.key] = (numeric_totals[f.key] || 0) + (d[f.key] || 0);
          }
          if (BRIEF.computed) {
            const { field } = BRIEF.computed;
            numeric_totals[field] = (numeric_totals[field] || 0) + (d[field] || 0);
          }
        });

        return new Response(JSON.stringify({ total: totalRes[0].total, by_status, numeric_totals }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/export.csv' && method === 'GET') {
        const { results } = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(identity).all();
        if (results.length === 0) return new Response('', { headers: { 'Content-Type': 'text/csv' } });

        const firstData = JSON.parse(results[0].data);
        const dataKeys = Object.keys(firstData);
        const headers = ['id', 'title', 'status', ...dataKeys];
        
        const csvRows = [headers.join(',')];
        results.forEach(r => {
          const d = JSON.parse(r.data);
          const row = [r.id, r.title, r.status, ...dataKeys.map(k => d[k])];
          csvRows.push(row.map(v => `"${String(v).replace(/"/g, '""')}"`).join(','));
        });

        return new Response(csvRows.join('\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8' } });
      }

      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    } catch (e) {
      return new Response(JSON.stringify({ error: 'Internal Server Error' }), { status: 500 });
    }
  }
};