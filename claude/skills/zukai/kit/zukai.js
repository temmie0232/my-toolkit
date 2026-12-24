/* zukai: 図解キット。部品の組み立て・矢印・ステップ送り */
(() => {
'use strict';
const stage = document.querySelector('z-stage');
const $$ = (s, r = stage) => [...r.querySelectorAll(s)];
const NS = 'http://www.w3.org/2000/svg';
const lines = s => s.split('\n').map(x => x.trim()).filter(Boolean);
const h = (tag, attrs = {}, html = '') => {
  const e = document.createElement(tag);
  for (const k in attrs) if (attrs[k] != null && attrs[k] !== false) e.setAttribute(k, attrs[k] === true ? '' : attrs[k]);
  e.innerHTML = html;
  return e;
};
const err = msg => {
  let box = stage.querySelector('.z-err');
  if (!box) { box = h('div', { class: 'z-err' }); stage.prepend(box); }
  box.textContent += (box.textContent ? '\n' : '') + msg;
  console.warn('[zukai] ' + msg);
};

/* ---------- アイコン（24x24 の線画） ---------- */
const ICON = {
  pc: 'M3 5h18v11H3z M9 20h6 M12 16v4',
  server: 'M4 4h16v6H4z M4 14h16v6H4z M7.5 7h.01 M7.5 17h.01',
  db: 'M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3z M4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6 M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3',
  router: 'M12 3a9 9 0 100 18 9 9 0 000-18z M8.5 9.5L6 12l2.5 2.5 M15.5 9.5L18 12l-2.5 2.5 M6 12h12',
  switch: 'M3 8h18v8H3z M7 11h6 M11 9.5l2 1.5 M17 13h-6 M13 14.5L11 13',
  fw: 'M3 5h18v14H3z M3 9.7h18 M3 14.3h18 M9 5v4.7 M15 5v4.7 M6 9.7v4.6 M12 9.7v4.6 M18 9.7v4.6 M9 14.3V19 M15 14.3V19',
  cloud: 'M7 18a4 4 0 01-.5-8 5.5 5.5 0 0110.6-1.3A4.5 4.5 0 0117.5 18z',
  user: 'M12 12a4 4 0 100-8 4 4 0 000 8z M4 21c0-4 3.6-6 8-6s8 2 8 6',
  users: 'M9 12a3.5 3.5 0 100-7 3.5 3.5 0 000 7z M2 20c0-3.5 3-5 7-5s7 1.5 7 5 M16 5.2a3.5 3.5 0 010 6.6 M18 15.3c2.4.5 4 1.9 4 4.7',
  vm: 'M3 4h18v12H3z M8 20h8 M12 16v4 M9 8.2l3-1.5 3 1.5v3.6l-3 1.5-3-1.5z',
  storage: 'M3 6h18v4H3z M3 10h18v4H3z M3 14h18v4H3z M6 8h.01 M6 12h.01 M6 16h.01',
  lb: 'M12 3v6 M12 9l-7 6 M12 9l7 6 M12 9v6 M3 15h4v5H3z M10 15h4v5h-4z M17 15h4v5h-4z',
  key: 'M8 14a4 4 0 100-8 4 4 0 000 8z M12 10h9 M18 10v3 M21 10v2',
  lock: 'M6 11h12v9H6z M8.5 11V8a3.5 3.5 0 017 0v3',
  shield: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z',
  doc: 'M6 3h8l4 4v14H6z M14 3v4h4 M9 12h6 M9 16h6',
  mail: 'M3 6h18v12H3z M3 7l9 6 9-6',
  globe: 'M12 3a9 9 0 100 18 9 9 0 000-18z M3 12h18 M12 3c3 3 3 15 0 18 M12 3c-3 3-3 15 0 18',
  app: 'M3 5h18v14H3z M3 9h18 M6 7h.01 M9 7h.01',
  phone: 'M8 3h8v18H8z M11 18h2',
  clock: 'M12 3a9 9 0 100 18 9 9 0 000-18z M12 7v5l3 2',
  building: 'M5 21V4h9v17 M14 9h5v12 M8 8h3 M8 12h3 M8 16h3 M3 21h18',
  gear: 'M12 15a3 3 0 100-6 3 3 0 000 6z M12 3v3 M12 18v3 M3 12h3 M18 12h3 M5.6 5.6l2.2 2.2 M16.2 16.2l2.2 2.2 M18.4 5.6l-2.2 2.2 M7.8 16.2l-2.2 2.2',
  warn: 'M12 3l10 17H2z M12 10v4 M12 17h.01',
};
const icon = n => ICON[n] ? `<svg class="z-ic" viewBox="0 0 24 24"><path d="${ICON[n]}"/></svg>` : '';

/* ---------- ステップ ---------- */
const steps = [];
const step = (cap, o = {}) => steps.push({ cap, hl: o.hl || [], flow: o.flow || [], show: o.show || [], mark: o.mark || [] });

/* ---------- 部品: 表 ---------- */
function table(el, i) {
  if (!el.id) el.id = 'tbl' + i;
  const id = el.id, rows = lines(el.innerHTML).map(l => l.split('|').map(s => s.trim()));
  const head = rows.shift() || [], cols = head.map(c => c.replace(/^[*^]+/, ''));
  let t = (el.getAttribute('name') ? `<div class="z-t-name">${el.getAttribute('name')}</div>` : '') + '<table class="z-t">';
  t += '<thead><tr>' + head.map((c, k) => `<th class="${c[0] === '*' ? 'pk' : c[0] === '^' ? 'fk' : ''}" data-ref="${id}:${cols[k]}">${cols[k]}</th>`).join('') + '</tr></thead><tbody>';
  rows.forEach((r, ri) => {
    t += `<tr data-ref="${id}:${ri + 1}">` + r.map((c, k) => {
      const cls = /^[○◯〇]$/.test(c) ? 'ok' : /^[×✕]$/.test(c) ? 'ng' : c === '△' ? 'so' : '';
      return `<td class="${cls}" data-ref="${id}:${ri + 1}:${cols[k]}" data-col="${id}:${cols[k]}">${c}</td>`;
    }).join('') + '</tr>';
  });
  el.innerHTML = t + '</tbody></table>';
}

/* ---------- 部品: シーケンス ---------- */
function seq(el, i) {
  const actors = [], meta = {}, items = [];
  const actor = n => { if (!actors.includes(n)) actors.push(n); return actors.indexOf(n); };
  for (const raw of lines(el.innerHTML)) {
    const l = raw.replace(/-&gt;/g, '->');
    let m;
    if ((m = l.match(/^@\s*(\S+)(?:\s+(\S+))?(?:\s+(\S+))?/))) { actor(m[1]); meta[m[1]] = { icon: m[2], c: m[3] }; continue; }
    if ((m = l.match(/^note\s+(\S+)\s*:\s*(.*)$/))) { const p = m[2].split('|').map(s => s.trim()); items.push({ note: 1, a: actor(m[1]), label: p[0], cap: p[1] }); continue; }
    if ((m = l.match(/^(\S+)\s*(-->|->)\s*(\S+)\s*:\s*(.*)$/))) {
      const p = m[4].split('|').map(s => s.trim());
      items.push({ a: actor(m[1]), b: actor(m[3]), dashed: m[2] === '-->', label: p[0], cap: p[1], c: p[2] });
      continue;
    }
    err('z-seq: 読めない行 ' + raw);
  }
  el.innerHTML = '';
  el.style.gridTemplateColumns = `repeat(${actors.length * 2},minmax(84px,1fr))`;
  const aEl = actors.map((n, k) => {
    const mt = meta[n] || {};
    const b = h('z-box', { icon: mt.icon, c: mt.c || 'gray', style: `grid-column:${2 * k + 1}/span 2` }, n);
    el.append(b, h('i', { class: 'z-life', style: `grid-column:${2 * k + 1}/span 2;grid-row:2/span ${Math.max(1, items.length)}` }));
    return b;
  });
  const auto = !el.hasAttribute('nostep');
  items.forEach((it, k) => {
    let e;
    if (it.note || it.a === it.b) {
      e = h('div', { class: 'z-snote', style: `grid-column:${2 * it.a + 1}/span 2;grid-row:${k + 2}`, hide: auto }, it.label);
    } else {
      const lo = Math.min(it.a, it.b), hi = Math.max(it.a, it.b);
      e = h('div', { class: 'z-msg' + (it.dashed ? ' dashed' : '') + (it.b < it.a ? ' rev' : ''), c: it.c, hide: auto,
        style: `grid-column:${2 * lo + 2}/${2 * hi + 2};grid-row:${k + 2}` }, `<span>${it.label}</span><b class="z-arrow"></b>`);
    }
    el.append(e);
    if (auto) step(it.cap || it.label, { hl: [e, aEl[it.a], aEl[it.b == null ? it.a : it.b]] });
  });
}

/* ---------- 部品: アローダイアグラム ---------- */
function pert(el, i) {
  if (!el.id) el.id = 'pert' + i;
  const id = el.id, unit = el.getAttribute('unit') || '日', names = [], E = [], fix = {};
  const node = n => { if (!names.includes(n)) names.push(n); return n; };
  for (const l of lines(el.textContent)) {
    let m;
    if ((m = l.match(/^@\s*(\S+)\s+(-?[\d.]+)\s+(-?[\d.]+)/))) { fix[node(m[1])] = [+m[2], +m[3]]; continue; }
    if ((m = l.match(/^(\S+)\s*(-->|->)\s*(\S+)(?:\s*:\s*(\S+)(?:\s+([\d.]+))?)?$/))) {
      E.push({ u: node(m[1]), v: node(m[3]), dummy: m[2] === '-->', name: m[4] || '', d: +(m[5] || 0) });
      continue;
    }
    err('z-pert: 読めない行 ' + l);
  }
  const inE = n => E.filter(e => e.v === n), outE = n => E.filter(e => e.u === n);
  const order = [], deg = {};
  names.forEach(n => (deg[n] = inE(n).length));
  const q = names.filter(n => !deg[n]);
  while (q.length) { const n = q.shift(); order.push(n); outE(n).forEach(e => { if (!--deg[e.v]) q.push(e.v); }); }
  if (order.length < names.length) return err('z-pert: 矢印が循環している');
  const col = {}, row = {}, ET = {}, LT = {};
  order.forEach(n => {
    const a = inE(n);
    col[n] = a.length ? Math.max(...a.map(e => col[e.u] + 1)) : 0;
    ET[n] = a.length ? Math.max(...a.map(e => ET[e.u] + e.d)) : 0;
  });
  const T = Math.max(...names.map(n => ET[n]));
  [...order].reverse().forEach(n => { const o = outE(n); LT[n] = o.length ? Math.min(...o.map(e => LT[e.v] - e.d)) : T; });
  for (let c = 0; c <= Math.max(...names.map(n => col[n])); c++) {
    const ns = names.filter(n => col[n] === c);
    const bc = n => { const a = inE(n); return a.length ? a.reduce((s, e) => s + row[e.u], 0) / a.length : 0; };
    ns.map(n => [n, bc(n)]).sort((a, b) => a[1] - b[1]).forEach(([n], k) => (row[n] = k - (ns.length - 1) / 2));
  }
  names.forEach(n => { if (fix[n]) [col[n], row[n]] = fix[n]; });
  const DX = 170, DY = 112, S = 56, TOP = 30;
  const minR = Math.min(...names.map(n => row[n])), maxR = Math.max(...names.map(n => row[n]));
  const minC = Math.min(...names.map(n => col[n])), maxC = Math.max(...names.map(n => col[n]));
  el.innerHTML = '';
  const tools = h('div', { class: 'z-ptools' }, '表示:');
  const canvas = h('div', { class: 'z-pcanvas', style: `width:${(maxC - minC) * DX + S}px;height:${(maxR - minR) * DY + S + TOP}px` });
  const nEl = {}, etEl = {}, ltEl = {};
  names.forEach(n => {
    const b = h('z-box', { round: true, id: `${id}-${n}`, style: `left:${(col[n] - minC) * DX}px;top:${(row[n] - minR) * DY + TOP}px` }, n);
    etEl[n] = h('span', { class: 'z-et', hide: true }, ET[n]);
    ltEl[n] = h('span', { class: 'z-lt', hide: true }, LT[n]);
    b.append(etEl[n], ltEl[n]);
    canvas.append((nEl[n] = b));
  });
  E.forEach(e => {
    e.crit = ET[e.u] === LT[e.u] && ET[e.v] === LT[e.v] && ET[e.u] + e.d === ET[e.v];
    // ほかの結合点の上を通る矢印は、その結合点と反対側へ曲げてよける
    const P = n => ({ x: col[n] * DX, y: row[n] * DY }), a = P(e.u), b = P(e.v), len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const nx = -(b.y - a.y) / len, ny = (b.x - a.x) / len;
    let bend = 0;
    names.forEach(n => {
      if (n === e.u || n === e.v || bend) return;
      const p = P(n), t = ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) / (len * len), off = (p.x - a.x) * nx + (p.y - a.y) * ny;
      if (t > 0.05 && t < 0.95 && Math.abs(off) < S * 0.8) bend = off > 0 ? -90 : 90;
    });
    e.el = h('z-link', { from: `${id}-${e.u}`, to: `${id}-${e.v}`, dashed: e.dummy, bend: bend || null, label: e.dummy ? null : `${e.name} ${e.d}` });
    canvas.append(e.el);
  });
  [['et', '最早結合点時刻', 'blue'], ['lt', '最遅結合点時刻', 'purple'], ['cp', 'クリティカルパス', 'red']].forEach(([k, label]) => {
    const b = h('button', { class: 'z-btn', type: 'button' }, label);
    b.onclick = () => {
      const on = b.classList.toggle('on');
      if (k === 'cp') E.forEach(e => e.el.classList.toggle('z-crit', on && e.crit));
      else el.classList.toggle('t-' + k, on);
      draw();
    };
    tools.append(b);
  });
  el.append(tools, canvas);
  if (!el.hasAttribute('steps')) return;
  step(`丸が結合点（作業の区切り）、矢印が作業で、数字はかかる${unit}数` + (E.some(e => e.dummy) ? `。点線はダミー作業（${unit}数 0 で、順番だけを表す）` : ''));
  order.forEach(n => {
    const a = inE(n);
    const cap = !a.length ? `結合点 ${n} は出発点なので、最早結合点時刻（いちばん早く着ける時刻）は <b>0</b>`
      : a.length === 1 ? `結合点 ${n} の最早 = ${ET[a[0].u]}＋${a[0].d} = <b>${ET[n]}</b>`
      : `結合点 ${n} の最早 = max(${a.map(e => `${e.u}から ${ET[e.u]}＋${e.d}＝${ET[e.u] + e.d}`).join('、')}) = <b>${ET[n]}</b>。入ってくる作業が全部終わらないと進めないので大きいほう`;
    step(cap, { hl: [nEl[n], etEl[n], ...a.map(e => nEl[e.u])], flow: a.map(e => e.el) });
  });
  [...order].reverse().forEach(n => {
    const o = outE(n);
    const cap = !o.length ? `結合点 ${n} は終点。最遅結合点時刻（ここまでに着けば全体が遅れない時刻）は最早と同じ <b>${T}</b>`
      : o.length === 1 ? `結合点 ${n} の最遅 = ${LT[o[0].v]}－${o[0].d} = <b>${LT[n]}</b>`
      : `結合点 ${n} の最遅 = min(${o.map(e => `${e.v}へ ${LT[e.v]}－${e.d}＝${LT[e.v] - e.d}`).join('、')}) = <b>${LT[n]}</b>。後ろのどの作業も遅らせないために小さいほう`;
    step(cap, { hl: [nEl[n], ltEl[n], ...o.map(e => nEl[e.v])], flow: o.map(e => ({ el: e.el, rev: true })) });
  });
  const crit = E.filter(e => e.crit).sort((a, b) => ET[a.u] - ET[b.u]);
  const branch = names.some(n => crit.filter(e => e.u === n).length > 1);
  const acts = crit.filter(e => !e.dummy).map(e => e.name);
  step(`最早と最遅が同じ（余裕 0 の）結合点を結ぶ経路がクリティカルパス。` + (branch ? `複数あり、通る作業は <b>${acts.join('・')}</b>` : `<b>${acts.join(' → ')}</b>`) + `。全体は <b>${T}${unit}</b>`,
    { hl: [...crit.map(e => e.el), ...names.filter(n => ET[n] === LT[n]).map(n => nEl[n])], mark: crit.map(e => e.el) });
}

/* ---------- 部品: ガント ---------- */
function gantt(el, i) {
  if (!el.id) el.id = 'gantt' + i;
  const unit = el.getAttribute('unit') || '', rows = new Map();
  let now = null;
  for (const l of lines(el.textContent)) {
    const p = l.split(/\s+/);
    if (p[0] === 'now') { now = +p[1]; continue; }
    if (p.length < 3 || isNaN(+p[1]) || isNaN(+p[2])) { err('z-gantt: 読めない行 ' + l); continue; }
    if (!rows.has(p[0])) rows.set(p[0], []);
    rows.get(p[0]).push({ s: +p[1], e: +p[2], c: p[3] });
  }
  const max = +el.getAttribute('max') || Math.max(1, ...[...rows.values()].flat().map(b => b.e));
  const tick = max <= 12 ? 1 : max <= 30 ? 5 : max <= 60 ? 10 : Math.ceil(max / 60) * 10;
  const pct = v => (v / max * 100) + '%';
  let t = '';
  [...rows].forEach(([name, bars], k) => {
    t += `<span class="z-g-name">${name}</span><div class="z-g-track" style="--tick:${100 / max * (max <= 30 ? 1 : tick)}%">`
      + bars.map(b => `<i class="z-g-bar" ${b.c ? `c="${b.c}"` : ''} data-ref="${el.id}:${name}" style="left:${pct(b.s)};width:${pct(b.e - b.s)}">${b.e - b.s}${unit}</i>`).join('')
      + (now != null ? `<i class="z-g-now" style="left:${pct(now)}"></i>` : '') + '</div>';
  });
  t += '<span></span><div class="z-g-axis">';
  for (let v = 0; v <= max; v += tick) t += `<i style="left:${pct(v)}">${v}</i>`;
  el.innerHTML = t + '</div>';
}

/* ---------- 部品: 時系列 ---------- */
function timeline(el, i) {
  if (!el.id) el.id = 'tl' + i;
  el.innerHTML = lines(el.innerHTML).map((l, k) => {
    const p = l.split('|').map(s => s.trim());
    return `<div class="z-tl-item" ${p[2] ? `c="${p[2]}"` : ''} data-ref="${el.id}:${k + 1}"><b>${p[0]}</b>${p[1] || ''}</div>`;
  }).join('');
}

/* ---------- 部品: IP アドレスのビット ---------- */
function bits(el) {
  const m = (el.getAttribute('ip') || '').match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)\/(\d+)$/);
  if (!m) return err('z-bits: ip="10.0.0.0/24" の形で書く');
  const ip = ((+m[1] << 24) | (+m[2] << 16) | (+m[3] << 8) | +m[4]) >>> 0, az = el.hasAttribute('azure');
  const dot = x => [x >>> 24, (x >>> 16) & 255, (x >>> 8) & 255, x & 255].join('.');
  const render = n => {
    const mask = n ? (0xFFFFFFFF << (32 - n)) >>> 0 : 0, net = (ip & mask) >>> 0, bc = (net | ~mask) >>> 0, total = 2 ** (32 - n);
    const bin = net.toString(2).padStart(32, '0');
    let t = '<div class="z-b-row">';
    for (let o = 0; o < 4; o++) {
      t += '<div class="z-b-oct"><div>';
      for (let b = 0; b < 8; b++) t += `<i class="${o * 8 + b < n ? 'n' : 'h'}">${bin[o * 8 + b]}</i>`;
      t += `</div>${(net >>> (24 - o * 8)) & 255}</div>`;
    }
    t += `</div><div class="z-b-ctl">/${n}<input type="range" min="1" max="32" value="${n}"><span style="font-weight:400;color:var(--mut)">動かすと区切りが変わる</span></div>`
      + '<table class="z-b-info">'
      + `<tr><td>ネットワーク部（青）</td><td>${n} ビット。どのネットワークかを表す</td></tr>`
      + `<tr><td>ホスト部（黄）</td><td>${32 - n} ビット。その中のどの機器かを表す</td></tr>`
      + `<tr><td>サブネットマスク</td><td>${dot(mask)}</td></tr>`
      + `<tr><td>アドレスの数</td><td>2 の ${32 - n} 乗 = ${total.toLocaleString()} 個（${dot(net)} 〜 ${dot(bc)}）</td></tr>`
      + (az ? `<tr><td>Azure で使える数</td><td>${Math.max(0, total - 5).toLocaleString()} 個（先頭 4 個と最後の 1 個を Azure が予約する）</td></tr>`
            : `<tr><td>機器に振れる数</td><td>${Math.max(0, total - 2).toLocaleString()} 個（先頭＝ネットワーク自身、最後＝全員宛て、の 2 個を除く）</td></tr>`)
      + '</table>';
    el.innerHTML = t;
    el.querySelector('input').oninput = e => { render(+e.target.value); el.querySelector('input').focus(); draw(); };
  };
  render(+m[5]);
}

/* ---------- 部品: ステップの台本 ---------- */
function script(el) {
  for (const l of lines(el.innerHTML)) {
    const p = l.split('|').map(s => s.trim()), o = {};
    p.slice(1).forEach(x => {
      const m = x.match(/^(hl|flow|show|mark)\s*:\s*(.*)$/);
      if (m) o[m[1]] = m[2].replace(/&gt;/g, '>').replace(/&amp;/g, '&').split(/[\s,]+/).filter(Boolean);
      else err('z-steps: 読めない指定 ' + x);
    });
    step(p[0], o);
  }
}

const build = { 'z-table': table, 'z-seq': seq, 'z-pert': pert, 'z-gantt': gantt, 'z-timeline': timeline, 'z-bits': bits, 'z-steps': script };
$$(Object.keys(build).join(',')).forEach((el, i) => build[el.localName](el, i));

/* ---------- 箱・枠の飾り ---------- */
$$('z-box').forEach(b => {
  if (b.getAttribute('icon')) b.insertAdjacentHTML('afterbegin', icon(b.getAttribute('icon')));
  if (b.getAttribute('sub')) b.insertAdjacentHTML('beforeend', `<small>${b.getAttribute('sub')}</small>`);
});
$$('z-group').forEach(g => {
  const lab = h('z-label', {}, icon(g.getAttribute('icon')) + (g.getAttribute('label') || ''));
  g.prepend(lab);
  g.style.minWidth = (lab.offsetWidth + 28) + 'px';
});
$$('[gap]').forEach(e => e.style.setProperty('--gap', e.getAttribute('gap') + 'px'));
$$('[cols]').forEach(e => e.style.setProperty('--cols', e.getAttribute('cols')));
$$('[w]').forEach(e => { e.style.minWidth = e.getAttribute('w') + 'px'; });

/* ---------- 参照の解決 ---------- */
const links = [];
const linkOf = el => links.find(L => L.el === el);
function all(ref) {
  if (ref instanceof Element) return [ref];
  if (ref && ref.el) return [ref.el];
  ref = String(ref).trim();
  const e = document.getElementById(ref);
  if (e) return [e];
  if (ref.includes('>')) { const f = findFlow(ref); return f ? [f.L.el] : []; }
  const q = JSON.stringify(ref);
  return $$(`[data-ref=${q}],[data-col=${q}]`);
}
function findFlow(x) {
  if (x instanceof Element) { const L = linkOf(x); return L ? { L, rev: false } : null; }
  if (x && x.el) { const L = linkOf(x.el); return L ? { L, rev: !!x.rev } : null; }
  const byId = links.find(L => L.el.id && L.el.id === x);
  if (byId) return { L: byId, rev: false };
  const [a, b] = String(x).split('>');
  let L = links.find(k => k.from === a && k.to === b);
  if (L) return { L, rev: false };
  L = links.find(k => k.from === b && k.to === a);
  return L ? { L, rev: true } : null;
}

/* ---------- 矢印 ---------- */
const svg = document.createElementNS(NS, 'svg');
svg.setAttribute('class', 'z-links');
stage.append(svg);
$$('z-link').forEach(el => {
  const g = document.createElementNS(NS, 'g');
  g.setAttribute('class', 'z-l' + (el.hasAttribute('dashed') ? ' dashed' : ''));
  if (el.getAttribute('c')) g.setAttribute('c', el.getAttribute('c'));
  const mk = (t, c) => { const e = document.createElementNS(NS, t); e.setAttribute('class', c); g.append(e); return e; };
  const L = { el, g, from: el.getAttribute('from'), to: el.getAttribute('to'), path: mk('path', 'z-p'), h1: mk('path', 'z-h'), h2: mk('path', 'z-h'), text: mk('text', ''),
    fs: el.getAttribute('fs'), ts: el.getAttribute('ts'), bend: +el.getAttribute('bend') || 0,
    elbow: el.hasAttribute('elbow') ? (el.getAttribute('elbow') || 'hv') : null,
    both: el.hasAttribute('both'), line: el.hasAttribute('line'), lpos: +el.getAttribute('lpos') || 0.5 };
  L.text.textContent = el.getAttribute('label') || '';
  svg.append(g);
  links.push(L);
});
const side = (r, s, p) => s === 't' ? { x: r.cx, y: r.y - p } : s === 'b' ? { x: r.cx, y: r.y + r.h + p } : s === 'l' ? { x: r.x - p, y: r.cy } : { x: r.x + r.w + p, y: r.cy };
function exit(r, ox, oy, tx, ty, p) {
  const x0 = r.cx + ox, y0 = r.cy + oy, dx = tx - x0, dy = ty - y0, len = Math.hypot(dx, dy) || 1;
  if (r.round) { const rad = Math.min(r.w, r.h) / 2 + p; return { x: r.cx + dx / len * rad, y: r.cy + dy / len * rad }; }
  let t = Infinity;
  if (dx > 0) t = Math.min(t, (r.x + r.w + p - x0) / dx); else if (dx < 0) t = Math.min(t, (r.x - p - x0) / dx);
  if (dy > 0) t = Math.min(t, (r.y + r.h + p - y0) / dy); else if (dy < 0) t = Math.min(t, (r.y - p - y0) / dy);
  if (!isFinite(t)) t = 0;
  return { x: x0 + dx * t, y: y0 + dy * t };
}
const unit = (a, b) => { const dx = b.x - a.x, dy = b.y - a.y, l = Math.hypot(dx, dy) || 1; return { x: dx / l, y: dy / l }; };
const head = (p, u) => `M${p.x} ${p.y}L${p.x - u.x * 11 - u.y * 5.5} ${p.y - u.y * 11 + u.x * 5.5}L${p.x - u.x * 11 + u.y * 5.5} ${p.y - u.y * 11 - u.x * 5.5}Z`;
function draw() {
  const s = stage.getBoundingClientRect();
  svg.setAttribute('width', stage.scrollWidth);
  svg.setAttribute('height', stage.scrollHeight);
  const R = el => { const r = el.getBoundingClientRect(); return { x: r.left - s.left, y: r.top - s.top, w: r.width, h: r.height, cx: r.left - s.left + r.width / 2, cy: r.top - s.top + r.height / 2, round: el.hasAttribute('round') }; };
  const hidden = el => !!el.closest('[hide]:not(.z-on)');
  const pairs = {};
  links.forEach(L => {
    L.a = all(L.from)[0]; L.b = all(L.to)[0];
    L.skip = !L.a || !L.b;
    if (L.skip) { if (!L.warned) { L.warned = 1; err(`z-link: 「${!L.a ? L.from : L.to}」が見つからない`); } L.g.style.display = 'none'; return; }
    L.key = [L.from, L.to].sort().join('\u0000');
    (pairs[L.key] = pairs[L.key] || []).push(L);
  });
  links.forEach(L => {
    if (L.skip) return;
    const off = hidden(L.el) || hidden(L.a) || hidden(L.b);
    L.g.style.display = off ? 'none' : '';
    for (const c of ['z-hl', 'z-crit', 'z-mark']) L.g.classList.toggle(c, L.el.classList.contains(c));
    L.g.classList.toggle('z-crit', L.el.classList.contains('z-crit') || L.el.classList.contains('z-mark'));
    if (off) return;
    const A = R(L.a), B = R(L.b), P = 4;
    let p1, p2, c = null, k = null;
    if (L.elbow) {
      if (L.elbow !== 'vh') { p1 = side(A, B.cx > A.cx ? 'r' : 'l', P); p2 = side(B, A.cy < B.cy ? 't' : 'b', P); k = { x: p2.x, y: p1.y }; }
      else { p1 = side(A, B.cy > A.cy ? 'b' : 't', P); p2 = side(B, A.cx < B.cx ? 'l' : 'r', P); k = { x: p1.x, y: p2.y }; }
    } else {
      const grp = pairs[L.key], flip = L.from > L.to ? -1 : 1, u = unit({ x: A.cx, y: A.cy }, { x: B.cx, y: B.cy });
      const o = (grp.indexOf(L) - (grp.length - 1) / 2) * 18, ox = -u.y * flip * o, oy = u.x * flip * o;
      const s1 = L.fs && side(A, L.fs, P), s2 = L.ts && side(B, L.ts, P);
      p1 = s1 || exit(A, ox, oy, s2 ? s2.x : B.cx + ox, s2 ? s2.y : B.cy + oy, P);
      p2 = s2 || exit(B, ox, oy, s1 ? s1.x : A.cx + ox, s1 ? s1.y : A.cy + oy, P);
      if (L.bend) { const v = unit(p1, p2); c = { x: (p1.x + p2.x) / 2 - v.y * L.bend, y: (p1.y + p2.y) / 2 + v.x * L.bend }; }
    }
    const via = c || k, u2 = unit(via || p1, p2), u1 = unit(via || p2, p1);
    const e2 = L.line ? p2 : { x: p2.x - u2.x * 8, y: p2.y - u2.y * 8 }, e1 = L.both ? { x: p1.x - u1.x * 8, y: p1.y - u1.y * 8 } : p1;
    L.path.setAttribute('d', c ? `M${e1.x} ${e1.y}Q${c.x} ${c.y} ${e2.x} ${e2.y}` : k ? `M${e1.x} ${e1.y}L${k.x} ${k.y}L${e2.x} ${e2.y}` : `M${e1.x} ${e1.y}L${e2.x} ${e2.y}`);
    L.h2.setAttribute('d', L.line ? '' : head(p2, u2));
    L.h1.setAttribute('d', L.both ? head(p1, u1) : '');
    if (L.text.textContent) {
      const m = L.path.getPointAtLength(L.path.getTotalLength() * L.lpos);
      const flat = !via && Math.abs(p2.x - p1.x) > Math.abs(p2.y - p1.y) * 2.5;
      L.text.setAttribute('x', m.x);
      L.text.setAttribute('y', m.y - (flat ? 12 : 0));
    }
  });
}

/* ---------- 流れる点 ---------- */
let fgen = 0;
function startFlow(fl) {
  const g = ++fgen;
  $$('.z-dot', svg).forEach(d => d.remove());
  if (!fl.length) return;
  const run = () => {
    if (g !== fgen) return;
    let t = 0;
    fl.forEach(f => {
      const len = f.L.path.getTotalLength(), dur = Math.max(550, Math.min(1300, len * 3.2));
      setTimeout(() => {
        if (g !== fgen) return;
        const d = document.createElementNS(NS, 'circle');
        d.setAttribute('r', 6.5); d.setAttribute('class', 'z-dot');
        d.style.fill = getComputedStyle(f.L.path).stroke;
        svg.append(d);
        const t0 = performance.now();
        const tick = now => {
          const q = Math.min(1, (now - t0) / dur), e = q < .5 ? 2 * q * q : 1 - Math.pow(-2 * q + 2, 2) / 2;
          const pt = f.L.path.getPointAtLength(len * (f.rev ? 1 - e : e));
          d.setAttribute('cx', pt.x); d.setAttribute('cy', pt.y);
          if (q < 1 && g === fgen) requestAnimationFrame(tick); else d.remove();
        };
        requestAnimationFrame(tick);
      }, t);
      t += dur;
    });
    setTimeout(run, t + 900);
  };
  run();
}

/* ---------- ステップ送り ---------- */
let cur = 0, bar = null, timer = null;
function go(k) {
  if (!steps.length) return draw();
  cur = Math.max(0, Math.min(steps.length - 1, k));
  const st = steps[cur], on = new Set();
  for (let i = 0; i <= cur; i++) {
    for (const key of ['show', 'hl', 'mark']) steps[i][key].forEach(r => all(r).forEach(e => on.add(e)));
    steps[i].flow.forEach(r => { const f = findFlow(r); if (f) on.add(f.L.el); });
  }
  $$('[hide]').forEach(e => e.classList.toggle('z-on', on.has(e)));
  $$('.z-hl').forEach(e => e.classList.remove('z-hl'));
  $$('.z-mark').forEach(e => e.classList.remove('z-mark'));
  const fl = st.flow.map(r => findFlow(r) || (err(`flow: 「${r}」の矢印が見つからない`), null)).filter(Boolean);
  const hl = new Set();
  st.hl.forEach(r => { const es = all(r); if (!es.length) err(`hl: 「${r}」が見つからない`); es.forEach(e => hl.add(e)); });
  fl.forEach(f => { hl.add(f.L.el); if (f.L.a) hl.add(f.L.a); if (f.L.b) hl.add(f.L.b); });
  st.mark.forEach(r => all(r).forEach(e => { e.classList.add('z-mark'); hl.add(e); }));
  fl.forEach(f => { all(f.L.from).concat(all(f.L.to)).forEach(e => hl.add(e)); });
  hl.forEach(e => { e.classList.remove('z-hl'); void e.offsetWidth; e.classList.add('z-hl'); });
  stage.classList.toggle('z-focus', hl.size > 0);
  bar.querySelector('.z-cap').innerHTML = st.cap;
  bar.querySelector('.z-count').textContent = `${cur + 1} / ${steps.length}`;
  $$('.z-dots i', bar).forEach((d, i) => { d.className = i === cur ? 'on' : i < cur ? 'done' : ''; });
  draw();
  startFlow(fl);
}
if (steps.length) {
  bar = h('z-bar', {}, '<div class="z-nav"><button class="z-btn" data-a="prev" title="←">◀</button><span class="z-count"></span><button class="z-btn" data-a="next" title="→">▶</button><span class="z-dots">'
    + steps.map(() => '<i></i>').join('') + '</span></div><div class="z-cap"></div><button class="z-btn" data-a="play">自動</button>');
  document.body.append(bar);
  const play = on => {
    clearInterval(timer); timer = null;
    bar.querySelector('[data-a=play]').classList.toggle('on', on);
    if (on) timer = setInterval(() => { if (cur >= steps.length - 1) play(false); else go(cur + 1); }, 3200);
  };
  bar.addEventListener('click', e => {
    const a = e.target.dataset.a;
    if (a === 'prev') go(cur - 1); else if (a === 'next') go(cur + 1); else if (a === 'play') play(!timer);
    else if (e.target.parentNode.classList.contains('z-dots')) go([...e.target.parentNode.children].indexOf(e.target));
  });
  document.addEventListener('keydown', e => {
    if (e.target.matches('input,textarea')) return;
    if (e.key === 'ArrowRight' || e.key === ' ' || e.key === 'Enter') { e.preventDefault(); go(cur + 1); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); go(cur - 1); }
    else if (e.key === 'Home') go(0); else if (e.key === 'End') go(steps.length - 1);
  });
}

/* ---------- ホバーと一言説明 ---------- */
const tip = h('div', { class: 'z-tip' });
stage.append(tip);
stage.addEventListener('mouseover', e => {
  const b = e.target.closest('z-box,z-group');
  links.forEach(L => L.g.classList.toggle('z-hov', !!b && (L.a === b || L.b === b)));
  const t = e.target.closest('[tip]');
  tip.classList.toggle('on', !!t);
  if (t) {
    tip.textContent = t.getAttribute('tip');
    const r = t.getBoundingClientRect(), s = stage.getBoundingClientRect();
    tip.style.left = Math.max(8, Math.min(r.left - s.left, s.width - 310)) + 'px';
    tip.style.top = (r.bottom - s.top + 8) + 'px';
  }
});

/* ---------- 作成記録（右上の i ボタン。中身は zukai.py / check.py が埋め込んだ JSON） ---------- */
function info() {
  const src = document.getElementById('zukai-meta');
  let m;
  try { m = JSON.parse(src.textContent); } catch (_) { return; }
  if (!m || !Array.isArray(m.builds) || !m.builds.length) return;
  const pad = n => String(n).padStart(2, '0');
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const day = d => `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
  const clock = d => `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const first = new Date(m.created || m.builds[0].at);
  const full = t => { const d = new Date(t); return isNaN(d) ? '—' : `${day(d)} ${clock(d)}`; };
  const when = t => { const d = new Date(t); return isNaN(d) ? '—' : (day(d) === day(first) ? '' : `${d.getMonth() + 1}/${d.getDate()} `) + clock(d); };
  const dur = s => {
    s = Math.round(s);
    if (!(s >= 0)) return '—';
    return s < 60 ? `${s}秒` : s < 3600 ? `${Math.floor(s / 60)}分${pad(s % 60)}秒` : `${Math.floor(s / 3600)}時間${pad(Math.floor(s % 3600 / 60))}分`;
  };
  const gap = (a, b) => dur((new Date(a) - new Date(b)) / 1000);
  const none = '<span class="mut">—</span>';
  const parts = Object.entries(m.parts || {});
  const checks = Array.isArray(m.checks) ? m.checks : [];
  const size = typeof m.html_bytes === 'number' && m.html_bytes > 0 ? `${(m.html_bytes / 1024).toFixed(1)} KB（${m.html_bytes.toLocaleString()} バイト）` : '—';
  const builds = m.builds, took = b => (typeof b.took === 'number' ? b.took : null);
  const fixes = builds.slice(1).filter(b => took(b) != null), est = fixes.filter(b => b.basis !== 'begin').length;
  const firstTook = builds[0].basis === 'begin' ? took(builds[0]) : null;
  const tk = builds.filter(b => b.tokens && typeof b.tokens === 'object');
  const num = n => Number(n || 0).toLocaleString();
  const sum = k => tk.reduce((a, b) => a + Number(b.tokens[k] || 0), 0);
  const tokHtml = tk.length
    ? '<dl>'
      + `<dt>出力</dt><dd>${num(sum('out'))}<span class="mut">（図を書いた分）</span></dd>`
      + `<dt>キャッシュ読み込み</dt><dd>${num(sum('cache_r'))}<span class="mut">（毎回会話を読み直す分。会話が長いほど増える）</span></dd>`
      + `<dt>キャッシュ書き込み</dt><dd>${num(sum('cache_w'))}</dd>`
      + `<dt>入力</dt><dd>${num(sum('in'))}</dd>`
      + `<dt>API の呼び出し</dt><dd>${num(sum('calls'))} 回<span class="mut">（${tk.length}回分。サブエージェントは含まない）</span></dd></dl>`
    : '<span class="mut">記録なし（claude の外で作った・区間の起点が無い回）</span>';
  const html = '<h2>作成記録</h2>'
    + '<h3>使った部品</h3>' + (parts.length ? parts.map(([k, v]) => `<span class="z-chip">${esc(k)}<b>×${esc(v)}</b></span>`).join('') : none)
    + '<h3>時間</h3><dl>'
    + `<dt>最初に作った</dt><dd>${full(m.created || builds[0].at)}</dd>`
    + `<dt>最終更新</dt><dd>${full(m.updated || builds[builds.length - 1].at)}</dd>`
    + `<dt>最初の図まで</dt><dd>${firstTook != null ? dur(firstTook) : none}</dd>`
    + `<dt>直しの合計</dt><dd>${fixes.length ? dur(fixes.reduce((a, b) => a + took(b), 0)) + `<span class="mut">（${fixes.length}回${est ? `、前回から換算 ${est}回` : ''}）</span>` : none}</dd>`
    + `<dt>最初から最終更新まで</dt><dd>${builds.length > 1 ? gap(m.updated, m.created) : none}</dd></dl>`
    + '<h3>トークン</h3>' + tokHtml
    + '<h3>作り直しの履歴</h3><table><tr><th>回</th><th>内容</th><th>かかった時間</th><th>出力</th></tr>'
    + builds.map((b, i) => `<tr title="${when(b.at)}"><td class="nw">${i + 1}</td><td>${b.note ? esc(b.note) : i ? '作り直し' : '最初の図'}</td>`
      + `<td class="nw">${took(b) == null ? none : b.basis === 'begin' ? dur(took(b)) : '前回から +' + dur(took(b))}</td>`
      + `<td class="nw">${b.tokens ? num(b.tokens.out) : none}</td></tr>`).join('')
    + '</table>'
    + '<h3>check.py の実行</h3>' + (checks.length
      ? '<table><tr><th>時刻</th><th>所要</th><th>問題</th></tr>'
        + checks.map(c => `<tr><td class="nw">${when(c.at)}</td><td class="nw">${esc(c.seconds)}秒</td><td class="nw ${c.problems ? 'bad' : ''}">${esc(c.problems)} 件</td></tr>`).join('') + '</table>'
      : '<span class="mut">まだ流していない</span>')
    + `<h3>HTML のサイズ</h3>${size}`;
  const btn = h('button', { class: 'z-info-btn', type: 'button', title: '作成記録', 'aria-label': '作成記録', 'aria-expanded': 'false' }, 'i');
  const panel = h('div', { class: 'z-info', role: 'region', 'aria-label': '作成記録' }, html);
  document.body.append(btn, panel);
  const set = on => { panel.classList.toggle('on', on); btn.classList.toggle('on', on); btn.setAttribute('aria-expanded', String(on)); };
  btn.addEventListener('click', () => set(!panel.classList.contains('on')));
  btn.addEventListener('keydown', e => { if (e.key === ' ' || e.key === 'Enter') e.stopPropagation(); });  // ステップ送りに渡さない
  document.addEventListener('click', e => { if (!panel.contains(e.target) && !btn.contains(e.target)) set(false); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') set(false); });
}
info();

window.zukai = { go, steps, draw, get cur() { return cur; } };
go(0);
new ResizeObserver(draw).observe(stage);
if (document.fonts && document.fonts.ready) document.fonts.ready.then(draw);
})();
