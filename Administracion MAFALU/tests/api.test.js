const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createDatabase, generateSchedule, getWeekBounds } = require('../db');
const { createRequestHandler } = require('../server');

function createTestClient() {
  const dbService = createDatabase(':memory:');
  const handler = createRequestHandler(dbService);

  async function request(urlPath, options = {}) {
    const req = new EventEmitter();
    req.url = urlPath;
    req.method = options.method || 'GET';
    req.headers = options.headers || {};
    req.destroy = () => {};

    let statusCode = 200;
    let headers = {};
    const chunks = [];

    const resPromise = new Promise((resolve) => {
      const res = {
        writeHead(code, hdrs = {}) {
          statusCode = code;
          headers = hdrs;
        },
        end(data) {
          if (data) chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data)));
          const raw = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: statusCode,
            headers,
            text: async () => raw,
            json: async () => JSON.parse(raw)
          });
        }
      };

      const done = handler(req, res);
      process.nextTick(() => {
        if (options.body !== undefined) {
          req.emit('data', Buffer.from(String(options.body)));
        }
        req.emit('end');
      });
      done.catch(() => {});
    });

    return resPromise;
  }

  return { request, dbService };
}

test('generateSchedule genera fechas semanales y suma exacta del saldo', () => {
  const schedule = generateSchedule({
    firstDueDate: '2026-12-14',
    count: 3,
    frequency: 'weekly',
    financedAmount: 100000
  });

  assert.equal(schedule.length, 3);
  assert.deepEqual(
    schedule.map((s) => s.due_date),
    ['2026-12-14', '2026-12-21', '2026-12-28']
  );
  const sum = schedule.reduce((acc, s) => acc + s.amount, 0);
  assert.equal(Math.round(sum * 100) / 100, 100000);
});

test('getWeekBounds calcula lunes a domingo correctamente', () => {
  // 2026-12-16 is Wednesday -> Monday 2026-12-14 .. Sunday 2026-12-20
  const bounds = getWeekBounds('2026-12-16');
  assert.equal(bounds.start, '2026-12-14');
  assert.equal(bounds.end, '2026-12-20');
  assert.equal(bounds.nextStart, '2026-12-21');
  assert.equal(bounds.nextEnd, '2026-12-27');
});

test('Flujo completo API: crear venta semanal, recordatorio WhatsApp, cobro y reparaciones', async () => {
  const { request } = createTestClient();

  // 1. Create sale with inline client and weekly installments starting last week
  const saleRes = await request('/api/sales', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client: {
        name: 'Martín Gómez',
        business_name: 'Panadería La Espiga',
        phone: '+54 9 11 4521-8830'
      },
      machine_name: 'Amasadora Rápida 50kg',
      category: 'Panificación',
      sale_date: '2026-12-01',
      currency: 'ARS',
      total_price: 1000000,
      down_payment: 200000,
      installments_count: 4,
      frequency: 'weekly',
      first_due_date: '2026-12-07'
    })
  });
  assert.equal(saleRes.status, 201);
  const sale = await saleRes.json();
  assert.equal(sale.financed_amount, 800000);
  assert.equal(sale.installments.length, 4);

  // 2. Query weekly reminders for week of 2026-12-14..2026-12-20
  const weeklyRes1 = await request('/api/weekly?today=2026-12-14');
  assert.equal(weeklyRes1.status, 200);
  const weekly1 = await weeklyRes1.json();

  assert.equal(weekly1.overdue.length, 1); // 2026-12-07
  assert.equal(weekly1.due_this_week.length, 1); // 2026-12-14
  assert.equal(weekly1.next_week.length, 1); // 2026-12-21
  assert.equal(weekly1.summary.to_contact_count, 2);
  assert.equal(weekly1.summary.unique_clients_to_contact, 1);

  const firstInstId = weekly1.overdue[0].id;
  const secondInstId = weekly1.due_this_week[0].id;

  // 3. Record WhatsApp reminder sent this week
  const remindRes = await request(`/api/installments/${secondInstId}/remind`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ timestamp: '2026-12-14T11:30:00' })
  });
  assert.equal(remindRes.status, 200);
  const remindedInst = await remindRes.json();
  assert.equal(remindedInst.reminder_count, 1);

  const weeklyRes2 = await request('/api/weekly?today=2026-12-14');
  const weekly2 = await weeklyRes2.json();
  assert.equal(weekly2.summary.to_contact_count, 1);

  // 4. Mark first installment paid today
  const payRes = await request(`/api/installments/${firstInstId}/pay`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      paid_date: '2026-12-14',
      paid_amount: 200000,
      payment_method: 'Transferencia'
    })
  });
  assert.equal(payRes.status, 200);

  const weeklyRes3 = await request('/api/weekly?today=2026-12-14');
  const weekly3 = await weeklyRes3.json();
  assert.equal(weekly3.overdue.length, 0);
  assert.equal(weekly3.paid_this_week.length, 1);
  assert.equal(weekly3.summary.collected_this_week.ARS, 200000);

  // 5. Reschedule second installment to next week
  const patchRes = await request(`/api/installments/${secondInstId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ due_date: '2026-12-22' })
  });
  assert.equal(patchRes.status, 200);
  const weeklyRes4 = await request('/api/weekly?today=2026-12-14');
  const weekly4 = await weeklyRes4.json();
  assert.equal(weekly4.due_this_week.length, 0);
  assert.equal(weekly4.next_week.length, 2);

  // 6. Create and update repair (parts_used & work_done)
  const repairRes = await request('/api/repairs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: sale.client_id,
      machine_name: 'Sobadora 600mm',
      issue_description: 'Ruido en caja reductora',
      parts_used: '2 rulemanes 6205',
      estimated_cost: 95000,
      entry_date: '2026-12-14'
    })
  });
  assert.equal(repairRes.status, 201);
  const repair = await repairRes.json();
  assert.equal(repair.parts_used, '2 rulemanes 6205');

  const repairPatch = await request(`/api/repairs/${repair.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      status: 'ready',
      parts_used: '2 rulemanes 6205, correa A-42',
      work_done: 'Cambio de rodamientos y calibración de cilindros',
      estimated_cost: 120000
    })
  });
  assert.equal(repairPatch.status, 200);
  const updatedRepair = await repairPatch.json();
  assert.equal(updatedRepair.status, 'ready');
  assert.equal(updatedRepair.parts_used, '2 rulemanes 6205, correa A-42');
  assert.equal(updatedRepair.work_done, 'Cambio de rodamientos y calibración de cilindros');
  assert.equal(updatedRepair.estimated_cost, 120000);

  // 6b. Dashboard summary detects repairs > 10 days and ready repairs
  const oldRepairRes = await request('/api/repairs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: sale.client_id,
      machine_name: 'Amasadora Antigua',
      issue_description: 'Motor quemado',
      status: 'repairing',
      entry_date: '2026-12-01'
    })
  });
  assert.equal(oldRepairRes.status, 201);

  const dashRes = await request('/api/dashboard?today=2026-12-18');
  assert.equal(dashRes.status, 200);
  const dash = await dashRes.json();
  assert.equal(dash.delayed_repairs.length, 1);
  assert.equal(dash.delayed_repairs[0].machine_name, 'Amasadora Antigua');
  assert.equal(dash.delayed_repairs[0].days_in_shop, 17);
  assert.equal(dash.ready_repairs.length, 1);
  assert.equal(dash.ready_repairs[0].machine_name, 'Sobadora 600mm');

  // 6c. Expenses: create pending debt due in 3 days + already paid expense, check breakdown & dashboard alerts
  const exp1Res = await request('/api/expenses', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      description: 'Compra de rulemanes SKF',
      category: 'Repuestos / Insumos',
      supplier: 'Rulemanes Sur',
      amount: 145000,
      currency: 'ARS',
      expense_date: '2026-12-18',
      due_date: '2026-12-21',
      status: 'pending'
    })
  });
  assert.equal(exp1Res.status, 201);
  const exp1 = await exp1Res.json();

  const exp2Res = await request('/api/expenses', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      description: 'Factura de Luz',
      category: 'Servicios',
      amount: 80000,
      currency: 'ARS',
      expense_date: '2026-12-15',
      due_date: '2026-12-15',
      status: 'paid',
      paid_date: '2026-12-15',
      payment_method: 'Transferencia'
    })
  });
  assert.equal(exp2Res.status, 201);

  const expListRes = await request('/api/expenses?today=2026-12-18');
  assert.equal(expListRes.status, 200);
  const expList = await expListRes.json();
  assert.equal(expList.summary.pending_count, 1);
  assert.equal(expList.summary.pending_totals.ARS, 145000);
  assert.equal(expList.summary.due_soon_count, 1);
  assert.equal(expList.summary.paid_this_month_totals.ARS, 80000);
  assert.equal(expList.summary.by_category[0].category, 'Repuestos / Insumos');

  const dashExpRes = await request('/api/dashboard?today=2026-12-18');
  const dashExp = await dashExpRes.json();
  assert.equal(dashExp.expense_alerts.length, 1);
  assert.equal(dashExp.expense_alerts[0].description, 'Compra de rulemanes SKF');

  const expPayRes = await request(`/api/expenses/${exp1.id}/pay`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ paid_date: '2026-12-18', payment_method: 'Efectivo' })
  });
  assert.equal(expPayRes.status, 200);
  const paidExp = await expPayRes.json();
  assert.equal(paidExp.status, 'paid');

  // 7. Settings update and export
  const settingsRes = await fetchMock(request, '/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ company_name: 'MAFALU Maquinarias' })
  });
  assert.equal(settingsRes.status, 200);
  const settings = await settingsRes.json();
  assert.equal(settings.company_name, 'MAFALU Maquinarias');

  const exportRes = await request('/api/export');
  assert.equal(exportRes.status, 200);
  const exported = await exportRes.json();
  assert.equal(exported.clients.length, 1);
  assert.equal(exported.sales.length, 1);
  assert.equal(exported.repairs.length, 2);
  assert.equal(exported.expenses.length, 2);

  // 8. Static index.html serves properly
  const htmlRes = await request('/');
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.ok(html.includes('MAFALU'));
});

function fetchMock(request, url, opts) {
  return request(url, opts);
}

test('Autenticación por clave y sincronización en tiempo real SSE', async () => {
  const dbService = createDatabase(':memory:');
  const handler = createRequestHandler(dbService);

  async function reqJson(urlPath, options = {}) {
    const req = new EventEmitter();
    req.url = urlPath;
    req.method = options.method || 'GET';
    req.headers = options.headers || {};
    req.destroy = () => {};

    let statusCode = 200;
    let headers = {};
    const chunks = [];
    return new Promise((resolve) => {
      const res = {
        writeHead(code, hdrs = {}) {
          statusCode = code;
          headers = hdrs;
        },
        end(data) {
          if (data) chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data)));
          const raw = Buffer.concat(chunks).toString('utf8');
          resolve({ status: statusCode, headers, json: async () => JSON.parse(raw) });
        }
      };
      handler(req, res).catch(() => {});
      process.nextTick(() => {
        if (options.body !== undefined) req.emit('data', Buffer.from(String(options.body)));
        req.emit('end');
      });
    });
  }

  // 1. Enable password protection
  const setPwdRes = await reqJson('/api/auth/password', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, password: 'clave-mafalu' })
  });
  assert.equal(setPwdRes.status, 200);
  assert.equal((await setPwdRes.json()).auth_enabled, true);

  // 2. Unauthenticated request is blocked with 401
  const blockedRes = await reqJson('/api/dashboard');
  assert.equal(blockedRes.status, 401);

  // 3. Wrong password fails, correct password returns Set-Cookie
  const badLogin = await reqJson('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'mal' })
  });
  assert.equal(badLogin.status, 401);

  const goodLogin = await reqJson('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'clave-mafalu', remember: true })
  });
  assert.equal(goodLogin.status, 200);
  const cookieHeader = String(goodLogin.headers['Set-Cookie'] || '').split(';')[0];
  assert.ok(cookieHeader.startsWith('mafalu_session='));

  // 4. Open SSE stream with authenticated cookie & verify live broadcast on mutation
  const sseReq = new EventEmitter();
  sseReq.url = '/api/events';
  sseReq.method = 'GET';
  sseReq.headers = { cookie: cookieHeader };
  sseReq.destroy = () => {};

  const sseChunks = [];
  const sseRes = {
    writeHead() {},
    write(chunk) {
      sseChunks.push(String(chunk));
    },
    end() {}
  };
  await handler(sseReq, sseRes);
  assert.ok(sseChunks.some((c) => c.includes('event: connected')));

  const expRes = await reqJson('/api/expenses', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', cookie: cookieHeader },
    body: JSON.stringify({ description: 'Prueba SSE', amount: 1000, category: 'Otros' })
  });
  assert.equal(expRes.status, 201);
  assert.ok(sseChunks.some((c) => c.includes('event: data-changed') && c.includes('"expenses"')));

  sseReq.emit('close');

  // 5. Export & Import into a fresh database preserves all data & auth
  const exportedRes = await reqJson('/api/export', { headers: { cookie: cookieHeader } });
  assert.equal(exportedRes.status, 200);
  const exportedPayload = await exportedRes.json();
  assert.equal(exportedPayload.expenses.length, 1);

  const freshDb = createDatabase(':memory:');
  freshDb.setAuthPassword('otra-clave');
  const freshHandler = createRequestHandler(freshDb);

  async function reqFresh(urlPath, options = {}) {
    const req = new EventEmitter();
    req.url = urlPath;
    req.method = options.method || 'GET';
    req.headers = options.headers || {};
    req.destroy = () => {};
    let statusCode = 200;
    let headers = {};
    const chunks = [];
    return new Promise((resolve) => {
      const res = {
        writeHead(code, hdrs = {}) {
          statusCode = code;
          headers = hdrs;
        },
        end(data) {
          if (data) chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data)));
          const raw = Buffer.concat(chunks).toString('utf8');
          resolve({ status: statusCode, headers, json: async () => JSON.parse(raw) });
        }
      };
      freshHandler(req, res).catch(() => {});
      process.nextTick(() => {
        if (options.body !== undefined) req.emit('data', Buffer.from(String(options.body)));
        req.emit('end');
      });
    });
  }

  const httpsLogin = await reqFresh('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-forwarded-proto': 'https' },
    body: JSON.stringify({ password: 'otra-clave' })
  });
  assert.equal(httpsLogin.status, 200);
  assert.ok(String(httpsLogin.headers['Set-Cookie']).includes('Secure'));
  const freshCookie = String(httpsLogin.headers['Set-Cookie']).split(';')[0];

  const importRes = await reqFresh('/api/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', cookie: freshCookie },
    body: JSON.stringify(exportedPayload)
  });
  assert.equal(importRes.status, 200);
  const imported = await importRes.json();
  assert.equal(imported.imported, true);
  assert.equal(imported.counts.expenses, 1);
  assert.equal(freshDb.isAuthEnabled(), true);
});
