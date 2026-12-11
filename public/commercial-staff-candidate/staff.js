'use strict';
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
