'use strict';
// Candidate UI only. Explicit refresh avoids automatic calls before mounting.
(()=>{
 const $=id=>document.getElementById(id),root=$('receipts'),status=$('receipt-status');
 if(!root||!status)return;
 const labels={initial_contract:'初回契約',renewal:'継続契約',additional_capacity:'追加容量'};
 const states={queued:'送付待ち',sending:'処理結果未確認',accepted:'SMTP受付済み',unconfirmed:'送付結果未確認'};
 let offset=0,next=null,busy=false;
 async function api(path,options={}){
  const r=await fetch('/api/customer-receipts'+path,{credentials:'same-origin',cache:'no-store',...options});
  if(!r.ok)throw Error('RECEIPT_REQUEST_FAILED');return r.json();
 }
 function cell(row,text){const el=document.createElement('td');el.textContent=String(text);row.append(el);return el;}
 function button(row,label,action){const btn=document.createElement('button');btn.type='button';btn.textContent=label;btn.addEventListener('click',action);row.append(btn);return btn;}
 function setBusy(v){busy=v;$('receipt-refresh').disabled=v;$('receipt-prev').disabled=v||offset===0;$('receipt-next').disabled=v||next===null;}
 async function refresh(){
  if(busy)return;setBusy(true);root.replaceChildren();next=null;status.textContent='取得中…';
  try{
   const v=await api('?offset='+offset+'&limit=50');
   if(!Array.isArray(v.receipts)||!(v.nextOffset===null||Number.isSafeInteger(v.nextOffset)))throw Error('INVALID_RECEIPTS');
   for(const p of v.receipts){
    if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(p.receiptId))throw Error('INVALID_RECEIPT');
    const row=document.createElement('tr');
    cell(row,p.issuedDate);cell(row,labels[p.purpose]||'不明');cell(row,Number(p.totalYen).toLocaleString('ja-JP')+'円');cell(row,states[p.delivery]||'未確認');
    const dest=cell(row,'');const link=document.createElement('a');link.textContent='PDF取得';link.href='/api/customer-receipts/'+p.receiptId+'/pdf';dest.append(link);
    if(p.delivery==='accepted')button(dest,'請求先に再送',async()=>{
     if(busy||!window.confirm('発行済みの同じテストPDFを承認済み請求先に再送予約しますか？'))return;
     setBusy(true);status.textContent='処理中…';
     try{const v=await api('/'+p.receiptId+'/resend',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({operationId:crypto.randomUUID()})});
      if(v.status!=='QUEUED'&&v.status!=='ALREADY_QUEUED')throw Error('RESEND_HOLD');
      status.textContent='再送予約を受け付けました。メールの到達を保証するものではありません。';
      dest.querySelector('button').disabled=true;
     }catch{status.textContent='再送状態が未確認です。続けて再送せず、最新情報を取得してください。';dest.querySelector('button').disabled=true;}finally{setBusy(false);}
    });
    root.append(row);
   }
   next=v.nextOffset;status.textContent=v.receipts.length?'':'発行済みのテスト帳票はありません。';
  }catch{root.replaceChildren();status.textContent='帳票の取得に失敗しました。';}
  finally{setBusy(false);}
 }
 $('receipt-refresh').addEventListener('click',()=>{offset=0;void refresh();});
 $('receipt-prev').addEventListener('click',()=>{if(!busy&&offset>0){offset=Math.max(0,offset-50);void refresh();}});
 $('receipt-next').addEventListener('click',()=>{if(!busy&&next!==null){offset=next;void refresh();}});
})();
