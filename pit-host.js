// Host do PiT no navegador: carrega o Python (Pyodide), desenha a tela,
// traduz teclado/toque/mouse para o PiT, toca o audio e guarda os
// cartuchos no navegador (IndexedDB).
"use strict";

const PALETTE = ["0d0d16", "2a2350", "6b2453", "1f6e4a", "8a4b2e", "4c5366", "a7afc0", "f4f1e6",
  "e63b4a", "f28c28", "f7d84a", "5fd35a", "3fa7f0", "8a76d8", "f27bb2", "f6c79c"];
const LUT = new Uint32Array(16);
PALETTE.forEach((h, i) => {
  const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
  LUT[i] = (255 << 24) | (b << 16) | (g << 8) | r;  // little-endian RGBA
});

const $ = (id) => document.getElementById(id);
const canvas = $("screen");
const ctx2d = canvas.getContext("2d");
const appEl = $("app");
const kbd = $("kbd");
const touchDevice = matchMedia("(pointer: coarse)").matches;
let py = null, api = null, image = null;
let currentMode = "";

// ------------------------------------------------------------ teclas
const SPECIAL = {
  Backspace: 8, Tab: 9, Enter: 13, Escape: 27, " ": 32, Delete: 127,
  ArrowRight: 1073741903, ArrowLeft: 1073741904, ArrowDown: 1073741905, ArrowUp: 1073741906,
  Home: 1073741898, PageUp: 1073741899, End: 1073741901, PageDown: 1073741902,
  Shift: 1073742049, Control: 1073742048,
};
const SYMBOL = { "-": 45, "=": 61, "+": 43, "/": 47, ";": 59, "[": 91, "]": 93 };
for (let i = 1; i <= 12; i++) SPECIAL["F" + i] = 1073741881 + i;
const K = { LEFT: 1073741904, RIGHT: 1073741903, UP: 1073741906, DOWN: 1073741905,
            Z: 122, X: 120, ESC: 27 };

function keyCode(e) {
  if (e.code === "NumpadEnter") return 1073741912;
  if (SPECIAL[e.key] !== undefined) return SPECIAL[e.key];
  if (e.code && e.code.startsWith("Key")) return e.code.charCodeAt(3) + 32;   // letras: posicao
  if (e.code && e.code.startsWith("Digit")) return e.code.charCodeAt(5);
  if (SYMBOL[e.key] !== undefined) return SYMBOL[e.key];
  if (e.key && e.key.length === 1) return e.key.toLowerCase().charCodeAt(0);
  return 0;
}

function mods(e) {
  let m = 0;
  if (e.shiftKey) m |= 1;
  if (e.ctrlKey) m |= 64;
  if (e.altKey) m |= 256;
  if (e.getModifierState && e.getModifierState("AltGraph")) m |= 64 | 256;  // como no SDL
  return m;
}

function sendKey(code, mod = 0) {
  if (!api) return;
  api.push_key(true, code, mod);
  setTimeout(() => api.push_key(false, code, mod), 60);
}

document.addEventListener("keydown", (e) => {
  if (!api) return;
  pitAudio.ensure();
  const ctrl = e.ctrlKey && !e.altKey;
  if (ctrl && e.code === "KeyV") return;  // colar: tratado no evento "paste"
  const fromKbd = e.target === kbd;
  const printable = e.key.length === 1;
  if (fromKbd && (printable || e.key === "Backspace" || e.key === "Enter") && !ctrl) return;
  const code = keyCode(e);
  if (code) {
    api.push_key(true, code, mods(e));
    if (e.key === "F11") toggleFullscreen();
  }
  if (printable && !ctrl && !e.metaKey && !fromKbd) api.push_text(e.key);
  // impede o navegador de recarregar, salvar, voltar pagina...
  if (ctrl || e.key.startsWith("F") && e.key.length > 1 || ["Tab", "Backspace", " ", "ArrowUp",
      "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown", "Home", "End", "Escape"]
      .includes(e.key)) {
    if (!(ctrl && (e.code === "KeyC" || e.code === "KeyX"))) e.preventDefault();
  }
});
document.addEventListener("keyup", (e) => {
  if (!api) return;
  const code = keyCode(e);
  if (code) api.push_key(false, code, mods(e));
});
document.addEventListener("paste", (e) => {
  if (!api) return;
  const text = (e.clipboardData || window.clipboardData).getData("text");
  api.set_clip(text);
  sendKey(118, 64);  // ctrl+v
  e.preventDefault();
});

// teclado do celular: textarea escondida com um caractere sentinela
kbd.value = " ";
kbd.addEventListener("input", () => {
  if (!api) return;
  const v = kbd.value;
  if (v.length < 1) {
    sendKey(8);                         // apagou o sentinela: backspace
  } else {
    for (const ch of v.slice(1)) {
      if (ch === "\n") sendKey(13);
      else api.push_text(ch);
    }
  }
  kbd.value = " ";
  kbd.setSelectionRange(1, 1);
});
// teclado do PiT (pixel art): o Python desenha, o JS so repassa os toques
const keysCanvas = $("keys");
const keysCtx = keysCanvas.getContext("2d");
let keysImage = null;
let kbOn = touchDevice;
let kbVisible = false;
$("kbdbtn").addEventListener("click", () => {
  kbOn = !kbOn;
  currentMode = "";  // refaz o layout
});
function keysPos(e) {
  const r = keysCanvas.getBoundingClientRect();
  return [Math.floor((e.clientX - r.left) * keysCanvas.width / r.width),
          Math.floor((e.clientY - r.top) * keysCanvas.height / r.height)];
}
keysCanvas.addEventListener("contextmenu", (e) => e.preventDefault());
keysCanvas.addEventListener("pointerdown", (e) => {
  if (!api) return;
  e.preventDefault(); pitAudio.ensure();
  const [x, y] = keysPos(e);
  api.kb_pointer("down", x, y, e.pointerId);
  if (navigator.vibrate) navigator.vibrate(8);
});
["pointerup", "pointercancel", "pointerleave"].forEach((t) => keysCanvas.addEventListener(t, (e) => {
  if (api) api.kb_pointer("up", 0, 0, e.pointerId);
}));
function presentKeys(w, h, buf) {
  if (keysCanvas.width !== w || keysCanvas.height !== h) {
    keysCanvas.width = w; keysCanvas.height = h; keysImage = null;
  }
  if (!keysImage) keysImage = keysCtx.createImageData(w, h);
  const out = new Uint32Array(keysImage.data.buffer);
  for (let i = 0; i < buf.length; i++) out[i] = LUT[buf[i] & 15];
  keysCtx.putImageData(keysImage, 0, 0);
}

// botoes da barra: teclas e atalhos
document.querySelectorAll("button[data-key]").forEach((b) => {
  b.addEventListener("pointerdown", (e) => {
    e.preventDefault(); pitAudio.ensure();
    sendKey(SPECIAL[b.dataset.key]);
  });
});
document.querySelectorAll("button[data-combo]").forEach((b) => {
  b.addEventListener("pointerdown", (e) => {
    e.preventDefault(); pitAudio.ensure();
    const letter = b.dataset.combo.split("+")[1];
    sendKey(letter.charCodeAt(0), 64);
  });
});
let rightClick = false;
$("rclick").addEventListener("click", () => {
  rightClick = !rightClick;
  $("rclick").classList.toggle("on", rightClick);
});

// --------------------------------------------------- toque e mouse
const pointers = new Map();
let scrollY = null, scrollAcc = 0;

function canvasPos(e) {
  const r = canvas.getBoundingClientRect();
  return [Math.floor((e.clientX - r.left) * canvas.width / r.width),
          Math.floor((e.clientY - r.top) * canvas.height / r.height)];
}

canvas.addEventListener("contextmenu", (e) => e.preventDefault());
canvas.addEventListener("pointerdown", (e) => {
  if (!api) return;
  e.preventDefault();
  pitAudio.ensure();
  canvas.setPointerCapture(e.pointerId);
  const [x, y] = canvasPos(e);
  pointers.set(e.pointerId, { x, y, cy: e.clientY, button: 0 });
  if (pointers.size === 2) {
    // dois dedos: rolar. Solta o primeiro dedo sem "clicar" mais.
    for (const p of pointers.values()) {
      if (p.button) api.push_mouse("up", p.x, p.y, p.button);
      p.button = 0;
    }
    scrollY = avgY(); scrollAcc = 0;
    return;
  }
  if (pointers.size > 2) return;
  const button = e.button === 2 ? 3 : e.button === 1 ? 2 : (rightClick ? 3 : 1);
  pointers.get(e.pointerId).button = button;
  api.push_mouse("move", x, y, 0);
  api.push_mouse("down", x, y, button);
});
canvas.addEventListener("pointermove", (e) => {
  if (!api) return;
  const [x, y] = canvasPos(e);
  const p = pointers.get(e.pointerId);
  if (scrollY !== null && p) {
    p.cy = e.clientY;
    const now = avgY();
    scrollAcc += now - scrollY; scrollY = now;
    while (Math.abs(scrollAcc) > 14) {
      const step = scrollAcc > 0 ? 1 : -1;
      api.push_wheel(step, x, y);
      scrollAcc -= step * 14;
    }
    return;
  }
  if (p) { p.x = x; p.y = y; }
  api.push_mouse("move", x, y, p ? p.button : 0);
});
function pointerEnd(e) {
  if (!api) return;
  const p = pointers.get(e.pointerId);
  pointers.delete(e.pointerId);
  if (p && p.button) {
    const [x, y] = canvasPos(e);
    api.push_mouse("up", x, y, p.button);
  }
  if (pointers.size === 0) scrollY = null;
}
canvas.addEventListener("pointerup", pointerEnd);
canvas.addEventListener("pointercancel", pointerEnd);
function avgY() {
  let s = 0;
  for (const p of pointers.values()) s += p.cy;
  return s / Math.max(1, pointers.size);
}
canvas.addEventListener("wheel", (e) => {
  if (!api) return;
  e.preventDefault();
  const [x, y] = canvasPos(e);
  api.push_wheel(e.deltaY > 0 ? -1 : 1, x, y);
}, { passive: false });

// ------------------------------------------------- controle na tela
// toque longo no celular: sem menu do navegador (copiar imagem, baixar...)
document.addEventListener("contextmenu", (e) => e.preventDefault(), { capture: true });
document.addEventListener("selectstart", (e) => e.preventDefault());
document.addEventListener("dragstart", (e) => e.preventDefault());
// nos botoes do jogo o toque nao pode virar rolagem, zoom ou toque longo
for (const el of [$("pad"), canvas, keysCanvas]) {
  el.addEventListener("touchstart", (e) => { if (e.cancelable) e.preventDefault(); },
                      { passive: false });
}
const dpad = $("dpad");
let dirs = new Set();
function setDirs(next) {
  for (const d of dirs) if (!next.has(d)) releaseKey(K[d]);
  for (const d of next) if (!dirs.has(d)) pressKey(K[d]);
  dirs = next;
  dpad.className = [...next].map((d) => d[0].toLowerCase()).join(" ");
}
function dpadAt(e) {
  const r = dpad.getBoundingClientRect();
  const dx = (e.clientX - r.left) / r.width - 0.5, dy = (e.clientY - r.top) / r.height - 0.5;
  const s = new Set();
  if (Math.hypot(dx, dy) < 0.12) return s;
  const a = Math.atan2(dy, dx) * 180 / Math.PI;   // 8 direcoes
  if (a > -67.5 && a < 67.5) s.add("RIGHT");
  if (a > 112.5 || a < -112.5) s.add("LEFT");
  if (a > 22.5 && a < 157.5) s.add("DOWN");
  if (a < -22.5 && a > -157.5) s.add("UP");
  return s;
}
dpad.addEventListener("pointerdown", (e) => {
  e.preventDefault(); pitAudio.ensure();
  dpad.setPointerCapture(e.pointerId); setDirs(dpadAt(e));
});
dpad.addEventListener("pointermove", (e) => { if (e.buttons || e.pressure) setDirs(dpadAt(e)); });
["pointerup", "pointercancel"].forEach((t) => dpad.addEventListener(t, () => setDirs(new Set())));
// um toque rapido precisa durar pelo menos um quadro do jogo para ser visto
const pressedAt = {};
function pressKey(code) {
  pressedAt[code] = performance.now();
  api.push_key(true, code, 0);
}
function releaseKey(code) {
  const t0 = pressedAt[code] || 0;
  const wait = Math.max(0, 80 - (performance.now() - t0));
  setTimeout(() => {
    if (pressedAt[code] === t0) api.push_key(false, code, 0);  // nao solta um toque novo
  }, wait);
}
function holdButton(el, code) {
  el.addEventListener("pointerdown", (e) => {
    e.preventDefault(); pitAudio.ensure();
    el.setPointerCapture(e.pointerId); el.classList.add("on"); pressKey(code);
  });
  const up = () => { el.classList.remove("on"); releaseKey(code); };
  el.addEventListener("pointerup", up);
  el.addEventListener("pointercancel", up);
}
holdButton($("bo"), K.Z);
holdButton($("bx"), K.X);
$("pause").addEventListener("pointerdown", (e) => { e.preventDefault(); sendKey(K.ESC); });

// ------------------------------------------------------ tela e modos
function present(w, h, buf) {
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w; canvas.height = h; image = null; fit();
  }
  if (!image) image = ctx2d.createImageData(w, h);
  const out = new Uint32Array(image.data.buffer);
  const src = buf.toJs ? buf.toJs() : buf;
  for (let i = 0; i < src.length; i++) out[i] = LUT[src[i] & 15];
  ctx2d.putImageData(image, 0, 0);
  if (buf.destroy) buf.destroy();
}

function fit() {
  const st = $("stage").getBoundingClientRect();
  const s = Math.min(st.width / canvas.width, st.height / canvas.height);
  canvas.style.width = Math.floor(canvas.width * s) + "px";
  canvas.style.height = Math.floor(canvas.height * s) + "px";
}
addEventListener("resize", () => requestAnimationFrame(fit));

function setMode(m) {
  if (m === currentMode) return;
  currentMode = m;
  const game = m === "game" || m === "menu";
  kbVisible = kbOn && touchDevice && (m === "editor" || m === "catalog");
  appEl.className = m + (kbVisible ? " kb" : "");
  keysCanvas.style.display = kbVisible ? "block" : "none";
  $("kbdbtn").classList.toggle("on", kbVisible);
  $("pad").style.display = game && touchDevice ? "flex" : "none";
  $("tools").style.display = !game && touchDevice ? "flex" : "none";
  $("files").style.display = game || kbVisible ? "none" : "flex";
  if (game) kbd.blur();
  requestAnimationFrame(fit);
}

// -------------------------------------------------------- arquivos
$("importbtn").addEventListener("click", () => $("file").click());
$("file").addEventListener("change", async () => {
  const f = $("file").files[0];
  if (!f) return;
  const data = new Uint8Array(await f.arrayBuffer());
  const err = api.import_file(f.name, data);
  if (err) alert(err);
  $("file").value = "";
  syncSoon();
});
$("downloadbtn").addEventListener("click", () => {
  const path = api.download_target();
  if (!path) return;
  const data = py.FS.readFile(path);
  saveBlob(new Blob([data], { type: "application/octet-stream" }), path.split("/").pop());
});
$("fsbtn").addEventListener("click", toggleFullscreen);

function saveBlob(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen && document.documentElement.requestFullscreen();
}

function screenshot() {
  const c = document.createElement("canvas");
  c.width = canvas.width * 4; c.height = canvas.height * 4;
  const g = c.getContext("2d");
  g.imageSmoothingEnabled = false;
  g.drawImage(canvas, 0, 0, c.width, c.height);
  c.toBlob((b) => saveBlob(b, "pit_captura.png"));
}

let syncTimer = null;
function syncSoon() {
  if (syncTimer) return;
  syncTimer = setTimeout(() => { syncTimer = null; py.FS.syncfs(false, () => {}); }, 500);
}

window.pitHost = { present, presentKeys, screenshot, toggleFullscreen };

// ------------------------------------------------------------ audio
const pitAudio = {
  ctx: null, sounds: new Map(), next: 1, ch: {},
  ensure() {
    try {
      if (!this.ctx) this.ctx = new (window.AudioContext || window.webkitAudioContext)();
      if (this.ctx.state === "suspended") this.ctx.resume();
    } catch (e) { /* sem audio */ }
  },
  makeSound(u8) {
    const n = u8.length >> 1;
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const f = new Float32Array(n);
    for (let i = 0; i < n; i++) f[i] = dv.getInt16(i * 2, true) / 32768;
    const id = this.next++;
    this.sounds.set(id, { data: f, buf: null });
    return id;
  },
  freeSound(id) { this.sounds.delete(id); },
  _buffer(id) {
    const s = this.sounds.get(id);
    if (!s || !this.ctx) return null;
    if (!s.buf) {
      s.buf = this.ctx.createBuffer(1, Math.max(1, s.data.length), 22050);
      s.buf.copyToChannel(s.data, 0);
    }
    return s.buf;
  },
  _chan(c) {
    if (!this.ch[c]) this.ch[c] = { cur: null, q: null, paused: null, gain: null };
    return this.ch[c];
  },
  _src(c, id, when, offset = 0, fadeMs = 0) {
    const buf = this._buffer(id);
    if (!buf) return null;
    const ch = this._chan(c);
    const gain = this.ctx.createGain();
    gain.connect(this.ctx.destination);
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(gain);
    if (fadeMs > 0) {
      gain.gain.setValueAtTime(0, when);
      gain.gain.linearRampToValueAtTime(1, when + fadeMs / 1000);
    }
    src.start(when, offset);
    return { id, src, gain, start: when - offset, end: when - offset + buf.duration };
  },
  _update(c) {
    const ch = this._chan(c);
    if (ch.q && this.ctx && this.ctx.currentTime >= ch.q.start) { ch.cur = ch.q; ch.q = null; }
  },
  play(c, id, fadeMs) {
    this.ensure(); if (!this.ctx) return;
    this.stop(c);
    this._chan(c).cur = this._src(c, id, this.ctx.currentTime, 0, fadeMs);
  },
  queue(c, id) {
    if (!this.ctx) return;
    const ch = this._chan(c);
    this._update(c);
    if (!this.busy(c)) { this.play(c, id, 0); return; }
    if (ch.q) { try { ch.q.src.stop(); } catch (e) {} }
    ch.q = this._src(c, id, ch.cur.end);   // emenda sem pausa
  },
  stop(c) {
    const ch = this._chan(c);
    for (const s of [ch.cur, ch.q]) if (s) { try { s.src.stop(); } catch (e) {} }
    ch.cur = ch.q = ch.paused = null;
  },
  busy(c) {
    if (!this.ctx) return false;
    this._update(c);
    const ch = this._chan(c);
    return !!(ch.cur && this.ctx.currentTime < ch.cur.end);
  },
  queued(c) {
    if (!this.ctx) return -1;
    this._update(c);
    const q = this._chan(c).q;
    return q ? q.id : -1;
  },
  pause(c) {
    if (!this.busy(c)) return;
    const ch = this._chan(c);
    const t = this.ctx.currentTime;
    ch.paused = { id: ch.cur.id, offset: t - ch.cur.start, q: ch.q ? ch.q.id : null };
    for (const s of [ch.cur, ch.q]) if (s) { try { s.src.stop(); } catch (e) {} }
    ch.cur = ch.q = null;
  },
  unpause(c) {
    const ch = this._chan(c);
    const p = ch.paused;
    if (!p || !this.ctx) return;
    ch.paused = null;
    ch.cur = this._src(c, p.id, this.ctx.currentTime, p.offset);
    if (p.q !== null && ch.cur) ch.q = this._src(c, p.q, ch.cur.end);
  },
  fadeout(c, ms) {
    const ch = this._chan(c);
    if (!ch.cur || !this.ctx) return;
    const t = this.ctx.currentTime;
    ch.cur.gain.gain.setValueAtTime(1, t);
    ch.cur.gain.gain.linearRampToValueAtTime(0, t + ms / 1000);
    ch.cur.end = Math.min(ch.cur.end, t + ms / 1000);
    try { ch.cur.src.stop(t + ms / 1000); } catch (e) {}
    if (ch.q) { try { ch.q.src.stop(); } catch (e) {} ch.q = null; }
  },
};
window.pitAudio = pitAudio;

// ------------------------------------------------------------ inicio
function progress(p, text) {
  $("bar").firstElementChild.style.width = p + "%";
  if (text) $("msg").textContent = text;
}

async function boot() {
  try {
    progress(10, "carregando o Python...");
    py = await loadPyodide();
    progress(45, "carregando o numpy...");
    await py.loadPackage("numpy");
    progress(70, "carregando o PiT...");
    const zip = await (await fetch("pit_bundle.zip", { cache: "no-cache" })).arrayBuffer();
    py.unpackArchive(zip, "zip", { extractDir: "/pit_bundle" });
    py.FS.mkdirTree("/pit_data");
    py.FS.mount(py.FS.filesystems.IDBFS, {}, "/pit_data");
    await new Promise((ok) => py.FS.syncfs(true, () => ok()));
    progress(90, "ligando o console...");
    py.runPython(`
import sys
sys.path.insert(0, "/pit_bundle/pit/web")   # o pygame de mentira
sys.path.insert(0, "/pit_bundle")
`);
    api = py.pyimport("pit.web.webmain");
    api.start();
    setInterval(() => py.FS.syncfs(false, () => {}), 4000);
    addEventListener("pagehide", () => py.FS.syncfs(false, () => {}));
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) py.FS.syncfs(false, () => {});
    });
    $("loading").style.display = "none";
    try { sessionStorage.removeItem("pitRetry"); } catch (e) {}
    loop();
  } catch (err) {
    console.error(err);
    progress(100, "nao foi possivel iniciar o PiT: " + err);
    // se uma versao nova do service worker assumir, tenta de novo sozinho
    if ("serviceWorker" in navigator && !sessionStorage.getItem("pitRetry")) {
      sessionStorage.setItem("pitRetry", "1");
      navigator.serviceWorker.getRegistration().then((r) => r && r.update());
      navigator.serviceWorker.addEventListener("controllerchange", () => location.reload());
      setTimeout(() => location.reload(), 6000);
    }
  }
}

let last = 0, fps = 30, frames = 0;
function loop(now = 0) {
  requestAnimationFrame(loop);
  if (now - last < 1000 / fps - 2) return;
  last = now;
  try {
    fps = api.frame(kbVisible);
    const m = api.mode();
    setMode(m);
    if (touchDevice && ++frames % 10 === 0) {
      $("kbdbtn").classList.toggle("hint", !!api.wants_text() && !kbVisible);
    }
  } catch (err) {
    console.error(err);
  }
}

// offline: guarda o site e o Python no aparelho (precisa de HTTPS ou localhost)
if ("serviceWorker" in navigator && window.isSecureContext) {
  navigator.serviceWorker.register("sw.js").catch((e) => console.warn("sem offline:", e));
  // na primeira visita o Python chega antes do service worker: pede de novo
  // (agora pelo service worker) para ficar guardado ja nesta visita
  navigator.serviceWorker.ready.then(async () => {
    window.pitWarm = "esperando o PiT";
    while (!api) await new Promise((r) => setTimeout(r, 1000));
    window.pitWarm = "esperando o service worker";
    if (!navigator.serviceWorker.controller) {
      // o service worker assume a pagina logo depois de ativar
      await new Promise((r) => {
        navigator.serviceWorker.addEventListener("controllerchange", r, { once: true });
        setTimeout(r, 10000);
      });
    }
    if (!navigator.serviceWorker.controller) return;
    const urls = performance.getEntriesByType("resource").map((e) => e.name)
      .filter((u) => u.includes("cdn.jsdelivr.net"));
    window.pitWarm = "guardando " + urls.length + " arquivos";
    for (const u of urls) { try { await fetch(u, { mode: "cors", credentials: "omit" }); } catch (e) {} }
    window.pitWarm = "pronto para offline";
  }).catch((e) => { window.pitWarm = "erro: " + e; });
}

setMode("catalog");
boot();
