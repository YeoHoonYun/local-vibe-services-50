const BRIEF = {
  statuses: ['draft', 'scheduled', 'published'],
  transitions: {
    draft: ['scheduled'],
    scheduled: ['published'],
    published: []
  },
  fields: [
    { key: 'slug', type: 'text', label: '글주소', required: true },
    { key: 'body', type: 'text', label: '본문', required: true }
  ],
  unique_fields: ['slug']
};

const generateId = () => crypto.randomUUID();
const getNow = () => new Date().toISOString();

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const userId = request.headers.get('oai-authenticated-user-id');

    if (path === '/') {
      return new Response(env.UI_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }

    if (!userId) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });

    try {
      // GET /api/me
      if (path === '/api/me') {
        return new Response(JSON.stringify({ id: userId }), { headers: { 'Content-Type': 'application/json' } });
      }

      // GET /api/summary
      if (path === '/api/summary') {
        const { results: rows } = await env.DB.prepare('SELECT status, COUNT(*) as count FROM s12_records WHERE owner_id = ? GROUP BY status').bind(userId).all();
        const { results: totalRows } = await env.DB.prepare('SELECT COUNT(*) as total FROM s12_records WHERE owner_id = ?').bind(userId).all();
        const { results: allRecords } = await env.DB.prepare('SELECT data FROM s12_records WHERE owner_id = ?').bind(userId).all();
        const by_status = {};
        rows.forEach(r => by_status[r.status] = r.count);
        const numeric_totals = {};
        allRecords.forEach(r => {
          const d = JSON.parse(r.data);
          for (const k in d) if (typeof d[k] === 'number') numeric_totals[k] = (numeric_totals[k] || 0) + d[k];
        });
        return new Response(JSON.stringify({ total: totalRows[0]?.total || 0, by_status, numeric_totals }), { headers: { 'Content-Type': 'application/json' } });
      }

      // GET /api/export.csv
      if (path === '/api/export.csv') {
        const { results } = await env.DB.prepare('SELECT * FROM s12_records WHERE owner_id = ?').bind(userId).all();
        if (!results.length) return new Response('id,title,status,slug,body', { headers: { 'Content-Type': 'text/csv' } });
        const headers = ['id', 'title', 'status', ...BRIEF.unique_fields, 'body'];
        const csv = [headers.join(','), ...results.map(r => {
          const d = JSON.parse(r.data);
          return [r.id, `"${r.title.replace(/"/g, '""')}"`, r.status, `"${d.slug.replace(/"/g, '""')}"`, `"${d.body.replace(/"/g, '""')}"`].join(',');
        })].join('\n');
        return new Response(csv, { headers: { 'Content-Type': 'text/csv' } });
      }

      // GET /api/items
      if (path === '/api/items' && request.method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 50);
        const offset = parseInt(url.searchParams.get('offset') || '0');

        let sql = 'SELECT * FROM s12_records WHERE owner_id = ?';
        const params = [userId];
        if (status) { sql += ' AND status = ?'; params.push(status); }
        if (q) { sql += ' AND (title LIKE ? OR data LIKE ?)'; params.push(`%${q}%`, `%${q}%`); }
        
        sql += ' LIMIT ? OFFSET ?';
        params.push(limit, offset);

        const { results } = await env.DB.prepare(sql).bind(...params).all();
        const { results: countRes } = await env.DB.prepare('SELECT COUNT(*) as total FROM s12_records WHERE owner_id = ?' + (status ? ' AND status = ?' : '') + (q ? ' AND (title LIKE ? OR data LIKE ?)' : '')).bind(userId, ...(status ? [status] : []), ...(q ? [`%${q}%`, `%${q}%`] : [])).all();

        return new Response(JSON.stringify({ 
          items: results.map(r => ({ ...r, data: JSON.parse(r.data) })), 
          total: countRes[0]?.total || 0 
        }), { headers: { 'Content-Type': 'application/json' } });
      }

      // POST /api/items
      if (path === '/api/items' && request.method === 'POST') {
        const { title, data } = await request.json();
        if (!title || title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Title length 1-100 required' }), { status: 400 });
        
        for (const f of BRIEF.fields) {
          if (f.required && !data[f.key]) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
        }

        for (const uf of BRIEF.unique_fields) {
          const { results } = await env.DB.prepare('SELECT id FROM s12_records WHERE owner_id = ? AND JSON_EXTRACT(data, ?) = ?').bind(userId, `$.${uf}`, data[uf]).all();
          if (results.length) return new Response(JSON.stringify({ error: `${uf} must be unique` }), { status: 409 });
        }

        const id = generateId();
        const now = getNow();
        const status = BRIEF.statuses[0];
        const record = { id, title, status, data: JSON.stringify(data), created_at: now, updated_at: now };

        await env.DB.batch([
          env.DB.prepare('INSERT INTO s12_records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, userId, title, status, record.data, now, now),
          env.DB.prepare('INSERT INTO s12_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(generateId(), id, userId, 'CREATE', now)
        ]);

        return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      // Specific routes for /api/items/:id
      const match = path.match(/^\/api\/items\/([^/]+)(\/(audit|transition))?$/);
      if (match) {
        const id = match[1];
        const sub = match[3];
        const { results: [record] } = await env.DB.prepare('SELECT * FROM s12_records WHERE id = ? AND owner_id = ?').bind(id, userId).all();
        if (!record) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });

        if (sub === 'audit') {
          const { results: events } = await env.DB.prepare('SELECT * FROM s12_audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC').bind(id, userId).all();
          return new Response(JSON.stringify({ events }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (sub === 'transition' && request.method === 'POST') {
          const { status } = await request.json();
          const currentStatus = record.status;
          const allowed = BRIEF.transitions[currentStatus] || [];
          if (!allowed.includes(status)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });

          const now = getNow();
          await env.DB.batch([
            env.DB.prepare('UPDATE s12_records SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(status, now, id, userId),
            env.DB.prepare('INSERT INTO s12_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(generateId(), id, userId, `TRANSITION_${status}`, now)
          ]);
          
          const { results: [updated] } = await env.DB.prepare('SELECT * FROM s12_records WHERE id = ? AND owner_id = ?').bind(id, userId).all();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (request.method === 'GET') {
          return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (request.method === 'PATCH') {
          const body = await request.json();
          if (body.status) return new Response(JSON.stringify({ error: 'Status change via PATCH forbidden' }), { status: 400 });
          const { title, data: newData } = body;
          
          let updatedTitle = title || record.title;
          if (updatedTitle.length < 1 || updatedTitle.length > 100) return new Response(JSON.stringify({ error: 'Title length 1-100 required' }), { status: 400 });

          const currentData = JSON.parse(record.data);
          const mergedData = { ...currentData, ...newData };
          
          for (const f of BRIEF.fields) {
            if (f.required && !mergedData[f.key]) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
          }

          for (const uf of BRIEF.unique_fields) {
            const { results } = await env.DB.prepare('SELECT id FROM s12_records WHERE owner_id = ? AND JSON_EXTRACT(data, ?) = ? AND id != ?').bind(userId, `$.${uf}`, mergedData[uf], id).all();
            if (results.length) return new Response(JSON.stringify({ error: `${uf} must be unique` }), { status: 409 });
          }

          const now = getNow();
          await env.DB.batch([
            env.DB.prepare('UPDATE s12_records SET title = ?, data = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(updatedTitle, JSON.stringify(mergedData), now, id, userId),
            env.DB.prepare('INSERT INTO s12_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(generateId(), id, userId, 'EDIT', now)
          ]);

          const { results: [updated] } = await env.DB.prepare('SELECT * FROM s12_records WHERE id = ? AND owner_id = ?').bind(id, userId).all();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (request.method === 'DELETE') {
          await env.DB.batch([
            env.DB.prepare('DELETE FROM s12_records WHERE id = ? AND owner_id = ?').bind(id, userId),
            env.DB.prepare('DELETE FROM s12_audit WHERE record_id = ? AND owner_id = ?').bind(id, userId)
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