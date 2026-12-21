const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');
const { createDatabase } = require('./db');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

const SESSION_COOKIE_NAME = 'mafalu_session';

function getLanUrls(port) {
  const urls = [];
  const hostName = os.hostname();
  if (hostName && hostName.endsWith('.local')) {
    urls.push(`http://${hostName}:${port}`);
  }
  const nets = os.networkInterfaces();
  for (const entries of Object.values(nets)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal) {
        urls.push(`http://${info.address}:${port}`);
      }
    }
  }
  return urls;
}

function parseCookies(req) {
  const raw = req.headers?.cookie || '';
  const out = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

function signSessionToken(secret, maxAgeSeconds) {
  const exp = Math.floor(Date.now() / 1000) + maxAgeSeconds;
  const payload = String(exp);
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

function verifySessionToken(token, secret) {
  if (!token || !token.includes('.')) return false;
  const [payload, sig] = token.split('.');
  const exp = Number(payload);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 10 * 1024 * 1024) {
        reject(new Error('El cuerpo de la solicitud es demasiado grande.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(parsed);
      } catch {
        reject(new Error('JSON inválido.'));
      }
    });
    req.on('error', reject);
  });
}

function serveStaticFile(res, publicDir, pathname) {
  const safePath = pathname === '/' ? '/index.html' : pathname;
  const resolved = path.resolve(publicDir, '.' + safePath);
  if (!resolved.startsWith(publicDir)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  let filePath = resolved;
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(publicDir, 'index.html');
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const content = fs.readFileSync(filePath);
  res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': content.length });
  res.end(content);
}

function createRequestHandler(dbService, publicDir = path.join(__dirname, 'public'), options = {}) {
  const sseClients = new Set();

  function broadcastSse(eventName, payload) {
    const msg = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const clientRes of sseClients) {
      try {
        clientRes.write(msg);
      } catch {
        sseClients.delete(clientRes);
      }
    }
  }

  function broadcastChange(resource) {
    broadcastSse('data-changed', { resource, at: new Date().toISOString() });
  }

  function isRequestAuthenticated(req) {
    if (!dbService.isAuthEnabled()) return true;
    const cookies = parseCookies(req);
    return verifySessionToken(cookies[SESSION_COOKIE_NAME], dbService.getAuthSecret());
  }

  function getServerPort(req) {
    if (options.port) return options.port;
    const hostHeader = req.headers?.host || '';
    const match = hostHeader.match(/:(\d+)$/);
    return match ? Number(match[1]) : Number(process.env.PORT) || 3840;
  }

  function buildSessionCookie(req, token, maxAge) {
    const isHttps = req.headers?.['x-forwarded-proto'] === 'https' || Boolean(req.socket?.encrypted);
    const secureAttr = isHttps ? '; Secure' : '';
    return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secureAttr}`;
  }

  function getAccessibleUrls(req) {
    const urls = [];
    if (process.env.RAILWAY_PUBLIC_DOMAIN) {
      urls.push(`https://${process.env.RAILWAY_PUBLIC_DOMAIN}`);
    } else if (req.headers?.['x-forwarded-proto'] === 'https' && req.headers?.host) {
      urls.push(`https://${req.headers.host}`);
    }
    return [...urls, ...getLanUrls(getServerPort(req))];
  }

  const handler = async (req, res) => {
    try {
      const reqUrl = new URL(req.url, 'http://localhost');
      const pathname = reqUrl.pathname;
      const method = req.method.toUpperCase();

      if (!pathname.startsWith('/api/')) {
        if (method !== 'GET' && method !== 'HEAD') {
          return sendJson(res, 405, { error: 'Método no permitido' });
        }
        return serveStaticFile(res, publicDir, pathname);
      }

      if (pathname === '/api/health' && method === 'GET') {
        return sendJson(res, 200, { ok: true, service: 'administracion-mafalu' });
      }

      // Auth status & login/logout endpoints (always reachable)
      if (pathname === '/api/auth/status' && method === 'GET') {
        const authEnabled = dbService.isAuthEnabled();
        const authenticated = isRequestAuthenticated(req);
        return sendJson(res, 200, {
          auth_enabled: authEnabled,
          authenticated,
          env_locked: Boolean(process.env.MAFALU_PASSWORD && process.env.MAFALU_PASSWORD.trim()),
          connected_screens: sseClients.size,
          lan_urls: getAccessibleUrls(req)
        });
      }

      if (pathname === '/api/auth/login' && method === 'POST') {
        const body = await readJsonBody(req);
        if (!dbService.isAuthEnabled()) {
          return sendJson(res, 200, { ok: true, auth_enabled: false, authenticated: true });
        }
        if (!dbService.verifyAuthPassword(body.password)) {
          return sendJson(res, 401, { error: 'Clave incorrecta.' });
        }
        const remember = body.remember !== false;
        const maxAge = remember ? 30 * 24 * 60 * 60 : 12 * 60 * 60;
        const token = signSessionToken(dbService.getAuthSecret(), maxAge);
        const cookie = buildSessionCookie(req, token, maxAge);
        return sendJson(res, 200, { ok: true, authenticated: true }, { 'Set-Cookie': cookie });
      }

      if (pathname === '/api/auth/logout' && method === 'POST') {
        const cookie = buildSessionCookie(req, '', 0);
        return sendJson(res, 200, { ok: true, authenticated: false }, { 'Set-Cookie': cookie });
      }

      // Enforce session authentication when enabled
      if (!isRequestAuthenticated(req)) {
        return sendJson(res, 401, { error: 'Sesión requerida para acceder.', auth_required: true });
      }

      // Update / toggle access password
      if (pathname === '/api/auth/password' && method === 'PUT') {
        const body = await readJsonBody(req);
        if (body.enabled === false) {
          const out = dbService.clearAuthPassword();
          const clearCookie = buildSessionCookie(req, '', 0);
          return sendJson(res, 200, out, { 'Set-Cookie': clearCookie });
        }
        const out = dbService.setAuthPassword(body.password);
        const maxAge = 30 * 24 * 60 * 60;
        const token = signSessionToken(dbService.getAuthSecret(), maxAge);
        const cookie = buildSessionCookie(req, token, maxAge);
        return sendJson(res, 200, out, { 'Set-Cookie': cookie });
      }

      // Real-time Server-Sent Events stream
      if (pathname === '/api/events' && method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no'
        });

        sseClients.add(res);
        res.write(`event: connected\ndata: ${JSON.stringify({ screens: sseClients.size })}\n\n`);
        broadcastSse('screens', { screens: sseClients.size });

        const keepAlive = setInterval(() => {
          try {
            res.write(': ping\n\n');
          } catch {
            clearInterval(keepAlive);
            sseClients.delete(res);
          }
        }, 25000);
        if (typeof keepAlive.unref === 'function') keepAlive.unref();

        req.on('close', () => {
          clearInterval(keepAlive);
          sseClients.delete(res);
          broadcastSse('screens', { screens: sseClients.size });
        });
        return;
      }

      if (pathname === '/api/network' && method === 'GET') {
        return sendJson(res, 200, {
          port: getServerPort(req),
          lan_urls: getLanUrls(getServerPort(req)),
          connected_screens: sseClients.size,
          auth_enabled: dbService.isAuthEnabled()
        });
      }

      if (pathname === '/api/weekly' && method === 'GET') {
        const today = reqUrl.searchParams.get('today') || undefined;
        return sendJson(res, 200, dbService.getWeeklyReminders(today));
      }

      if (pathname === '/api/dashboard' && method === 'GET') {
        const today = reqUrl.searchParams.get('today') || undefined;
        return sendJson(res, 200, dbService.getDashboardSummary(today));
      }

      if (pathname === '/api/sales' && method === 'GET') {
        const today = reqUrl.searchParams.get('today') || undefined;
        return sendJson(res, 200, dbService.listSales(today));
      }

      if (pathname === '/api/sales' && method === 'POST') {
        const body = await readJsonBody(req);
        const created = dbService.createSale(body);
        broadcastChange('sales');
        return sendJson(res, 201, created);
      }

      const saleMatch = pathname.match(/^\/api\/sales\/(\d+)$/);
      if (saleMatch) {
        const saleId = Number(saleMatch[1]);
        if (method === 'GET') {
          const sale = dbService.getSale(saleId);
          return sale ? sendJson(res, 200, sale) : sendJson(res, 404, { error: 'Venta no encontrada' });
        }
        if (method === 'DELETE') {
          const deleted = dbService.deleteSale(saleId);
          if (deleted) broadcastChange('sales');
          return deleted ? sendJson(res, 200, { deleted: true }) : sendJson(res, 404, { error: 'Venta no encontrada' });
        }
      }

      const instActionMatch = pathname.match(/^\/api\/installments\/(\d+)\/(pay|unpay|remind)$/);
      if (instActionMatch && method === 'POST') {
        const instId = Number(instActionMatch[1]);
        const action = instActionMatch[2];
        const body = await readJsonBody(req);
        let updated = null;
        if (action === 'pay') updated = dbService.markInstallmentPaid(instId, body);
        else if (action === 'unpay') updated = dbService.markInstallmentPending(instId);
        else if (action === 'remind') updated = dbService.recordReminderSent(instId, body.timestamp);

        if (updated) broadcastChange('installments');
        return updated ? sendJson(res, 200, updated) : sendJson(res, 404, { error: 'Cuota no encontrada' });
      }

      const instMatch = pathname.match(/^\/api\/installments\/(\d+)$/);
      if (instMatch && method === 'PATCH') {
        const instId = Number(instMatch[1]);
        const body = await readJsonBody(req);
        const updated = dbService.updateInstallment(instId, body);
        if (updated) broadcastChange('installments');
        return updated ? sendJson(res, 200, updated) : sendJson(res, 404, { error: 'Cuota no encontrada' });
      }

      if (pathname === '/api/clients' && method === 'GET') {
        return sendJson(res, 200, dbService.listClients());
      }

      if (pathname === '/api/clients' && method === 'POST') {
        const body = await readJsonBody(req);
        const created = dbService.createClient(body);
        broadcastChange('clients');
        return sendJson(res, 201, created);
      }

      const clientMatch = pathname.match(/^\/api\/clients\/(\d+)$/);
      if (clientMatch) {
        const clientId = Number(clientMatch[1]);
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          const updated = dbService.updateClient(clientId, body);
          if (updated) broadcastChange('clients');
          return updated ? sendJson(res, 200, updated) : sendJson(res, 404, { error: 'Cliente no encontrado' });
        }
        if (method === 'DELETE') {
          const deleted = dbService.deleteClient(clientId);
          if (deleted) broadcastChange('clients');
          return deleted ? sendJson(res, 200, { deleted: true }) : sendJson(res, 404, { error: 'Cliente no encontrado' });
        }
      }

      if (pathname === '/api/repairs' && method === 'GET') {
        return sendJson(res, 200, dbService.listRepairs());
      }

      if (pathname === '/api/repairs' && method === 'POST') {
        const body = await readJsonBody(req);
        const created = dbService.createRepair(body);
        broadcastChange('repairs');
        return sendJson(res, 201, created);
      }

      const repairActionMatch = pathname.match(/^\/api\/repairs\/(\d+)\/(pay|unpay)$/);
      if (repairActionMatch && method === 'POST') {
        const repairId = Number(repairActionMatch[1]);
        const action = repairActionMatch[2];
        const body = await readJsonBody(req);
        const updated = action === 'pay' ? dbService.markRepairPaid(repairId, body) : dbService.markRepairUnpaid(repairId);
        if (updated) broadcastChange('repairs');
        return updated ? sendJson(res, 200, updated) : sendJson(res, 404, { error: 'Reparación no encontrada' });
      }

      const repairMatch = pathname.match(/^\/api\/repairs\/(\d+)$/);
      if (repairMatch) {
        const repairId = Number(repairMatch[1]);
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          const updated = dbService.updateRepair(repairId, body);
          if (updated) broadcastChange('repairs');
          return updated ? sendJson(res, 200, updated) : sendJson(res, 404, { error: 'Reparación no encontrada' });
        }
        if (method === 'DELETE') {
          const deleted = dbService.deleteRepair(repairId);
          if (deleted) broadcastChange('repairs');
          return deleted ? sendJson(res, 200, { deleted: true }) : sendJson(res, 404, { error: 'Reparación no encontrada' });
        }
      }

      if (pathname === '/api/finance' && method === 'GET') {
        const today = reqUrl.searchParams.get('today') || undefined;
        return sendJson(res, 200, dbService.getFinanceOverview(today));
      }

      if (pathname === '/api/expenses' && method === 'GET') {
        const today = reqUrl.searchParams.get('today') || undefined;
        return sendJson(res, 200, dbService.listExpenses(today));
      }

      if (pathname === '/api/expenses' && method === 'POST') {
        const body = await readJsonBody(req);
        const created = dbService.createExpense(body);
        broadcastChange('expenses');
        return sendJson(res, 201, created);
      }

      const expActionMatch = pathname.match(/^\/api\/expenses\/(\d+)\/(pay|unpay)$/);
      if (expActionMatch && method === 'POST') {
        const expId = Number(expActionMatch[1]);
        const action = expActionMatch[2];
        const body = await readJsonBody(req);
        const updated = action === 'pay' ? dbService.markExpensePaid(expId, body) : dbService.markExpensePending(expId);
        if (updated) broadcastChange('expenses');
        return updated ? sendJson(res, 200, updated) : sendJson(res, 404, { error: 'Gasto no encontrado' });
      }

      const expMatch = pathname.match(/^\/api\/expenses\/(\d+)$/);
      if (expMatch) {
        const expId = Number(expMatch[1]);
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          const updated = dbService.updateExpense(expId, body);
          if (updated) broadcastChange('expenses');
          return updated ? sendJson(res, 200, updated) : sendJson(res, 404, { error: 'Gasto no encontrado' });
        }
        if (method === 'DELETE') {
          const deleted = dbService.deleteExpense(expId);
          if (deleted) broadcastChange('expenses');
          return deleted ? sendJson(res, 200, { deleted: true }) : sendJson(res, 404, { error: 'Gasto no encontrado' });
        }
      }

      if (pathname === '/api/settings' && method === 'GET') {
        return sendJson(res, 200, dbService.getSettings());
      }

      if (pathname === '/api/settings' && method === 'PUT') {
        const body = await readJsonBody(req);
        const updated = dbService.updateSettings(body);
        broadcastChange('settings');
        return sendJson(res, 200, updated);
      }

      if (pathname === '/api/demo' && method === 'POST') {
        const body = await readJsonBody(req);
        const out = dbService.seedDemoData(body.today);
        if (out.seeded) broadcastChange('demo');
        return sendJson(res, 200, out);
      }

      if (pathname === '/api/export' && method === 'GET') {
        return sendJson(res, 200, dbService.exportAllData());
      }

      if (pathname === '/api/import' && method === 'POST') {
        const body = await readJsonBody(req);
        const out = dbService.importAllData(body);
        broadcastChange('import');
        return sendJson(res, 200, out);
      }

      return sendJson(res, 404, { error: 'Ruta no encontrada' });
    } catch (err) {
      const status = err.message && !err.message.includes('SQLITE') ? 400 : 500;
      return sendJson(res, status, { error: err.message || 'Error interno del servidor' });
    }
  };

  handler.broadcastChange = broadcastChange;
  handler.getSseClientCount = () => sseClients.size;
  return handler;
}

function createServer(dbService, publicDir = path.join(__dirname, 'public'), options = {}) {
  return http.createServer(createRequestHandler(dbService, publicDir, options));
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3840;
  const host = process.env.HOST || '0.0.0.0';
  const dbPath = process.env.MAFALU_DB_PATH || path.join(__dirname, 'data', 'mafalu.db');
  const dbService = createDatabase(dbPath);
  const server = createServer(dbService, path.join(__dirname, 'public'), { port });
  server.listen(port, host, () => {
    console.log(`Administración MAFALU corriendo en http://127.0.0.1:${port}`);
    for (const lanUrl of getLanUrls(port)) {
      console.log(`Acceso desde otra PC en la misma red: ${lanUrl}`);
    }
  });

  const shutdown = () => {
    server.close(() => {
      try {
        dbService.db.close();
      } catch {
        // Ignore if already closed
      }
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { createServer, createRequestHandler, getLanUrls };
