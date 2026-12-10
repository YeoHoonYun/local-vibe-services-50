const BRIEF = {
  statuses: ['active', 'low_stock', 'archived'],
  transitions: {
    'active': ['low_stock'],
    'low_stock': ['archived'],
    'archived': []
  },
  fields: [
    { key: 'sku', type: 'text', label: '상품코드', required: true },
    { key: 'quantity', type: 'number', label: '재고수량', required: true, min: 1 }
  ],
  unique_fields: ['sku']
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
        const { results } = await env.DB.prepare('SELECT status, data FROM s16_records WHERE owner_id = ?').bind(userId).all();
        const summary = { total: results.length, by_status: {}, numeric_totals: {} };
        results.forEach(row => {
          summary.by_status[row.status] = (summary.by_status[row.status] || 0) + 1;
          const data = JSON.parse(row.data);
          BRIEF.fields.filter(f => f.type === 'number').forEach(f => {
            const val = parseFloat(data[f.key]);
            if (!isNaN(val)) summary.numeric_totals[f.key] = (summary.numeric_totals[f.key] || 0) + val;
          });
        });
        return new Response(JSON.stringify(summary), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/export.csv') {
        const { results } = await env.DB.prepare('SELECT * FROM s16_records WHERE owner_id = ?').bind(userId).all();
        const domainKeys = BRIEF.fields.map(f => f.key);
        const headers = ['id', 'title', 'status', ...domainKeys];
        const rows = results.map(r => {
          const d = JSON.parse(r.data);
          return headers.map(h => {
            const val = h === 'id' ? r.id : h === 'title' ? r.title : h === 'status' ? r.status : d[h] || '';
            return `"${String(val).replace(/"/g, '""')}"`;
          }).join(',');
        });
        return new Response([headers.join(','), ...rows].join('\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8' } });
      }

      if (path === '/api/items' && method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 50);
        const offset = parseInt(url.searchParams.get('offset') || '0');

        let sql = 'SELECT * FROM s16_records WHERE owner_id = ?';
        const params = [userId];
        if (q) { sql += ' AND (title LIKE ? OR data LIKE ?)'; params.push(`%${q}%`, `%${q}%`); }
        if (status) { sql += ' AND status = ?'; params.push(status); }
        
        const { results: items } = await env.DB.prepare(sql).bind(...params).all();
        const total = items.length; // Simple total for this scope
        const sliced = items.slice(offset, offset + limit).map(r => ({ ...r, data: JSON.parse(r.data) }));
        return new Response(JSON.stringify({ items: sliced, total }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/items' && method === 'POST') {
        const body = await request.json();
        const { title, data } = body;
        if (!title || title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Title length 1-100' }), { status: 400 });
        if (!data || typeof data !== 'object') return new Response(JSON.stringify({ error: 'Invalid data' }), { status: 400 });

        for (const f of BRIEF.fields) {
          const val = data[f.key];
          if (f.required && (val === undefined || val === '')) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
          if (f.type === 'number' && isNaN(parseFloat(val))) return new Response(JSON.stringify({ error: `${f.label} must be a number` }), { status: 400 });
          if (f.min !== undefined && parseFloat(val) < f.min) return new Response(JSON.stringify({ error: `${f.label} min ${f.min}` }), { status: 400 });
        }

        for (const uf of BRIEF.unique_fields) {
          const { results } = await env.DB.prepare('SELECT id FROM s16_records WHERE owner_id = ? AND JSON_EXTRACT(data, ?) = ?').bind(userId, `$.${uf}`, data[uf]).all();
          if (results.length > 0) return new Response(JSON.stringify({ error: `${uf} duplicate` }), { status: 409 });
        }

        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const status = BRIEF.statuses[0];
        const record = { id, owner_id: userId, title, status, data: JSON.stringify(data), created_at: now, updated_at: now };
        
        await env.DB.batch([
          env.DB.prepare('INSERT INTO s16_records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?,?,?,?,?,?,?)').bind(record.id, record.owner_id, record.title, record.status, record.data, record.created_at, record.updated_at),
          env.DB.prepare('INSERT INTO s16_audit (id, record_id, owner_id, event, created_at) VALUES (?,?,?,?,?)').bind(crypto.randomUUID(), record.id, userId, 'CREATE', now)
        ]);

        return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      const itemMatch = path.match(/^\/api\/items\/([^/]+)$/);
      const auditMatch = path.match(/^\/api\/items\/([^/]+)\/audit$/);
      const transMatch = path.match(/^\/api\/items\/([^/]+)\/transition$/);

      if (auditMatch) {
        const id = auditMatch[1];
        const item = await env.DB.prepare('SELECT id FROM s16_records WHERE id = ? AND owner_id = ?').bind(id, userId).first();
        if (!item) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
        const { results: events } = await env.DB.prepare('SELECT * FROM s16_audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC').bind(id, userId).all();
        return new Response(JSON.stringify({ events }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (transMatch && method === 'POST') {
        const id = transMatch[1];
        const { status: newStatus } = await request.json();
        const item = await env.DB.prepare('SELECT * FROM s16_records WHERE id = ? AND owner_id = ?').bind(id, userId).first();
        if (!item) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
        
        const allowed = BRIEF.transitions[item.status] || [];
        if (!allowed.includes(newStatus)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });

        const now = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare('UPDATE s16_records SET status = ?, updated_at = ? WHERE id = ?').bind(newStatus, now, id),
          env.DB.prepare('INSERT INTO s16_audit (id, record_id, owner_id, event, created_at) VALUES (?,?,?,?,?)').bind(crypto.randomUUID(), id, userId, `TRANSITION:${item.status}->${newStatus}`, now)
        ]);

        const updated = await env.DB.prepare('SELECT * FROM s16_records WHERE id = ?').bind(id).first();
        return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (itemMatch) {
        const id = itemMatch[1];
        if (method === 'GET') {
          const item = await env.DB.prepare('SELECT * FROM s16_records WHERE id = ? AND owner_id = ?').bind(id, userId).first();
          if (!item) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
          return new Response(JSON.stringify({ item: { ...item, data: JSON.parse(item.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }
        if (method === 'PATCH') {
          const body = await request.json();
          const { title, data: newData, status } = body;
          if (status) return new Response(JSON.stringify({ error: 'Status change via PATCH forbidden' }), { status: 400 });
          
          const item = await env.DB.prepare('SELECT * FROM s16_records WHERE id = ? AND owner_id = ?').bind(id, userId).first();
          if (!item) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });

          let currentData = JSON.parse(item.data);
          if (newData) currentData = { ...currentData, ...newData };
          
          for (const f of BRIEF.fields) {
            const val = currentData[f.key];
            if (f.required && (val === undefined || val === '')) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
            if (f.type === 'number' && isNaN(parseFloat(val))) return new Response(JSON.stringify({ error: `${f.label} must be a number` }), { status: 400 });
            if (f.min !== undefined && parseFloat(val) < f.min) return new Response(JSON.stringify({ error: `${f.label} min ${f.min}` }), { status: 400 });
          }

          for (const uf of BRIEF.unique_fields) {
            const { results } = await env.DB.prepare('SELECT id FROM s16_records WHERE owner_id = ? AND JSON_EXTRACT(data, ?) = ? AND id != ?').bind(userId, `$.${uf}`, currentData[uf], id).all();
            if (results.length > 0) return new Response(JSON.stringify({ error: `${uf} duplicate` }), { status: 409 });
          }

          const now = new Date().toISOString();
          const finalTitle = title || item.title;
          await env.DB.batch([
            env.DB.prepare('UPDATE s16_records SET title = ?, data = ?, updated_at = ? WHERE id = ?').bind(finalTitle, JSON.stringify(currentData), now, id),
            env.DB.prepare('INSERT INTO s16_audit (id, record_id, owner_id, event, created_at) VALUES (?,?,?,?,?)').bind(crypto.randomUUID(), id, userId, 'EDIT', now)
          ]);

          const updated = await env.DB.prepare('SELECT * FROM s16_records WHERE id = ?').bind(id).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }
        if (method === 'DELETE') {
          const item = await env.DB.prepare('SELECT id FROM s16_records WHERE id = ? AND owner_id = ?').bind(id, userId).first();
          if (!item) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
          await env.DB.batch([
            env.DB.prepare('DELETE FROM s16_records WHERE id = ?').bind(id),
            env.DB.prepare('DELETE FROM s16_audit WHERE record_id = ?').bind(id)
          ]);
          return new Response(JSON.stringify({ deleted: true }), { headers: { 'Content-Type': 'application/json' } });
        }
      }

      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    } catch (e) {
      return new Response(JSON.stringify({ error: 'Internal Server Error' }), { status: 500 });
    }
  }
};