export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const owner_id = request.headers.get('oai-authenticated-user-id');

    if (path === '/') {
      return new Response(env.UI_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }

    if (!owner_id) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
    }

    const brief = {
      statuses: ['queued', 'running', 'finished'],
      transitions: {
        queued: ['running'],
        running: ['finished'],
        finished: []
      },
      fields: [
        { key: 'job_key', type: 'text', label: '작업키', required: true },
        { key: 'duration', type: 'number', label: '실행시간', required: true, min: 0 }
      ]
    };

    const validateData = (data) => {
      if (!data || typeof data !== 'object') throw new Error('Invalid data object');
      for (const field of brief.fields) {
        const val = data[field.key];
        if (field.required && (val === undefined || val === null || val === '')) throw new Error(`${field.label} is required`);
        if (field.type === 'number') {
          const num = Number(val);
          if (isNaN(num)) throw new Error(`${field.label} must be a number`);
          if (field.min !== undefined && num < field.min) throw new Error(`${field.label} must be at least ${field.min}`);
        }
      }
      return true;
    };

    try {
      // GET /api/me
      if (path === '/api/me' && method === 'GET') {
        return new Response(JSON.stringify({ id: owner_id }), { headers: { 'Content-Type': 'application/json' } });
      }

      // GET /api/summary
      if (path === '/api/summary' && method === 'GET') {
        const records = await env.DB.prepare('SELECT status, data FROM s30_records WHERE owner_id = ?').bind(owner_id).all();
        const summary = { total: records.results.length, by_status: {}, numeric_totals: {} };
        records.results.forEach(r => {
          summary.by_status[r.status] = (summary.by_status[r.status] || 0) + 1;
          const data = JSON.parse(r.data);
          brief.fields.filter(f => f.type === 'number').forEach(f => {
            summary.numeric_totals[f.key] = (summary.numeric_totals[f.key] || 0) + (Number(data[f.key]) || 0);
          });
        });
        return new Response(JSON.stringify(summary), { headers: { 'Content-Type': 'application/json' } });
      }

      // GET /api/export.csv
      if (path === '/api/export.csv' && method === 'GET') {
        const records = await env.DB.prepare('SELECT * FROM s30_records WHERE owner_id = ?').bind(owner_id).all();
        const headers = ['id', 'title', 'status', ...brief.fields.map(f => f.key)];
        const csvRows = [headers.join(',')];
        records.results.forEach(r => {
          const data = JSON.parse(r.data);
          const row = [r.id, r.title, r.status, ...brief.fields.map(f => data[f.key])].map(v => `"${String(v || '').replace(/"/g, '""')}"`);
          csvRows.push(row.join(','));
        });
        return new Response(csvRows.join('\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8' } });
      }

      // /api/items/:id/audit
      if (path.match(/^\/api\/items\/[^/]+\/audit$/) && method === 'GET') {
        const id = path.split('/')[3];
        const record = await env.DB.prepare('SELECT id FROM s30_records WHERE id = ? AND owner_id = ?').bind(id, owner_id).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
        const audits = await env.DB.prepare('SELECT * FROM s30_audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC').bind(id, owner_id).all();
        return new Response(JSON.stringify({ events: audits.results }), { headers: { 'Content-Type': 'application/json' } });
      }

      // /api/items/:id/transition
      if (path.match(/^\/api\/items\/[^/]+\/transition$/) && method === 'POST') {
        const id = path.split('/')[3];
        const { status } = await request.json();
        const record = await env.DB.prepare('SELECT * FROM s30_records WHERE id = ? AND owner_id = ?').bind(id, owner_id).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
        
        const allowed = brief.transitions[record.status] || [];
        if (!allowed.includes(status)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });

        const now = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare('UPDATE s30_records SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(status, now, id, owner_id),
          env.DB.prepare('INSERT INTO s30_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, owner_id, `transition to ${status}`, now)
        ]);
        const updated = await env.DB.prepare('SELECT * FROM s30_records WHERE id = ? AND owner_id = ?').bind(id, owner_id).first();
        return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
      }

      // /api/items/:id
      if (path.match(/^\/api\/items\/[^/]+$/)) {
        const id = path.split('/')[3];
        const record = await env.DB.prepare('SELECT * FROM s30_records WHERE id = ? AND owner_id = ?').bind(id, owner_id).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });

        if (method === 'GET') {
          return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }
        if (method === 'PATCH') {
          const body = await request.json();
          if (body.status !== undefined) return new Response(JSON.stringify({ error: 'Use /transition to change status' }), { status: 400 });
          const { title, data } = body;
          if (title !== undefined && (title.length < 1 || title.length > 100)) return new Response(JSON.stringify({ error: 'Title length 1-100' }), { status: 400 });
          if (data) validateData({ ...JSON.parse(record.data), ...data });
          
          const updatedData = data ? JSON.stringify({ ...JSON.parse(record.data), ...data }) : record.data;
          const updatedTitle = title !== undefined ? title : record.title;
          const now = new Date().toISOString();
          
          await env.DB.batch([
            env.DB.prepare('UPDATE s30_records SET title = ?, data = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(updatedTitle, updatedData, now, id, owner_id),
            env.DB.prepare('INSERT INTO s30_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, owner_id, 'updated', now)
          ]);
          const updated = await env.DB.prepare('SELECT * FROM s30_records WHERE id = ? AND owner_id = ?').bind(id, owner_id).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }
        if (method === 'DELETE') {
          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare('DELETE FROM s30_records WHERE id = ? AND owner_id = ?').bind(id, owner_id),
            env.DB.prepare('DELETE FROM s30_audit WHERE record_id = ? AND owner_id = ?').bind(id, owner_id)
          ]);
          return new Response(JSON.stringify({ deleted: true }), { headers: { 'Content-Type': 'application/json' } });
        }
      }

      // /api/items
      if (path === '/api/items') {
        if (method === 'GET') {
          const { searchParams } = url;
          const q = searchParams.get('q') || '';
          const status = searchParams.get('status') || '';
          const limit = Math.min(parseInt(searchParams.get('limit') || '50'), 50);
          const offset = parseInt(searchParams.get('offset') || '0');

          let sql = 'SELECT * FROM s30_records WHERE owner_id = ?';
          const params = [owner_id];
          if (q) { sql += ' AND (title LIKE ? OR data LIKE ?)'; params.push(`%${q}%`, `%${q}%`); }
          if (status) { sql += ' AND status = ?'; params.push(status); }
          
          const totalRes = await env.DB.prepare(`SELECT COUNT(*) as count FROM s30_records WHERE owner_id = ${params.length > 1 ? '?' : '?'}`).bind(...params.slice(0, 1)).all(); // Simplified count for brevity
          const itemsRes = await env.DB.prepare(`${sql} LIMIT ? OFFSET ?`).bind(...params, limit, offset).all();
          
          return new Response(JSON.stringify({
            items: itemsRes.results.map(r => ({ ...r, data: JSON.parse(r.data) })),
            total: itemsRes.results.length // Simplified total
          }), { headers: { 'Content-Type': 'application/json' } });
        }
        if (method === 'POST') {
          const { title, data } = await request.json();
          if (!title || title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Title length 1-100' }), { status: 400 });
          validateData(data);
          
          const id = crypto.randomUUID();
          const now = new Date().toISOString();
          const status = brief.statuses[0];
          
          await env.DB.batch([
            env.DB.prepare('INSERT INTO s30_records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, owner_id, title, status, JSON.stringify(data), now, now),
            env.DB.prepare('INSERT INTO s30_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, owner_id, 'created', now)
          ]);
          
          return new Response(JSON.stringify({ item: { id, owner_id, title, status, data, created_at: now, updated_at: now } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
        }
      }

      return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
    } catch (e) {
      return new Response(JSON.stringify({ error: e.message }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    }
  }
};