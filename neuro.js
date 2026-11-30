// Escala do estágio de Neuro (duas pessoas: A e B).
//
// Dados no Firestore, na mesma coleção "escala" da escala USG (as regras já liberam leitura
// pública e escrita com login nela):
//   escala/neuro_meta       { people: {A, B}, months: ['2026-12', ...] }
//   escala/neuro_<YYYY-MM>  { cards: { <id>: {day, turno, type, people: []} }, holidays: { '<dia>': true } }
// Cada troca grava só o campo do card alterado, para duas pessoas editando ao mesmo tempo não
// sobrescreverem o trabalho uma da outra.
//
// As três visões (Dividido, Limpo, Espelhado) leem o mesmo estado: mudar em uma muda nas outras
// e, pelo onSnapshot, para todo mundo com o site aberto.
//
// Usa do script principal (index.html): db, currentUser, requireAuth.
(function(){
  const NZ_TYPES = {
    rm_inrad:    { label:'Console RM INRAD',          short:'RM INRAD',         kind:'console' },
    tomo_inrad:  { label:'Console Tomografia INRAD',  short:'Tomo INRAD',       kind:'console' },
    rm_ipq:      { label:'Console RM IPQ',            short:'RM IPQ',           kind:'console' },
    lib_lucas:   { label:'Liberação com Lucas Lelis', short:'Lib. Lucas Lelis', kind:'lib' },
    lib_izaelly: { label:'Liberação Izaelly/IPQ',     short:'Lib. Izaelly/IPQ', kind:'lib' },
    lib_matheus: { label:'Liberação com Matheus',     short:'Lib. Matheus',     kind:'lib' },
    lib_luis:    { label:'Liberação com Luís',        short:'Lib. Luís',        kind:'lib' },
  };
  const TYPE_ORDER = Object.keys(NZ_TYPES);
  const TN = { M:'Manhã', T:'Tarde' };
  const DOW = ['Seg','Ter','Qua','Qui','Sex'];
  const DOWF = ['Segunda','Terça','Quarta','Quinta','Sexta'];
  const DEFAULT_PEOPLE = { A:'Pedro', B:'Narelly' };
  const FIRST_MONTH = '2026-12';
  const FIRST_HOLIDAYS = { '24':true, '25':true, '31':true };
  // Segunda-feira da primeira semana da escala base; nessa semana a "pessoa da semana" é B (Narelly).
  const ANCHOR_MONDAY = new Date(2026, 10, 30);
  const VIEWS = [ { n:1, name:'Dividido' }, { n:3, name:'Limpo' }, { n:5, name:'Espelhado' } ];

  const root = document.getElementById('neuro');
  if(!root) return;

  let meta = null;
  let metaState = 'idle';          // idle | loading | missing | ok | error
  let month = null;                // dados do mês ativo
  let activeMonth = null;
  let monthUnsub = null;
  let started = false;
  let undo = [];
  let prevCounts = null;
  let drag = null;
  let renderPending = false;
  let view = 1;
  try{ view = +localStorage.getItem('escalaUsg.neuroView') || 1; }catch(e){}
  if(![1,3,5].includes(view)) view = 1;

  // ---------- utilidades ----------
  const people = () => (meta && meta.people) || DEFAULT_PEOPLE;
  const pname = p => people()[p];
  const other = p => (p === 'A' ? 'B' : 'A');
  const pcls = p => (p ? 'p' + p.toLowerCase() : 'pnone');
  const pad2 = n => String(n).padStart(2, '0');
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;' }[c]));
  const loggedIn = () => typeof currentUser !== 'undefined' && !!currentUser;
  const sameList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

  function monthLabel(key){
    const [y, m] = key.split('-').map(Number);
    const s = new Date(y, m - 1, 1).toLocaleDateString('pt-BR', { month:'long', year:'numeric' });
    return s.charAt(0).toUpperCase() + s.slice(1);
  }
  function monthShort(key){
    const [y, m] = key.split('-').map(Number);
    return new Date(y, m - 1, 1).toLocaleDateString('pt-BR', { month:'short' }).replace('.', '');
  }
  function nextMonthKey(key){
    const [y, m] = key.split('-').map(Number);
    const d = new Date(y, m, 1);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1);
  }
  function todayKey(){ const d = new Date(); return d.getFullYear() + '-' + pad2(d.getMonth() + 1); }

  // Semanas do mês (segunda a sexta); dias fora do mês viram null.
  function weeksOf(key){
    const [y, m] = key.split('-').map(Number);
    const mi = m - 1;
    const first = new Date(y, mi, 1), last = new Date(y, mi + 1, 0);
    const start = new Date(y, mi, 1 - ((first.getDay() + 6) % 7));
    const weeks = [];
    for(let w = 0; ; w++){
      const mon = new Date(start.getFullYear(), start.getMonth(), start.getDate() + w * 7);
      if(mon > last) break;
      const days = [];
      for(let d = 0; d < 5; d++){
        const dt = new Date(mon.getFullYear(), mon.getMonth(), mon.getDate() + d);
        days.push(dt.getMonth() === mi ? { day: dt.getDate(), dow: d } : null);
      }
      if(days.some(Boolean)) weeks.push({ monday: mon, days });
    }
    return weeks;
  }

  // Pessoa da semana: alterna toda semana a partir de ANCHOR_MONDAY (B, A, B, A, ...).
  function weekPerson(monday){
    const w = Math.round((monday - ANCHOR_MONDAY) / 6048e5);
    return (((w % 2) + 2) % 2) === 0 ? 'B' : 'A';
  }

  // Escala base. P = pessoa da semana: Seg, Ter, Sex, tarde de Qui e Lib. Izaelly de Qua.
  // Q = a outra: RM INRAD de Qua e Tomo de Qui. Lib. Matheus (Qua à tarde) começa sem pessoa.
  function seedCards(key){
    const cards = {};
    const add = (day, turno, type, ps) => { cards[day + '-' + turno + '-' + type] = { day, turno, type, people: ps }; };
    weeksOf(key).forEach(wk => {
      const P = weekPerson(wk.monday), Q = other(P);
      wk.days.forEach(d => {
        if(!d) return;
        const n = d.day;
        switch(d.dow){
          case 0: add(n, 'M', 'rm_inrad', [P]); add(n, 'T', 'lib_lucas', [P]); break;
          case 1: add(n, 'M', 'rm_inrad', [P]); break;
          case 2: add(n, 'M', 'rm_inrad', [Q]); add(n, 'M', 'lib_izaelly', [P]); add(n, 'T', 'lib_matheus', []); break;
          case 3: add(n, 'M', 'tomo_inrad', [Q]); add(n, 'T', 'rm_ipq', [P]); break;
          case 4: add(n, 'M', 'rm_inrad', [P]); add(n, 'M', 'lib_luis', [P]); break;
        }
      });
    });
    return cards;
  }

  // ---------- Firestore ----------
  const metaRef = () => db.collection('escala').doc('neuro_meta');
  const monthRef = key => db.collection('escala').doc('neuro_' + key);
  const fieldPath = (...parts) => new firebase.firestore.FieldPath(...parts);

  function normalizeMonth(raw){
    const cards = {};
    Object.entries((raw && raw.cards) || {}).forEach(([id, c]) => {
      if(c && NZ_TYPES[c.type]) cards[id] = { day: +c.day, turno: c.turno, type: c.type, people: Array.isArray(c.people) ? c.people.slice() : [] };
    });
    return { cards, holidays: Object.assign({}, (raw && raw.holidays) || {}) };
  }

  function start(){
    if(started) return;
    started = true;
    if(typeof db === 'undefined' || !db){ metaState = 'error'; render(); return; }
    metaState = 'loading';
    metaRef().onSnapshot(snap => {
      if(!snap.exists){ meta = null; metaState = 'missing'; render(); return; }
      meta = snap.data() || {};
      metaState = 'ok';
      const months = meta.months || [];
      let want = activeMonth;
      if(!want || !months.includes(want)){
        let saved = null;
        try{ saved = localStorage.getItem('escalaUsg.neuroMonth'); }catch(e){}
        want = months.includes(saved) ? saved : months.includes(todayKey()) ? todayKey() : months[months.length - 1];
      }
      if(want && want !== activeMonth) switchMonth(want); else render();
    }, err => { console.error('neuro meta', err); metaState = 'error'; render(); });
    try{ firebase.auth().onAuthStateChanged(() => render()); }catch(e){}
  }

  function switchMonth(key){
    activeMonth = key;
    try{ localStorage.setItem('escalaUsg.neuroMonth', key); }catch(e){}
    month = null; undo = []; prevCounts = null;
    if(monthUnsub) monthUnsub();
    render();
    monthUnsub = monthRef(key).onSnapshot(snap => {
      month = snap.exists ? normalizeMonth(snap.data()) : { missing: true };
      render();
    }, err => { console.error('neuro mês', err); month = { error: true }; render(); });
  }

  function saveFailed(err){
    console.error('neuro salvar', err);
    alert('Não foi possível salvar a mudança na escala de neuro (' + (err.code || err.message) + '). Confira a conexão e tente de novo.');
  }

  async function createInitial(){
    if(!requireAuth()) return;
    try{
      const batch = db.batch();
      batch.set(monthRef(FIRST_MONTH), { cards: seedCards(FIRST_MONTH), holidays: FIRST_HOLIDAYS });
      batch.set(metaRef(), { people: DEFAULT_PEOPLE, months: [FIRST_MONTH] });
      await batch.commit();
    }catch(e){ saveFailed(e); }
  }

  async function createMonth(key){
    if(!requireAuth()) return;
    try{
      const batch = db.batch();
      batch.set(monthRef(key), { cards: seedCards(key), holidays: {} });
      batch.update(metaRef(), { months: firebase.firestore.FieldValue.arrayUnion(key) });
      await batch.commit();
      switchMonth(key);
    }catch(e){ saveFailed(e); }
  }

  function addNextMonth(){
    if(!requireAuth()) return;
    const months = (meta && meta.months) || [];
    const last = months[months.length - 1] || FIRST_MONTH;
    const key = nextMonthKey(last);
    if(!confirm('Criar a escala de neuro de ' + monthLabel(key) + '?\n\nO rodízio semanal continua de onde ' + monthLabel(last) + ' parou. Os feriados você marca depois, em cada dia.')) return;
    createMonth(key);
  }

  function setPeople(id, ps, recordUndo){
    if(!requireAuth()) return;
    const key = activeMonth, c = month.cards[id];
    if(recordUndo){ undo.push({ key, id, prev: c.people.slice() }); if(undo.length > 30) undo.shift(); }
    c.people = ps;
    toast(describe(c));
    render();
    monthRef(key).update(fieldPath('cards', id, 'people'), ps).catch(saveFailed);
  }

  // Tira `from` do card e põe `to` ("" = a definir). Console tem sempre uma pessoa só.
  function moveCard(id, from, to){
    const c = month && month.cards[id];
    if(!c) return;
    const t = NZ_TYPES[c.type];
    if(t.kind === 'console' && !to) return;
    let ps;
    if(t.kind === 'console') ps = [to];
    else {
      ps = c.people.filter(p => p !== from);
      if(to && !ps.includes(to)) ps.push(to);
      ps.sort();
    }
    if(sameList(ps, c.people)) return;
    setPeople(id, ps, true);
  }

  function addPerson(id, p){
    const c = month && month.cards[id];
    if(!c || c.people.includes(p)) return;
    setPeople(id, [...c.people, p].sort(), true);
  }

  function setHoliday(day, on, recordUndo){
    if(!requireAuth()) return;
    const key = activeMonth, d = String(day);
    if(recordUndo){ undo.push({ key, holiday: d, prev: !!month.holidays[d] }); if(undo.length > 30) undo.shift(); }
    if(on) month.holidays[d] = true; else delete month.holidays[d];
    toast(on ? 'Dia ' + d + ' marcado como feriado' : 'Dia ' + d + ' voltou a ser dia útil');
    render();
    monthRef(key).update(fieldPath('holidays', d), on ? true : firebase.firestore.FieldValue.delete()).catch(saveFailed);
  }

  function toggleHoliday(day){
    if(!requireAuth()) return;
    const on = !month.holidays[String(day)];
    if(on && !confirm('Marcar o dia ' + day + ' como feriado?\n\nAs atividades desse dia saem da escala e do contador. Se você desmarcar, elas voltam como estavam.')) return;
    setHoliday(day, on, true);
  }

  function doUndo(){
    if(!requireAuth()) return;
    const u = undo.pop();
    if(!u || u.key !== activeMonth || !month || month.missing){ render(); return; }
    if(u.holiday !== undefined) setHoliday(u.holiday, u.prev, false);
    else if(month.cards[u.id]) setPeople(u.id, u.prev, false);
    else render();
  }

  // ---------- leitura do estado ----------
  function activeCards(){
    return Object.entries(month.cards)
      .filter(([, c]) => !month.holidays[String(c.day)])
      .map(([id, c]) => Object.assign({ id }, c))
      .sort((a, b) => TYPE_ORDER.indexOf(a.type) - TYPE_ORDER.indexOf(b.type));
  }

  function counts(list){
    const c = { A:{}, B:{}, none:0 };
    TYPE_ORDER.forEach(t => { c.A[t] = 0; c.B[t] = 0; });
    list.forEach(cd => { if(!cd.people.length) c.none++; cd.people.forEach(p => { if(c[p]) c[p][cd.type]++; }); });
    ['A','B'].forEach(p => {
      c[p].console = TYPE_ORDER.filter(t => NZ_TYPES[t].kind === 'console').reduce((s, t) => s + c[p][t], 0);
      c[p].lib = TYPE_ORDER.filter(t => NZ_TYPES[t].kind === 'lib').reduce((s, t) => s + c[p][t], 0);
    });
    return c;
  }

  function describe(c){
    const who = c.people.length ? c.people.map(pname).join(' + ') : 'a definir';
    return NZ_TYPES[c.type].short + ' · dia ' + pad2(c.day) + ' ' + TN[c.turno].toLowerCase() + ' → ' + who;
  }

  // ---------- HTML ----------
  let LIST = [];
  const slotOf = c => c.day + '|' + c.turno;
  const cardsIn = (slot, p) => LIST.filter(c => slotOf(c) === slot && (p === '' ? c.people.length === 0 : c.people.includes(p)));
  const slotHasCards = slot => LIST.some(c => slotOf(c) === slot);

  function cardHTML(cd, from, showName){
    const t = NZ_TYPES[cd.type], o = other(from);
    let btns = '';
    if(from === ''){
      btns = ['A','B'].map(p => `<button data-nz="assign" data-p="${p}" title="Dar para ${esc(pname(p))}"><span>${esc(pname(p)[0])}</span></button>`).join('');
    } else if(t.kind === 'console'){
      btns = `<button data-nz="swap" title="Passar para ${esc(pname(o))}"><span>⇄</span></button>`;
    } else {
      if(!cd.people.includes(o)) btns += `<button data-nz="add" data-p="${o}" title="Pôr ${esc(pname(o))} também"><span>+</span></button><button data-nz="swap" title="Passar para ${esc(pname(o))}"><span>⇄</span></button>`;
      btns += `<button data-nz="remove" title="Tirar ${esc(pname(from))}"><span>×</span></button>`;
    }
    const who = showName ? `<span class="nz-who">${from ? esc(pname(from)) : 'a definir'}</span>` : '';
    return `<div class="nz-card ${t.kind} ${pcls(from)}" data-id="${esc(cd.id)}" data-from="${from}" data-slot="${slotOf(cd)}" title="${esc(t.label)}"><span class="nz-ic"></span><span class="nz-lbl">${esc(t.short)}${who}</span><span class="nz-btns">${btns}</span></div>`;
  }
  const cardsHTML = (slot, p, showName) => cardsIn(slot, p).map(c => cardHTML(c, p, showName)).join('');
  const lane = (slot, p, cls, inner) => `<div class="nz-lane ${cls || ''}" data-nz-lane data-slot="${slot}" data-person="${p}" data-name="${p ? esc(pname(p)) : 'a definir'}">${inner}</div>`;
  const laneHead = p => `<div class="nz-lane-h ${pcls(p)}">${esc(pname(p))}</div>`;
  function noneStrip(slot, showName){
    const u = cardsIn(slot, '');
    return u.length ? lane(slot, '', 'nz-none', '<span class="nz-none-h">a definir</span>' + u.map(c => cardHTML(c, '', showName)).join('')) : '';
  }
  const isHol = d => !!month.holidays[String(d.day)];
  const dayHead = d => `<div class="nz-dhead"><span class="nz-dnum">${d.day}</span><button class="nz-hol-btn" data-nz="hol" data-day="${d.day}">${isHol(d) ? 'desmarcar' : 'feriado'}</button></div>`;

  function monthGrid(dayBody){
    let h = '<div class="nz-scroll"><div class="nz-month">' + DOWF.map(d => `<div class="nz-dow">${d}</div>`).join('');
    weeksOf(activeMonth).forEach(wk => wk.days.forEach(d => {
      if(!d){ h += '<div class="nz-day out"></div>'; return; }
      h += `<div class="nz-day ${isHol(d) ? 'hol' : ''}">${dayHead(d)}`;
      h += isHol(d) ? '<div class="nz-hol">FERIADO</div>' : dayBody(d);
      h += '</div>';
    }));
    return h + '</div></div>';
  }

  // Visão 1 — cada turno com uma coluna para cada pessoa.
  function viewDividido(){
    return monthGrid(d => ['M','T'].map(t => {
      const s = d.day + '|' + t;
      const body = slotHasCards(s)
        ? `<div class="nz-lanes">${['A','B'].map(p => lane(s, p, '', laneHead(p) + cardsHTML(s, p))).join('')}</div>${noneStrip(s)}`
        : '<div class="nz-dash">—</div>';
      return `<div class="nz-turno"><div class="nz-tl">${TN[t]}</div>${body}</div>`;
    }).join(''));
  }

  // Visão 3 — blocos coloridos pela pessoa; as áreas de cada um só aparecem ao arrastar.
  function viewLimpo(){
    return monthGrid(d => ['M','T'].map(t => {
      const s = d.day + '|' + t;
      const body = slotHasCards(s)
        ? ['A','B'].map(p => lane(s, p, '', cardsHTML(s, p, true))).join('') + noneStrip(s, true)
        : '<div class="nz-dash">—</div>';
      return `<div class="nz-turno"><div class="nz-tl">${TN[t]}</div>${body}</div>`;
    }).join(''));
  }

  // Visão 5 — um calendário para cada pessoa, lado a lado.
  function viewEspelhado(c){
    return '<div class="nz-v5grid">' + ['A','B'].map(p => {
      let h = `<div class="nz-cal ${pcls(p)}"><div class="nz-cal-h"><b>${esc(pname(p))}</b><span>${c[p].console} consoles · ${c[p].lib} liberações</span></div><div class="nz-mgrid">`;
      h += DOW.map(d => `<div class="nz-dow">${d}</div>`).join('');
      weeksOf(activeMonth).forEach(wk => wk.days.forEach(d => {
        if(!d){ h += '<div class="nz-day out"></div>'; return; }
        h += `<div class="nz-day">${dayHead(d)}`;
        if(isHol(d)) h += '<div class="nz-hol">FERIADO</div>';
        else ['M','T'].forEach(t => {
          const s = d.day + '|' + t;
          if(!slotHasCards(s)) return;
          const inner = cardsHTML(s, p) + cardsIn(s, '').map(cd => cardHTML(cd, '')).join('');
          h += lane(s, p, '', `<span class="nz-lt">${t === 'M' ? 'MANHÃ' : 'TARDE'}</span>` + inner);
        });
        h += '</div>';
      }));
      return h + '</div></div>';
    }).join('') + '</div>';
  }

  function countersHTML(c){
    const num = (p, k) => {
      const changed = prevCounts && prevCounts[p][k] !== c[p][k];
      return `<span class="nz-n ${p.toLowerCase()} ${changed ? 'nz-bump' : ''}">${c[p][k]}</span>`;
    };
    const bar = k => {
      const a = c.A[k], b = c.B[k], tot = a + b || 1;
      return `<div class="nz-bar"><i class="a" style="width:${a / tot * 100}%"></i><i class="b" style="width:${b / tot * 100}%"></i></div>`;
    };
    const group = (kind, title) => {
      let h = `<div><div class="nz-cg-h"><span>${title}</span><span class="a">${esc(pname('A').slice(0, 3))}</span><span></span><span class="b">${esc(pname('B').slice(0, 3))}</span></div>`;
      TYPE_ORDER.filter(t => NZ_TYPES[t].kind === kind).forEach(t => {
        h += `<div class="nz-crow"><span>${NZ_TYPES[t].short}</span>${num('A', t)}${bar(t)}${num('B', t)}</div>`;
      });
      return h + `<div class="nz-crow tot"><span>Total</span>${num('A', kind)}${bar(kind)}${num('B', kind)}</div></div>`;
    };
    let h = group('console', 'Consoles') + group('lib', 'Liberações');
    if(c.none) h += `<p class="nz-pending">${c.none} liberaç${c.none === 1 ? 'ão' : 'ões'} ainda sem pessoa</p>`;
    return `<section class="nz-counters">${h}</section>`;
  }

  function monthBarHTML(){
    const months = (meta && meta.months) || [];
    return '<div class="month-bar">' + months.map(k => `<button class="month-pill ${k === activeMonth ? 'active' : ''}" data-nz="month" data-k="${k}">${monthLabel(k)}</button>`).join('')
      + '<button class="month-add-btn" data-nz="addmonth">+ novo mês</button></div>';
  }

  function render(){
    if(!started) return;
    if(drag && drag.on){ renderPending = true; return; }
    let h = '';
    if(metaState === 'loading' || metaState === 'idle'){
      h = '<div class="nz-empty">Carregando a escala de neuro…</div>';
    } else if(metaState === 'error'){
      h = '<div class="nz-empty">Não foi possível carregar a escala de neuro. Confira a conexão e recarregue a página.</div>';
    } else if(metaState === 'missing'){
      h = `<div class="nz-empty">A escala de neuro ainda não foi criada.<br>Ela começa em ${monthLabel(FIRST_MONTH)}, com a escala base (feriados em 24, 25 e 31).<br><button class="login-btn" data-nz="create">${loggedIn() ? 'Criar escala de ' + monthLabel(FIRST_MONTH) : 'Entrar com Google para criar'}</button></div>`;
    } else {
      h = monthBarHTML();
      if(!month){
        h += '<div class="nz-empty">Carregando ' + monthLabel(activeMonth) + '…</div>';
      } else if(month.error){
        h += '<div class="nz-empty">Não foi possível carregar ' + monthLabel(activeMonth) + '. Confira a conexão e recarregue a página.</div>';
      } else if(month.missing){
        h += `<div class="nz-empty">A escala de ${monthLabel(activeMonth)} ainda não tem atividades.<br><button class="login-btn" data-nz="seedmonth">Montar com a escala base</button></div>`;
      } else {
        LIST = activeCards();
        const c = counts(LIST);
        h += '<div class="nz-toolbar">'
          + '<div class="nz-views">' + VIEWS.map(v => `<button class="${v.n === view ? 'on' : ''}" data-nz="view" data-v="${v.n}">${v.name}</button>`).join('') + '</div>'
          + `<span class="nz-lg"><i class="nz-sw a"></i>${esc(pname('A'))}</span><span class="nz-lg"><i class="nz-sw b"></i>${esc(pname('B'))}</span>`
          + '<span class="nz-lg"><i class="nz-shape"></i>console</span><span class="nz-lg"><i class="nz-shape lib"></i>liberação</span>'
          + `<span class="nz-spacer"></span><button class="nz-btn" data-nz="undo" ${undo.length ? '' : 'disabled'}>↺ desfazer</button></div>`;
        h += '<p class="nz-hint">As três visões mostram a mesma escala: o que muda em uma aparece nas outras e para todo mundo com o site aberto. '
          + (loggedIn()
            ? 'Arraste um card para a outra pessoa no mesmo turno, ou use <b>⇄</b> (passar), <b>+</b> (as duas na liberação) e <b>×</b> (tirar). Passe o mouse no dia para marcar feriado.'
            : 'Entre com Google para editar.') + '</p>';
        h += countersHTML(c);
        const body = view === 1 ? viewDividido() : view === 3 ? viewLimpo() : viewEspelhado(c);
        h += `<div id="nz-view" class="nz-v${view}">${body}</div>`;
        h += `<div class="foot-note">Feriados: ${Object.keys(month.holidays).map(Number).sort((a, b) => a - b).join(', ') || 'nenhum marcado'}. Seg, Ter, Sex e a tarde de Qui ficam com a pessoa da semana; a manhã de Qua e de Qui fica com a outra; as duas alternam a cada semana. Consoles têm uma pessoa só; liberações podem ter as duas.</div>`;
        prevCounts = c;
      }
    }
    root.innerHTML = h;
  }

  // ---------- toast ----------
  const toastEl = document.createElement('div');
  toastEl.id = 'nz-toast';
  document.body.appendChild(toastEl);
  let toastTimer;
  function toast(msg){
    toastEl.textContent = msg;
    toastEl.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('on'), 2200);
  }

  // ---------- arrastar (mouse e toque) ----------
  document.addEventListener('pointerdown', e => {
    const card = e.target.closest('#neuro .nz-card');
    if(!card || e.target.closest('button') || e.button > 0) return;
    drag = { id: card.dataset.id, from: card.dataset.from, slot: card.dataset.slot, el: card, x0: e.clientX, y0: e.clientY, on: false };
  });
  document.addEventListener('pointermove', e => {
    if(!drag) return;
    if(!drag.on){
      if(Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) < 6) return;
      if(!loggedIn()){ drag = null; requireAuth(); return; }
      const r = drag.el.getBoundingClientRect();
      drag.dx = drag.x0 - r.left; drag.dy = drag.y0 - r.top;
      drag.ghost = drag.el.cloneNode(true);
      drag.ghost.classList.add('nz-ghost');
      drag.ghost.style.width = r.width + 'px';
      (document.getElementById('nz-view') || root).appendChild(drag.ghost);
      drag.el.classList.add('src');
      document.body.classList.add('nz-dragging');
      root.querySelectorAll('[data-nz-lane]').forEach(l => {
        if(l.dataset.slot === drag.slot && l.dataset.person !== drag.from) l.classList.add('can-drop');
      });
      drag.on = true;
    }
    e.preventDefault();
    drag.ghost.style.left = (e.clientX - drag.dx) + 'px';
    drag.ghost.style.top = (e.clientY - drag.dy) + 'px';
    const over = laneAt(e);
    root.querySelectorAll('.nz-lane.over').forEach(l => { if(l !== over) l.classList.remove('over'); });
    if(over) over.classList.add('over');
    if(e.clientY < 50) window.scrollBy(0, -14); else if(e.clientY > innerHeight - 50) window.scrollBy(0, 14);
  });
  function laneAt(e){
    const el = document.elementFromPoint(e.clientX, e.clientY);
    return el && el.closest('#neuro [data-nz-lane].can-drop');
  }
  function endDrag(){
    if(drag.ghost) drag.ghost.remove();
    drag.el.classList.remove('src');
    document.body.classList.remove('nz-dragging');
    root.querySelectorAll('.can-drop, .over').forEach(l => l.classList.remove('can-drop', 'over'));
  }
  document.addEventListener('pointerup', e => {
    if(!drag) return;
    const d = drag;
    if(d.on){
      const target = laneAt(e);
      endDrag();
      drag = null;
      if(target) moveCard(d.id, d.from, target.dataset.person);
      if(renderPending){ renderPending = false; render(); }
    }
    drag = null;
  });
  document.addEventListener('pointercancel', () => {
    if(drag && drag.on){ endDrag(); drag = null; if(renderPending){ renderPending = false; render(); } }
    drag = null;
  });

  // ---------- cliques ----------
  root.addEventListener('click', e => {
    const b = e.target.closest('[data-nz]');
    if(!b) return;
    const act = b.dataset.nz;
    if(act === 'view'){
      view = +b.dataset.v;
      try{ localStorage.setItem('escalaUsg.neuroView', view); }catch(err){}
      prevCounts = null;
      render();
      return;
    }
    if(act === 'month'){ if(b.dataset.k !== activeMonth) switchMonth(b.dataset.k); return; }
    if(act === 'addmonth'){ addNextMonth(); return; }
    if(act === 'create'){ if(!loggedIn()){ signInWithGoogle(); return; } createInitial(); return; }
    if(act === 'seedmonth'){ createMonth(activeMonth); return; }
    if(act === 'undo'){ doUndo(); return; }
    if(act === 'hol'){ toggleHoliday(+b.dataset.day); return; }
    const card = b.closest('.nz-card');
    if(!card) return;
    const id = card.dataset.id, from = card.dataset.from;
    if(act === 'swap') moveCard(id, from, other(from));
    else if(act === 'assign') moveCard(id, '', b.dataset.p);
    else if(act === 'add') addPerson(id, b.dataset.p);
    else if(act === 'remove') moveCard(id, from, '');
  });

  // ---------- troca de tópico (Escala USG × Estágio de Neuro) ----------
  const heroTitle = document.getElementById('hero-title');
  const heroSub = document.getElementById('hero-sub');
  const original = { title: heroTitle ? heroTitle.textContent : '', sub: heroSub ? heroSub.textContent : '' };
  const switchEl = document.getElementById('topic-switch');

  function setTopic(topic){
    document.body.dataset.topic = topic;
    if(switchEl) switchEl.querySelectorAll('button').forEach(btn => btn.classList.toggle('active', btn.dataset.topic === topic));
    if(topic === 'neuro'){
      if(heroTitle) heroTitle.textContent = 'Escala do estágio de Neuro';
      if(heroSub) heroSub.textContent = 'Consoles e liberações do estágio de neuro, mês a mês. Troque as atividades entre as duas pessoas e acompanhe o contador.';
      start();
      render();
    } else {
      if(heroTitle) heroTitle.textContent = original.title;
      if(heroSub) heroSub.textContent = original.sub;
    }
    try{ localStorage.setItem('escalaUsg.topic', topic); }catch(e){}
    const url = topic === 'neuro' ? '#neuro' : location.pathname + location.search;
    try{ history.replaceState(null, '', url); }catch(e){}
  }

  if(switchEl) switchEl.addEventListener('click', e => {
    const btn = e.target.closest('button[data-topic]');
    if(btn) setTopic(btn.dataset.topic);
  });
  window.addEventListener('hashchange', () => { if(location.hash === '#neuro') setTopic('neuro'); });

  let initialTopic = 'usg';
  if(location.hash === '#neuro') initialTopic = 'neuro';
  else { try{ if(localStorage.getItem('escalaUsg.topic') === 'neuro') initialTopic = 'neuro'; }catch(e){} }
  setTopic(initialTopic);
})();
