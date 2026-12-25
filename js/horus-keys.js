(function () {
  'use strict';

  const STORAGE_SESSION_KEY = 'wotan_auth_session_v1';

  function esc(s) {
    return String(s || '').replace(/[&<>"']/g, ch => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[ch]));
  }

  async function initHorusKeysPage() {
    if (new URLSearchParams(location.search).get('embed') === '1') {
      document.body.classList.add('is-embed');
    }
    const cfg = await (await fetch('../live-config.json', { cache: 'no-store' })).json();
    const apiUrl = cfg.appsScriptUrl;

    const statusPill = document.getElementById('keyAuthPill');
    const eligPanel = document.getElementById('eligPanel');
    const msgBox = document.getElementById('keysMsg');
    const newSecretCard = document.getElementById('newSecretCard');
    const newSecretCode = document.getElementById('newSecretCode');
    const keysTbody = document.getElementById('ownKeysBody');

    let resetTicket = '';

    async function callAppsScript(payload) {
      const r = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(payload),
      });
      return r.json();
    }

    function showMsg(text, isErr = false) {
      msgBox.hidden = false;
      msgBox.className = 'hl-msg ' + (isErr ? 'is-err' : 'is-ok');
      msgBox.textContent = text;
    }

    function getSession() {
      return localStorage.getItem(STORAGE_SESSION_KEY) || '';
    }

    async function refreshStatus() {
      const sess = getSession();
      const d = await callAppsScript({ action: 'liveApiStatus', sessionToken: sess });
      if (!d || !d.ok) {
        showMsg((d && d.error) || 'Erro ao consultar Apps Script.', true);
        return;
      }
      const el = d.eligibility || {};
      if (el.signedIn) {
        statusPill.textContent = `${el.nickname || 'DRIVER'} · SIGNED IN`;
        statusPill.className = 'hl-pill is-live';
      } else {
        statusPill.textContent = 'SIGN IN REQUIRED';
        statusPill.className = 'hl-pill is-locked';
      }

      const stepsHtml = [
        `<div>${el.signedIn ? '✅' : '⬜'} <strong>Conta logada</strong> (${esc(el.nickname || 'nenhum')})</div>`,
        `<div>${el.discordRegistered ? '✅' : '⬜'} <strong>Registrado no Discord</strong> (Roster / Claim)</div>`,
        `<div>${el.passwordResetCompleted ? '✅' : '⬜'} <strong>Password Reset / Claim definido</strong></div>`,
        `<div>${el.eligible ? '✅' : '🔒'} <strong>Liberado para gerar API Keys ilimitadas</strong> (Máx Live Global: ${d.maxLiveSlots || 32} slots)</div>`,
      ];
      if (Array.isArray(el.reasons) && el.reasons.length && !el.eligible) {
        stepsHtml.push(`<div style="color:#fca5a5;margin-top:4px;">Motivo: ${esc(el.reasons.join(' · '))}</div>`);
      }
      eligPanel.innerHTML = stepsHtml.join('');

      document.getElementById('mintForm').querySelector('button[type="submit"]').disabled = !el.eligible;
      renderOwnKeys(d.keys || []);
    }

    function renderOwnKeys(keys) {
      if (!keys.length) {
        keysTbody.innerHTML = '<tr><td colspan="6" style="color:var(--muted);">Nenhuma API Key gerada ainda nesta conta.</td></tr>';
        return;
      }
      keysTbody.innerHTML = '';
      for (const k of keys) {
        const tr = document.createElement('tr');
        const active = String(k.status || '').toUpperCase() === 'ACTIVE';
        const boundTxt = k.boundInstallId ? `<span class="hl-badge is-bound">${esc(k.browserHint || 'locked')}</span>` : '<span style="color:var(--muted);">Livre (1º uso)</span>';
        tr.innerHTML = `
          <td><code>${esc(k.maskedKey)}</code></td>
          <td>${esc(k.label || '')}</td>
          <td>${esc(k.browserHint || 'any')}</td>
          <td>${boundTxt}</td>
          <td><span class="hl-badge ${active ? 'is-active' : 'is-revoked'}">${esc(k.status)}</span></td>
          <td>${active ? `<button type="button" class="hl-btn is-danger is-sm" data-revoke="${esc(k.keyId)}">REVOGAR</button>` : '—'}</td>
        `;
        const btn = tr.querySelector('[data-revoke]');
        if (btn) {
          btn.addEventListener('click', async () => {
            const resp = await callAppsScript({
              action: 'revokeOwnLiveApiKey',
              sessionToken: getSession(),
              keyId: btn.getAttribute('data-revoke'),
            });
            if (resp && resp.ok) {
              showMsg('API Key revogada no Banco Privado Drive.');
              await refreshStatus();
            } else {
              showMsg((resp && resp.error) || 'Falha ao revogar.', true);
            }
          });
        }
        keysTbody.appendChild(tr);
      }
    }

    document.getElementById('loginForm').addEventListener('submit', async ev => {
      ev.preventDefault();
      const identifier = document.getElementById('loginNick').value.trim();
      const password = document.getElementById('loginPass').value;
      const d = await callAppsScript({ action: 'emailLogin', identifier, password });
      if (d && d.ok && d.sessionToken) {
        localStorage.setItem(STORAGE_SESSION_KEY, d.sessionToken);
        showMsg(`Logado como ${(d.user && d.user.nickname) || identifier}.`);
        await refreshStatus();
      } else {
        showMsg((d && d.error) || 'Falha no login.', true);
      }
    });

    document.getElementById('btnVerifyClaim').addEventListener('click', async () => {
      const nickname = document.getElementById('claimNick').value.trim();
      const code = document.getElementById('claimCode').value.trim();
      const d = await callAppsScript({ action: 'verifyPlayerClaimCode', nickname, code });
      if (d && d.ok && d.resetTicket) {
        resetTicket = d.resetTicket;
        document.getElementById('claimPassWrap').hidden = false;
        showMsg(`Código Discord validado para ${d.nickname}. Defina sua nova senha abaixo.`);
      } else {
        showMsg((d && d.error) || 'Código Discord inválido.', true);
      }
    });

    document.getElementById('btnSetClaimPass').addEventListener('click', async () => {
      const password = document.getElementById('claimNewPass').value;
      const d = await callAppsScript({ action: 'setPlayerClaimPassword', resetTicket, password });
      if (d && d.ok && d.sessionToken) {
        localStorage.setItem(STORAGE_SESSION_KEY, d.sessionToken);
        resetTicket = '';
        showMsg('Senha definida via Discord Reset e sessão iniciada! Já pode imprimir API Keys.');
        await refreshStatus();
      } else {
        showMsg((d && d.error) || 'Erro ao definir senha.', true);
      }
    });

    document.getElementById('mintForm').addEventListener('submit', async ev => {
      ev.preventDefault();
      const label = document.getElementById('mintLabel').value.trim() || 'Browser Key';
      const browserHint = document.getElementById('mintBrowser').value;
      const d = await callAppsScript({
        action: 'mintLiveApiKey',
        sessionToken: getSession(),
        label,
        browserHint,
      });
      if (d && d.ok && d.apiKey) {
        newSecretCard.hidden = false;
        newSecretCode.textContent = d.apiKey;
        showMsg(d.message || 'API Key impressa e salva no banco privado!');
        await refreshStatus();
      } else {
        showMsg((d && d.error) || 'Falha ao gerar API Key.', true);
      }
    });

    document.getElementById('btnCopySecret').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(newSecretCode.textContent.trim());
        showMsg('API Key copiada! Cole no popup da extensão deste navegador.');
      } catch (_) {}
    });

    document.getElementById('btnLogoutKeys').addEventListener('click', async () => {
      localStorage.removeItem(STORAGE_SESSION_KEY);
      newSecretCard.hidden = true;
      showMsg('Sessão encerrada.');
      await refreshStatus();
    });

    window.addEventListener('message', async ev => {
      if (
        ev.origin !== 'https://www.wotanrace.org' &&
        ev.origin !== 'https://wotanrace.org' &&
        ev.origin !== location.origin
      ) return;
      const msg = ev.data;
      if (msg && msg.kind === 'wotan-cross-session' && msg.sessionToken) {
        localStorage.setItem(STORAGE_SESSION_KEY, String(msg.sessionToken));
        await refreshStatus();
      }
    });

    await refreshStatus();
  }

  window.initHorusKeysPage = initHorusKeysPage;
})();
