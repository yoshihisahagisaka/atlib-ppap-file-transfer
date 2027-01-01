'use strict';

// Commercial-only UI. The internal IAP upload UI remains unchanged.
const DEFAULT_DRAFT = [
  'いつもお世話になっております。',
  'ファイルをお送りいたします。',
  '',
  '【ダウンロード手順】',
  '通知メールのリンクを開き、ご自身のメールアドレスに届く確認コードを入力してダウンロードしてください。',
  '',
  'ご不明な点がございましたら、送信者までお問い合わせください。'
].join('\n');

const TRANSFER_STATUS = Object.freeze({
  pending_upload: 'アップロード待ち',
  scanning: 'ウイルススキャン中',
  clean: '検査完了（ダウンロード可能）',
  infected: 'ウイルス検出（利用不可）',
  expired: '期限切れ／上限到達',
  revoked: '送信者が取り消しました'
});

function buildPreview(base, filenames, includeFilenames) {
  const body = String(base).trimEnd();
  if (!includeFilenames || !filenames.length) return body;
  return body + '\n\n【送付ファイル】\n' +
    filenames.map((f) => '・' + f).join('\n');
}

function draftStorageName(keyHex) {
  if (!/^[a-f0-9]{64}$/.test(keyHex)) throw new Error('INVALID_DRAFT_KEY');
  return 'secure-send:commercial-draft:v1:' + keyHex.slice(0, 24);
}
function fromHex(hex) {
  if (!/^[a-f0-9]{64}$/.test(hex)) throw new Error('INVALID_DRAFT_KEY');
  return new Uint8Array(hex.match(/.{2}/g).map((value) => parseInt(value, 16)));
}
async function encryptDraft(keyHex, draft, webCrypto) {
  const key = await webCrypto.subtle.importKey('raw', fromHex(keyHex), 'AES-GCM', false, ['encrypt']);
  const iv = webCrypto.getRandomValues(new Uint8Array(12));
  const plain = new TextEncoder().encode(JSON.stringify({
    body: draft.body,
    includeFilenames: draft.includeFilenames
  }));
  const encrypted = await webCrypto.subtle.encrypt({name: 'AES-GCM', iv}, key, plain);
  return JSON.stringify({version: 1, iv: Array.from(iv), data: Array.from(new Uint8Array(encrypted))});
}
async function decryptDraft(keyHex, stored, webCrypto) {
  const payload = JSON.parse(stored);
  if (payload.version !== 1 ||
      !Array.isArray(payload.iv) || payload.iv.length !== 12 ||
      !Array.isArray(payload.data) || payload.data.length > 12000) {
    throw new Error('INVALID_DRAFT_FORMAT');
  }
  const key = await webCrypto.subtle.importKey('raw', fromHex(keyHex), 'AES-GCM', false, ['decrypt']);
  const decoded = await webCrypto.subtle.decrypt(
    {name: 'AES-GCM', iv: new Uint8Array(payload.iv)},
    key, new Uint8Array(payload.data)
  );
  const draft = JSON.parse(new TextDecoder().decode(decoded));
  if (typeof draft.body !== 'string' || draft.body.length > 1800 ||
      typeof draft.includeFilenames !== 'boolean') throw new Error('INVALID_DRAFT_CONTENT');
  return draft;
}
function addTextCell(row, value) {
  const cell = document.createElement('td');
  cell.textContent = String(value ?? '');
  row.appendChild(cell);
  return cell;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {DEFAULT_DRAFT, buildPreview, draftStorageName, encryptDraft, decryptDraft};
}

if (typeof document !== 'undefined') {
  const $ = (id) => document.getElementById(id);
  const ui = {
    auth: $('auth-panel'), authStatus: $('auth-status'),
    workspace: $('workspace'), account: $('account-status'),
    compose: $('compose-panel'), draft: $('message'),
    include: $('include-filenames'), draftStatus: $('draft-status'),
    sender: $('sender-name'), to: $('to'), cc: $('cc'), files: $('files'),
    preview: $('message-preview'), send: $('send-button'),
    sendStatus: $('send-status'), history: $('history-rows'),
    historyStatus: $('history-status'), customerAdmin: $('customer-admin-panel'),
    adminHistory: $('admin-history-rows'), adminStatus: $('admin-status')
  };
  let activeKeyHex = null, activePrincipal = null;
  let saveSerial = 0;

  function selectedFiles() {
    return Array.from(ui.files.files || []);
  }
  function setMessage(el, message, error) {
    el.textContent = message;
    el.classList.toggle('error', Boolean(error));
  }
  function preview() {
    const value = buildPreview(
      ui.draft.value, selectedFiles().map((file) => file.name), ui.include.checked
    );
    ui.preview.textContent = value;
    return value;
  }
  async function api(path, options) {
    const response = await fetch(path, {
      credentials: 'same-origin',
      cache: 'no-store',
      ...options,
      headers: {'Content-Type': 'application/json', ...(options && options.headers)}
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      const error = new Error(typeof body.error === 'string' ? body.error : 'HTTP_' + response.status);
      error.httpStatus = response.status;
      throw error;
    }
    return response.json();
  }
  function adminRange(kind='transfers') { return {kind,from:$('admin-from').value,to:$('admin-to').value}; }
  function canonical(value){if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';if(value&&typeof value==='object')return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}';return JSON.stringify(value);}
  async function canonicalSha256(value){const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(canonical(value)));return [...new Uint8Array(digest)].map(value=>value.toString(16).padStart(2,'0')).join('');}
  function clearCustomerAdmin(){ui.adminHistory.replaceChildren();ui.adminStatus.textContent='';for(const id of['admin-target-user','admin-operation','admin-hash'])$(id).value='';$('admin-can-send').checked=false;ui.customerAdmin.hidden=true;$('customer-management-link').hidden=true;$('legacy-customer-admin').hidden=false;activePrincipal=null;}
  async function loadAdminHistory() {
    const q=adminRange(),value=await api(`/api/audit-logs?kind=${q.kind}&from=${encodeURIComponent(q.from)}&to=${encodeURIComponent(q.to)}&limit=200`);ui.adminHistory.replaceChildren();for(const item of value.entries){const row=document.createElement('tr');for(const cell of[item.recordedAt,item.sender,item.to,item.filename,item.status])addTextCell(row,cell);ui.adminHistory.append(row);}setMessage(ui.adminStatus,value.hasMore?'先頭200件を表示しています。':'',false);
  }
  function unauthenticated(message, error) {
    ui.workspace.hidden = true;
    ui.auth.hidden = false;
    ui.compose.hidden = true;
    activeKeyHex = null;
    saveSerial++;
    ui.draft.value = '';
    ui.include.checked = true;
    ui.sender.value = '';
    ui.to.value = '';
    ui.cc.value = '';
    ui.files.value = '';
    ui.preview.textContent = '';
    ui.history.replaceChildren();
    clearCustomerAdmin();
    ui.account.textContent = '';
    setMessage(ui.draftStatus, '', false);
    setMessage(ui.sendStatus, '', false);
    setMessage(ui.historyStatus, '', false);
    setMessage(ui.authStatus, message, error);
  }
  async function restoreDraft() {
    ui.draft.value = DEFAULT_DRAFT;
    ui.include.checked = true;
    let saved;
    try {
      saved = localStorage.getItem(draftStorageName(activeKeyHex));
      if (saved) {
        const draft = await decryptDraft(activeKeyHex, saved, window.crypto);
        ui.draft.value = draft.body;
        ui.include.checked = draft.includeFilenames;
      }
      setMessage(ui.draftStatus, saved ? '前回の本文設定を読み込みました。' : '', false);
    } catch {
      // Never fall back to unencrypted persistence or reuse another user's draft.
      setMessage(ui.draftStatus, '本文設定を復元できません。この画面では初期文面を使います。', true);
    }
    preview();
  }
  async function persistDraft() {
    if (!activeKeyHex) return;
    const serial = ++saveSerial;
    const key = activeKeyHex;
    const draft = {body: ui.draft.value, includeFilenames: ui.include.checked};
    try {
      const cipher = await encryptDraft(key, draft, window.crypto);
      if (serial !== saveSerial || key !== activeKeyHex) return;
      localStorage.setItem(draftStorageName(key), cipher);
      setMessage(ui.draftStatus, '本文設定を暗号化して保存しました。', false);
    } catch {
      setMessage(ui.draftStatus, 'この端末では本文設定を保存できません（送信は可能です）。', true);
    }
  }
  async function loadHistory() {
    const records = await api('/api/transfers');
    ui.history.replaceChildren();
    const rows = Array.isArray(records.transfers) ? records.transfers : [];
    for (const record of rows) {
      const row = document.createElement('tr');
      addTextCell(row, record.recipientEmail);
      addTextCell(row, record.filename);
      addTextCell(row, TRANSFER_STATUS[record.status] || '確認中');
      addTextCell(row, String(record.downloadCount ?? 0) + '/' + String(record.maxDownloads ?? '-'));
      const date = new Date(record.expiresAt);
      addTextCell(row, Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('ja-JP'));
      const operation = document.createElement('td');
      if (record.status === 'clean' && typeof record.groupId === 'string') {
        const revoke = document.createElement('button');
        revoke.className = 'secondary';
        revoke.type = 'button';
        revoke.textContent = '取消';
        revoke.addEventListener('click', async () => {
          if (!window.confirm('この送信を取り消しますか？')) return;
          revoke.disabled = true;
          try {
            await api('/api/transfer-groups/' + encodeURIComponent(record.groupId) + '/revoke', {method: 'POST'});
            await loadHistory();
          } catch {
            setMessage(ui.historyStatus, '取消処理に失敗しました。', true);
            revoke.disabled = false;
          }
        });
        operation.appendChild(revoke);
      }
      row.appendChild(operation);
      ui.history.appendChild(row);
    }
    setMessage(ui.historyStatus, rows.length ? '' : '送信履歴はありません。', false);
  }
  async function initialize() {
    let session;
    try {
      session = await api('/api/session');
      if (!/^[a-f0-9]{64}$/.test(session.draftKey)) throw new Error('INVALID_SESSION');
    } catch (error) {
      const denied = error.httpStatus === 403;
      unauthenticated(
        denied
          ? 'Google認証済みでも、企業と利用者の登録・有効な所属が確認できません。管理担当者にご連絡ください。'
          : error.httpStatus === 401
            ? 'Googleでログインしてください。'
            : 'ログイン状態を確認できません。時間をおいて再度お試しください。',
        denied || error.httpStatus !== 401
      );
      return;
    }
    clearCustomerAdmin();activeKeyHex=session.draftKey;activePrincipal={organizationId:session.organizationId,userId:session.userId};
    // Never expose a previous principal's in-memory form or history while the
    // current principal's scoped data is being restored.
    ui.sender.value = '';
    ui.to.value = '';
    ui.cc.value = '';
    ui.files.value = '';
    ui.history.replaceChildren();
    ui.auth.hidden = true;
    ui.workspace.hidden = false;
    ui.compose.hidden = session.canSend !== true;
    ui.customerAdmin.hidden = session.role !== 'admin';
    const dedicatedManagement=session.role==='admin'&&session.customerManagementAvailable===true;
    $('customer-management-link').hidden=!dedicatedManagement;
    $('legacy-customer-admin').hidden=dedicatedManagement;
    ui.account.textContent = session.canSend === true
      ? '認証済み。所属企業の送信権限を確認しました。'
      : '認証済みですが、送信者権限がありません。';
    if (session.canSend === true) await restoreDraft();
    try {
      await loadHistory();
    } catch {
      setMessage(ui.historyStatus, '送信履歴を取得できません。', true);
    }
  }
  ui.draft.addEventListener('input', () => {preview(); void persistDraft();});
  ui.include.addEventListener('change', () => {preview(); void persistDraft();});
  ui.files.addEventListener('change', preview);
  $('reset-draft').addEventListener('click', async () => {
    if (!activeKeyHex) return;
    saveSerial++;
    try { localStorage.removeItem(draftStorageName(activeKeyHex)); }
    catch { setMessage(ui.draftStatus, '保存設定を消去できません。', true); return; }
    ui.draft.value = DEFAULT_DRAFT;
    ui.include.checked = true;
    preview();
    setMessage(ui.draftStatus, '本文設定を初期化しました。', false);
  });
  $('logout').addEventListener('click', async () => {
    try {
      await api('/api/logout', {method: 'POST'});
      unauthenticated('ログアウトしました。再度利用する際はGoogleでログインしてください。', false);
    } catch {
      setMessage(ui.sendStatus, 'ログアウトに失敗しました。', true);
    }
  });
  $('admin-history').addEventListener('click',()=>void loadAdminHistory().catch(()=>setMessage(ui.adminStatus,'企業履歴を取得できません。',true)));
  $('admin-csv').addEventListener('click',async()=>{try{const response=await fetch('/api/audit-logs/export',{method:'POST',credentials:'same-origin',cache:'no-store',headers:{'Content-Type':'application/json'},body:JSON.stringify({...adminRange(),format:'csv'})});if(!response.ok)throw Error();const url=URL.createObjectURL(await response.blob()),link=document.createElement('a');link.href=url;link.download='secure-send-history.csv';link.click();URL.revokeObjectURL(url);setMessage(ui.adminStatus,'CSVを出力しました。',false);}catch{setMessage(ui.adminStatus,'CSVを出力できません。',true);}});
  $('admin-sender-save').addEventListener('click',async()=>{try{if(!activePrincipal)throw Error();const targetUserId=$('admin-target-user').value.trim(),enabled=$('admin-can-send').checked,operationId=crypto.randomUUID(),payload={kind:'sender_permission',organizationId:activePrincipal.organizationId,actorUserId:activePrincipal.userId,targetUserId,enabled},canonicalSha256=await canonicalSha256(payload);$('admin-operation').value=operationId;$('admin-hash').value=canonicalSha256;const value=await api('/api/customer-admin/sender-permission',{method:'POST',body:JSON.stringify({targetUserId,enabled,operationId,canonicalSha256})});setMessage(ui.adminStatus,'送信者権限: '+value.status,false);}catch{setMessage(ui.adminStatus,'送信者権限を変更できません。',true);}});
  $('send-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!activeKeyHex) return unauthenticated('Googleでログインしてください。', false);
    const files = selectedFiles();
    if (!files.length) return setMessage(ui.sendStatus, 'ファイルを選択してください。', true);
    const note = preview();
    if (note.length > 2000) return setMessage(ui.sendStatus, '送信メッセージが2000文字を超えています。', true);
    if (files.some((f) => f.size === 0 || f.size > 200 * 1024 * 1024))
      return setMessage(ui.sendStatus, 'ファイルは1件200MB以下の空でないファイルを選択してください。', true);
    ui.send.disabled = true;
    try {
      await persistDraft();
      setMessage(ui.sendStatus, '送信準備中です。', false);
      const group = await api('/api/transfer-groups', {
        method: 'POST', body: JSON.stringify({
          senderName: ui.sender.value.trim(),
          to: ui.to.value,
          cc: ui.cc.value || undefined,
          recipientNote: note,
          expiresInDays: 7
        })
      });
      const created = [];
      for (const file of files) {
        const result = await api('/api/transfers', {
          method: 'POST', body: JSON.stringify({
            groupId: group.groupId, filename: file.name,
            contentType: file.type || 'application/octet-stream', sizeBytes: file.size
          })
        });
        created.push({...result, file});
      }
      setMessage(ui.sendStatus, 'ファイルをアップロードしています。', false);
      await Promise.all(created.map(async (item) => {
        const response = await fetch(item.uploadUrl, {
          method: 'PUT', headers: item.uploadHeaders || {'Content-Type': item.file.type || 'application/octet-stream'},
          body: item.file
        });
        if (!response.ok) throw new Error('UPLOAD_FAILED_' + response.status);
      }));
      setMessage(ui.sendStatus, 'ウイルススキャン中です。', false);
      await Promise.all(created.map((item) => api('/api/transfers/' + encodeURIComponent(item.transferId) + '/complete', {
        method: 'POST', body: JSON.stringify({groupId: group.groupId, groupToken: group.downloadToken})
      })));
      setMessage(ui.sendStatus, '送信処理が完了しました。受信者への通知と状態は履歴でご確認ください。', false);
      ui.to.value = '';
      ui.cc.value = '';
      ui.files.value = '';
      preview();
      await loadHistory();
    } catch (error) {
      if (error.httpStatus === 401) unauthenticated('ログインが期限切れです。再度Googleでログインしてください。', false);
      else setMessage(ui.sendStatus, '送信を完了できませんでした。状態を確認してから再試行してください（' + (error.message || 'UNKNOWN') + '）。', true);
    } finally {
      ui.send.disabled = false;
    }
  });
  ui.draft.value = DEFAULT_DRAFT;
  {const end=new Date(),start=new Date(end.getTime()-30*86400000);$('admin-from').value=start.toISOString();$('admin-to').value=end.toISOString();}
  preview();
  void initialize();
}
