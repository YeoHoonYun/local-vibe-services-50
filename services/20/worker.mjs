const BRIEF = {
  statuses: ['draft', 'active', 'expired'],
  transitions: {
    draft: ['active'],
    active: ['expired'],
    expired: []
  },
  fields: [
    { key: 'code', type: 'text', label: '프로모션코드', required: true },
    { key: 'discount', type: 'number', label: '할인율', required: true, min: 0, max: 100 }
  ],
  unique_fields: ['code'],
  table_prefix: 's20_'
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
        const records = await env.DB.prepare(`SELECT status, data FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(userId).all();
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
        const records = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(userId).all();
        const rows = records.results.map(r => {
          const data = JSON.parse(r.data);
          const line = [r.id, r.title, r.status];
          BRIEF.fields.forEach(f => line.push(data[f.key] || ''));
          return line.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',');
        });
        const headers = ['id', 'title', 'status', ...BRIEF.fields.map(f => f.key)].join(',');
        return new Response([headers, ...rows].join('\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8' } });
      }

      if (path === '/api/items' && method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 50);
        const offset = parseInt(url.searchParams.get('offset') || '0');

        let sql = `SELECT * FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`;
        const params = [userId];
        if (q) {
          sql += ` AND (title LIKE ? OR data LIKE ?)`;
          params.push(`%${q}%`, `%${q}%`);
        }
        if (status) {
          sql += ` AND status = ?`;
          params.push(status);
        }
        
        const countRes = await env.DB.prepare(`SELECT COUNT(*) as total FROM ${BRIEF.table_prefix}records WHERE owner_id = ? ${q ? 'AND (title LIKE ? OR data LIKE ?)' : ''} ${status ? 'AND status = ?' : ''}`).bind(...params).first();
        
        sql += ` ORDER BY created_at DESC LIMIT ? OFFSET ?`;
        params.push(limit, offset);
        
        const itemsRes = await env.DB.prepare(sql).bind(...params).all();
        return new Response(JSON.stringify({
          items: itemsRes.results.map(r => ({ ...r, data: JSON.parse(r.data) })),
          total: countRes.total
        }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/items' && method === 'POST') {
        const body = await request.json();
        const { title, data } = body;
        if (!title || title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Invalid title' }), { status: 400 });
        
        for (const f of BRIEF.fields) {
          const val = data[f.key];
          if (f.required && (val === undefined || val === '')) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
          if (f.type === 'number') {
            const num = Number(val);
            if (isNaN(num) || num < f.min || num > f.max) return new Response(JSON.stringify({ error: `${f.label} must be between ${f.min} and ${f.max}` }), { status: 400 });
          }
        }

        for (const fKey of BRIEF.unique_fields) {
          const existing = await env.DB.prepare(`SELECT id FROM ${BRIEF.table_prefix}records WHERE owner_id = ? AND data LIKE ?`).bind(userId, `%"${fKey}":"${data[fKey]}"%`).first();
          if (existing) return new Response(JSON.stringify({ error: 'Duplicate unique field value' }), { status: 409 });
        }

        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const status = BRIEF.statuses[0];
        const record = { id, owner_id: userId, title, status, data: JSON.stringify(data), created_at: now, updated_at: now };
        
        await env.DB.batch([
          env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?,?,?,?,?,?,?)`).bind(record.id, record.owner_id, record.title, record.status, record.data, record.created_at, record.updated_at),
          env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?,?,?,?,?)`).bind(crypto.randomUUID(), record.id, userId, 'CREATE', now)
        ]);

        return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      const idMatch = path.match(/^\/api\/items\/([^/]+)$/);
      const auditMatch = path.match(/^\/api\/items\/([^/]+)\/audit$/);
      const transMatch = path.match(/^\/api\/items\/([^/]+)\/transition$/);

      if (auditMatch) {
        const recordId = auditMatch[1];
        const record = await env.DB.prepare(`SELECT id FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(recordId, userId).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
        const events = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC`).bind(recordId, userId).all();
        return new Response(JSON.stringify({ events: events.results }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (transMatch && method === 'POST') {
        const recordId = transMatch[1];
        const { status: nextStatus } = await request.json();
        const current = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(recordId, userId).first();
        if (!current) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
        
        const allowed = BRIEF.transitions[current.status] || [];
        if (!allowed.includes(nextStatus)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });

        const now = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare(`UPDATE ${BRIEF.table_prefix}records SET status = ?, updated_at = ? WHERE id = ?`).bind(nextStatus, now, recordId),
          env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?,?,?,?,?)`).bind(crypto.randomUUID(), recordId, userId, `TRANSITION_TO_${nextStatus.toUpperCase()}`, now)
        ]);
        
        const updated = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(recordId, userId).first();
        return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (idMatch) {
        const recordId = idMatch[1];
        if (method === 'GET') {
          const item = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(recordId, userId).first();
          if (!item) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
          return new Response(JSON.stringify({ item: { ...item, data: JSON.parse(item.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }
        if (method === 'PATCH') {
          const body = await request.json();
          if (body.status) return new Response(JSON.stringify({ error: 'Status cannot be changed via PATCH' }), { status: 400 });
          const { title, data: newData } = body;
          const current = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(recordId, userId).first();
          if (!current) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
          
          const mergedData = { ...JSON.parse(current.data), ...newData };
          const finalTitle = title || current.title;
          
          if (finalTitle.length < 1 || finalTitle.length > 100) return new Response(JSON.stringify({ error: 'Invalid title' }), { status: 400 });
          for (const f of BRIEF.fields) {
            const val = mergedData[f.key];
            if (f.required && (val === undefined || val === '')) return new Response(JSON.stringify({ error: `${f.label} is required` }), { status: 400 });
            if (f.type === 'number') {
              const num = Number(val);
              if (isNaN(num) || num < f.min || num > f.max) return new Response(JSON.stringify({ error: `${f.label} must be between ${f.min} and ${f.max}` }), { status: 400 });
            }
          }

          for (const fKey of BRIEF.unique_fields) {
            const existing = await env.DB.prepare(`SELECT id FROM ${BRIEF.table_prefix}records WHERE owner_id = ? AND id != ? AND data LIKE ?`).bind(userId, recordId, `%"${fKey}":"${mergedData[fKey]}"%`).first();
            if (existing) return new Response(JSON.stringify({ error: 'Duplicate unique field value' }), { status: 409 });
          }

          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare(`UPDATE ${BRIEF.table_prefix}records SET title = ?, data = ?, updated_at = ? WHERE id = ?`).bind(finalTitle, JSON.stringify(mergedData), now, recordId),
            env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?,?,?,?,?)`).bind(crypto.randomUUID(), recordId, userId, 'UPDATE', now)
          ]);
          
          const updated = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(recordId, userId).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }
        if (method === 'DELETE') {
          const current = await env.DB.prepare(`SELECT id FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(recordId, userId).first();
          if (!current) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
          await env.DB.batch([
            env.DB.prepare(`DELETE FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(recordId, userId),
            env.DB.prepare(`DELETE FROM ${BRIEF.table_prefix}audit WHERE record_id = ? AND owner_id = ?`).bind(recordId, userId)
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