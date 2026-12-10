const BRIEF = {
  statuses: ['draft', 'tested', 'published'],
  transitions: {
    draft: ['tested'],
    tested: ['published'],
    published: []
  },
  fields: [
    { key: 'content', type: 'text', label: '프롬프트본문', required: true },
    { key: 'version', type: 'text', label: '버전', required: true }
  ],
  table_prefix: 's46_'
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const ownerId = request.headers.get('oai-authenticated-user-id');

    if (path === '/') {
      return new Response(env.UI_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }

    if (!ownerId) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
    }

    try {
      if (path === '/api/me') {
        return new Response(JSON.stringify({ id: ownerId }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/summary') {
        const records = await env.DB.prepare(`SELECT status, data FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(ownerId).all();
        const summary = { total: records.results.length, by_status: {}, numeric_totals: {} };
        records.results.forEach(r => {
          summary.by_status[r.status] = (summary.by_status[r.status] || 0) + 1;
        });
        return new Response(JSON.stringify(summary), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/export.csv') {
        const records = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(ownerId).all();
        const headers = ['id', 'title', 'status', ...BRIEF.fields.map(f => f.key)];
        const rows = records.results.map(r => {
          const data = JSON.parse(r.data);
          const row = [r.id, r.title, r.status];
          BRIEF.fields.forEach(f => row.push(data[f.key] || ''));
          return row.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',');
        });
        return new Response([headers.join(','), ...rows].join('\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8' } });
      }

      if (path === '/api/items' && method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 50);
        const offset = parseInt(url.searchParams.get('offset') || '0');

        let sql = `SELECT * FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`;
        const params = [ownerId];
        if (q) { sql += ` AND (title LIKE ? OR data LIKE ?)`; params.push(`%${q}%`, `%${q}%`); }
        if (status) { sql += ` AND status = ?`; params.push(status); }
        
        const totalRes = await env.DB.prepare(`SELECT COUNT(*) as count FROM ${BRIEF.table_prefix}records WHERE owner_id = ? ${q ? 'AND (title LIKE ? OR data LIKE ?)' : ''} ${status ? 'AND status = ?' : ''}`).bind(...params).first();
        
        sql += ` LIMIT ? OFFSET ?`;
        params.push(limit, offset);
        const itemsRes = await env.DB.prepare(sql).bind(...params).all();
        
        return new Response(JSON.stringify({
          items: itemsRes.results.map(r => ({ ...r, data: JSON.parse(r.data) })),
          total: totalRes.count
        }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/items' && method === 'POST') {
        const body = await request.json();
        const { title, data } = body;
        if (!title || title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Title length 1-100' }), { status: 400 });
        if (!data || typeof data !== 'object') return new Response(JSON.stringify({ error: 'Invalid data' }), { status: 400 });

        for (const f of BRIEF.fields) {
          if (f.required && !data[f.key]) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
        }

        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const status = BRIEF.statuses[0];
        const record = { id, owner_id: ownerId, title, status, data: JSON.stringify(data), created_at: now, updated_at: now };
        
        await env.DB.batch([
          env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?,?,?,?,?,?,?)`).bind(record.id, record.owner_id, record.title, record.status, record.data, record.created_at, record.updated_at),
          env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?,?,?,?,?)`).bind(crypto.randomUUID(), id, ownerId, 'CREATE', now)
        ]);

        return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      const idMatch = path.match(/^\/api\/items\/([^/]+)(.*)$/);
      if (idMatch) {
        const id = idMatch[1];
        const subPath = idMatch[2];
        const existing = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, ownerId).first();
        if (!existing) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });

        if (subPath === '/audit' && method === 'GET') {
          const audits = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC`).bind(id, ownerId).all();
          return new Response(JSON.stringify({ events: audits.results }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (subPath === '/transition' && method === 'POST') {
          const { status } = await request.json();
          const currentStatus = existing.status;
          const allowed = BRIEF.transitions[currentStatus] || [];
          if (!allowed.includes(status)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });
          
          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare(`UPDATE ${BRIEF.table_prefix}records SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?`).bind(status, now, id, ownerId),
            env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?,?,?,?,?)`).bind(crypto.randomUUID(), id, ownerId, `TRANSITION:${currentStatus}->${status}`, now)
          ]);
          const updated = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, ownerId).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (subPath === '' && method === 'GET') {
          return new Response(JSON.stringify({ item: { ...existing, data: JSON.parse(existing.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (subPath === '' && method === 'PATCH') {
          const body = await request.json();
          if (body.status) return new Response(JSON.stringify({ error: 'Direct status change forbidden' }), { status: 400 });
          
          const title = body.title !== undefined ? body.title : existing.title;
          if (title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Title length 1-100' }), { status: 400 });
          
          const data = { ...JSON.parse(existing.data), ...body.data };
          for (const f of BRIEF.fields) {
            if (f.required && !data[f.key]) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
          }

          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare(`UPDATE ${BRIEF.table_prefix}records SET title = ?, data = ?, updated_at = ? WHERE id = ? AND owner_id = ?`).bind(title, JSON.stringify(data), now, id, ownerId),
            env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?,?,?,?,?)`).bind(crypto.randomUUID(), id, ownerId, 'UPDATE', now)
          ]);
          const updated = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, ownerId).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (subPath === '' && method === 'DELETE') {
          await env.DB.batch([
            env.DB.prepare(`DELETE FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, ownerId),
            env.DB.prepare(`DELETE FROM ${BRIEF.table_prefix}audit WHERE record_id = ? AND owner_id = ?`).bind(id, ownerId)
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