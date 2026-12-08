// api/jsonbin.js
export default async function handler(req, res) {
  // 允许跨域
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // 注意：这里的变量名必须和你 Vercel 后台设置的一致
  const BIN_ID = process.env.JSONBIN_BIN_ID;
  const API_KEY = process.env.JSONBIN_KEY;
  
  // 🌟 从 Vercel 环境变量读取删除密码（如果你没配，默认是 xqxq）
  const DELETE_PASSWORD = process.env.DELETE_PASSWORD || 'xqxq';

  if (!BIN_ID || !API_KEY) {
    return res.status(500).json({ error: 'Vercel 环境变量未配置' });
  }

  const baseUrl = `https://api.jsonbin.io/v3/b/${BIN_ID}`;

  try {
    // ==========================================
    // 1. 处理 GET 请求 (直接返回最新数据)
    // ==========================================
    if (req.method === 'GET') {
      const response = await fetch(`${baseUrl}/latest`, {
        headers: { 'X-Access-Key': API_KEY }
      });
      const data = await response.json();
      return res.status(response.status).json(data);
    }

    // ==========================================
    // 2. 处理 PUT 请求 (后端拉取 -> 合并 -> 保存)
    // ==========================================
    if (req.method === 'PUT') {
      const payload = req.body;

      // 如果前端传来的是数组（旧版逻辑兜底），直接覆盖保存
      if (Array.isArray(payload)) {
        const putRes = await fetch(baseUrl, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', 'X-Access-Key': API_KEY },
          body: JSON.stringify(payload)
        });
        return res.status(putRes.status).json(await putRes.json());
      }

      // 新版精准操作逻辑
      const { action, recordId, updatedData, recordsToAdd, password } = payload;

      // 🌟 核心拦截：如果是删除操作，先校验密码
      if (action === 'delete') {
        if (password !== DELETE_PASSWORD) {
          return res.status(403).json({ error: '删除口令错误，操作已被拒绝！' });
        }
      }

      // 去 JSONBin 拉取服务器上最新的全量数据
      const getRes = await fetch(`${baseUrl}/latest`, {
        headers: { 'X-Access-Key': API_KEY }
      });
      const getJson = await getRes.json();
      let serverData = Array.isArray(getJson.record) ? getJson.record : [];

      // 根据不同的 action 修改最新数据
      if (action === 'update') {
        // 更新单条记录
        const idx = serverData.findIndex(r => r.id === recordId);
        if (idx !== -1) Object.assign(serverData[idx], updatedData);
        
      } else if (action === 'delete') {
        // 删除单条记录
        serverData = serverData.filter(r => r.id !== recordId);
        
      } else if (action === 'add') {
        // 新增记录（支持多条，如拆分WAFER）
        if (Array.isArray(recordsToAdd)) {
          serverData.push(...recordsToAdd);
        } else {
          serverData.push(recordsToAdd);
        }
        
      } else if (action === 'edit_wafer') {
        // 修改PIE信息（包含拆分逻辑）：先删旧的，再加新的
        serverData = serverData.filter(r => r.id !== recordId);
        if (Array.isArray(recordsToAdd)) {
          serverData.push(...recordsToAdd);
        }
      }

      // 🌟 将合并后的最新数据保存回 JSONBin（紧凑格式，自动省空间）
      const putRes = await fetch(baseUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-Access-Key': API_KEY },
        body: JSON.stringify(serverData)
      });
      
      const putData = await putRes.json();
      return res.status(putRes.status).json(putData);
    }

  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
}
