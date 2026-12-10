const BRIEF = {
  statuses: ['new', 'indexed', 'archived'],
  transitions: {
    'new': ['indexed'],
    'indexed': ['archived'],
    'archived': []
  },
  fields: [
    { key: 'source_url', type: 'url', label: '문서출처', required: true },
    { key: 'chunk_count', type: 'number', label: '청크수', required: true, min: 0 }
  ],
  table_prefix: 's48_'
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const identity = request.headers.get('oai-authenticated-user-id');

    if (path === '/') {
      return new Response(env.UI_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }

    if (!identity) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });

    try {
      if (path === '/api/me') {
        return Response.json({ id: identity });
      }

      if (path === '/api/items' && request.method === 'GET') {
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

        sql += ` LIMIT ? OFFSET ?`;
        params.push(limit, offset);

        const { results } = await env.DB.prepare(sql).bind(...params).all();
        const total = await env.DB.prepare(`SELECT count(*) as count FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(identity).first();

        return Response.json({
          items: results.map(r => ({ ...r, data: JSON.parse(r.data) })),
          total: total.count
        });
      }

      if (path === '/api/items' && request.method === 'POST') {
        const { title, data } = await request.json();
        if (!title || title.length < 1 || title.length > 100) return Response.json({ error: 'Invalid title length (1-100)' }, { status: 400 });
        if (!data || typeof data !== 'object') return Response.json({ error: 'Invalid data' }, { status: 400 });

        for (const field of BRIEF.fields) {
          const val = data[field.key];
          if (field.required && (val === undefined || val === null || val === '')) return Response.json({ error: `${field.label} is required` }, { status: 400 });
          if (field.type === 'url') {
            try {
              const u = new URL(val);
              if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error();
            } catch (e) { return Response.json({ error: `Invalid ${field.label} URL` }, { status: 400 }); }
          }
          if (field.type === 'number') {
            const n = Number(val);
            if (isNaN(n) || n < (field.min ?? 0)) return Response.json({ error: `${field.label} must be a non-negative number` }, { status: 400 });
          }
        }

        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const status = BRIEF.statuses[0];
        const dataStr = JSON.stringify(data);

        await env.DB.batch([
          env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).bind(id, identity, title, status, dataStr, now, now),
          env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), id, identity, 'CREATE', now)
        ]);

        return Response.json({ item: { id, owner_id: identity, title, status, data, created_at: now, updated_at: now } }, { status: 201 });
      }

      const idMatch = path.match(/^\/api\/items\/([^/]+)$/);
      const actionMatch = path.match(/^\/api\/items\/([^/]+)\/([^/]+)$/);

      if (idMatch) {
        const id = idMatch[1];
        const record = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity).first();
        if (!record) return new Response(null, { status: 404 });

        if (request.method === 'GET') {
          return Response.json({ item: { ...record, data: JSON.parse(record.data) } });
        }

        if (request.method === 'PATCH') {
          const body = await request.json();
          if (body.status !== undefined) return Response.json({ error: 'Status changes must use /transition' }, { status: 409 });
          const { title, data } = body;
          if (title !== undefined && (title.length < 1 || title.length > 100)) return Response.json({ error: 'Invalid title length' }, { status: 400 });
          
          let updatedData = { ...JSON.parse(record.data) };
          if (data) {
            for (const [k, v] of Object.entries(data)) {
              const field = BRIEF.fields.find(f => f.key === k);
              if (!field) continue;
              if (field.type === 'url') {
                try {
                  const u = new URL(v);
                  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error();
                } catch (e) { return Response.json({ error: `Invalid ${field.label} URL` }, { status: 400 }); }
              }
              if (field.type === 'number') {
                const n = Number(v);
                if (isNaN(n) || n < (field.min ?? 0)) return Response.json({ error: `${field.label} must be a non-negative number` }, { status: 400 });
              }
              updatedData[k] = v;
            }
          }

          const now = new Date().toISOString();
          const finalTitle = title ?? record.title;
          const finalDataStr = JSON.stringify(updatedData);

          await env.DB.batch([
            env.DB.prepare(`UPDATE ${BRIEF.table_prefix}records SET title = ?, data = ?, updated_at = ? WHERE id = ? AND owner_id = ?`).bind(finalTitle, finalDataStr, now, id, identity),
            env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), id, identity, 'UPDATE', now)
          ]);

          return Response.json({ item: { ...record, title: finalTitle, data: updatedData, updated_at: now } });
        }

        if (request.method === 'DELETE') {
          await env.DB.batch([
            env.DB.prepare(`DELETE FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity),
            env.DB.prepare(`DELETE FROM ${BRIEF.table_prefix}audit WHERE record_id = ? AND owner_id = ?`).bind(id, identity)
          ]);
          return Response.json({ deleted: true });
        }
      }

      if (actionMatch) {
        const [_, id, action] = actionMatch;
        const record = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity).first();
        if (!record) return new Response(null, { status: 404 });

        if (action === 'audit' && request.method === 'GET') {
          const events = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC`).bind(id, identity).all();
          return Response.json({ events: events.results });
        }

        if (action === 'transition' && request.method === 'POST') {
          const { status } = await request.json();
          const allowed = BRIEF.transitions[record.status] || [];
          if (!allowed.includes(status)) return Response.json({ error: 'Invalid transition' }, { status: 409 });

          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare(`UPDATE ${BRIEF.table_prefix}records SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?`).bind(status, now, id, identity),
            env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), id, identity, `TRANSITION_${status}`, now)
          ]);

          const updated = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity).first();
          return Response.json({ item: { ...updated, data: JSON.parse(updated.data) } });
        }
      }

      if (path === '/api/summary' && request.method === 'GET') {
        const { results } = await env.DB.prepare(`SELECT status, data FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(identity).all();
        const by_status = {};
        const numeric_totals = {};
        
        results.forEach(r => {
          by_status[r.status] = (by_status[r.status] || 0) + 1;
          const data = JSON.parse(r.data);
          BRIEF.fields.filter(f => f.type === 'number').forEach(f => {
            numeric_totals[f.key] = (numeric_totals[f.key] || 0) + Number(data[f.key] || 0);
          });
        });

        return Response.json({ total: results.length, by_status, numeric_totals });
      }

      if (path === '/api/export.csv' && request.method === 'GET') {
        const { results } = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(identity).all();
        const fieldKeys = BRIEF.fields.map(f => f.key);
        const headers = ['id', 'title', 'status', ...fieldKeys];
        
        const csvRows = [headers.join(',')];
        results.forEach(r => {
          const data = JSON.parse(r.data);
          const row = [r.id, r.title, r.status, ...fieldKeys.map(k => data[k])];
          csvRows.push(row.map(v => `"${(v || '').toString().replace(/"/g, '""')}"`).join(','));
        });

        return new Response(csvRows.join('\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename=export.csv' } });
      }

      return new Response(null, { status: 404 });
    } catch (e) {
      return Response.json({ error: 'Internal Server Error' }, { status: 500 });
    }
  }
};