'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {webcrypto} = require('node:crypto');

const ui = require('../public/commercial-upload/commercial.js');
const root = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
const hex = (char) => char.repeat(64);

test('commercial template is generic and user text is never rewritten with sender identity', () => {
  assert.doesNotMatch(ui.DEFAULT_DRAFT, /atLIB株式会社|{{送信者氏名}}|{{ファイル名}}/);
  const base = 'こんにちは。\n編集した本文';
  assert.equal(ui.buildPreview(base, [], true), base);
  assert.equal(ui.buildPreview(base, ['one.txt', 'two.txt'], false), base);
  assert.equal(ui.buildPreview(base, ['one.txt', 'two.txt'], true),
    base + '\n\n【送付ファイル】\n・one.txt\n・two.txt');
  assert.equal(ui.buildPreview(base, ['<svg onload=alert(1)>'], true),
    base + '\n\n【送付ファイル】\n・<svg onload=alert(1)>');
});

test('draft is AES-GCM encrypted and tied to organization + user-scoped key', async () => {
  const keyA = hex('a'), keyB = hex('b');
  const draft = {body: '編集したテンプレートのみ', includeFilenames: false};
  const a = await ui.encryptDraft(keyA, draft, webcrypto);
  assert.doesNotMatch(a, /編集した|example.com|company|user|file.txt/);
  assert.deepEqual(await ui.decryptDraft(keyA, a, webcrypto), draft);
  await assert.rejects(ui.decryptDraft(keyB, a, webcrypto));
  assert.notEqual(ui.draftStorageName(keyA), ui.draftStorageName(keyB));
  const altered = JSON.parse(a);
  altered.data[0] ^= 1;
  await assert.rejects(ui.decryptDraft(keyA, JSON.stringify(altered), webcrypto));
});

test('invalid identity key and stored payload fail closed', async () => {
  assert.throws(() => ui.draftStorageName('public-email@company.example'), /INVALID_DRAFT_KEY/);
  await assert.rejects(ui.decryptDraft(hex('a'), '{"version":1,"iv":[],"data":[]}', webcrypto));
  await assert.rejects(ui.decryptDraft(hex('a'), '{"version":2,"iv":[],"data":[]}', webcrypto));
});

test('commercial content does not use the internal atLIB message, audit viewer or unsafe history HTML', () => {
  const html = read('public/commercial-upload/index.html');
  const script = read('public/commercial-upload/commercial.js');
  assert.match(html, /href="\/auth\/google\/login"/);
  assert.match(html, /id="auth-panel"/);
  assert.match(html, /id="workspace" hidden/);
  assert.match(html, /id="include-filenames"/);
  assert.match(html, /id="message-preview"/);
  assert.doesNotMatch(html, /href="\/audit.html"|atLIB株式会社の{{送信者氏名}}|14日/);
  assert.doesNotMatch(script, /innerHTML\s*=/);
  assert.match(script, /cell\.textContent\s*=/);
  assert.match(script, /expiresInDays:\s*7/);
  assert.match(script, /getItem\(draftStorageName\(activeKeyHex\)\)/);
  assert.match(script, /await api\('\/api\/session'\)/);
  assert.match(script, /function unauthenticated[\s\S]*ui\.to\.value = ''[\s\S]*ui\.cc\.value = ''/);
  assert.match(script, /function unauthenticated[\s\S]*ui\.history\.replaceChildren\(\)/);
  assert.match(script, /activeKeyHex = session\.draftKey;[\s\S]*ui\.history\.replaceChildren\(\);[\s\S]*ui\.workspace\.hidden = false/);
});

test('commercial page is isolated; legacy static view and global audit remain unavailable in commercial mode', () => {
  const server = read('src/upload-server.ts');
  const commercial = read('src/commercialUpload.ts');
  const stagingDocker = read('Dockerfile.staging.upload');
  assert.match(server, /if \(config\.commercial\)/);
  assert.match(server, /commercial-upload/);
  assert.match(server, /\['\/index\.html','\/upload\.js','\/audit\.html','\/audit\.js'\]/);
  assert.match(server, /else \{\s*app\.use\(express\.static\(path\.join\(__dirname, '\.\.\/public\/upload'\)\)\)/);
  assert.match(stagingDocker, /COPY --chown=node:node public\/commercial-upload/);
  assert.match(commercial, /createHmac\('sha256',secret\)/);
  assert.match(commercial, /'secure-send:commercial-message:v1:'/);
  assert.match(commercial, /role:p\.membership\.role,canSend:p\.membership\.canSend/);
});

test('shared download page renders API values without innerHTML', () => {
  const script = read('public/download/download.js');
  assert.doesNotMatch(script, /innerHTML\s*=/);
  assert.match(script, /name\.textContent = f\.filename/);
  assert.match(script, /document\.createTextNode\(part\)/);
  assert.match(script, /downloadList\.replaceChildren\(\)/);
});
