// Sign-in page: passkey first. Arabic by default with an English line under each label. No third-party scripts.
export const LOGIN_PAGE = (opts: { hasPasskey: boolean }) => `<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials"><link rel="icon" href="/icon.svg"><link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta name="theme-color" content="#0a0c10"><title>Invention OS</title>
<style>
:root{--bg:#f6f7f9;--fg:#111418;--mut:#5b6270;--card:#fff;--line:#d9dde3;--acc:#1f5fd1;--err:#b00020}
@media (prefers-color-scheme:dark){:root{--bg:#0a0c10;--fg:#e8eaee;--mut:#9aa2b1;--card:#141821;--line:#2a303c;--acc:#7aa7ff;--err:#ff7a8a}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,"Segoe UI",Tahoma,sans-serif}
main{max-width:380px;margin:12vh auto;padding:0 16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:20px}
h1{font-size:22px;margin:0}.mut{color:var(--mut);font-size:14px;margin:4px 0 16px}
button{width:100%;padding:12px;font-size:16px;border-radius:8px;border:0;background:var(--acc);color:#fff;cursor:pointer;margin-top:8px}
button.sec{background:transparent;color:var(--acc);border:1px solid var(--line)}
input{display:block;width:100%;box-sizing:border-box;padding:10px;font-size:16px;margin-top:6px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--fg)}
label{display:block;margin-top:12px;font-size:14px}[hidden]{display:none}#msg{min-height:1.5em;margin-top:12px}.err{color:var(--err)}
pre{direction:ltr;text-align:left;background:var(--bg);padding:12px;border-radius:8px;font-size:15px}
</style>
<main><div class="card">
<h1>Invention OS</h1><p class="mut">مختبر البحث والاختراع الخاص بك · Your private research lab</p>
<div id="signin" ${opts.hasPasskey ? '' : 'hidden'}>
  <button id="go">الدخول بمفتاح المرور<br><small>Sign in with a passkey</small></button>
  <button class="sec" id="showrec">فقدت أجهزتي؟ استخدم رمز استرداد<br><small>Lost your devices? Use a recovery code</small></button>
  <div id="rec" hidden><label>رمز الاسترداد · Recovery code<input id="code" autocomplete="one-time-code" dir="ltr"></label>
  <button id="recgo">إضافة مفتاح مرور لهذا الجهاز · Add a passkey on this device</button></div>
</div>
<div id="setup" ${opts.hasPasskey ? 'hidden' : ''}>
  <p>الإعداد الأول: أدخل رمز الإعداد (ADMIN_TOKEN) مرة واحدة لإنشاء مفتاح المرور الأول على هذا الجهاز.<br><small class="mut">First setup: enter the setup token once to create your first passkey on this device.</small></p>
  <label>رمز الإعداد · Setup token<input id="tok" type="password" autocomplete="off" dir="ltr"></label>
  <button id="setgo">إنشاء مفتاح المرور · Create passkey</button>
</div>
<div id="codes" hidden><p><b>رموز الاسترداد</b>: احفظها في مكان آمن خارج هذا الجهاز. كل رمز يُستخدم مرة واحدة، ولن تظهر مرة أخرى.<br><small class="mut">Recovery codes: store them safely off this device. Each works once; they are shown only now.</small></p><pre id="codelist"></pre><button id="cont">متابعة · Continue</button></div>
<p id="msg" role="status"></p>
</div></main>
<script>
const b2u=b=>btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
const u2b=s=>Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')+'==='.slice((s.length+3)%4)),c=>c.charCodeAt(0));
const $=id=>document.getElementById(id),say=(t,e)=>{$('msg').textContent=t;$('msg').className=e?'err':''};
const post=async(p,b)=>{const r=await fetch(p,{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify(b||{})});const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||r.status);return j};
const cred=c=>({id:c.id,rawId:b2u(c.rawId),type:c.type,authenticatorAttachment:c.authenticatorAttachment,clientExtensionResults:c.getClientExtensionResults(),response:Object.fromEntries(Object.entries({clientDataJSON:c.response.clientDataJSON,attestationObject:c.response.attestationObject,authenticatorData:c.response.authenticatorData,signature:c.response.signature,userHandle:c.response.userHandle}).filter(([,v])=>v).map(([k,v])=>[k,b2u(v)]).concat(c.response.getTransports?[['transports',c.response.getTransports()]]:[]))});
async function register(body){
  if(!window.PublicKeyCredential){say('هذا المتصفح لا يدعم مفاتيح المرور · This browser does not support passkeys',1);return}
  try{const o=await post('/auth/register/options',body);
    o.challenge=u2b(o.challenge);o.user.id=u2b(o.user.id);(o.excludeCredentials||[]).forEach(c=>c.id=u2b(c.id));
    const c=await navigator.credentials.create({publicKey:o});
    const r=await post('/auth/register/verify',cred(c));
    if(r.recovery_codes){$('signin').hidden=$('setup').hidden=true;$('codes').hidden=false;$('codelist').textContent=r.recovery_codes.join('\\n');say('')}else location.href='/';
  }catch(e){say('تعذّر إنشاء مفتاح المرور: '+e.message,1)}
}
$('go').onclick=async()=>{try{const o=await post('/auth/login/options');o.challenge=u2b(o.challenge);(o.allowCredentials||[]).forEach(c=>c.id=u2b(c.id));
  const c=await navigator.credentials.get({publicKey:o});await post('/auth/login/verify',cred(c));location.href='/'}catch(e){say('تعذّر الدخول · Sign-in failed: '+e.message,1)}};
$('showrec').onclick=()=>{$('rec').hidden=false};
$('recgo').onclick=()=>register({recovery_code:$('code').value});
$('setgo').onclick=()=>register({admin_token:$('tok').value});
$('cont').onclick=()=>location.href='/';
</script></html>`;
