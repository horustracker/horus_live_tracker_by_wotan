(function () {
  'use strict';

  const statusEl = document.getElementById('klStatus');
  const titleEl = document.getElementById('klTrackTitle');
  const countersEl = document.getElementById('klCounters');
  const boardEl = document.getElementById('klBoard');
  const mapCanvas = document.getElementById('klMap');
  const mapCtx = mapCanvas.getContext('2d');
  const l10ListEl = document.getElementById('klLast10List');
  const repCanvas = document.getElementById('klReplayMap');
  const repCtx = repCanvas.getContext('2d');
  const repTitleEl = document.getElementById('klReplayTitle');
  const repPlayBtn = document.getElementById('btnReplayPlay');
  const repSeek = document.getElementById('klReplaySeek');

  let cfg = { workerUrl: '', room: 'main' };
  let activeTicket = new URLSearchParams(location.search).get('ticket') || '';
  let ws = null;
  let drivers = new Map();
  let replayData = null;
  let replayPlaying = false;
  let replayCursor = 0;

  function tierColor(tier) {
    if (tier === 'khan') return '#ffd666';
    if (tier === 'top100') return '#38bdf8';
    return '#94a3b8';
  }

  function esc(s) {
    return String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function drawTrack(ctx, canvas, list, atIdxMap) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    const pts = [];
    for (const d of list) {
      const f = atIdxMap ? d.frames[atIdxMap.get(d.nick) || 0] : (d.frames && d.frames[d.frames.length - 1]);
      if (!f) continue;
      const x = f[1], z = f[2];
      if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
      minX = Math.min(minX, x); maxX = Math.max(maxX, x);
      minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
      pts.push({ d, f });
    }
    if (!pts.length) {
      ctx.fillStyle = '#5c6b82';
      ctx.font = '14px Segoe UI';
      ctx.fillText('Waiting telemetry frames…', 24, 36);
      return;
    }
    const pad = 42;
    const spanX = Math.max(100, maxX - minX);
    const spanZ = Math.max(100, maxZ - minZ);
    const scale = Math.min((canvas.width - pad * 2) / spanX, (canvas.height - pad * 2) / spanZ);
    const ox = (canvas.width - spanX * scale) / 2;
    const oz = (canvas.height - spanZ * scale) / 2;
    for (const p of pts) {
      const px = ox + (p.f[1] - minX) * scale;
      const py = oz + (p.f[2] - minZ) * scale;
      const col = tierColor(p.d.tier);
      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.arc(px, py, 6, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#f1f5f9';
      ctx.font = 'bold 11px Segoe UI';
      ctx.fillText(`${p.d.nick} ${p.f[3]}`, px + 9, py + 4);
    }
  }

  function renderBoard() {
    const arr = Array.from(drivers.values()).sort((a, b) => (a.slotIndex || 99) - (b.slotIndex || 99));
    boardEl.innerHTML = arr.map((d, i) => {
      const f = d.frames && d.frames[d.frames.length - 1];
      const spd = f ? `${f[3]} km/h` : '—';
      const lbl = d.tier === 'khan' ? 'KHAN' : (d.tier === 'top100' ? `TOP #${d.rank}` : 'PRE-KHAN');
      return `<div class="kl-row">
        <span>#${d.slotIndex || i + 1}</span>
        <strong>${esc(d.nick)} <small style="color:#7e8ca3">${esc(d.carModel)}</small></strong>
        <span class="kl-tier ${esc(d.tier)}">${esc(lbl)}</span>
        <span>${spd}</span>
      </div>`;
    }).join('') || '<div style="color:#64748b;font-size:12px;">No active cars yet.</div>';
  }

  function connect() {
    if (!cfg.workerUrl) {
      statusEl.textContent = 'Set workerUrl in live-config.json';
      return;
    }
    if (!activeTicket) {
      statusEl.textContent = '🔒 Stream privado — gere um ticket OBS no painel local (wotanrace@gmail.com / horustriunfante@gmail.com) ou abra com ?ticket=...';
      return;
    }
    const wsUrl = cfg.workerUrl.replace(/^http/i, 'ws').replace(/\/+$/, '') + `/ws?role=viewer&room=${encodeURIComponent(cfg.room || 'main')}&ticket=${encodeURIComponent(activeTicket)}`;
    statusEl.textContent = 'Connecting private broadcast…';
    ws = new WebSocket(wsUrl);
    ws.onopen = () => { statusEl.textContent = '🔒 PRIVATE LIVE CONNECTED · 2s TV BUFFER (5Hz smooth)'; };
    ws.onclose = () => { statusEl.textContent = 'Disconnected — retrying in 4s…'; setTimeout(connect, 4000); };
    ws.onmessage = ev => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.t === 'snapshot') {
          countersEl.textContent = `${msg.activeCount}/${msg.config.maxSlots} active · ${msg.standbyCount} standby · ${msg.viewers} viewers`;
        } else if (msg.t === 'tick' && Array.isArray(msg.drivers)) {
          drivers.clear();
          let trk = '';
          for (const d of msg.drivers) {
            drivers.set(d.key, d);
            if (d.trackName) trk = d.trackName;
          }
          if (trk) titleEl.textContent = trk;
          renderBoard();
          drawTrack(mapCtx, mapCanvas, Array.from(drivers.values()));
        }
      } catch (_) {}
    };
  }

  async function loadLast10() {
    if (!cfg.workerUrl || !activeTicket) {
      l10ListEl.innerHTML = '<div style="color:#f59e0b;font-size:12px;">🔒 Replays privados. Abra com ?ticket=... (apenas wotanrace@gmail.com / horustriunfante@gmail.com).</div>';
      return;
    }
    const base = cfg.workerUrl.replace(/\/+$/, '');
    const res = await fetch(`${base}/api/last10?ticket=${encodeURIComponent(activeTicket)}`);
    if (!res.ok) {
      l10ListEl.innerHTML = `<div style="color:#ef4444;font-size:12px;">Acesso negado (HTTP ${res.status}). Ticket expirado ou inválido.</div>`;
      return;
    }
    const data = await res.json();
    l10ListEl.innerHTML = (data.races || []).map(r =>
      `<button type="button" class="kl-l10-item" data-id="${esc(r.id)}"><strong>${esc(r.trackName)}</strong><br><small style="color:#8b98ae">${new Date(r.finishedAt).toLocaleString()} · ${r.driverCount} drivers</small></button>`
    ).join('') || '<div style="color:#64748b;font-size:12px;">No recorded races yet.</div>';
    l10ListEl.querySelectorAll('[data-id]').forEach(btn => {
      btn.addEventListener('click', () => openReplay(btn.dataset.id));
    });
  }

  async function openReplay(id) {
    if (!activeTicket) return;
    const base = cfg.workerUrl.replace(/\/+$/, '');
    const data = await fetch(`${base}/api/last10/${encodeURIComponent(id)}?ticket=${encodeURIComponent(activeTicket)}`).then(r => r.json());
    replayData = data;
    replayCursor = 0;
    replayPlaying = true;
    repTitleEl.textContent = `${data.trackName} (${(data.drivers || []).length} drivers)`;
    repPlayBtn.disabled = false;
    repPlayBtn.textContent = '⏸ PAUSE';
    repSeek.value = '0';
  }

  setInterval(() => {
    if (!replayData || !replayData.drivers || !replayData.drivers.length) return;
    const maxLen = Math.max(...replayData.drivers.map(d => d.frames.length));
    if (replayPlaying) {
      replayCursor = (replayCursor + 1) % maxLen;
      repSeek.value = String(Math.round((replayCursor / Math.max(1, maxLen - 1)) * 100));
    }
    const idxMap = new Map();
    replayData.drivers.forEach(d => idxMap.set(d.nick, Math.min(d.frames.length - 1, replayCursor)));
    drawTrack(repCtx, repCanvas, replayData.drivers, idxMap);
  }, 200);

  repPlayBtn.addEventListener('click', () => {
    replayPlaying = !replayPlaying;
    repPlayBtn.textContent = replayPlaying ? '⏸ PAUSE' : '▶ PLAY';
  });
  repSeek.addEventListener('input', () => {
    if (!replayData) return;
    const maxLen = Math.max(...replayData.drivers.map(d => d.frames.length));
    replayCursor = Math.round((Number(repSeek.value) / 100) * Math.max(1, maxLen - 1));
  });

  document.getElementById('btnTabLive').addEventListener('click', () => {
    document.getElementById('viewLive').hidden = false;
    document.getElementById('viewLast10').hidden = true;
    document.getElementById('btnTabLive').classList.add('is-active');
    document.getElementById('btnTabLast10').classList.remove('is-active');
  });
  document.getElementById('btnTabLast10').addEventListener('click', () => {
    document.getElementById('viewLive').hidden = true;
    document.getElementById('viewLast10').hidden = false;
    document.getElementById('btnTabLive').classList.remove('is-active');
    document.getElementById('btnTabLast10').classList.add('is-active');
    loadLast10().catch(() => {});
  });

  fetch('live-config.json', { cache: 'no-store' })
    .then(r => (r.ok ? r.json() : {}))
    .then(c => { cfg = Object.assign(cfg, c || {}); connect(); })
    .catch(() => connect());
})();
