const BRIEF = {
  statuses: ['proposed', 'planned', 'released'],
  transitions: {
    proposed: ['planned'],
    planned: ['released'],
    released: []
  },
  fields: [
    { key: 'quarter', type: 'text', label: '목표분기', required: true },
    { key: 'impact', type: 'number', label: '영향도', required: true, min: 0 }
  ],
  table_prefix: 's03_'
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
      if (path === '/api/me') return Response.json({ id: identity });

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

        sql += ` ORDER BY created_at DESC LIMIT ? OFFSET ?`;
        params.push(limit, offset);

        const { results } = await env.DB.prepare(sql).bind(...params).all();
        const total = await env.DB.prepare(`SELECT count(*) as count FROM ${BRIEF.table_prefix}records WHERE owner_id = ? AND (1=1 ${q ? 'AND (title LIKE ? OR data LIKE ?)' : ''} ${status ? 'AND status = ?' : ''})`).bind(identity, ...(q ? [`%${q}%`, `%${q}%`] : []), ...(status ? [status] : [])).first();

        return Response.json({
          items: results.map(r => ({ ...r, data: JSON.parse(r.data) })),
          total: total.count
        });
      }

      if (path === '/api/items' && request.method === 'POST') {
        const { title, data } = await request.json();
        if (!title || title.length < 1 || title.length > 100) return Response.json({ error: 'Invalid title' }, { status: 400 });

        const parsedData = {};
        for (const f of BRIEF.fields) {
          const val = data[f.key];
          if (f.required && (val === undefined || val === '')) return Response.json({ error: `${f.label} is required` }, { status: 400 });
          if (f.type === 'number') {
            const num = Number(val);
            if (isNaN(num) || (f.min !== undefined && num < f.min)) return Response.json({ error: `Invalid ${f.label}` }, { status: 400 });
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
            .bind(id, identity, title, status, JSON.stringify(parsedData), now, now),
          env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`)
            .bind(crypto.randomUUID(), id, identity, 'created', now)
        ]);

        return Response.json({ item: { id, owner_id: identity, title, status, data: parsedData, created_at: now, updated_at: now } }, { status: 201 });
      }

      const itemMatch = path.match(/^\/api\/items\/([^/]+)$/);
      if (itemMatch && !path.includes('/audit') && !path.includes('/transition')) {
        const id = itemMatch[1];

        if (request.method === 'GET') {
          const item = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity).first();
          if (!item) return Response.json({ error: 'Not found' }, { status: 404 });
          return Response.json({ item: { ...item, data: JSON.parse(item.data) } });
        }

        if (request.method === 'PATCH') {
          const body = await request.json();
          if (body.status) return Response.json({ error: 'Status cannot be changed via PATCH' }, { status: 400 });
          const { title, data } = body;
          const current = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity).first();
          if (!current) return Response.json({ error: 'Not found' }, { status: 404 });

          const updatedData = { ...JSON.parse(current.data), ...data };
          for (const f of BRIEF.fields) {
            const val = updatedData[f.key];
            if (f.required && (val === undefined || val === '')) return Response.json({ error: `${f.label} is required` }, { status: 400 });
            if (f.type === 'number') {
              const num = Number(val);
              if (isNaN(num) || (f.min !== undefined && num < f.min)) return Response.json({ error: `Invalid ${f.label}` }, { status: 400 });
              updatedData[f.key] = num;
            } else {
              updatedData[f.key] = String(val);
            }
          }

          const newTitle = title || current.title;
          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare(`UPDATE ${BRIEF.table_prefix}records SET title = ?, data = ?, updated_at = ? WHERE id = ? AND owner_id = ?`).bind(newTitle, JSON.stringify(updatedData), now, id, identity),
            env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), id, identity, 'updated', now)
          ]);

          return Response.json({ item: { id, owner_id: identity, title: newTitle, status: current.status, data: updatedData, created_at: current.created_at, updated_at: now } });
        }

        if (request.method === 'DELETE') {
          const current = await env.DB.prepare(`SELECT id FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity).first();
          if (!current) return Response.json({ error: 'Not found' }, { status: 404 });
          await env.DB.prepare(`DELETE FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity).run();
          await env.DB.prepare(`DELETE FROM ${BRIEF.table_prefix}audit WHERE record_id = ? AND owner_id = ?`).bind(id, identity).run();
          return Response.json({ deleted: true });
        }
      }

      const auditMatch = path.match(/^\/api\/items\/([^/]+)\/audit$/);
      if (auditMatch && request.method === 'GET') {
        const id = auditMatch[1];
        const item = await env.DB.prepare(`SELECT id FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity).first();
        if (!item) return Response.json({ error: 'Not found' }, { status: 404 });
        const { results } = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC`).bind(id, identity).all();
        return Response.json({ events: results || [] });
      }

      const transitionMatch = path.match(/^\/api\/items\/([^/]+)\/transition$/);
      if (transitionMatch && request.method === 'POST') {
        const id = transitionMatch[1];
        const { status: nextStatus } = await request.json();
        const current = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity).first();
        if (!current) return Response.json({ error: 'Not found' }, { status: 404 });

        const allowed = BRIEF.transitions[current.status] || [];
        if (!allowed.includes(nextStatus)) return Response.json({ error: 'Invalid transition' }, { status: 409 });

        const now = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare(`UPDATE ${BRIEF.table_prefix}records SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?`).bind(nextStatus, now, id, identity),
          env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), id, identity, `transition to ${nextStatus}`, now)
        ]);

        const updated = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity).first();
        return Response.json({ item: { ...updated, data: JSON.parse(updated.data) } });
      }

      if (path === '/api/summary' && request.method === 'GET') {
        const { results } = await env.DB.prepare(`SELECT status, count(*) as count FROM ${BRIEF.table_prefix}records WHERE owner_id = ? GROUP BY status`).bind(identity).all();
        const total = await env.DB.prepare(`SELECT count(*) as count FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(identity).first();
        
        const byStatus = {};
        results.forEach(r => byStatus[r.status] = r.count);

        const numericTotals = {};
        const records = await env.DB.prepare(`SELECT data FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(identity).all();
        BRIEF.fields.filter(f => f.type === 'number').forEach(f => {
          let sum = 0;
          records.results.forEach(r => {
            const d = JSON.parse(r.data);
            sum += (Number(d[f.key]) || 0);
          });
          numericTotals[f.key] = sum;
        });

        return Response.json({ total: total.count, by_status: byStatus, numeric_totals: numericTotals });
      }

      if (path === '/api/export.csv' && request.method === 'GET') {
        const { results } = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(identity).all();
        const fieldKeys = BRIEF.fields.map(f => f.key);
        const headers = ['id', 'title', 'status', ...fieldKeys];
        const csvRows = [headers.join(',')];

        results.forEach(r => {
          const d = JSON.parse(r.data);
          const row = [r.id, r.title, r.status, ...fieldKeys.map(k => d[k])];
          csvRows.push(row.map(v => `"${String(v || '').replace(/"/g, '""')}"`).join(','));
        });

        return new Response(csvRows.join('\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename=roadmap.csv' } });
      }

      return Response.json({ error: 'Not found' }, { status: 404 });
    } catch (e) {
      return Response.json({ error: 'Internal Server Error' }, { status: 500 });
    }
  }
};