// Test transport only; no socket, SMTP credentials, or real mail delivery.
const messages=[];
const fake={messages,nextResult:null,nextResults:[],nextError:null,createTransport:()=>({sendMail:async message=>{
  messages.push(message);
  if(fake.nextError){const error=fake.nextError;fake.nextError=null;throw error;}
  if(fake.nextResults.length>0){const result=fake.nextResults.shift();if(result instanceof Error)throw result;return result;}
  if(fake.nextResult){const result=fake.nextResult;fake.nextResult=null;return result;}
  return {accepted:[...([].concat(message.to||[])),...([].concat(message.cc||[]))],rejected:[]};
}})};
module.exports=fake;
