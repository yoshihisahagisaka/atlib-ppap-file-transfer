'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto'),express=require('express');
const {renderCommercialReceiptHtml,createCommercialReceiptRenderer,assertReceiptPdf,receiptPdfSha,receiptRenderInputSchema}=require('../dist/services/commercialReceiptPdf');
const {CommercialReceiptWorker,CommercialCustomerReceiptCandidate,StaffReceiptCandidate}=require('../dist/services/commercialReceiptCandidate');
const {createCommercialReceiptCandidateRouter}=require('../dist/routes/commercialReceiptCandidateRoutes');
const {Mailer}=require('../dist/services/mailer');
const {AuthorizationDenied}=require('../dist/domain/tenantAuthorization');
const id='10000000-0000-4000-8000-000000000001',org='10000000-0000-4000-8000-000000000002',user='10000000-0000-4000-8000-000000000003',op='10000000-0000-4000-8000-000000000004';
const input={issuedDate:'2026-12-20',snapshot:{receiptId:id,environment:'test',purpose:'initial_contract',capturedAt:1797732000000,startsAt:1797732000000,endsAt:1800410400000,subtotalYen:1800,taxYen:180,totalYen:1980,quantity:1,billingName:'テスト企業 <script>',issuerName:'検証会社',issuerAddress:'東京都 検証住所',registrationNumber:'T0000000000000',taxRateBps:1000,rounding:'floor'}};
// Valid minimal single-page PDF fixture (mock, NOT Playwright-rendered output).
function fixturePdf(){
 const chunks=['%PDF-1.4\n'],offsets=[0];
 for(const [i,obj] of ['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>','<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R >>','<< /Length 0 >>\nstream\n\nendstream'].entries()){
  offsets.push(Buffer.byteLength(chunks.join('')));chunks.push((i+1)+' 0 obj\n'+obj+'\nendobj\n');
 }
 chunks.push('% '+('x'.repeat(1100))+'\n');const start=Buffer.byteLength(chunks.join(''));
 chunks.push('xref\n0 5\n0000000000 65535 f \n'+offsets.slice(1).map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('')+'trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n'+start+'\n%%EOF\n');return Buffer.from(chunks.join(''));
}
const pdf=fixturePdf(),sha=receiptPdfSha(pdf);
const principal={organization:{id:org,status:'active'},user:{id:user,status:'active'},membership:{organizationId:org,userId:user,role:'admin',status:'active',canSend:false},email:'identity@example.invalid'};
const approval={reference:'fixture-approval',billingName:'検証企業',billingEmail:'billing@example.invalid',accountingEmail:'accounting@example.invalid',issuerName:'検証会社',issuerAddress:'検証住所',registrationNumber:'T0000000000000',taxRateBps:1000,rounding:'floor'};
const staff={issuer:'https://accounts.google.com',subject:'123456'};
function pool(handler){return {connect:async()=>({query:async(sql,args)=>{
 if(/^(BEGIN|SET LOCAL|COMMIT|ROLLBACK)/.test(sql))return {rows:[]};return {rows:await handler(sql,args)};
 },release(){}})};}
test('one-page template: Japanese, fixed test mark, amount/date, escapes and no external content',()=>{
 const html=renderCommercialReceiptHtml(input);
 assert.match(html,/テスト帳票・無効/);assert.match(html,/1,980 円/);assert.match(html,/@page \{ size:A4/);
 assert.match(html,/テスト企業 &lt;script&gt;/);assert.doesNotMatch(html,/<script>|https?:\/\//);
 assert.throws(()=>renderCommercialReceiptHtml({...input,snapshot:{...input.snapshot,totalYen:1981}}));
 assert.throws(()=>renderCommercialReceiptHtml({...input,snapshot:{...input.snapshot,environment:'live'}}));
 assert.throws(()=>renderCommercialReceiptHtml({...input,issuedDate:'2026-02-30'}));
 assert.throws(()=>receiptRenderInputSchema.parse({...input,snapshot:{...input.snapshot,taxYen:179,totalYen:1979}}));
});
test('reused Chromium adapter blocks requests, uses A4, closes; wrong page or corrupt bytes rejected',async()=>{
 const calls=[];const chromium={launch:async o=>{calls.push(['launch',o]);return {
  newContext:async o=>{calls.push(['context',o]);return {route:async(pattern,fn)=>{calls.push(['route',pattern]);await fn({abort:async()=>calls.push(['abort'])});},newPage:async()=>({setContent:async(h,o)=>calls.push(['content',h.includes('テスト帳票'),o]),emulateMedia:async o=>calls.push(['media',o]),pdf:async o=>{calls.push(['pdf',o]);return pdf;}})};},
  close:async()=>calls.push(['close']),
 };}};
 const render=createCommercialReceiptRenderer(chromium);assert.deepEqual(await render(input),pdf);
 assert.deepEqual(calls.map(c=>c[0]),['launch','context','route','abort','content','media','pdf','close']);
 assert.deepEqual(calls.find(c=>c[0]==='pdf')[1],{format:'A4',printBackground:true,preferCSSPageSize:true});
 assert.throws(()=>assertReceiptPdf(Buffer.from(pdf.toString().replace('/Count 1','/Count 2'))));
 assert.throws(()=>assertReceiptPdf(Buffer.concat([pdf,Buffer.from('/Type /Page')])));
 assert.throws(()=>assertReceiptPdf(Buffer.alloc(1050000)));
});
test('staff approval rejects live inputs/arbitrary recipients and caller-supplied amount before SQL',async()=>{
 let n=0;const s=new StaffReceiptCandidate(pool(async(_q,args)=>{n++;assert.deepEqual(args[3],approval);return [{value:'APPROVED'}];}));
 assert.equal(await s.approve(staff,org,approval),'APPROVED');
 await assert.rejects(s.approve(staff,org,{...approval,billingEmail:'real@atlib.jp'}));
 await assert.rejects(s.approve(staff,org,{...approval,totalYen:1}));
 await assert.rejects(s.approve({...staff,issuer:'other'},org,approval),AuthorizationDenied);
 assert.equal(n,1);
});
test('worker discovers committed orders and reserves automatically without staff per-payment action',async()=>{
 const calls=[];const p=pool(async(q,args)=>{
  if(q.includes('receipt_work')){calls.push('discover');return [{value:{reserve:['fixture-order'],render:[],deliver:[]}}];}
  if(q.includes('receipt_reserve')){calls.push(args[0]);return [{value:{status:'RESERVED',receiptId:id}}];}
  throw Error('unexpected');
 });
 const w=new CommercialReceiptWorker(p,async()=>pdf,{sendCommercialReceipt:async()=>{throw Error('unexpected mail');}});
 const work=await w.discover(10);assert.deepEqual(work.reserve,['fixture-order']);
 assert.deepEqual(await w.reserve(work.reserve[0]),{status:'RESERVED',receiptId:id});
 assert.deepEqual(calls,['discover','fixture-order']);
});
test('live job requires an organization and scopes every discovery without global fallback',async()=>{
 const calls=[];const p=pool(async(q,args)=>{
  calls.push(q);
  assert.equal(q,'SELECT public.commercial_receipt_work_scoped($1,$2) AS value');
  assert.deepEqual(args,[1,org]);
  return [{value:{reserve:[],render:[],deliver:[]}}];
 });
 const render=async()=>{throw Error('unexpected render');},mailer={sendCommercialReceipt:async()=>{throw Error('unexpected SMTP');}};
 await assert.rejects(new CommercialReceiptWorker(p,render,mailer,'live').runOnce(1),/RECEIPT_SCOPE_REQUIRED/);
 assert.throws(()=>new CommercialReceiptWorker(p,render,mailer,'test',org),/RECEIPT_SCOPE_MISMATCH/);
 assert.throws(()=>new CommercialReceiptWorker(p,render,mailer,'live','invalid'));
 assert.equal(calls.length,0);
 const w=new CommercialReceiptWorker(p,render,mailer,'live',org);
 assert.deepEqual(await w.runOnce(1),{reserved:[],issued:[],delivered:[]});
 assert.equal(calls.length,3);
 const unavailable=pool(async()=>{throw Error('scoped function missing');});
 await assert.rejects(new CommercialReceiptWorker(unavailable,render,mailer,'live',org).runOnce(1),/scoped function missing/);
});
test('worker saves original once, no payment or SMTP in issue; repeats do not render',async()=>{
 let pending=true,renders=0;const p=pool(async(q,args)=>{
 if(q.includes('render_input'))return [{value:pending?input:null}];
 if(q.includes('finalize')){assert.equal(args[0],id);assert.equal(args[1],input.issuedDate);assert.deepEqual(args[2],pdf);assert.equal(args[3],sha);pending=false;return [{value:'ISSUED'}];}
 throw Error('unexpected query');
 });
 const w=new CommercialReceiptWorker(p,async()=>{renders++;return pdf;},{sendCommercialReceipt:async()=>{throw Error('unexpected mail');}});
 assert.equal(await w.issue(id),'ISSUED');assert.equal(await w.issue(id),'NO_RENDER_WORK');assert.equal(renders,1);
});
test('mail claim is single-use; acceptance and unknown are distinct; no automatic resend',async()=>{
 for(const fail of [false,true]){
  let claimed=false,sends=0,finished=null;
  const p=pool(async(q,args)=>{
   if(q.includes('claim')){if(claimed)return [];claimed=true;return [{receipt_id:id,recipient:'billing@example.invalid',pdf_bytes:pdf,pdf_sha256:sha}];}
   if(q.includes('finish')){finished=args[1];return [{value:true}];}throw Error('unexpected');
  });
  const w=new CommercialReceiptWorker(p,async()=>pdf,{sendCommercialReceipt:async(to,r,b)=>{sends++;assert.equal(to,'billing@example.invalid');assert.equal(r,id);assert.deepEqual(b,pdf);if(fail)throw Error('smtp unknown');}});
  assert.equal(await w.deliver(op),fail?'unconfirmed':'accepted');
  assert.equal(finished,fail?'unconfirmed':'accepted');assert.equal(await w.deliver(op),'NO_DELIVERY_WORK');assert.equal(sends,1);
 }
});
test('customer service checks role and verifies stored PDF hash; cannot read a bad artifact',async()=>{
 const p=pool(async(q,args)=>{assert.equal(args[0],org);assert.equal(args[1],user);return [{pdf_bytes:pdf,pdf_sha256:'0'.repeat(64)}];});
 const s=new CommercialCustomerReceiptCandidate(p,p);
 await assert.rejects(s.read({...principal,membership:{...principal.membership,role:'member'}},id),AuthorizationDenied);
 await assert.rejects(s.read(principal,id),/RECEIPT_SHA_MISMATCH/);
});
test('existing mailer attachment and one-recipient SMTP acceptance; real destinations denied',async()=>{
 const m=Object.create(Mailer.prototype);m.commercialMode=true;m.fromHeader='fixture@example.invalid';let n=0;
 m.transporter={sendMail:async opts=>{n++;assert.equal(opts.to,'billing@example.invalid');assert.deepEqual(opts.attachments[0].content,pdf);assert.equal(opts.disableFileAccess,true);assert.equal(opts.disableUrlAccess,true);return {accepted:[opts.to],rejected:[]};}};
 await m.sendCommercialReceipt('billing@example.invalid',id,pdf);
 await assert.rejects(m.sendCommercialReceipt('real@atlib.jp',id,pdf));
 m.transporter.sendMail=async()=>({accepted:[],rejected:[]});await assert.rejects(m.sendCommercialReceipt('billing@example.invalid',id,pdf));
 assert.equal(n,1);
});
test('actual candidate router tenant gate, no-store download, strict resend and same-origin',async()=>{
 let calls=0;const s={list:async()=>({receipts:[],nextOffset:null}),read:async()=>pdf,resend:async()=>{calls++;return 'QUEUED';}};
 const app=express();app.use(express.json());app.use((req,_res,next)=>{req.sendPrincipal=req.get('x-member')?{...principal,membership:{...principal.membership,role:'member'}}:principal;next();});
 app.use('/api/customer-receipts',createCommercialReceiptCandidateRouter(s,'https://fixture.invalid'));
 app.use((e,_req,res,_next)=>res.status(e instanceof AuthorizationDenied?403:500).json({error:'denied'}));
 const server=app.listen(0,'127.0.0.1');try{await new Promise(r=>server.once('listening',r));const origin='http://127.0.0.1:'+server.address().port+'/api/customer-receipts';
  const d=await fetch(origin+'/'+id+'/pdf');assert.equal(d.status,200);assert.equal(d.headers.get('cache-control'),'no-store');assert.match(d.headers.get('content-type'),/application\/pdf/);assert.deepEqual(Buffer.from(await d.arrayBuffer()),pdf);
  assert.equal((await fetch(origin+'/'+id+'/pdf',{headers:{'x-member':'1'}})).status,403);
  const post=(body,originValue)=>fetch(origin+'/'+id+'/resend',{method:'POST',headers:{'Content-Type':'application/json',Origin:originValue},body:JSON.stringify(body)});
  assert.equal((await post({operationId:op},'https://other.invalid')).status,403);
  assert.equal((await post({operationId:op,email:'other@example.invalid'},'https://fixture.invalid')).status,400);
  assert.equal((await post({operationId:op},'https://fixture.invalid')).status,200);assert.equal(calls,1);
 }finally{server.closeAllConnections();await new Promise(r=>server.close(r));}
});
