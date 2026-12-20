const state = {
  view: 'home',
  weeklyTab: 'queue',
  salesFilter: 'all',
  expensesFilter: 'all',
  dashboard: null,
  weekly: null,
  sales: [],
  clients: [],
  repairs: [],
  expensesData: null,
  settings: {
    company_name: 'MAFALU',
    default_currency: 'ARS',
    reminder_template:
      'Hola {cliente}, te escribimos de {empresa} para recordarte que {estado_vencimiento} tu cuota {cuota}/{total_cuotas} de {monto} por la {maquina}. ¡Muchas gracias!'
  },
  activeWaItem: null,
  activePayItem: null,
  activeSaleDetailId: null,
  saleClientMode: 'new',
  auth: {
    auth_enabled: false,
    authenticated: true,
    env_locked: false,
    connected_screens: 1,
    lan_urls: []
  }
};

let liveEventSource = null;
let liveRefreshTimer = null;

const REPAIR_STATUS_LABELS = {
  received: 'Ingresada',
  diagnosing: 'En diagnóstico',
  quoted: 'Presupuestada',
  repairing: 'En reparación',
  ready: 'Lista para entregar',
  delivered: 'Entregada'
};

const FREQ_LABELS = {
  weekly: 'Semanal',
  biweekly: 'Quincenal',
  monthly: 'Mensual'
};

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatMoney(amount, currency = 'ARS') {
  const num = Number(amount || 0);
  const formatted = num.toLocaleString('es-AR', {
    minimumFractionDigits: num % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2
  });
  return currency === 'USD' ? `US$ ${formatted}` : `$ ${formatted}`;
}

function formatMoneyPair(totals) {
  if (!totals) return '$ 0';
  const parts = [];
  if (totals.ARS > 0 || totals.USD === 0) parts.push(formatMoney(totals.ARS, 'ARS'));
  if (totals.USD > 0) parts.push(formatMoney(totals.USD, 'USD'));
  return parts.join(' + ');
}

function formatDateAR(ymd) {
  if (!ymd || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return '-';
  const [y, m, d] = ymd.split('-');
  return `${d}/${m}/${y}`;
}

function formatDateShort(ymd) {
  if (!ymd || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return '-';
  const [, m, d] = ymd.split('-');
  return `${d}/${m}`;
}

function diffDaysYMD(a, b) {
  const [ay, am, ad] = a.split('-').map(Number);
  const [by, bm, bd] = b.split('-').map(Number);
  const utcA = Date.UTC(ay, am - 1, ad);
  const utcB = Date.UTC(by, bm - 1, bd);
  return Math.round((utcA - utcB) / 86400000);
}

function addDaysYMD(ymd, days) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function addMonthsYMD(ymd, months) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, 1));
  dt.setUTCMonth(dt.getUTCMonth() + months);
  const maxDay = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0)).getUTCDate();
  dt.setUTCDate(Math.min(d, maxDay));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function getTodayLocalYMD() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function cleanPhoneForWhatsApp(rawPhone) {
  const digits = String(rawPhone || '').replace(/\D+/g, '');
  if (!digits) return '';
  if (digits.startsWith('00')) return digits.slice(2);
  // If Argentine local mobile without country code (e.g. 1145218830 or 01145218830)
  if (digits.length === 10) return `549${digits}`;
  if (digits.length === 11 && digits.startsWith('0')) return `549${digits.slice(1)}`;
  return digits;
}

function buildReminderMessage(item) {
  const tpl = state.settings.reminder_template || '';
  const today = state.weekly?.today || getTodayLocalYMD();
  const diff = diffDaysYMD(item.due_date, today);

  let estadoVencimiento = `el ${formatDateAR(item.due_date)} vence`;
  if (diff < 0) {
    estadoVencimiento = `venció el ${formatDateAR(item.due_date)}`;
  } else if (diff === 0) {
    estadoVencimiento = 'hoy vence';
  } else if (diff <= 6) {
    estadoVencimiento = `esta semana (${formatDateAR(item.due_date)}) vence`;
  }

  return tpl
    .replaceAll('{cliente}', item.client_name || '')
    .replaceAll('{negocio}', item.client_business_name || item.client_name || '')
    .replaceAll('{maquina}', item.machine_name || '')
    .replaceAll('{cuota}', String(item.installment_number || ''))
    .replaceAll('{total_cuotas}', String(item.installments_count || ''))
    .replaceAll('{monto}', formatMoney(item.amount, item.currency))
    .replaceAll('{vencimiento}', formatDateAR(item.due_date))
    .replaceAll('{estado_vencimiento}', estadoVencimiento)
    .replaceAll('{empresa}', state.settings.company_name || 'MAFALU');
}

function showToast(message, type = 'default') {
  const container = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = `toast ${type === 'success' ? 'toast-success' : type === 'error' ? 'toast-error' : ''}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 3400);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    disconnectLiveSync();
    showAuthOverlay(true);
    throw new Error(data.error || 'Sesión requerida');
  }
  if (!res.ok) {
    throw new Error(data.error || 'Error en la operación');
  }
  return data;
}

function updateLiveSyncUi(online, screensCount = 1) {
  const dot = document.getElementById('live-sync-dot');
  const txt = document.getElementById('live-sync-text');
  const badge = document.getElementById('sync-screens-badge');
  if (dot) {
    dot.classList.toggle('is-online', online);
    dot.classList.toggle('is-offline', !online);
  }
  if (txt) {
    txt.textContent = online
      ? `En vivo · ${screensCount} ${screensCount === 1 ? 'PC' : 'PCs'}`
      : 'Reconectando...';
  }
  if (badge) {
    badge.textContent = `${screensCount} ${screensCount === 1 ? 'pantalla' : 'pantallas'}`;
  }
}

function disconnectLiveSync() {
  if (liveEventSource) {
    liveEventSource.close();
    liveEventSource = null;
  }
  updateLiveSyncUi(false, 0);
}

function connectLiveSync() {
  if (liveEventSource) return;
  if (typeof EventSource === 'undefined') return;

  const es = new EventSource('/api/events');
  liveEventSource = es;

  es.addEventListener('connected', (e) => {
    const info = JSON.parse(e.data || '{}');
    updateLiveSyncUi(true, info.screens || 1);
  });

  es.addEventListener('screens', (e) => {
    const info = JSON.parse(e.data || '{}');
    state.auth.connected_screens = info.screens || 1;
    updateLiveSyncUi(true, state.auth.connected_screens);
  });

  es.addEventListener('data-changed', () => {
    clearTimeout(liveRefreshTimer);
    liveRefreshTimer = setTimeout(() => {
      refreshAll().catch(() => {});
    }, 150);
  });

  es.onerror = () => {
    updateLiveSyncUi(false, state.auth.connected_screens || 0);
  };
}

function showAuthOverlay(visible, errorMsg = '') {
  const overlay = document.getElementById('auth-overlay');
  const errEl = document.getElementById('login-error');
  if (!overlay) return;
  overlay.hidden = !visible;
  if (errEl) {
    errEl.hidden = !errorMsg;
    errEl.textContent = errorMsg || '';
  }
  if (visible) {
    const input = document.getElementById('login-password');
    if (input) {
      input.value = '';
      setTimeout(() => input.focus(), 40);
    }
  }
}

window.copyLanUrl = async function copyLanUrl(url) {
  try {
    await navigator.clipboard.writeText(url);
    showToast('Enlace copiado al portapapeles', 'success');
  } catch {
    showToast('Copiá el enlace manualmente', 'error');
  }
};

function openModal(id) {
  document.getElementById(id).hidden = false;
}

function closeModal(el) {
  const backdrop = el.closest('.modal-backdrop');
  if (backdrop) backdrop.hidden = true;
}

function closeAllModals() {
  document.querySelectorAll('.modal-backdrop').forEach((m) => {
    m.hidden = true;
  });
}

async function refreshAll() {
  const [authStatus, dashboard, weekly, sales, clients, repairs, expensesData, settings] = await Promise.all([
    api('/api/auth/status'),
    api('/api/dashboard'),
    api('/api/weekly'),
    api('/api/sales'),
    api('/api/clients'),
    api('/api/repairs'),
    api('/api/expenses'),
    api('/api/settings')
  ]);

  state.auth = authStatus;
  state.dashboard = dashboard;
  state.weekly = weekly;
  state.sales = sales;
  state.clients = clients;
  state.repairs = repairs;
  state.expensesData = expensesData;
  state.settings = settings;

  renderShellMeta();
  renderHomeView();
  renderWeeklyView();
  renderSalesView();
  renderClientsView();
  renderRepairsView();
  renderExpensesView();
  renderSettingsView();
}

const WEEKDAYS_ES = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
const MONTHS_ES = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];

function formatTodayPretty(ymd) {
  if (!ymd || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return '-';
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return `${WEEKDAYS_ES[dt.getUTCDay()]} ${d} ${MONTHS_ES[m - 1]}`;
}

function renderShellMeta() {
  const brandEl = document.getElementById('brand-name-display');
  if (brandEl) brandEl.textContent = state.settings.company_name || 'MAFALU';
  const todayYmd = state.weekly?.today || getTodayLocalYMD();
  document.getElementById('sidebar-today-label').textContent = formatTodayPretty(todayYmd);

  if (state.weekly) {
    document.getElementById('sidebar-week-range').textContent =
      `Semana del ${formatDateShort(state.weekly.week.start)} al ${formatDateShort(state.weekly.week.end)}`;

    const badge = document.getElementById('badge-weekly-count');
    const count = state.weekly.summary.to_contact_count;
    badge.textContent = String(count);
    badge.hidden = count === 0;
  }

  const activeRepairs = state.repairs.filter((r) => r.status !== 'delivered').length;
  const repairsBadge = document.getElementById('badge-repairs-count');
  repairsBadge.textContent = String(activeRepairs);
  repairsBadge.hidden = activeRepairs === 0;

  const dueSoonExpenses = state.expensesData?.summary?.due_soon_count || 0;
  const expBadge = document.getElementById('badge-expenses-count');
  expBadge.textContent = String(dueSoonExpenses);
  expBadge.hidden = dueSoonExpenses === 0;
}

function switchView(viewName) {
  state.view = viewName;
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });
  document.querySelectorAll('.view-section').forEach((sec) => {
    sec.classList.toggle('active', sec.id === `view-${viewName}`);
  });

  const titles = {
    home: ['Inicio', 'Novedades de hoy, próximos días, cobros, gastos y alertas del taller.'],
    weekly: ['Cobros de la Semana', 'Clientes a los que hay que recordar el pago de su cuota esta semana.'],
    sales: ['Ventas en Cuotas', 'Seguimiento completo de maquinarias vendidas y planes de financiación.'],
    clients: ['Clientes', 'Directorio de panaderías, fábricas de pastas y contactos.'],
    repairs: ['Taller / Reparaciones', 'Control de ingresos, presupuestos y entrega de máquinas en reparación.'],
    expenses: ['Gastos y Deudas', 'Control de gastos, fechas de pago y resumen por categoría.'],
    settings: ['Configuración', 'Plantilla de mensajes de WhatsApp, moneda y copias de seguridad.']
  };
  const [t, sub] = titles[viewName] || titles.home;
  document.getElementById('view-title').textContent = t;
  document.getElementById('view-subtitle').textContent = sub;

  const btnNewSale = document.getElementById('btn-new-sale-top');
  const btnNewExp = document.getElementById('btn-new-expense-top');
  if (btnNewSale && btnNewExp) {
    btnNewSale.hidden = viewName === 'expenses';
    btnNewExp.hidden = !(viewName === 'home' || viewName === 'expenses');
    btnNewExp.classList.toggle('btn-primary', viewName === 'expenses');
    btnNewExp.classList.toggle('btn-secondary', viewName !== 'expenses');
  }
}

function renderExpenseDueBadge(exp, today) {
  if (exp.status === 'paid') {
    return `<span class="badge badge-success">Pagado el ${formatDateAR(exp.paid_date || exp.expense_date)}</span>`;
  }
  const diff = diffDaysYMD(exp.due_date, today);
  if (diff < 0) {
    const days = Math.abs(diff);
    return `<span class="badge badge-danger">Venció hace ${days} ${days === 1 ? 'día' : 'días'} (${formatDateShort(exp.due_date)})</span>`;
  }
  if (diff === 0) {
    return `<span class="badge badge-warning">Vence hoy (${formatDateShort(exp.due_date)})</span>`;
  }
  if (diff === 1) {
    return `<span class="badge badge-warning">Vence mañana (${formatDateShort(exp.due_date)})</span>`;
  }
  if (diff <= 7) {
    return `<span class="badge badge-info">Vence en ${diff} días (${formatDateShort(exp.due_date)})</span>`;
  }
  return `<span class="badge badge-neutral">Vence ${formatDateAR(exp.due_date)}</span>`;
}

function renderHomeView() {
  const d = state.dashboard;
  if (!d) return;

  const dueTodayCount = d.due_today.length;
  const expAlerts = d.expense_alerts || [];
  const expDueTodayCount = expAlerts.filter((e) => e.due_date <= d.today).length;
  const delayedCount = d.delayed_repairs.length;
  const readyCount = d.ready_repairs.length;
  const todayEvents = dueTodayCount + expDueTodayCount + delayedCount + readyCount;

  document.getElementById('home-kpi-today').textContent = String(todayEvents);
  const todayParts = [];
  if (dueTodayCount > 0) todayParts.push(`${dueTodayCount} ${dueTodayCount === 1 ? 'cobro hoy' : 'cobros hoy'}`);
  if (expDueTodayCount > 0) todayParts.push(`${expDueTodayCount} ${expDueTodayCount === 1 ? 'gasto hoy/venc.' : 'gastos hoy/venc.'}`);
  if (delayedCount > 0) todayParts.push(`${delayedCount} taller +10d`);
  if (readyCount > 0) todayParts.push(`${readyCount} ${readyCount === 1 ? 'lista' : 'listas'}`);
  document.getElementById('home-kpi-today-sub').textContent =
    todayParts.length > 0 ? todayParts.join(' · ') : 'Sin alertas urgentes hoy';

  document.getElementById('home-kpi-week-amount').textContent = formatMoneyPair(d.weekly_summary.expected_this_week);
  const pendingWeekCount = d.week_queue.length;
  document.getElementById('home-kpi-week-sub').textContent =
    `${pendingWeekCount} ${pendingWeekCount === 1 ? 'cuota' : 'cuotas'} · Cobrado: ${formatMoneyPair(d.weekly_summary.collected_this_week)}`;

  const expSummary = d.expenses_summary || {
    pending_count: 0,
    pending_totals: { ARS: 0, USD: 0 },
    due_soon_count: 0
  };
  document.getElementById('home-kpi-expenses').textContent = formatMoneyPair(expSummary.pending_totals);
  document.getElementById('home-kpi-expenses-sub').textContent =
    expSummary.due_soon_count > 0
      ? `${expSummary.pending_count} pendiente(s) · ${expSummary.due_soon_count} vencen pronto`
      : `${expSummary.pending_count} pendiente(s) de pago`;

  document.getElementById('home-kpi-delayed').textContent = String(delayedCount);
  document.getElementById('home-kpi-delayed-sub').textContent =
    `${readyCount} ${readyCount === 1 ? 'lista para entregar' : 'listas para entregar'}`;

  // Full-width Novedades de hoy y próximos días
  const feedContainer = document.getElementById('home-activity-feed');
  const rows = [];

  // 1. Gastos / deudas por vencer o vencidos (hoy y próximos 7 días)
  for (const exp of expAlerts) {
    rows.push(`
      <div class="home-row home-row-expense">
        <div class="home-row-left">
          <span class="home-feed-icon home-icon-expense">💸</span>
          <div class="home-row-main">
            <div class="home-row-title">${escapeHtml(exp.description)}${exp.supplier ? ` <span class="muted-small">· ${escapeHtml(exp.supplier)}</span>` : ''}</div>
            <div class="muted-small">Gasto · ${escapeHtml(exp.category)}</div>
            <div class="badges-row">${renderExpenseDueBadge(exp, d.today)}</div>
          </div>
        </div>
        <div class="home-row-right">
          <strong class="home-row-amount">${formatMoney(exp.amount, exp.currency)}</strong>
          <div class="card-actions">
            <button class="btn btn-success btn-sm" onclick="payExpenseQuick(${exp.id})">✓ Pagar</button>
            <button class="btn btn-secondary btn-sm" onclick="openExpenseModal(${exp.id})">Editar</button>
          </div>
        </div>
      </div>
    `);
  }

  // 2. Cobros actuales y de los próximos 7 días
  const upcomingInst = d.upcoming_installments || d.week_queue || [];
  for (const item of upcomingInst) {
    const remindedBadge = item.reminded_this_week
      ? `<span class="badge badge-info">✓ Avisado</span>`
      : `<span class="badge badge-warning">Sin avisar</span>`;
    rows.push(`
      <div class="home-row home-row-income">
        <div class="home-row-left">
          <span class="home-feed-icon home-icon-income">📅</span>
          <div class="home-row-main">
            <div class="home-row-title">Cobro: ${escapeHtml(item.client_name)}${item.client_business_name ? ` <span class="muted-small">· ${escapeHtml(item.client_business_name)}</span>` : ''}</div>
            <div class="muted-small">${escapeHtml(item.machine_name)} · Cuota ${item.installment_number}/${item.installments_count}</div>
            <div class="badges-row">
              ${renderDueLabel(item, d.today)}
              ${remindedBadge}
            </div>
          </div>
        </div>
        <div class="home-row-right">
          <strong class="home-row-amount">${formatMoney(item.amount, item.currency)}</strong>
          <div class="card-actions">
            <button class="btn btn-whatsapp btn-sm" onclick="openWhatsAppModal(${item.id})">💬 WhatsApp</button>
            <button class="btn btn-success btn-sm" onclick="openPayModal(${item.id})">✓ Cobrar</button>
          </div>
        </div>
      </div>
    `);
  }

  // 3. Alertas de taller (>10 días y listas para entregar)
  const delayedIds = new Set(d.delayed_repairs.map((r) => r.id));
  const repairAlerts = [
    ...d.delayed_repairs.map((r) => ({ ...r, alertType: 'delayed' })),
    ...d.ready_repairs.filter((r) => !delayedIds.has(r.id)).map((r) => ({ ...r, alertType: 'ready' }))
  ];
  for (const r of repairAlerts) {
    const waPhone = cleanPhoneForWhatsApp(r.client_phone);
    const alertBadge =
      r.alertType === 'delayed'
        ? `<span class="badge badge-danger">⏱ ${r.days_in_shop} días en taller</span>`
        : `<span class="badge badge-success">✅ Lista para entregar</span>`;
    const waMsg = encodeURIComponent(
      `Hola ${r.client_name}, te escribimos de ${state.settings.company_name || 'MAFALU'} por tu ${r.machine_name}. Estado: ${REPAIR_STATUS_LABELS[r.status] || r.status}.`
    );
    rows.push(`
      <div class="home-row home-row-repair">
        <div class="home-row-left">
          <span class="home-feed-icon home-icon-repair">🔧</span>
          <div class="home-row-main">
            <div class="home-row-title">Taller: ${escapeHtml(r.machine_name)}</div>
            <div class="muted-small">${escapeHtml(r.client_name)}${r.client_business_name ? ` · ${escapeHtml(r.client_business_name)}` : ''}</div>
            <div class="badges-row">
              ${alertBadge}
              <span class="badge badge-neutral">${escapeHtml(REPAIR_STATUS_LABELS[r.status] || r.status)}</span>
            </div>
          </div>
        </div>
        <div class="home-row-right">
          <div class="card-actions">
            <button class="btn btn-primary btn-sm" onclick="openRepairModal(${r.id})">✏️ Actualizar</button>
            ${waPhone ? `<a class="btn btn-whatsapp btn-sm" href="https://wa.me/${waPhone}?text=${waMsg}" target="_blank" rel="noopener">💬 Avisar</a>` : ''}
          </div>
        </div>
      </div>
    `);
  }

  // 4. Resumen del movimiento de hoy y próximos días
  const summaryHtml = `
    <div class="home-summary-strip">
      <div class="home-feed-item">
        <span class="home-feed-icon">💰</span>
        <div>
          <div class="home-feed-title">${d.paid_today.length > 0 ? `Cobrado hoy: ${formatMoneyPair(d.collected_today)}` : 'Sin cobros hoy todavía'}</div>
          <div class="muted-small">Semana: ${formatMoneyPair(d.weekly_summary.collected_this_week)}</div>
        </div>
      </div>
      <div class="home-feed-item">
        <span class="home-feed-icon">🧾</span>
        <div>
          <div class="home-feed-title">Gastos pagados este mes: ${formatMoneyPair(expSummary.paid_this_month_totals)}</div>
          <div class="muted-small">${expSummary.pending_count > 0 ? `Pendiente: ${formatMoneyPair(expSummary.pending_totals)}` : 'Sin deudas pendientes'}</div>
        </div>
      </div>
      <div class="home-feed-item">
        <span class="home-feed-icon">📊</span>
        <div>
          <div class="home-feed-title">${d.active_sales_count} ${d.active_sales_count === 1 ? 'venta activa' : 'ventas activas'} · ${d.active_repairs_count} en taller</div>
          <div class="muted-small">${d.recent_sales[0] ? `Última venta: ${escapeHtml(d.recent_sales[0].machine_name)} (${escapeHtml(d.recent_sales[0].client_name)})` : 'Sin ventas cargadas'}</div>
        </div>
      </div>
    </div>
  `;

  if (rows.length === 0) {
    feedContainer.innerHTML = `
      <div class="home-empty">
        <span>✅</span>
        <div>
          <strong>Todo al día por hoy y los próximos días</strong>
          <div class="muted-small">No tenés cobros próximos, gastos por vencer ni máquinas demoradas en el taller.</div>
        </div>
      </div>
      ${summaryHtml}
    `;
  } else {
    feedContainer.innerHTML = `${rows.join('')}${summaryHtml}`;
  }
}

function renderDueLabel(item, today) {
  if (item.status === 'paid') {
    return `<span class="badge badge-success">Pagada el ${formatDateAR(item.paid_date)}</span>`;
  }
  const diff = diffDaysYMD(item.due_date, today);
  if (diff < 0) {
    const days = Math.abs(diff);
    return `<span class="badge badge-danger">Venció hace ${days} ${days === 1 ? 'día' : 'días'} (${formatDateShort(item.due_date)})</span>`;
  }
  if (diff === 0) {
    return `<span class="badge badge-warning">Vence hoy (${formatDateShort(item.due_date)})</span>`;
  }
  if (diff === 1) {
    return `<span class="badge badge-warning">Vence mañana (${formatDateShort(item.due_date)})</span>`;
  }
  return `<span class="badge badge-neutral">Vence ${formatDateAR(item.due_date)}</span>`;
}

function renderWeeklyView() {
  if (!state.weekly) return;
  const { summary, today } = state.weekly;

  document.getElementById('kpi-to-contact').textContent = String(summary.to_contact_count);
  document.getElementById('kpi-to-contact-sub').textContent =
    `${summary.unique_clients_to_contact} ${summary.unique_clients_to_contact === 1 ? 'cliente distinto' : 'clientes distintos'}`;

  document.getElementById('kpi-expected-week').textContent = formatMoneyPair(summary.expected_this_week);
  document.getElementById('kpi-expected-sub').textContent =
    `${summary.overdue_count + summary.due_this_week_count} cuotas pendientes`;

  document.getElementById('kpi-overdue-count').textContent = String(summary.overdue_count);
  document.getElementById('kpi-overdue-amount').textContent = `${formatMoneyPair(summary.overdue_totals)} atrasado`;

  document.getElementById('kpi-collected-week').textContent = formatMoneyPair(summary.collected_this_week);
  document.getElementById('kpi-collected-sub').textContent =
    `${summary.paid_this_week_count} ${summary.paid_this_week_count === 1 ? 'cuota cobrada' : 'cuotas cobradas'}`;

  const wrapUnreminded = document.getElementById('wrap-only-unreminded');
  wrapUnreminded.style.display = state.weeklyTab === 'queue' ? 'inline-flex' : 'none';

  let list = [];
  if (state.weeklyTab === 'queue') list = state.weekly.this_week_queue;
  else if (state.weeklyTab === 'next') list = state.weekly.next_week;
  else if (state.weeklyTab === 'paid') list = state.weekly.paid_this_week;
  else list = state.weekly.all_pending;

  const onlyUnreminded = document.getElementById('filter-only-unreminded').checked;
  if (state.weeklyTab === 'queue' && onlyUnreminded) {
    list = list.filter((i) => !i.reminded_this_week);
  }

  const query = document.getElementById('weekly-search').value.trim().toLowerCase();
  if (query) {
    list = list.filter((i) =>
      [i.client_name, i.client_business_name, i.machine_name, i.client_phone]
        .join(' ')
        .toLowerCase()
        .includes(query)
    );
  }

  const container = document.getElementById('weekly-list');
  if (state.sales.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">✨</div>
        <h3>Todavía no tenés ventas cargadas</h3>
        <p>Cargá tu primera venta de maquinaria en cuotas y cada semana vas a ver acá a quién hay que escribirle para recordarle el pago.</p>
        <div class="empty-actions">
          <button class="btn btn-primary" onclick="openNewSaleModal()">+ Cargar Primera Venta</button>
          <button class="btn btn-secondary" onclick="handleSeedDemo()">✨ Cargar Datos de Ejemplo</button>
        </div>
      </div>
    `;
    return;
  }

  if (list.length === 0) {
    const emptyText =
      state.weeklyTab === 'queue'
        ? '¡Excelente! No quedan recordatorios pendientes para esta semana.'
        : 'No hay cuotas para mostrar en esta solapa.';
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">✅</div>
        <h3>Todo al día</h3>
        <p>${escapeHtml(emptyText)}</p>
      </div>
    `;
    return;
  }

  container.innerHTML = list
    .map((item) => {
      const cardClass =
        item.status === 'paid'
          ? 'is-paid'
          : item.is_overdue
            ? 'is-overdue'
            : item.reminded_this_week
              ? 'is-reminded'
              : 'is-due-week';

      const reminderBadge =
        item.status === 'paid'
          ? `<span class="badge badge-neutral">${escapeHtml(item.payment_method || 'Cobrada')}</span>`
          : item.reminded_this_week
            ? `<span class="badge badge-info">✓ Avisado esta semana</span>`
            : `<span class="badge badge-warning">Sin avisar esta semana</span>`;

      const actionButtons =
        item.status === 'paid'
          ? `<button class="btn btn-secondary btn-sm" onclick="openSaleDetail(${item.sale_id})">Ver venta</button>`
          : `
            <button class="btn btn-whatsapp btn-sm" onclick="openWhatsAppModal(${item.id})">💬 WhatsApp</button>
            <button class="btn btn-success btn-sm" onclick="openPayModal(${item.id})">✓ Cobrar</button>
            <button class="btn btn-secondary btn-sm" onclick="openSaleDetail(${item.sale_id})">Ver venta</button>
          `;

      return `
        <div class="reminder-card ${cardClass}">
          <div>
            <div class="client-main-name">${escapeHtml(item.client_name)}</div>
            ${item.client_business_name ? `<div class="client-business">${escapeHtml(item.client_business_name)}</div>` : ''}
            <div class="client-phone">📱 ${escapeHtml(item.client_phone)}</div>
          </div>
          <div>
            <div class="machine-title">${escapeHtml(item.machine_name)}</div>
            <div class="installment-meta">
              Cuota <strong>${item.installment_number} de ${item.installments_count}</strong> · ${escapeHtml(FREQ_LABELS[item.frequency] || 'Semanal')}
            </div>
            <div class="badges-row">
              ${renderDueLabel(item, today)}
              ${reminderBadge}
            </div>
          </div>
          <div class="amount-block">
            <div class="amount-value">${formatMoney(item.status === 'paid' ? item.paid_amount : item.amount, item.currency)}</div>
            <div class="due-label muted-small">Vto: ${formatDateAR(item.due_date)}</div>
          </div>
          <div class="card-actions">
            ${actionButtons}
          </div>
        </div>
      `;
    })
    .join('');
}

function renderSalesView() {
  const container = document.getElementById('sales-list');
  const query = document.getElementById('sales-search').value.trim().toLowerCase();

  let list = state.sales.filter((s) => {
    const isFinished = Number(s.paid_count) >= Number(s.installments_count);
    if (state.salesFilter === 'active') return !isFinished;
    if (state.salesFilter === 'overdue') return !isFinished && Number(s.overdue_count) > 0;
    if (state.salesFilter === 'finished') return isFinished;
    return true;
  });

  if (query) {
    list = list.filter((s) =>
      [s.client_name, s.client_business_name, s.machine_name, s.machine_brand, s.serial_number]
        .join(' ')
        .toLowerCase()
        .includes(query)
    );
  }

  if (list.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">🧾</div>
        <h3>No hay ventas que coincidan</h3>
        <p>Cargá una nueva venta en cuotas o cambiá los filtros de búsqueda.</p>
        <button class="btn btn-primary" onclick="openNewSaleModal()">+ Cargar Nueva Venta</button>
      </div>
    `;
    return;
  }

  container.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>Fecha</th>
          <th>Cliente / Local</th>
          <th>Máquina</th>
          <th>Plan</th>
          <th>Progreso</th>
          <th>Saldo Restante</th>
          <th>Próximo Vto</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        ${list
          .map((s) => {
            const pct = Math.round((Number(s.paid_count) / Math.max(1, Number(s.installments_count))) * 100);
            const isFinished = Number(s.paid_count) >= Number(s.installments_count);
            const statusBadge = isFinished
              ? `<span class="badge badge-success">Finalizada</span>`
              : Number(s.overdue_count) > 0
                ? `<span class="badge badge-danger">${s.overdue_count} vencida(s)</span>`
                : `<span class="badge badge-info">Al día</span>`;

            return `
              <tr>
                <td>${formatDateAR(s.sale_date)}</td>
                <td>
                  <strong>${escapeHtml(s.client_name)}</strong>
                  ${s.client_business_name ? `<div class="muted-small">${escapeHtml(s.client_business_name)}</div>` : ''}
                </td>
                <td>
                  <strong>${escapeHtml(s.machine_name)}</strong>
                  ${s.machine_brand || s.machine_model ? `<div class="muted-small">${escapeHtml([s.machine_brand, s.machine_model].filter(Boolean).join(' '))}</div>` : ''}
                </td>
                <td>
                  ${formatMoney(s.total_price, s.currency)}
                  <div class="muted-small">${s.installments_count} cuotas (${escapeHtml(FREQ_LABELS[s.frequency] || 'Semanal')})</div>
                </td>
                <td>
                  <div class="progress-mini"><div class="progress-mini-fill" style="width:${pct}%"></div></div>
                  <span>${s.paid_count}/${s.installments_count}</span>
                  <div>${statusBadge}</div>
                </td>
                <td><strong>${formatMoney(s.remaining_amount, s.currency)}</strong></td>
                <td>${s.next_due_date ? formatDateAR(s.next_due_date) : '-'}</td>
                <td>
                  <button class="btn btn-secondary btn-sm" onclick="openSaleDetail(${s.id})">Ver cuotas</button>
                </td>
              </tr>
            `;
          })
          .join('')}
      </tbody>
    </table>
  `;
}

function renderClientsView() {
  const container = document.getElementById('clients-list');
  const query = document.getElementById('clients-search').value.trim().toLowerCase();

  let list = state.clients;
  if (query) {
    list = list.filter((c) =>
      [c.name, c.business_name, c.phone, c.address, c.tax_id].join(' ').toLowerCase().includes(query)
    );
  }

  if (list.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">👥</div>
        <h3>Sin clientes registrados</h3>
        <p>Podés crear un cliente acá o directamente al cargar una nueva venta.</p>
        <button class="btn btn-primary" onclick="openClientModal()">+ Nuevo Cliente</button>
      </div>
    `;
    return;
  }

  container.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>Cliente</th>
          <th>Panadería / Local</th>
          <th>Teléfono / WhatsApp</th>
          <th>Dirección</th>
          <th>Ventas / Cuotas Pendientes</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        ${list
          .map((c) => {
            const waPhone = cleanPhoneForWhatsApp(c.phone);
            return `
              <tr>
                <td><strong>${escapeHtml(c.name)}</strong>${c.tax_id ? `<div class="muted-small">CUIT/DNI: ${escapeHtml(c.tax_id)}</div>` : ''}</td>
                <td>${escapeHtml(c.business_name || '-')}</td>
                <td>${escapeHtml(c.phone)}</td>
                <td>${escapeHtml(c.address || '-')}</td>
                <td>
                  <span>${c.sales_count} venta(s)</span>
                  ${c.pending_installments > 0 ? `<div class="muted-small">${c.pending_installments} cuota(s) pend.</div>` : ''}
                </td>
                <td>
                  <div class="card-actions">
                    ${waPhone ? `<a class="btn btn-whatsapp btn-sm" href="https://wa.me/${waPhone}" target="_blank" rel="noopener">WhatsApp</a>` : ''}
                    <button class="btn btn-secondary btn-sm" onclick="openClientModal(${c.id})">Editar</button>
                    <button class="btn btn-primary btn-sm" onclick="openNewSaleForClient(${c.id})">+ Venta</button>
                  </div>
                </td>
              </tr>
            `;
          })
          .join('')}
      </tbody>
    </table>
  `;
}

const REPAIR_STATUS_ORDER = ['received', 'diagnosing', 'quoted', 'repairing', 'ready', 'delivered'];

const REPAIR_STATUS_BADGE_CLASS = {
  received: 'badge-neutral',
  diagnosing: 'badge-info',
  quoted: 'badge-warning',
  repairing: 'badge-info',
  ready: 'badge-success',
  delivered: 'badge-neutral'
};

function renderRepairGalleryCard(r) {
  const waPhone = cleanPhoneForWhatsApp(r.client_phone);
  const readyMsg = encodeURIComponent(
    `Hola ${r.client_name}, te escribimos de ${state.settings.company_name || 'MAFALU'} para avisarte que tu ${r.machine_name} está ${REPAIR_STATUS_LABELS[r.status]?.toLowerCase() || 'en taller'}.`
  );
  const statusClass = REPAIR_STATUS_BADGE_CLASS[r.status] || 'badge-neutral';

  return `
    <article class="repair-gallery-card status-${escapeHtml(r.status)}">
      <div class="repair-card-top">
        <span class="badge ${statusClass}">${escapeHtml(REPAIR_STATUS_LABELS[r.status] || r.status)}</span>
        <span class="muted-small">Ingreso ${formatDateAR(r.entry_date)}</span>
      </div>

      <div class="repair-card-header">
        <div class="machine-title">${escapeHtml(r.machine_name)}</div>
        <div class="client-business">
          <strong>${escapeHtml(r.client_name)}</strong>${r.client_business_name ? ` · ${escapeHtml(r.client_business_name)}` : ''}
        </div>
        <div class="muted-small">📱 ${escapeHtml(r.client_phone)}</div>
      </div>

      <div class="repair-card-details">
        <div class="repair-detail-row">
          <span class="repair-detail-label">Falla</span>
          <span class="repair-detail-text">${escapeHtml(r.issue_description)}</span>
        </div>
        <div class="repair-detail-row">
          <span class="repair-detail-label">Repuestos</span>
          <span class="repair-detail-text">${r.parts_used ? escapeHtml(r.parts_used) : '<em class="muted-small">Sin repuestos cargados</em>'}</span>
        </div>
        <div class="repair-detail-row">
          <span class="repair-detail-label">Trabajos</span>
          <span class="repair-detail-text">${r.work_done ? escapeHtml(r.work_done) : '<em class="muted-small">Sin trabajos registrados</em>'}</span>
        </div>
      </div>

      <div class="repair-card-footer">
        <div class="repair-cost-row">
          <span class="muted-small">Presupuesto</span>
          <strong>${r.estimated_cost > 0 ? formatMoney(r.estimated_cost, r.currency) : 'A definir'}</strong>
        </div>
        <div class="repair-card-actions">
          <select class="input-select input-select-compact" onchange="updateRepairStatus(${r.id}, this.value)" aria-label="Cambiar estado">
            ${Object.entries(REPAIR_STATUS_LABELS)
              .map(([val, label]) => `<option value="${val}" ${r.status === val ? 'selected' : ''}>${label}</option>`)
              .join('')}
          </select>
          <button class="btn btn-primary btn-sm" onclick="openRepairModal(${r.id})">✏️ Actualizar</button>
          ${waPhone ? `<a class="btn btn-whatsapp btn-sm" href="https://wa.me/${waPhone}?text=${readyMsg}" target="_blank" rel="noopener" title="Avisar por WhatsApp">💬</a>` : ''}
        </div>
      </div>
    </article>
  `;
}

function renderRepairsView() {
  const container = document.getElementById('repairs-list');
  const statusFilter = document.getElementById('repairs-status-filter').value;
  const query = document.getElementById('repairs-search').value.trim().toLowerCase();

  let list = state.repairs.filter((r) => {
    if (statusFilter === 'active') return r.status !== 'delivered';
    if (statusFilter !== 'all') return r.status === statusFilter;
    return true;
  });

  if (query) {
    list = list.filter((r) =>
      [r.machine_name, r.issue_description, r.parts_used, r.work_done, r.client_name, r.client_business_name]
        .join(' ')
        .toLowerCase()
        .includes(query)
    );
  }

  if (list.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">🔧</div>
        <h3>No hay reparaciones en esta vista</h3>
        <p>Registrá los ingresos al taller para hacer seguimiento visual por estado, repuestos y trabajos realizados.</p>
        <button class="btn btn-primary" onclick="openRepairModal()">+ Ingresar Reparación</button>
      </div>
    `;
    return;
  }

  const sectionsHtml = REPAIR_STATUS_ORDER.map((statusKey) => {
    const items = list.filter((r) => r.status === statusKey);
    if (items.length === 0) return '';
    return `
      <section class="repair-status-group">
        <div class="repair-group-header">
          <span class="badge ${REPAIR_STATUS_BADGE_CLASS[statusKey] || 'badge-neutral'}">${escapeHtml(REPAIR_STATUS_LABELS[statusKey])}</span>
          <span class="repair-group-count">${items.length} ${items.length === 1 ? 'máquina' : 'máquinas'}</span>
        </div>
        <div class="repairs-gallery-grid">
          ${items.map(renderRepairGalleryCard).join('')}
        </div>
      </section>
    `;
  }).join('');

  container.innerHTML = sectionsHtml;
}

function renderSettingsView() {
  document.getElementById('set-company-name').value = state.settings.company_name || 'MAFALU';
  document.getElementById('set-currency').value = state.settings.default_currency || 'ARS';
  document.getElementById('set-template').value = state.settings.reminder_template || '';

  const urlsEl = document.getElementById('network-urls-list');
  if (urlsEl) {
    const urls = state.auth.lan_urls && state.auth.lan_urls.length > 0
      ? state.auth.lan_urls
      : [window.location.origin];
    urlsEl.innerHTML = urls
      .map(
        (u) => `
          <div class="network-url-row">
            <code>${escapeHtml(u)}</code>
            <button type="button" class="btn btn-secondary btn-sm" onclick="copyLanUrl('${escapeHtml(u)}')">📋 Copiar</button>
          </div>
        `
      )
      .join('');
  }

  const badge = document.getElementById('auth-status-badge');
  const btnDisable = document.getElementById('btn-auth-disable');
  const btnLogout = document.getElementById('btn-auth-logout');
  const helpText = document.getElementById('auth-help-text');

  if (badge) {
    if (state.auth.auth_enabled) {
      badge.className = 'badge badge-success';
      badge.textContent = '🔒 Clave activa';
    } else {
      badge.className = 'badge badge-neutral';
      badge.textContent = '🔓 Sin clave';
    }
  }
  if (btnDisable) btnDisable.hidden = !state.auth.auth_enabled || state.auth.env_locked;
  if (btnLogout) btnLogout.hidden = !state.auth.auth_enabled;
  if (helpText && state.auth.env_locked) {
    helpText.textContent = 'La clave está protegida mediante variable de entorno MAFALU_PASSWORD en el servidor.';
  }
}

function findInstallmentById(id) {
  if (!state.weekly) return null;
  const pools = [
    ...state.weekly.this_week_queue,
    ...state.weekly.next_week,
    ...state.weekly.all_pending,
    ...state.weekly.paid_this_week
  ];
  return pools.find((i) => i.id === id) || null;
}

window.openWhatsAppModal = async function openWhatsAppModal(instId, explicitItem = null) {
  let item = explicitItem || findInstallmentById(instId);
  if (!item) return;

  state.activeWaItem = item;
  document.getElementById('wa-recipient-info').innerHTML = `
    <strong>${escapeHtml(item.client_name)}</strong>
    ${item.client_business_name ? `(${escapeHtml(item.client_business_name)})` : ''} ·
    📱 <strong>${escapeHtml(item.client_phone)}</strong><br />
    <span class="muted-small">${escapeHtml(item.machine_name)} · Cuota ${item.installment_number}/${item.installments_count} · ${formatMoney(item.amount, item.currency)}</span>
  `;
  document.getElementById('wa-message-text').value = buildReminderMessage(item);
  openModal('modal-whatsapp');
};

window.openPayModal = function openPayModal(instId, explicitItem = null) {
  const item = explicitItem || findInstallmentById(instId);
  if (!item) return;

  state.activePayItem = item;
  document.getElementById('pay-info-box').innerHTML = `
    <strong>${escapeHtml(item.client_name)}</strong> — ${escapeHtml(item.machine_name)}<br />
    Cuota ${item.installment_number}/${item.installments_count} (Vto: ${formatDateAR(item.due_date)})
  `;
  document.getElementById('pay-amount').value = item.amount;
  document.getElementById('pay-date').value = state.weekly?.today || getTodayLocalYMD();
  document.getElementById('pay-notes').value = '';
  openModal('modal-pay');
};

window.openSaleDetail = async function openSaleDetail(saleId) {
  const sale = await api(`/api/sales/${saleId}`);
  state.activeSaleDetailId = sale.id;
  document.getElementById('detail-sale-title').textContent = `${sale.machine_name} — ${sale.client_name}`;

  const paidCount = sale.installments.filter((i) => i.status === 'paid').length;
  const remaining = sale.installments
    .filter((i) => i.status === 'pending')
    .reduce((acc, i) => acc + Number(i.amount), 0);

  document.getElementById('detail-sale-body').innerHTML = `
    <div class="detail-meta-grid">
      <div class="detail-card">
        <h4>Cliente</h4>
        <strong>${escapeHtml(sale.client_name)}</strong>
        ${sale.client_business_name ? `<div>${escapeHtml(sale.client_business_name)}</div>` : ''}
        <div>📱 ${escapeHtml(sale.client_phone)}</div>
        ${sale.client_address ? `<div class="muted-small">${escapeHtml(sale.client_address)}</div>` : ''}
      </div>
      <div class="detail-card">
        <h4>Maquinaria &amp; Plan</h4>
        <strong>${escapeHtml(sale.machine_name)}</strong>
        <div>${escapeHtml(sale.condition)}${sale.machine_brand ? ` · ${escapeHtml(sale.machine_brand)}` : ''}${sale.machine_model ? ` ${escapeHtml(sale.machine_model)}` : ''}</div>
        <div>Total: <strong>${formatMoney(sale.total_price, sale.currency)}</strong> · Seña: ${formatMoney(sale.down_payment, sale.currency)}</div>
        <div>Avance: <strong>${paidCount}/${sale.installments_count} cuotas</strong> · Saldo pendiente: <strong>${formatMoney(remaining, sale.currency)}</strong></div>
      </div>
    </div>
    ${sale.notes ? `<div class="info-banner">📝 ${escapeHtml(sale.notes)}</div>` : ''}
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Cuota</th>
            <th>Vencimiento</th>
            <th>Monto</th>
            <th>Estado</th>
            <th>Recordatorio</th>
            <th>Acciones</th>
          </tr>
        </thead>
        <tbody>
          ${sale.installments
            .map((inst) => {
              const itemForModal = {
                ...inst,
                client_name: sale.client_name,
                client_business_name: sale.client_business_name,
                client_phone: sale.client_phone,
                machine_name: sale.machine_name,
                installments_count: sale.installments_count,
                currency: sale.currency
              };
              const encodedItem = escapeHtml(JSON.stringify(itemForModal));
              return `
                <tr>
                  <td><strong>#${inst.installment_number}</strong></td>
                  <td>
                    <input type="date" value="${inst.due_date}" onchange="rescheduleInstallment(${inst.id}, this.value, ${sale.id})" style="width:auto;padding:4px 6px;font-size:12.5px;" />
                  </td>
                  <td><strong>${formatMoney(inst.amount, sale.currency)}</strong></td>
                  <td>
                    ${
                      inst.status === 'paid'
                        ? `<span class="badge badge-success">Pagada (${formatDateAR(inst.paid_date)})</span><div class="muted-small">${escapeHtml(inst.payment_method)}</div>`
                        : `<span class="badge badge-warning">Pendiente</span>`
                    }
                  </td>
                  <td>
                    ${
                      inst.last_reminder_at
                        ? `<span class="badge badge-info">Enviado (${inst.reminder_count})</span><div class="muted-small">${formatDateAR(inst.last_reminder_at.slice(0, 10))}</div>`
                        : `<span class="muted-small">Sin enviar</span>`
                    }
                  </td>
                  <td>
                    <div class="card-actions">
                      ${
                        inst.status === 'paid'
                          ? `<button class="btn btn-secondary btn-sm" onclick="unpayInstallment(${inst.id}, ${sale.id})">Deshacer</button>`
                          : `
                            <button class="btn btn-whatsapp btn-sm" data-item='${encodedItem}' onclick="openWaFromDetail(this)">💬</button>
                            <button class="btn btn-success btn-sm" data-item='${encodedItem}' onclick="openPayFromDetail(this)">Cobrar</button>
                          `
                      }
                    </div>
                  </td>
                </tr>
              `;
            })
            .join('')}
        </tbody>
      </table>
    </div>
  `;
  openModal('modal-sale-detail');
};

window.openWaFromDetail = function openWaFromDetail(btn) {
  const item = JSON.parse(btn.dataset.item);
  openWhatsAppModal(item.id, item);
};

window.openPayFromDetail = function openPayFromDetail(btn) {
  const item = JSON.parse(btn.dataset.item);
  openPayModal(item.id, item);
};

window.rescheduleInstallment = async function rescheduleInstallment(instId, newDate, saleId) {
  try {
    await api(`/api/installments/${instId}`, {
      method: 'PATCH',
      body: JSON.stringify({ due_date: newDate })
    });
    showToast('Fecha de cuota actualizada', 'success');
    await refreshAll();
    if (state.activeSaleDetailId === saleId) {
      await openSaleDetail(saleId);
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.unpayInstallment = async function unpayInstallment(instId, saleId) {
  try {
    await api(`/api/installments/${instId}/unpay`, { method: 'POST', body: '{}' });
    showToast('Pago revertido a pendiente');
    await refreshAll();
    await openSaleDetail(saleId);
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.openNewSaleModal = function openNewSaleModal(preselectedClientId = null) {
  document.getElementById('form-new-sale').reset();
  const today = state.weekly?.today || getTodayLocalYMD();
  document.getElementById('sale-date').value = today;
  document.getElementById('sale-first-due').value = addDaysYMD(today, 7);
  document.getElementById('sale-currency').value = state.settings.default_currency || 'ARS';
  document.getElementById('sale-count').value = '8';
  document.getElementById('sale-frequency').value = 'weekly';
  document.getElementById('sale-down-payment').value = '0';

  const select = document.getElementById('sale-client-select');
  select.innerHTML =
    state.clients.length > 0
      ? state.clients
          .map(
            (c) =>
              `<option value="${c.id}">${escapeHtml(c.name)}${c.business_name ? ` (${escapeHtml(c.business_name)})` : ''}</option>`
          )
          .join('')
      : '<option value="">No hay clientes cargados aún</option>';

  if (preselectedClientId && state.clients.some((c) => c.id === preselectedClientId)) {
    setSaleClientMode('existing');
    select.value = String(preselectedClientId);
  } else {
    setSaleClientMode('new');
  }

  updateSalePreview();
  openModal('modal-new-sale');
};

window.openNewSaleForClient = function openNewSaleForClient(clientId) {
  openNewSaleModal(clientId);
};

function setSaleClientMode(mode) {
  state.saleClientMode = mode;
  document.querySelectorAll('[data-client-mode]').forEach((b) => {
    b.classList.toggle('active', b.dataset.clientMode === mode);
  });
  document.getElementById('sale-new-client-wrap').hidden = mode !== 'new';
  document.getElementById('sale-existing-client-wrap').hidden = mode !== 'existing';
}

function updateSalePreview() {
  const total = Number(document.getElementById('sale-total').value) || 0;
  const down = Number(document.getElementById('sale-down-payment').value) || 0;
  const financed = Math.max(0, total - down);
  const count = Math.max(1, parseInt(document.getElementById('sale-count').value, 10) || 1);
  const freq = document.getElementById('sale-frequency').value;
  const currency = document.getElementById('sale-currency').value;
  const firstDue = document.getElementById('sale-first-due').value || getTodayLocalYMD();

  document.getElementById('prev-financed').textContent = formatMoney(financed, currency);
  const perInst = count > 0 ? financed / count : 0;
  document.getElementById('prev-per-installment').textContent = formatMoney(perInst, currency);

  const list = document.getElementById('prev-schedule-list');
  if (financed <= 0) {
    list.innerHTML = '<div class="muted-small">Ingresá el precio total para ver las fechas de cada cuota.</div>';
    return;
  }

  const base = Math.floor((financed / count) * 100) / 100;
  let acc = 0;
  const rows = [];
  for (let i = 1; i <= count; i++) {
    let d = firstDue;
    if (freq === 'weekly') d = addDaysYMD(firstDue, (i - 1) * 7);
    else if (freq === 'biweekly') d = addDaysYMD(firstDue, (i - 1) * 14);
    else d = addMonthsYMD(firstDue, i - 1);

    let amt = base;
    if (i === count) amt = Math.round((financed - acc) * 100) / 100;
    else acc += amt;

    rows.push(`
      <div class="preview-row">
        <span>Cuota ${i}/${count} · <strong>${formatDateAR(d)}</strong></span>
        <strong>${formatMoney(amt, currency)}</strong>
      </div>
    `);
  }
  list.innerHTML = rows.join('');
}

window.openClientModal = function openClientModal(clientId = null) {
  const form = document.getElementById('form-client');
  form.reset();
  document.getElementById('client-id').value = clientId ? String(clientId) : '';
  document.getElementById('modal-client-title').textContent = clientId ? 'Editar Cliente' : 'Nuevo Cliente';

  if (clientId) {
    const c = state.clients.find((x) => x.id === clientId);
    if (c) {
      document.getElementById('client-name').value = c.name || '';
      document.getElementById('client-business').value = c.business_name || '';
      document.getElementById('client-phone').value = c.phone || '';
      document.getElementById('client-tax').value = c.tax_id || '';
      document.getElementById('client-address').value = c.address || '';
      document.getElementById('client-notes').value = c.notes || '';
    }
  }
  openModal('modal-client');
};

window.openRepairModal = function openRepairModal(repairId = null) {
  if (state.clients.length === 0) {
    showToast('Primero cargá un cliente en la pestaña Clientes.', 'error');
    switchView('clients');
    openClientModal();
    return;
  }
  const form = document.getElementById('form-repair');
  form.reset();
  document.getElementById('repair-client-select').innerHTML = state.clients
    .map(
      (c) =>
        `<option value="${c.id}">${escapeHtml(c.name)}${c.business_name ? ` (${escapeHtml(c.business_name)})` : ''}</option>`
    )
    .join('');

  const extraActions = document.getElementById('repair-edit-extra-actions');

  if (repairId) {
    const r = state.repairs.find((x) => x.id === repairId);
    if (!r) return;
    document.getElementById('modal-repair-title').textContent = `Taller · ${r.machine_name}`;
    document.getElementById('btn-repair-submit').textContent = 'Guardar Cambios';
    document.getElementById('repair-id').value = String(r.id);
    document.getElementById('repair-client-select').value = String(r.client_id);
    document.getElementById('repair-client-select').disabled = true;
    document.getElementById('repair-status').value = r.status || 'received';
    document.getElementById('repair-machine').value = r.machine_name || '';
    document.getElementById('repair-date').value = r.entry_date || getTodayLocalYMD();
    document.getElementById('repair-issue').value = r.issue_description || '';
    document.getElementById('repair-parts').value = r.parts_used || '';
    document.getElementById('repair-work').value = r.work_done || '';
    document.getElementById('repair-cost').value = r.estimated_cost ?? 0;
    document.getElementById('repair-notes').value = r.notes || '';

    extraActions.hidden = false;
    const waPhone = cleanPhoneForWhatsApp(r.client_phone);
    const waBtn = document.getElementById('btn-repair-wa-modal');
    if (waPhone) {
      const msg = encodeURIComponent(
        `Hola ${r.client_name}, te escribimos de ${state.settings.company_name || 'MAFALU'} por tu ${r.machine_name}. Estado actual: ${REPAIR_STATUS_LABELS[r.status] || r.status}.`
      );
      waBtn.href = `https://wa.me/${waPhone}?text=${msg}`;
      waBtn.hidden = false;
    } else {
      waBtn.hidden = true;
    }
  } else {
    document.getElementById('modal-repair-title').textContent = 'Ingresar Reparación / Service';
    document.getElementById('btn-repair-submit').textContent = 'Guardar Reparación';
    document.getElementById('repair-id').value = '';
    document.getElementById('repair-client-select').disabled = false;
    document.getElementById('repair-status').value = 'received';
    document.getElementById('repair-date').value = state.weekly?.today || getTodayLocalYMD();
    extraActions.hidden = true;
  }

  openModal('modal-repair');
};

window.updateRepairStatus = async function updateRepairStatus(repairId, status) {
  try {
    await api(`/api/repairs/${repairId}`, {
      method: 'PATCH',
      body: JSON.stringify({ status })
    });
    showToast('Estado de reparación actualizado', 'success');
    await refreshAll();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.deleteRepair = async function deleteRepair(repairId) {
  if (!confirm('¿Eliminar este registro de reparación?')) return;
  try {
    await api(`/api/repairs/${repairId}`, { method: 'DELETE' });
    showToast('Reparación eliminada');
    await refreshAll();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

function renderExpensesView() {
  const data = state.expensesData;
  if (!data) return;
  const { expenses, summary, today } = data;

  document.getElementById('exp-kpi-pending').textContent = formatMoneyPair(summary.pending_totals);
  document.getElementById('exp-kpi-pending-sub').textContent =
    `${summary.pending_count} ${summary.pending_count === 1 ? 'gasto pendiente' : 'gastos pendientes'}`;

  document.getElementById('exp-kpi-soon').textContent = formatMoneyPair(summary.due_soon_totals);
  document.getElementById('exp-kpi-soon-sub').textContent =
    `${summary.due_soon_count} ${summary.due_soon_count === 1 ? 'vencido o próximo' : 'vencidos o próximos'}`;

  document.getElementById('exp-kpi-month').textContent = formatMoneyPair(summary.paid_this_month_totals);
  document.getElementById('exp-kpi-month-sub').textContent =
    `${summary.paid_this_month_count} ${summary.paid_this_month_count === 1 ? 'pago realizado' : 'pagos realizados'}`;

  // Category Breakdown ("Resumen Gastos")
  const breakdownEl = document.getElementById('expenses-breakdown');
  if (summary.by_category.length === 0) {
    breakdownEl.innerHTML = `<div class="muted-small">Cargá gastos para ver en qué categorías se va el dinero.</div>`;
  } else {
    const maxArs = Math.max(1, ...summary.by_category.map((c) => c.total_ars));
    const totalAllArs = summary.by_category.reduce((acc, c) => acc + c.total_ars, 0);
    breakdownEl.innerHTML = summary.by_category
      .map((c) => {
        const pct = totalAllArs > 0 ? Math.round((c.total_ars / totalAllArs) * 100) : 0;
        const barWidth = Math.max(6, Math.round((c.total_ars / maxArs) * 100));
        return `
          <div class="breakdown-item">
            <div class="breakdown-top">
              <strong>${escapeHtml(c.category)}</strong>
              <span class="breakdown-amount">${formatMoneyPair({ ARS: c.total_ars, USD: c.total_usd })}</span>
            </div>
            <div class="breakdown-bar-bg">
              <div class="breakdown-bar-fill" style="width:${barWidth}%"></div>
            </div>
            <div class="breakdown-meta muted-small">
              <span>${c.count} ${c.count === 1 ? 'movimiento' : 'movimientos'}${totalAllArs > 0 ? ` · ${pct}%` : ''}</span>
              ${c.pending_ars > 0 || c.pending_usd > 0 ? `<span class="text-danger">Pend: ${formatMoneyPair({ ARS: c.pending_ars, USD: c.pending_usd })}</span>` : '<span>Todo pago</span>'}
            </div>
          </div>
        `;
      })
      .join('');
  }

  // Filter & render expenses table
  const catFilter = document.getElementById('expenses-category-filter').value;
  const query = document.getElementById('expenses-search').value.trim().toLowerCase();

  let list = expenses.filter((e) => {
    if (state.expensesFilter === 'pending') return e.status === 'pending';
    if (state.expensesFilter === 'soon') return e.is_due_soon;
    if (state.expensesFilter === 'paid') return e.status === 'paid';
    return true;
  });

  if (catFilter !== 'all') {
    list = list.filter((e) => e.category === catFilter);
  }

  if (query) {
    list = list.filter((e) =>
      [e.description, e.supplier, e.category, e.notes].join(' ').toLowerCase().includes(query)
    );
  }

  const listEl = document.getElementById('expenses-list');
  if (list.length === 0) {
    listEl.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">💸</div>
        <h3>No hay gastos en esta vista</h3>
        <p>Cargá tus gastos, servicios, compras de repuestos o deudas para llevar el control.</p>
        <button class="btn btn-primary" onclick="openExpenseModal()">+ Nuevo Gasto</button>
      </div>
    `;
    return;
  }

  listEl.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>Concepto / Proveedor</th>
          <th>Categoría</th>
          <th>Vencimiento / Pago</th>
          <th>Estado</th>
          <th>Monto</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        ${list
          .map((e) => `
            <tr>
              <td>
                <strong>${escapeHtml(e.description)}</strong>
                ${e.supplier ? `<div class="muted-small">${escapeHtml(e.supplier)}</div>` : ''}
                ${e.notes ? `<div class="muted-small">${escapeHtml(e.notes)}</div>` : ''}
              </td>
              <td><span class="badge badge-neutral">${escapeHtml(e.category)}</span></td>
              <td>
                ${formatDateAR(e.due_date)}
                ${e.expense_date !== e.due_date ? `<div class="muted-small">Cargado: ${formatDateShort(e.expense_date)}</div>` : ''}
              </td>
              <td>
                ${renderExpenseDueBadge(e, today)}
                ${e.status === 'paid' && e.payment_method ? `<div class="muted-small">${escapeHtml(e.payment_method)}</div>` : ''}
              </td>
              <td><strong>${formatMoney(e.amount, e.currency)}</strong></td>
              <td>
                <div class="card-actions">
                  ${
                    e.status === 'pending'
                      ? `<button class="btn btn-success btn-sm" onclick="payExpenseQuick(${e.id})">✓ Pagar</button>`
                      : `<button class="btn btn-secondary btn-sm" onclick="unpayExpense(${e.id})">Pendiente</button>`
                  }
                  <button class="btn btn-secondary btn-sm" onclick="openExpenseModal(${e.id})">Editar</button>
                </div>
              </td>
            </tr>
          `)
          .join('')}
      </tbody>
    </table>
  `;
}

window.openExpenseModal = function openExpenseModal(expId = null) {
  const form = document.getElementById('form-expense');
  form.reset();
  const extra = document.getElementById('exp-edit-extra');

  if (expId && state.expensesData) {
    const exp = state.expensesData.expenses.find((x) => x.id === expId);
    if (!exp) return;
    document.getElementById('modal-expense-title').textContent = 'Editar Gasto / Deuda';
    document.getElementById('btn-exp-submit').textContent = 'Guardar Cambios';
    document.getElementById('exp-id').value = String(exp.id);
    document.getElementById('exp-description').value = exp.description || '';
    document.getElementById('exp-category').value = exp.category || 'Otros';
    document.getElementById('exp-amount').value = exp.amount ?? '';
    document.getElementById('exp-supplier').value = exp.supplier || '';
    document.getElementById('exp-status').value = exp.status || 'pending';
    document.getElementById('exp-due-date').value = exp.due_date || '';
    document.getElementById('exp-method').value = exp.payment_method || 'Transferencia';
    extra.hidden = false;
  } else {
    document.getElementById('modal-expense-title').textContent = 'Nuevo Gasto / Deuda';
    document.getElementById('btn-exp-submit').textContent = 'Guardar Gasto';
    document.getElementById('exp-id').value = '';
    document.getElementById('exp-status').value = 'pending';
    document.getElementById('exp-due-date').value = '';
    extra.hidden = true;
  }
  openModal('modal-expense');
};

window.payExpenseQuick = async function payExpenseQuick(expId) {
  try {
    await api(`/api/expenses/${expId}/pay`, {
      method: 'POST',
      body: JSON.stringify({ paid_date: state.weekly?.today || getTodayLocalYMD() })
    });
    showToast('Gasto marcado como pagado', 'success');
    await refreshAll();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.unpayExpense = async function unpayExpense(expId) {
  try {
    await api(`/api/expenses/${expId}/unpay`, { method: 'POST', body: '{}' });
    showToast('Gasto pasado a pendiente');
    await refreshAll();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.deleteExpense = async function deleteExpense(expId) {
  if (!confirm('¿Eliminar este gasto?')) return;
  try {
    await api(`/api/expenses/${expId}`, { method: 'DELETE' });
    showToast('Gasto eliminado');
    await refreshAll();
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.handleSeedDemo = async function handleSeedDemo() {
  try {
    const res = await api('/api/demo', { method: 'POST', body: '{}' });
    if (res.seeded) {
      showToast('Datos de ejemplo cargados', 'success');
      await refreshAll();
    } else {
      showToast(res.message || 'Ya hay datos cargados');
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
};

function setupEvents() {
  // Navigation
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  // New Sale & New Expense & Quick Nav Buttons
  document.getElementById('btn-new-sale-top').addEventListener('click', () => openNewSaleModal());
  document.getElementById('btn-new-expense-top').addEventListener('click', () => openExpenseModal());
  document.getElementById('btn-home-goto-weekly').addEventListener('click', () => switchView('weekly'));
  document.getElementById('btn-home-goto-expenses').addEventListener('click', () => switchView('expenses'));
  document.getElementById('btn-home-goto-repairs').addEventListener('click', () => switchView('repairs'));
  document.getElementById('btn-new-client').addEventListener('click', () => openClientModal());
  document.getElementById('btn-new-repair').addEventListener('click', () => openRepairModal());
  document.getElementById('btn-exp-delete-modal').addEventListener('click', async () => {
    const id = Number(document.getElementById('exp-id').value);
    if (!id) return;
    await deleteExpense(id);
    closeAllModals();
  });
  document.getElementById('btn-repair-delete-modal').addEventListener('click', async () => {
    const id = Number(document.getElementById('repair-id').value);
    if (!id) return;
    await deleteRepair(id);
    closeAllModals();
  });

  // Auto-refresh silently when returning to the tab/window
  window.addEventListener('focus', () => {
    refreshAll().catch(() => {});
  });

  // Weekly subtabs & filters
  document.querySelectorAll('[data-weekly-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.weeklyTab = btn.dataset.weeklyTab;
      document.querySelectorAll('[data-weekly-tab]').forEach((b) => b.classList.toggle('active', b === btn));
      renderWeeklyView();
    });
  });
  document.getElementById('filter-only-unreminded').addEventListener('change', renderWeeklyView);
  document.getElementById('weekly-search').addEventListener('input', renderWeeklyView);

  // Sales filters
  document.querySelectorAll('[data-sales-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.salesFilter = btn.dataset.salesFilter;
      document.querySelectorAll('[data-sales-filter]').forEach((b) => b.classList.toggle('active', b === btn));
      renderSalesView();
    });
  });
  document.getElementById('sales-search').addEventListener('input', renderSalesView);
  document.getElementById('clients-search').addEventListener('input', renderClientsView);
  document.getElementById('repairs-status-filter').addEventListener('change', renderRepairsView);
  document.getElementById('repairs-search').addEventListener('input', renderRepairsView);

  // Expenses filters
  document.querySelectorAll('[data-exp-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.expensesFilter = btn.dataset.expFilter;
      document.querySelectorAll('[data-exp-filter]').forEach((b) => b.classList.toggle('active', b === btn));
      renderExpensesView();
    });
  });
  document.getElementById('expenses-category-filter').addEventListener('change', renderExpensesView);
  document.getElementById('expenses-search').addEventListener('input', renderExpensesView);

  // Modal close buttons & backdrop click
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn));
  });
  document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) backdrop.hidden = true;
    });
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeAllModals();
  });

  // Sale wizard client toggle & machine chips
  document.querySelectorAll('[data-client-mode]').forEach((btn) => {
    btn.addEventListener('click', () => setSaleClientMode(btn.dataset.clientMode));
  });
  document.querySelectorAll('#machine-quick-chips .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      document.getElementById('sale-machine-name').value = chip.dataset.machine;
    });
  });

  ['sale-total', 'sale-down-payment', 'sale-count', 'sale-frequency', 'sale-currency', 'sale-first-due'].forEach((id) => {
    document.getElementById(id).addEventListener('input', updateSalePreview);
    document.getElementById(id).addEventListener('change', updateSalePreview);
  });

  // Submit New Sale
  document.getElementById('form-new-sale').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const payload = {
        machine_name: document.getElementById('sale-machine-name').value.trim(),
        machine_brand: document.getElementById('sale-brand').value.trim(),
        machine_model: document.getElementById('sale-model').value.trim(),
        condition: document.getElementById('sale-condition').value,
        sale_date: document.getElementById('sale-date').value,
        currency: document.getElementById('sale-currency').value,
        total_price: Number(document.getElementById('sale-total').value),
        down_payment: Number(document.getElementById('sale-down-payment').value) || 0,
        installments_count: Number(document.getElementById('sale-count').value),
        frequency: document.getElementById('sale-frequency').value,
        first_due_date: document.getElementById('sale-first-due').value,
        notes: document.getElementById('sale-notes').value.trim()
      };

      if (state.saleClientMode === 'existing') {
        const cid = Number(document.getElementById('sale-client-select').value);
        if (!cid) throw new Error('Seleccioná un cliente existente o cambiá a Nuevo cliente.');
        payload.client_id = cid;
      } else {
        payload.client = {
          name: document.getElementById('sale-client-name').value.trim(),
          business_name: document.getElementById('sale-client-business').value.trim(),
          phone: document.getElementById('sale-client-phone').value.trim(),
          address: document.getElementById('sale-client-address').value.trim()
        };
      }

      await api('/api/sales', { method: 'POST', body: JSON.stringify(payload) });
      closeAllModals();
      showToast('Venta cargada y cuotas generadas', 'success');
      await refreshAll();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // WhatsApp Copy & Open
  document.getElementById('btn-wa-copy').addEventListener('click', async () => {
    if (!state.activeWaItem) return;
    const text = document.getElementById('wa-message-text').value;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Fallback ignored if clipboard blocked
    }
    await api(`/api/installments/${state.activeWaItem.id}/remind`, { method: 'POST', body: '{}' });
    closeAllModals();
    showToast('Mensaje copiado y cuota marcada como avisada', 'success');
    await refreshAll();
    if (state.activeSaleDetailId) {
      const detailVisible = !document.getElementById('modal-sale-detail').hidden;
      if (detailVisible) await openSaleDetail(state.activeSaleDetailId);
    }
  });

  document.getElementById('btn-wa-open').addEventListener('click', async () => {
    if (!state.activeWaItem) return;
    const phone = cleanPhoneForWhatsApp(state.activeWaItem.client_phone);
    if (!phone) {
      showToast('El teléfono del cliente no tiene dígitos válidos.', 'error');
      return;
    }
    const text = encodeURIComponent(document.getElementById('wa-message-text').value);
    window.open(`https://wa.me/${phone}?text=${text}`, '_blank', 'noopener');
    await api(`/api/installments/${state.activeWaItem.id}/remind`, { method: 'POST', body: '{}' });
    closeAllModals();
    showToast('WhatsApp abierto y recordatorio registrado', 'success');
    await refreshAll();
  });

  // Pay form
  document.getElementById('form-pay').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.activePayItem) return;
    try {
      await api(`/api/installments/${state.activePayItem.id}/pay`, {
        method: 'POST',
        body: JSON.stringify({
          paid_amount: Number(document.getElementById('pay-amount').value),
          paid_date: document.getElementById('pay-date').value,
          payment_method: document.getElementById('pay-method').value,
          payment_notes: document.getElementById('pay-notes').value.trim()
        })
      });
      const detailWasOpen = state.activeSaleDetailId && !document.getElementById('modal-sale-detail').hidden;
      document.getElementById('modal-pay').hidden = true;
      showToast('Pago registrado correctamente', 'success');
      await refreshAll();
      if (detailWasOpen) {
        await openSaleDetail(state.activeSaleDetailId);
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Delete sale
  document.getElementById('btn-delete-sale').addEventListener('click', async () => {
    if (!state.activeSaleDetailId) return;
    if (!confirm('¿Seguro que querés eliminar esta venta y todas sus cuotas? Esta acción no se puede deshacer.')) return;
    try {
      await api(`/api/sales/${state.activeSaleDetailId}`, { method: 'DELETE' });
      state.activeSaleDetailId = null;
      closeAllModals();
      showToast('Venta eliminada');
      await refreshAll();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Client form
  document.getElementById('form-client').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('client-id').value;
    const payload = {
      name: document.getElementById('client-name').value.trim(),
      business_name: document.getElementById('client-business').value.trim(),
      phone: document.getElementById('client-phone').value.trim(),
      tax_id: document.getElementById('client-tax').value.trim(),
      address: document.getElementById('client-address').value.trim(),
      notes: document.getElementById('client-notes').value.trim()
    };
    try {
      if (id) {
        await api(`/api/clients/${id}`, { method: 'PATCH', body: JSON.stringify(payload) });
        showToast('Cliente actualizado', 'success');
      } else {
        await api('/api/clients', { method: 'POST', body: JSON.stringify(payload) });
        showToast('Cliente creado', 'success');
      }
      closeAllModals();
      await refreshAll();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Repair form (create & live update)
  document.getElementById('form-repair').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = Number(document.getElementById('repair-id').value);
    const payload = {
      machine_name: document.getElementById('repair-machine').value.trim(),
      status: document.getElementById('repair-status').value,
      issue_description: document.getElementById('repair-issue').value.trim(),
      parts_used: document.getElementById('repair-parts').value.trim(),
      work_done: document.getElementById('repair-work').value.trim(),
      estimated_cost: Number(document.getElementById('repair-cost').value) || 0,
      entry_date: document.getElementById('repair-date').value,
      notes: document.getElementById('repair-notes').value.trim(),
      currency: state.settings.default_currency || 'ARS'
    };

    try {
      if (id) {
        await api(`/api/repairs/${id}`, { method: 'PATCH', body: JSON.stringify(payload) });
        showToast('Reparación actualizada', 'success');
      } else {
        payload.client_id = Number(document.getElementById('repair-client-select').value);
        await api('/api/repairs', { method: 'POST', body: JSON.stringify(payload) });
        showToast('Reparación ingresada', 'success');
      }
      closeAllModals();
      await refreshAll();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Expense form
  document.getElementById('form-expense').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = Number(document.getElementById('exp-id').value);
    const today = state.weekly?.today || getTodayLocalYMD();
    const dueInput = document.getElementById('exp-due-date').value;
    const existing = id && state.expensesData ? state.expensesData.expenses.find((x) => x.id === id) : null;

    const payload = {
      description: document.getElementById('exp-description').value.trim(),
      category: document.getElementById('exp-category').value,
      currency: 'ARS',
      amount: Number(document.getElementById('exp-amount').value),
      supplier: document.getElementById('exp-supplier').value.trim(),
      status: document.getElementById('exp-status').value,
      expense_date: existing ? existing.expense_date : today,
      due_date: dueInput || (existing ? existing.expense_date : today),
      payment_method: document.getElementById('exp-method').value
    };

    try {
      if (id) {
        await api(`/api/expenses/${id}`, { method: 'PATCH', body: JSON.stringify(payload) });
        showToast('Gasto actualizado', 'success');
      } else {
        await api('/api/expenses', { method: 'POST', body: JSON.stringify(payload) });
        showToast('Gasto guardado', 'success');
      }
      closeAllModals();
      await refreshAll();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Settings
  document.querySelectorAll('#template-chips .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const ta = document.getElementById('set-template');
      ta.value += (ta.value.endsWith(' ') ? '' : ' ') + chip.dataset.var;
      ta.focus();
    });
  });

  document.getElementById('settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({
          company_name: document.getElementById('set-company-name').value.trim(),
          default_currency: document.getElementById('set-currency').value,
          reminder_template: document.getElementById('set-template').value
        })
      });
      showToast('Configuración guardada', 'success');
      await refreshAll();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('btn-export-data').addEventListener('click', async () => {
    try {
      const data = await api('/api/export');
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `respaldo-mafalu-${getTodayLocalYMD()}.json`;
      a.click();
      URL.revokeObjectURL(url);
      showToast('Respaldo descargado', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  const importFileInput = document.getElementById('import-file-input');
  document.getElementById('btn-import-data').addEventListener('click', () => {
    importFileInput.value = '';
    importFileInput.click();
  });
  importFileInput.addEventListener('change', async () => {
    const file = importFileInput.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (!confirm('¿Restaurar este respaldo? Reemplazará los datos actuales en esta base por los del archivo JSON.')) {
        return;
      }
      const res = await api('/api/import', {
        method: 'POST',
        body: JSON.stringify(parsed)
      });
      showToast(`Respaldo importado (${res.counts?.sales || 0} ventas, ${res.counts?.clients || 0} clientes)`, 'success');
      await refreshAll();
    } catch (err) {
      showToast(err.message || 'No se pudo leer el archivo JSON.', 'error');
    }
  });

  document.getElementById('btn-seed-demo').addEventListener('click', handleSeedDemo);

  // Auth login & password configuration
  document.getElementById('form-login').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('login-error');
    errEl.hidden = true;
    try {
      await api('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          password: document.getElementById('login-password').value,
          remember: document.getElementById('login-remember').checked
        })
      });
      showAuthOverlay(false);
      await refreshAll();
      connectLiveSync();
      showToast('Sesión iniciada', 'success');
    } catch (err) {
      errEl.textContent = err.message || 'Clave incorrecta.';
      errEl.hidden = false;
    }
  });

  document.getElementById('form-auth-password').addEventListener('submit', async (e) => {
    e.preventDefault();
    const pwd = document.getElementById('set-auth-password').value;
    try {
      await api('/api/auth/password', {
        method: 'PUT',
        body: JSON.stringify({ enabled: true, password: pwd })
      });
      document.getElementById('set-auth-password').value = '';
      showToast('Clave de acceso activada', 'success');
      await refreshAll();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('btn-auth-disable').addEventListener('click', async () => {
    if (!confirm('¿Quitar la clave de acceso y permitir ingreso directo en la red local?')) return;
    try {
      await api('/api/auth/password', {
        method: 'PUT',
        body: JSON.stringify({ enabled: false })
      });
      showToast('Clave de acceso desactivada');
      await refreshAll();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('btn-auth-logout').addEventListener('click', async () => {
    try {
      await api('/api/auth/logout', { method: 'POST', body: '{}' });
      disconnectLiveSync();
      showAuthOverlay(true);
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Liquid Glass specular highlight tracking on cards
  document.addEventListener('pointermove', (e) => {
    const card = e.target.closest('.kpi-card, .reminder-card, .repair-gallery-card, .home-row');
    if (!card) return;
    const rect = card.getBoundingClientRect();
    card.style.setProperty('--mx', `${e.clientX - rect.left}px`);
    card.style.setProperty('--my', `${e.clientY - rect.top}px`);
  });
}

async function initApp() {
  setupEvents();
  switchView(state.view);
  try {
    const status = await api('/api/auth/status');
    state.auth = status;
    if (status.auth_enabled && !status.authenticated) {
      showAuthOverlay(true);
      return;
    }
    showAuthOverlay(false);
    await refreshAll();
    connectLiveSync();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

document.addEventListener('DOMContentLoaded', () => {
  initApp();
});
