const BRIEF = {
  statuses: ['draft', 'validated', 'published'],
  transitions: {
    'draft': ['validated'],
    'validated': ['published'],
    'published': []
  },
  fields: [
    { key: 'source_url', type: 'url', label: '출처주소', required: true },
    { key: 'row_count', type: 'number', label: '행수', required: true, min: 0 }
  ],
  table_prefix: 's42_'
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
    if (val !== undefined && val !== null && val !== '') {
      if (field.type === 'url' && !validateUrl(val)) {
        throw new Error(`${field.label}에 유효한 HTTP/HTTPS URL을 입력하세요.`);
      }
      if (field.type === 'number') {
        const num = Number(val);
        if (isNaN(num) || num < (field.min ?? -Infinity)) {
          throw new Error(`${field.label}에 ${field.min ?? 0} 이상의 숫자를 입력하세요.`);
        }
      }
    }
  }
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const identity = request.headers.get('oai-authenticated-user-id');

    if (path === '/') {
      return new Response(env.UI_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }

    if (!identity) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });

    try {
      if (path === '/api/me') {
        return new Response(JSON.stringify({ id: identity }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/summary') {
        const { results } = await env.DB.prepare(`SELECT status, data FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(identity).all();
        const summary = { total: results.length, by_status: {}, numeric_totals: {} };
        results.forEach(row => {
          summary.by_status[row.status] = (summary.by_status[row.status] || 0) + 1;
          const data = JSON.parse(row.data);
          BRIEF.fields.filter(f => f.type === 'number').forEach(f => {
            summary.numeric_totals[f.key] = (summary.numeric_totals[f.key] || 0) + Number(data[f.key] || 0);
          });
        });
        return new Response(JSON.stringify(summary), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/export.csv') {
        const { results } = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`).bind(identity).all();
        const headers = ['id', 'title', 'status', ...BRIEF.fields.map(f => f.key)];
        const csvRows = [headers.join(',')];
        results.forEach(row => {
          const data = JSON.parse(row.data);
          const line = [row.id, row.title, row.status, ...BRIEF.fields.map(f => data[f.key])].map(v => `"${(v || '').toString().replace(/"/g, '""')}"`);
          csvRows.push(line.join(','));
        });
        return new Response(csvRows.join('\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8' } });
      }

      if (path === '/api/items' && request.method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const status = url.searchParams.get('status') || '';
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 50);
        const offset = parseInt(url.searchParams.get('offset') || '0');
        
        let sql = `SELECT * FROM ${BRIEF.table_prefix}records WHERE owner_id = ?`;
        const params = [identity];
        if (q) { sql += ` AND (title LIKE ? OR data LIKE ?)`; params.push(`%${q}%`, `%${q}%`); }
        if (status) { sql += ` AND status = ?`; params.push(status); }
        
        const { results: items } = await env.DB.prepare(sql).bind(...params).all();
        const total = items.length; // Simplified for offset/limit logic
        const sliced = items.slice(offset, offset + limit).map(r => ({ ...r, data: JSON.parse(r.data) }));
        return new Response(JSON.stringify({ items: sliced, total }), { headers: { 'Content-Type': 'application/json' } });
      }

      if (path === '/api/items' && request.method === 'POST') {
        const { title, data } = await request.json();
        if (!title || title.length < 1 || title.length > 100) throw new Error('Title length must be 1-100');
        validateData(data);
        
        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        const status = BRIEF.statuses[0];
        
        await env.DB.batch([
          env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}records (id, owner_id, title, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
            .bind(id, identity, title, status, JSON.stringify(data), now, now),
          env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`)
            .bind(crypto.randomUUID(), id, identity, 'CREATED', now)
        ]);
        
        return new Response(JSON.stringify({ item: { id, title, status, data, created_at: now, updated_at: now } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      const idMatch = path.match(/^\/api\/items\/([^/]+)(.*)$/);
      if (idMatch) {
        const id = idMatch[1];
        const subPath = idMatch[2];
        const record = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity).first();
        if (!record) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });

        if (subPath === '/audit' && request.method === 'GET') {
          const { results: events } = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}audit WHERE record_id = ? AND owner_id = ? ORDER BY created_at DESC`).bind(id, identity).all();
          return new Response(JSON.stringify({ events }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (subPath === '/transition' && request.method === 'POST') {
          const { status } = await request.json();
          const currentStatus = record.status;
          if (!BRIEF.transitions[currentStatus]?.includes(status)) {
            return new Response(JSON.stringify({ error: 'Invalid transition' }), { status: 409 });
          }
          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare(`UPDATE ${BRIEF.table_prefix}records SET status = ?, updated_at = ? WHERE id = ? AND owner_id = ?`).bind(status, now, id, identity),
            env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`)
              .bind(crypto.randomUUID(), id, identity, `TRANSITION_TO_${status.toUpperCase()}`, now)
          ]);
          const updated = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (request.method === 'GET') {
          return new Response(JSON.stringify({ item: { ...record, data: JSON.parse(record.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (request.method === 'PATCH') {
          const { title, data } = await request.json();
          if (title !== undefined && (title.length < 1 || title.length > 100)) throw new Error('Title length must be 1-100');
          
          const mergedData = { ...JSON.parse(record.data), ...data };
          validateData(mergedData);
          
          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare(`UPDATE ${BRIEF.table_prefix}records SET title = COALESCE(?, title), data = ?, updated_at = ? WHERE id = ? AND owner_id = ?`)
              .bind(title, JSON.stringify(mergedData), now, id, identity),
            env.DB.prepare(`INSERT INTO ${BRIEF.table_prefix}audit (id, record_id, owner_id, event, created_at) VALUES (?, ?, ?, ?, ?)`)
              .bind(crypto.randomUUID(), id, identity, 'UPDATED', now)
          ]);
          const updated = await env.DB.prepare(`SELECT * FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity).first();
          return new Response(JSON.stringify({ item: { ...updated, data: JSON.parse(updated.data) } }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (request.method === 'DELETE') {
          await env.DB.batch([
            env.DB.prepare(`DELETE FROM ${BRIEF.table_prefix}records WHERE id = ? AND owner_id = ?`).bind(id, identity),
            env.DB.prepare(`DELETE FROM ${BRIEF.table_prefix}audit WHERE record_id = ? AND owner_id = ?`).bind(id, identity)
          ]);
          return new Response(JSON.stringify({ deleted: true }), { headers: { 'Content-Type': 'application/json' } });
        }
      }

      return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
    } catch (e) {
      return new Response(JSON.stringify({ error: e.message }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    }
  }
};