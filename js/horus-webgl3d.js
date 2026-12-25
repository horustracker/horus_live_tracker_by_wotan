(function () {
  'use strict';

  function m4Identity() {
    return new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]);
  }

  function m4Multiply(a, b) {
    const o = new Float32Array(16);
    for (let c = 0; c < 4; c++) {
      for (let r = 0; r < 4; r++) {
        o[c * 4 + r] =
          a[0 * 4 + r] * b[c * 4 + 0] +
          a[1 * 4 + r] * b[c * 4 + 1] +
          a[2 * 4 + r] * b[c * 4 + 2] +
          a[3 * 4 + r] * b[c * 4 + 3];
      }
    }
    return o;
  }

  function m4Perspective(fovRad, aspect, near, far) {
    const f = 1.0 / Math.tan(fovRad / 2);
    const nf = 1 / (near - far);
    const o = new Float32Array(16);
    o[0] = f / aspect;
    o[5] = f;
    o[10] = (far + near) * nf;
    o[11] = -1;
    o[14] = (2 * far * near) * nf;
    return o;
  }

  function m4LookAt(eye, center, up) {
    let zx = eye[0] - center[0];
    let zy = eye[1] - center[1];
    let zz = eye[2] - center[2];
    const zLen = Math.hypot(zx, zy, zz) || 1;
    zx /= zLen; zy /= zLen; zz /= zLen;

    let xx = up[1] * zz - up[2] * zy;
    let xy = up[2] * zx - up[0] * zz;
    let xz = up[0] * zy - up[1] * zx;
    const xLen = Math.hypot(xx, xy, xz) || 1;
    xx /= xLen; xy /= xLen; xz /= xLen;

    const yx = zy * xz - zz * xy;
    const yy = zz * xx - zx * xz;
    const yz = zx * xy - zy * xx;

    return new Float32Array([
      xx, yx, zx, 0,
      xy, yy, zy, 0,
      xz, yz, zz, 0,
      -(xx * eye[0] + xy * eye[1] + xz * eye[2]),
      -(yx * eye[0] + yy * eye[1] + yz * eye[2]),
      -(zx * eye[0] + zy * eye[1] + zz * eye[2]),
      1,
    ]);
  }

  function hexToRgbNorm(hex) {
    const h = String(hex || '#9146ff').replace('#', '');
    const n = parseInt(h.length === 3 ? h.split('').map(c => c + c).join('') : h, 16) || 0x9146ff;
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }

  function compileShader(gl, type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      throw new Error(gl.getShaderInfoLog(s) || 'Shader error');
    }
    return s;
  }

  function createProgram(gl, vsSrc, fsSrc) {
    const p = gl.createProgram();
    gl.attachShader(p, compileShader(gl, gl.VERTEX_SHADER, vsSrc));
    gl.attachShader(p, compileShader(gl, gl.FRAGMENT_SHADER, fsSrc));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(p) || 'Program link error');
    }
    return p;
  }

  class HorusWebGL3D {
    constructor(canvas, opts) {
      this.canvas = canvas;
      this.opts = opts || {};
      this.gl = canvas.getContext('webgl2', { antialias: true, alpha: false }) || canvas.getContext('webgl', { antialias: true, alpha: false });
      this.ready = false;
      this.texLoaded = false;

      // Camera orbit over world coordinates (x East, y North, z Up)
      this.cam = {
        targetX: opts.initialCenter ? opts.initialCenter[0] : -120,
        targetY: opts.initialCenter ? opts.initialCenter[1] : -220,
        targetZ: 14,
        yaw: -0.65,
        pitch: 0.72,
        dist: opts.initialDist || 2600,
      };
      this.lastMVP = m4Identity();
      if (!this.gl) return;
      this._initGL();
    }

    _initGL() {
      const gl = this.gl;
      this.texProg = createProgram(
        gl,
        `attribute vec3 aPos; attribute vec2 aUv; uniform mat4 uMvp; varying vec2 vUv;
         void main(){ vUv = aUv; gl_Position = uMvp * vec4(aPos, 1.0); }`,
        `precision mediump float; varying vec2 vUv; uniform sampler2D uTex; uniform float uAlpha;
         void main(){ vec4 c = texture2D(uTex, vUv); gl_FragColor = vec4(c.rgb * 1.15, c.a * uAlpha); }`
      );
      this.colorProg = createProgram(
        gl,
        `attribute vec3 aPos; attribute vec4 aCol; uniform mat4 uMvp; varying vec4 vCol;
         void main(){ vCol = aCol; gl_Position = uMvp * vec4(aPos, 1.0); }`,
        `precision mediump float; varying vec4 vCol;
         void main(){ gl_FragColor = vCol; }`
      );

      this.texBuf = gl.createBuffer();
      this.dynBuf = gl.createBuffer();
      this.staticLoopBuf = gl.createBuffer();
      this.staticLoopVertCount = 0;

      this.texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([12, 14, 24, 255]));
      this.ready = true;
    }

    setMapPlane(imageObj, mapMeta, loopPts, districts) {
      if (!this.ready || !mapMeta) return;
      const gl = this.gl;
      const ox = mapMeta.originPx[0];
      const oy = mapMeta.originPx[1];
      const mpp = mapMeta.metersPerPx;
      const W = mapMeta.width;
      const H = mapMeta.height;

      // Pixel (0, 0) top-left -> world: xMin = (0 - ox)*mpp, yMax = (oy - 0)*mpp
      // Pixel (W, H) bottom-right -> world: xMax = (W - ox)*mpp, yMin = (oy - H)*mpp
      const xMin = (0 - ox) * mpp;
      const xMax = (W - ox) * mpp;
      const yMax = (oy - 0) * mpp;
      const yMin = (oy - H) * mpp;

      const planeVerts = new Float32Array([
        xMin, yMin, 0.0, 0.0, 1.0,
        xMax, yMin, 0.0, 1.0, 1.0,
        xMax, yMax, 0.0, 1.0, 0.0,
        xMin, yMin, 0.0, 0.0, 1.0,
        xMax, yMax, 0.0, 1.0, 0.0,
        xMin, yMax, 0.0, 0.0, 0.0,
      ]);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.texBuf);
      gl.bufferData(gl.ARRAY_BUFFER, planeVerts, gl.STATIC_DRAW);

      if (imageObj && imageObj.complete && imageObj.naturalWidth > 0) {
        gl.bindTexture(gl.TEXTURE_2D, this.texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, imageObj);
        this.texLoaded = true;
      }

      // Build static 3D elevated Outer Ring ribbon + grid lines + district beacons
      const verts = [];
      const pushTri = (ax, ay, az, bx, by, bz, cx, cy, cz, r, g, b, a) => {
        verts.push(ax,ay,az,r,g,b,a, bx,by,bz,r,g,b,a, cx,cy,cz,r,g,b,a);
      };

      // World grid every 500m as subtle glowing strips at z=1
      for (let gx = -3000; gx <= 2000; gx += 500) {
        if (gx < xMin || gx > xMax) continue;
        pushTri(gx - 2, yMin, 1.5, gx + 2, yMin, 1.5, gx + 2, yMax, 1.5, 0.35, 0.25, 0.65, 0.16);
        pushTri(gx - 2, yMin, 1.5, gx + 2, yMax, 1.5, gx - 2, yMax, 1.5, 0.35, 0.25, 0.65, 0.16);
      }
      for (let gy = -2500; gy <= 3500; gy += 500) {
        if (gy < yMin || gy > yMax) continue;
        pushTri(xMin, gy - 2, 1.5, xMax, gy - 2, 1.5, xMax, gy + 2, 1.5, 0.35, 0.25, 0.65, 0.16);
        pushTri(xMin, gy - 2, 1.5, xMax, gy + 2, 1.5, xMin, gy + 2, 1.5, 0.35, 0.25, 0.65, 0.16);
      }

      // Outer Ring Highway 27 extruded neon ribbon (wall + top deck)
      if (Array.isArray(loopPts) && loopPts.length >= 3) {
        const hw = 14;
        for (let i = 0; i < loopPts.length; i++) {
          const p0 = loopPts[i];
          const p1 = loopPts[(i + 1) % loopPts.length];
          const dx = p1[0] - p0[0];
          const dy = p1[1] - p0[1];
          const len = Math.hypot(dx, dy) || 1;
          const nx = (-dy / len) * hw;
          const ny = (dx / len) * hw;
          const z0 = Number(p0[2] || 18);
          const z1 = Number(p1[2] || 18);
          // Top road glow
          pushTri(p0[0]-nx, p0[1]-ny, z0, p0[0]+nx, p0[1]+ny, z0, p1[0]+nx, p1[1]+ny, z1, 0.66, 0.33, 0.97, 0.72);
          pushTri(p0[0]-nx, p0[1]-ny, z0, p1[0]+nx, p1[1]+ny, z1, p1[0]-nx, p1[1]-ny, z1, 0.66, 0.33, 0.97, 0.72);
          // Translucent vertical curtain down to terrain
          pushTri(p0[0], p0[1], 1, p1[0], p1[1], 1, p1[0], p1[1], z1, 0.57, 0.27, 0.99, 0.26);
          pushTri(p0[0], p0[1], 1, p1[0], p1[1], z1, p0[0], p0[1], z0, 0.57, 0.27, 0.99, 0.26);
        }
      }

      // District beacons
      if (Array.isArray(districts)) {
        for (const d of districts) {
          const [r, g, b] = hexToRgbNorm(d.color || '#38bdf8');
          const h = Math.max(45, Number(d.z || 40) + 45);
          const w = 10;
          pushTri(d.x - w, d.y, 1, d.x + w, d.y, 1, d.x, d.y, h, r, g, b, 0.45);
          pushTri(d.x, d.y - w, 1, d.x, d.y + w, 1, d.x, d.y, h, r, g, b, 0.45);
        }
      }

      const arr = new Float32Array(verts);
      this.staticLoopVertCount = verts.length / 7;
      gl.bindBuffer(gl.ARRAY_BUFFER, this.staticLoopBuf);
      gl.bufferData(gl.ARRAY_BUFFER, arr, gl.STATIC_DRAW);
    }

    project(wx, wy, wz) {
      const m = this.lastMVP;
      const cx = m[0] * wx + m[4] * wy + m[8] * wz + m[12];
      const cy = m[1] * wx + m[5] * wy + m[9] * wz + m[13];
      const cz = m[2] * wx + m[6] * wy + m[10] * wz + m[14];
      const cw = m[3] * wx + m[7] * wy + m[11] * wz + m[15];
      if (cw <= 0.001) return null;
      const ndcX = cx / cw;
      const ndcY = cy / cw;
      if (Math.abs(ndcX) > 1.3 || Math.abs(ndcY) > 1.3 || cz / cw > 1) return null;
      const rectW = this.canvas.clientWidth || 1;
      const rectH = this.canvas.clientHeight || 1;
      return {
        x: (ndcX * 0.5 + 0.5) * rectW,
        y: (-ndcY * 0.5 + 0.5) * rectH,
      };
    }

    render(drivers) {
      if (!this.ready) return [];
      const gl = this.gl;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cw = Math.max(1, Math.round(this.canvas.clientWidth * dpr));
      const ch = Math.max(1, Math.round(this.canvas.clientHeight * dpr));
      if (this.canvas.width !== cw || this.canvas.height !== ch) {
        this.canvas.width = cw;
        this.canvas.height = ch;
      }
      gl.viewport(0, 0, cw, ch);
      gl.clearColor(0.02, 0.025, 0.05, 1.0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.enable(gl.DEPTH_TEST);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

      const cp = Math.cos(this.cam.pitch);
      const sp = Math.sin(this.cam.pitch);
      const eye = [
        this.cam.targetX + this.cam.dist * cp * Math.cos(this.cam.yaw),
        this.cam.targetY + this.cam.dist * cp * Math.sin(this.cam.yaw),
        this.cam.targetZ + this.cam.dist * sp,
      ];
      const view = m4LookAt(eye, [this.cam.targetX, this.cam.targetY, this.cam.targetZ], [0, 0, 1]);
      const proj = m4Perspective((46 * Math.PI) / 180, cw / ch, 8, 22000);
      const mvp = m4Multiply(proj, view);
      this.lastMVP = mvp;

      // 1. Textured Bayview map ground plane
      gl.useProgram(this.texProg);
      gl.uniformMatrix4fv(gl.getUniformLocation(this.texProg, 'uMvp'), false, mvp);
      gl.uniform1f(gl.getUniformLocation(this.texProg, 'uAlpha'), 0.96);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.uniform1i(gl.getUniformLocation(this.texProg, 'uTex'), 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.texBuf);
      const pLoc = gl.getAttribLocation(this.texProg, 'aPos');
      const uvLoc = gl.getAttribLocation(this.texProg, 'aUv');
      gl.enableVertexAttribArray(pLoc);
      gl.enableVertexAttribArray(uvLoc);
      gl.vertexAttribPointer(pLoc, 3, gl.FLOAT, false, 20, 0);
      gl.vertexAttribPointer(uvLoc, 2, gl.FLOAT, false, 20, 12);
      gl.drawArrays(gl.TRIANGLES, 0, 6);

      // 2. Static Highway 27 ribbon + grid
      gl.useProgram(this.colorProg);
      gl.uniformMatrix4fv(gl.getUniformLocation(this.colorProg, 'uMvp'), false, mvp);
      const cpLoc = gl.getAttribLocation(this.colorProg, 'aPos');
      const ccLoc = gl.getAttribLocation(this.colorProg, 'aCol');
      gl.enableVertexAttribArray(cpLoc);
      gl.enableVertexAttribArray(ccLoc);
      gl.depthMask(false);
      if (this.staticLoopVertCount > 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.staticLoopBuf);
        gl.vertexAttribPointer(cpLoc, 3, gl.FLOAT, false, 28, 0);
        gl.vertexAttribPointer(ccLoc, 4, gl.FLOAT, false, 28, 12);
        gl.drawArrays(gl.TRIANGLES, 0, this.staticLoopVertCount);
      }

      // 3. Dynamic 3D Cars + 3D Trails + Altitude Pillars
      const dynVerts = [];
      const pushTri = (ax, ay, az, bx, by, bz, cx, cy, cz, r, g, b, a) => {
        dynVerts.push(ax,ay,az,r,g,b,a, bx,by,bz,r,g,b,a, cx,cy,cz,r,g,b,a);
      };
      const projectedLabels = [];
      const scaleCar = Math.max(14, Math.min(48, this.cam.dist * 0.015));

      for (const drv of drivers) {
        const rgb = drv.tier === 'khan'
          ? [1.0, 0.84, 0.4]
          : (drv.tier === 'top100' ? [0.22, 0.74, 0.97] : [0.68, 0.38, 1.0]);
        const [cr, cg, cb] = rgb;
        const trail = drv.trail || [];
        for (let i = 1; i < trail.length; i++) {
          const p0 = trail[i - 1];
          const p1 = trail[i];
          const alpha = (i / trail.length) * 0.75;
          const dx = p1[0] - p0[0];
          const dy = p1[1] - p0[1];
          const len = Math.hypot(dx, dy) || 1;
          const w = 5.5;
          const nx = (-dy / len) * w;
          const ny = (dx / len) * w;
          const z0 = (p0[2] || 6) + 3;
          const z1 = (p1[2] || 6) + 3;
          pushTri(p0[0]-nx, p0[1]-ny, z0, p0[0]+nx, p0[1]+ny, z0, p1[0]+nx, p1[1]+ny, z1, cr, cg, cb, alpha);
          pushTri(p0[0]-nx, p0[1]-ny, z0, p1[0]+nx, p1[1]+ny, z1, p1[0]-nx, p1[1]-ny, z1, cr, cg, cb, alpha);
        }

        const x = drv.x;
        const y = drv.y;
        const z = Math.max(6, (drv.z || 8) + 6);
        const yaw = drv.yaw || 0;
        const c = Math.cos(yaw);
        const s = Math.sin(yaw);
        const tx = (lx, ly) => [x + lx * c - ly * s, y + lx * s + ly * c];

        // Vertical anchor beam down to z=0 ground map
        pushTri(x - 3, y, 0, x + 3, y, 0, x, y, z, cr, cg, cb, 0.45);
        // 3D Car Wedge Chassis pointing toward (cos(yaw), sin(yaw))
        const L = scaleCar * 1.45;
        const W = scaleCar * 0.72;
        const H = scaleCar * 0.55;
        const nose = tx(L, 0);
        const rl = tx(-L * 0.75, W);
        const rr = tx(-L * 0.75, -W);
        const top = tx(-L * 0.15, 0);

        // Underglow halo triangle
        const gNose = tx(L * 1.35, 0);
        const gRl = tx(-L * 1.0, W * 1.5);
        const gRr = tx(-L * 1.0, -W * 1.5);
        pushTri(gNose[0], gNose[1], 2.5, gRl[0], gRl[1], 2.5, gRr[0], gRr[1], 2.5, cr, cg, cb, 0.35);

        // Car body faces
        pushTri(nose[0], nose[1], z, rl[0], rl[1], z, top[0], top[1], z + H, cr, cg, cb, 0.98);
        pushTri(nose[0], nose[1], z, top[0], top[1], z + H, rr[0], rr[1], z, cr * 0.85, cg * 0.85, cb * 0.95, 0.98);
        pushTri(rl[0], rl[1], z, rr[0], rr[1], z, top[0], top[1], z + H, 1.0, 1.0, 1.0, 0.88);
        pushTri(nose[0], nose[1], z, rr[0], rr[1], z, rl[0], rl[1], z, cr * 0.5, cg * 0.5, cb * 0.5, 0.95);

        // Top marker spike
        pushTri(x - 2.5, y, z + H, x + 2.5, y, z + H, x, y, z + H + scaleCar * 1.5, 1, 1, 1, 0.8);

        const screen = this.project(x, y, z + H + scaleCar * 1.6);
        if (screen) projectedLabels.push({ drv, x: screen.x, y: screen.y });
      }

      gl.depthMask(true);
      if (dynVerts.length > 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.dynBuf);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(dynVerts), gl.DYNAMIC_DRAW);
        gl.vertexAttribPointer(cpLoc, 3, gl.FLOAT, false, 28, 0);
        gl.vertexAttribPointer(ccLoc, 4, gl.FLOAT, false, 28, 12);
        gl.drawArrays(gl.TRIANGLES, 0, dynVerts.length / 7);
      }
      return projectedLabels;
    }
  }

  window.HorusWebGL3D = HorusWebGL3D;
})();
