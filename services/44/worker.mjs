const BRIEF = {
  statuses: ['pending', 'checking', 'passed'],
  transitions: {
    'pending': ['checking'],
    'checking': ['passed'],
    'passed': []
  },
  fields: [
    { key: 'dataset', type: 'text', label: '데이터셋', required: true },
    { key: 'failure_count', type: 'number', label: '오류수', required: true, min: 0 }
  ]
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
      // GET /api/me
      if (path === '/api/me' && method === 'GET') {
        return new Response(JSON.stringify({ id: identity }), { headers: { 'Content-Type': 'application/json' } });
      }

      // GET /api/summary
      if (path === '/api/summary' && method === 'GET') {
        const total = await env.DB.prepare('SELECT count(*) as count FROM s44_records WHERE owner_id = ?').bind(identity).first();
        const byStatus = await env.DB.prepare('SELECT status, count(*) as count FROM s44_records WHERE owner_id = ? GROUP BY status').bind(identity).all();
        const allRecords = await env.DB.prepare('SELECT data FROM s44_records WHERE owner_id = ?').bind(identity).all();
        const numericTotals = {};
        BRIEF.fields.filter(f => f.type === 'number').forEach(f => {
          numericTotals[f.key] = allRecords.results.reduce((sum, r) => sum + Number(JSON.parse(r.data)[f.key] || 0), 0);
        });

        const statusMap = {};
        byStatus.results.forEach(r => statusMap[r.status] = r.count);

        return new Response(JSON.stringify({
          total: total.count,
          by_status: statusMap,
          numeric_totals: numericTotals
        }), { headers: { 'Content-Type': 'application/json' } });
      }

      // GET /api/export.csv
      if (path === '/api/export.csv' && method === 'GET') {
        const records = await env.DB.prepare('SELECT * FROM s44_records WHERE owner_id = ?').bind(identity).all();
        const rows = records.results;
        const headers = ['id', 'title', 'status', ...BRIEF.fields.map(f => f.key)];
        const csvRows = [headers.join(',')];

        for (const r of rows) {
          const data = JSON.parse(r.data);
          const row = [r.id, r.title, r.status, ...BRIEF.fields.map(f => data[f.key])];
          csvRows.push(row.map(v => `"${String(v || '').replace(/"/g, '""')}"`).join(','));
        }
        return new Response(csvRows.join('\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8' } });
      }

      // /api/items/:id/audit
      if (path.match(/^\/api\/items\/[^/]+\/audit$/) && method === 'GET') {
        const id = path.split('/')[3];
        const record = await env.DB.prepare('SELECT id FROM s44_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
        const audits = await env.DB.prepare('SELECT * FROM s44_audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC').bind(id, identity).all();
        return new Response(JSON.stringify({ events: audits.results }), { headers: { 'Content-Type': 'application/json' } });
      }

      // /api/items/:id/transition
      if (path.match(/^\/api\/items\/[^/]+\/transition$/) && method === 'POST') {
        const id = path.split('/')[3];
        const body = await request.json();
        const newStatus = body.status;

        const record = await env.DB.prepare('SELECT * FROM s44_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });

        const allowed = BRIEF.transitions[record.status] || [];
        if (!allowed.includes(newStatus)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });

        const now = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare('UPDATE s44_records SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(newStatus, now, id, identity),
          env.DB.prepare('INSERT INTO s44_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, identity, `transition_to_${newStatus}`, now)
        ]);

        const updated = await env.DB.prepare('SELECT * FROM s44_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
      }

      // /api/items/:id
      if (path.match(/^\/api\/items\/[^/]+$/)) {
        const id = path.split('/')[3];
        const record = await env.DB.prepare('SELECT * FROM s44_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });

        if (method === 'GET') {
          return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'PATCH') {
          const body = await request.json();
          if (body.status) return new Response(JSON.stringify({ error: 'Direct status change forbidden' }), { status: 400 });

          const title = body.title !== undefined ? body.title : record.title;
          if (title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Title length 1-100' }), { status: 400 });

          const data = { ...JSON.parse(record.data), ...body.data };
          for (const f of BRIEF.fields) {
            const val = data[f.key];
            if (f.required && (val === undefined || val === '')) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
            if (f.type === 'number') {
              const num = Number(val);
              if (isNaN(num) || num < (f.min || 0)) return new Response(JSON.stringify({ error: `${f.label} must be a non-negative number` }), { status: 400 });
            }
          }

          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare('UPDATE s44_records SET title = ?, data = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(title, JSON.stringify(data), now, id, identity),
            env.DB.prepare('INSERT INTO s44_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, identity, 'edit', now)
          ]);

          const updated = await env.DB.prepare('SELECT * FROM s44_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'DELETE') {
          await env.DB.batch([
            env.DB.prepare('DELETE FROM s44_records WHERE id = ? AND owner_id = ?').bind(id, identity),
            env.DB.prepare('DELETE FROM s44_audit WHERE record_id = ? AND owner_id = ?').bind(id, identity)
          ]);
          return new Response(JSON.stringify({ deleted: true }), { headers: { 'Content-Type': 'application/json' } });
        }
      }

      // /api/items
      if (path === '/api/items') {
        if (method === 'GET') {
          const urlParams = new URLSearchParams(url.search);
          const q = urlParams.get('q') || '';
          const status = urlParams.get('status') || '';
          const limit = Math.min(parseInt(urlParams.get('limit') || '50'), 50);
          const offset = parseInt(urlParams.get('offset') || '0');

          let sql = 'SELECT * FROM s44_records WHERE owner_id = ?';
          const binds = [identity];

          if (q) {
            sql += ' AND (title LIKE ? OR data LIKE ?)';
            binds.push(`%${q}%`, `%${q}%`);
          }
          if (status) {
            sql += ' AND status = ?';
            binds.push(status);
          }

          const total = await env.DB.prepare('SELECT count(*) as count FROM s44_records WHERE owner_id = ?' + (q ? ' AND (title LIKE ? OR data LIKE ?)' : '') + (status ? ' AND status = ?' : '')).bind(...(q ? [identity, `%${q}%`, `%${q}%`, ...(status ? [status] : [])] : [identity, ...(status ? [status] : [])])).first();
          
          sql += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
          binds.push(limit, offset);

          const items = await env.DB.prepare(sql).bind(...binds).all();
          return new Response(JSON.stringify({
            items: items.results.map(r => ({ ...r, data: JSON.parse(r.data) })),
            total: total.count
          }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'POST') {
          const body = await request.json();
          const title = body.title || '';
          if (title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Title length 1-100' }), { status: 400 });

          const data = body.data || {};
          for (const f of BRIEF.fields) {
            const val = data[f.key];
            if (f.required && (val === undefined || val === '')) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
            if (f.type === 'number') {
              const num = Number(val);
              if (isNaN(num) || num < (f.min || 0)) return new Response(JSON.stringify({ error: `${f.label} must be a non-negative number` }), { status: 400 });
            }
          }

          const id = crypto.randomUUID();
          const status = BRIEF.statuses[0];
          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare('INSERT INTO s44_records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, identity, title, status, JSON.stringify(data), now, now),
            env.DB.prepare('INSERT INTO s44_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, identity, 'create', now)
          ]);

          return new Response(JSON.stringify({ item: { id, owner_id: identity, title, status, data, created_at: now, updated_at: now } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
        }
      }

      return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
    } catch (e) {
      return new Response(JSON.stringify({ error: 'Internal Server Error' }), { status: 500 });
    }
  }
};
