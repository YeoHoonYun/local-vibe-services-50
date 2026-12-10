const BRIEF = {
  statuses: ['planned', 'running', 'finished'],
  transitions: {
    planned: ['running'],
    running: ['finished'],
    finished: []
  },
  fields: [
    { key: 'model', type: 'text', label: '모델명', required: true },
    { key: 'score', type: 'number', label: '점수', required: true, min: 0 }
  ],
  table_prefix: 's47_'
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
        const { results: rows } = await env.DB.prepare(`SELECT status, data FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(owner_id).all();
        const summary = { total: rows.length, by_status: {}, numeric_totals: {} };
        rows.forEach(row => {
          summary.by_status[row.status] = (summary.by_status[row.status] || 0) + 1;
          const data = JSON.parse(row.data);
          BRIEF.fields.filter(f => f.type === 'number').forEach(f => {
            const val = Number(data[f.key]);
            if (!isNaN(val)) {
              summary.numeric_totals[f.key] = (summary.numeric_totals[f.key] || 0) + val;
            }
          });
        });
        return new Response(JSON.stringify(summary), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/export.csv') {
        const { results: rows } = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(owner_id).all();
        const numericKeys = BRIEF.fields.map(f => f.key);
        const headers = ['id', 'title', 'status', ...numericKeys];
        const csvRows = [headers.join(',')];
        
        rows.forEach(r => {
          const data = JSON.parse(r.data);
          const line = [r.id, r.title, r.status, ...numericKeys.map(k => data[k])].map(v => `"${String(v || '').replace(/"/g, '""')}"`);
          csvRows.push(line.join(','));
        });
        return new Response(csvRows.join('\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8' } });
      }

      if (path === '/api/items' && method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 50);
        const offset = parseInt(url.searchParams.get('offset') || '0');

        let sql = `SELECT * FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`;
        const params = [owner_id];
        if (q) { sql += ` AND (title LIKE ? OR data LIKE ?)`; params.push(`%${q}%`, `%${q}%`); }
        if (status) { sql += ` AND status = ?`; params.push(status); }
        
        const { results } = await env.DB.prepare(sql).bind(...params).all();
        const totalRow = await env.DB.prepare(`SELECT count(*) as count FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(owner_id).first();
        const total = totalRow ? totalRow.count : 0;
        
        const items = results.slice(offset, offset + limit).map(r => ({ ...r, data: JSON.parse(r.data) }));
        return new Response(JSON.stringify({ items, total }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/items' && method === 'POST') {
        const body = await request.json();
        const { title, data } = body;
        if (!title || title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Invalid title' }), { status: 400 });
        
        const parsedData = {};
        for (const field of BRIEF.fields) {
          const val = data[field.key];
          if (field.required && (val === undefined || val === '')) return new Response(JSON.stringify({ error: `${field.label} is required` }), { status: 400 });
          if (field.type === 'number') {
            const num = Number(val);
            if (isNaN(num) || num < (field.min || 0)) return new Response(JSON.stringify({ error: `${field.label} must be a positive number` }), { status: 400 });
            parsedData[field.key] = num;
          } else {
            parsedData[field.key] = String(val);
          }
        }

        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const status = BRIEF.statuses[0];
        
        await env.DB.batch([
          env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
            .bind(id, owner_id, title, status, JSON.stringify(parsedData), now, now),
          env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`)
            .bind(crypto.randomUUID(), id, owner_id, 'created', now)
        ]);

        return new Response(JSON.stringify({ item: { id, owner_id, title, status, data: parsedData, created_at: now, updated_at: now } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      const idMatch = path.match(/^\/api\/items\/([^/]+)(.*)$/);
      if (idMatch) {
        const id = idMatch[1];
        const subPath = idMatch[2];
        const record = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, owner_id).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });

        if (subPath === '/audit' && method === 'GET') {
          const { results } = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC`).bind(id, owner_id).all();
          return new Response(JSON.stringify({ events: results }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (subPath === '/transition' && method === 'POST') {
          const { status } = await request.json();
          const currentStatus = record.status;
          if (!BRIEF.transitions[currentStatus]?.includes(status)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });
          
          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare(`UPDATE ${BRIEF.table_prefix}records SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?`).bind(status, now, id, owner_id),
            env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`)
              .bind(crypto.randomUUID(), id, owner_id, `transition to ${status}`, now)
          ]);
          
          const updated = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, owner_id).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'GET') {
          return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'PATCH') {
          const body = await request.json();
          const { title, data, status } = body;
          if (status) return new Response(JSON.stringify({ error: 'Status cannot be changed via PATCH' }), { status: 400 });
          if (title && (title.length < 1 || title.length > 100)) return new Response(JSON.stringify({ error: 'Invalid title' }), { status: 400 });
          
          const currentData = JSON.parse(record.data);
          const newData = { ...currentData };
          if (data) {
            for (const field of BRIEF.fields) {
              if (data[field.key] !== undefined) {
                const val = data[field.key];
                if (field.type === 'number') {
                  const num = Number(val);
                  if (isNaN(num) || num < (field.min || 0)) return new Response(JSON.stringify({ error: `${field.label} must be a positive number` }), { status: 400 });
                  newData[field.key] = num;
                } else {
                  newData[field.key] = String(val);
                }
              }
            }
          }

          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare(`UPDATE ${BRIEF.table_prefix}records SET title = COALESCE(?, title), data = ?, updated_at = ? WHERE id = ? AND owner_id = ?`)
              .bind(title || null, JSON.stringify(newData), now, id, owner_id),
            env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`)
              .bind(crypto.randomUUID(), id, owner_id, 'updated', now)
          ]);

          const updated = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, owner_id).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'DELETE') {
          await env.DB.batch([
            env.DB.prepare(`DELETE FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, owner_id),
            env.DB.prepare(`DELETE FROM ${BRIEF.table_prefix}audit WHERE record_id = ? AND owner_id = ?`).bind(id, owner_id)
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