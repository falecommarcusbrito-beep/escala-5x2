// Escala 5x2 — servidor sem dependências (Node 18+)
// Empresa e funcionário com login próprio. IA (Gemini) por trás, opcional via GEMINI_API_KEY.
// Sem chave, o motor interno monta a escala pelas regras da EC 141/2026.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DB_FILE = path.join(__dirname, 'db.json');
const PUBLIC = path.join(__dirname, 'public');
const GEMINI_KEY = process.env.GEMINI_API_KEY || '';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash-lite';

// ---------- banco simples ----------
let db = { companies: [], employees: [], schedules: [], notifications: [] };
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch (e) {}
function save() { fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2)); }
const id = () => crypto.randomUUID();
const hash = (s) => crypto.createHash('sha256').update('escala5x2:' + s).digest('hex');
const token = () => crypto.randomBytes(24).toString('hex');
const sessions = new Map(); // token -> {role, id}

// ---------- util ----------
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve) => {
    let d = '';
    req.on('data', (c) => { d += c; if (d.length > 2e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch (e) { resolve({}); } });
  });
}
function auth(req) {
  const t = (req.headers.authorization || '').replace('Bearer ', '');
  return sessions.get(t) || null;
}
const esc = (s) => String(s || '').replace(/[<>&"]/g, '');
function notify(role, userId, title, body) {
  db.notifications.push({ id: id(), role, userId, title, body, read: false, at: new Date().toISOString() });
}
function brandOf(company) {
  return { name: company.name, color: company.color || '#1d6fd1', logo: company.logo || null };
}
// ---------- plano: teste grátis 14 dias, depois R$ 7,90/funcionário/mês ----------
const PRICE_PER_EMPLOYEE = 7.90;
const TRIAL_DAYS = 14;
const MP_TOKEN = process.env.MP_ACCESS_TOKEN || '';
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
function planOf(company) {
  const teamSize = db.employees.filter((e) => e.companyId === company.id).length;
  const now = Date.now();
  const trialEnds = new Date(company.createdAt).getTime() + TRIAL_DAYS * 864e5;
  const paidUntil = company.paidUntil ? new Date(company.paidUntil).getTime() : 0;
  const status = paidUntil > now ? 'active' : (trialEnds > now ? 'trial' : 'expired');
  return {
    status, trialEndsAt: new Date(trialEnds).toISOString(),
    paidUntil: company.paidUntil || null,
    teamSize, pricePerEmployee: PRICE_PER_EMPLOYEE,
    monthlyTotal: Math.round(Math.max(teamSize, 1) * PRICE_PER_EMPLOYEE * 100) / 100,
    paymentsReady: !!MP_TOKEN,
  };
}

// ---------- motor de escala (regras EC 141/2026) ----------
// Gera escala respeitando: 2 folgas/semana, máx. 42h/semana (8h24/dia em 5 dias),
// rodízio de folgas e domingos com base no histórico, cobertura mínima por turno.
function buildSchedule({ employees, startDate, days, shifts, coverage, history }) {
  // shifts: [{name:'Manhã', start:'08:00', end:'16:24'}]
  // coverage: { 'Manhã': 3, 'Tarde': 2 } pessoas por dia em cada turno
  // history: { employeeId: { sundaysWorked, weekendsOff, hoursLastPeriod } }
  const result = {}; // empId -> [{date, shift|null(folga)}]
  const stats = {};
  employees.forEach((e) => {
    result[e.id] = [];
    const h = (history && history[e.id]) || {};
    stats[e.id] = {
      sundaysWorked: h.sundaysWorked || 0,
      weekendsOff: h.weekendsOff || 0,
      hours: 0, daysWorked: 0, daysOff: 0, overtime: 0,
      consecutive: 0, weekHours: 0, weekOff: 0,
    };
  });
  const shiftHours = (s) => {
    const [h1, m1] = s.start.split(':').map(Number);
    const [h2, m2] = s.end.split(':').map(Number);
    let h = (h2 + m2 / 60) - (h1 + m1 / 60);
    if (h <= 0) h += 24;
    return Math.round(h * 100) / 100;
  };
  const start = new Date(startDate + 'T12:00:00');
  for (let d = 0; d < days; d++) {
    const date = new Date(start); date.setDate(start.getDate() + d);
    const iso = date.toISOString().slice(0, 10);
    const dow = date.getDay(); // 0 dom
    const isWeekend = dow === 0 || dow === 6;
    // nova semana (segunda): zera contadores semanais
    if (dow === 1 && d > 0) employees.forEach((e) => { stats[e.id].weekHours = 0; stats[e.id].weekOff = 0; });
    const assigned = new Set();
    // rodízio: desloca a ordem a cada dia para as folgas girarem pela equipe
    const rotated = employees.map((_, i) => employees[(i + d) % employees.length]);
    // ordena por justiça: quem trabalhou mais domingos e teve menos folga de fim de semana folga primeiro no fim de semana
    const sorted = [...rotated].sort((a, b) => {
      const sa = stats[a.id], sb = stats[b.id];
      if (isWeekend) return (sb.sundaysWorked - sb.weekendsOff) - (sa.sundaysWorked - sa.weekendsOff) || sa.hours - sb.hours;
      return sa.hours - sb.hours;
    });
    for (const shift of shifts) {
      const need = Math.max(0, (coverage && coverage[shift.name]) || 0);
      let filled = 0;
      for (const e of sorted) {
        if (filled >= need) break;
        if (assigned.has(e.id)) continue;
        const st = stats[e.id];
        const hrs = shiftHours(shift);
        // regras duras: máx 5 dias seguidos, máx 42h/semana, precisa de 2 folgas na semana
        if (st.consecutive >= 5) continue;
        if (st.weekHours + hrs > 42.01) continue;
        const daysLeftInWeek = 7 - ((dow + 6) % 7) - 1;
        if (st.weekOff + daysLeftInWeek < 2 && days >= 7) continue; // garante 2 folgas
        assigned.add(e.id);
        result[e.id].push({ date: iso, shift: shift.name, start: shift.start, end: shift.end, hours: hrs });
        st.hours += hrs; st.weekHours += hrs; st.daysWorked++; st.consecutive++;
        if (dow === 0) st.sundaysWorked++;
        filled++;
      }
    }
    // quem não foi escalado folga
    for (const e of employees) {
      if (!assigned.has(e.id)) {
        result[e.id].push({ date: iso, shift: null, hours: 0 });
        const st = stats[e.id];
        st.daysOff++; st.weekOff++; st.consecutive = 0;
        if (isWeekend) st.weekendsOff++;
      }
    }
  }
  // horas extras: acima de 42h/semana proporcional ao período
  const weeks = days / 7;
  employees.forEach((e) => {
    const st = stats[e.id];
    st.hours = Math.round(st.hours * 100) / 100;
    st.overtime = Math.max(0, Math.round((st.hours - 42 * weeks) * 100) / 100);
  });
  return { assignments: result, stats };
}

// histórico a partir das escalas anteriores da empresa
function historyFor(companyId) {
  const hist = {};
  const past = db.schedules.filter((s) => s.companyId === companyId && s.status === 'sent');
  for (const s of past) {
    for (const [empId, daysArr] of Object.entries(s.assignments || {})) {
      hist[empId] = hist[empId] || { sundaysWorked: 0, weekendsOff: 0, hoursLastPeriod: 0 };
      for (const day of daysArr) {
        const dow = new Date(day.date + 'T12:00:00').getDay();
        if (day.shift) { hist[empId].hoursLastPeriod += day.hours || 0; if (dow === 0) hist[empId].sundaysWorked++; }
        else if (dow === 0 || dow === 6) hist[empId].weekendsOff++;
      }
    }
  }
  return hist;
}

// ---------- IA (Gemini) interpreta a ordem da empresa ----------
async function aiParseOrder(order, employees, shifts) {
  if (!GEMINI_KEY) return null;
  const prompt = `Você é o motor de escalas do app Escala 5x2 (Brasil, EC 141/2026: 2 folgas/semana, máx 42h/semana).
A empresa escreveu a ordem: "${order}"
Funcionários: ${employees.map((e) => e.name).join(', ')}
Turnos disponíveis: ${shifts.map((s) => `${s.name} ${s.start}-${s.end}`).join('; ')}
Responda SOMENTE JSON válido, sem markdown, neste formato:
{"coverage":{"NomeDoTurno":numeroDePessoasPorDia},"notes":"resumo curto do que entendeu em português"}
Se a ordem não disser quantidades, use cobertura equilibrada dividindo a equipe entre os turnos.`;
  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_KEY}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0.2 } }),
    });
    const j = await r.json();
    const text = j.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const clean = text.replace(/```json|```/g, '').trim();
    return JSON.parse(clean);
  } catch (e) { return null; }
}

// ---------- rotas ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type,Authorization', 'Access-Control-Allow-Methods': 'GET,POST' }); return res.end(); }

  // arquivos estáticos
  if (req.method === 'GET' && !p.startsWith('/api/')) {
    const file = p === '/' ? 'index.html' : p.slice(1);
    const fp = path.join(PUBLIC, file);
    if (fp.startsWith(PUBLIC) && fs.existsSync(fp) && fs.statSync(fp).isFile()) {
      const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json' };
      res.writeHead(200, { 'Content-Type': types[path.extname(fp)] || 'application/octet-stream' });
      return res.end(fs.readFileSync(fp));
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(fs.readFileSync(path.join(PUBLIC, 'index.html')));
  }

  const body = req.method === 'POST' ? await readBody(req) : {};
  const me = auth(req);

  // cadastro empresa
  if (p === '/api/company/register' && req.method === 'POST') {
    const { name, email, password } = body;
    if (!name || !email || !password || password.length < 6) return send(res, 400, { error: 'Preencha nome, e-mail e senha (mín. 6 caracteres).' });
    if (db.companies.find((c) => c.email === email.toLowerCase())) return send(res, 400, { error: 'E-mail já cadastrado.' });
    const company = { id: id(), name: esc(name), email: email.toLowerCase(), pass: hash(password), code: Math.random().toString(36).slice(2, 8).toUpperCase(), color: '#1d6fd1', logo: null, createdAt: new Date().toISOString() };
    db.companies.push(company); save();
    const t = token(); sessions.set(t, { role: 'company', id: company.id });
    return send(res, 200, { token: t, company: { id: company.id, name: company.name, email: company.email, code: company.code, color: company.color, logo: company.logo, plan: planOf(company) } });
  }
  // login empresa
  if (p === '/api/company/login' && req.method === 'POST') {
    const c = db.companies.find((x) => x.email === String(body.email || '').toLowerCase() && x.pass === hash(body.password || ''));
    if (!c) return send(res, 401, { error: 'E-mail ou senha incorretos.' });
    const t = token(); sessions.set(t, { role: 'company', id: c.id });
    return send(res, 200, { token: t, company: { id: c.id, name: c.name, email: c.email, code: c.code, color: c.color || '#1d6fd1', logo: c.logo || null, plan: planOf(c) } });
  }
  // cadastro funcionário (com código da empresa)
  if (p === '/api/employee/register' && req.method === 'POST') {
    const { name, email, password, companyCode } = body;
    const company = db.companies.find((c) => c.code === String(companyCode || '').toUpperCase().trim());
    if (!company) return send(res, 400, { error: 'Código da empresa não encontrado. Peça o código ao seu gestor.' });
    if (!name || !email || !password || password.length < 6) return send(res, 400, { error: 'Preencha nome, e-mail e senha (mín. 6 caracteres).' });
    if (db.employees.find((e) => e.email === email.toLowerCase())) return send(res, 400, { error: 'E-mail já cadastrado.' });
    const emp = { id: id(), companyId: company.id, name: esc(name), email: email.toLowerCase(), pass: hash(password), createdAt: new Date().toISOString() };
    db.employees.push(emp);
    notify('company', company.id, 'Novo funcionário na equipe', emp.name + ' entrou pelo convite e já pode receber escala.');
    save();
    const t = token(); sessions.set(t, { role: 'employee', id: emp.id });
    return send(res, 200, { token: t, employee: { id: emp.id, name: emp.name, email: emp.email, companyName: company.name, brand: brandOf(company) } });
  }
  // login funcionário
  if (p === '/api/employee/login' && req.method === 'POST') {
    const e = db.employees.find((x) => x.email === String(body.email || '').toLowerCase() && x.pass === hash(body.password || ''));
    if (!e) return send(res, 401, { error: 'E-mail ou senha incorretos.' });
    const company = db.companies.find((c) => c.id === e.companyId);
    const t = token(); sessions.set(t, { role: 'employee', id: e.id });
    return send(res, 200, { token: t, employee: { id: e.id, name: e.name, email: e.email, companyName: company ? company.name : '', brand: company ? brandOf(company) : null } });
  }

  // convite: dados públicos da empresa pelo código (para a tela de entrada do funcionário)
  if (p.startsWith('/api/invite/') && req.method === 'GET') {
    const code = decodeURIComponent(p.slice('/api/invite/'.length)).toUpperCase().trim();
    const company = db.companies.find((c) => c.code === code);
    if (!company) return send(res, 404, { error: 'Convite não encontrado. Confira o link com sua empresa.' });
    return send(res, 200, { brand: brandOf(company) });
  }
  // marca da empresa (logo e cor)
  if (p === '/api/company/brand' && req.method === 'POST') {
    if (!me || me.role !== 'company') return send(res, 401, { error: 'Faça login como empresa.' });
    const c = db.companies.find((x) => x.id === me.id);
    if (body.color && /^#[0-9a-fA-F]{6}$/.test(body.color)) c.color = body.color;
    if (body.logo !== undefined) {
      if (body.logo && String(body.logo).length > 400000) return send(res, 400, { error: 'Logo muito grande. Use uma imagem menor.' });
      c.logo = body.logo || null;
    }
    save();
    return send(res, 200, { brand: brandOf(c) });
  }
  // notificações
  if (p === '/api/notifications' && req.method === 'GET') {
    if (!me) return send(res, 401, { error: 'Faça login.' });
    const list = db.notifications.filter((n) => n.role === me.role && n.userId === me.id).slice(-30).reverse();
    return send(res, 200, { notifications: list, unread: list.filter((n) => !n.read).length });
  }
  if (p === '/api/notifications/read' && req.method === 'POST') {
    if (!me) return send(res, 401, { error: 'Faça login.' });
    db.notifications.forEach((n) => { if (n.role === me.role && n.userId === me.id) n.read = true; });
    save();
    return send(res, 200, { ok: true });
  }

  // plano e pagamento (Mercado Pago: Pix e cartão)
  if (p === '/api/company/plan' && req.method === 'GET') {
    if (!me || me.role !== 'company') return send(res, 401, { error: 'Faça login como empresa.' });
    const c = db.companies.find((x) => x.id === me.id);
    return send(res, 200, { plan: planOf(c) });
  }
  if (p === '/api/company/checkout' && req.method === 'POST') {
    if (!me || me.role !== 'company') return send(res, 401, { error: 'Faça login como empresa.' });
    const c = db.companies.find((x) => x.id === me.id);
    const plan = planOf(c);
    if (!MP_TOKEN) return send(res, 400, { error: 'Pagamento ainda não ligado. Falta cadastrar a chave do Mercado Pago no servidor.' });
    try {
      const origin = 'https://' + (req.headers.host || 'escala-5x2-d0bm.onrender.com');
      const r = await fetch('https://api.mercadopago.com/checkout/preferences', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + MP_TOKEN },
        body: JSON.stringify({
          items: [{
            title: 'Escala 5x2 — assinatura mensal (' + Math.max(plan.teamSize, 1) + ' funcionário(s))',
            quantity: 1, unit_price: plan.monthlyTotal, currency_id: 'BRL',
          }],
          payer: { email: c.email },
          external_reference: c.id,
          back_urls: { success: origin + '/?pagamento=ok', failure: origin + '/?pagamento=falha', pending: origin + '/?pagamento=pendente' },
          auto_return: 'approved',
          notification_url: origin + '/api/mp/webhook',
        }),
      });
      const j = await r.json();
      if (!j.init_point) return send(res, 400, { error: 'Mercado Pago recusou a cobrança. Confira a chave cadastrada.' });
      return send(res, 200, { url: j.init_point, total: plan.monthlyTotal });
    } catch (e) { return send(res, 500, { error: 'Erro ao falar com o Mercado Pago. Tente de novo.' }); }
  }
  if (p === '/api/mp/webhook' && req.method === 'POST') {
    // confirmação automática do Mercado Pago
    try {
      const paymentId = body?.data?.id || url.searchParams.get('data.id');
      if (paymentId && MP_TOKEN) {
        const r = await fetch('https://api.mercadopago.com/v1/payments/' + paymentId, {
          headers: { Authorization: 'Bearer ' + MP_TOKEN },
        });
        const pay = await r.json();
        if (pay.status === 'approved' && pay.external_reference) {
          const c = db.companies.find((x) => x.id === pay.external_reference);
          if (c && c.lastPaymentId !== String(paymentId)) {
            c.lastPaymentId = String(paymentId);
            const base = Math.max(Date.now(), c.paidUntil ? new Date(c.paidUntil).getTime() : 0);
            c.paidUntil = new Date(base + 30 * 864e5).toISOString();
            notify('company', c.id, 'Pagamento confirmado ✅', 'Sua assinatura do Escala 5x2 está ativa por mais 30 dias. Obrigado!');
            save();
          }
        }
      }
    } catch (e) {}
    return send(res, 200, { ok: true });
  }

  // ---- painel do dono (administrador) ----
  if (p === '/api/admin/login' && req.method === 'POST') {
    if (!ADMIN_EMAIL || !ADMIN_PASSWORD) return send(res, 400, { error: 'Painel do dono ainda não ativado no servidor.' });
    if (String(body.email || '').toLowerCase() !== ADMIN_EMAIL || body.password !== ADMIN_PASSWORD) {
      return send(res, 401, { error: 'E-mail ou senha incorretos.' });
    }
    const t = token(); sessions.set(t, { role: 'admin', id: 'admin' });
    return send(res, 200, { token: t, admin: { email: ADMIN_EMAIL } });
  }
  if (p === '/api/admin/overview' && req.method === 'GET') {
    if (!me || me.role !== 'admin') return send(res, 401, { error: 'Acesso só do dono.' });
    const companies = db.companies.map((c) => {
      const plan = planOf(c);
      return {
        id: c.id, name: c.name, email: c.email, code: c.code,
        createdAt: c.createdAt, blocked: !!c.blocked,
        teamSize: plan.teamSize, status: plan.status,
        trialEndsAt: plan.trialEndsAt, paidUntil: plan.paidUntil,
        monthlyTotal: plan.monthlyTotal,
        schedules: db.schedules.filter((s) => s.companyId === c.id).length,
      };
    }).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    const active = companies.filter((c) => c.status === 'active');
    return send(res, 200, {
      totals: {
        companies: companies.length,
        employees: db.employees.length,
        trial: companies.filter((c) => c.status === 'trial').length,
        active: active.length,
        expired: companies.filter((c) => c.status === 'expired').length,
        monthlyRevenue: Math.round(active.reduce((a, c) => a + c.monthlyTotal, 0) * 100) / 100,
        schedules: db.schedules.length,
      },
      ai: !!GEMINI_KEY, paymentsReady: !!MP_TOKEN,
      companies,
    });
  }
  if (p === '/api/admin/company' && req.method === 'POST') {
    if (!me || me.role !== 'admin') return send(res, 401, { error: 'Acesso só do dono.' });
    const c = db.companies.find((x) => x.id === body.companyId);
    if (!c) return send(res, 404, { error: 'Empresa não encontrada.' });
    if (body.action === 'block') c.blocked = true;
    if (body.action === 'unblock') c.blocked = false;
    if (body.action === 'grant30') {
      const base = Math.max(Date.now(), c.paidUntil ? new Date(c.paidUntil).getTime() : 0);
      c.paidUntil = new Date(base + 30 * 864e5).toISOString();
      notify('company', c.id, 'Assinatura liberada ✅', 'O Escala 5x2 liberou 30 dias para sua empresa. Bom uso!');
    }
    save();
    return send(res, 200, { ok: true });
  }

  // ---- área da empresa ----
  if (p === '/api/company/employees' && req.method === 'GET') {
    if (!me || me.role !== 'company') return send(res, 401, { error: 'Faça login como empresa.' });
    return send(res, 200, { employees: db.employees.filter((e) => e.companyId === me.id).map((e) => ({ id: e.id, name: e.name, email: e.email })) });
  }
  if (p === '/api/company/generate' && req.method === 'POST') {
    if (!me || me.role !== 'company') return send(res, 401, { error: 'Faça login como empresa.' });
    const company = db.companies.find((c) => c.id === me.id);
    if (company.blocked) return send(res, 403, { error: 'Conta bloqueada pelo administrador. Fale com o suporte do Escala 5x2.' });
    if (planOf(company).status === 'expired') {
      return send(res, 402, { error: 'Seu teste grátis acabou. Assine para continuar gerando escalas com a IA.', planExpired: true });
    }
    const employees = db.employees.filter((e) => e.companyId === me.id);
    if (!employees.length) return send(res, 400, { error: 'Nenhum funcionário cadastrado ainda. Compartilhe o código da empresa para a equipe se cadastrar.' });
    const period = body.period || 'semanal';
    const days = period === 'mensal' ? 30 : period === 'quinzenal' ? 15 : 7;
    const startDate = body.startDate || new Date().toISOString().slice(0, 10);
    const shifts = (body.shifts && body.shifts.length) ? body.shifts : [
      { name: 'Manhã', start: '08:00', end: '16:24' },
      { name: 'Tarde', start: '13:36', end: '22:00' },
    ];
    let coverage = body.coverage || null;
    let aiNotes = '';
    if (body.order) {
      const ai = await aiParseOrder(body.order, employees, shifts);
      if (ai && ai.coverage) { coverage = ai.coverage; aiNotes = ai.notes || ''; }
    }
    if (!coverage) {
      coverage = {};
      const per = Math.max(1, Math.floor(employees.length / shifts.length));
      shifts.forEach((s) => { coverage[s.name] = per; });
      aiNotes = aiNotes || 'Cobertura equilibrada automática entre os turnos.';
    }
    const { assignments, stats } = buildSchedule({ employees, startDate, days, shifts, coverage, history: historyFor(me.id) });
    const schedule = {
      id: id(), companyId: me.id, period, startDate, days, shifts, coverage,
      order: body.order || '', aiNotes, assignments, stats,
      status: 'draft', confirmations: {}, createdAt: new Date().toISOString(),
    };
    db.schedules.push(schedule); save();
    return send(res, 200, { schedule, employees: employees.map((e) => ({ id: e.id, name: e.name })) });
  }
  if (p === '/api/company/send' && req.method === 'POST') {
    if (!me || me.role !== 'company') return send(res, 401, { error: 'Faça login como empresa.' });
    const s = db.schedules.find((x) => x.id === body.scheduleId && x.companyId === me.id);
    if (!s) return send(res, 404, { error: 'Escala não encontrada.' });
    s.status = 'sent'; s.sentAt = new Date().toISOString();
    const company = db.companies.find((c) => c.id === me.id);
    db.employees.filter((e) => e.companyId === me.id && s.assignments[e.id]).forEach((e) => {
      notify('employee', e.id, 'Sua escala chegou 📅',
        (company ? company.name : 'Sua empresa') + ' enviou sua escala ' + s.period + '. Toque para ver suas folgas e confirmar.');
    });
    save();
    return send(res, 200, { ok: true });
  }
  if (p === '/api/company/schedules' && req.method === 'GET') {
    if (!me || me.role !== 'company') return send(res, 401, { error: 'Faça login como empresa.' });
    const employees = db.employees.filter((e) => e.companyId === me.id);
    const schedules = db.schedules.filter((s) => s.companyId === me.id).slice(-20).reverse();
    return send(res, 200, { schedules, employees: employees.map((e) => ({ id: e.id, name: e.name })) });
  }

  // ---- área do funcionário ----
  if (p === '/api/employee/schedules' && req.method === 'GET') {
    if (!me || me.role !== 'employee') return send(res, 401, { error: 'Faça login como funcionário.' });
    const emp = db.employees.find((e) => e.id === me.id);
    const schedules = db.schedules
      .filter((s) => s.companyId === emp.companyId && s.status === 'sent' && s.assignments[emp.id])
      .slice(-10).reverse()
      .map((s) => ({
        id: s.id, period: s.period, startDate: s.startDate, days: s.days, sentAt: s.sentAt,
        myDays: s.assignments[emp.id], myStats: s.stats[emp.id],
        confirmedAt: (s.confirmations[emp.id] || {}).at || null,
      }));
    return send(res, 200, { schedules });
  }
  if (p === '/api/employee/confirm' && req.method === 'POST') {
    if (!me || me.role !== 'employee') return send(res, 401, { error: 'Faça login como funcionário.' });
    const s = db.schedules.find((x) => x.id === body.scheduleId && x.status === 'sent');
    if (!s || !s.assignments[me.id]) return send(res, 404, { error: 'Escala não encontrada.' });
    s.confirmations[me.id] = { at: new Date().toISOString() };
    const emp = db.employees.find((e) => e.id === me.id);
    const total = db.employees.filter((e) => e.companyId === s.companyId && s.assignments[e.id]).length;
    const conf = Object.keys(s.confirmations).length;
    notify('company', s.companyId,
      conf >= total ? 'Equipe toda confirmou ✅' : 'Escala confirmada',
      (emp ? emp.name : 'Um funcionário') + ' confirmou a escala ' + s.period + ' (' + conf + '/' + total + ').');
    save();
    return send(res, 200, { ok: true, confirmedAt: s.confirmations[me.id].at });
  }

  if (p === '/api/health') return send(res, 200, { ok: true, ai: !!GEMINI_KEY, companies: db.companies.length, employees: db.employees.length });
  return send(res, 404, { error: 'Rota não encontrada.' });
});

server.listen(PORT, () => console.log('Escala 5x2 rodando na porta ' + PORT + (GEMINI_KEY ? ' (IA ligada)' : ' (motor interno)')));
