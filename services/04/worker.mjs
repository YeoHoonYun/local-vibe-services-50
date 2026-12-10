const BRIEF = {
  statuses: ['assigned', 'doing', 'done'],
  transitions: {
    assigned: ['doing'],
    doing: ['done'],
    done: []
  },
  fields: [
    { key: 'assignee', type: 'text', label: '담당자', required: true },
    { key: 'due_date', type: 'date', label: '기한', required: true }
  ],
  table_prefix: 's04_'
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

      if (path === '/api/items' && method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 50);
        const offset = parseInt(url.searchParams.get('offset') || '0');

        let query = `SELECT * FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`;
        const params = [identity];

        if (q) {
          query += ` AND (title LIKE ? OR data LIKE ?)`;
          params.push(`%${q}%`, `%${q}%`);
        }
        if (status) {
          query += ` AND status = ?`;
          params.push(status);
        }

        const { results } = await env.DB.prepare(query).bind(...params).all();
        const total = await env.DB.prepare(`SELECT count(*) as count FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(identity).first();

        const items = results.map(r => ({ ...r, data: JSON.parse(r.data) }));
        return new Response(JSON.stringify({ items, total: total.count }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/items' && method === 'POST') {
        const body = await request.json();
        const { title, data } = body;

        if (!title || title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Invalid title length' }), { status: 400 });
        if (!data || typeof data !== 'object') return new Response(JSON.stringify({ error: 'Invalid data' }), { status: 400 });

        for (const f of BRIEF.fields) {
          const val = data[f.key];
          if (f.required && !val) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
          if (f.type === 'date' && val && !/^\d{4}-\d{2}-\d{2}$/.test(val)) return new Response(JSON.stringify({ error: 'Invalid date format' }), { status: 400 });
        }

        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const status = BRIEF.statuses[0];
        const dataStr = JSON.stringify(data);

        await env.DB.batch([
          env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).bind(id, identity, title, status, dataStr, now, now),
          env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), id, identity, 'created', now)
        ]);

        return new Response(JSON.stringify({ item: { id, owner_id: identity, title, status, data, created_at: now, updated_at: now } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      const match = path.match(/^\/api\/items\/([^/]+)(\/(audit|transition))?$/);
      if (match) {
        const id = match[1];
        const sub = match[3];

        const record = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });

        if (sub === 'audit') {
          const audits = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC`).bind(id, identity).all();
          return new Response(JSON.stringify({ events: audits.results }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (sub === 'transition' && method === 'POST') {
          const { status } = await request.json();
          const currentStatus = record.status;
          if (!BRIEF.transitions[currentStatus]?.includes(status)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });

          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare(`UPDATE ${BRIEF.table_prefix}records SET status = ?, updated_at = ? WHERE id = ?`).bind(status, now, id),
            env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), id, identity, `transition to ${status}`, now)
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

          const title = body.title !== undefined ? body.title : record.title;
          const data = { ...JSON.parse(record.data), ...body.data };
          if (title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Invalid title length' }), { status: 400 });

          for (const f of BRIEF.fields) {
            const val = data[f.key];
            if (f.required && !val) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
            if (f.type === 'date' && val && !/^\d{4}-\d{2}-\d{2}$/.test(val)) return new Response(JSON.stringify({ error: 'Invalid date format' }), { status: 400 });
          }

          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare(`UPDATE ${BRIEF.table_prefix}records SET title = ?, data = ?, updated_at = ? WHERE id = ?`).bind(title, JSON.stringify(data), now, id),
            env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), id, identity, 'edited', now)
          ]);

          return new Response(JSON.stringify({ item: { id, owner_id: identity, title, status: record.status, data, created_at: record.created_at, updated_at: now } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'DELETE') {
          await env.DB.batch([
            env.DB.prepare(`DELETE FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity),
            env.DB.prepare(`DELETE FROM ${BRIEF.table_prefix}audit WHERE record_id = ? AND owner_id = ?`).bind(id, identity)
          ]);
          return new Response(JSON.stringify({ deleted: true }), { headers: { 'Content-Type': 'application/json' } });
        }
      }

      if (path === '/api/summary' && method === 'GET') {
        const { results } = await env.DB.prepare(`SELECT status, count(*) as count FROM ${BRIEF.table_prefix}records WHERE owner_id = ? GROUP BY status`).bind(identity).all();
        const total = await env.DB.prepare(`SELECT count(*) as count FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(identity).first();
        const by_status = {};
        results.forEach(r => by_status[r.status] = r.count);
        return new Response(JSON.stringify({ total: total.count, by_status, numeric_totals: {} }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/export.csv' && method === 'GET') {
        const { results } = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(identity).all();
        const dataRows = results.map(r => JSON.parse(r.data));
        const keys = BRIEF.fields.map(f => f.key);
        const headers = ['id', 'title', 'status', ...keys];
        const csv = [headers.join(','), ...results.map(r => {
          const d = JSON.parse(r.data);
          return headers.map(h => {
            const val = h === 'id' ? r.id : h === 'title' ? r.title : h === 'status' ? r.status : d[h] || '';
            return `"${String(val).replace(/"/g, '""')}"`;
          }).join(',');
        })].join('\n');
        return new Response(csv, { headers: { 'Content-Type': 'text/csv; charset=utf-8' } });
      }

      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    } catch (e) {
      return new Response(JSON.stringify({ error: 'Internal Server Error' }), { status: 500 });
    }
  }
};