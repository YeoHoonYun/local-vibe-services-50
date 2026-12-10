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

    const brief = {
      statuses: ['requested', 'approved', 'completed'],
      transitions: {
        requested: ['approved'],
        approved: ['completed'],
        completed: []
      },
      fields: [
        { key: 'order_ref', type: 'text', label: '주문번호', required: true },
        { key: 'refund_amount', type: 'number', label: '환불예정액', required: true, min: 0 }
      ]
    };

    const validateData = (data) => {
      for (const field of brief.fields) {
        const val = data[field.key];
        if (field.required && (val === undefined || val === null || val === '')) return `필수 항목 ${field.label}이 누락되었습니다.`;
        if (field.type === 'number') {
          const num = Number(val);
          if (isNaN(num)) return `${field.label}은 숫자여야 합니다.`;
          if (field.min !== undefined && num < field.min) return `${field.label}은 ${field.min} 이상이어야 합니다.`;
        }
      }
      return null;
    };

    try {
      if (path === '/api/me') {
        return new Response(JSON.stringify({ id: identity }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/items' && method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 50);
        const offset = parseInt(url.searchParams.get('offset') || '0');

        let sql = 'SELECT * FROM s19_records WHERE owner_id = ?';
        const params = [identity];
        if (q) { sql += ' AND (title LIKE ? OR data LIKE ?)'; params.push(`%${q}%`, `%${q}%`); }
        if (status) { sql += ' AND status = ?'; params.push(status); }
        
        const items = await env.DB.prepare(sql + ' ORDER BY created_at DESC LIMIT ? OFFSET ?').bind(...params, limit, offset).all();
        const total = await env.DB.prepare('SELECT count(*) as count FROM s19_records WHERE owner_id = ?').bind(identity).first();

        return new Response(JSON.stringify({
          items: items.results.map(r => ({ ...r, data: JSON.parse(r.data) })),
          total: total.count
        }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/items' && method === 'POST') {
        const body = await request.json();
        if (!body.title || body.title.length < 1 || body.title.length > 100) return new Response(JSON.stringify({ error: '제목은 1~100자 사이여야 합니다.' }), { status: 400 });
        const dataErr = validateData(body.data || {});
        if (dataErr) return new Response(JSON.stringify({ error: dataErr }), { status: 400 });

        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const record = {
          id, owner_id: identity, title: body.title, 
          status: brief.statuses[0], 
          data: JSON.stringify(body.data), 
          created_at: now, updated_at: now
        };

        await env.DB.batch([
          env.DB.prepare('INSERT INTO s19_records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?,?,?,?,?,?,?)').bind(record.id, record.owner_id, record.title, record.status, record.data, record.created_at, record.updated_at),
          env.DB.prepare('INSERT INTO s19_audit (id, record_id, owner_id, event, created_at) VALUES (?,?,?,?,?)').bind(crypto.randomUUID(), id, identity, 'CREATED', now)
        ]);

        return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      const itemMatch = path.match(/^\/api\/items\/([^/]+)$/);
      if (itemMatch) {
        const id = itemMatch[1];
        const record = await env.DB.prepare('SELECT * FROM s19_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });

        if (method === 'GET') {
          return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'PATCH') {
          const body = await request.json();
          if (body.status) return new Response(JSON.stringify({ error: '상태 변경은 transition API를 사용하세요.' }), { status: 400 });
          
          const updatedTitle = body.title !== undefined ? body.title : record.title;
          if (updatedTitle.length < 1 || updatedTitle.length > 100) return new Response(JSON.stringify({ error: '제목 길이 오류' }), { status: 400 });
          
          const currentData = JSON.parse(record.data);
          const updatedData = { ...currentData, ...body.data };
          const dataErr = validateData(updatedData);
          if (dataErr) return new Response(JSON.stringify({ error: dataErr }), { status: 400 });

          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare('UPDATE s19_records SET title = ?, data = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(updatedTitle, JSON.stringify(updatedData), now, id, identity),
            env.DB.prepare('INSERT INTO s19_audit (id, record_id, owner_id, event, created_at) VALUES (?,?,?,?,?)').bind(crypto.randomUUID(), id, identity, 'EDITED', now)
          ]);

          return new Response(JSON.stringify({ item: { id, title: updatedTitle, status: record.status, data: updatedData, created_at: record.created_at, updated_at: now } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'DELETE') {
          await env.DB.batch([
            env.DB.prepare('DELETE FROM s19_records WHERE id = ? AND owner_id = ?').bind(id, identity),
            env.DB.prepare('DELETE FROM s19_audit WHERE record_id = ? AND owner_id = ?').bind(id, identity)
          ]);
          return new Response(JSON.stringify({ deleted: true }), { headers: { 'Content-Type': 'application/json' } });
        }
      }

      const transitionMatch = path.match(/^\/api\/items\/([^/]+)\/transition$/);
      if (transitionMatch && method === 'POST') {
        const id = transitionMatch[1];
        const { status } = await request.json();
        const record = await env.DB.prepare('SELECT * FROM s19_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });

        const allowed = brief.transitions[record.status] || [];
        if (!allowed.includes(status)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });

        const now = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare('UPDATE s19_records SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(status, now, id, identity),
          env.DB.prepare('INSERT INTO s19_audit (id, record_id, owner_id, event, created_at) VALUES (?,?,?,?,?)').bind(crypto.randomUUID(), id, identity, `TRANSITION_TO_${status.toUpperCase()}`, now)
        ]);

        const updated = await env.DB.prepare('SELECT * FROM s19_records WHERE id = ?').bind(id).first();
        return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
      }

      const auditMatch = path.match(/^\/api\/items\/([^/]+)\/audit$/);
      if (auditMatch && method === 'GET') {
        const id = auditMatch[1];
        const record = await env.DB.prepare('SELECT id FROM s19_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
        const events = await env.DB.prepare('SELECT * FROM s19_audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at ASC').bind(id, identity).all();
        return new Response(JSON.stringify({ events: events.results }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/summary' && method === 'GET') {
        const records = await env.DB.prepare('SELECT status, data FROM s19_records WHERE owner_id = ?').bind(identity).all();
        const summary = { total: records.results.length, by_status: {}, numeric_totals: {} };
        records.results.forEach(r => {
          summary.by_status[r.status] = (summary.by_status[r.status] || 0) + 1;
          const data = JSON.parse(r.data);
          for (const key in data) {
            if (typeof data[key] === 'number') {
              summary.numeric_totals[key] = (summary.numeric_totals[key] || 0) + data[key];
            }
          }
        });
        return new Response(JSON.stringify(summary), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/export.csv' && method === 'GET') {
        const records = await env.DB.prepare('SELECT * FROM s19_records WHERE owner_id = ?').bind(identity).all();
        if (records.results.length === 0) return new Response('', { headers: { 'Content-Type': 'text/csv' } });
        
        const dataKeys = Object.keys(JSON.parse(records.results[0].data));
        const headers = ['id', 'title', 'status', ...dataKeys];
        const csvRows = [headers.join(',')];

        records.results.forEach(r => {
          const d = JSON.parse(r.data);
          const row = [r.id, r.title, r.status, ...dataKeys.map(k => d[k])].map(v => `"${String(v || '').replace(/"/g, '""')}"`);
          csvRows.push(row.join(','));
        });

        return new Response(csvRows.join('\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8' } });
      }

      return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
    } catch (e) {
      return new Response(JSON.stringify({ error: 'Internal Server Error' }), { status: 500 });
    }
  }
};