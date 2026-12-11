'use strict';
const text=(parent,label,value)=>{const dt=document.createElement('dt'),dd=document.createElement('dd');dt.textContent=label;dd.textContent=String(value);parent.append(dt,dd);};
async function load(){
  const usageStatus=document.getElementById('usage-status'),usersStatus=document.getElementById('users-status');
  try{const response=await fetch('/api/usage',{credentials:'same-origin',headers:{accept:'application/json'}});if(!response.ok)throw Error('USAGE_FAILED');const value=await response.json(),root=document.getElementById('usage');text(root,'契約送信者',value.contractedSenders);text(root,'有効送信者',value.activeSenders);text(root,'使用量(bytes)',value.consumedBytes);text(root,'残容量(bytes)',value.remainingBytes);}
  catch{usageStatus.textContent='利用状況を取得できませんでした。';}
  try{const response=await fetch('/api/management/users?offset=0&limit=50',{credentials:'same-origin',headers:{accept:'application/json'}});if(!response.ok)throw Error('USERS_FAILED');const value=await response.json(),root=document.getElementById('users');for(const user of value.users){const tr=document.createElement('tr');for(const item of [user.userId,user.role,user.membershipStatus,user.userStatus,user.canSend?'可':'不可']){const td=document.createElement('td');td.textContent=String(item);tr.append(td);}root.append(tr);}}
  catch{usersStatus.textContent='利用者情報を取得できませんでした。';}
}
void load();
