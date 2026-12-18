'use strict';
(() => {
  const el=id=>document.getElementById(id), status=s=>{el('status').textContent=s;};
  const root='/api/signup-candidate';
  let approved=null,installed=false,closed=false;
  const labels={READY:'カード情報を入力できます。',WAITING_FOR_BOTH_SDKS:'決済画面の準備中です。',TOKEN_PENDING:'カード情報の入力待ちです。',AUTH_PENDING:'本人認証の準備中です。','3DS_REQUEST_ACCEPTED':'決済結果を確認しています。'};
  const show=s=>status(labels[s]||'決済を安全に停止しました。再度決済せず、担当者にご確認ください。');
  async function request(path,body){
    const response=await fetch(root+path,{method:body===undefined?'GET':'POST',credentials:'same-origin',cache:'no-store',redirect:'error',
      ...(body===undefined?{}:{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})});
    if(!response.ok)throw new Error('REQUEST_HOLD');return response.json();
  }
  const money=n=>new Intl.NumberFormat('ja-JP',{style:'currency',currency:'JPY'}).format(n);
  function render(v){
    if(closed)return;
    approved=v;const details=el('details');details.replaceChildren();
    for(const [label,value] of [['企業名',v.companyName],['契約区分',v.priceVersionId==='issue-13-un-special-v1'?'共同購買':'一般'],['送信者ID数',v.seats+'名'],['共有容量',v.capacityGb+' GB'],['月額（税抜）',money(v.subtotalYen)],['消費税',money(v.taxYen)],['月額（税込）',money(v.totalYen)]]){
      const dt=document.createElement('dt'),dd=document.createElement('dd');dt.textContent=label;dd.textContent=String(value);details.append(dt,dd);
    }
    el('terms').textContent=v.termsText;el('agree').disabled=v.status!=='CONSENT_REQUIRED';el('agree').checked=v.consented===true;
    el('accept').disabled=true;
    if(v.status==='COMMITTED'){status('決済確認済みです。契約が開始しました。');return;}
    if(v.status==='HOLD'||v.status==='EXPIRED'){show('STOP');return;}
    if(v.status==='READY'&&v.authorization&&!installed){
      installed=true;window.installSignupBridge(v.authorization,async payload=>{
        if(closed)return;
        const result=await request('/handoff',{orderId:v.orderId,...payload});
        // No provider IDs, raw error, token display or retry.
        status(result.status==='COMMITTED'?'決済確認済みです。契約が開始しました。':'決済結果の確認が必要です。再度決済しないでください。');
      },show);return;
    }
    status('契約内容と利用条件をご確認ください。');
  }
  el('mainform').addEventListener('submit',e=>{e.preventDefault();el('tkn').value='';});
  el('agree').addEventListener('change',()=>{el('accept').disabled=!approved||approved.status!=='CONSENT_REQUIRED'||!el('agree').checked||closed;});
  el('accept').addEventListener('click',async()=>{
    if(!approved||approved.status!=='CONSENT_REQUIRED'||!el('agree').checked||closed)return;
    el('accept').disabled=true;el('agree').disabled=true;
    try{await request('/consent',{orderId:approved.orderId,termsSha256:approved.termsSha256,agreed:true});render(await request(''));}catch{show('STOP');}
  });
  window.addEventListener('pagehide',()=>{closed=true;el('tkn').value='';});
  request('').then(render).catch(()=>show('STOP'));
})();
