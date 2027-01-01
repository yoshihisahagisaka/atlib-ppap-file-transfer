/* P4-A browser-bridge.cjs port; candidate only; no SDK script URLs or actual card input in isolated tests. */
window.installSignupBridge = function(approvedAuthorization, handoff, showStatus) {
  'use strict';
  const el = id => document.getElementById(id);
  const button = el('open');
  const status = message => { showStatus(message); };
  const clearToken = () => { el('tkn').value = ''; };
  const order = Object.freeze(approvedAuthorization);
  const getSDK = () => typeof CPToken !== 'undefined' && typeof CPToken?.CardInfo === 'function'
    ? CPToken : typeof window.CPToken?.CardInfo === 'function' ? window.CPToken : null;
  const get3DS = () => typeof ThreeDSAdapter !== 'undefined' && typeof ThreeDSAdapter?.authenticate === 'function'
    ? ThreeDSAdapter : typeof window.ThreeDSAdapter?.authenticate === 'function' ? window.ThreeDSAdapter : null;
  const ready = () => getSDK() !== null && get3DS() !== null;
  button.disabled = true;
  let timer = null, attempts = 0, closed = false, phase = 'WAITING';
  const finish = message => {
    phase = 'TERMINAL'; button.disabled = true; clearToken();
    if (timer !== null) {window.clearTimeout(timer); timer = null;}
    status(message);
  };
  el('mainform').addEventListener('submit', event => {
    event.preventDefault(); finish('STOP: FORM_SUBMIT_BLOCKED');
  });
  const checkReady = () => {
    timer = null;
    if (closed || phase !== 'WAITING') return;
    if (ready()) {phase = 'READY'; button.disabled = false; status('READY'); return;}
    if (attempts++ >= 100) {finish('STOP: SDK_TIMEOUT'); return;}
    status('WAITING_FOR_BOTH_SDKS');
    timer = window.setTimeout(checkReady, 100);
  };
  checkReady();
  button.addEventListener('click', () => {
    if (closed || phase !== 'READY' || button.disabled) return;
    if (!ready()) {finish('STOP: SDK_UNAVAILABLE'); return;}
    phase = 'TOKEN_PENDING'; button.disabled = true; clearToken();
    status('TOKEN_PENDING');
    // Fixture timeout unchanged. Private value is provided only from approved server policy.
    const privateTimeout=document.body?.dataset?.phase6FlowTimeoutMs;
    const timeout=privateTimeout===undefined?120000:Number(privateTimeout);
    if(!Number.isSafeInteger(timeout)||timeout<1||timeout>2147483647){finish('STOP: SDK_POLICY_INVALID');return;}
    timer = window.setTimeout(() => finish(privateTimeout===undefined?'STOP: MOCK_FLOW_TIMEOUT':'STOP: FLOW_TIMEOUT'), timeout);
    try {
      getSDK().CardInfo({aid:order.aid}, resultCode => {
        if (closed || phase !== 'TOKEN_PENDING') {clearToken(); return;}
        if (resultCode !== 'Success') {finish('STOP: TOKEN_CALLBACK_FAILURE'); return;}
        // Official SDK writes the token to #tkn before calling back.
        const tkn = el('tkn').value;
        if (typeof tkn !== 'string' || !tkn || tkn.length>4096 || /[^\x21-\x7e]/.test(tkn)) {
          finish('STOP: TOKEN_MISSING_OR_INVALID'); return;
        }
        const adapter = get3DS();
        if (!adapter) {finish('STOP: SDK_UNAVAILABLE'); return;}
        phase = 'AUTH_PENDING'; status('AUTH_PENDING');
        try {
          adapter.authenticate({tkn, ...order}, authCode => {
            if (closed || phase !== 'AUTH_PENDING') {clearToken(); return;}
            // Success means request accepted, NOT authentication/payment success.
            if (authCode !== 'Success') {finish('STOP: 3DS_CALLBACK_FAILURE'); return;}
            // A callback is a request acknowledgement, not payment success.
            // The future authenticated transport is deliberately absent here.
            finish('3DS_REQUEST_ACCEPTED');
            try { if (typeof handoff !== 'function') {status('STOP: HANDOFF_NOT_CONFIGURED'); return;}
              handoff({tkn, authRequestAccepted:true}).catch(() => status('STOP: HANDOFF_UNKNOWN'));
            } catch {status('STOP: HANDOFF_UNKNOWN');}
          });
        } catch {finish('STOP: 3DS_EXCEPTION');}
      });
    } catch {finish('STOP: TOKEN_EXCEPTION');}
  });
  window.addEventListener('pagehide', () => {closed = true; finish('STOP: PAGE_CLOSED');});
};
