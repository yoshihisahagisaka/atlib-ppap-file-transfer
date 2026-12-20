'use strict';
const $=id=>document.getElementById(id),base='/candidate-operations/api',limit=50;
let offset=0,next=null,selected=null,paymentOffset=0,paymentNext=null,detailGeneration=0,companyGeneration=0,dashGeneration=0;
const labels={'dashboard:read':'全体ダッシュボード参照','organizations:read':'契約企業参照','billing:preview':'料金プレビュー','organizations:write':'企業登録','contracts:write':'契約管理','billing:finalize':'旧請求確定','costs:write':'旧原価登録'};
const purposes={initial_contract:'初回契約',renewal:'継続契約',additional_capacity:'追加容量'},receipts={not_reserved:'未発行',reserved:'発行待ち',issued:'発行済み'},delivery={queued:'送信待ち',sending:'確認中',accepted:'SMTP受付済み',unconfirmed:'受付結果不明'},states={active:'有効',suspended:'停止',inactive:'無効',closed:'終了'};
function text(tag,value){const e=document.createElement(tag);e.textContent=String(value??'未取得');return e;}
function int(v){try{if(typeof v==='string'&&!/^\d+$/.test(v))return '未取得';return BigInt(v).toLocaleString('ja-JP');}catch{return '未取得';}}
function yen(v){return int(v)+' 円';}
function bytes(v){return int(v)+' bytes';}
function date(v){if(!Number.isSafeInteger(v))return '未取得';return new Intl.DateTimeFormat('ja-JP',{timeZone:'Asia/Tokyo',dateStyle:'medium',timeStyle:'short'}).format(new Date(v));}
function row(root,values){const tr=text('tr','');for(const v of values)tr.append(text('td',v));root.append(tr);return tr;}
function metric(root,label,value){const d=document.createElement('div');d.className='card';d.append(text('span',label),text('h3',value));root.append(d);}
function detail(root,label,value){root.append(text('dt',label),text('dd',value));}
async function api(route){const r=await fetch(base+route,{credentials:'same-origin',cache:'no-store',headers:{Accept:'application/json'}});if(!r.ok)throw Error('unavailable');return r.json();}
function jstMonth(){return new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Tokyo',year:'numeric',month:'2-digit'}).format(new Date()).slice(0,7);}
async function loadDashboard(){
 const generation=++dashGeneration;const m=$('month').value;$('dash-status').textContent='読み込み中…';
 $('amounts').replaceChildren();$('series').replaceChildren();$('usage').replaceChildren();
 try{const d=await api('/dashboard?month='+encodeURIComponent(m));if(generation!==dashGeneration)return;
  if(d.environment!=='test'||d.month!==m||d.refundStatus!=='unknown'||d.systemCostStatus!=='unknown'||d.profitYen!==null)throw Error('scope');
  const last=d.series.find(v=>v.month===m);if(!last)throw Error('missing');
  for(const [k,v] of [['決済確認件数',int(last.captures)],['税抜確認額',yen(last.subtotalYen)],['税込確認額',yen(last.totalYen)]])metric($('amounts'),k,v);
  const c=d.current;for(const [k,v] of [['利用可能な契約企業',int(c.activeCompanies)],['契約送信者数',int(c.contractedSenderSeats)],['有効送信者数',int(c.activeSenders)],['現在の契約期間の容量',bytes(c.capacityBytes)],['使用量',bytes(c.consumedBytes)],['予約量',bytes(c.reservedBytes)]])metric($('usage'),k,v);
  for(const v of d.series)row($('series'),[v.month,int(v.captures),yen(v.subtotalYen),yen(v.taxYen),yen(v.totalYen)]);
  $('dash-status').textContent='表示しました';
 }catch{if(generation===dashGeneration)$('dash-status').textContent='取得できませんでした。時間をおいて表示更新してください。';}
}
async function loadCompanies(at){
 const generation=++companyGeneration;offset=at;next=null;$('companies').replaceChildren();$('companies-prev').disabled=true;$('companies-next').disabled=true;
 $('companies-status').textContent='読み込み中…';selected=null;++detailGeneration;$('detail-panel').hidden=true;
 try{const v=await api('/companies?offset='+at+'&limit='+limit);if(generation!==companyGeneration)return;
  for(const c of v.companies){const tr=row($('companies'),[c.name,states[c.status]??'確認中']);const td=document.createElement('td'),b=text('button','詳細');b.type='button';b.addEventListener('click',()=>{selected=c.id;void loadDetail(0);});td.append(b);tr.append(td);}
  next=v.nextOffset;$('companies-status').textContent=v.companies.length?'':'対象企業はありません';$('companies-prev').disabled=at===0;$('companies-next').disabled=next===null;
 }catch{if(generation===companyGeneration)$('companies-status').textContent='取得できませんでした。';}
}
async function loadDetail(at){
 if(!selected)return;const id=selected,generation=++detailGeneration;paymentOffset=at;paymentNext=null;
 $('detail-panel').hidden=false;$('company-name').textContent='取得中';$('company-detail').replaceChildren();$('payments').replaceChildren();$('payments-prev').disabled=true;$('payments-next').disabled=true;$('detail-status').textContent='読み込み中…';
 try{const d=await api('/companies/'+encodeURIComponent(id)+'?offset='+at+'&limit='+limit);if(generation!==detailGeneration||id!==selected)return;
  $('company-name').textContent=d.companyName;const root=$('company-detail');detail(root,'企業状態',states[d.status]??'確認中');detail(root,'有効利用者',int(d.activeMembers));detail(root,'送信可能利用者',int(d.activeSenders));
  const c=d.activePeriod;if(c){detail(root,'利用期間',date(c.startsAt)+' 〜 '+date(c.endsAt));detail(root,'契約送信者数',int(c.seats));detail(root,'送信可否',c.enabled&&d.status==='active'?'有効':'停止');detail(root,'容量',bytes(c.capacityBytes));detail(root,'使用量',bytes(c.consumedBytes));detail(root,'予約量',bytes(c.reservedBytes));}else detail(root,'現在の利用期間','なし');
  detail(root,'証憑発行用情報',d.receiptProfileApproved?'検証承認済み':'未承認');detail(root,'未確認の申込・決済注文（過去分含む）',int(d.awaitingCapture));detail(root,'照合が必要な決済試行（再決済しない）',int(d.holdAttempts));detail(root,'返金・取消状況','未確認');
  for(const p of d.payments)row($('payments'),[date(p.capturedAt),purposes[p.purpose]??'確認中',yen(p.totalYen),receipts[p.receipt]??'確認中',delivery[p.delivery]??'未受付']);
  paymentNext=d.nextOffset;$('payments-next').disabled=paymentNext===null;$('payments-prev').disabled=at===0;$('detail-status').textContent=d.payments.length?'':'決済確認履歴はありません';
 }catch{if(generation===detailGeneration&&id===selected){$('company-name').textContent='企業情報';$('detail-status').textContent='詳細を取得できませんでした。';}}
}
$('month').value=jstMonth();$('month').max=jstMonth();
$('refresh').addEventListener('click',()=>void loadDashboard());$('companies-prev').addEventListener('click',()=>void loadCompanies(Math.max(0,offset-limit)));$('companies-next').addEventListener('click',()=>{if(next!==null)void loadCompanies(next);});
$('payments-prev').addEventListener('click',()=>void loadDetail(Math.max(0,paymentOffset-limit)));$('payments-next').addEventListener('click',()=>{if(paymentNext!==null)void loadDetail(paymentNext);});
(async()=>{try{const r=await api('/permissions');for(const p of r.permissions){if(labels[p])$('permissions').append(text('li',labels[p]));}
 if(r.permissions.includes('dashboard:read')){$('dashboard').hidden=false;void loadDashboard();}
 if(r.permissions.includes('organizations:read')){$('companies-panel').hidden=false;void loadCompanies(0);}
 $('global-status').textContent='';
}catch{$('global-status').textContent='運営権限を確認できません。';}})();
