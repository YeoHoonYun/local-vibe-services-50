const BRIEF = {
  statuses: ['todo', 'doing', 'done'],
  transitions: {
    todo: ['doing'],
    doing: ['done'],
    done: []
  },
  fields: [
    { key: 'priority', type: 'text', label: '우선순위', required: true },
    { key: 'estimate', type: 'number', label: '예상시간', required: true, min: 0 }
  ],
  table_prefix: 's01_'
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
      // GET /api/me
      if (path === '/api/me' && method === 'GET') {
        return new Response(JSON.stringify({ id: owner_id }), { headers: { 'Content-Type': 'application/json' } });
      }

      // GET /api/summary
      if (path === '/api/summary' && method === 'GET') {
        const records = await env.DB.prepare(`SELECT status, data FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(owner_id).all();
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

      // GET /api/export.csv
      if (path === '/api/export.csv' && method === 'GET') {
        const records = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(owner_id).all();
        const headers = ['id', 'title', 'status', ...BRIEF.fields.map(f => f.key)];
        const csvRows = [headers.join(',')];
        records.results.forEach(r => {
          const data = JSON.parse(r.data);
          const row = [r.id, r.title, r.status, ...BRIEF.fields.map(f => data[f.key])].map(v => `"${String(v || '').replace(/"/g, '""')}"`);
          csvRows.push(row.join(','));
        });
        return new Response(csvRows.join('\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8' } });
      }

      // GET /api/items (List)
      if (path === '/api/items' && method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 50);
        const offset = parseInt(url.searchParams.get('offset') || '0');

        let sql = `SELECT * FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`;
        const params = [owner_id];

        if (q) {
          sql += ` AND (title LIKE ? OR data LIKE ?)`;
          params.push(`%${q}%`, `%${q}%`);
        }
        if (status) {
          sql += ` AND status = ?`;
          params.push(status);
        }

        const totalRes = await env.DB.prepare(`SELECT count(*) as count FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(owner_id).first();
        sql += ` ORDER BY created_at DESC LIMIT ${limit} OFFSET ${offset}`;

        const itemsRes = await env.DB.prepare(sql).bind(...params).all();
        const items = itemsRes.results.map(r => ({ ...r, data: JSON.parse(r.data) }));
        return new Response(JSON.stringify({ items, total: totalRes.count }), { headers: { 'Content-Type': 'application/json' } });
      }

      // POST /api/items (Create)
      if (path === '/api/items' && method === 'POST') {
        const body = await request.json();
        const { title, data } = body;
        if (!title || title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Title length 1-100 required' }), { status: 400 });
        
        const parsedData = {};
        for (const field of BRIEF.fields) {
          const val = data[field.key];
          if (field.required && (val === undefined || val === '')) return new Response(JSON.stringify({ error: `${field.label} is required` }), { status: 400 });
          if (field.type === 'number') {
            const num = Number(val);
            if (isNaN(num) || (field.min !== undefined && num < field.min)) return new Response(JSON.stringify({ error: `${field.label} must be a valid number` }), { status: 400 });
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
            .bind(crypto.randomUUID(), id, owner_id, 'CREATED', now)
        ]);

        return new Response(JSON.stringify({ item: { id, owner_id, title, status, data: parsedData, created_at: now, updated_at: now } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      // Routes with :id
      const match = path.match(/^\/api\/items\/([^/]+)(?:\/(.+))?$/);
      if (match) {
        const id = match[1];
        const subpath = match[2];

        const record = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, owner_id).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });

        if (subpath === 'audit' && method === 'GET') {
          const audits = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC`).bind(id, owner_id).all();
          return new Response(JSON.stringify({ events: audits.results }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (subpath === 'transition' && method === 'POST') {
          const { status } = await request.json();
          const currentStatus = record.status;
          const allowed = BRIEF.transitions[currentStatus] || [];
          if (!allowed.includes(status)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });
          
          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare(`UPDATE ${BRIEF.table_prefix}records SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?`).bind(status, now, id, owner_id),
            env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`)
              .bind(crypto.randomUUID(), id, owner_id, `TRANSITION_TO_${status.toUpperCase()}`, now)
          ]);
          const updated = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ?`).bind(id).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'GET') {
          return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'PATCH') {
          const body = await request.json();
          if (body.status) return new Response(JSON.stringify({ error: 'Direct status change forbidden' }), { status: 400 });
          
          const updatedTitle = body.title !== undefined ? body.title : record.title;
          if (updatedTitle.length < 1 || updatedTitle.length > 100) return new Response(JSON.stringify({ error: 'Title length 1-100 required' }), { status: 400 });

          const currentData = JSON.parse(record.data);
          const mergedData = { ...currentData, ...body.data };
          
          for (const field of BRIEF.fields) {
            const val = mergedData[field.key];
            if (field.required && (val === undefined || val === '')) return new Response(JSON.stringify({ error: `${field.label} is required` }), { status: 400 });
            if (field.type === 'number') {
              const num = Number(val);
              if (isNaN(num) || (field.min !== undefined && num < field.min)) return new Response(JSON.stringify({ error: `${field.label} must be a valid number` }), { status: 400 });
              mergedData[field.key] = num;
            } else {
              mergedData[field.key] = String(val);
            }
          }

          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare(`UPDATE ${BRIEF.table_prefix}records SET title = ?, data = ?, updated_at = ? WHERE id = ? AND owner_id = ?`).bind(updatedTitle, JSON.stringify(mergedData), now, id, owner_id),
            env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`)
              .bind(crypto.randomUUID(), id, owner_id, 'UPDATED', now)
          ]);
          return new Response(JSON.stringify({ item: { id, owner_id, title: updatedTitle, status: record.status, data: mergedData, created_at: record.created_at, updated_at: now } }), { headers: { 'Content-Type': 'application/json' } });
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