const BRIEF = {
  statuses: ['draft', 'open', 'closed'],
  transitions: {
    draft: ['open'],
    open: ['closed'],
    closed: []
  },
  fields: [
    { key: 'question', type: 'text', label: '설문질문', required: true },
    { key: 'response_count', type: 'number', label: '응답수', required: true, min: 0 }
  ],
  table_prefix: 's15_'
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

      if (path === '/api/export.csv') {
        const records = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(owner_id).all();
        const headers = ['id', 'title', 'status', ...BRIEF.fields.map(f => f.key)];
        const csvRows = [headers.join(',')];
        records.results.forEach(r => {
          const data = JSON.parse(r.data);
          const row = [r.id, r.title, r.status, ...BRIEF.fields.map(f => data[f.key])];
          csvRows.push(row.map(v => `"${(v || '').toString().replace(/"/g, '""')}"`).join(','));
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
        
        const totalRes = await env.DB.prepare(`SELECT count(*) as count FROM ${BRIEF.table_prefix}records WHERE owner_id = ? ${q ? 'AND (title LIKE ? OR data LIKE ?)' : ''} ${status ? 'AND status = ?' : ''}`).bind(...(q ? [owner_id, `%${q}%`, `%${q}%`, ...(status ? [status] : [])] : [owner_id, ...(status ? [status] : [])])).first();
        
        sql += ` LIMIT ? OFFSET ?`;
        params.push(limit, offset);
        const items = await env.DB.prepare(sql).bind(...params).all();
        
        return new Response(JSON.stringify({
          items: items.results.map(r => ({ ...r, data: JSON.parse(r.data) })),
          total: totalRes.count
        }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/items' && method === 'POST') {
        const { title, data } = await request.json();
        if (!title || title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Title length 1-100' }), { status: 400 });
        
        const parsedData = {};
        for (const f of BRIEF.fields) {
          const val = data[f.key];
          if (f.required && (val === undefined || val === '')) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
          if (f.type === 'number') {
            const num = Number(val);
            if (isNaN(num) || (f.min !== undefined && num < f.min)) return new Response(JSON.stringify({ error: `${f.label} must be a number >= ${f.min}` }), { status: 400 });
            parsedData[f.key] = num;
          } else {
            parsedData[f.key] = String(val);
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

        const existing = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, owner_id).first();
        if (!existing) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });

        if (subPath === '/audit' && method === 'GET') {
          const audits = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC`).bind(id, owner_id).all();
          return new Response(JSON.stringify({ events: audits.results }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (subPath === '/transition' && method === 'POST') {
          const { status } = await request.json();
          const currentStatus = existing.status;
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

        if (subPath === '' && method === 'GET') {
          return new Response(JSON.stringify({ item: { ...existing, data: JSON.parse(existing.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (subPath === '' && method === 'PATCH') {
          const { title, data, status } = await request.json();
          if (status !== undefined) return new Response(JSON.stringify({ error: 'Status cannot be changed via PATCH' }), { status: 400 });
          if (title && (title.length < 1 || title.length > 100)) return new Response(JSON.stringify({ error: 'Title length 1-100' }), { status: 400 });
          if (title && (title.length < 1 || title.length > 100)) return new Response(JSON.stringify({ error: 'Title length 1-100' }), { status: 400 });
          
          const currentData = JSON.parse(existing.data);
          const newData = { ...currentData };
          if (data) {
            for (const f of BRIEF.fields) {
              if (data[f.key] !== undefined) {
                const val = data[f.key];
                if (f.type === 'number') {
                  const num = Number(val);
                  if (isNaN(num) || (f.min !== undefined && num < f.min)) return new Response(JSON.stringify({ error: `${f.label} must be a number >= ${f.min}` }), { status: 400 });
                  newData[f.key] = num;
                } else {
                  newData[f.key] = String(val);
                }
              }
            }
          }

          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare(`UPDATE ${BRIEF.table_prefix}records SET title = COALESCE(?, title), data = ?, updated_at = ? WHERE id = ? AND owner_id = ?`)
              .bind(title || null, JSON.stringify(newData), now, id, owner_id),
            env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`)
              .bind(crypto.randomUUID(), id, owner_id, 'edited', now)
          ]);

          const updated = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, owner_id).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (subPath === '' && method === 'DELETE') {
          await env.DB.prepare(`DELETE FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, owner_id).run();
          await env.DB.prepare(`DELETE FROM ${BRIEF.table_prefix}audit WHERE record_id = ? AND owner_id = ?`).bind(id, owner_id).run();
          return new Response(JSON.stringify({ deleted: true }), { headers: { 'Content-Type': 'application/json' } });
        }
      }

      return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
    } catch (e) {
      return new Response(JSON.stringify({ error: 'Internal Server Error' }), { status: 500 });
    }
  }
};