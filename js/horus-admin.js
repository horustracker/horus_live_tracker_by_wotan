(function () {
  'use strict';

  const STORAGE_ADMINKEY = 'horus_owner_admin_key_v1';
  const STORAGE_TICKET_KEY = 'horus_broadcast_ticket_v1';
  const STORAGE_SESSION_KEY = 'wotan_auth_session_v1';

  function esc(s) {
    return String(s || '').replace(/[&<>"']/g, ch => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[ch]));
  }

  async function initHorusAdminPage() {
    const cfg = await (await fetch('../live-config.json', { cache: 'no-store' })).json();
    const apiUrl = cfg.appsScriptUrl;

    const gateWrap = document.getElementById('adminGateWrap');
    const workspace = document.getElementById('adminWorkspace');
    const gateMsg = document.getElementById('gateMsg');
    const tpl = document.getElementById('adminDashboardTpl');

    let pollTimer = null;
    let mounted = false;

    function showGateError(txt) {
      gateMsg.hidden = false;
      gateMsg.className = 'hl-msg is-err';
      gateMsg.textContent = txt;
    }

    function getAdminKey() {
      return sessionStorage.getItem(STORAGE_ADMINKEY) || localStorage.getItem(STORAGE_ADMINKEY) || '';
    }

    function getTicket() {
      try {
        const raw = localStorage.getItem(STORAGE_TICKET_KEY);
        if (!raw) return '';
        const p = JSON.parse(raw);
        if (p && p.ticket && (!p.expiresAt || p.expiresAt > Date.now() + 10000)) return p.ticket;
      } catch (_) {}
      return '';
    }

    function getHeaders() {
      const h = { 'Content-Type': 'application/json' };
      const ak = getAdminKey();
      const tk = getTicket();
      if (ak) h['Authorization'] = 'Bearer ' + ak;
      if (tk) h['X-Khan-Ticket'] = tk;
      return h;
    }

    async function callWorker(path, method = 'GET', body = null) {
      const url = `${cfg.workerUrl}${path}${path.includes('?') ? '&' : '?'}room=${encodeURIComponent(cfg.room || 'main')}`;
      const r = await fetch(url, {
        method,
        headers: getHeaders(),
        body: body ? JSON.stringify(body) : null,
      });
      return { status: r.status, data: await r.json().catch(() => ({ ok: false })) };
    }

    function lockScreen() {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      mounted = false;
      workspace.innerHTML = '';
      workspace.hidden = true;
      gateWrap.hidden = false;
    }

    function mountDashboard() {
      if (mounted) return;
      mounted = true;
      workspace.innerHTML = '';
      workspace.appendChild(tpl.content.cloneNode(true));
      gateWrap.hidden = true;
      workspace.hidden = false;

      const msgEl = document.getElementById('adminMsg');
      const mintedBanner = document.getElementById('adminMintedBanner');
      const mintedSecretEl = document.getElementById('adminMintedSecret');

      const showMsg = (txt, err = false) => {
        msgEl.hidden = false;
        msgEl.className = 'hl-msg ' + (err ? 'is-err' : 'is-ok');
        msgEl.textContent = txt;
      };

      document.getElementById('btnAdminLogout').addEventListener('click', () => {
        localStorage.removeItem(STORAGE_TICKET_KEY);
        localStorage.removeItem(STORAGE_ADMINKEY);
        sessionStorage.removeItem(STORAGE_ADMINKEY);
        lockScreen();
      });

      document.getElementById('adminCfgForm').addEventListener('submit', async ev => {
        ev.preventDefault();
        const payload = {
          maxSlots: Number(document.getElementById('cfgMaxSlots').value || 32),
          batchMs: Number(document.getElementById('cfgBatchMs').value || 2000),
          sampleHz: Number(document.getElementById('cfgSampleHz').value || 5),
          publicDisplay: document.getElementById('cfgPublicDisplay').checked,
          requireApiKey: document.getElementById('cfgRequireKey').checked,
          onlyInRace: document.getElementById('cfgOnlyInRace').checked,
        };
        const r = await callWorker('/api/broadcast/config', 'POST', payload);
        if (r.data && r.data.ok) {
          showMsg(`Config live salva! Max Slots: ${r.data.config.maxSlots} · Display Público: ${r.data.config.publicDisplay}`);
          await refreshTables(showMsg);
        } else {
          showMsg((r.data && r.data.error) || 'Falha ao atualizar config.', true);
        }
      });

      document.getElementById('adminMintForm').addEventListener('submit', async ev => {
        ev.preventDefault();
        const nickname = document.getElementById('adminMintNick').value.trim();
        const label = document.getElementById('adminMintLabel').value.trim() || 'Admin Key';
        const browserHint = document.getElementById('adminMintBrowser').value;
        const r = await callWorker('/api/broadcast/keys/mint', 'POST', { nickname, label, browserHint });
        if (r.data && r.data.ok && r.data.apiKey) {
          mintedBanner.hidden = false;
          mintedSecretEl.textContent = r.data.apiKey;
          showMsg(`API Key ${r.data.record && r.data.record.key_id} impressa para ${nickname || 'Driver'} (${browserHint}).`);
          await refreshTables(showMsg);
        } else {
          showMsg((r.data && r.data.error) || 'Erro ao imprimir API Key.', true);
        }
      });

      document.getElementById('adminPassForm').addEventListener('submit', async ev => {
        ev.preventDefault();
        const p1 = document.getElementById('newAdminPass').value;
        const p2 = document.getElementById('confirmAdminPass').value;
        if (p1 !== p2) {
          showMsg('Senhas não conferem.', true);
          return;
        }
        const r = await callWorker('/api/broadcast/set-password', 'POST', { newPassword: p1 });
        if (r.data && r.data.ok) {
          document.getElementById('newAdminPass').value = '';
          document.getElementById('confirmAdminPass').value = '';
          showMsg(r.data.message || 'Senha atualizada!');
        } else {
          showMsg((r.data && r.data.error) || 'Erro ao atualizar senha.', true);
        }
      });

      document.getElementById('btnCopyAdminSecret').addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(mintedSecretEl.textContent.trim());
          showMsg('Chave copiada!');
        } catch (_) {}
      });

      if (pollTimer) clearInterval(pollTimer);
      pollTimer = setInterval(() => refreshTables(showMsg), 8000);
    }

    async function refreshTables(showMsg) {
      const stResp = await callWorker('/api/status');
      const keysResp = await callWorker('/api/broadcast/keys');
      if (stResp.status === 401 || keysResp.status === 401) {
        lockScreen();
        return false;
      }
      mountDashboard();
      if (!showMsg) {
        const m = document.getElementById('adminMsg');
        showMsg = (txt, err = false) => { m.hidden = false; m.className = 'hl-msg ' + (err ? 'is-err' : 'is-ok'); m.textContent = txt; };
      }

      const snap = stResp.data || {};
      const c = snap.config || {};
      document.getElementById('cfgMaxSlots').value = c.maxSlots || 32;
      document.getElementById('cfgBatchMs').value = c.batchMs || 2000;
      document.getElementById('cfgSampleHz').value = c.sampleHz || 5;
      document.getElementById('cfgPublicDisplay').checked = c.publicDisplay !== false;
      document.getElementById('cfgOnlyInRace').checked = Boolean(c.onlyInRace);
      document.getElementById('cfgRequireKey').checked = c.requireApiKey !== false;

      const activeSlotsBody = document.getElementById('activeSlotsBody');
      const workerKeysBody = document.getElementById('workerKeysBody');
      const driveKeysBody = document.getElementById('driveKeysBody');

      const activeList = snap.active || [];
      if (!activeList.length) {
        activeSlotsBody.innerHTML = '<tr><td colspan="6" style="color:var(--muted);">Nenhum slot live ativo agora.</td></tr>';
      } else {
        activeSlotsBody.innerHTML = '';
        for (const sl of activeList) {
          const tr = document.createElement('tr');
          tr.innerHTML = `
            <td>#${sl.slotIndex}</td>
            <td><strong>${esc(sl.nick)}</strong></td>
            <td>${esc(sl.tier)}</td>
            <td><code>${esc(sl.keyId || sl.key || '-')}</code></td>
            <td>${sl.inRace ? 'RACE' : 'ROAM'}</td>
            <td><button type="button" class="hl-btn is-danger is-sm">KICK</button></td>
          `;
          tr.querySelector('button').addEventListener('click', async () => {
            await callWorker('/api/broadcast/kick', 'POST', { keyId: sl.keyId || '', nick: sl.nick });
            showMsg(`Slot ${sl.nick} desconectado.`);
            await refreshTables(showMsg);
          });
          activeSlotsBody.appendChild(tr);
        }
      }

      const wKeys = (keysResp.data && keysResp.data.keys) || [];
      if (!wKeys.length) {
        workerKeysBody.innerHTML = '<tr><td colspan="7" style="color:var(--muted);">Nenhuma key no Cloudflare DO.</td></tr>';
      } else {
        workerKeysBody.innerHTML = '';
        for (const k of wKeys) {
          const active = String(k.status || '').toUpperCase() === 'ACTIVE';
          const tr = document.createElement('tr');
          tr.innerHTML = `
            <td><code>${esc(k.keyId)}</code></td>
            <td><code>${esc(k.maskedKey)}</code></td>
            <td>${esc(k.nickname || '-')}</td>
            <td>${esc(k.label || '')} (${esc(k.browserHint || 'any')})</td>
            <td>${k.boundInstallId ? `<span class="hl-badge is-bound">${esc(k.boundInstallId.slice(0, 14))}</span>` : '<span style="color:var(--muted);">Livre</span>'}</td>
            <td><span class="hl-badge ${active ? 'is-active' : 'is-revoked'}">${esc(k.status)}</span></td>
            <td style="display:flex;gap:4px;">
              ${k.boundInstallId ? `<button type="button" class="hl-btn is-sm" data-unbind="${esc(k.keyId)}">UNBIND</button>` : ''}
              ${active ? `<button type="button" class="hl-btn is-danger is-sm" data-revoke="${esc(k.keyId)}">REVOKE</button>` : ''}
            </td>
          `;
          const ub = tr.querySelector('[data-unbind]');
          if (ub) ub.addEventListener('click', async () => {
            await callWorker('/api/broadcast/keys/unbind', 'POST', { keyId: k.keyId });
            showMsg(`Browser lock resetado para ${k.keyId}.`);
            await refreshTables(showMsg);
          });
          const rv = tr.querySelector('[data-revoke]');
          if (rv) rv.addEventListener('click', async () => {
            const r = await callWorker('/api/broadcast/keys/revoke', 'POST', { keyId: k.keyId });
            const sess = localStorage.getItem(STORAGE_SESSION_KEY) || '';
            if (sess) {
              fetch(apiUrl, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ action: 'adminRevokeLiveApiKey', sessionToken: sess, keyId: k.keyId }) }).catch(() => {});
            }
            showMsg(`Key ${k.keyId} revogada! Sockets derrubados: ${(r.data && r.data.disconnected) || 0}`);
            await refreshTables(showMsg);
          });
          workerKeysBody.appendChild(tr);
        }
      }

      const sess = localStorage.getItem(STORAGE_SESSION_KEY) || '';
      if (sess) {
        try {
          const dr = await (await fetch(apiUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify({ action: 'adminListLiveApiKeys', sessionToken: sess }),
          })).json();
          if (dr && dr.ok && Array.isArray(dr.keys)) {
            const dbInfo = document.getElementById('driveDbInfo');
            if (dbInfo && dr.dbUrl) dbInfo.innerHTML = `Banco Privado Drive ativo (${esc(dr.owner)}): <a href="${esc(dr.dbUrl)}" target="_blank" style="color:#ffd666;text-decoration:underline;">Abrir Planilha Privada ↗</a>`;
            driveKeysBody.innerHTML = '';
            for (const dk of dr.keys) {
              const act = String(dk.status || '').toUpperCase() === 'ACTIVE';
              const tr = document.createElement('tr');
              tr.innerHTML = `
                <td><code>${esc(dk.keyId)}</code></td>
                <td><code>${esc(dk.maskedKey)}</code></td>
                <td>${esc(dk.nickname)}</td>
                <td>${esc(dk.ownerEmail)}</td>
                <td>${dk.boundInstallId ? `<span class="hl-badge is-bound">${esc(dk.boundInstallId.slice(0, 14))}</span>` : 'Livre'}</td>
                <td><span class="hl-badge ${act ? 'is-active' : 'is-revoked'}">${esc(dk.status)}</span></td>
                <td style="display:flex;gap:4px;">
                  ${dk.boundInstallId ? `<button type="button" class="hl-btn is-sm" data-d-unbind="${esc(dk.keyId)}">UNBIND</button>` : ''}
                  ${act ? `<button type="button" class="hl-btn is-danger is-sm" data-d-revoke="${esc(dk.keyId)}">REVOKE</button>` : ''}
                </td>
              `;
              const dub = tr.querySelector('[data-d-unbind]');
              if (dub) dub.addEventListener('click', async () => {
                await fetch(apiUrl, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ action: 'adminUnbindLiveApiKey', sessionToken: sess, keyId: dk.keyId }) });
                await callWorker('/api/broadcast/keys/unbind', 'POST', { keyId: dk.keyId });
                showMsg(`Unbind aplicado no Drive + Worker para ${dk.keyId}.`);
                await refreshTables(showMsg);
              });
              const drv = tr.querySelector('[data-d-revoke]');
              if (drv) drv.addEventListener('click', async () => {
                await fetch(apiUrl, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ action: 'adminRevokeLiveApiKey', sessionToken: sess, keyId: dk.keyId }) });
                await callWorker('/api/broadcast/keys/revoke', 'POST', { keyId: dk.keyId });
                showMsg(`Revogado no Drive + Worker para ${dk.keyId}.`);
                await refreshTables(showMsg);
              });
              driveKeysBody.appendChild(tr);
            }
          }
        } catch (_) {}
      }
      return true;
    }

    document.getElementById('adminLoginForm').addEventListener('submit', async ev => {
      ev.preventDefault();
      gateMsg.hidden = true;
      const username = document.getElementById('gateUsername').value.trim();
      const password = document.getElementById('gatePassword').value;
      try {
        const r = await fetch(`${cfg.workerUrl}/api/broadcast/login?room=${encodeURIComponent(cfg.room || 'main')}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password }),
        });
        const d = await r.json().catch(() => ({ ok: false }));
        if (!r.ok || !d.ok || !d.ticket) {
          showGateError((d && d.error) || 'Usuário ou senha incorretos.');
          return;
        }
        localStorage.setItem(STORAGE_TICKET_KEY, JSON.stringify({ ticket: d.ticket, email: d.email, expiresAt: d.expiresAt }));
        document.getElementById('gatePassword').value = '';
        await refreshTables();
      } catch (err) {
        showGateError(String(err.message || err));
      }
    });

    document.getElementById('btnAltUnlock').addEventListener('click', async () => {
      gateMsg.hidden = true;
      const adminKey = document.getElementById('gateAdminKey').value.trim();
      const sessTok = document.getElementById('gateSessionTok').value.trim();
      if (sessTok) localStorage.setItem(STORAGE_SESSION_KEY, sessTok);
      const r = await fetch(`${cfg.workerUrl}/api/broadcast/auth?room=${encodeURIComponent(cfg.room || 'main')}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ adminKey, sessionToken: sessTok || localStorage.getItem(STORAGE_SESSION_KEY) || '', email: 'horustriunfante@gmail.com' }),
      });
      const d = await r.json().catch(() => ({ ok: false }));
      if (d && d.ok && d.ticket) {
        if (adminKey) sessionStorage.setItem(STORAGE_ADMINKEY, adminKey);
        localStorage.setItem(STORAGE_TICKET_KEY, JSON.stringify({ ticket: d.ticket, email: d.email, expiresAt: d.expiresAt }));
        await refreshTables();
      } else {
        showGateError((d && d.error) || 'Credencial recusada.');
      }
    });

    // Only auto-enter dashboard if already holds a valid non-expired ticket or admin key
    if (getTicket() || getAdminKey()) {
      await refreshTables();
    } else {
      lockScreen();
    }
  }

  window.initHorusAdminPage = initHorusAdminPage;
})();
