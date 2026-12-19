'use strict';
(()=>{
const $=id=>document.getElementById(id),status=$('invite-status'),root=$('invites');
const labels={pending:'招待中',expired:'期限切れ',accepted:'参加済み',revoked:'取消済み',replaced:'再送により失効'};
const date=v=>new Intl.DateTimeFormat('ja-JP',{timeZone:'Asia/Tokyo',dateStyle:'medium',timeStyle:'short'}).format(new Date(v));
let busy=false,offset=0,nextOffset=null,ready=false,listSerial=0;
const pageSize=50;
const api=async(path,body)=>{
  const r=await fetch('/api/customer-invitations'+path,{credentials:'same-origin',cache:'no-store',headers:{accept:'application/json',...(body?{'content-type':'application/json'}:{})},...(body?{method:'POST',body:JSON.stringify(body)}:{})});
  if(!r.ok)throw Error('REQUEST_FAILED');return r.json();
};
function cell(tr,value){const td=document.createElement('td');td.textContent=String(value);tr.append(td);return td;}
function action(td,label,fn){const b=document.createElement('button');b.type='button';b.textContent=label;b.addEventListener('click',fn);td.append(b);}
function buttons(){for(const b of $('invite-form').querySelectorAll('button,input,select'))b.disabled=busy||!ready;
 for(const b of root.querySelectorAll('button'))b.disabled=busy||!ready;
 $('invite-prev').disabled=busy||!ready||offset===0;$('invite-next').disabled=busy||!ready||nextOffset===null;}
async function refresh(){
 const serial=++listSerial;ready=false;buttons();
 try{const v=await api('?offset='+offset+'&limit='+pageSize);if(serial!==listSerial)return;root.replaceChildren();nextOffset=v.nextOffset;
   for(const i of v.invitations){const tr=document.createElement('tr');cell(tr,i.email);cell(tr,i.role==='admin'?'企業管理者':'一般利用者');cell(tr,i.requestedSender?'許可希望':'不要');cell(tr,(labels[i.state]||'不明')+(i.state==='accepted'&&i.requestedSender&&!i.senderGranted?'（送信未許可）':''));cell(tr,date(i.expiresAt));const td=cell(tr,'');
     if(i.state==='pending'||i.state==='expired'){action(td,'再送',()=>change('/resend',i));action(td,'取消',()=>change('/revoke',i));}root.append(tr);}
   ready=true;
 }catch{if(serial!==listSerial)return;root.replaceChildren();nextOffset=null;status.textContent='招待一覧を取得できませんでした。';}
 finally{if(serial===listSerial)buttons();}
}
const resultText={SMTP_ACCEPTED:'招待メールを送信受付しました。',DELIVERY_UNCONFIRMED:'メール送信結果を確定できません。再送する場合は一覧から再送してください。',ALREADY_CREATED:'同じ操作は処理済みです。自動再送は行いません。',REVOKED:'招待を取り消しました。',ALREADY_REVOKED:'招待は取消済みです。'};
async function submit(path,body){
 if(busy||!ready)return;
 busy=true;buttons();status.textContent='処理中…';
 try{const r=await api(path,{...body,operationId:crypto.randomUUID()});status.textContent=resultText[r.status]||'処理状態を確認してください。';}
 catch{status.textContent='操作を完了できませんでした。重複を避けるため一覧をご確認ください。自動再送はしません。';}
 finally{offset=0;busy=false;await refresh();}
}
async function change(path,invite){if(busy||!ready)return;if(!window.confirm(invite.email+' の招待を'+(path==='/resend'?'再送':'取消')+'しますか？'))return;await submit(path,{invitationId:invite.invitationId});}
$('invite-form').addEventListener('submit',e=>{e.preventDefault();if(busy||!ready)return;const f=new FormData(e.currentTarget);const address=String(f.get('email')||'');if(!window.confirm(address+' を招待しますか？'))return;void submit('',{email:address,role:f.get('role'),sender:f.get('sender')==='on'});});
$('invite-refresh').addEventListener('click',()=>{if(!busy)void refresh();});
$('invite-prev').addEventListener('click',()=>{if(!busy&&ready){offset=Math.max(0,offset-pageSize);void refresh();}});
$('invite-next').addEventListener('click',()=>{if(!busy&&ready&&nextOffset!==null){offset=nextOffset;void refresh();}});
void refresh();
})();
