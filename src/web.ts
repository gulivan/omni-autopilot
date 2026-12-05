import type { Approval } from "./db.ts";

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const BASE_CSS = `
:root{--bg:#0b0b0f;--fg:#f4f4f6;--mut:#8e8e99;--line:#23232b;--card:#141419;--acc:#7c6cff;--ok:#2fd27a;--warn:#ffb547;--bad:#ff5d6c}
@media (prefers-color-scheme: light){:root{--bg:#f6f6f8;--fg:#111114;--mut:#6b6b76;--line:#e4e4ea;--card:#fff}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.45 -apple-system,BlinkMacSystemFont,"Inter","Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
a{color:var(--acc)}button{font:inherit;cursor:pointer;border:0;border-radius:10px;padding:9px 16px;background:var(--acc);color:#fff;font-weight:600}
button.ghost{background:transparent;color:var(--fg);border:1px solid var(--line)}button.bad{background:var(--bad)}
.mut{color:var(--mut)}.wrap{max-width:1080px;margin:0 auto;padding:28px 24px 60px}
`;

export function dashboardPage(): string {
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Omni Autopilot</title><style>${BASE_CSS}
header{display:flex;align-items:center;justify-content:space-between;margin-bottom:26px}
.logo{font-weight:700;font-size:18px;letter-spacing:-.01em}.logo span{color:var(--acc)}
.grid{display:grid;grid-template-columns:1.4fr 1fr;gap:16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:20px}
.big{font-size:52px;font-weight:700;letter-spacing:-.03em;line-height:1}
.runway{margin-top:10px;font-size:17px}.runway b{font-weight:600}
.low{color:var(--bad)}.mid{color:var(--warn)}
.bars{display:flex;align-items:flex-end;gap:3px;height:86px;margin-top:22px}
.bars div{flex:1;background:var(--acc);opacity:.85;border-radius:3px 3px 0 0;min-height:2px}
.axis{display:flex;justify-content:space-between;font-size:12px;margin-top:6px}
h3{margin:0 0 12px;font-size:13px;text-transform:uppercase;letter-spacing:.06em;color:var(--mut);font-weight:600}
.row{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:10px 0;border-top:1px solid var(--line)}
.row:first-of-type{border-top:0}
.chip{font-size:12px;padding:3px 9px;border-radius:99px;background:var(--line);white-space:nowrap}
.chip.succeeded,.chip.done{background:color-mix(in srgb,var(--ok) 20%,transparent);color:var(--ok)}
.chip.pending,.chip.awaiting{background:color-mix(in srgb,var(--warn) 20%,transparent);color:var(--warn)}
.chip.canceled,.chip.failed,.chip.rejected{background:color-mix(in srgb,var(--bad) 18%,transparent);color:var(--bad)}
.cart{font-size:13px;margin-top:4px}
.approval{border:1px solid var(--warn);border-radius:14px;padding:14px;margin-bottom:10px}
.approval .act{display:flex;gap:8px;margin-top:10px}
input[type=number]{width:110px;background:transparent;color:var(--fg);border:1px solid var(--line);border-radius:10px;padding:8px 10px;font:inherit}
.switch{display:flex;align-items:center;gap:10px;margin:6px 0 12px}
.feed div{font-size:13px;padding:6px 0;border-top:1px solid var(--line)}.feed div:first-child{border-top:0}
.feed time{color:var(--mut);margin-right:8px;font-variant-numeric:tabular-nums}
.sim{display:flex;gap:8px;align-items:center;margin-top:16px}
.full{grid-column:1/-1}
@media (max-width:820px){.grid{grid-template-columns:1fr}}
</style></head><body><div class="wrap">
<header><div class="logo">Omni <span>Autopilot</span></div><div class="mut" id="who"></div></header>
<div class="grid">
  <section class="card">
    <h3>Баланс</h3>
    <div class="big" id="balance">—</div>
    <div class="runway" id="runway"></div>
    <div class="bars" id="bars"></div>
    <div class="axis mut"><span>6 ч назад</span><span>сейчас</span></div>
    <div class="sim"><button class="ghost" id="simStart">Запустить сессию агента</button><button class="ghost" id="simStop">Остановить</button><span class="mut" id="simState"></span></div>
  </section>
  <section class="card">
    <h3>Нужно ваше решение</h3>
    <div id="approvals"><div class="mut">Пока ничего</div></div>
    <h3 style="margin-top:22px">Автопополнение</h3>
    <div id="card" class="mut"></div>
    <label class="switch"><input type="checkbox" id="apOn"> Разрешить агенту пополнять с карты</label>
    <div>Лимит в месяц: <input type="number" id="apLimit" min="0" step="100"> ₽ <button id="apSave" class="ghost">Сохранить</button></div>
    <div class="mut" id="apUsed" style="margin-top:8px"></div>
  </section>
  <section class="card">
    <h3>Пополнения</h3>
    <div id="topups"><div class="mut">Пока не было</div></div>
  </section>
  <section class="card">
    <h3>Что происходит</h3>
    <div class="feed" id="feed"></div>
  </section>
</div></div>
<script>
const rub=k=>(k/100).toLocaleString('ru-RU',{maximumFractionDigits:2})+' ₽';
const t=s=>new Date(s).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'});
const st={succeeded:'оплачено',pending:'ждёт оплаты',canceled:'отменено',awaiting:'ждёт',done:'выполнено',failed:'ошибка',rejected:'отклонено',approved:'выполняется'};
const kind={invoice:'Счёт',payment:'Оплата с сохранением карты',autopay:'Автопополнение'};
const rc={succeeded:'чек зарегистрирован',pending:'чек регистрируется',canceled:'чек не прошёл'};
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let editing=false;
async function load(){
  const s=await (await fetch('/api/state')).json();
  document.getElementById('who').textContent=s.user.email;
  document.getElementById('balance').textContent=rub(s.user.balance_kop);
  const r=s.runway;let rw;
  if(r.hoursLeft===null) rw='<span class="mut">Расхода сейчас нет</span>';
  else if(r.hoursLeft<=0) rw='<b class="low">Баланс исчерпан</b>';
  else{const h=r.hoursLeft;const cls=h<1?'low':h<3?'mid':'';const dur=h<1?Math.max(1,Math.round(h*60))+' мин':h<48?h.toFixed(1)+' ч':Math.round(h/24)+' дн.';
    rw='Хватит на <b class="'+cls+'">'+dur+'</b> · до '+t(r.runsOutAt)+' · '+rub(r.ratePerHourKop)+' в час';}
  document.getElementById('runway').innerHTML=rw;
  const max=Math.max(1,...s.burn);
  document.getElementById('bars').innerHTML=s.burn.map(v=>'<div style="height:'+Math.round(v/max*100)+'%" title="'+rub(v)+'"></div>').join('');
  const sim=s.simulation;document.getElementById('simState').textContent=sim.running?'идёт: шаг '+sim.step:(sim.stopReason||'');
  document.getElementById('approvals').innerHTML=s.approvals.filter(a=>a.status==='awaiting').map(a=>
    '<div class="approval"><div>'+esc(a.summary)+'</div><form class="act" method="post" action="/approve/'+a.id+'">'+
    '<button name="decision" value="approve">Подтвердить</button><button class="ghost" name="decision" value="reject">Отклонить</button></form></div>').join('')||'<div class="mut">Пока ничего</div>';
  document.getElementById('card').textContent=s.user.has_card?'Карта: '+(s.user.card||'сохранена'):'Карта не сохранена: агент предложит сохранить её при следующей оплате';
  if(!editing){document.getElementById('apOn').checked=s.user.autopay_enabled;document.getElementById('apLimit').value=Math.round(s.user.autopay_limit_kop/100)||'';}
  document.getElementById('apUsed').textContent=s.user.autopay_enabled?'В этом месяце: '+rub(s.autopay_spent_kop)+' из '+rub(s.user.autopay_limit_kop):'';
  document.getElementById('topups').innerHTML=s.topups.map(x=>'<div class="row"><div><div><b>'+rub(x.amount_kop)+'</b> · '+kind[x.kind]+(x.refunded_kop?' · возвращено '+rub(x.refunded_kop):'')+'</div>'+
    '<div class="cart mut">'+x.cart.map(c=>esc(c.description.replace(/^OmniRouter: /,''))+' — '+rub(c.amountKop)).join('<br>')+'</div>'+
    (x.receipt_status?'<div class="cart mut">'+(rc[x.receipt_status]||'')+'</div>':'')+'</div>'+
    '<div style="text-align:right"><span class="chip '+x.status+'">'+st[x.status]+'</span>'+(x.status==='pending'&&x.url?'<div style="margin-top:6px"><a href="'+esc(x.url)+'" target="_blank">Оплатить</a></div>':'')+'</div></div>').join('')||'<div class="mut">Пока не было</div>';
  document.getElementById('feed').innerHTML=s.events.map(e=>'<div><time>'+t(e.created_at)+'</time>'+esc(e.text)+'</div>').join('');
}
for(const id of ['apOn','apLimit']){const el=document.getElementById(id);el.addEventListener('focus',()=>editing=true);el.addEventListener('change',()=>editing=true);}
document.getElementById('apSave').onclick=async()=>{await fetch('/api/autopay',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({enabled:document.getElementById('apOn').checked,limit_rub:Number(document.getElementById('apLimit').value||0)})});editing=false;load();};
document.getElementById('simStart').onclick=()=>fetch('/api/simulate',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'start',model:'opus',speed:1})}).then(load);
document.getElementById('simStop').onclick=()=>fetch('/api/simulate',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'stop'})}).then(load);
load();setInterval(load,2000);
</script></body></html>`;
}

export function approvalPage(a: Approval): string {
  const done: Record<string, string> = {
    done: "Готово",
    failed: "Не получилось",
    rejected: "Отклонено",
    approved: "Выполняется…",
  };
  let detail = "";
  if (a.status === "failed" && a.result_json) {
    try {
      detail = `<p class="mut">${esc(String(JSON.parse(a.result_json).error ?? ""))}</p>`;
    } catch {}
  }
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Подтверждение · Omni Autopilot</title><style>${BASE_CSS}
.box{max-width:460px;margin:12vh auto;background:var(--card);border:1px solid var(--line);border-radius:20px;padding:28px}
h1{font-size:22px;margin:0 0 12px}.act{display:flex;gap:10px;margin-top:22px}
</style></head><body><div class="box">
<div class="mut" style="margin-bottom:6px">${a.action === "refund" ? "Возврат" : "Списание сверх лимита"}</div>
<h1>${esc(a.summary)}</h1>
${
  a.status === "awaiting"
    ? `<p class="mut">Агент попросил это сделать. Деньги не двигаются, пока вы не подтвердите.</p>
<form class="act" method="post"><button name="decision" value="approve">Подтвердить</button><button class="ghost" name="decision" value="reject">Отклонить</button></form>`
    : `<p><b>${done[a.status] ?? a.status}</b></p>${detail}`
}
<p style="margin-top:22px"><a href="/">Вернуться к балансу</a></p>
</div></body></html>`;
}
