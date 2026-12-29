// api/jsonbin.js
import crypto from 'crypto';

const BIN_ID = process.env.JSONBIN_BIN_ID;
const ARCHIVE_BIN_ID = process.env.JSONBIN_ARCHIVE_BIN_ID || '';
const API_KEY = process.env.JSONBIN_KEY || '';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || process.env.DELETE_PASSWORD || '';
const TOKEN_SECRET = process.env.TOKEN_SECRET || crypto.createHash('sha256').update(`${ADMIN_PASSWORD}|${API_KEY}`).digest('hex');
const MAX_BYTES = 100 * 1024;
const FINISHED = ['完成', '报告PPT', '无需测试'];
const VALID_STATUS = ['待测试', '待分析', '测试中', '完成', '无需测试', '报告PPT', 'Hold', '测试异常'];
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '';

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function signToken(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verifyToken(token) {
  if (!token) return null;
  const parts = String(token).split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  const expect = crypto.createHmac('sha256', TOKEN_SECRET).update(body).digest('base64url');
  if (!safeEqual(sig, expect)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!p.exp || p.exp < Date.now()) return null;
    if (p.adm !== 1) return null;
    return p;
  } catch {
    return null;
  }
}

function getAdminToken(req, body) {
  return (body && body.adminToken) || req.headers['x-admin-token'] || '';
}

function isAdminRequest(req, body) {
  return !!verifyToken(getAdminToken(req, body));
}

function applyCors(req, res) {
  if (!ALLOWED_ORIGIN) return;
  if (req.headers.origin === ALLOWED_ORIGIN) {
    res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Admin-Token');
  }
}

async function jbFetch(binId, path = '', options = {}) {
  const url = `https://api.jsonbin.io/v3/b/${binId}${path}`;
  const headers = { ...(options.headers || {}) };
  const isMaster = String(API_KEY).startsWith('$2');
  if (isMaster) headers['X-Master-Key'] = API_KEY;
  else headers['X-Access-Key'] = API_KEY;

  let res = await fetch(url, { ...options, headers });
  if (res.status === 401 || res.status === 403) {
    const alt = { ...(options.headers || {}) };
    if (isMaster) alt['X-Access-Key'] = API_KEY;
    else alt['X-Master-Key'] = API_KEY;
    res = await fetch(url, { ...options, headers: alt });
  }
  return res;
}

async function getBin(binId) {
  if (!binId) throw new Error('缺少 Bin ID 配置');
  const res = await jbFetch(binId, '/latest', { headers: { 'X-Bin-Meta': 'false' } });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`JSONBin 读取失败(${res.status}): ${txt.slice(0, 200)}`);
  }
  const data = await res.json();
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data.record)) return data.record;
  return [];
}

async function putBin(binId, arr, label = '数据') {
  if (!binId) throw new Error('缺少 Bin ID 配置');
  const body = JSON.stringify(arr);
  const bytes = Buffer.byteLength(body, 'utf8');
  if (bytes > MAX_BYTES) {
    const e = new Error(`${label}约 ${(bytes / 1024).toFixed(1)} KB，超过 100 KB 上限。请先归档或清理旧数据。`);
    e.status = 413;
    throw e;
  }
  const res = await jbFetch(binId, '', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    const e = new Error(`JSONBin 保存失败(${res.status}): ${txt.slice(0, 200)}`);
    e.status = res.status === 413 ? 413 : 500;
    throw e;
  }
  return true;
}

let localChain = Promise.resolve();

async function acquireRedisLock() {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  const key = 'siph:write:lock';
  const val = `${Date.now()}:${Math.random()}`;
  for (let i = 0; i < 24; i++) {
    const r = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(['SET', key, val, 'NX', 'PX', '15000'])
    });
    const j = await r.json().catch(() => ({}));
    if (j.result === 'OK') return { url, token, key, val };
    await new Promise(r => setTimeout(r, 250));
  }
  const e = new Error('系统繁忙：写锁等待超时，请稍后重试');
  e.status = 503;
  throw e;
}

async function releaseRedisLock(lock) {
  if (!lock) return;
  const script = "if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('del',KEYS[1]) else return 0 end";
  await fetch(lock.url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${lock.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(['EVAL', script, '1', lock.key, lock.val])
  }).catch(() => {});
}

function withLock(fn) {
  const run = async () => {
    const lk = await acquireRedisLock();
    try {
      return await fn();
    } finally {
      await releaseRedisLock(lk);
    }
  };
  const p = localChain.then(run, run);
  localChain = p.catch(() => {});
  return p;
}

function normalizeRecord(raw) {
  const it = { ...(raw || {}) };
  return {
    id: String(it.id || '').trim(),
    shipDate: String(it.shipDate || it['出片时间'] || '').trim(),
    mask: String(it.mask || it['MASK'] || '').trim(),
    lot: String(it.lot || it['LOT'] || '').trim(),
    wafer: String(it.wafer || it['WAFER'] || '').trim(),
    pieName: String(it.pieName || it['PIE负责人'] || '').trim(),
    testerReport: String(it.testerReport || it['测试报告'] || '').trim(),
    testNotes: String(it.testNotes || it['测试情况'] || '').trim(),
    status: String(it.status || it['晶圆状态'] || '').trim(),
    remarks: String(it.remarks || it['remarks'] || '').trim(),
    testReq: String(it.testReq || it['测试内容'] || '').trim(),
    expectedDate: String(it.expectedDate || it['预期完成'] || '').trim(),
    pieReport: String(it.pieReport || it['LOT报告'] || it['LOT 报告'] || '').trim(),
    testStartDate: String(it.testStartDate || it['测试时间'] || '').trim(),
    testerName: String(it.testerName || it['测试负责人'] || '').trim(),
    isCut: String(it.isCut || it['是否划片'] || '').trim(),
    location: String(it.location || it['存放位置'] || '').trim(),
    testEndDate: String(it.testEndDate || it['完成时间'] || '').trim(),
    urgency: String(it.urgency || it['紧急程度'] || '').trim()
  };
}

function compactRecord(obj) {
  const out = {};
  Object.keys(obj || {}).forEach(k => {
    const v = obj[k];
    if (v !== '' && v !== null && v !== undefined) out[k] = v;
  });
  return out;
}

function splitWaferString(raw) {
  if (!raw) return [''];
  const s = String(raw).replace(/\r/g, '\n').trim();
  if (!s) return [''];
  const rawTokens = s.split(/[\n,，、;；\s\/]+/).filter(Boolean);
  const tokens = [];

  for (const tok of rawTokens) {
    if (/^#\d+(?:-\d+)?(?:#\d+(?:-\d+)?)+$/.test(tok)) {
      const m = tok.match(/#\d+(?:-\d+)?/g);
      if (m) { tokens.push(...m); continue; }
    }
    if (/^[A-Za-z]+\d+(?:[A-Za-z]+\d+)+$/.test(tok)) {
      const m = tok.match(/[A-Za-z]+\d+/g);
      if (m) { tokens.push(...m); continue; }
    }
    tokens.push(tok);
  }

  const out = [];
  let lastPrefix = '';
  for (const tok of tokens) {
    if (/^\d+$/.test(tok)) {
      if (lastPrefix === '#') { out.push('#' + tok); continue; }
      if (lastPrefix && /^[A-Za-z]+$/.test(lastPrefix)) { out.push(lastPrefix + tok); continue; }
    }
    const p = /^(#|[A-Za-z]+)/.exec(tok);
    if (p) lastPrefix = p[1];
    out.push(tok);
  }
  return out.length ? out : [s];
}

function expandRecordByWafer(rec) {
  const norm = normalizeRecord(rec);
  const list = splitWaferString(norm.wafer);
  if (list.length <= 1) return [{ ...norm, wafer: (list[0] || '').trim() }];
  return list.map((w, idx) => ({
    ...norm,
    id: norm.id ? `${norm.id}_${idx + 1}` : '',
    wafer: w.trim()
  }));
}

function bizKey(it) {
  return [it.shipDate, it.mask, it.lot, it.wafer]
    .map(x => String(x || '').trim().toUpperCase())
    .join('|');
}

function expandKeys(rec) {
  return expandRecordByWafer(rec).map(bizKey);
}

function mergeArchive(oldList, incomingList) {
  const map = new Map();
  oldList.forEach(r => {
    expandRecordByWafer(r).forEach(n => map.set(bizKey(n), compactRecord(n)));
  });
  incomingList.forEach(r => {
    expandRecordByWafer(r).forEach(n => {
      const k = bizKey(n);
      const old = map.get(k);
      const merged = { ...(old || {}), ...compactRecord(n) };
      if (!merged.id && old && old.id) merged.id = old.id;
      map.set(k, merged);
    });
  });
  return Array.from(map.values());
}

function getQuarterKey(dateStr) {
  const m = /^(\d{4})-(\d{2})/.exec(dateStr || '');
  if (!m) return '未知';
  const mon = parseInt(m[2], 10);
  if (mon < 1 || mon > 12) return '未知';
  return `${m[1]}-Q${Math.ceil(mon / 3)}`;
}

function needArchiveBin(res) {
  if (!ARCHIVE_BIN_ID) {
    res.status(400).json({
      error: '未配置 JSONBIN_ARCHIVE_BIN_ID。为防止历史丢失，已禁止删除/改PIE/归档清理。请先新建独立归档 Bin 并配置环境变量。'
    });
    return false;
  }
  return true;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  applyCors(req, res);
  if (req.method === 'OPTIONS') return res.status(204).end();

  if (!BIN_ID || !API_KEY) {
    return res.status(500).json({ error: 'Vercel 环境变量 JSONBIN_BIN_ID / JSONBIN_KEY 未配置' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = {}; }
  }
  if (!body || typeof body !== 'object') body = {};

  const url = new URL(req.url, 'http://localhost');
  const action = body.action || url.searchParams.get('action') || '';

  try {
    /* ---------- 管理员口令换 token（不强制登录，只在点管理时用） ---------- */
    if (action === 'admin_login') {
      if (req.method !== 'POST' && req.method !== 'PUT') return res.status(405).json({ error: '方法不允许' });
      if (!ADMIN_PASSWORD) return res.status(500).json({ error: '服务端未配置 ADMIN_PASSWORD' });
      const pw = String(body.password || '');
      if (!safeEqual(pw, ADMIN_PASSWORD)) return res.status(403).json({ error: '管理员口令错误' });
      const exp = Date.now() + 4 * 3600 * 1000;
      const token = signToken({ adm: 1, exp });
      return res.status(200).json({ ok: true, token, exp });
    }

    if (action === 'admin_check') {
      return res.status(200).json({ isAdmin: isAdminRequest(req, body) });
    }

    /* ---------- GET 在线数据：免密查看 ---------- */
    if (req.method === 'GET') {
      const online = await getBin(BIN_ID);
      const version = crypto.createHash('sha1').update(JSON.stringify(online)).digest('hex');
      return res.status(200).json({ record: online, version });
    }

    if (req.method !== 'POST' && req.method !== 'PUT') {
      return res.status(405).json({ error: '不支持的请求方法' });
    }

    if (Array.isArray(body)) {
      return res.status(400).json({ error: '旧版整包覆盖已禁用，请使用带 action 的接口' });
    }

    /* ---------- 免密 PIE 登记 ---------- */
    if (action === 'pie_add') {
      const rawItems = Array.isArray(body.recordsToAdd) ? body.recordsToAdd : [];
      if (!rawItems.length || rawItems.length > 30) {
        return res.status(400).json({ error: '单次登记需在 1~30 片之间' });
      }

      const cleanItems = [];
      for (const it of rawItems) {
        const mask = String(it.mask || '').trim();
        const lot = String(it.lot || '').trim();
        const wafer = String(it.wafer || '').trim();
        const shipDate = String(it.shipDate || '').trim();
        const pieName = String(it.pieName || '').trim();
        const remarks = String(it.remarks || '').trim();
        const testReq = String(it.testReq || '').trim();
        const expectedDate = String(it.expectedDate || '').trim();
        if (!mask || !lot || !wafer || !shipDate || !pieName || !remarks || !testReq || !expectedDate) {
          return res.status(400).json({ error: 'PIE 登记必填项不完整' });
        }
        cleanItems.push(compactRecord({
          id: Date.now().toString() + Math.random().toString(36).substring(2, 7),
          mask, lot, wafer, shipDate, pieName, remarks, testReq,
          pieReport: String(it.pieReport || '').trim(),
          urgency: String(it.urgency || '正常').trim() === '加急' ? '加急' : '正常',
          expectedDate,
          status: '待测试'
        }));
      }

      return await withLock(async () => {
        const online = await getBin(BIN_ID);
        online.push(...cleanItems);
        await putBin(BIN_ID, online, '在线库');
        return res.status(200).json({ ok: true, added: cleanItems.length });
      });
    }

    /* ---------- 测试更新：免密，但只允许改测试白名单字段 ---------- */
    if (action === 'update') {
      const allowed = ['testerName', 'status', 'isCut', 'testStartDate', 'testEndDate', 'location', 'testNotes', 'testerReport'];
      const patch = {};
      const src = body.updatedData || {};
      allowed.forEach(k => { if (k in src) patch[k] = src[k]; });
      if ('status' in patch && !VALID_STATUS.includes(String(patch.status || ''))) {
        delete patch.status;
      }
      if ('isCut' in patch && !['', '是', '否'].includes(String(patch.isCut || ''))) {
        delete patch.isCut;
      }

      return await withLock(async () => {
        const online = await getBin(BIN_ID);
        const idx = online.findIndex(r => r.id === body.recordId);
        if (idx === -1) return res.status(404).json({ error: '记录不存在或已被删除，请刷新' });
        online[idx] = { ...online[idx], ...patch };
        await putBin(BIN_ID, online, '在线库');
        return res.status(200).json({ ok: true, record: online[idx] });
      });
    }

    /* ---------- 以下全部仅管理员 token 可用 ---------- */
    if (!isAdminRequest(req, body)) {
      return res.status(403).json({ error: '需要管理员权限。请先点击页面顶部“管理”输入管理员口令。' });
    }

    if (action === 'add') {
      const items = Array.isArray(body.recordsToAdd) ? body.recordsToAdd : [];
      if (!items.length) return res.status(400).json({ error: 'recordsToAdd 为空' });
      return await withLock(async () => {
        const online = await getBin(BIN_ID);
        const expanded = items.flatMap(expandRecordByWafer).map(compactRecord);
        online.push(...expanded);
        await putBin(BIN_ID, online, '在线库');
        return res.status(200).json({ ok: true, added: expanded.length });
      });
    }

    if (action === 'edit_wafer') {
      if (!needArchiveBin(res)) return;
      const incoming = Array.isArray(body.recordsToAdd) ? body.recordsToAdd : [];
      if (!incoming.length) return res.status(400).json({ error: 'recordsToAdd 为空' });

      return await withLock(async () => {
        const online = await getBin(BIN_ID);
        const idx = online.findIndex(r => r.id === body.recordId);
        if (idx === -1) return res.status(404).json({ error: '记录不存在或已被删除，请刷新' });

        const original = online[idx];
        const archive = await getBin(ARCHIVE_BIN_ID);
        const mergedArchive = mergeArchive(archive, [{ ...original, _editedAt: new Date().toISOString() }]);
        await putBin(ARCHIVE_BIN_ID, mergedArchive, '归档库');

        const verifyArchive = await getBin(ARCHIVE_BIN_ID);
        const archiveKeys = new Set(verifyArchive.map(bizKey));
        for (const k of expandKeys(original)) {
          if (!archiveKeys.has(k)) {
            return res.status(500).json({ error: '原记录归档校验失败，已取消修改' });
          }
        }

        online.splice(idx, 1, ...incoming.flatMap(expandRecordByWafer).map(compactRecord));
        await putBin(BIN_ID, online, '在线库');
        return res.status(200).json({ ok: true, remain: online.length });
      });
    }

    if (action === 'delete') {
      if (!needArchiveBin(res)) return;
      return await withLock(async () => {
        const online = await getBin(BIN_ID);
        const idx = online.findIndex(r => r.id === body.recordId);
        if (idx === -1) return res.status(404).json({ error: '记录不存在或已被删除，请刷新' });

        const target = online[idx];
        const archive = await getBin(ARCHIVE_BIN_ID);
        const mergedArchive = mergeArchive(archive, [{ ...target, _deletedAt: new Date().toISOString() }]);
        await putBin(ARCHIVE_BIN_ID, mergedArchive, '归档库');

        const verifyArchive = await getBin(ARCHIVE_BIN_ID);
        const archiveKeys = new Set(verifyArchive.map(bizKey));
        for (const k of expandKeys(target)) {
          if (!archiveKeys.has(k)) {
            return res.status(500).json({ error: '归档校验失败，未删除在线记录' });
          }
        }

        const remain = online.filter(r => r.id !== target.id);
        await putBin(BIN_ID, remain, '在线库');
        return res.status(200).json({ ok: true, deleted: 1, remain: remain.length });
      });
    }

    if (action === 'archive_list') {
      if (!ARCHIVE_BIN_ID) return res.status(200).json({ record: [], warning: '未配置 JSONBIN_ARCHIVE_BIN_ID' });
      const archive = await getBin(ARCHIVE_BIN_ID);
      return res.status(200).json({ record: archive, count: archive.length });
    }

    if (action === 'archive_import') {
      if (!needArchiveBin(res)) return;
      const records = Array.isArray(body.records) ? body.records : [];
      if (!records.length) return res.status(400).json({ error: 'records 为空' });
      return await withLock(async () => {
        const archive = await getBin(ARCHIVE_BIN_ID);
        const merged = mergeArchive(archive, records);
        await putBin(ARCHIVE_BIN_ID, merged, '归档库');
        return res.status(200).json({ ok: true, imported: records.length, count: merged.length });
      });
    }

    if (action === 'archive_merge_quarters') {
      if (!needArchiveBin(res)) return;
      const quarters = Array.isArray(body.quarters) ? body.quarters : [];
      if (!quarters.length) return res.status(400).json({ error: 'quarters 为空' });
      return await withLock(async () => {
        const online = await getBin(BIN_ID);
        const targets = online.filter(it => quarters.includes(getQuarterKey(it.shipDate)));
        const archive = await getBin(ARCHIVE_BIN_ID);
        const merged = mergeArchive(archive, targets);
        await putBin(ARCHIVE_BIN_ID, merged, '归档库');
        return res.status(200).json({ ok: true, merged: targets.length, archiveCount: merged.length });
      });
    }

    if (action === 'archive_clean_quarters') {
      if (!needArchiveBin(res)) return;
      const quarters = Array.isArray(body.quarters) ? body.quarters : [];
      if (!quarters.length) return res.status(400).json({ error: 'quarters 为空' });

      return await withLock(async () => {
        const online = await getBin(BIN_ID);
        const targets = online.filter(it => quarters.includes(getQuarterKey(it.shipDate)));
        if (!targets.length) return res.status(404).json({ error: '没有匹配的在线记录' });

        const blocked = targets.filter(it => !FINISHED.includes(String(it.status || '').trim()));
        if (blocked.length) {
          return res.status(409).json({
            error: '包含未完成/待测试/测试中/Hold/异常记录，禁止清理',
            blocked: blocked.slice(0, 20).map(it => ({
              mask: it.mask,
              lot: it.lot,
              wafer: it.wafer,
              status: it.status || '空',
              shipDate: it.shipDate || ''
            }))
          });
        }

        const archive = await getBin(ARCHIVE_BIN_ID);
        const merged = mergeArchive(archive, targets);
        await putBin(ARCHIVE_BIN_ID, merged, '归档库');

        const verifyArchive = await getBin(ARCHIVE_BIN_ID);
        const archiveKeys = new Set(verifyArchive.map(bizKey));
        for (const target of targets) {
          for (const k of expandKeys(target)) {
            if (!archiveKeys.has(k)) {
              return res.status(500).json({ error: '归档校验失败，已取消云端清理，在线数据未删除' });
            }
          }
        }

        const remain = online.filter(it => !quarters.includes(getQuarterKey(it.shipDate)));
        await putBin(BIN_ID, remain, '在线库');
        return res.status(200).json({
          ok: true,
          deleted: targets.length,
          remain: remain.length,
          archiveCount: merged.length
        });
      });
    }

    if (action === 'export_all') {
      const online = await getBin(BIN_ID);
      const archive = ARCHIVE_BIN_ID ? await getBin(ARCHIVE_BIN_ID) : [];
      const merged = mergeArchive(archive, online);
      return res.status(200).json({ record: merged });
    }

    return res.status(400).json({ error: `未知 action: ${action}` });
  } catch (err) {
    const status = err.status || 500;
    return res.status(status).json({ error: err.message || '服务端错误' });
  }
}
