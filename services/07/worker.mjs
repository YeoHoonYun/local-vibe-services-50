export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace('/api', '');
    const method = request.method;
    const ownerId = request.headers.get('oai-authenticated-user-id');

    if (url.pathname === '/') {
      return new Response(env.UI_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }

    if (!ownerId) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
    }

    const brief = {
      statuses: ['open', 'assigned', 'closed'],
      transitions: {
        open: ['assigned'],
        assigned: ['closed'],
        closed: []
      },
      fields: [
        { key: 'requester', type: 'email', label: '요청이메일', required: true },
        { key: 'priority', type: 'number', label: '긴급도', required: true, min: 0 }
      ]
    };

    const validateData = (data) => {
      const validated = {};
      for (const field of brief.fields) {
        const val = data[field.key];
        if (field.required && (val === undefined || val === null || val === '')) {
          throw new Error(`${field.label}은(는) 필수 항목입니다.`);
        }
        if (val !== undefined) {
          if (field.type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val)) {
            throw new Error(`유효한 이메일 형식이 아닙니다: ${val}`);
          }
          if (field.type === 'number') {
            const num = Number(val);
            if (isNaN(num)) throw new Error(`${field.label}은(는) 숫자여야 합니다.`);
            if (field.min !== undefined && num < field.min) throw new Error(`${field.label}은(는) ${field.min} 이상이어야 합니다.`);
            validated[field.key] = num;
            continue;
          }
        }
        validated[field.key] = val;
      }
      return validated;
    };

    try {
      // GET /api/me
      if (path === '/me' && method === 'GET') {
        return new Response(JSON.stringify({ id: ownerId }), { headers: { 'Content-Type': 'application/json' } });
      }

      // GET /api/items
      if (path === '/items' && method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 50);
        const offset = parseInt(url.searchParams.get('offset') || '0');

        let sql = 'SELECT * FROM s07_records WHERE owner_id = ?';
        const params = [ownerId];

        if (q) {
          sql += ' AND title LIKE ?';
          params.push(`%${q}%`);
        }
        if (status) {
          sql += ' AND status = ?';
          params.push(status);
        }

        sql += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
        params.push(limit, offset);

        const { results } = await env.DB.prepare(sql).bind(...params).all();
        const total = await env.DB.prepare('SELECT count(*) as count FROM s07_records WHERE owner_id = ?').bind(ownerId).first();

        return new Response(JSON.stringify({
          items: results.map(r => ({ ...r, data: JSON.parse(r.data) })),
          total: total.count
        }), { headers: { 'Content-Type': 'application/json' } });
      }

      // POST /api/items
      if (path === '/items' && method === 'POST') {
        const body = await request.json();
        if (!body.title || body.title.length < 1 || body.title.length > 100) {
          return new Response(JSON.stringify({ error: '제목은 1~100자 사이여야 합니다.' }), { status: 400 });
        }
        const validatedData = validateData(body.data || {});
        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const status = brief.statuses[0];

        await env.DB.batch([
          env.DB.prepare('INSERT INTO s07_records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .bind(id, ownerId, body.title, status, JSON.stringify(validatedData), now, now),
          env.DB.prepare('INSERT INTO s07_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)')
            .bind(crypto.randomUUID(), id, ownerId, 'CREATE', now)
        ]);

        const record = await env.DB.prepare('SELECT * FROM s07_records WHERE id = ?').bind(id).first();
        return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      // GET /api/items/:id/audit
      const itemMatch = path.match(/^\/items\/([^/]+)$/);
      const auditMatch = path.match(/^\/items\/([^/]+)\/audit$/);
      const transitionMatch = path.match(/^\/items\/([^/]+)\/transition$/);

      if (auditMatch && method === 'GET') {
        const id = auditMatch[1];
        const record = await env.DB.prepare('SELECT 1 FROM s07_records WHERE id = ? AND owner_id = ?').bind(id, ownerId).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
        const { results } = await env.DB.prepare('SELECT * FROM s07_audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC').bind(id, ownerId).all();
        return new Response(JSON.stringify({ events: results }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (transitionMatch && method === 'POST') {
        const id = transitionMatch[1];
        const { status } = await request.json();
        const record = await env.DB.prepare('SELECT * FROM s07_records WHERE id = ? AND owner_id = ?').bind(id, ownerId).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });

        const allowed = brief.transitions[record.status] || [];
        if (!allowed.includes(status)) {
          return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });
        }

        const now = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare('UPDATE s07_records SET status = ?, updated_at = ? WHERE id = ?').bind(status, now, id),
          env.DB.prepare('INSERT INTO s07_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)')
            .bind(crypto.randomUUID(), id, ownerId, `TRANSITION_TO_${status.toUpperCase()}`, now)
        ]);

        const updated = await env.DB.prepare('SELECT * FROM s07_records WHERE id = ?').bind(id).first();
        return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (itemMatch) {
        const id = itemMatch[1];
        if (method === 'GET') {
          const record = await env.DB.prepare('SELECT * FROM s07_records WHERE id = ? AND owner_id = ?').bind(id, ownerId).first();
          if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
          return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }
        if (method === 'PATCH') {
          const body = await request.json();
          if (body.status) return new Response(JSON.stringify({ error: 'Status cannot be changed via PATCH' }), { status: 400 });
          
          const record = await env.DB.prepare('SELECT * FROM s07_records WHERE id = ? AND owner_id = ?').bind(id, ownerId).first();
          if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });

          const currentData = JSON.parse(record.data);
          const mergedData = { ...currentData, ...body.data };
          const validatedData = validateData(mergedData);
          
          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare('UPDATE s07_records SET title = COALESCE(?, title), data = ?, updated_at = ? WHERE id = ?')
              .bind(body.title || record.title, JSON.stringify(validatedData), now, id),
            env.DB.prepare('INSERT INTO s07_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)')
              .bind(crypto.randomUUID(), id, ownerId, 'UPDATE', now)
          ]);

          const updated = await env.DB.prepare('SELECT * FROM s07_records WHERE id = ?').bind(id).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }
        if (method === 'DELETE') {
          const record = await env.DB.prepare('SELECT * FROM s07_records WHERE id = ? AND owner_id = ?').bind(id, ownerId).first();
          if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
          
          await env.DB.batch([
            env.DB.prepare('DELETE FROM s07_records WHERE id = ?').bind(id),
            env.DB.prepare('DELETE FROM s07_audit WHERE record_id = ?').bind(id)
          ]);
          return new Response(JSON.stringify({ deleted: true }), { headers: { 'Content-Type': 'application/json' } });
        }
      }

      // GET /api/summary
      if (path === '/summary' && method === 'GET') {
        const { results } = await env.DB.prepare('SELECT status, count(*) as count FROM s07_records WHERE owner_id = ? GROUP BY status').bind(ownerId).all();
        const total = await env.DB.prepare('SELECT count(*) as count FROM s07_records WHERE owner_id = ?').bind(ownerId).first();
        
        const byStatus = {};
        results.forEach(r => byStatus[r.status] = r.count);

        // Sum priority
        const { results: dataRows } = await env.DB.prepare('SELECT data FROM s07_records WHERE owner_id = ?').bind(ownerId).all();
        let prioritySum = 0;
        dataRows.forEach(row => {
          const d = JSON.parse(row.data);
          prioritySum += (Number(d.priority) || 0);
        });

        return new Response(JSON.stringify({
          total: total.count,
          by_status: byStatus,
          numeric_totals: { priority: prioritySum }
        }), { headers: { 'Content-Type': 'application/json' } });
      }

      // GET /api/export.csv
      if (path === '/export.csv' && method === 'GET') {
        const { results } = await env.DB.prepare('SELECT * FROM s07_records WHERE owner_id = ?').bind(ownerId).all();
        if (results.length === 0) return new Response('id,title,status,requester,priority', { headers: { 'Content-Type': 'text/csv' } });

        const headers = ['id', 'title', 'status', 'requester', 'priority'];
        const rows = results.map(r => {
          const d = JSON.parse(r.data);
          return [r.id, r.title, r.status, d.requester, d.priority].map(v => `"${String(v).replace(/"/g, '""')}"`).join(',');
        });

        return new Response([headers.join(','), ...rows].join('\n'), { headers: { 'Content-Type': 'text/csv' } });
      }

      return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
    } catch (e) {
      return new Response(JSON.stringify({ error: e.message }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    }
  }
};