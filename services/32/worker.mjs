const BRIEF = {
  statuses: ['requested', 'active', 'expired'],
  transitions: {
    requested: ['active'],
    active: ['expired'],
    expired: []
  },
  fields: [
    { key: 'vendor', type: 'text', label: '공급사', required: true },
    { key: 'seats', type: 'number', label: '좌석수', required: true, min: 1 }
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
      // GET /api/me
      if (path === '/api/me' && method === 'GET') {
        return new Response(JSON.stringify({ id: owner_id }), { headers: { 'Content-Type': 'application/json' } });
      }

      // GET /api/summary
      if (path === '/api/summary' && method === 'GET') {
        const records = await env.DB.prepare('SELECT status, data FROM s32_records WHERE owner_id = ?').bind(owner_id).all();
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
        const records = await env.DB.prepare('SELECT * FROM s32_records WHERE owner_id = ?').bind(owner_id).all();
        const headers = ['id', 'title', 'status', ...BRIEF.fields.map(f => f.key)];
        const csvRows = [headers.join(',')];
        
        records.results.forEach(r => {
          const data = JSON.parse(r.data);
          const row = [r.id, r.title, r.status, ...BRIEF.fields.map(f => data[f.key])];
          csvRows.push(row.map(val => `"${(val || '').toString().replace(/"/g, '""')}"`).join(','));
        });
        
        return new Response(csvRows.join('\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8' } });
      }

      // GET /api/items
      if (path === '/api/items' && method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 50);
        const offset = parseInt(url.searchParams.get('offset') || '0');

        let sql = 'SELECT * FROM s32_records WHERE owner_id = ?';
        const params = [owner_id];

        if (q) {
          sql += ' AND (title LIKE ? OR data LIKE ?)';
          params.push(`%${q}%`, `%${q}%`);
        }
        if (status) {
          sql += ' AND status = ?';
          params.push(status);
        }

        sql += ' LIMIT ? OFFSET ?';
        params.push(limit, offset);

        const { results } = await env.DB.prepare(sql).bind(...params).all();
        const total = await env.DB.prepare('SELECT count(*) as count FROM s32_records WHERE owner_id = ?').bind(owner_id).first();

        return new Response(JSON.stringify({
          items: results.map(r => ({ ...r, data: JSON.parse(r.data) })),
          total: total.count
        }), { headers: { 'Content-Type': 'application/json' } });
      }

      // POST /api/items
      if (path === '/api/items' && method === 'POST') {
        const body = await request.json();
        const { title, data } = body;

        if (!title || title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Title length 1-100 required' }), { status: 400 });
        
        const processedData = {};
        for (const field of BRIEF.fields) {
          const val = data[field.key];
          if (field.required && (val === undefined || val === '')) return new Response(JSON.stringify({ error: `${field.label} is required` }), { status: 400 });
          if (field.type === 'number') {
            const num = Number(val);
            if (isNaN(num) || (field.min !== undefined && num < field.min)) return new Response(JSON.stringify({ error: `${field.label} must be a number >= ${field.min}` }), { status: 400 });
            processedData[field.key] = num;
          } else {
            processedData[field.key] = String(val).trim();
          }
        }

        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const status = BRIEF.statuses[0];

        await env.DB.batch([
          env.DB.prepare('INSERT INTO s32_records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, owner_id, title, status, JSON.stringify(processedData), now, now),
          env.DB.prepare('INSERT INTO s32_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, owner_id, 'created', now)
        ]);

        return new Response(JSON.stringify({ item: { id, owner_id, title, status, data: processedData, created_at: now, updated_at: now } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      // Match /api/items/:id/audit
      if (path.match(/^\/api\/items\/[^/]+\/audit$/) && method === 'GET') {
        const id = path.split('/')[3];
        const record = await env.DB.prepare('SELECT 1 FROM s32_records WHERE id = ? AND owner_id = ?').bind(id, owner_id).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });

        const { results } = await env.DB.prepare('SELECT * FROM s32_audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC').bind(id, owner_id).all();
        return new Response(JSON.stringify({ events: results }), { headers: { 'Content-Type': 'application/json' } });
      }

      // Match /api/items/:id/transition
      if (path.match(/^\/api\/items\/[^/]+\/transition$/) && method === 'POST') {
        const id = path.split('/')[3];
        const { status: newStatus } = await request.json();
        
        const record = await env.DB.prepare('SELECT * FROM s32_records WHERE id = ? AND owner_id = ?').bind(id, owner_id).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });

        const allowed = BRIEF.transitions[record.status] || [];
        if (!allowed.includes(newStatus)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });

        const now = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare('UPDATE s32_records SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(newStatus, now, id, owner_id),
          env.DB.prepare('INSERT INTO s32_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, owner_id, `transition to ${newStatus}`, now)
        ]);

        const updated = await env.DB.prepare('SELECT * FROM s32_records WHERE id = ? AND owner_id = ?').bind(id, owner_id).first();
        return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
      }

      // Match /api/items/:id
      if (path.match(/^\/api\/items\/[^/]+$/)) {
        const id = path.split('/')[3];
        
        if (method === 'GET') {
          const record = await env.DB.prepare('SELECT * FROM s32_records WHERE id = ? AND owner_id = ?').bind(id, owner_id).first();
          if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
          return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'PATCH') {
          const body = await request.json();
          const { title, data: updateData } = body;
          if (body.status) return new Response(JSON.stringify({ error: 'Direct status change forbidden' }), { status: 400 });

          const record = await env.DB.prepare('SELECT * FROM s32_records WHERE id = ? AND owner_id = ?').bind(id, owner_id).first();
          if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });

          let currentData = JSON.parse(record.data);
          let finalTitle = title || record.title;
          
          if (updateData) {
            for (const field of BRIEF.fields) {
              const val = updateData[field.key];
              if (val === undefined) continue;
              if (field.required && (val === '' || val === null)) return new Response(JSON.stringify({ error: `${field.label} is required` }), { status: 400 });
              if (field.type === 'number') {
                const num = Number(val);
                if (isNaN(num) || (field.min !== undefined && num < field.min)) return new Response(JSON.stringify({ error: `${field.label} must be a number >= ${field.min}` }), { status: 400 });
                currentData[field.key] = num;
              } else {
                currentData[field.key] = String(val).trim();
              }
            }
          }

          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare('UPDATE s32_records SET title = ?, data = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(finalTitle, JSON.stringify(currentData), now, id, owner_id),
            env.DB.prepare('INSERT INTO s32_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, owner_id, 'updated', now)
          ]);

          return new Response(JSON.stringify({ item: { id, owner_id, title: finalTitle, status: record.status, data: currentData, created_at: record.created_at, updated_at: now } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'DELETE') {
          const record = await env.DB.prepare('SELECT 1 FROM s32_records WHERE id = ? AND owner_id = ?').bind(id, owner_id).first();
          if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });

          await env.DB.batch([
            env.DB.prepare('DELETE FROM s32_records WHERE id = ? AND owner_id = ?').bind(id, owner_id),
            env.DB.prepare('DELETE FROM s32_audit WHERE record_id = ? AND owner_id = ?').bind(id, owner_id)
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