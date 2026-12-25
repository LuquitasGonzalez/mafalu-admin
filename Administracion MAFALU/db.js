const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const DEFAULT_REMINDER_TEMPLATE =
  'Hola {cliente}, te escribimos de {empresa} para recordarte que {estado_vencimiento} tu cuota {cuota}/{total_cuotas} de {monto} por la {maquina}. ¡Muchas gracias!';

function formatDateYMD(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getTodayYMD(overrideToday) {
  if (overrideToday && /^\d{4}-\d{2}-\d{2}$/.test(overrideToday)) {
    return overrideToday;
  }
  return formatDateYMD(new Date());
}

function parseYMDToUTC(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function formatUTCToYMD(utcDate) {
  const y = utcDate.getUTCFullYear();
  const m = String(utcDate.getUTCMonth() + 1).padStart(2, '0');
  const d = String(utcDate.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function addDaysYMD(ymd, days) {
  const dt = parseYMDToUTC(ymd);
  dt.setUTCDate(dt.getUTCDate() + days);
  return formatUTCToYMD(dt);
}

function diffDaysYMD(ymdA, ymdB) {
  const a = parseYMDToUTC(ymdA).getTime();
  const b = parseYMDToUTC(ymdB).getTime();
  return Math.round((a - b) / 86400000);
}

function addMonthsYMD(ymd, months) {
  const dt = parseYMDToUTC(ymd);
  const originalDay = dt.getUTCDate();
  dt.setUTCDate(1);
  dt.setUTCMonth(dt.getUTCMonth() + months);
  const maxDayInMonth = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0)).getUTCDate();
  dt.setUTCDate(Math.min(originalDay, maxDayInMonth));
  return formatUTCToYMD(dt);
}

function getWeekBounds(ymd) {
  const dt = parseYMDToUTC(ymd);
  const day = dt.getUTCDay(); // 0=Sun, 1=Mon, ..., 6=Sat
  const diffToMonday = day === 0 ? -6 : 1 - day;
  const start = addDaysYMD(ymd, diffToMonday);
  const end = addDaysYMD(start, 6);
  const nextStart = addDaysYMD(start, 7);
  const nextEnd = addDaysYMD(start, 13);
  return { start, end, nextStart, nextEnd };
}

function generateSchedule({ firstDueDate, count, frequency, financedAmount, customAmounts }) {
  const total = Math.max(0, Math.ceil(Number(financedAmount) || 0));
  const n = Math.max(1, parseInt(count, 10) || 1);
  const installments = [];

  const baseAmount = Math.ceil(total / n);
  let accumulated = 0;

  for (let i = 1; i <= n; i++) {
    let dueDate;
    if (frequency === 'weekly') {
      dueDate = addDaysYMD(firstDueDate, (i - 1) * 7);
    } else if (frequency === 'biweekly') {
      dueDate = addDaysYMD(firstDueDate, (i - 1) * 14);
    } else if (frequency === 'monthly') {
      dueDate = addMonthsYMD(firstDueDate, i - 1);
    } else {
      dueDate = addDaysYMD(firstDueDate, (i - 1) * 7);
    }

    let amount;
    if (Array.isArray(customAmounts) && customAmounts[i - 1] !== undefined) {
      amount = Math.max(0, Math.ceil(Number(customAmounts[i - 1]) || 0));
    } else if (i === n) {
      amount = Math.max(0, total - accumulated);
    } else {
      amount = Math.max(0, Math.min(baseAmount, total - accumulated));
      accumulated += amount;
    }

    installments.push({
      installment_number: i,
      due_date: dueDate,
      amount
    });
  }

  return installments;
}

function createDatabase(dbPath) {
  const dir = path.dirname(dbPath);
  if (dbPath !== ':memory:' && !fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS clients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      business_name TEXT DEFAULT '',
      phone TEXT NOT NULL,
      tax_id TEXT DEFAULT '',
      address TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS sales (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE RESTRICT,
      machine_name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'Panificación',
      machine_brand TEXT DEFAULT '',
      machine_model TEXT DEFAULT '',
      serial_number TEXT DEFAULT '',
      condition TEXT NOT NULL DEFAULT 'Nueva',
      sale_date TEXT NOT NULL,
      currency TEXT NOT NULL DEFAULT 'ARS',
      total_price REAL NOT NULL,
      down_payment REAL NOT NULL DEFAULT 0,
      financed_amount REAL NOT NULL,
      installments_count INTEGER NOT NULL,
      frequency TEXT NOT NULL DEFAULT 'weekly',
      first_due_date TEXT NOT NULL,
      notes TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS installments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sale_id INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
      installment_number INTEGER NOT NULL,
      due_date TEXT NOT NULL,
      amount REAL NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      paid_amount REAL NOT NULL DEFAULT 0,
      paid_date TEXT,
      payment_method TEXT DEFAULT '',
      payment_notes TEXT DEFAULT '',
      last_reminder_at TEXT,
      reminder_count INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS repairs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE RESTRICT,
      machine_name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'General',
      serial_number TEXT DEFAULT '',
      issue_description TEXT NOT NULL,
      parts_used TEXT DEFAULT '',
      work_done TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'received',
      entry_date TEXT NOT NULL,
      estimated_cost REAL NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'ARS',
      notes TEXT DEFAULT '',
      payment_status TEXT NOT NULL DEFAULT 'pending',
      paid_amount REAL NOT NULL DEFAULT 0,
      paid_date TEXT,
      payment_method TEXT DEFAULT '',
      cheque_days INTEGER NOT NULL DEFAULT 0,
      payment_notes TEXT DEFAULT '',
      updated_at TEXT DEFAULT (datetime('now', 'localtime')),
      created_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS expenses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL DEFAULT 'expense',
      description TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'Otros',
      supplier TEXT DEFAULT '',
      amount REAL NOT NULL,
      currency TEXT NOT NULL DEFAULT 'ARS',
      expense_date TEXT NOT NULL,
      due_date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      paid_date TEXT,
      payment_method TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_installments_due_status ON installments(due_date, status);
    CREATE INDEX IF NOT EXISTS idx_installments_sale ON installments(sale_id);
    CREATE INDEX IF NOT EXISTS idx_sales_client ON sales(client_id);
    CREATE INDEX IF NOT EXISTS idx_expenses_status_due ON expenses(status, due_date);
  `);

  // Safe migrations for existing tables
  const repairCols = new Set(db.prepare('PRAGMA table_info(repairs)').all().map((c) => c.name));
  if (!repairCols.has('parts_used')) db.exec("ALTER TABLE repairs ADD COLUMN parts_used TEXT DEFAULT '';");
  if (!repairCols.has('work_done')) db.exec("ALTER TABLE repairs ADD COLUMN work_done TEXT DEFAULT '';");
  if (!repairCols.has('updated_at')) db.exec("ALTER TABLE repairs ADD COLUMN updated_at TEXT DEFAULT '';");
  if (!repairCols.has('payment_status')) db.exec("ALTER TABLE repairs ADD COLUMN payment_status TEXT NOT NULL DEFAULT 'pending';");
  if (!repairCols.has('paid_amount')) db.exec("ALTER TABLE repairs ADD COLUMN paid_amount REAL NOT NULL DEFAULT 0;");
  if (!repairCols.has('paid_date')) db.exec("ALTER TABLE repairs ADD COLUMN paid_date TEXT;");
  if (!repairCols.has('payment_method')) db.exec("ALTER TABLE repairs ADD COLUMN payment_method TEXT DEFAULT '';");
  if (!repairCols.has('cheque_days')) db.exec("ALTER TABLE repairs ADD COLUMN cheque_days INTEGER NOT NULL DEFAULT 0;");
  if (!repairCols.has('payment_notes')) db.exec("ALTER TABLE repairs ADD COLUMN payment_notes TEXT DEFAULT '';");

  const expenseCols = new Set(db.prepare('PRAGMA table_info(expenses)').all().map((c) => c.name));
  if (!expenseCols.has('type')) db.exec("ALTER TABLE expenses ADD COLUMN type TEXT NOT NULL DEFAULT 'expense';");

  const insertSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  insertSetting.run('company_name', 'MAFALU');
  insertSetting.run('default_currency', 'ARS');
  insertSetting.run('reminder_template', DEFAULT_REMINDER_TEMPLATE);

  let txDepth = 0;
  function runInTransaction(fn) {
    const sp = `sp_${txDepth}`;
    if (txDepth === 0) db.exec('BEGIN');
    else db.exec(`SAVEPOINT ${sp}`);
    txDepth += 1;
    try {
      const result = fn();
      txDepth -= 1;
      if (txDepth === 0) db.exec('COMMIT');
      else db.exec(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (err) {
      txDepth -= 1;
      if (txDepth === 0) db.exec('ROLLBACK');
      else {
        db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        db.exec(`RELEASE SAVEPOINT ${sp}`);
      }
      throw err;
    }
  }

  function getSettings() {
    const rows = db.prepare('SELECT key, value FROM settings').all();
    const out = {};
    for (const row of rows) {
      if (!row.key.startsWith('auth_')) {
        out[row.key] = row.value;
      }
    }
    return out;
  }

  function getAuthSecret() {
    if (process.env.MAFALU_SESSION_SECRET) return process.env.MAFALU_SESSION_SECRET;
    const row = db.prepare("SELECT value FROM settings WHERE key = 'auth_secret'").get();
    if (row && row.value) return row.value;
    const secret = crypto.randomBytes(32).toString('hex');
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('auth_secret', ?)").run(secret);
    return secret;
  }

  function isAuthEnabled() {
    if (process.env.MAFALU_PASSWORD && process.env.MAFALU_PASSWORD.trim()) return true;
    const row = db.prepare("SELECT value FROM settings WHERE key = 'auth_password_hash'").get();
    return Boolean(row && row.value);
  }

  function hashPassword(plain) {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(plain, salt, 64).toString('hex');
    return `${salt}:${derived}`;
  }

  function verifyAuthPassword(plain) {
    const candidate = String(plain || '');
    if (process.env.MAFALU_PASSWORD && process.env.MAFALU_PASSWORD.trim()) {
      const a = Buffer.from(candidate);
      const b = Buffer.from(process.env.MAFALU_PASSWORD.trim());
      return a.length === b.length && crypto.timingSafeEqual(a, b);
    }
    const row = db.prepare("SELECT value FROM settings WHERE key = 'auth_password_hash'").get();
    if (!row || !row.value || !row.value.includes(':')) return false;
    const [salt, storedHex] = row.value.split(':');
    const derived = crypto.scryptSync(candidate, salt, 64);
    const stored = Buffer.from(storedHex, 'hex');
    return derived.length === stored.length && crypto.timingSafeEqual(derived, stored);
  }

  function setAuthPassword(plain) {
    const pwd = String(plain || '').trim();
    if (pwd.length < 4) {
      throw new Error('La clave debe tener al menos 4 caracteres.');
    }
    const hashed = hashPassword(pwd);
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('auth_password_hash', ?)").run(hashed);
    return { auth_enabled: true };
  }

  function clearAuthPassword() {
    if (process.env.MAFALU_PASSWORD && process.env.MAFALU_PASSWORD.trim()) {
      throw new Error('La clave está fijada por variable de entorno MAFALU_PASSWORD.');
    }
    db.prepare("DELETE FROM settings WHERE key = 'auth_password_hash'").run();
    return { auth_enabled: false };
  }

  function updateSettings(entries) {
    const stmt = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    runInTransaction(() => {
      for (const [k, v] of Object.entries(entries)) {
        if (typeof v === 'string') {
          stmt.run(k, v);
        }
      }
    });
    return getSettings();
  }

  function listClients() {
    return db.prepare(`
      SELECT
        c.*,
        (SELECT COUNT(*) FROM sales s WHERE s.client_id = c.id) AS sales_count,
        (
          SELECT COUNT(*)
          FROM installments i
          JOIN sales s ON s.id = i.sale_id
          WHERE s.client_id = c.id AND i.status = 'pending'
        ) AS pending_installments,
        (
          SELECT COALESCE(SUM(i.amount), 0)
          FROM installments i
          JOIN sales s ON s.id = i.sale_id
          WHERE s.client_id = c.id AND i.status = 'pending'
        ) AS pending_amount
      FROM clients c
      ORDER BY c.name COLLATE NOCASE ASC
    `).all();
  }

  function getClient(id) {
    return db.prepare('SELECT * FROM clients WHERE id = ?').get(id);
  }

  function createClient(data) {
    const name = (data.name || '').trim();
    const phone = (data.phone || '').trim();
    if (!name) throw new Error('El nombre del cliente es obligatorio.');
    if (!phone) throw new Error('El teléfono / WhatsApp del cliente es obligatorio.');

    const info = db.prepare(`
      INSERT INTO clients (name, business_name, phone, tax_id, address, notes)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      name,
      (data.business_name || '').trim(),
      phone,
      (data.tax_id || '').trim(),
      (data.address || '').trim(),
      (data.notes || '').trim()
    );
    return getClient(info.lastInsertRowid);
  }

  function updateClient(id, data) {
    const existing = getClient(id);
    if (!existing) return null;
    const name = data.name !== undefined ? String(data.name).trim() : existing.name;
    const phone = data.phone !== undefined ? String(data.phone).trim() : existing.phone;
    if (!name) throw new Error('El nombre del cliente es obligatorio.');
    if (!phone) throw new Error('El teléfono / WhatsApp del cliente es obligatorio.');

    db.prepare(`
      UPDATE clients
      SET name = ?, business_name = ?, phone = ?, tax_id = ?, address = ?, notes = ?
      WHERE id = ?
    `).run(
      name,
      data.business_name !== undefined ? String(data.business_name).trim() : existing.business_name,
      phone,
      data.tax_id !== undefined ? String(data.tax_id).trim() : existing.tax_id,
      data.address !== undefined ? String(data.address).trim() : existing.address,
      data.notes !== undefined ? String(data.notes).trim() : existing.notes,
      id
    );
    return getClient(id);
  }

  function deleteClient(id) {
    const salesCount = db.prepare('SELECT COUNT(*) AS cnt FROM sales WHERE client_id = ?').get(id).cnt;
    const repairsCount = db.prepare('SELECT COUNT(*) AS cnt FROM repairs WHERE client_id = ?').get(id).cnt;
    if (salesCount > 0 || repairsCount > 0) {
      throw new Error('No se puede eliminar un cliente con ventas o reparaciones asociadas.');
    }
    const info = db.prepare('DELETE FROM clients WHERE id = ?').run(id);
    return info.changes > 0;
  }

  function getSale(id) {
    const sale = db.prepare(`
      SELECT
        s.*,
        c.name AS client_name,
        c.business_name AS client_business_name,
        c.phone AS client_phone,
        c.tax_id AS client_tax_id,
        c.address AS client_address
      FROM sales s
      JOIN clients c ON c.id = s.client_id
      WHERE s.id = ?
    `).get(id);
    if (!sale) return null;

    const installments = db.prepare(`
      SELECT * FROM installments WHERE sale_id = ? ORDER BY installment_number ASC
    `).all(id);

    return { ...sale, installments };
  }

  function listSales(todayOverride) {
    const today = getTodayYMD(todayOverride);
    const sales = db.prepare(`
      SELECT
        s.*,
        c.name AS client_name,
        c.business_name AS client_business_name,
        c.phone AS client_phone,
        (SELECT COUNT(*) FROM installments i WHERE i.sale_id = s.id AND i.status = 'paid') AS paid_count,
        (SELECT COALESCE(SUM(i.paid_amount), 0) FROM installments i WHERE i.sale_id = s.id AND i.status = 'paid') AS total_paid_installments,
        (SELECT COALESCE(SUM(i.amount), 0) FROM installments i WHERE i.sale_id = s.id AND i.status = 'pending') AS remaining_amount,
        (SELECT MIN(i.due_date) FROM installments i WHERE i.sale_id = s.id AND i.status = 'pending') AS next_due_date,
        (SELECT COUNT(*) FROM installments i WHERE i.sale_id = s.id AND i.status = 'pending' AND i.due_date < ?) AS overdue_count
      FROM sales s
      JOIN clients c ON c.id = s.client_id
      ORDER BY s.sale_date DESC, s.id DESC
    `).all(today);
    return sales;
  }

  function createSale(payload) {
    const machineName = (payload.machine_name || '').trim();
    if (!machineName) throw new Error('El nombre o detalle de la máquina es obligatorio.');

    const totalPrice = Number(payload.total_price);
    if (!Number.isFinite(totalPrice) || totalPrice <= 0) {
      throw new Error('El precio total debe ser mayor a 0.');
    }

    const isSinglePayment = payload.payment_mode === 'single' || payload.single_payment === true;
    const downPayment = isSinglePayment ? 0 : Math.max(0, Number(payload.down_payment) || 0);
    if (downPayment > totalPrice) {
      throw new Error('La entrega inicial no puede superar el precio total.');
    }

    const financedAmount = Math.max(0, Math.ceil(totalPrice - downPayment));
    const installmentsCount = isSinglePayment ? 1 : Math.max(1, parseInt(payload.installments_count, 10) || 1);
    const frequency = isSinglePayment
      ? 'single'
      : (['weekly', 'biweekly', 'monthly'].includes(payload.frequency) ? payload.frequency : 'weekly');
    const saleDate = /^\d{4}-\d{2}-\d{2}$/.test(payload.sale_date || '') ? payload.sale_date : getTodayYMD();
    const firstDueDate = isSinglePayment
      ? saleDate
      : (/^\d{4}-\d{2}-\d{2}$/.test(payload.first_due_date || '') ? payload.first_due_date : addDaysYMD(saleDate, 7));

    return runInTransaction(() => {
      let clientId = payload.client_id ? Number(payload.client_id) : null;
      if (!clientId) {
        if (!payload.client) {
          throw new Error('Debe seleccionar o cargar un cliente.');
        }
        const createdClient = createClient(payload.client);
        clientId = createdClient.id;
      } else {
        const existingClient = getClient(clientId);
        if (!existingClient) throw new Error('El cliente seleccionado no existe.');
      }

      const info = db.prepare(`
        INSERT INTO sales (
          client_id, machine_name, category, machine_brand, machine_model,
          serial_number, condition, sale_date, currency, total_price,
          down_payment, financed_amount, installments_count, frequency,
          first_due_date, notes
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        clientId,
        machineName,
        (payload.category || 'Panificación').trim(),
        (payload.machine_brand || '').trim(),
        (payload.machine_model || '').trim(),
        (payload.serial_number || '').trim(),
        (payload.condition || 'Nueva').trim(),
        saleDate,
        payload.currency === 'USD' ? 'USD' : 'ARS',
        totalPrice,
        downPayment,
        financedAmount,
        installmentsCount,
        frequency,
        firstDueDate,
        (payload.notes || '').trim()
      );

      const saleId = info.lastInsertRowid;

      let schedule;
      if (Array.isArray(payload.installments) && payload.installments.length > 0) {
        schedule = payload.installments.map((inst, idx) => ({
          installment_number: idx + 1,
          due_date: /^\d{4}-\d{2}-\d{2}$/.test(inst.due_date || '') ? inst.due_date : firstDueDate,
          amount: Math.max(0, Math.ceil(Number(inst.amount || 0)))
        }));
      } else {
        schedule = generateSchedule({
          firstDueDate,
          count: installmentsCount,
          frequency,
          financedAmount,
          customAmounts: payload.custom_amounts
        });
      }

      const insertInst = db.prepare(`
        INSERT INTO installments (sale_id, installment_number, due_date, amount, status, paid_amount, paid_date, payment_method)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const item of schedule) {
        if (isSinglePayment || item.amount === 0) {
          insertInst.run(
            saleId,
            item.installment_number,
            item.due_date,
            item.amount,
            'paid',
            item.amount,
            saleDate,
            isSinglePayment ? 'Contado' : ''
          );
        } else {
          insertInst.run(saleId, item.installment_number, item.due_date, item.amount, 'pending', 0, null, '');
        }
      }

      return getSale(saleId);
    });
  }

  function deleteSale(id) {
    const info = db.prepare('DELETE FROM sales WHERE id = ?').run(id);
    return info.changes > 0;
  }

  function getWeeklyReminders(todayOverride) {
    const today = getTodayYMD(todayOverride);
    const bounds = getWeekBounds(today);

    const rows = db.prepare(`
      SELECT
        i.*,
        s.machine_name,
        s.category,
        s.machine_brand,
        s.machine_model,
        s.currency,
        s.installments_count,
        s.frequency,
        s.client_id,
        c.name AS client_name,
        c.business_name AS client_business_name,
        c.phone AS client_phone,
        c.address AS client_address
      FROM installments i
      JOIN sales s ON s.id = i.sale_id
      JOIN clients c ON c.id = s.client_id
      ORDER BY i.due_date ASC, c.name COLLATE NOCASE ASC
    `).all();

    const overdue = [];
    const dueThisWeek = [];
    const nextWeek = [];
    const paidThisWeek = [];
    const allPending = [];

    for (const row of rows) {
      const reminderDateOnly = row.last_reminder_at ? row.last_reminder_at.slice(0, 10) : null;
      const remindedThisWeek = Boolean(
        reminderDateOnly && reminderDateOnly >= bounds.start && reminderDateOnly <= bounds.end
      );
      const enriched = {
        ...row,
        reminded_this_week: remindedThisWeek,
        is_overdue: row.status === 'pending' && row.due_date < today,
        is_due_today: row.status === 'pending' && row.due_date === today
      };

      if (row.status === 'pending') {
        allPending.push(enriched);
        if (row.due_date < bounds.start) {
          overdue.push(enriched);
        } else if (row.due_date >= bounds.start && row.due_date <= bounds.end) {
          dueThisWeek.push(enriched);
        } else if (row.due_date >= bounds.nextStart && row.due_date <= bounds.nextEnd) {
          nextWeek.push(enriched);
        }
      } else if (row.status === 'paid' && row.paid_date && row.paid_date >= bounds.start && row.paid_date <= bounds.end) {
        paidThisWeek.push(enriched);
      }
    }

    // Combined queue for this week: overdue + due this week, sorted with overdue first, then due_date
    const thisWeekQueue = [...overdue, ...dueThisWeek];

    const sumByCurrency = (list, field = 'amount') => {
      const totals = { ARS: 0, USD: 0 };
      for (const item of list) {
        const cur = item.currency === 'USD' ? 'USD' : 'ARS';
        totals[cur] += Number(item[field] || 0);
      }
      return totals;
    };

    const uniqueClientsToContact = new Set(
      thisWeekQueue.filter((item) => !item.reminded_this_week).map((item) => item.client_id)
    );

    return {
      today,
      week: bounds,
      summary: {
        to_contact_count: thisWeekQueue.filter((item) => !item.reminded_this_week).length,
        unique_clients_to_contact: uniqueClientsToContact.size,
        overdue_count: overdue.length,
        due_this_week_count: dueThisWeek.length,
        next_week_count: nextWeek.length,
        paid_this_week_count: paidThisWeek.length,
        expected_this_week: sumByCurrency(thisWeekQueue, 'amount'),
        overdue_totals: sumByCurrency(overdue, 'amount'),
        collected_this_week: sumByCurrency(paidThisWeek, 'paid_amount')
      },
      overdue,
      due_this_week: dueThisWeek,
      this_week_queue: thisWeekQueue,
      next_week: nextWeek,
      paid_this_week: paidThisWeek,
      all_pending: allPending
    };
  }

  function markInstallmentPaid(id, payload = {}) {
    const inst = db.prepare('SELECT * FROM installments WHERE id = ?').get(id);
    if (!inst) return null;

    const paidDate = /^\d{4}-\d{2}-\d{2}$/.test(payload.paid_date || '') ? payload.paid_date : getTodayYMD();
    const paidAmount = payload.paid_amount !== undefined ? Number(payload.paid_amount) : inst.amount;
    const paymentMethod = (payload.payment_method || 'Transferencia').trim();
    const paymentNotes = (payload.payment_notes || '').trim();

    db.prepare(`
      UPDATE installments
      SET status = 'paid', paid_amount = ?, paid_date = ?, payment_method = ?, payment_notes = ?
      WHERE id = ?
    `).run(paidAmount, paidDate, paymentMethod, paymentNotes, id);

    return db.prepare('SELECT * FROM installments WHERE id = ?').get(id);
  }

  function markInstallmentPending(id) {
    const inst = db.prepare('SELECT * FROM installments WHERE id = ?').get(id);
    if (!inst) return null;
    db.prepare(`
      UPDATE installments
      SET status = 'pending', paid_amount = 0, paid_date = NULL, payment_method = '', payment_notes = ''
      WHERE id = ?
    `).run(id);
    return db.prepare('SELECT * FROM installments WHERE id = ?').get(id);
  }

  function updateInstallment(id, payload = {}) {
    const inst = db.prepare('SELECT * FROM installments WHERE id = ?').get(id);
    if (!inst) return null;
    const dueDate = /^\d{4}-\d{2}-\d{2}$/.test(payload.due_date || '') ? payload.due_date : inst.due_date;
    const amount = payload.amount !== undefined && Number.isFinite(Number(payload.amount))
      ? Math.max(0, Number(payload.amount))
      : inst.amount;

    db.prepare('UPDATE installments SET due_date = ?, amount = ? WHERE id = ?').run(dueDate, amount, id);
    return db.prepare('SELECT * FROM installments WHERE id = ?').get(id);
  }

  function recordReminderSent(id, timestampOverride) {
    const inst = db.prepare('SELECT * FROM installments WHERE id = ?').get(id);
    if (!inst) return null;
    const now = timestampOverride || `${getTodayYMD()}T${new Date().toTimeString().slice(0, 8)}`;
    db.prepare(`
      UPDATE installments
      SET last_reminder_at = ?, reminder_count = reminder_count + 1
      WHERE id = ?
    `).run(now, id);
    return db.prepare('SELECT * FROM installments WHERE id = ?').get(id);
  }

  function listRepairs() {
    return db.prepare(`
      SELECT
        r.*,
        c.name AS client_name,
        c.business_name AS client_business_name,
        c.phone AS client_phone
      FROM repairs r
      JOIN clients c ON c.id = r.client_id
      ORDER BY
        CASE r.status
          WHEN 'received' THEN 1
          WHEN 'diagnosing' THEN 2
          WHEN 'quoted' THEN 3
          WHEN 'repairing' THEN 4
          WHEN 'ready' THEN 5
          ELSE 6
        END,
        r.entry_date DESC, r.id DESC
    `).all();
  }

  function createRepair(payload) {
    const machineName = (payload.machine_name || '').trim();
    const issueDescription = (payload.issue_description || '').trim();
    if (!machineName) throw new Error('El nombre de la máquina es obligatorio.');
    if (!issueDescription) throw new Error('La descripción de la falla o trabajo es obligatoria.');

    return runInTransaction(() => {
      let clientId = payload.client_id ? Number(payload.client_id) : null;
      if (!clientId) {
        if (!payload.client) throw new Error('Debe seleccionar o cargar un cliente.');
        clientId = createClient(payload.client).id;
      }
      const entryDate = /^\d{4}-\d{2}-\d{2}$/.test(payload.entry_date || '') ? payload.entry_date : getTodayYMD();
      const info = db.prepare(`
        INSERT INTO repairs (
          client_id, machine_name, category, serial_number, issue_description,
          parts_used, work_done, status, entry_date, estimated_cost, currency, notes, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now', 'localtime'))
      `).run(
        clientId,
        machineName,
        (payload.category || 'General').trim(),
        (payload.serial_number || '').trim(),
        issueDescription,
        (payload.parts_used || '').trim(),
        (payload.work_done || '').trim(),
        payload.status || 'received',
        entryDate,
        Number(payload.estimated_cost) || 0,
        payload.currency === 'USD' ? 'USD' : 'ARS',
        (payload.notes || '').trim()
      );
      return db.prepare(`
        SELECT r.*, c.name AS client_name, c.business_name AS client_business_name, c.phone AS client_phone
        FROM repairs r JOIN clients c ON c.id = r.client_id WHERE r.id = ?
      `).get(info.lastInsertRowid);
    });
  }

  function updateRepair(id, payload) {
    const existing = db.prepare('SELECT * FROM repairs WHERE id = ?').get(id);
    if (!existing) return null;
    db.prepare(`
      UPDATE repairs
      SET machine_name = ?, category = ?, serial_number = ?, issue_description = ?,
          parts_used = ?, work_done = ?, status = ?, estimated_cost = ?, currency = ?, notes = ?,
          updated_at = datetime('now', 'localtime')
      WHERE id = ?
    `).run(
      payload.machine_name !== undefined ? String(payload.machine_name).trim() : existing.machine_name,
      payload.category !== undefined ? String(payload.category).trim() : existing.category,
      payload.serial_number !== undefined ? String(payload.serial_number).trim() : existing.serial_number,
      payload.issue_description !== undefined ? String(payload.issue_description).trim() : existing.issue_description,
      payload.parts_used !== undefined ? String(payload.parts_used).trim() : (existing.parts_used || ''),
      payload.work_done !== undefined ? String(payload.work_done).trim() : (existing.work_done || ''),
      payload.status !== undefined ? String(payload.status) : existing.status,
      payload.estimated_cost !== undefined ? Number(payload.estimated_cost) || 0 : existing.estimated_cost,
      payload.currency === 'USD' ? 'USD' : existing.currency,
      payload.notes !== undefined ? String(payload.notes).trim() : existing.notes,
      id
    );
    return db.prepare(`
      SELECT r.*, c.name AS client_name, c.business_name AS client_business_name, c.phone AS client_phone
      FROM repairs r JOIN clients c ON c.id = r.client_id WHERE r.id = ?
    `).get(id);
  }

  function deleteRepair(id) {
    const info = db.prepare('DELETE FROM repairs WHERE id = ?').run(id);
    return info.changes > 0;
  }

  function markRepairPaid(id, payload = {}) {
    const existing = db.prepare('SELECT * FROM repairs WHERE id = ?').get(id);
    if (!existing) return null;

    const paidAmount = payload.paid_amount !== undefined
      ? Number(payload.paid_amount)
      : Number(existing.estimated_cost || 0);
    if (!Number.isFinite(paidAmount) || paidAmount <= 0) {
      throw new Error('El monto abonado debe ser mayor a 0.');
    }

    const paidDate = /^\d{4}-\d{2}-\d{2}$/.test(payload.paid_date || '') ? payload.paid_date : getTodayYMD();
    const paymentMethod = (payload.payment_method || 'Efectivo').trim();
    const chequeDays = paymentMethod === 'Cheque' ? Math.max(0, parseInt(payload.cheque_days, 10) || 0) : 0;
    const paymentNotes = (payload.payment_notes || '').trim();

    db.prepare(`
      UPDATE repairs
      SET payment_status = 'paid',
          paid_amount = ?,
          paid_date = ?,
          payment_method = ?,
          cheque_days = ?,
          payment_notes = ?,
          status = CASE WHEN status = 'delivered' THEN status ELSE 'delivered' END,
          updated_at = datetime('now', 'localtime')
      WHERE id = ?
    `).run(paidAmount, paidDate, paymentMethod, chequeDays, paymentNotes, id);

    return db.prepare(`
      SELECT r.*, c.name AS client_name, c.business_name AS client_business_name, c.phone AS client_phone
      FROM repairs r JOIN clients c ON c.id = r.client_id WHERE r.id = ?
    `).get(id);
  }

  function markRepairUnpaid(id) {
    const existing = db.prepare('SELECT * FROM repairs WHERE id = ?').get(id);
    if (!existing) return null;
    db.prepare(`
      UPDATE repairs
      SET payment_status = 'pending', paid_amount = 0, paid_date = NULL, payment_method = '', cheque_days = 0, payment_notes = '',
          updated_at = datetime('now', 'localtime')
      WHERE id = ?
    `).run(id);
    return db.prepare(`
      SELECT r.*, c.name AS client_name, c.business_name AS client_business_name, c.phone AS client_phone
      FROM repairs r JOIN clients c ON c.id = r.client_id WHERE r.id = ?
    `).get(id);
  }

  function seedDemoData(todayOverride) {
    const today = getTodayYMD(todayOverride);
    const existingSales = db.prepare('SELECT COUNT(*) AS cnt FROM sales').get().cnt;
    if (existingSales > 0) {
      return { seeded: false, message: 'Ya existen ventas cargadas.' };
    }

    return runInTransaction(() => {
      const c1 = createClient({
        name: 'Martín Gómez',
        business_name: 'Panadería La Espiga',
        phone: '+54 9 11 4521-8830',
        tax_id: '20-31456789-4',
        address: 'Av. San Martín 1420, Ramos Mejía',
        notes: 'Prefiere que le escriban por WhatsApp a la mañana.'
      });
      const c2 = createClient({
        name: 'Carolina Fernández',
        business_name: 'Fábrica de Pastas Don Antonio',
        phone: '+54 9 11 6190-3312',
        tax_id: '27-29884120-7',
        address: 'Belgrano 580, Morón',
        notes: 'Paga por transferencia los viernes.'
      });
      const c3 = createClient({
        name: 'Jorge Ramírez',
        business_name: 'Confitería El Sol',
        phone: '+54 9 11 5309-7741',
        address: 'Rivadavia 8910, CABA',
        notes: ''
      });

      // Sale 1: overdue + due this week
      const s1 = createSale({
        client_id: c1.id,
        machine_name: 'Amasadora Rápida 50 kg',
        category: 'Panificación',
        machine_brand: 'Argental',
        machine_model: 'AR-50',
        serial_number: 'ARG-2026-0412',
        condition: 'Nueva',
        sale_date: addDaysYMD(today, -28),
        currency: 'ARS',
        total_price: 2400000,
        down_payment: 600000,
        installments_count: 12,
        frequency: 'weekly',
        first_due_date: addDaysYMD(today, -21),
        notes: 'Entregada con garantía escrita por 12 meses.'
      });
      // Mark first 2 paid so 3rd is overdue and 4th is this week
      if (s1.installments[0]) markInstallmentPaid(s1.installments[0].id, { paid_date: addDaysYMD(today, -21), payment_method: 'Transferencia' });
      if (s1.installments[1]) markInstallmentPaid(s1.installments[1].id, { paid_date: addDaysYMD(today, -14), payment_method: 'Transferencia' });

      // Sale 2: due this week
      const s2 = createSale({
        client_id: c2.id,
        machine_name: 'Raviolera Automática 4 Planchas',
        category: 'Pastas',
        machine_brand: 'ItalPast',
        machine_model: 'RP-4',
        serial_number: 'ITP-8831',
        condition: 'Usada / Reacondicionada',
        sale_date: addDaysYMD(today, -14),
        currency: 'ARS',
        total_price: 1850000,
        down_payment: 450000,
        installments_count: 10,
        frequency: 'weekly',
        first_due_date: addDaysYMD(today, -7),
        notes: 'Rectificada en taller, motor nuevo.'
      });
      if (s2.installments[0]) markInstallmentPaid(s2.installments[0].id, { paid_date: addDaysYMD(today, -7), payment_method: 'Efectivo' });

      // Sale 3: due today/this week
      createSale({
        client_id: c3.id,
        machine_name: 'Sobadora Pastelera 600mm',
        category: 'Panificación',
        machine_brand: 'Pauna',
        machine_model: 'SB-600',
        condition: 'Nueva',
        sale_date: addDaysYMD(today, -7),
        currency: 'ARS',
        total_price: 1200000,
        down_payment: 200000,
        installments_count: 8,
        frequency: 'weekly',
        first_due_date: today,
        notes: ''
      });

      // Repair sample
      createRepair({
        client_id: c2.id,
        machine_name: 'Tallarinera Industrial 30cm',
        category: 'Pastas',
        serial_number: 'TL-309',
        issue_description: 'Cambio de engranaje reductor y regulación de rodillos.',
        status: 'repairing',
        entry_date: addDaysYMD(today, -3),
        estimated_cost: 185000,
        currency: 'ARS',
        notes: 'Repuesto en stock, lista para probar.'
      });

      return { seeded: true };
    });
  }

  function listExpenses(todayOverride) {
    const today = getTodayYMD(todayOverride);
    const soonLimit = addDaysYMD(today, 7);
    const monthPrefix = today.slice(0, 7);

    const rows = db.prepare(`
      SELECT * FROM expenses
      WHERE COALESCE(type, 'expense') = 'expense'
      ORDER BY
        CASE WHEN status = 'pending' THEN 0 ELSE 1 END,
        due_date ASC,
        id DESC
    `).all();

    const expenses = rows.map((row) => {
      const daysUntilDue = diffDaysYMD(row.due_date, today);
      return {
        ...row,
        days_until_due: daysUntilDue,
        is_overdue: row.status === 'pending' && row.due_date < today,
        is_due_today: row.status === 'pending' && row.due_date === today,
        is_due_soon: row.status === 'pending' && row.due_date <= soonLimit
      };
    });

    const sumCur = (list) => {
      const totals = { ARS: 0, USD: 0 };
      for (const item of list) {
        const cur = item.currency === 'USD' ? 'USD' : 'ARS';
        totals[cur] += Number(item.amount || 0);
      }
      return totals;
    };

    const pending = expenses.filter((e) => e.status === 'pending');
    const overdue = pending.filter((e) => e.is_overdue);
    const dueSoon = pending.filter((e) => e.is_due_soon);
    const paidThisMonth = expenses.filter(
      (e) => e.status === 'paid' && (e.paid_date || e.expense_date || '').startsWith(monthPrefix)
    );
    const paidToday = expenses.filter(
      (e) => e.status === 'paid' && (e.paid_date || e.expense_date) === today
    );

    const catMap = new Map();
    for (const e of expenses) {
      const cat = e.category || 'Otros';
      if (!catMap.has(cat)) {
        catMap.set(cat, {
          category: cat,
          count: 0,
          paid_ars: 0,
          pending_ars: 0,
          total_ars: 0,
          paid_usd: 0,
          pending_usd: 0,
          total_usd: 0
        });
      }
      const entry = catMap.get(cat);
      entry.count += 1;
      const amt = Number(e.amount || 0);
      if (e.currency === 'USD') {
        entry.total_usd += amt;
        if (e.status === 'paid') entry.paid_usd += amt;
        else entry.pending_usd += amt;
      } else {
        entry.total_ars += amt;
        if (e.status === 'paid') entry.paid_ars += amt;
        else entry.pending_ars += amt;
      }
    }

    const byCategory = Array.from(catMap.values()).sort(
      (a, b) => b.total_ars - a.total_ars || b.total_usd - a.total_usd
    );

    return {
      today,
      expenses,
      summary: {
        total_count: expenses.length,
        pending_count: pending.length,
        pending_totals: sumCur(pending),
        overdue_count: overdue.length,
        overdue_totals: sumCur(overdue),
        due_soon_count: dueSoon.length,
        due_soon_totals: sumCur(dueSoon),
        paid_this_month_count: paidThisMonth.length,
        paid_this_month_totals: sumCur(paidThisMonth),
        paid_today_totals: sumCur(paidToday),
        by_category: byCategory
      }
    };
  }

  function createExpense(payload) {
    const description = (payload.description || '').trim();
    if (!description) throw new Error('El concepto o descripción del gasto es obligatorio.');
    const amount = Number(payload.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw new Error('El monto debe ser mayor a 0.');

    const today = getTodayYMD();
    const expenseDate = /^\d{4}-\d{2}-\d{2}$/.test(payload.expense_date || '') ? payload.expense_date : today;
    const dueDate = /^\d{4}-\d{2}-\d{2}$/.test(payload.due_date || '') ? payload.due_date : expenseDate;
    const status = payload.status === 'paid' ? 'paid' : 'pending';
    const paidDate = status === 'paid'
      ? (/^\d{4}-\d{2}-\d{2}$/.test(payload.paid_date || '') ? payload.paid_date : expenseDate)
      : null;

    const type = payload.type === 'income' ? 'income' : 'expense';
    const info = db.prepare(`
      INSERT INTO expenses (
        type, description, category, supplier, amount, currency,
        expense_date, due_date, status, paid_date, payment_method, notes
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      type,
      description,
      (payload.category || 'Otros').trim(),
      (payload.supplier || '').trim(),
      amount,
      payload.currency === 'USD' ? 'USD' : 'ARS',
      expenseDate,
      dueDate,
      status,
      paidDate,
      (payload.payment_method || (status === 'paid' ? 'Efectivo' : '')).trim(),
      (payload.notes || '').trim()
    );
    return db.prepare('SELECT * FROM expenses WHERE id = ?').get(info.lastInsertRowid);
  }

  function updateExpense(id, payload) {
    const existing = db.prepare('SELECT * FROM expenses WHERE id = ?').get(id);
    if (!existing) return null;
    const description = payload.description !== undefined ? String(payload.description).trim() : existing.description;
    if (!description) throw new Error('El concepto o descripción del gasto es obligatorio.');
    const amount = payload.amount !== undefined ? Number(payload.amount) : existing.amount;
    if (!Number.isFinite(amount) || amount <= 0) throw new Error('El monto debe ser mayor a 0.');

    const expenseDate = /^\d{4}-\d{2}-\d{2}$/.test(payload.expense_date || '') ? payload.expense_date : existing.expense_date;
    const dueDate = /^\d{4}-\d{2}-\d{2}$/.test(payload.due_date || '') ? payload.due_date : existing.due_date;
    const status = payload.status !== undefined ? (payload.status === 'paid' ? 'paid' : 'pending') : existing.status;
    let paidDate = existing.paid_date;
    if (status === 'paid') {
      paidDate = /^\d{4}-\d{2}-\d{2}$/.test(payload.paid_date || '') ? payload.paid_date : (existing.paid_date || getTodayYMD());
    } else {
      paidDate = null;
    }

    db.prepare(`
      UPDATE expenses
      SET description = ?, category = ?, supplier = ?, amount = ?, currency = ?,
          expense_date = ?, due_date = ?, status = ?, paid_date = ?, payment_method = ?, notes = ?
      WHERE id = ?
    `).run(
      description,
      payload.category !== undefined ? String(payload.category).trim() : existing.category,
      payload.supplier !== undefined ? String(payload.supplier).trim() : existing.supplier,
      amount,
      payload.currency === 'USD' ? 'USD' : (payload.currency === 'ARS' ? 'ARS' : existing.currency),
      expenseDate,
      dueDate,
      status,
      paidDate,
      payload.payment_method !== undefined ? String(payload.payment_method).trim() : existing.payment_method,
      payload.notes !== undefined ? String(payload.notes).trim() : existing.notes,
      id
    );
    return db.prepare('SELECT * FROM expenses WHERE id = ?').get(id);
  }

  function markExpensePaid(id, payload = {}) {
    const existing = db.prepare('SELECT * FROM expenses WHERE id = ?').get(id);
    if (!existing) return null;
    const paidDate = /^\d{4}-\d{2}-\d{2}$/.test(payload.paid_date || '') ? payload.paid_date : getTodayYMD();
    const paymentMethod = (payload.payment_method || existing.payment_method || 'Transferencia').trim();
    db.prepare(`
      UPDATE expenses SET status = 'paid', paid_date = ?, payment_method = ? WHERE id = ?
    `).run(paidDate, paymentMethod, id);
    return db.prepare('SELECT * FROM expenses WHERE id = ?').get(id);
  }

  function markExpensePending(id) {
    const existing = db.prepare('SELECT * FROM expenses WHERE id = ?').get(id);
    if (!existing) return null;
    db.prepare(`
      UPDATE expenses SET status = 'pending', paid_date = NULL WHERE id = ?
    `).run(id);
    return db.prepare('SELECT * FROM expenses WHERE id = ?').get(id);
  }

  function deleteExpense(id) {
    const info = db.prepare('DELETE FROM expenses WHERE id = ?').run(id);
    return info.changes > 0;
  }

  function getFinanceOverview(todayOverride) {
    const today = getTodayYMD(todayOverride);
    const monthPrefix = today.slice(0, 7);
    const expensesData = listExpenses(today);

    const incomes = [];

    // 1. Sale down payments
    const salesWithDown = db.prepare(`
      SELECT s.id, s.machine_name, s.sale_date, s.down_payment, s.currency, c.name AS client_name, c.business_name AS client_business_name
      FROM sales s
      JOIN clients c ON c.id = s.client_id
      WHERE s.down_payment > 0
    `).all();
    for (const s of salesWithDown) {
      incomes.push({
        id: `sale-dp-${s.id}`,
        source: 'Ventas',
        title: `Seña: ${s.machine_name}`,
        subtitle: s.client_business_name ? `${s.client_name} · ${s.client_business_name}` : s.client_name,
        category: 'Ventas',
        date: s.sale_date,
        amount: Number(s.down_payment),
        currency: s.currency || 'ARS',
        payment_method: 'Seña inicial',
        cheque_days: 0
      });
    }

    // 2. Paid sale installments (includes single-payment Contado sales)
    const paidInstallments = db.prepare(`
      SELECT
        i.id, i.installment_number, i.paid_amount, i.paid_date, i.payment_method,
        s.machine_name, s.installments_count, s.frequency, s.currency,
        c.name AS client_name, c.business_name AS client_business_name
      FROM installments i
      JOIN sales s ON s.id = i.sale_id
      JOIN clients c ON c.id = s.client_id
      WHERE i.status = 'paid' AND i.paid_amount > 0
    `).all();
    for (const inst of paidInstallments) {
      const isSingle = inst.frequency === 'single';
      incomes.push({
        id: `inst-${inst.id}`,
        source: 'Ventas',
        title: isSingle
          ? `Venta contado: ${inst.machine_name}`
          : `Cuota ${inst.installment_number}/${inst.installments_count}: ${inst.machine_name}`,
        subtitle: inst.client_business_name ? `${inst.client_name} · ${inst.client_business_name}` : inst.client_name,
        category: 'Ventas',
        date: inst.paid_date || today,
        amount: Number(inst.paid_amount),
        currency: inst.currency || 'ARS',
        payment_method: inst.payment_method || (isSingle ? 'Contado' : 'Cobro'),
        cheque_days: 0
      });
    }

    // 3. Paid repairs
    const paidRepairs = db.prepare(`
      SELECT r.id, r.machine_name, r.paid_amount, r.paid_date, r.payment_method, r.cheque_days, r.currency,
             c.name AS client_name, c.business_name AS client_business_name
      FROM repairs r
      JOIN clients c ON c.id = r.client_id
      WHERE r.payment_status = 'paid' AND r.paid_amount > 0
    `).all();
    for (const r of paidRepairs) {
      const methodLabel = r.payment_method === 'Cheque' && r.cheque_days > 0
        ? `Cheque ${r.cheque_days}d`
        : (r.payment_method || 'Efectivo');
      incomes.push({
        id: `rep-${r.id}`,
        source: 'Reparaciones',
        title: `Reparación: ${r.machine_name}`,
        subtitle: r.client_business_name ? `${r.client_name} · ${r.client_business_name}` : r.client_name,
        category: 'Reparaciones',
        date: r.paid_date || today,
        amount: Number(r.paid_amount),
        currency: r.currency || 'ARS',
        payment_method: methodLabel,
        cheque_days: Number(r.cheque_days || 0)
      });
    }

    // 4. Manual extra incomes
    const manualIncomes = db.prepare(`
      SELECT * FROM expenses WHERE type = 'income' AND status = 'paid'
    `).all();
    for (const m of manualIncomes) {
      incomes.push({
        id: `manual-inc-${m.id}`,
        raw_id: m.id,
        source: 'Otros ingresos',
        title: m.description,
        subtitle: m.supplier || 'Ingreso adicional',
        category: m.category || 'Otros ingresos',
        date: m.paid_date || m.expense_date || today,
        amount: Number(m.amount),
        currency: m.currency || 'ARS',
        payment_method: m.payment_method || 'Efectivo',
        cheque_days: 0
      });
    }

    const sumCur = (list) => {
      const totals = { ARS: 0, USD: 0 };
      for (const item of list) {
        const cur = item.currency === 'USD' ? 'USD' : 'ARS';
        totals[cur] += Number(item.amount || 0);
      }
      return totals;
    };

    const paidExpenses = expensesData.expenses.filter((e) => e.status === 'paid');
    const incomeTotal = sumCur(incomes);
    const incomeThisMonth = sumCur(incomes.filter((i) => (i.date || '').startsWith(monthPrefix)));
    const expensePaidTotal = sumCur(paidExpenses);
    const expensePaidThisMonth = expensesData.summary.paid_this_month_totals;

    const netTotal = {
      ARS: Math.round((incomeTotal.ARS - expensePaidTotal.ARS) * 100) / 100,
      USD: Math.round((incomeTotal.USD - expensePaidTotal.USD) * 100) / 100
    };
    const netThisMonth = {
      ARS: Math.round((incomeThisMonth.ARS - expensePaidThisMonth.ARS) * 100) / 100,
      USD: Math.round((incomeThisMonth.USD - expensePaidThisMonth.USD) * 100) / 100
    };

    // Income by source
    const sourceMap = new Map();
    for (const inc of incomes) {
      if (!sourceMap.has(inc.source)) {
        sourceMap.set(inc.source, { source: inc.source, count: 0, total_ars: 0, total_usd: 0 });
      }
      const entry = sourceMap.get(inc.source);
      entry.count += 1;
      if (inc.currency === 'USD') entry.total_usd += inc.amount;
      else entry.total_ars += inc.amount;
    }
    const incomeBySource = Array.from(sourceMap.values()).sort(
      (a, b) => b.total_ars - a.total_ars || b.total_usd - a.total_usd
    );

    // Monthly series (last 6 months ending at today's month)
    const MONTHS_SHORT = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
    const [curY, curM] = today.split('-').map(Number);
    const monthlySeries = [];
    const seriesIndex = new Map();
    for (let offset = 5; offset >= 0; offset--) {
      const dt = new Date(Date.UTC(curY, curM - 1 - offset, 1));
      const ym = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}`;
      const row = {
        ym,
        label: MONTHS_SHORT[dt.getUTCMonth()],
        income_ars: 0,
        expense_ars: 0,
        income_usd: 0,
        expense_usd: 0
      };
      monthlySeries.push(row);
      seriesIndex.set(ym, row);
    }

    for (const inc of incomes) {
      const ym = (inc.date || '').slice(0, 7);
      const slot = seriesIndex.get(ym);
      if (!slot) continue;
      if (inc.currency === 'USD') slot.income_usd += inc.amount;
      else slot.income_ars += inc.amount;
    }
    for (const exp of paidExpenses) {
      const ym = (exp.paid_date || exp.expense_date || '').slice(0, 7);
      const slot = seriesIndex.get(ym);
      if (!slot) continue;
      if (exp.currency === 'USD') slot.expense_usd += Number(exp.amount || 0);
      else slot.expense_ars += Number(exp.amount || 0);
    }

    // Combined movements feed sorted by date DESC (pending debts surfaced cleanly)
    const movements = [
      ...incomes.map((inc) => ({
        kind: 'income',
        id: inc.id,
        raw_id: inc.raw_id || null,
        title: inc.title,
        subtitle: inc.subtitle,
        category: inc.category,
        date: inc.date,
        status: 'paid',
        amount: inc.amount,
        currency: inc.currency,
        payment_method: inc.payment_method,
        editable: Boolean(inc.raw_id)
      })),
      ...expensesData.expenses.map((exp) => ({
        kind: 'expense',
        id: `exp-${exp.id}`,
        raw_id: exp.id,
        title: exp.description,
        subtitle: exp.supplier || '',
        category: exp.category,
        date: exp.status === 'paid' ? (exp.paid_date || exp.expense_date) : exp.due_date,
        expense_date: exp.expense_date,
        due_date: exp.due_date,
        paid_date: exp.paid_date,
        status: exp.status,
        is_overdue: exp.is_overdue,
        is_due_today: exp.is_due_today,
        is_due_soon: exp.is_due_soon,
        amount: Number(exp.amount),
        currency: exp.currency,
        payment_method: exp.payment_method || '',
        editable: true
      }))
    ].sort((a, b) => (b.date || '').localeCompare(a.date || '') || String(b.id).localeCompare(String(a.id)));

    return {
      today,
      expenses: expensesData.expenses,
      incomes,
      movements,
      summary: {
        income_total: incomeTotal,
        income_this_month: incomeThisMonth,
        expense_paid_total: expensePaidTotal,
        expense_paid_this_month: expensePaidThisMonth,
        net_total: netTotal,
        net_this_month: netThisMonth,
        pending_count: expensesData.summary.pending_count,
        pending_totals: expensesData.summary.pending_totals,
        due_soon_count: expensesData.summary.due_soon_count,
        due_soon_totals: expensesData.summary.due_soon_totals,
        paid_this_month_count: expensesData.summary.paid_this_month_count,
        paid_this_month_totals: expensesData.summary.paid_this_month_totals,
        income_by_source: incomeBySource,
        expenses_by_category: expensesData.summary.by_category,
        monthly_series: monthlySeries
      }
    };
  }

  function getDashboardSummary(todayOverride) {
    const today = getTodayYMD(todayOverride);
    const soonLimit = addDaysYMD(today, 7);
    const weekly = getWeeklyReminders(today);
    const expensesData = listExpenses(today);
    const allRepairs = listRepairs();
    const allSales = listSales(today);

    const activeRepairs = allRepairs.filter((r) => r.status !== 'delivered');
    const delayedRepairs = activeRepairs
      .map((r) => ({ ...r, days_in_shop: diffDaysYMD(today, r.entry_date) }))
      .filter((r) => r.days_in_shop > 10)
      .sort((a, b) => b.days_in_shop - a.days_in_shop);

    const readyRepairs = activeRepairs
      .filter((r) => r.status === 'ready')
      .map((r) => ({ ...r, days_in_shop: diffDaysYMD(today, r.entry_date) }));

    const dueToday = weekly.this_week_queue.filter((i) => i.due_date === today);
    const upcomingInstallments = weekly.all_pending.filter((i) => i.due_date <= soonLimit);
    const paidToday = weekly.paid_this_week.filter((i) => i.paid_date === today);
    const activeSalesCount = allSales.filter((s) => Number(s.paid_count) < Number(s.installments_count)).length;

    const expenseAlerts = expensesData.expenses.filter(
      (e) => e.status === 'pending' && e.due_date <= soonLimit
    );

    const sumByCurrency = (list, field = 'amount') => {
      const totals = { ARS: 0, USD: 0 };
      for (const item of list) {
        const cur = item.currency === 'USD' ? 'USD' : 'ARS';
        totals[cur] += Number(item[field] || 0);
      }
      return totals;
    };

    return {
      today,
      week: weekly.week,
      weekly_summary: weekly.summary,
      due_today: dueToday,
      week_queue: weekly.this_week_queue,
      upcoming_installments: upcomingInstallments,
      next_week: weekly.next_week,
      paid_today: paidToday,
      paid_this_week: weekly.paid_this_week,
      collected_today: sumByCurrency(paidToday, 'paid_amount'),
      next_week_totals: sumByCurrency(weekly.next_week, 'amount'),
      delayed_repairs: delayedRepairs,
      ready_repairs: readyRepairs,
      active_repairs_count: activeRepairs.length,
      active_sales_count: activeSalesCount,
      recent_sales: allSales.slice(0, 3),
      expenses_summary: expensesData.summary,
      expense_alerts: expenseAlerts
    };
  }

  function exportAllData() {
    return {
      exported_at: new Date().toISOString(),
      settings: getSettings(),
      clients: db.prepare('SELECT * FROM clients ORDER BY id').all(),
      sales: db.prepare('SELECT * FROM sales ORDER BY id').all(),
      installments: db.prepare('SELECT * FROM installments ORDER BY id').all(),
      repairs: db.prepare('SELECT * FROM repairs ORDER BY id').all(),
      expenses: db.prepare('SELECT * FROM expenses ORDER BY id').all()
    };
  }

  function importAllData(payload) {
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.clients) || !Array.isArray(payload.sales)) {
      throw new Error('El archivo de respaldo JSON no tiene un formato válido.');
    }

    const clients = payload.clients;
    const sales = payload.sales;
    const installments = Array.isArray(payload.installments) ? payload.installments : [];
    const repairs = Array.isArray(payload.repairs) ? payload.repairs : [];
    const expenses = Array.isArray(payload.expenses) ? payload.expenses : [];

    return runInTransaction(() => {
      db.exec('DELETE FROM installments; DELETE FROM sales; DELETE FROM repairs; DELETE FROM expenses; DELETE FROM clients;');

      const insertClient = db.prepare(`
        INSERT INTO clients (id, name, business_name, phone, tax_id, address, notes, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const c of clients) {
        insertClient.run(
          c.id,
          c.name || '',
          c.business_name || '',
          c.phone || '',
          c.tax_id || '',
          c.address || '',
          c.notes || '',
          c.created_at || new Date().toISOString()
        );
      }

      const insertSale = db.prepare(`
        INSERT INTO sales (
          id, client_id, machine_name, category, machine_brand, machine_model,
          serial_number, condition, sale_date, currency, total_price, down_payment,
          financed_amount, installments_count, frequency, first_due_date, notes, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const s of sales) {
        insertSale.run(
          s.id,
          s.client_id,
          s.machine_name || '',
          s.category || 'General',
          s.machine_brand || '',
          s.machine_model || '',
          s.serial_number || '',
          s.condition || 'Nueva',
          s.sale_date || getTodayYMD(),
          s.currency === 'USD' ? 'USD' : 'ARS',
          Number(s.total_price) || 0,
          Number(s.down_payment) || 0,
          Number(s.financed_amount) || 0,
          Number(s.installments_count) || 1,
          s.frequency || 'weekly',
          s.first_due_date || getTodayYMD(),
          s.notes || '',
          s.created_at || new Date().toISOString()
        );
      }

      const insertInst = db.prepare(`
        INSERT INTO installments (
          id, sale_id, installment_number, due_date, amount, status,
          paid_amount, paid_date, payment_method, payment_notes, last_reminder_at, reminder_count
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const i of installments) {
        insertInst.run(
          i.id,
          i.sale_id,
          Number(i.installment_number) || 1,
          i.due_date || getTodayYMD(),
          Number(i.amount) || 0,
          i.status === 'paid' ? 'paid' : 'pending',
          Number(i.paid_amount) || 0,
          i.paid_date || null,
          i.payment_method || '',
          i.payment_notes || '',
          i.last_reminder_at || null,
          Number(i.reminder_count) || 0
        );
      }

      const insertRepair = db.prepare(`
        INSERT INTO repairs (
          id, client_id, machine_name, category, serial_number, issue_description,
          parts_used, work_done, status, entry_date, estimated_cost, currency, notes,
          payment_status, paid_amount, paid_date, payment_method, cheque_days, payment_notes,
          updated_at, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const r of repairs) {
        insertRepair.run(
          r.id,
          r.client_id,
          r.machine_name || '',
          r.category || 'General',
          r.serial_number || '',
          r.issue_description || '',
          r.parts_used || '',
          r.work_done || '',
          r.status || 'received',
          r.entry_date || getTodayYMD(),
          Number(r.estimated_cost) || 0,
          r.currency === 'USD' ? 'USD' : 'ARS',
          r.notes || '',
          r.payment_status === 'paid' ? 'paid' : 'pending',
          Number(r.paid_amount) || 0,
          r.paid_date || null,
          r.payment_method || '',
          Number(r.cheque_days) || 0,
          r.payment_notes || '',
          r.updated_at || r.created_at || '',
          r.created_at || new Date().toISOString()
        );
      }

      const insertExpense = db.prepare(`
        INSERT INTO expenses (
          id, type, description, category, supplier, amount, currency,
          expense_date, due_date, status, paid_date, payment_method, notes, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const e of expenses) {
        insertExpense.run(
          e.id,
          e.type === 'income' ? 'income' : 'expense',
          e.description || '',
          e.category || 'Otros',
          e.supplier || '',
          Number(e.amount) || 0,
          e.currency === 'USD' ? 'USD' : 'ARS',
          e.expense_date || getTodayYMD(),
          e.due_date || e.expense_date || getTodayYMD(),
          e.status === 'paid' ? 'paid' : 'pending',
          e.paid_date || null,
          e.payment_method || '',
          e.notes || '',
          e.created_at || new Date().toISOString()
        );
      }

      if (payload.settings && typeof payload.settings === 'object') {
        const upsertSetting = db.prepare(
          'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
        );
        for (const [k, v] of Object.entries(payload.settings)) {
          if (!k.startsWith('auth_') && typeof v === 'string') {
            upsertSetting.run(k, v);
          }
        }
      }

      return {
        imported: true,
        counts: {
          clients: clients.length,
          sales: sales.length,
          installments: installments.length,
          repairs: repairs.length,
          expenses: expenses.length
        }
      };
    });
  }

  return {
    db,
    getSettings,
    updateSettings,
    getAuthSecret,
    isAuthEnabled,
    verifyAuthPassword,
    setAuthPassword,
    clearAuthPassword,
    listClients,
    getClient,
    createClient,
    updateClient,
    deleteClient,
    listSales,
    getSale,
    createSale,
    deleteSale,
    getWeeklyReminders,
    getDashboardSummary,
    markInstallmentPaid,
    markInstallmentPending,
    updateInstallment,
    recordReminderSent,
    listRepairs,
    createRepair,
    updateRepair,
    deleteRepair,
    markRepairPaid,
    markRepairUnpaid,
    listExpenses,
    getFinanceOverview,
    createExpense,
    updateExpense,
    markExpensePaid,
    markExpensePending,
    deleteExpense,
    seedDemoData,
    exportAllData,
    importAllData
  };
}

module.exports = {
  createDatabase,
  generateSchedule,
  getWeekBounds,
  getTodayYMD,
  addDaysYMD,
  addMonthsYMD,
  DEFAULT_REMINDER_TEMPLATE
};
