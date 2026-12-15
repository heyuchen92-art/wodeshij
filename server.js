/**
 * Minecraft 生存版多人联机服务端 (零外部依赖，纯原生 Node.js)
 * 功能：
 *  1. 静态托管 index.html (http://localhost:3000)
 *  2. 邮箱 + 密码注册与登录 (POST /api/register, POST /api/login, POST /api/save)
 *  3. 账号数据与背包/坐标持久化存储 (users.json)
 *  4. 世界种子与全服方块修改持久化存储 (world_edits.json)
 *  5. 原生 RFC 6455 WebSocket 多人实时位置、方块建造/破坏、聊天与指令同步
 *
 * 启动方式：
 *   node server.js
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const USERS_FILE = path.join(__dirname, 'users.json');
const WORLD_FILE = path.join(__dirname, 'world_edits.json');
const HTML_FILE = path.join(__dirname, 'index.html');

// ==================== 数据持久化 ====================
let users = {};
try {
  if (fs.existsSync(USERS_FILE)) {
    users = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
  } else {
    fs.writeFileSync(USERS_FILE, JSON.stringify({}, null, 2), 'utf8');
  }
} catch (err) {
  console.error('[存储警告] 读取 users.json 失败，使用空数据库:', err.message);
  users = {};
}

let worldState = {
  seed: 1337420,
  edits: {} // "x,y,z" -> blockId
};
try {
  if (fs.existsSync(WORLD_FILE)) {
    const parsed = JSON.parse(fs.readFileSync(WORLD_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      worldState.seed = Number(parsed.seed) || 1337420;
      worldState.edits = parsed.edits && typeof parsed.edits === 'object' ? parsed.edits : {};
    }
  } else {
    fs.writeFileSync(WORLD_FILE, JSON.stringify(worldState, null, 2), 'utf8');
  }
} catch (err) {
  console.error('[存储警告] 读取 world_edits.json 失败，使用默认世界:', err.message);
}

let saveUsersTimer = null;
function scheduleSaveUsers() {
  if (saveUsersTimer) return;
  saveUsersTimer = setTimeout(() => {
    saveUsersTimer = null;
    fs.writeFile(USERS_FILE, JSON.stringify(users, null, 2), 'utf8', (err) => {
      if (err) console.error('[存储错误] 保存 users.json 失败:', err.message);
    });
  }, 500);
}

let saveWorldTimer = null;
function scheduleSaveWorld() {
  if (saveWorldTimer) return;
  saveWorldTimer = setTimeout(() => {
    saveWorldTimer = null;
    fs.writeFile(WORLD_FILE, JSON.stringify(worldState, null, 2), 'utf8', (err) => {
      if (err) console.error('[存储错误] 保存 world_edits.json 失败:', err.message);
    });
  }, 800);
}

// ==================== 密码加密与会话管理 ====================
const sessions = new Map(); // token -> { email, createdAt }

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}

function verifyPassword(password, salt, expectedHash) {
  try {
    const derived = crypto.scryptSync(password, salt, 64);
    const target = Buffer.from(expectedHash, 'hex');
    return derived.length === target.length && crypto.timingSafeEqual(derived, target);
  } catch {
    return false;
  }
}

function createSession(email) {
  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, { email, createdAt: Date.now() });
  return token;
}

function sanitizeUser(user) {
  return {
    email: user.email,
    username: user.username,
    createdAt: user.createdAt,
    playerData: user.playerData || null
  };
}

function isValidEmail(email) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 100;
}

// ==================== HTTP 路由与 CORS ====================
function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

function sendJson(res, statusCode, payload) {
  setCorsHeaders(res);
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 256 * 1024) {
        reject(new Error('请求体过大'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error('无效的 JSON 格式'));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  setCorsHeaders(res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = reqUrl.pathname;

  // 托管前端 index.html
  if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    fs.readFile(HTML_FILE, 'utf8', (err, html) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('未找到 index.html，请将 index.html 放在与 server.js 相同的目录下。');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    return;
  }

  // 服务器状态查询
  if (req.method === 'GET' && pathname === '/api/status') {
    let onlineCount = 0;
    for (const c of clients.values()) {
      if (c.authenticated) onlineCount++;
    }
    sendJson(res, 200, {
      ok: true,
      online: onlineCount,
      registeredUsers: Object.keys(users).length,
      seed: worldState.seed
    });
    return;
  }

  // 邮箱注册接口
  if (req.method === 'POST' && pathname === '/api/register') {
    try {
      const body = await readJsonBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      let username = String(body.username || '').trim();

      if (!isValidEmail(email)) {
        return sendJson(res, 400, { ok: false, error: '请输入有效的电子邮箱地址' });
      }
      if (password.length < 6) {
        return sendJson(res, 400, { ok: false, error: '密码长度不能少于 6 位' });
      }
      if (!username) {
        username = email.split('@')[0];
      }
      username = username.slice(0, 20);
      if (username.length < 2) {
        return sendJson(res, 400, { ok: false, error: '游戏昵称至少需要 2 个字符' });
      }
      if (users[email]) {
        return sendJson(res, 409, { ok: false, error: '该邮箱已被注册，请切换到登录标签页' });
      }

      const { salt, hash } = hashPassword(password);
      users[email] = {
        email,
        username,
        salt,
        hash,
        createdAt: new Date().toISOString(),
        playerData: {
          x: 0.5,
          y: 36,
          z: 0.5,
          yaw: 0,
          pitch: 0,
          hp: 20,
          hunger: 20,
          gamemode: 'survival',
          inventory: null
        }
      };
      scheduleSaveUsers();

      const token = createSession(email);
      console.log(`[注册成功] ${username} <${email}>`);
      return sendJson(res, 200, {
        ok: true,
        token,
        user: sanitizeUser(users[email])
      });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // 邮箱登录接口
  if (req.method === 'POST' && pathname === '/api/login') {
    try {
      const body = await readJsonBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');

      const user = users[email];
      if (!user || !verifyPassword(password, user.salt, user.hash)) {
        return sendJson(res, 401, { ok: false, error: '邮箱或密码错误，请检查后重试' });
      }

      const token = createSession(email);
      console.log(`[登录成功] ${user.username} <${email}>`);
      return sendJson(res, 200, {
        ok: true,
        token,
        user: sanitizeUser(user)
      });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // 保存玩家存档接口
  if (req.method === 'POST' && pathname === '/api/save') {
    try {
      const body = await readJsonBody(req);
      const token = String(body.token || '');
      const session = sessions.get(token);
      if (!session || !users[session.email]) {
        return sendJson(res, 401, { ok: false, error: '登录会话已失效，请重新登录' });
      }
      if (body.playerData && typeof body.playerData === 'object') {
        users[session.email].playerData = {
          ...users[session.email].playerData,
          ...body.playerData
        };
        scheduleSaveUsers();
      }
      return sendJson(res, 200, { ok: true });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  sendJson(res, 404, { ok: false, error: 'Not Found' });
});

// ==================== 原生 WebSocket 联机引擎 ====================
const clients = new Map(); // id -> clientObj
let nextClientId = 1;

function wsSend(socket, obj) {
  if (!socket || socket.destroyed || !socket.writable) return;
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  try {
    socket.write(Buffer.concat([header, payload]));
  } catch {
    // 忽略已断开的 socket 写入错误
  }
}

function broadcast(obj, exceptId = null) {
  for (const [id, client] of clients) {
    if (client.authenticated && id !== exceptId) {
      wsSend(client.socket, obj);
    }
  }
}

function getPlayerSummary(client) {
  return {
    id: client.id,
    username: client.username,
    email: client.email,
    x: client.state.x,
    y: client.state.y,
    z: client.state.z,
    yaw: client.state.yaw,
    pitch: client.state.pitch,
    held: client.state.held || 0,
    sprinting: !!client.state.sprinting
  };
}

function handleClientMessage(client, msg) {
  if (!msg || typeof msg !== 'object') return;

  // 第一步：必须通过登录 token 鉴权
  if (!client.authenticated) {
    if (msg.type === 'auth' && typeof msg.token === 'string') {
      const session = sessions.get(msg.token);
      if (!session || !users[session.email]) {
        wsSend(client.socket, { type: 'auth_error', error: '会话已过期，请重新登录' });
        client.socket.end();
        return;
      }

      const email = session.email;
      const user = users[email];

      // 如果该邮箱已有旧连接，踢掉旧连接防止重影
      for (const [otherId, other] of clients) {
        if (otherId !== client.id && other.authenticated && other.email === email) {
          wsSend(other.socket, { type: 'kicked', reason: '你的账号在另一处登录' });
          other.socket.end();
          clients.delete(otherId);
        }
      }

      client.authenticated = true;
      client.email = email;
      client.username = user.username;
      const pd = user.playerData || { x: 0.5, y: 36, z: 0.5, yaw: 0, pitch: 0, hp: 20, hunger: 20, gamemode: 'survival', inventory: null };
      client.state = {
        x: Number(pd.x) || 0.5,
        y: Number(pd.y) || 36,
        z: Number(pd.z) || 0.5,
        yaw: Number(pd.yaw) || 0,
        pitch: Number(pd.pitch) || 0,
        hp: Number(pd.hp) || 20,
        hunger: Number(pd.hunger) || 20,
        gamemode: pd.gamemode || 'survival',
        held: 0,
        sprinting: false
      };

      const onlinePlayers = [];
      for (const [otherId, other] of clients) {
        if (other.authenticated && otherId !== client.id) {
          onlinePlayers.push(getPlayerSummary(other));
        }
      }

      wsSend(client.socket, {
        type: 'welcome',
        id: client.id,
        email: client.email,
        username: client.username,
        seed: worldState.seed,
        playerData: pd,
        edits: worldState.edits,
        players: onlinePlayers
      });

      broadcast({
        type: 'player_join',
        player: getPlayerSummary(client)
      }, client.id);

      console.log(`[进入世界] ${client.username} (${client.email}) 已连接`);
    }
    return;
  }

  // 已鉴权玩家消息
  if (msg.type === 'move') {
    client.state.x = Number(msg.x) || 0;
    client.state.y = Number(msg.y) || 36;
    client.state.z = Number(msg.z) || 0;
    client.state.yaw = Number(msg.yaw) || 0;
    client.state.pitch = Number(msg.pitch) || 0;
    client.state.held = Number(msg.held) || 0;
    client.state.sprinting = !!msg.sprinting;
    if (typeof msg.hp === 'number') client.state.hp = msg.hp;
    if (typeof msg.hunger === 'number') client.state.hunger = msg.hunger;
    if (typeof msg.gamemode === 'string') client.state.gamemode = msg.gamemode;

    broadcast({
      type: 'player_move',
      id: client.id,
      x: client.state.x,
      y: client.state.y,
      z: client.state.z,
      yaw: client.state.yaw,
      pitch: client.state.pitch,
      held: client.state.held,
      sprinting: client.state.sprinting
    }, client.id);
  } else if (msg.type === 'save_state' && msg.playerData) {
    const user = users[client.email];
    if (user) {
      user.playerData = {
        ...user.playerData,
        ...msg.playerData
      };
      scheduleSaveUsers();
    }
  } else if (msg.type === 'block') {
    const bx = Math.floor(Number(msg.x));
    const by = Math.floor(Number(msg.y));
    const bz = Math.floor(Number(msg.z));
    const bid = Math.floor(Number(msg.id));
    if (Number.isFinite(bx) && Number.isFinite(by) && Number.isFinite(bz) && bid >= 0 && bid <= 100) {
      worldState.edits[`${bx},${by},${bz}`] = bid;
      scheduleSaveWorld();
      broadcast({
        type: 'block',
        x: bx,
        y: by,
        z: bz,
        id: bid,
        by: client.username
      }, client.id);
    }
  } else if (msg.type === 'chat' && typeof msg.text === 'string') {
    const cleanText = msg.text.trim().slice(0, 200);
    if (!cleanText) return;
    if (cleanText === '/list') {
      const names = [];
      for (const c of clients.values()) {
        if (c.authenticated) names.push(c.username);
      }
      wsSend(client.socket, {
        type: 'system',
        text: `当前在线玩家 (${names.length}人): ${names.join(', ')}`
      });
      return;
    }
    broadcast({
      type: 'chat',
      name: client.username,
      text: cleanText
    }, null);
  }
}

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return;
  }

  const accept = crypto
    .createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');

  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );

  const id = String(nextClientId++);
  const client = {
    id,
    socket,
    authenticated: false,
    email: null,
    username: null,
    state: { x: 0.5, y: 36, z: 0.5, yaw: 0, pitch: 0, hp: 20, hunger: 20, gamemode: 'survival', held: 0, sprinting: false }
  };
  clients.set(id, client);

  // 10秒内未完成 token 鉴权则断开
  const authTimeout = setTimeout(() => {
    if (!client.authenticated) {
      socket.destroy();
      clients.delete(id);
    }
  }, 10000);

  let rxBuffer = Buffer.alloc(0);

  socket.on('data', (chunk) => {
    rxBuffer = Buffer.concat([rxBuffer, chunk]);

    while (rxBuffer.length >= 2) {
      const firstByte = rxBuffer[0];
      const secondByte = rxBuffer[1];
      const opcode = firstByte & 0x0f;
      const isMasked = (secondByte & 0x80) !== 0;
      let payloadLen = secondByte & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (rxBuffer.length < 4) break;
        payloadLen = rxBuffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (rxBuffer.length < 10) break;
        payloadLen = Number(rxBuffer.readBigUInt64BE(2));
        offset = 10;
      }

      const maskLen = isMasked ? 4 : 0;
      const totalFrameLen = offset + maskLen + payloadLen;
      if (rxBuffer.length < totalFrameLen) break;

      let payload = rxBuffer.subarray(offset + maskLen, totalFrameLen);
      if (isMasked) {
        const mask = rxBuffer.subarray(offset, offset + 4);
        const unmasked = Buffer.alloc(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          unmasked[i] = payload[i] ^ mask[i & 3];
        }
        payload = unmasked;
      }

      rxBuffer = rxBuffer.subarray(totalFrameLen);

      if (opcode === 0x8) {
        // Close frame
        socket.end();
        return;
      } else if (opcode === 0x9) {
        // Ping -> Pong
        const pong = Buffer.concat([Buffer.from([0x8a, payload.length]), payload]);
        socket.write(pong);
      } else if (opcode === 0x1) {
        // Text frame
        try {
          const msg = JSON.parse(payload.toString('utf8'));
          handleClientMessage(client, msg);
        } catch {
          // 忽略格式异常的数据包
        }
      }
    }
  });

  const cleanup = () => {
    clearTimeout(authTimeout);
    if (clients.has(id)) {
      if (client.authenticated) {
        // 断开时自动保存玩家坐标与状态
        const user = users[client.email];
        if (user) {
          user.playerData = {
            ...user.playerData,
            x: client.state.x,
            y: client.state.y,
            z: client.state.z,
            yaw: client.state.yaw,
            pitch: client.state.pitch,
            hp: client.state.hp,
            hunger: client.state.hunger,
            gamemode: client.state.gamemode
          };
          scheduleSaveUsers();
        }
        broadcast({ type: 'player_leave', id, name: client.username }, id);
        console.log(`[离开世界] ${client.username} (${client.email}) 已断开并存档`);
      }
      clients.delete(id);
    }
  };

  socket.on('close', cleanup);
  socket.on('error', cleanup);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('=====================================================');
  console.log(`  我的世界生存版多人服务器已启动!`);
  console.log(`  本机访问地址: http://localhost:${PORT}`);
  console.log(`  已注册账号数: ${Object.keys(users).length} | 世界种子: ${worldState.seed}`);
  console.log('=====================================================');
});
