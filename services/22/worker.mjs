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
      statuses: ['requested', 'confirmed', 'completed'],
      transitions: {
        requested: ['confirmed'],
        confirmed: ['completed'],
        completed: []
      },
      fields: [
        { key: 'customer', type: 'email', label: '고객이메일', required: true },
        { key: 'start_date', type: 'date', label: '상담일', required: true }
      ]
    };

    const validateData = (data) => {
      for (const field of brief.fields) {
        const val = data[field.key];
        if (field.required && (val === undefined || val === null || val === '')) {
          throw new Error(`${field.label}은(는) 필수 항목입니다.`);
        }
        if (val) {
          if (field.type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val)) {
            throw new Error('유효한 이메일 형식이 아닙니다.');
          }
          if (field.type === 'date' && isNaN(Date.parse(val))) {
            throw new Error('유효한 날짜 형식이 아닙니다.');
          }
        }
      }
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

        let sql = 'SELECT * FROM s22_records WHERE owner_id = ?';
        const params = [identity];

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
        const total = await env.DB.prepare('SELECT count(*) as count FROM s22_records WHERE owner_id = ?').bind(identity).first();

        return new Response(JSON.stringify({
          items: results.map(r => ({ ...r, data: JSON.parse(r.data) })),
          total: total.count
        }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/items' && method === 'POST') {
        const body = await request.json();
        const { title, data } = body;
        if (!title || title.length < 1 || title.length > 100) {
          return new Response(JSON.stringify({ error: '제목은 1~100자 사이여야 합니다.' }), { status: 400 });
        }
        validateData(data || {});

        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const status = brief.statuses[0];

        await env.DB.batch([
          env.DB.prepare('INSERT INTO s22_records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, identity, title, status, JSON.stringify(data), now, now),
          env.DB.prepare('INSERT INTO s22_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, identity, 'CREATE', now)
        ]);

        return new Response(JSON.stringify({ item: { id, owner_id: identity, title, status, data, created_at: now, updated_at: now } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      const itemMatch = path.match(/^\/api\/items\/([^/]+)$/);
      if (itemMatch) {
        const id = itemMatch[1];
        const record = await env.DB.prepare('SELECT * FROM s22_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });

        if (method === 'GET') {
          return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'PATCH') {
          const body = await request.json();
          if (body.status) return new Response(JSON.stringify({ error: '상태 변경은 transition API를 사용하세요.' }), { status: 400 });

          const newTitle = body.title !== undefined ? body.title : record.title;
          if (newTitle.length < 1 || newTitle.length > 100) return new Response(JSON.stringify({ error: '제목 길이 오류' }), { status: 400 });

          const newData = { ...JSON.parse(record.data), ...body.data };
          validateData(newData);

          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare('UPDATE s22_records SET title = ?, data = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(newTitle, JSON.stringify(newData), now, id, identity),
            env.DB.prepare('INSERT INTO s22_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, identity, 'UPDATE', now)
          ]);

          return new Response(JSON.stringify({ item: { id, owner_id: identity, title: newTitle, status: record.status, data: newData, created_at: record.created_at, updated_at: now } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'DELETE') {
          await env.DB.batch([
            env.DB.prepare('DELETE FROM s22_records WHERE id = ? AND owner_id = ?').bind(id, identity),
            env.DB.prepare('DELETE FROM s22_audit WHERE record_id = ?').bind(id)
          ]);
          return new Response(JSON.stringify({ deleted: true }), { headers: { 'Content-Type': 'application/json' } });
        }
      }

      const transitionMatch = path.match(/^\/api\/items\/([^/]+)\/transition$/);
      if (transitionMatch) {
        const id = transitionMatch[1];
        const body = await request.json();
        const newStatus = body.status;

        const record = await env.DB.prepare('SELECT * FROM s22_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });

        const allowed = brief.transitions[record.status] || [];
        if (!allowed.includes(newStatus)) {
          return new Response(JSON.stringify({ error: '허용되지 않는 상태 전환입니다.' }), { status: 409 });
        }

        const now = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare('UPDATE s22_records SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(newStatus, now, id, identity),
          env.DB.prepare('INSERT INTO s22_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, identity, `TRANSITION_${newStatus}`, now)
        ]);

        const updated = await env.DB.prepare('SELECT * FROM s22_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
      }

      const auditMatch = path.match(/^\/api\/items\/([^/]+)\/audit$/);
      if (auditMatch) {
        const id = auditMatch[1];
        const record = await env.DB.prepare('SELECT id FROM s22_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
        const events = await env.DB.prepare('SELECT * FROM s22_audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at ASC').bind(id, identity).all();
        return new Response(JSON.stringify({ events: events.results }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/summary') {
        const records = await env.DB.prepare('SELECT status, data FROM s22_records WHERE owner_id = ?').bind(identity).all();
        const by_status = {};
        const numeric_totals = {};
        records.results.forEach(r => {
          by_status[r.status] = (by_status[r.status] || 0) + 1;
          const data = JSON.parse(r.data);
          for (const [k, v] of Object.entries(data)) {
            if (typeof v === 'number') numeric_totals[k] = (numeric_totals[k] || 0) + v;
          }
        });
        return new Response(JSON.stringify({ total: records.results.length, by_status, numeric_totals }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/export.csv') {
        const records = await env.DB.prepare('SELECT * FROM s22_records WHERE owner_id = ?').bind(identity).all();
        if (records.results.length === 0) return new Response('', { headers: { 'Content-Type': 'text/csv' } });

        const dataKeys = Object.keys(JSON.parse(records.results[0].data));
        const headers = ['id', 'title', 'status', ...dataKeys];
        const csvRows = [headers.join(',')];

        records.results.forEach(r => {
          const d = JSON.parse(r.data);
          const row = [r.id, r.title, r.status, ...dataKeys.map(k => d[k] || '')];
          csvRows.push(row.map(v => `"${String(v).replace(/"/g, '""')}"`).join(','));
        });

        return new Response(csvRows.join('\n'), { headers: { 'Content-Type': 'text/csv' } });
      }

      return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
    } catch (e) {
      return new Response(JSON.stringify({ error: e.message }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    }
  }
};