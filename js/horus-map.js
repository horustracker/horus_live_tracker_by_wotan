(function () {
  'use strict';

  const STORAGE_TICKET_KEY = 'horus_broadcast_ticket_v1';
  const STORAGE_SESSION_KEY = 'wotan_auth_session_v1';
  const STORAGE_ADMINKEY = 'horus_owner_admin_key_v1';

  async function initHorusMapPage(pageOpts) {
    if (new URLSearchParams(location.search).get('embed') === '1') {
      document.body.classList.add('is-embed');
    }
    const opts = Object.assign({
      modeKey: 'fullMap',     // 'fullMap' or 'outerRingMap'
      assetBase: './',        // './' or '../'
      title: 'Bayview Full Map',
      defaultView: '2d',
    }, pageOpts || {});

    const cfgResp = await fetch(opts.assetBase + 'live-config.json', { cache: 'no-store' });
    const cfg = await cfgResp.json();
    const geoResp = await fetch(opts.assetBase + 'assets/bayview_geo.json', { cache: 'no-store' });
    const geo = await geoResp.json();

    const mapMeta = geo[opts.modeKey] || geo.fullMap;
    const mapImg = new Image();
    mapImg.crossOrigin = 'anonymous';
    mapImg.src = opts.assetBase + mapMeta.image;

    const canvas2d = document.getElementById('canvas2d');
    const canvas3d = document.getElementById('canvas3d');
    const ctx2d = canvas2d.getContext('2d');
    const labelsEl = document.getElementById('carLabels');
    const boardEl = document.getElementById('driverBoard');
    const slotPill = document.getElementById('slotPill');
    const connPill = document.getElementById('connPill');
    const hudModeChip = document.getElementById('hudModeChip');
    const hudCamChip = document.getElementById('hudCamChip');
    const lockOverlay = document.getElementById('lockOverlay');
    const adminAuthModal = document.getElementById('ownerAuthModal');

    let viewMode = opts.defaultView; // '2d' | '3d'
    let showOuterRibbon = true;
    let showDistricts = true;
    let selectedDriverKey = '';
    let followSelected = false;

    const cam2d = {
      cx: opts.modeKey === 'outerRingMap' ? -80 : -650,
      cy: opts.modeKey === 'outerRingMap' ? -300 : 480,
      zoom: opts.modeKey === 'outerRingMap' ? 0.33 : 0.125,
    };

    const gl3d = new window.HorusWebGL3D(canvas3d, {
      initialCenter: opts.modeKey === 'outerRingMap' ? [-80, -300] : [-300, -150],
      initialDist: opts.modeKey === 'outerRingMap' ? 2100 : 3800,
    });

    mapImg.addEventListener('load', () => {
      gl3d.setMapPlane(mapImg, mapMeta, geo.outerRingLoop || [], geo.districts || []);
    });
    if (mapImg.complete) {
      gl3d.setMapPlane(mapImg, mapMeta, geo.outerRingLoop || [], geo.districts || []);
    }

    // Smooth real-time vehicle state store keyed by driver.key (sessionKey = apiKeyId)
    const liveDrivers = new Map();
    let activeSnapshot = { activeCount: 0, maxSlots: 32, standbyCount: 0, viewers: 0 };
    let ws = null;
    let wsTimer = null;

    function getTicket() {
      try {
        const qp = new URLSearchParams(location.search).get('ticket');
        if (qp) {
          localStorage.setItem(STORAGE_TICKET_KEY, JSON.stringify({ ticket: qp, expiresAt: Date.now() + 82800000 }));
          return qp;
        }
        const raw = localStorage.getItem(STORAGE_TICKET_KEY);
        if (!raw) return '';
        const parsed = JSON.parse(raw);
        if (parsed && parsed.ticket && (!parsed.expiresAt || parsed.expiresAt > Date.now() + 30000)) {
          return parsed.ticket;
        }
      } catch (_) {}
      return '';
    }

    let publicDisplayAllowed = true;

    async function refreshSummary() {
      try {
        const r = await fetch(`${cfg.workerUrl}/api/summary?room=${encodeURIComponent(cfg.room || 'main')}`, { cache: 'no-store' });
        if (r.ok) {
          const s = await r.json();
          publicDisplayAllowed = s.publicDisplay !== false;
          slotPill.textContent = `SLOTS ${s.activeCount || 0} / ${s.maxSlots || 32}`;
          slotPill.className = s.activeCount > 0 ? 'hl-pill is-live' : 'hl-pill';
        }
      } catch (_) {}
    }

    function connectStream() {
      if (wsTimer) { clearTimeout(wsTimer); wsTimer = null; }
      const ticket = getTicket();
      if (!ticket && !publicDisplayAllowed) {
        connPill.textContent = 'LOCKED · OWNER AUTH';
        connPill.className = 'hl-pill is-locked';
        lockOverlay.hidden = false;
        return;
      }
      lockOverlay.hidden = true;
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
      const authParam = ticket ? `&ticket=${encodeURIComponent(ticket)}` : '&display=1';
      const wsUrl = cfg.workerUrl.replace(/^http/i, 'ws') + `/ws?role=viewer&room=${encodeURIComponent(cfg.room || 'main')}${authParam}`;
      ws = new WebSocket(wsUrl);
      ws.onopen = () => {
        connPill.textContent = ticket ? 'OWNER LIVE WS' : 'DISPLAY LIVE';
        connPill.className = 'hl-pill is-live';
      };
      ws.onmessage = ev => {
        try {
          const msg = JSON.parse(String(ev.data || ''));
          if (msg.t === 'snapshot') {
            activeSnapshot = msg;
            slotPill.textContent = `SLOTS ${msg.activeCount || 0} / ${(msg.config && msg.config.maxSlots) || 32}`;
            renderDriverBoard();
          } else if (msg.t === 'tick' && Array.isArray(msg.drivers)) {
            ingestTick(msg.drivers);
          }
        } catch (_) {}
      };
      ws.onclose = ev => {
        ws = null;
        if (ev && ev.code === 1008) {
          localStorage.removeItem(STORAGE_TICKET_KEY);
          connPill.textContent = 'AUTH EXPIRED';
          connPill.className = 'hl-pill is-locked';
          lockOverlay.hidden = false;
          return;
        }
        connPill.textContent = 'RECONNECTING…';
        connPill.className = 'hl-pill is-err';
        wsTimer = setTimeout(connectStream, 3500);
      };
    }

    function ingestTick(drivers) {
      const now = performance.now();
      const seen = new Set();
      for (const d of drivers) {
        const key = String(d.key || d.nick || '');
        if (!key || !Array.isArray(d.frames) || !d.frames.length) continue;
        seen.add(key);
        const existing = liveDrivers.get(key) || {
          key,
          keyId: d.keyId || '',
          nick: d.nick || 'Driver',
          tier: d.tier || 'pre-khan',
          rank: d.rank || null,
          slotIndex: d.slotIndex || 0,
          carModel: d.carModel || '',
          flag: d.flag || '',
          inRace: Boolean(d.inRace),
          trackName: d.trackName || '',
          district: d.district || '',
          trail: [],
          queue: [],
          lastBatchStamp: '',
          renderState: null,
        };
        existing.nick = d.nick || existing.nick;
        existing.tier = d.tier || existing.tier;
        existing.rank = d.rank;
        existing.slotIndex = d.slotIndex || 0;
        existing.carModel = d.carModel || existing.carModel;
        existing.flag = d.flag || existing.flag;
        existing.inRace = Boolean(d.inRace);
        existing.trackName = d.trackName || existing.trackName;
        existing.district = d.district || existing.district;
        existing.updatedPerfAt = now;

        const tail = d.frames[d.frames.length - 1];
        const sig = `${tail[0]}_${tail[1]}_${tail[2]}`;
        if (existing.lastBatchStamp !== sig) {
          existing.lastBatchStamp = sig;
          // Normalize frame timestamps onto local playback clock for butter-smooth interpolation across 2s batch
          const f0 = Number(d.frames[0][0] || 0);
          for (const f of d.frames) {
            const relMs = Math.max(0, Math.min(2500, Number(f[0] || f0) - f0));
            const pt = {
              playAt: now + relMs * 0.85,
              x: Number(f[1] || 0),
              y: Number(f[2] || 0),
              spd: Number(f[3] || 0),
              gear: Number(f[4] || 0),
              rpm: Number(f[5] || 0),
              thr: Number(f[6] || 0),
              brk: Number(f[7] || 0),
              nos: Number(f[8] || 0),
              z: Number(f[12] || 10),
              yaw: Number(f[13] || 0),
            };
            existing.queue.push(pt);
            existing.trail.push([pt.x, pt.y, pt.z]);
            if (existing.trail.length > 60) existing.trail.shift();
          }
          if (existing.queue.length > 40) existing.queue.splice(0, existing.queue.length - 40);
          if (!existing.renderState && existing.queue.length > 0) {
            existing.renderState = Object.assign({}, existing.queue[0]);
          }
        }
        liveDrivers.set(key, existing);
      }
      for (const [k, v] of liveDrivers.entries()) {
        if (!seen.has(k) && (now - (v.updatedPerfAt || 0)) > 9000) {
          liveDrivers.delete(k);
        }
      }
      slotPill.textContent = `SLOTS ${liveDrivers.size} / ${activeSnapshot.maxSlots || (activeSnapshot.config && activeSnapshot.config.maxSlots) || 32}`;
      slotPill.className = liveDrivers.size > 0 ? 'hl-pill is-live' : 'hl-pill';
      renderDriverBoard();
    }

    function computeInterpolatedDrivers(nowPerf) {
      const list = [];
      for (const drv of liveDrivers.values()) {
        while (drv.queue.length >= 2 && drv.queue[1].playAt <= nowPerf) {
          drv.queue.shift();
        }
        let st = drv.renderState || { x: 0, y: 0, z: 10, yaw: 0, spd: 0, gear: 0, nos: 0 };
        if (drv.queue.length >= 2) {
          const a = drv.queue[0];
          const b = drv.queue[1];
          const span = Math.max(16, b.playAt - a.playAt);
          const t = Math.max(0, Math.min(1, (nowPerf - a.playAt) / span));
          // Shortest angle interpolation
          let dYaw = b.yaw - a.yaw;
          while (dYaw > Math.PI) dYaw -= Math.PI * 2;
          while (dYaw < -Math.PI) dYaw += Math.PI * 2;
          st = {
            x: a.x + (b.x - a.x) * t,
            y: a.y + (b.y - a.y) * t,
            z: a.z + (b.z - a.z) * t,
            yaw: a.yaw + dYaw * t,
            spd: a.spd + (b.spd - a.spd) * t,
            gear: Math.round(b.gear),
            nos: b.nos,
          };
        } else if (drv.queue.length === 1) {
          const a = drv.queue[0];
          // Estimate heading fallback from recent trail if telemetry stream omits yaw
          let yaw = a.yaw;
          if (!yaw && drv.trail.length >= 2) {
            const p0 = drv.trail[drv.trail.length - 2];
            const p1 = drv.trail[drv.trail.length - 1];
            if (Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) > 0.2) {
              yaw = Math.atan2(p1[1] - p0[1], p1[0] - p0[0]);
            }
          }
          st = { x: a.x, y: a.y, z: a.z, yaw, spd: a.spd, gear: a.gear, nos: a.nos };
        }
        drv.renderState = st;
        list.push({
          key: drv.key,
          keyId: drv.keyId,
          nick: drv.nick,
          tier: drv.tier,
          slotIndex: drv.slotIndex,
          carModel: drv.carModel,
          inRace: drv.inRace,
          trackName: drv.trackName,
          trail: drv.trail,
          x: st.x,
          y: st.y,
          z: st.z,
          yaw: st.yaw,
          spd: Math.round(st.spd),
          gear: st.gear,
          nos: Math.round(st.nos),
        });
      }
      return list;
    }

    function renderDriverBoard() {
      if (!boardEl) return;
      const list = Array.from(liveDrivers.values()).sort((a, b) => (a.slotIndex || 99) - (b.slotIndex || 99));
      if (!list.length) {
        boardEl.innerHTML = `<div class="hl-msg">Nenhum carro emitindo no momento.<br>Conecte a extensão KHAN Live no Chrome e/ou Firefox com API Key única para ver os carros ao vivo aqui.</div>`;
        return;
      }
      boardEl.innerHTML = '';
      for (const drv of list) {
        const rs = drv.renderState || {};
        const row = document.createElement('div');
        row.className = 'hl-driver-row' + (selectedDriverKey === drv.key ? ' is-selected' : '');
        const grTxt = rs.gear === -1 ? 'R' : (rs.gear === 0 ? 'N' : `G${rs.gear || 1}`);
        row.innerHTML = `
          <div class="hl-slot-num">#${drv.slotIndex || '?'}</div>
          <div>
            <div><strong>${escapeHtml(drv.nick)}</strong> <span class="hl-badge is-bound">${escapeHtml(drv.keyId ? drv.keyId.slice(0, 8) : 'LIVE')}</span></div>
            <div class="hl-driver-sub">${escapeHtml(drv.carModel || 'Bayview Spec')} · ${drv.inRace ? 'RACE' : 'ROAM'} · (${Math.round(rs.x || 0)}, ${Math.round(rs.y || 0)}, z=${Math.round(rs.z || 0)})</div>
          </div>
          <div class="hl-driver-stats">${Math.round(rs.spd || 0)} km/h<small>${grTxt} · NOS ${Math.round(rs.nos || 0)}%</small></div>
        `;
        row.addEventListener('click', () => {
          selectedDriverKey = drv.key;
          followSelected = true;
          const btnFollow = document.getElementById('btnFollow');
          if (btnFollow) btnFollow.classList.add('is-primary');
          renderDriverBoard();
        });
        boardEl.appendChild(row);
      }
    }

    function escapeHtml(s) {
      return String(s || '').replace(/[&<>"']/g, ch => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[ch]));
    }

    function worldTo2DScreen(wx, wy, cw, ch) {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const pxPerM = cam2d.zoom * dpr;
      return {
        x: cw * 0.5 + (wx - cam2d.cx) * pxPerM,
        y: ch * 0.5 - (wy - cam2d.cy) * pxPerM,
        pxPerM,
      };
    }

    function render2D(drivers) {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cw = Math.max(1, Math.round(canvas2d.clientWidth * dpr));
      const ch = Math.max(1, Math.round(canvas2d.clientHeight * dpr));
      if (canvas2d.width !== cw || canvas2d.height !== ch) {
        canvas2d.width = cw;
        canvas2d.height = ch;
      }
      ctx2d.save();
      ctx2d.setTransform(1, 0, 0, 1, 0, 0);
      ctx2d.fillStyle = '#05070e';
      ctx2d.fillRect(0, 0, cw, ch);

      const pOrigin = worldTo2DScreen(0, 0, cw, ch);
      const pxPerM = pOrigin.pxPerM;

      // Draw calibrated map raster
      if (mapImg.complete && mapImg.naturalWidth > 0) {
        const ox = mapMeta.originPx[0];
        const oy = mapMeta.originPx[1];
        const mpp = mapMeta.metersPerPx;
        const imgWorldLeft = -ox * mpp;
        const imgWorldTop = oy * mpp;
        const imgScreenW = mapMeta.width * mpp * pxPerM;
        const imgScreenH = mapMeta.height * mpp * pxPerM;
        const leftScr = worldTo2DScreen(imgWorldLeft, imgWorldTop, cw, ch);
        ctx2d.drawImage(mapImg, leftScr.x, leftScr.y, imgScreenW, imgScreenH);
      }

      // Outer Ring Highway 27 vector overlay
      if (showOuterRibbon && Array.isArray(geo.outerRingLoop) && geo.outerRingLoop.length >= 3) {
        ctx2d.beginPath();
        geo.outerRingLoop.forEach((pt, idx) => {
          const sp = worldTo2DScreen(pt[0], pt[1], cw, ch);
          if (idx === 0) ctx2d.moveTo(sp.x, sp.y);
          else ctx2d.lineTo(sp.x, sp.y);
        });
        ctx2d.closePath();
        ctx2d.strokeStyle = 'rgba(168, 85, 247, 0.72)';
        ctx2d.lineWidth = Math.max(2, 4 * dpr);
        ctx2d.stroke();
      }

      // Districts & landmarks
      if (showDistricts) {
        ctx2d.font = `700 ${Math.round(11 * dpr)}px "Segoe UI", sans-serif`;
        for (const d of (geo.districts || [])) {
          const sp = worldTo2DScreen(d.x, d.y, cw, ch);
          ctx2d.fillStyle = d.color || '#c084fc';
          ctx2d.beginPath();
          ctx2d.arc(sp.x, sp.y, 4 * dpr, 0, Math.PI * 2);
          ctx2d.fill();
          ctx2d.fillStyle = 'rgba(241, 240, 250, 0.85)';
          ctx2d.fillText(d.name, sp.x + 7 * dpr, sp.y + 4 * dpr);
        }
        for (const lm of (geo.landmarks || [])) {
          const sp = worldTo2DScreen(lm.x, lm.y, cw, ch);
          ctx2d.fillStyle = lm.kind === 'start' ? '#4dff88' : '#ffd666';
          ctx2d.fillRect(sp.x - 3 * dpr, sp.y - 3 * dpr, 6 * dpr, 6 * dpr);
          ctx2d.fillStyle = 'rgba(255, 232, 163, 0.9)';
          ctx2d.fillText(lm.name, sp.x + 6 * dpr, sp.y - 4 * dpr);
        }
      }

      // Drivers + Trails
      const labels = [];
      for (const drv of drivers) {
        const col = drv.tier === 'khan' ? '#ffd666' : (drv.tier === 'top100' ? '#38bdf8' : '#a855f7');
        if (drv.trail && drv.trail.length >= 2) {
          ctx2d.beginPath();
          drv.trail.forEach((pt, idx) => {
            const sp = worldTo2DScreen(pt[0], pt[1], cw, ch);
            if (idx === 0) ctx2d.moveTo(sp.x, sp.y);
            else ctx2d.lineTo(sp.x, sp.y);
          });
          ctx2d.strokeStyle = col;
          ctx2d.lineWidth = 2.4 * dpr;
          ctx2d.stroke();
        }
        const sp = worldTo2DScreen(drv.x, drv.y, cw, ch);
        ctx2d.save();
        ctx2d.translate(sp.x, sp.y);
        // Canvas Y points down so negate math yaw
        ctx2d.rotate(-drv.yaw);
        ctx2d.fillStyle = col;
        ctx2d.strokeStyle = '#ffffff';
        ctx2d.lineWidth = 1.6 * dpr;
        ctx2d.beginPath();
        ctx2d.moveTo(11 * dpr, 0);
        ctx2d.lineTo(-8 * dpr, 6.5 * dpr);
        ctx2d.lineTo(-5 * dpr, 0);
        ctx2d.lineTo(-8 * dpr, -6.5 * dpr);
        ctx2d.closePath();
        ctx2d.fill();
        ctx2d.stroke();
        ctx2d.restore();

        labels.push({ drv, x: sp.x / dpr, y: sp.y / dpr });
      }
      ctx2d.restore();
      return labels;
    }

    function updateDomLabels(labels) {
      if (!labelsEl) return;
      labelsEl.innerHTML = '';
      for (const item of labels) {
        const { drv, x, y } = item;
        const el = document.createElement('div');
        el.className = 'hl-car-tag' + (drv.tier === 'khan' ? ' is-khan' : (drv.tier === 'top100' ? ' is-top100' : ''));
        el.style.left = x.toFixed(1) + 'px';
        el.style.top = y.toFixed(1) + 'px';
        el.innerHTML = `${escapeHtml(drv.nick)}<span>${drv.spd} km/h</span>`;
        labelsEl.appendChild(el);
      }
    }

    function tickLoop(nowPerf) {
      const drivers = computeInterpolatedDrivers(nowPerf);
      if (followSelected && drivers.length > 0) {
        const tgt = drivers.find(d => d.key === selectedDriverKey) || drivers[0];
        if (tgt) {
          cam2d.cx += (tgt.x - cam2d.cx) * 0.14;
          cam2d.cy += (tgt.y - cam2d.cy) * 0.14;
          gl3d.cam.targetX += (tgt.x - gl3d.cam.targetX) * 0.14;
          gl3d.cam.targetY += (tgt.y - gl3d.cam.targetY) * 0.14;
          gl3d.cam.targetZ += ((tgt.z || 10) - gl3d.cam.targetZ) * 0.14;
        }
      }
      if (viewMode === '2d') {
        canvas2d.style.display = 'block';
        canvas3d.style.display = 'none';
        const lbls = render2D(drivers);
        updateDomLabels(lbls);
        if (hudCamChip) hudCamChip.textContent = `2D · X:${Math.round(cam2d.cx)} Y:${Math.round(cam2d.cy)} · Zx${cam2d.zoom.toFixed(2)}`;
      } else {
        canvas2d.style.display = 'none';
        canvas3d.style.display = 'block';
        const lbls = gl3d.render(drivers);
        updateDomLabels(lbls);
        if (hudCamChip) hudCamChip.textContent = `3D · Dist:${Math.round(gl3d.cam.dist)}m · ElevZ active`;
      }
      requestAnimationFrame(tickLoop);
    }

    // View mode switching & camera pan/orbit interactions
    const btn2d = document.getElementById('btnMode2d');
    const btn3d = document.getElementById('btnMode3d');
    const setMode = mode => {
      viewMode = mode;
      if (btn2d) btn2d.classList.toggle('is-active', mode === '2d');
      if (btn3d) btn3d.classList.toggle('is-active', mode === '3d');
      if (hudModeChip) hudModeChip.textContent = `${opts.title} · ${mode.toUpperCase()}`;
    };
    if (btn2d) btn2d.addEventListener('click', () => setMode('2d'));
    if (btn3d) btn3d.addEventListener('click', () => setMode('3d'));
    setMode(viewMode);

    let dragging = null;
    const stageEl = document.getElementById('mapStage');
    stageEl.addEventListener('pointerdown', ev => {
      if (ev.target.closest('.hl-lock-overlay')) return;
      dragging = { x: ev.clientX, y: ev.clientY, btn: ev.button };
      stageEl.setPointerCapture(ev.pointerId);
    });
    stageEl.addEventListener('pointermove', ev => {
      if (!dragging) return;
      const dx = ev.clientX - dragging.x;
      const dy = ev.clientY - dragging.y;
      dragging.x = ev.clientX;
      dragging.y = ev.clientY;
      followSelected = false;
      const btnFollow = document.getElementById('btnFollow');
      if (btnFollow) btnFollow.classList.remove('is-primary');

      if (viewMode === '2d') {
        cam2d.cx -= dx / cam2d.zoom;
        cam2d.cy += dy / cam2d.zoom;
      } else {
        if (ev.shiftKey || dragging.btn === 2) {
          const sp = Math.max(0.4, gl3d.cam.dist * 0.0014);
          const cy = Math.cos(gl3d.cam.yaw), sy = Math.sin(gl3d.cam.yaw);
          gl3d.cam.targetX += (-sy * dx - cy * dy) * sp;
          gl3d.cam.targetY += (cy * dx - sy * dy) * sp;
        } else {
          gl3d.cam.yaw -= dx * 0.007;
          gl3d.cam.pitch = Math.max(0.18, Math.min(1.48, gl3d.cam.pitch + dy * 0.007));
        }
      }
    });
    stageEl.addEventListener('pointerup', () => { dragging = null; });
    stageEl.addEventListener('contextmenu', ev => ev.preventDefault());
    stageEl.addEventListener('wheel', ev => {
      ev.preventDefault();
      const factor = ev.deltaY > 0 ? 1.12 : 0.89;
      if (viewMode === '2d') {
        cam2d.zoom = Math.max(0.08, Math.min(4.0, cam2d.zoom / factor));
      } else {
        gl3d.cam.dist = Math.max(180, Math.min(9500, gl3d.cam.dist * factor));
      }
    }, { passive: false });

    const btnReset = document.getElementById('btnResetCam');
    if (btnReset) {
      btnReset.addEventListener('click', () => {
        followSelected = false;
        cam2d.cx = opts.modeKey === 'outerRingMap' ? -80 : -650;
        cam2d.cy = opts.modeKey === 'outerRingMap' ? -300 : 480;
        cam2d.zoom = opts.modeKey === 'outerRingMap' ? 0.33 : 0.125;
        gl3d.cam.targetX = opts.modeKey === 'outerRingMap' ? -80 : -300;
        gl3d.cam.targetY = opts.modeKey === 'outerRingMap' ? -300 : -150;
        gl3d.cam.targetZ = 14;
        gl3d.cam.yaw = -0.65;
        gl3d.cam.pitch = 0.72;
        gl3d.cam.dist = opts.modeKey === 'outerRingMap' ? 2100 : 3800;
      });
    }
    const btnFollow = document.getElementById('btnFollow');
    if (btnFollow) {
      btnFollow.addEventListener('click', () => {
        followSelected = !followSelected;
        btnFollow.classList.toggle('is-primary', followSelected);
      });
    }
    const btnRibbon = document.getElementById('btnToggleRibbon');
    if (btnRibbon) {
      btnRibbon.addEventListener('click', () => {
        showOuterRibbon = !showOuterRibbon;
        btnRibbon.classList.toggle('is-primary', showOuterRibbon);
      });
    }

    // Owner Unlock modal & overlay form logic (Login+Password, Admin Key, or Apps Script sessionToken)
    async function exchangeOwnerAuth(payload, endpoint = '/api/broadcast/auth') {
      const statusBox = document.getElementById('ownerUnlockMsg');
      try {
        const r = await fetch(`${cfg.workerUrl}${endpoint}?room=${encodeURIComponent(cfg.room || 'main')}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const d = await r.json();
        if (!r.ok || !d.ok || !d.ticket) {
          if (statusBox) {
            statusBox.hidden = false;
            statusBox.className = 'hl-msg is-err';
            statusBox.textContent = d.error || 'Acesso restrito a wotanrace@gmail.com / horustriunfante@gmail.com.';
          }
          return false;
        }
        localStorage.setItem(STORAGE_TICKET_KEY, JSON.stringify({ ticket: d.ticket, email: d.email, expiresAt: d.expiresAt }));
        if (payload.adminKey) sessionStorage.setItem(STORAGE_ADMINKEY, payload.adminKey);
        if (statusBox) {
          statusBox.hidden = false;
          statusBox.className = 'hl-msg is-ok';
          statusBox.textContent = `Liberado como ${d.email}! Conectando stream ao vivo…`;
        }
        if (adminAuthModal) adminAuthModal.hidden = true;
        lockOverlay.hidden = true;
        if (ws) { try { ws.close(); } catch (_) {} ws = null; }
        connectStream();
        return true;
      } catch (err) {
        if (statusBox) {
          statusBox.hidden = false;
          statusBox.className = 'hl-msg is-err';
          statusBox.textContent = String(err.message || err);
        }
        return false;
      }
    }

    const unlockForm = document.getElementById('ownerUnlockForm');
    if (unlockForm) {
      unlockForm.addEventListener('submit', ev => {
        ev.preventDefault();
        const uname = ((document.getElementById('ownerUserInput') || {}).value || '').trim();
        const upass = (document.getElementById('ownerPassInput') || {}).value || '';
        const adminKey = ((document.getElementById('ownerAdminKeyInput') || {}).value || '').trim();
        if (uname && upass) {
          exchangeOwnerAuth({ username: uname, password: upass }, '/api/broadcast/login');
          return;
        }
        const sessionTok = ((document.getElementById('ownerSessionInput') || {}).value || localStorage.getItem(STORAGE_SESSION_KEY) || '').trim();
        exchangeOwnerAuth({
          adminKey,
          sessionToken: sessionTok,
          email: 'horustriunfante@gmail.com',
        }, '/api/broadcast/auth');
      });
    }
    const openAuthBtn = document.getElementById('btnOpenOwnerAuth');
    if (openAuthBtn) {
      openAuthBtn.addEventListener('click', () => {
        lockOverlay.hidden = false;
      });
    }
    const closeAuthBtn = document.getElementById('btnCloseOwnerModal');
    if (closeAuthBtn) {
      closeAuthBtn.addEventListener('click', () => {
        if (publicDisplayAllowed || getTicket()) lockOverlay.hidden = true;
      });
    }

    // Auto-unlock if owner already stored admin key or Apps Script session
    if (!getTicket()) {
      const savedSess = localStorage.getItem(STORAGE_SESSION_KEY) || '';
      const savedAdmin = sessionStorage.getItem(STORAGE_ADMINKEY) || localStorage.getItem(STORAGE_ADMINKEY) || '';
      if (savedSess || savedAdmin) {
        await exchangeOwnerAuth({ sessionToken: savedSess, adminKey: savedAdmin });
      }
    }

    await refreshSummary();
    setInterval(refreshSummary, 8000);
    connectStream();
    requestAnimationFrame(tickLoop);
  }

  window.initHorusMapPage = initHorusMapPage;
})();
