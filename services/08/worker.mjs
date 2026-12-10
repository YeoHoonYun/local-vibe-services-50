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

    const brief = {
      statuses: ['new', 'negotiating', 'won'],
      transitions: {
        'new': ['negotiating'],
        'negotiating': ['won'],
        'won': []
      },
      fields: [
        { key: 'company', type: 'text', label: '회사명', required: true },
        { key: 'amount', type: 'number', label: '거래금액', required: true, min: 0 }
      ]
    };

    const validateData = (data) => {
      const result = {};
      for (const field of brief.fields) {
        const val = data[field.key];
        if (field.required && (val === undefined || val === null || val === '')) {
          throw new Error(`${field.label}은(는) 필수 항목입니다.`);
        }
        if (field.type === 'number') {
          const num = Number(val);
          if (isNaN(num)) throw new Error(`${field.label}은(는) 숫자여야 합니다.`);
          if (field.min !== undefined && num < field.min) throw new Error(`${field.label}은(는) ${field.min} 이상이어야 합니다.`);
          result[field.key] = num;
        } else {
          result[field.key] = String(val).trim();
        }
      }
      return result;
    };

    try {
      if (path === '/api/me') {
        return new Response(JSON.stringify({ id: ownerId }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/items' && method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 50);
        const offset = parseInt(url.searchParams.get('offset') || '0');

        let sql = 'SELECT * FROM s08_records WHERE owner_id = ?';
        const params = [ownerId];

        if (q) {
          sql += ' AND (title LIKE ? OR data LIKE ?)';
          params.push(`%${q}%`, `%${q}%`);
        }
        if (status) {
          sql += ' AND status = ?';
          params.push(status);
        }

        sql += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
        params.push(limit, offset);

        const { results } = await env.DB.prepare(sql).bind(...params).all();
        const total = await env.DB.prepare('SELECT count(*) as count FROM s08_records WHERE owner_id = ?').bind(ownerId).first();

        return new Response(JSON.stringify({
          items: results.map(r => ({ ...r, data: JSON.parse(r.data) })),
          total: total.count
        }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/items' && method === 'POST') {
        const body = await request.json();
        if (!body.title || body.title.length < 1 || body.title.length > 100) {
          return new Response(JSON.stringify({ error: '제목은 1~100자 사이여야 합니다.' }), { status: 400 });
        }
        const validatedData = validateData(body.data || {});
        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const status = brief.statuses[0];

        await env.DB.batch([
          env.DB.prepare('INSERT INTO s08_records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, ownerId, body.title, status, JSON.stringify(validatedData), now, now),
          env.DB.prepare('INSERT INTO s08_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, ownerId, 'CREATE', now)
        ]);

        return new Response(JSON.stringify({
          item: { id, owner_id: ownerId, title: body.title, status, data: validatedData, created_at: now, updated_at: now }
        }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      const idMatch = path.match(/^\/api\/items\/([^/]+)$/);
      if (idMatch) {
        const id = idMatch[1];
        const record = await env.DB.prepare('SELECT * FROM s08_records WHERE id = ? AND owner_id = ?').bind(id, ownerId).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });

        if (method === 'GET') {
          return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'PATCH') {
          const body = await request.json();
          if (body.status) return new Response(JSON.stringify({ error: '상태 변경은 transition API를 사용하세요.' }), { status: 400 });
          
          const newTitle = body.title !== undefined ? body.title : record.title;
          if (newTitle.length < 1 || newTitle.length > 100) return new Response(JSON.stringify({ error: '제목 길이 오류' }), { status: 400 });
          
          const newData = validateData({ ...JSON.parse(record.data), ...body.data });
          const now = new Date().toISOString();

          await env.DB.batch([
            env.DB.prepare('UPDATE s08_records SET title = ?, data = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(newTitle, JSON.stringify(newData), now, id, ownerId),
            env.DB.prepare('INSERT INTO s08_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, ownerId, 'UPDATE', now)
          ]);

          const updated = await env.DB.prepare('SELECT * FROM s08_records WHERE id = ?').bind(id).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'DELETE') {
          await env.DB.prepare('DELETE FROM s08_records WHERE id = ? AND owner_id = ?').bind(id, ownerId).run();
          return new Response(JSON.stringify({ deleted: true }), { headers: { 'Content-Type': 'application/json' } });
        }
      }

      const transMatch = path.match(/^\/api\/items\/([^/]+)\/transition$/);
      if (transMatch && method === 'POST') {
        const id = transMatch[1];
        const { status: nextStatus } = await request.json();
        const record = await env.DB.prepare('SELECT * FROM s08_records WHERE id = ? AND owner_id = ?').bind(id, ownerId).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });

        const allowed = brief.transitions[record.status] || [];
        if (!allowed.includes(nextStatus)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });

        const now = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare('UPDATE s08_records SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(nextStatus, now, id, ownerId),
          env.DB.prepare('INSERT INTO s08_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, ownerId, `TRANSITION_${nextStatus}`, now)
        ]);

        const updated = await env.DB.prepare('SELECT * FROM s08_records WHERE id = ?').bind(id).first();
        return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
      }

      const auditMatch = path.match(/^\/api\/items\/([^/]+)\/audit$/);
      if (auditMatch && method === 'GET') {
        const id = auditMatch[1];
        const record = await env.DB.prepare('SELECT 1 FROM s08_records WHERE id = ? AND owner_id = ?').bind(id, ownerId).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
        const { results } = await env.DB.prepare('SELECT * FROM s08_audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at ASC').bind(id, ownerId).all();
        return new Response(JSON.stringify({ events: results }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/summary' && method === 'GET') {
        const { results } = await env.DB.prepare('SELECT status, data FROM s08_records WHERE owner_id = ?').bind(ownerId).all();
        const byStatus = {};
        const numericTotals = {};
        
        brief.fields.filter(f => f.type === 'number').forEach(f => numericTotals[f.key] = 0);

        results.forEach(r => {
          byStatus[r.status] = (byStatus[r.status] || 0) + 1;
          const data = JSON.parse(r.data);
          brief.fields.filter(f => f.type === 'number').forEach(f => {
            numericTotals[f.key] += Number(data[f.key] || 0);
          });
        });

        return new Response(JSON.stringify({
          total: results.length,
          by_status: byStatus,
          numeric_totals: numericTotals
        }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/export.csv' && method === 'GET') {
        const { results } = await env.DB.prepare('SELECT * FROM s08_records WHERE owner_id = ?').bind(ownerId).all();
        const headers = ['id', 'title', 'status', 'company', 'amount'];
        const csvRows = [headers.join(',')];

        results.forEach(r => {
          const d = JSON.parse(r.data);
          const row = [r.id, r.title, r.status, d.company, d.amount].map(v => `"${String(v).replace(/"/g, '""')}"`);
          csvRows.push(row.join(','));
        });

        return new Response(csvRows.join('\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename=export.csv' } });
      }

      return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
    } catch (e) {
      return new Response(JSON.stringify({ error: e.message }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    }
  }
};