'use strict';
const $=id=>document.getElementById(id);
const money=n=>n==null?'—':new Intl.NumberFormat('ja-JP',{style:'currency',currency:'JPY'}).format(n);
const bytes=n=>n==null?'—':new Intl.NumberFormat('ja-JP',{maximumFractionDigits:3}).format(n/1000000000)+' GB';
const date=n=>new Intl.DateTimeFormat('ja-JP',{timeZone:'Asia/Tokyo',dateStyle:'medium',timeStyle:'short'}).format(new Date(n));
const labels={activated:'利用開始',changed:'変更',ended:'終了',admin:'管理者',member:'一般利用者',active:'有効',suspended:'停止',invited:'招待中',initial_contract:'初回',renewal:'更新',additional_capacity:'追加容量'};
const term=v=>labels[v]||'—';
const text=(parent,label,value)=>{const dt=document.createElement('dt'),dd=document.createElement('dd');dt.textContent=label;dd.textContent=String(value??'—');parent.append(dt,dd);};
const cell=(tr,value)=>{const td=document.createElement('td');td.textContent=String(value??'—');tr.append(td);return td;};
const api=async(path,body)=>{const r=await fetch(path,{credentials:'same-origin',cache:'no-store',headers:{accept:'application/json',...(body?{'content-type':'application/json'}:{})},...(body?{method:'POST',body:JSON.stringify(body)}:{})});if(!r.ok)throw Error('REQUEST_FAILED');return r.json();};
let session=null,userOffset=0,paymentOffset=0,busy=false;
const pageSize=50;
function canonical(v){if(Array.isArray(v))return '['+v.map(canonical).join(',')+']';if(v&&typeof v==='object')return '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}';return JSON.stringify(v);}
async function hash(v){const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(canonical(v)));return [...new Uint8Array(digest)].map(n=>n.toString(16).padStart(2,'0')).join('');}
async function identify(){const s=await api('/api/session');if(s.role!=='admin'||!s.organizationId||!s.userId)throw Error('DENIED');session=s;}
async function contract(){const root=$('contract');root.replaceChildren();$('contract-status').textContent='';clearChangeQuote();$('change-seats').disabled=$('change-quote').disabled=true;try{const v=await api('/api/customer-management/contract');$('company').textContent=v.companyName;const c=v.current,f=v.scheduled;text(root,'契約状態',c?term(c.eventType):'契約未発効');if(c){text(root,'契約適用日',c.effectiveFrom);text(root,'契約送信者数',c.contractedSenderSeats);text(root,'月額（税抜）',money(c.monthlySubtotalYen));if(c.eventType!=='ended'&&!f&&Number.isSafeInteger(c.contractedSenderSeats)&&c.contractedSenderSeats>0){$('change-seats').value=c.contractedSenderSeats;$('change-seats').disabled=$('change-quote').disabled=false;}}if(f){text(root,'変更予定',term(f.eventType)+' '+f.effectiveFrom);if(f.eventType!=='ended'){text(root,'変更後の契約送信者数',f.contractedSenderSeats);text(root,'変更後月額（税抜）',money(f.monthlySubtotalYen));}}}catch{$('contract-status').textContent='契約内容を取得できませんでした。';}}
let changeGeneration=0;
function clearChangeQuote(){changeGeneration++;$('change-result').replaceChildren();$('change-status').textContent='';}
async function changeQuote(){
  if(!session||$('change-seats').disabled)return;
  clearChangeQuote();const gen=changeGeneration;
  const raw=$('change-seats').value,n=Number(raw);
  if(!/^(0|[1-9][0-9]{0,6})$/.test(raw)||!Number.isSafeInteger(n)||n>1000000){$('change-status').textContent='0以上の整数を指定してください。';return;}
  const root=$('change-result'),status=$('change-status');$('change-quote').disabled=true;status.textContent='計算中…';
  try{
    const v=await api('/api/customer-management/contract-change-quote?requestedSeats='+encodeURIComponent(raw));
    if(gen!==changeGeneration)return;
    if(v.status==='QUOTE_REQUIRED'){status.textContent='51名以上は個別見積りです。';return;}
    if(v.status==='UNAVAILABLE'){status.textContent='現在の契約はオンライン見積りの対象外です。お問い合わせください。';return;}
    if(v.status!=='CALCULATED'||v.requestedSeats!==n)throw Error('QUOTE_INVALID');
    text(root,'現在の契約人数',v.currentSeats+' 名');
    text(root,'変更後の契約人数',v.requestedSeats+' 名');
    text(root,'今回の追加料金（税込）',money(v.dueNow.totalYen));
    text(root,'次回以降の月額（税込）',money(v.nextRecurring.totalYen));
    text(root,'次回更新日',date(v.nextRenewalAt));
    if(v.change==='INCREASE')text(root,'日割り日数',v.remainingDays+' / '+v.periodDays+' 日');
    text(root,'見積りの有効期限',date(v.quoteExpiresAt));
    status.textContent=v.change==='UNCHANGED'?'変更なし':v.change==='CANCEL'?'解約予定の参考額です。実際の申込みはまだ行われていません。':'参考額です。契約変更・決済はまだ行われていません。';
  }catch{if(gen===changeGeneration){root.replaceChildren();status.textContent='見積りを取得できませんでした。';}}
  finally{if(gen===changeGeneration)$('change-quote').disabled=$('change-seats').disabled;}
}
$('change-seats').addEventListener('input',()=>{clearChangeQuote();$('change-quote').disabled=$('change-seats').disabled;});
$('change-quote').addEventListener('click',changeQuote);
async function usage(){const root=$('usage');root.replaceChildren();$('usage-status').textContent='';try{const v=await api('/api/usage');text(root,'契約送信者数',v.contractedSenders);text(root,'有効送信者数',v.activeSenders);text(root,'使用済み',bytes(v.consumedBytes));text(root,'予約中',bytes(v.reservedBytes));text(root,'追加容量',bytes(v.extraBytes));text(root,'残容量',bytes(v.remainingBytes));text(root,'送信状態',v.sendingRestricted?'利用制限あり':'利用可能');}catch{$('usage-status').textContent='有効な利用期間が無いか、利用状況を取得できませんでした。';}}
function action(root,label,fn){const b=document.createElement('button');b.type='button';b.textContent=label;b.addEventListener('click',fn);root.append(b);}
async function change(user,kind,value){if(busy||!session)return;const name=user.emails.join(', ');const caption=kind==='membership_role'?term(value)+'に変更':kind==='sender_permission'?(value?'送信許可':'送信停止'):'利用停止';if(!window.confirm(name+'：'+caption+'しますか？'))return;busy=true;const status=$('operation-status');status.textContent='処理中…';
try{const org=session.organizationId,actor=session.userId,targetUserId=user.userId;let payload,path,body;
if(kind==='membership_role'){payload={kind,organizationId:org,actorUserId:actor,targetUserId,role:value};path='/api/customer-management/role';body={targetUserId,role:value};}
else if(kind==='sender_permission'){payload={kind,organizationId:org,actorUserId:actor,targetUserId,enabled:value};path='/api/customer-admin/sender-permission';body={targetUserId,enabled:value};}
else{payload={kind:'membership',organizationId:org,actorUserId:actor,targetUserId,status:'suspended',canSend:false};path='/api/customer-admin/suspend-member';body={targetUserId};}
const operationId=crypto.randomUUID();body.operationId=operationId;body.canonicalSha256=await hash(payload);const result=await api(path,body);
if(!['COMMITTED','ALREADY_COMMITTED'].includes(result.status))throw Error('OUTCOME_UNKNOWN');status.textContent='操作を反映しました。';
}catch{status.textContent='操作結果を確定できません。自動再実行はしません。最新情報を確認してください。';}
finally{busy=false;await refresh();}}
async function users(){const root=$('users');root.replaceChildren();$('users-status').textContent='';$('users-prev').disabled=$('users-next').disabled=true;
try{const v=await api('/api/management/users?offset='+userOffset+'&limit='+pageSize);for(const u of v.users){const tr=document.createElement('tr');cell(tr,u.emails.join(', '));cell(tr,term(u.role));cell(tr,u.userStatus!=='active'?term(u.userStatus):term(u.membershipStatus));cell(tr,u.canSend?'許可':'停止');const td=cell(tr,'');if(u.userStatus==='active'&&u.membershipStatus==='active'){if(u.userId!==session.userId){action(td,u.role==='admin'?'一般利用者に変更':'管理者に変更',()=>change(u,'membership_role',u.role==='admin'?'member':'admin'));action(td,'利用停止',()=>change(u,'membership'));}action(td,u.canSend?'送信停止':'送信許可',()=>change(u,'sender_permission',!u.canSend));}root.append(tr);}if(!v.users.length)$('users-status').textContent='該当する利用者がいません。';$('users-prev').disabled=userOffset===0;$('users-next').disabled=v.nextOffset===null;}
catch{$('users-status').textContent='利用者一覧を取得できませんでした。';}}
async function payments(){const root=$('payments');root.replaceChildren();$('payment-status').textContent='';$('payment-prev').disabled=$('payment-next').disabled=true;
try{const v=await api('/api/customer-management/payments?offset='+paymentOffset+'&limit='+pageSize);for(const p of v.payments){const tr=document.createElement('tr');for(const value of [date(p.capturedAt),term(p.purpose),money(p.subtotalYen),money(p.taxYen),money(p.totalYen),p.environment==='test'?'テスト':'本番'])cell(tr,value);root.append(tr);}if(!v.payments.length)$('payment-status').textContent='確定済み決済はありません。';$('payment-prev').disabled=paymentOffset===0;$('payment-next').disabled=v.nextOffset===null;}
catch{$('payment-status').textContent='決済履歴を取得できませんでした。';}}
async function refresh(){clearChangeQuote();$('change-seats').disabled=$('change-quote').disabled=true;try{await identify();$('session-status').textContent='';await Promise.all([contract(),usage(),users(),payments()]);}catch{session=null;for(const id of ['contract','usage','users','payments'])$(id).replaceChildren();for(const id of ['users-prev','users-next','payment-prev','payment-next'])$(id).disabled=true;$('company').textContent='契約企業管理';$('session-status').textContent='管理者としてログインしてください。';}}
$('refresh').addEventListener('click',refresh);
$('users-prev').addEventListener('click',()=>{userOffset=Math.max(0,userOffset-pageSize);void users();});$('users-next').addEventListener('click',()=>{userOffset+=pageSize;void users();});
$('payment-prev').addEventListener('click',()=>{paymentOffset=Math.max(0,paymentOffset-pageSize);void payments();});$('payment-next').addEventListener('click',()=>{paymentOffset+=pageSize;void payments();});
$('history-form').addEventListener('submit',async e=>{e.preventDefault();if(!session||busy)return;const data=new FormData(e.currentTarget),from=Date.parse(data.get('from')+'T00:00:00+09:00'),to=Date.parse(data.get('to')+'T00:00:00+09:00')+86400000;const status=$('history-status');if(!Number.isFinite(from)||!Number.isFinite(to)||to<=from||to-from>90*86400000){status.textContent='開始日・終了日を90日以内で指定してください。';return;}try{const response=await fetch('/api/audit-logs/export',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({kind:data.get('kind'),from:new Date(from).toISOString(),to:new Date(to).toISOString(),format:'csv'})});if(!response.ok||!response.headers.get('content-type')?.includes('text/csv'))throw Error('EXPORT_FAILED');const url=URL.createObjectURL(await response.blob()),a=document.createElement('a');a.href=url;a.download='secure-send-history.csv';document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);status.textContent='CSVを出力しました。';}catch{status.textContent='CSV出力を完了できませんでした。';}});
void refresh();
