// Sign-in page: password first, passkey optional. Arabic by default with an English line under each label.
// No third-party scripts. Cloudflare Access (email code) sits in front of this page as an extra layer.
export const LOGIN_PAGE = (opts: { hasPasskey: boolean; hasPassword: boolean }) => {
  const configured = opts.hasPasskey || opts.hasPassword;
  return `<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials"><link rel="icon" href="/icon.svg"><link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta name="theme-color" content="#0a0c10"><title>Invention OS</title>
<style>
:root{--bg:#f6f7f9;--fg:#111418;--mut:#5b6270;--card:#fff;--line:#d9dde3;--acc:#1f5fd1;--err:#b00020}
@media (prefers-color-scheme:dark){:root{--bg:#0a0c10;--fg:#e8eaee;--mut:#9aa2b1;--card:#141821;--line:#2a303c;--acc:#7aa7ff;--err:#ff7a8a}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,"Segoe UI",Tahoma,sans-serif}
main{max-width:380px;margin:10vh auto;padding:0 16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:20px}
h1{font-size:22px;margin:0}.mut{color:var(--mut);font-size:14px;margin:4px 0 16px}
button{width:100%;padding:12px;font-size:16px;border-radius:8px;border:0;background:var(--acc);color:#fff;cursor:pointer;margin-top:10px}
button.sec{background:transparent;color:var(--acc);border:1px solid var(--line)}
input{display:block;width:100%;box-sizing:border-box;padding:10px;font-size:16px;margin-top:6px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--fg)}
label{display:block;margin-top:12px;font-size:14px}[hidden]{display:none}#msg{min-height:1.5em;margin-top:12px}.err{color:var(--err)}
pre{direction:ltr;text-align:left;background:var(--bg);padding:12px;border-radius:8px;font-size:15px}
hr{border:0;border-top:1px solid var(--line);margin:16px 0}
</style>
<main><div class="card">
<h1>Invention OS</h1><p class="mut">مختبر البحث والاختراع الخاص بك · Your private research lab</p>

<form id="signin" ${configured ? '' : 'hidden'} onsubmit="return false">
  ${opts.hasPassword ? `<label>كلمة المرور · Password<input id="pw" type="password" autocomplete="current-password" dir="ltr" required></label>
  <button id="go">دخول · Sign in</button>` : ''}
  ${opts.hasPasskey ? `<button type="button" class="${opts.hasPassword ? 'sec' : ''}" id="pkgo">الدخول بمفتاح المرور (اختياري)<br><small>Sign in with a passkey (optional)</small></button>` : ''}
  <button type="button" class="sec" id="showrec">نسيت كلمة المرور؟ استخدم رمز استرداد<br><small>Forgot your password? Use a recovery code</small></button>
</form>

<form id="rec" hidden onsubmit="return false">
  <label>رمز الاسترداد · Recovery code<input id="code" autocomplete="one-time-code" dir="ltr"></label>
  <label>كلمة مرور جديدة (١٢ حرفًا على الأقل) · New password (12+ characters)<input id="rpw" type="password" autocomplete="new-password" dir="ltr"></label>
  <label>أعد كتابتها · Repeat it<input id="rpw2" type="password" autocomplete="new-password" dir="ltr"></label>
  <button id="recgo">تعيين كلمة المرور والدخول · Set password and sign in</button>
</form>

<form id="setup" ${configured ? 'hidden' : ''} onsubmit="return false">
  <p>الإعداد الأول: أدخل رمز الإعداد (ADMIN_TOKEN) مرة واحدة، ثم اختر كلمة مرور قوية. يُفضَّل عبارة طويلة من عدة كلمات.<br><small class="mut">First setup: enter the setup token once, then choose a strong password. A long phrase of several words is best.</small></p>
  <label>رمز الإعداد · Setup token<input id="tok" type="password" autocomplete="off" dir="ltr"></label>
  <label>كلمة المرور (١٢ حرفًا على الأقل) · Password (12+ characters)<input id="spw" type="password" autocomplete="new-password" dir="ltr"></label>
  <label>أعد كتابتها · Repeat it<input id="spw2" type="password" autocomplete="new-password" dir="ltr"></label>
  <button id="setgo">إنشاء كلمة المرور · Create password</button>
</form>

<div id="codes" hidden><p><b>رموز الاسترداد</b>: احفظها في مكان آمن خارج هذا الجهاز (مدير كلمات مرور أو نسخة مطبوعة). كل رمز يُستخدم مرة واحدة لإعادة تعيين كلمة المرور، ولن تظهر مرة أخرى.<br><small class="mut">Recovery codes: keep them off this device (a password manager or a printed copy). Each resets your password once; they are shown only now.</small></p><pre id="codelist"></pre><button id="cont">متابعة · Continue</button></div>
<p id="msg" role="status"></p>
</div></main>
<script>
const b2u=b=>btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
const u2b=s=>Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')+'==='.slice((s.length+3)%4)),c=>c.charCodeAt(0));
const $=id=>document.getElementById(id),say=(t,e)=>{$('msg').textContent=t;$('msg').className=e?'err':''};
const post=async(p,b)=>{const r=await fetch(p,{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify(b||{})});const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||r.status);return j};
const cred=c=>({id:c.id,rawId:b2u(c.rawId),type:c.type,authenticatorAttachment:c.authenticatorAttachment,clientExtensionResults:c.getClientExtensionResults(),response:Object.fromEntries(Object.entries({clientDataJSON:c.response.clientDataJSON,attestationObject:c.response.attestationObject,authenticatorData:c.response.authenticatorData,signature:c.response.signature,userHandle:c.response.userHandle}).filter(([,v])=>v).map(([k,v])=>[k,b2u(v)]).concat(c.response.getTransports?[['transports',c.response.getTransports()]]:[]))});
const done=r=>{if(r.recovery_codes){['signin','setup','rec'].forEach(i=>$(i).hidden=true);$('codes').hidden=false;$('codelist').textContent=r.recovery_codes.join('\\n');say('')}else location.href='/'};
const same=(a,b)=>{if($(a).value!==$(b).value){say('كلمتا المرور غير متطابقتين · The passwords do not match',1);return false}if($(a).value.length<12){say('كلمة المرور قصيرة: ١٢ حرفًا على الأقل · Use at least 12 characters',1);return false}return true};
if($('go'))$('go').onclick=async()=>{try{await post('/auth/password/login',{password:$('pw').value});location.href='/'}catch(e){say('تعذّر الدخول · Sign-in failed: '+e.message,1)}};
if($('pkgo'))$('pkgo').onclick=async()=>{if(!window.PublicKeyCredential){say('هذا المتصفح لا يدعم مفاتيح المرور · This browser does not support passkeys',1);return}
  try{const o=await post('/auth/login/options');o.challenge=u2b(o.challenge);(o.allowCredentials||[]).forEach(c=>c.id=u2b(c.id));
  const c=await navigator.credentials.get({publicKey:o});await post('/auth/login/verify',cred(c));location.href='/'}catch(e){say('تعذّر الدخول · Sign-in failed: '+e.message,1)}};
$('showrec').onclick=()=>{$('signin').hidden=true;$('rec').hidden=false};
$('recgo').onclick=async()=>{if(!same('rpw','rpw2'))return;try{done(await post('/auth/password/set',{recovery_code:$('code').value,new_password:$('rpw').value}))}catch(e){say('تعذّر: '+e.message,1)}};
$('setgo').onclick=async()=>{if(!same('spw','spw2'))return;try{done(await post('/auth/password/set',{admin_token:$('tok').value,new_password:$('spw').value}))}catch(e){say('تعذّر الإعداد · Setup failed: '+e.message,1)}};
$('cont').onclick=()=>location.href='/';
</script></html>`;
};
