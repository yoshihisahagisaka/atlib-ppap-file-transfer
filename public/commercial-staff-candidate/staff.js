'use strict';
const dashboardMonth=document.getElementById('dashboard-month'),cards=document.getElementById('dashboard-cards'),trend=document.getElementById('dashboard-trend');
if(dashboardMonth){const d=new Date();dashboardMonth.value=`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`;document.getElementById('dashboard-load').addEventListener('click',async()=>{cards.replaceChildren();trend.replaceChildren();const [summary,series]=await Promise.all([fetch(`/api/staff/dashboard?month=${encodeURIComponent(dashboardMonth.value)}`),fetch(`/api/staff/dashboard/trend?month=${encodeURIComponent(dashboardMonth.value)}&months=6`)]);if(!summary.ok||!series.ok){cards.textContent='Dashboard unavailable';return;}const data=await summary.json();for(const [label,metric] of [['Revenue',data.revenue],['Cost',data.cost],['Profit',data.profit]]){const box=document.createElement('div');box.className='card';const title=document.createElement('span'),value=document.createElement('strong'),status=document.createElement('small');title.textContent=label;value.textContent=metric.value===null?'Unknown':metric.value;status.textContent=metric.status;box.append(title,value,status);cards.append(box);}for(const row of await series.json()){const tr=document.createElement('tr');for(const value of [row.month,row.revenue.value??'Unknown',row.cost.value??'Unknown',row.profit.value??'Unknown',row.profit.status]){const td=document.createElement('td');td.textContent=String(value);tr.append(td);}trend.append(tr);}});}
const csv=document.getElementById('cost-csv');if(csv)document.getElementById('cost-preview').addEventListener('click',()=>{const out=document.getElementById('cost-preview-result');try{const rows=csv.value.trim().split(/\r?\n/).slice(1).filter(Boolean).map(line=>{const [category,amountYen,note='']=line.split(',');if(!['dnsfilter','cloud','mail','operations','other'].includes(category)||!/^\d+$/.test(amountYen))throw Error();return {category,amountYen,note:note||null};});if(rows.length<1||rows.length>9)throw Error();out.textContent=JSON.stringify(rows,null,2);}catch{out.textContent='Invalid CSV';}});
let offset = 0;
let selectedOrganizationId = null;
function put(root, label, value) { const term = document.createElement('dt'); const description = document.createElement('dd'); term.textContent = label; description.textContent = String(value ?? '-'); root.append(term, description); }
async function showDetails(id) {
  const response = await fetch(`/api/staff/organizations/${encodeURIComponent(id)}`, { credentials: 'same-origin', headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error('DETAIL_FAILED');
  const value = await response.json(), root = document.getElementById('organization-detail'); root.replaceChildren();
  put(root, 'Organization', value.name); put(root, 'Status', value.status); put(root, 'Current contract revision', value.revision); put(root, 'Future contract revision', value.future_revision); put(root, 'Consumed bytes', value.consumed_bytes); selectedOrganizationId = id;
}
async function loadOrganizations() {
  const status = document.getElementById('status');
  try {
    const response = await fetch(`/api/staff/organizations?limit=50&offset=${offset}`, { credentials: 'same-origin', headers: { accept: 'application/json' } });
    if (!response.ok) throw new Error('LOAD_FAILED');
    const value = await response.json(), root = document.getElementById('organizations'); root.replaceChildren();
    for (const organization of value.organizations) {
      const row = document.createElement('tr'); row.tabIndex = 0;
      row.addEventListener('click', () => void showDetails(organization.id));
      row.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') void showDetails(organization.id); });
      for (const item of [organization.name, organization.status, organization.revision ?? '-', organization.contracted_sender_seats ?? '-', organization.consumed_bytes ?? '-']) { const cell = document.createElement('td'); cell.textContent = String(item); row.append(cell); }
      root.append(row);
    }
    status.textContent = ''; const next = document.getElementById('next'); next.disabled = value.nextOffset === null; next.onclick = () => { offset = value.nextOffset; void loadOrganizations(); };
  } catch { status.textContent = 'Organizations could not be loaded.'; }
}
document.getElementById('preview-form').addEventListener('submit', async event => {
  event.preventDefault(); const result = document.getElementById('preview-result');
  if (!selectedOrganizationId) { result.textContent = 'Select an organization first.'; return; }
  try {
    const response = await fetch('/api/staff/billing/preview', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ organizationId: selectedOrganizationId, priceVersionId: document.getElementById('preview-price').value, contractedSenderSeats: Number(document.getElementById('preview-seats').value) }) });
    if (!response.ok) throw new Error('PREVIEW_FAILED'); const value = await response.json(); result.textContent = value.status === 'CALCULATED' ? `Monthly subtotal: ${value.monthlySubtotalYen} JPY` : 'Individual review required.';
  } catch { result.textContent = 'The preview could not be calculated.'; }
});
void loadOrganizations();
