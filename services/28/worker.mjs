const BRIEF = {
  statuses: ['planned', 'testing', 'released'],
  transitions: {
    planned: ['testing'],
    testing: ['released'],
    released: []
  },
  fields: [
    { key: 'version', type: 'text', label: '버전', required: true },
    { key: 'repository', type: 'url', label: '저장소주소', required: true }
  ]
};

const validateUrl = (url) => {
  try {
    const parsed = new URL(url);
    return ['http:', 'https:'].includes(parsed.protocol);
  } catch { return false; }
};

const validateData = (data) => {
  for (const field of BRIEF.fields) {
    const val = data[field.key];
    if (field.required && (val === undefined || val === null || val === '')) {
      throw new Error(`${field.label}은(는) 필수 항목입니다.`);
    }
    if (field.type === 'url' && val && !validateUrl(val)) {
      throw new Error(`${field.label}에 유효한 http/https URL을 입력하세요.`);
    }
  }
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const owner_id = request.headers.get('oai-authenticated-user-id');

    if (path === '/') {
      return new Response(env.UI_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }

    if (!owner_id) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });

    try {
      if (path === '/api/me') {
        return new Response(JSON.stringify({ id: owner_id }), { status: 200 });
      }

      if (path === '/api/summary') {
        const { results } = await env.DB.prepare('SELECT status, data FROM s28_records WHERE owner_id = ?').bind(owner_id).all();
        const summary = { total: results.length, by_status: {}, numeric_totals: {} };
        results.forEach(row => {
          summary.by_status[row.status] = (summary.by_status[row.status] || 0) + 1;
          const data = JSON.parse(row.data);
          for (const key in data) {
            if (typeof data[key] === 'number') {
              summary.numeric_totals[key] = (summary.numeric_totals[key] || 0) + data[key];
            }
          }
        });
        return new Response(JSON.stringify(summary));
      }

      if (path === '/api/export.csv') {
        const { results } = await env.DB.prepare('SELECT * FROM s28_records WHERE owner_id = ?').bind(owner_id).all();
        if (results.length === 0) return new Response('id,title,status', { headers: { 'Content-Type': 'text/csv' } });
        const keys = BRIEF.fields.map(f => f.key);
        const header = ['id', 'title', 'status', ...keys].join(',');
        const rows = results.map(r => {
          const d = JSON.parse(r.data);
          const vals = [r.id, r.title, r.status, ...keys.map(k => d[k] || '')];
          return vals.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',');
        });
        return new Response([header, ...rows].join('\n'), { headers: { 'Content-Type': 'text/csv' } });
      }

      if (path === '/api/items' && method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit')) || 50, 50);
        const offset = parseInt(url.searchParams.get('offset')) || 0;

        let sql = 'SELECT * FROM s28_records WHERE owner_id = ?';
        const params = [owner_id];
        if (q) { sql += ' AND (title LIKE ? OR data LIKE ?)'; params.push(`%${q}%`, `%${q}%`); }
        if (status) { sql += ' AND status = ?'; params.push(status); }
        
        const { results: items } = await env.DB.prepare(sql).bind(...params).all();
        const total = items.length;
        return new Response(JSON.stringify({ items: items.slice(offset, offset + limit).map(r => ({ ...r, data: JSON.parse(r.data) })), total }));
      }

      if (path === '/api/items' && method === 'POST') {
        const { title, data } = await request.json();
        if (!title || title.length < 1 || title.length > 100) return new Response(JSON.stringify({ error: 'Title length 1-100' }), { status: 400 });
        validateData(data);

        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const status = BRIEF.statuses[0];
        
        await env.DB.batch([
          env.DB.prepare('INSERT INTO s28_records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, owner_id, title, status, JSON.stringify(data), now, now),
          env.DB.prepare('INSERT INTO s28_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, owner_id, 'created', now)
        ]);

        return new Response(JSON.stringify({ item: { id, owner_id, title, status, data, created_at: now, updated_at: now } }), { status: 201 });
      }

      const idMatch = path.match(/^\/api\/items\/([^/]+)(.*)$/);
      if (idMatch) {
        const id = idMatch[1];
        const subPath = idMatch[2];
        const record = await env.DB.prepare('SELECT * FROM s28_records WHERE id = ? AND owner_id = ?').bind(id, owner_id).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });

        if (subPath === '/audit' && method === 'GET') {
          const { results: events } = await env.DB.prepare('SELECT * FROM s28_audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC').bind(id, owner_id).all();
          return new Response(JSON.stringify({ events }));
        }

        if (subPath === '/transition' && method === 'POST') {
          const { status } = await request.json();
          const currentStatus = record.status;
          if (!BRIEF.transitions[currentStatus]?.includes(status)) return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });
          
          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare('UPDATE s28_records SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(status, now, id, owner_id),
            env.DB.prepare('INSERT INTO s28_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, owner_id, `transition to ${status}`, now)
          ]);
          const updated = await env.DB.prepare('SELECT * FROM s28_records WHERE id = ? AND owner_id = ?').bind(id, owner_id).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }));
        }

        if (method === 'GET') {
          return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }));
        }

        if (method === 'PATCH') {
          const { title, data: newData } = await request.json();
          if (title !== undefined && (title.length < 1 || title.length > 100)) return new Response(JSON.stringify({ error: 'Title length 1-100' }), { status: 400 });
          
          const currentData = JSON.parse(record.data);
          const mergedData = { ...currentData, ...newData };
          validateData(mergedData);
          
          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare('UPDATE s28_records SET title = COALESCE(?, title), data = ?, updated_at = ? WHERE id = ? AND owner_id = ?').bind(title, JSON.stringify(mergedData), now, id, owner_id),
            env.DB.prepare('INSERT INTO s28_audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), id, owner_id, 'updated', now)
          ]);
          const updated = await env.DB.prepare('SELECT * FROM s28_records WHERE id = ? AND owner_id = ?').bind(id, owner_id).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }));
        }

        if (method === 'DELETE') {
          await env.DB.batch([
            env.DB.prepare('DELETE FROM s28_records WHERE id = ? AND owner_id = ?').bind(id, owner_id),
            env.DB.prepare('DELETE FROM s28_audit WHERE record_id = ? AND owner_id = ?').bind(id, owner_id)
          ]);
          return new Response(JSON.stringify({ deleted: true }));
        }
      }

      return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
    } catch (e) {
      return new Response(JSON.stringify({ error: e.message }), { status: 400 });
    }
  }
};