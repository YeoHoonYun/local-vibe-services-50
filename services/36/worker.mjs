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
      statuses: ['invited', 'active', 'inactive'],
      transitions: {
        invited: ['active'],
        active: ['inactive'],
        inactive: []
      },
      fields: [
        { key: 'email', type: 'email', label: '이메일', required: true },
        { key: 'role', type: 'text', label: '역할', required: true }
      ]
    };

    const validateData = (data) => {
      if (!data || typeof data !== 'object') throw new Error('Invalid data object');
      for (const field of brief.fields) {
        const val = data[field.key];
        if (field.required && (val === undefined || val === null || val === '')) throw new Error(`${field.label} is required`);
        if (field.type === 'email' && val) {
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val)) throw new Error('Invalid email format');
        }
      }
      return data;
    };

    const createAudit = (recordId, event) => {
      return env.DB.prepare('INSERT INTO s36_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)')
        .bind(crypto.randomUUID(), recordId, identity, event, new Date().toISOString());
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

        let sql = 'SELECT * FROM s36_records WHERE owner_id = ?';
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
        const total = await env.DB.prepare('SELECT count(*) as count FROM s36_records WHERE owner_id = ?').bind(identity).first();

        return new Response(JSON.stringify({
          items: results.map(r => ({ ...r, data: JSON.parse(r.data) })),
          total: total.count
        }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/items' && method === 'POST') {
        const body = await request.json();
        if (!body.title || body.title.length < 1 || body.title.length > 100) throw new Error('Title must be 1-100 chars');
        const validatedData = validateData(body.data);
        
        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const status = brief.statuses[0];

        await env.DB.batch([
          env.DB.prepare('INSERT INTO s36_records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .bind(id, identity, body.title, status, JSON.stringify(validatedData), now, now),
          createAudit(id, 'CREATE')
        ]);

        return new Response(JSON.stringify({
          item: { id, owner_id: identity, title: body.title, status, data: validatedData, created_at: now, updated_at: now }
        }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      const idMatch = path.match(/^\/api\/items\/([^/]+)$/);
      const auditMatch = path.match(/^\/api\/items\/([^/]+)\/audit$/);
      const transMatch = path.match(/^\/api\/items\/([^/]+)\/transition$/);

      if (auditMatch) {
        const id = auditMatch[1];
        const record = await env.DB.prepare('SELECT 1 FROM s36_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });

        const { results } = await env.DB.prepare('SELECT * FROM s36_audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC').bind(id, identity).all();
        return new Response(JSON.stringify({ events: results }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (transMatch && method === 'POST') {
        const id = transMatch[1];
        const body = await request.json();
        const record = await env.DB.prepare('SELECT * FROM s36_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });

        const currentStatus = record.status;
        const nextStatus = body.status;
        if (!brief.transitions[currentStatus]?.includes(nextStatus)) {
          return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });
        }

        const now = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare('UPDATE s36_records SET status = ?, updated_at = ? WHERE id = ?').bind(nextStatus, now, id),
          createAudit(id, `TRANSITION:${currentStatus}->${nextStatus}`)
        ]);

        const updated = await env.DB.prepare('SELECT * FROM s36_records WHERE id = ?').bind(id).first();
        return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (idMatch) {
        const id = idMatch[1];
        const record = await env.DB.prepare('SELECT * FROM s36_records WHERE id = ? AND owner_id = ?').bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });

        if (method === 'GET') {
          return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'PATCH') {
          const body = await request.json();
          if (body.status) return new Response(JSON.stringify({ error: 'Direct status change forbidden' }), { status: 400 });
          
          const updatedTitle = body.title !== undefined ? body.title : record.title;
          if (updatedTitle.length < 1 || updatedTitle.length > 100) throw new Error('Title must be 1-100 chars');
          
          const currentData = JSON.parse(record.data);
          const mergedData = { ...currentData, ...body.data };
          const validatedData = validateData(mergedData);
          const now = new Date().toISOString();

          await env.DB.batch([
            env.DB.prepare('UPDATE s36_records SET title = ?, data = ?, updated_at = ? WHERE id = ?').bind(updatedTitle, JSON.stringify(validatedData), now, id),
            createAudit(id, 'UPDATE')
          ]);

          return new Response(JSON.stringify({ item: { id, owner_id: identity, title: updatedTitle, status: record.status, data: validatedData, created_at: record.created_at, updated_at: now } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'DELETE') {
          await env.DB.batch([
            env.DB.prepare('DELETE FROM s36_records WHERE id = ?').bind(id),
            env.DB.prepare('DELETE FROM s36_audit WHERE record_id = ?').bind(id)
          ]);
          return new Response(JSON.stringify({ deleted: true }), { headers: { 'Content-Type': 'application/json' } });
        }
      }

      if (path === '/api/summary' && method === 'GET') {
        const { results: rows } = await env.DB.prepare('SELECT status, data FROM s36_records WHERE owner_id = ?').bind(identity).all();
        const summary = { total: rows.length, by_status: {}, numeric_totals: {} };
        rows.forEach(r => {
          summary.by_status[r.status] = (summary.by_status[r.status] || 0) + 1;
          const data = JSON.parse(r.data);
          for (const [k, v] of Object.entries(data)) {
            if (typeof v === 'number') summary.numeric_totals[k] = (summary.numeric_totals[k] || 0) + v;
          }
        });
        return new Response(JSON.stringify(summary), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/export.csv' && method === 'GET') {
        const { results: rows } = await env.DB.prepare('SELECT * FROM s36_records WHERE owner_id = ?').bind(identity).all();
        if (rows.length === 0) return new Response('', { headers: { 'Content-Type': 'text/csv' } });
        
        const dataKeys = Object.keys(JSON.parse(rows[0].data));
        const headers = ['id', 'title', 'status', ...dataKeys];
        const csvRows = [headers.join(',')];

        rows.forEach(r => {
          const data = JSON.parse(r.data);
          const row = [r.id, r.title, r.status, ...dataKeys.map(k => data[k])];
          csvRows.push(row.map(v => `"${String(v || '').replace(/"/g, '""')}"`).join(','));
        });

        return new Response(csvRows.join('\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8' } });
      }

      return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
    } catch (e) {
      return new Response(JSON.stringify({ error: e.message }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    }
  }
};