// Renders the cinematic README stills and the looping GIF into docs/assets/stills/.
// Usage: npm run stills             (same PW_CHANNEL / PW_ANGLE settings as npm run screenshots; use a GPU)
//        npm run stills -- grip     (only the named ones; the GIF is called build)
//
// Every still is the real scene after real simulation steps: nothing is modelled or painted for the
// picture. Only the camera differs from the app. Each frame is the average of many renders taken from
// points spread over a lens aperture, all aimed at the same focus plane, which is how a real lens blurs.
// Long exposures keep the brightest value of several moments, like a strobe in a dark studio.
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { encodeGif } from './gif.mjs';

const only = process.argv.slice(2);
const scale = Number(process.env.STILL_SCALE || 1);
const samples = Number(process.env.STILL_SAMPLES || 160);
const out = process.env.STILL_OUT || fileURLToPath(new URL('../docs/assets/stills/', import.meta.url));
const port = 4391 + Math.floor(Math.random() * 500);

/* ---------- runs in the page ---------- */

// The app's clock only moves when a still asks for it, so every picture is repeatable.
function freezeTime() {
  const w = /** @type {any} */ (window);
  w.__now = 0;
  performance.now = () => w.__now;
}

async function installCamera() {
  const w = /** @type {any} */ (window), app = w.__app, THREE = app.THREE;
  const { FullScreenQuad } = await import('three/addons/postprocessing/Pass.js');
  const { EffectComposer } = await import('three/addons/postprocessing/EffectComposer.js');
  const { TexturePass } = await import('three/addons/postprocessing/TexturePass.js');
  const { UnrealBloomPass } = await import('three/addons/postprocessing/UnrealBloomPass.js');
  const { OutputPass } = await import('three/addons/postprocessing/OutputPass.js');
  const { renderer, scene, arm } = app;

  const waiting = [];
  app.view.render = () => { while (waiting.length) waiting.pop()(); };
  const synced = () => new Promise((r) => waiting.push(r));     // the app has copied physics to the meshes

  // Moves the gripper target around the base through the app's own inverse kinematics, then waits.
  const aim = w.__aim = (x, y, z, rest = 200) => {
    const t = arm.target, n = 240;
    const a0 = Math.atan2(t.pos.x, t.pos.z), r0 = Math.hypot(t.pos.x, t.pos.z), y0 = t.pos.y;
    const a1 = Math.atan2(x, z), r1 = Math.hypot(x, z);
    for (let i = 1; i <= n; i++) {
      const k = i / n, a = a0 + (a1 - a0) * k, r = r0 + (r1 - r0) * k;
      arm.moveTarget(r * Math.sin(a) - t.pos.x, y0 + (y - y0) * k - t.pos.y, r * Math.cos(a) - t.pos.z, (a1 - a0) / n);
      app.simStep();
    }
    for (let i = 0; i < rest; i++) app.simStep();
  };
  const marker = scene.children.find((o) => o.isGroup && o !== arm.group && o.children.length === 4);
  const trail = scene.children.find((o) => o.isLine);

  const blend = (equation) => new FullScreenQuad(new THREE.ShaderMaterial({
    uniforms: { map: { value: null }, gain: { value: 1 } },
    vertexShader: 'varying vec2 u; void main() { u = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: 'uniform sampler2D map; uniform float gain; varying vec2 u; void main() { gl_FragColor = vec4(texture2D(map, u).rgb * gain, 1.0); }',
    blending: THREE.CustomBlending, blendEquation: equation, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor,
    depthTest: false, depthWrite: false, toneMapped: false,
  }));
  const add = blend(THREE.AddEquation), max = blend(THREE.MaxEquation);

  /** A lens for one picture size. Collects renders in `sum`, keeps the brightest moments in `best`. */
  function openLens([W, H]) {
    const target = (type, n = 0) => new THREE.WebGLRenderTarget(W, H, { type, samples: n });
    const frame = target(THREE.HalfFloatType, 4), sum = target(THREE.FloatType), best = target(THREE.FloatType);
    renderer.setPixelRatio(1);
    renderer.setSize(W, H, false);
    renderer.setClearColor(0x000000, 1);
    const composer = new EffectComposer(renderer, target(THREE.HalfFloatType));
    const bloom = new UnrealBloomPass(new THREE.Vector2(W, H), 0.16, 0.45, 0.6);
    for (const pass of [new TexturePass(best.texture), bloom, new OutputPass()]) composer.addPass(pass);
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const g = c.getContext('2d', { willReadFrequently: true });
    const v = (a) => new THREE.Vector3(...a);
    const clear = (t) => { renderer.setRenderTarget(t); renderer.clear(); };
    const pour = (quad, from, to, gain) => {
      quad.material.uniforms.map.value = from.texture;
      quad.material.uniforms.gain.value = gain;
      renderer.autoClear = false;
      renderer.setRenderTarget(to);
      quad.render(renderer);
      renderer.autoClear = true;
    };
    return {
      canvas: c,
      begin: () => clear(best),
      open: () => clear(sum),
      /** Renders aperture points first, first + stride, ... of `total`. */
      expose(shot, total, first = 0, stride = 1) {
        const cam = new THREE.PerspectiveCamera(shot.fov, W / H, 0.01, 60);
        cam.position.copy(v(shot.pos));
        if (shot.up) cam.up.set(0, 0, shot.up);
        cam.lookAt(v(shot.look));
        cam.updateMatrixWorld();
        const [right, up, back] = [0, 1, 2].map((i) => new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, i));
        const depth = -v(shot.focus).sub(cam.position).dot(back);
        const eye = cam.position.clone(), lens = cam.projectionMatrix.clone();
        for (let i = first; i < total; i += stride) {
          // even spiral over the aperture; the shifted projection keeps the focus plane still
          const r = shot.aperture * Math.sqrt((i + 0.5) / total), a = i * 2.399963;
          const dx = r * Math.cos(a), dy = r * Math.sin(a);
          cam.position.copy(eye).addScaledVector(right, dx).addScaledVector(up, dy);
          cam.projectionMatrix.copy(lens);
          const e = cam.projectionMatrix.elements;
          e[8] -= dx * e[0] / depth;
          e[9] -= dy * e[5] / depth;
          // sub-pixel shift for clean edges
          e[8] += ((i * 0.754877) % 1 - 0.5) * 2 / W;
          e[9] += ((i * 0.569840) % 1 - 0.5) * 2 / H;
          cam.projectionMatrixInverse.copy(cam.projectionMatrix).invert();
          renderer.setRenderTarget(frame);
          renderer.render(scene, cam);
          pour(add, frame, sum, 1 / total);
        }
      },
      keep: (gain) => pour(max, sum, best, gain),
      /** Bloom, tone mapping, corner falloff, and optional grain so dark gradients do not band. */
      develop({ grain = 0, fade = 0 }) {
        renderer.setRenderTarget(null);
        composer.render();
        g.drawImage(renderer.domElement, 0, 0);
        const fall = g.createRadialGradient(W / 2, H / 2, H * 0.45, W / 2, H / 2, W * 0.62);
        fall.addColorStop(0, 'rgba(0,0,0,0)');
        fall.addColorStop(1, 'rgba(0,0,0,0.55)');
        g.fillStyle = fall;
        g.fillRect(0, 0, W, H);
        g.fillStyle = `rgba(0,0,0,${fade})`;
        g.fillRect(0, 0, W, H);
        if (!grain) return;
        const px = g.getImageData(0, 0, W, H), d = px.data;
        let s = 1;
        for (let i = 0; i < d.length; i += 4) {
          s = (Math.imul(s, 1664525) + 1013904223) | 0;
          const n = ((s >>> 16) / 65535 - 0.5) * grain;
          d[i] += n; d[i + 1] += n; d[i + 2] += n;
        }
        g.putImageData(px, 0, 0);
      },
      close() { for (const t of [frame, sum, best]) t.dispose(); composer.dispose(); },
    };
  }
  const tidy = () => { marker.visible = false; trail.visible = false; };
  // Lets the app itself run, at most 6 fixed steps per frame, including lights and highlights.
  const live = async (steps) => {
    for (let left = steps; left > 0; left -= 6) { w.__now += Math.min(left, 6) * 1000 / 120; await synced(); }
  };

  /** shot: { size, pos, look, focus, fov, aperture, up, settle, then, status, moments: [{ yaw, gain }] } */
  w.__shoot = async (shot, samples) => {
    for (let i = 0; i < (shot.settle || 0); i++) await live(2);     // let the pulse of a grab or release fade
    if (shot.then) new Function('app', shot.then)(app);
    const lens = openLens(shot.size);
    lens.begin();
    for (const m of shot.moments || [{ gain: 1 }]) {
      if (m.yaw !== undefined) { const t = arm.target.pos, r = Math.hypot(t.x, t.z); aim(r * Math.sin(m.yaw), t.y, r * Math.cos(m.yaw)); }
      await synced();
      arm.setStatus(shot.status, 10);
      tidy();
      lens.open();
      lens.expose(shot, samples);
      lens.keep(m.gain);
    }
    lens.develop({ grain: 5 });
    lens.close();
    return lens.canvas.toDataURL('image/jpeg', 0.93);
  };

  /** Films the running app: `speed` steps per frame, with the shutter open for the first half of them. */
  w.__film = async (film, samples) => {
    const lens = openLens(film.size), frames = [];
    const mix = (a, b, k) => a.map((x, i) => x + (b[i] - x) * k);
    const open = film.speed / 2;
    for (let f = 0; f < film.frames; f++) {
      const t = f / (film.frames - 1), k = t * t * (3 - 2 * t);
      const shot = { ...film, pos: mix(film.from.pos, film.to.pos, k), look: mix(film.from.look, film.to.look, k), focus: mix(film.from.focus, film.to.focus, k) };
      lens.begin();
      lens.open();
      for (let s = 0; s < open; s++) { await live(1); tidy(); lens.expose(shot, samples, s, open); }
      await live(film.speed - open);
      lens.keep(1);
      const edge = Math.min(f, film.frames - 1 - f) / film.fade;
      lens.develop({ fade: Math.max(0, 1 - edge) });
      frames.push(lens.canvas.toDataURL('image/png'));
    }
    lens.close();
    return frames;
  };
  w.__pixels = async (url) => {
    const img = await createImageBitmap(await (await fetch(url)).blob());
    const c = new OffscreenCanvas(img.width, img.height), g = c.getContext('2d');
    g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, img.width, img.height).data;
    let s = '';
    for (let i = 0; i < d.length; i += 32768) s += String.fromCharCode(...d.subarray(i, i + 32768));
    return btoa(s);
  };
}

/* ---------- the stills ---------- */

const IDLE = 0xff7a30;
const WIDE = [2560, 1072];       // 2.39:1
// scene set-ups; each runs in the page on a freshly reset scene
const until = `const until = (f, n = 60000) => { for (let i = 0; i < n && !f(); i++) app.simStep(); };
  const hold = (keys, n) => { app.input.keys = new Set(keys); for (let i = 0; i < n; i++) app.simStep(); app.input.keys.clear(); };
  const aim = window.__aim;`;
const LIFT = `hold(['KeyF'], 78); hold([], 60); app.input.toggleGripper(); hold([], 90);`;
const FAN = Array.from({ length: 7 }, (_, i) => ({ yaw: (i - 3) * 0.39, steps: 0, gain: i === 3 ? 1 : 0.42 }));
const build = (shape, filled) => `app.actions.selectStructure('${shape}'); app.actions.startBuild();
  until(() => ${filled});`;

const STILLS = {
  // the moment after the first block leaves the floor
  grip: {
    setup: `hold(['KeyF'], 78); hold([], 60); app.input.toggleGripper(); hold([], 90); hold(['KeyR'], 34); hold([], 30);`,
    settle: 45, size: WIDE, pos: [0.6, 0.13, 1.06], look: [0.06, 0.225, 0.45], focus: [0.03, 0.2, 0.56], fov: 25, aperture: 0.015, status: IDLE,
  },
  // one carry from left to right, seven flashes
  strobe: {
    setup: `${LIFT} aim(-0.62, 0.5, 0.26);`,
    moments: FAN, size: WIDE, pos: [0, 0.5, 2.75], look: [0, 0.5, 0], focus: [0, 0.45, 0.45], fov: 25, aperture: 0.004, status: IDLE,
  },
  // the same carry from straight above
  dial: {
    setup: `${LIFT} aim(-0.62, 0.4, 0.26);`,
    moments: FAN, size: WIDE, pos: [0, 3.0, 0.27], look: [0, 0, 0.27], up: -1, focus: [0, 0.2, 0.3], fov: 23, aperture: 0.012, status: IDLE,
  },
  // the finished pyramid, arm out of focus behind it
  pyramid: {
    setup: `${build('pyramid', "app.build.state === 'done'")}`,
    settle: 60, size: WIDE, pos: [0.86, 0.1, 1.42], look: [0.2, 0.4, 0.2], focus: [0.45, 0.17, 0.38], fov: 41, aperture: 0.017, status: IDLE,
  },
  // a finished tower gets a shove
  collapse: {
    setup: `${build('tower', "app.build.state === 'done'")} app.actions.clearBuild();`,
    settle: 60,
    then: `app.physics.blocks.forEach((b, i) => {
        const h = b.body.position.y;
        b.body.wakeUp();
        b.body.velocity.set([0.5, -0.9, 1.3, -0.8, 1.5, -0.6][i], 0.4 + h * 3.2, [0.7, 0.3, 0.9, 0.2, 0.6, 0.9][i]);
        b.body.angularVelocity.set(5 + i * 1.5, i * 2 - 5, 7 - i * 3);
      });
      for (let i = 0; i < 40; i++) app.simStep();`,
    size: WIDE, pos: [0.8, 0.12, 1.75], look: [0.2, 0.44, 0.25], focus: [0.4, 0.45, 0.45], fov: 37, aperture: 0.012, status: 0xff3b3b,
  },
  // through the wrist, looking up the arm
  joint: {
    setup: `aim(0.1, 0.42, 0.6);`,
    size: WIDE, pos: [0.52, 0.5, 0.93], look: [0.06, 0.73, 0.4], focus: [0.16, 0.68, 0.6], fov: 32, aperture: 0.014, status: IDLE,
  },
};

// The arm picks up the last block and finishes the pyramid, at about 2.7 times real speed.
const FILM = {
  setup: `${build('pyramid', 'app.build.filled.filter(Boolean).length >= 5')}`,
  size: [800, 336], frames: 122, fps: 20, speed: 16, fade: 7, fov: 38, aperture: 0.009,
  from: { pos: [1.5, 0.34, 1.4], look: [0.1, 0.4, 0.25], focus: [0.0, 0.3, 0.5] },
  to: { pos: [0.86, 0.16, 1.6], look: [0.16, 0.42, 0.2], focus: [0.42, 0.25, 0.3] },
};

const server = spawn(process.execPath, [fileURLToPath(new URL('./serve.mjs', import.meta.url)), String(port)], { stdio: 'ignore' });
const launch = { args: ['--use-gl=angle', `--use-angle=${process.env.PW_ANGLE || 'swiftshader'}`, '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] };
if (process.env.PW_CHANNEL) launch.channel = process.env.PW_CHANNEL;
const browser = await chromium.launch(launch);
await mkdir(out, { recursive: true });
try {
  const wanted = (name) => !only.length || only.includes(name);
  const size = (s) => s.map((x) => Math.round(x * scale));
  const open = async (setup) => {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage();
    page.on('pageerror', (e) => console.error(e.message));
    await page.addInitScript(freezeTime);
    await page.goto(`http://localhost:${port}/?debug&quality=high`);
    await page.waitForFunction(() => window.__app, null, { timeout: 30000 });
    await page.evaluate(installCamera);
    await page.evaluate((code) => { new Function('app', code)(window.__app); }, `${until}\n${setup}`);
    return page;
  };
  for (const [name, { setup, ...shot }] of Object.entries(STILLS)) {
    if (!wanted(name)) continue;
    const page = await open(setup);
    const url = await page.evaluate(([s, n]) => window.__shoot(s, n), [{ ...shot, size: size(shot.size) }, samples]);
    await writeFile(`${out}/${name}.jpg`, Buffer.from(url.split(',')[1], 'base64'));
    console.log(name);
    await page.context().close();
  }
  if (wanted('build')) {
    const { setup, ...film } = FILM;
    const page = await open(setup);
    const urls = await page.evaluate(([f, n]) => window.__film(f, n), [film, Math.min(samples, 48)]);
    const frames = [];
    for (const u of urls) frames.push(new Uint8Array(Buffer.from(await page.evaluate((x) => window.__pixels(x), u), 'base64')));
    frames.push(...frames.splice(0, film.fade));    // the loop starts lit, so a still preview is not black
    const gif = encodeGif(frames, film.size[0], film.size[1], 100 / film.fps);
    await writeFile(`${out}/build.gif`, gif);
    if (process.env.STILL_FRAMES) for (let i = 0; i < urls.length; i += 14) await writeFile(`${out}/f${i}.png`, Buffer.from(urls[i].split(',')[1], 'base64'));
    console.log('build', `${(gif.length / 1e6).toFixed(1)} MB`, await page.evaluate(() => window.__app.build.state));
  }
} finally {
  await browser.close();
  server.kill();
}
