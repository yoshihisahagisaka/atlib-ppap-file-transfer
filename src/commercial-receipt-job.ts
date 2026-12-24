import {chromium} from 'playwright';
import {CommercialReceiptWorker} from './services/commercialReceiptCandidate';
import {createCommercialReceiptRenderer} from './services/commercialReceiptPdf';
import {Mailer} from './services/mailer';
import {openPhase6Pool,phase6PrivateEnabled,phase6PrivateOrganization,phase6ReceiptRecipients,phase6Required} from './commercialPhase6Runtime';

async function main():Promise<void>{
  if(process.env.APP_MODE!=='commercial-receipt-job'||!phase6PrivateEnabled()||
     process.env.SECURE_SEND_PHASE6_RECEIPT_EXECUTION!=='enabled')
      throw Error('PHASE6_RECEIPT_JOB_DISABLED');
  phase6PrivateOrganization(); // Owner independently scopes all pending live work to this organization before run.
  const recipients=phase6ReceiptRecipients();
  if(phase6Required('SMTP_HOST')!=='smtp.gmail.com'||phase6Required('SMTP_PORT')!=='587')
    throw Error('PHASE6_SMTP_CONFIG');
  const mail=new Mailer({host:'smtp.gmail.com',port:587,user:phase6Required('SMTP_USER'),
    password:phase6Required('SMTP_PASSWORD'),from:phase6Required('SMTP_FROM')},true);
  const pool=await openPhase6Pool('RECEIPT');
  try{
    const worker=new CommercialReceiptWorker(pool,createCommercialReceiptRenderer(chromium),{
      async sendCommercialReceipt(to,id,pdf,environment){
        if(environment!=='live'||!recipients.has(to.toLowerCase()))
          throw Error('PHASE6_RECEIPT_RECIPIENT_NOT_APPROVED');
        await mail.sendCommercialReceipt(to,id,pdf,'live');
      }
    },'live');
    const result=await worker.runOnce(1);
    // Only counts/states, not IDs, provider facts, raw errors or recipients.
    console.log(JSON.stringify({reserved:result.reserved.map(x=>x.status),
      issued:result.issued,delivered:result.delivered}));
    if(result.delivered.includes('unconfirmed')||
       result.reserved.some(x=>!['RESERVED','ALREADY_RESERVED'].includes(x.status))||
       result.issued.some(x=>!['ISSUED','ALREADY_ISSUED','NO_RENDER_WORK'].includes(x)))
      throw Error('PHASE6_RECEIPT_REVIEW_REQUIRED');
  }finally{await pool.end();}
}
void main().catch(()=>{console.error('commercial receipt job stopped');process.exitCode=1;});
