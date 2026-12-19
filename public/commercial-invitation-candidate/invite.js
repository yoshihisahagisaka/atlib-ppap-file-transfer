'use strict';
const tokenPattern=/^#token=([A-Za-z0-9_-]{43})$/;
let token=tokenPattern.exec(location.hash)?.[1]??null;
// Never retain a secret in history, localStorage, analytics, query strings or the DOM.
history.replaceState(null,'',location.pathname);
const status=document.getElementById('status'),root=document.getElementById('providers');let busy=false;
async function login(provider){
  if(busy||!token)return;
  busy=true;for(const b of root.querySelectorAll('button'))b.disabled=true;
  status.textContent='ログイン画面へ移動します…';
  try{
    const r=await fetch('/auth/'+provider+'/invitation-login',{method:'POST',credentials:'same-origin',cache:'no-store',headers:{'content-type':'application/json'},body:JSON.stringify({token})});
    if(!r.ok)throw Error('LOGIN_FAILED');const v=await r.json();const url=new URL(v.authorizationUrl);
    if(url.protocol!=='https:'||url.username||url.password)throw Error('LOGIN_FAILED');
    // All identity endpoints came from the configured discovery document on the server.
    token=null;location.assign(url.toString());
  }catch{token=null;status.textContent='ログインを開始できませんでした。招待メールから開き直してください。';}
}
async function init(){
  if(!token){status.textContent='招待メールのリンクから開いてください。';return;}
  try{const r=await fetch('/invite/providers',{credentials:'same-origin',cache:'no-store'});if(!r.ok)throw Error('FAILED');const v=await r.json();for(const provider of v.providers){
      if(provider!=='google'&&provider!=='microsoft')throw Error('FAILED');
      const b=document.createElement('button');b.type='button';b.textContent=provider==='google'?'Googleでログイン':'Microsoftでログイン';b.addEventListener('click',()=>void login(provider));root.append(b);
    }}catch{root.replaceChildren();status.textContent='ログイン方法を取得できませんでした。';}
}
void init();
