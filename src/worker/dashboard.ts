// Private, mobile-first dashboard. Plain HTML + JS, no build step, reads /api/state.
export const DASHBOARD_HTML = /* html */ `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Invention Engine</title>
<style>
:root{--bg:#f7f7f5;--card:#fff;--ink:#1c1c1a;--mute:#6b6b66;--line:#e3e2dc;--acc:#2f5bd3;--ok:#1f7a4d;--warn:#a86a00;--bad:#b3261e;--chip:#efeee9}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--card:#1e1e1c;--ink:#ecebe6;--mute:#9c9b95;--line:#33332f;--acc:#7c9cff;--ok:#5cc28d;--warn:#e0a640;--bad:#ff7a70;--chip:#2a2a27}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.45 system-ui,-apple-system,Segoe UI,sans-serif}
header{position:sticky;top:0;background:var(--bg);border-bottom:1px solid var(--line);padding:12px 16px;display:flex;gap:8px;align-items:center;flex-wrap:wrap;z-index:2}
header h1{font-size:17px;margin:0 auto 0 0}select,button{font:inherit;padding:6px 10px;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--ink)}
button.p{background:var(--acc);border-color:var(--acc);color:#fff}main{max-width:1100px;margin:0 auto;padding:12px 16px 48px;display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(min(100%,340px),1fr))}
section{overflow-wrap:anywhere;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 14px;min-width:0}section.w{grid-column:1/-1}
h2{font-size:13px;text-transform:uppercase;letter-spacing:.04em;color:var(--mute);margin:0 0 8px}
.stats{display:flex;gap:18px;flex-wrap:wrap}.stat b{display:block;font-size:22px}.stat span{color:var(--mute);font-size:12px}
.row{padding:8px 0;border-top:1px solid var(--line)}.row:first-of-type{border-top:0}.t{font-weight:600}.m{color:var(--mute);font-size:13px}
.chip{display:inline-block;font-size:11px;padding:1px 7px;border-radius:99px;background:var(--chip);margin-right:4px;max-width:100%}
.verified,.feasible,.validated,.passed,.approved{color:var(--ok)}.assumption,.unverified,.proposed,.testing,.awaiting_approval,.pending{color:var(--warn)}
.refuted,.blocked,.rejected,.failed,.denied{color:var(--bad)}.speculation,.hypothesis{color:var(--acc)}
.bar{height:6px;background:var(--chip);border-radius:3px;overflow:hidden;margin-top:4px}.bar i{display:block;height:100%;background:var(--acc)}
a{color:var(--acc);word-break:break-all}details summary{cursor:pointer}pre{white-space:pre-wrap;font-size:12px;background:var(--chip);padding:8px;border-radius:8px;overflow:auto}
.btns{display:flex;gap:6px;margin-top:6px}
</style></head><body>
<header><h1>Invention Engine</h1><select id="mis"></select><button id="cyc">Run cycle</button><button class="p" id="tick">Process events</button><button id="stop">Emergency stop</button></header>
<main id="app"><section class="w">Loading…</section></main>
<script>
const $=s=>document.querySelector(s);const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const chip=(s)=>'<span class="chip '+esc(s)+'">'+esc(s)+'</span>';
let cur=new URLSearchParams(location.search).get('mission');
async function api(p,b){const r=await fetch(p,b?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)}:{});return r.json()}
function sec(title,html,wide){return '<section'+(wide?' class="w"':'')+'><h2>'+title+'</h2>'+(html||'<div class="m">Nothing yet.</div>')+'</section>'}
async function load(){
  const s=await api('/api/state'+(cur?'?mission='+cur:''));
  $('#mis').innerHTML=(s.missions||[]).map(m=>'<option value="'+m.id+'"'+(s.mission&&m.id===s.mission.id?' selected':'')+'>'+esc(m.title)+'</option>').join('');
  if(!s.mission){$('#app').innerHTML=sec('No missions','<div class="m">POST a mission seed to /api/missions.</div>',1);return}
  cur=s.mission.id;const H=s.hypotheses,alive=H.filter(h=>!['blocked','rejected','failed'].includes(h.status)).sort((a,b)=>(b.scores.composite||0)-(a.scores.composite||0));
  const dead=H.filter(h=>['blocked','rejected','failed'].includes(h.status));const src=Object.fromEntries(s.sources.map(x=>[x.id,x]));
  const count=(a,k)=>a.reduce((o,x)=>(o[x[k]]=(o[x[k]]||0)+1,o),{});const cs=count(s.claims,'status');
  let o='';
  o+=sec('Mission · cycle '+s.mission.cycle+' · '+s.mission.status,'<div class="t">'+esc(s.mission.problem)+'</div><div class="stats" style="margin-top:10px">'+
   [['verified discoveries',s.metrics.verified_discoveries],['experiments passed',s.metrics.experiments_passed],['experiments failed',s.metrics.experiments_failed],['working prototypes',s.metrics.prototypes],
    ['validated hypotheses',s.metrics.validated_hypotheses],['infeasibility proofs',s.metrics.infeasibility_proofs],['discoveries / 10 calls',s.metrics.discoveries_per_10_calls],
    ['USD today',s.costs.today.usd.toFixed(4)],['USD total',s.metrics.usd.toFixed(4)],['open gaps',s.gaps.filter(g=>g.status==='open').length],['unverified assumptions',cs.assumption||0],['queued events',s.events.length]].map(([k,v])=>'<div class="stat"><b>'+v+'</b><span>'+k+'</span></div>').join('')+'</div>',1);
  const pend=s.approvals.filter(a=>a.status==='pending');
  o+=sec('Needs your approval ('+pend.length+')',pend.map(a=>'<div class="row"><div>'+chip(a.kind)+esc(a.summary)+'</div><div class="btns"><button class="p" data-ap="'+a.id+'" data-v="1">Approve</button><button data-ap="'+a.id+'" data-v="0">Deny</button></div></div>').join(''),1);
  o+=sec('Hypothesis ranking',alive.map(h=>'<div class="row"><div class="t">'+esc(h.title)+'</div><div>'+chip(h.status)+chip(h.niche)+chip('gen '+h.generation)+(h.cross_domain?chip('from '+h.cross_domain):'')+'</div>'+
    '<div class="bar"><i style="width:'+Math.round((h.scores.composite||0)*100)+'%"></i></div><div class="m">score '+(h.scores.composite??'–')+' · evidence '+(h.scores.evidence??'–')+' · debate '+(h.scores.critique??'–')+' · visits '+h.visits+'</div>'+
    '<details><summary class="m">mechanism, validation</summary><p>'+esc(h.mechanism)+'</p><div class="m">Needs: '+h.required_capabilities.map(esc).join(', ')+'</div><div class="m">Metric: '+esc(h.validation.metric)+' · threshold '+esc(h.validation.successThreshold)+'</div><div class="m">'+esc(h.status_reason||'')+'</div></details></div>').join(''));
  o+=sec('Rejected, blocked and failed',dead.map(h=>'<div class="row"><div class="t">'+esc(h.title)+'</div><div>'+chip(h.status)+'</div><div class="m">'+esc(h.status_reason)+'</div>'+
    (h.proof.length?'<details><summary class="m">proof ('+h.proof.length+')</summary>'+h.proof.map(p=>'<div class="m">• '+esc(p.capability)+': '+esc(p.claim_text)+(p.source_url?' <a href="'+esc(p.source_url)+'" target=_blank rel=noopener>source</a>':'')+'</div>').join('')+'</details>':'')+'</div>').join(''));
  o+=sec('Evidence ledger',s.claims.slice().reverse().map(c=>'<div class="row"><div>'+chip(c.status)+(c.capability?chip(c.capability):'')+(c.effect?chip(c.effect):'')+'</div><div>'+esc(c.text)+'</div>'+
    (c.quote?'<div class="m">“'+esc(c.quote)+'”</div>':'')+c.source_ids.map(i=>src[i]?'<a class="m" href="'+esc(src[i].url)+'" target=_blank rel=noopener>'+esc(src[i].url)+'</a> ':'').join('')+'</div>').join(''));
  o+=sec('Knowledge gaps',s.gaps.map(g=>'<div class="row">'+chip(g.status)+esc(g.question)+(g.capability?' <span class="m">('+esc(g.capability)+')</span>':'')+'</div>').join(''));
  o+=sec('Experiments & prototypes',s.experiments.map(e=>'<div class="row"><div>'+chip(e.status)+chip(e.kind)+'</div><div class="m">'+esc(e.metric)+' · pass if '+esc(e.success_threshold)+' · '+esc(e.environment)+'</div><details><summary class="m">plan</summary><pre>'+esc(e.plan)+'</pre>'+(e.result?'<div>Result: '+esc(e.result)+'</div>':'')+'</details></div>').join('')+
    s.artifacts.map(a=>'<details class="row"><summary>'+chip(a.kind)+esc(a.name)+'</summary><pre>'+esc(a.content)+'</pre></details>').join(''));
  o+=sec('Method changes (self-improvement)',s.method_changes.map(c=>'<div class="row"><div>'+chip(c.status)+chip(c.role)+'</div><div>'+esc(c.content)+'</div><div class="m">'+esc(c.rationale)+(c.outcome?' · '+esc(c.outcome):'')+'</div></div>').join(''));
  o+=sec('Research history',s.history.map(h=>'<div class="row"><div class="t">Cycle '+h.cycle+'</div><div>'+esc(h.summary)+'</div><div class="m">Next: '+h.next_questions.map(esc).join(' · ')+'</div></div>').join(''));
  o+=sec('Agent activity',s.decisions.map(d=>'<div class="row"><div>'+chip(d.agent)+'<b>'+esc(d.action)+'</b></div><div class="m">'+esc(d.rationale)+'</div></div>').join(''),1);
  o+=sec('Queue',s.events.map(e=>'<div class="row">'+chip(e.status)+esc(e.type)+' <span class="m">'+esc(e.run_after)+' '+esc(e.error||'')+'</span></div>').join(''));
  o+=sec('Connected projects','<div class="row">'+chip('read-only')+'Telegram CRM <span class="m">not connected</span></div><div class="row">'+chip('read-only')+'Najda <span class="m">not connected</span></div>');
  $('#app').innerHTML=o;
}
document.addEventListener('click',async e=>{const b=e.target.closest('[data-ap]');if(b){b.disabled=true;await api('/api/approvals/'+b.dataset.ap,{approved:b.dataset.v==='1'});load()}});
$('#mis').onchange=e=>{cur=e.target.value;load()};
$('#stop').onclick=async e=>{const on=e.target.dataset.on!=='1';const r=await api('/api/stop',{on});e.target.dataset.on=r.emergency_stop==='on'?'1':'0';e.target.textContent=r.emergency_stop==='on'?'Resume all':'Emergency stop';load()};
$('#cyc').onclick=async()=>{await api('/api/missions/'+cur+'/cycle',{});load()};
$('#tick').onclick=async e=>{e.target.disabled=true;await api('/api/tick',{limit:3});e.target.disabled=false;load()};
load();setInterval(load,30000);
</script></body></html>`;
