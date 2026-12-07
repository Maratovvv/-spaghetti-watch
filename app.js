/* Spaghetti Watch PWA: камера/видео -> YOLO (onnxruntime-web) -> тревога. */
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const SIZE = 640;
  const MODEL_URL = "model.onnx";
  const ORT_CDN = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/";
  const DEFAULTS = { conf: 0.25, win: 5, hits: 3, warmup: 10, cooldown: 60, interval: 1,
                     idle: 120, cls: [0], tgToken: "", tgChat: "" };

  // ---------- настройки ----------
  let cfg = Object.assign({}, DEFAULTS);
  try { Object.assign(cfg, JSON.parse(localStorage.getItem("sw_cfg") || "{}")); } catch (e) { /* ignore */ }
  const saveCfg = () => { try { localStorage.setItem("sw_cfg", JSON.stringify(cfg)); } catch (e) { /* ignore */ } };

  function bindSettings() {
    $("conf").value = cfg.conf; $("confVal").textContent = Number(cfg.conf).toFixed(2);
    for (const [id, key] of [["win", "win"], ["hits", "hits"], ["warmup", "warmup"],
         ["cooldown", "cooldown"], ["interval", "interval"], ["idle", "idle"]]) {
      $(id).value = cfg[key];
      $(id).addEventListener("change", () => {
        const v = parseFloat($(id).value);
        if (!isNaN(v)) { cfg[key] = v; saveCfg(); }
      });
    }
    $("conf").addEventListener("input", () => {
      cfg.conf = parseFloat($("conf").value); $("confVal").textContent = cfg.conf.toFixed(2); saveCfg();
    });
    for (let i = 0; i < 3; i++) {
      const el = $("cls" + i);
      el.checked = cfg.cls.includes(i);
      el.addEventListener("change", () => {
        cfg.cls = [0, 1, 2].filter((k) => $("cls" + k).checked); saveCfg();
      });
    }
    $("tgToken").value = cfg.tgToken; $("tgChat").value = cfg.tgChat;
    $("tgToken").addEventListener("change", () => { cfg.tgToken = $("tgToken").value.trim(); saveCfg(); });
    $("tgChat").addEventListener("change", () => { cfg.tgChat = $("tgChat").value.trim(); saveCfg(); });
  }

  // ---------- вкладки ----------
  document.querySelectorAll("nav button").forEach((b) => b.addEventListener("click", () => {
    document.querySelectorAll("nav button").forEach((x) => x.classList.toggle("active", x === b));
    for (const t of ["monitor", "history", "settings"]) $("tab-" + t).hidden = (t !== b.dataset.tab);
    if (b.dataset.tab === "history") renderHistory();
  }));

  // ---------- вспомогательное ----------
  function setStatus(text, color) { const s = $("status"); s.textContent = text; s.className = "status " + color; }
  function setChip(text, ok) { const c = $("modelState"); c.textContent = text; c.classList.toggle("ok", !!ok); }

  let audioCtx = null;
  function unlockAudio() {
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === "suspended") audioCtx.resume();
    } catch (e) { /* ignore */ }
  }
  function beep() {
    if (!audioCtx) return;
    try {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.type = "square"; o.frequency.value = 880; g.gain.value = 0.25;
      o.connect(g); g.connect(audioCtx.destination);
      o.start(); o.stop(audioCtx.currentTime + 0.25);
    } catch (e) { /* ignore */ }
  }

  let wakeLock = null;
  async function keepAwake() {
    try { if ("wakeLock" in navigator) wakeLock = await navigator.wakeLock.request("screen"); } catch (e) { /* ignore */ }
  }
  document.addEventListener("visibilitychange", () => { if (S && document.visibilityState === "visible") keepAwake(); });

  // ---------- модель ----------
  let session = null, inputName = null;
  async function loadModel() {
    if (session) return;
    setChip("загрузка модели…", false);
    setStatus("Загружаю нейросеть (один раз, до минуты)…", "blue");
    ort.env.wasm.wasmPaths = ORT_CDN;
    ort.env.wasm.numThreads = 1;
    const opts = { executionProviders: ["wasm"], graphOptimizationLevel: "all" };
    try {
      ort.env.wasm.proxy = true;               // считаем в отдельном потоке, интерфейс не тормозит
      session = await ort.InferenceSession.create(MODEL_URL, opts);
    } catch (e1) {
      console.warn("proxy-режим не удался, пробую без него", e1);
      ort.env.wasm.proxy = false;
      session = await ort.InferenceSession.create(MODEL_URL, opts);
    }
    inputName = session.inputNames[0];
    setChip("модель готова", true);
  }

  // ---------- состояние сеанса ----------
  let S = null;
  const cv = $("view"), ctx = cv.getContext("2d");
  const video = $("video");
  const lb = document.createElement("canvas"); lb.width = lb.height = SIZE;
  const lbCtx = lb.getContext("2d", { willReadFrequently: true });
  const small = document.createElement("canvas"); small.width = 64; small.height = 48;
  const smallCtx = small.getContext("2d", { willReadFrequently: true });

  async function start(mode, file) {
    if (S) stop("Остановлено.");
    unlockAudio();
    $("btnCamera").disabled = true;
    try {
      await loadModel();
    } catch (e) {
      console.error(e);
      setStatus("Не удалось загрузить model.onnx. Проверь, что файл лежит рядом с index.html.", "red");
      setChip("ошибка модели", false);
      $("btnCamera").disabled = false;
      return;
    }

    let stream = null;
    try {
      if (mode === "camera") {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
          audio: false });
        video.srcObject = stream;
        video.loop = false;
      } else {
        video.srcObject = null;
        video.src = URL.createObjectURL(file);
      }
      await video.play();
      if (!video.videoWidth) await new Promise((r) => video.addEventListener("loadedmetadata", r, { once: true }));
    } catch (e) {
      console.error(e);
      setStatus(mode === "camera"
        ? "Нет доступа к камере. Разреши камеру для этого сайта в настройках браузера."
        : "Не удалось открыть видео.", "red");
      $("btnCamera").disabled = false;
      return;
    }

    const vw = video.videoWidth, vh = video.videoHeight;
    cv.width = Math.min(vw, 720); cv.height = Math.round(cv.width * vh / vw);
    $("placeholder").hidden = true;

    const classes = cfg.cls.length ? cfg.cls : [0];
    const win = Math.max(3, Math.round(cfg.win));
    S = {
      mode, stream, srcW: vw, srcH: vh, t0: performance.now(), busy: false, lastCheck: 0,
      lastBoxes: [], checks: 0, alarms: 0, raf: 0,
      rule: new SW.AlertRule({ window: win, hits: Math.min(Math.round(cfg.hits), win), conf: cfg.conf,
                               warmup: cfg.warmup, cooldown: cfg.cooldown, classes }),
      done: cfg.idle > 0 ? new SW.DoneDetector({ idleSec: cfg.idle }) : null,
    };
    $("detTable").querySelector("tbody").innerHTML = "";
    $("detEmpty").hidden = false;
    $("btnStop").disabled = false;
    updateInfo();
    setStatus("Идёт проверка…", "green");
    video.onended = () => stop("Видео закончилось.");
    keepAwake();
    S.raf = requestAnimationFrame(frameLoop);
  }

  function stop(msg) {
    if (!S) return;
    cancelAnimationFrame(S.raf);
    if (S.stream) S.stream.getTracks().forEach((t) => t.stop());
    video.pause(); video.onended = null; video.removeAttribute("src"); video.srcObject = null;
    S = null;
    try { if (wakeLock) wakeLock.release(); } catch (e) { /* ignore */ }
    $("btnStop").disabled = true; $("btnCamera").disabled = false;
    setStatus(msg || "Остановлено.", "blue");
  }

  const nowT = () => (S.mode === "camera" ? (performance.now() - S.t0) / 1000 : video.currentTime);

  function frameLoop() {
    if (!S) return;
    draw();
    const ms = performance.now();
    if (!S.busy && video.readyState >= 2 && ms - S.lastCheck >= cfg.interval * 1000) {
      S.busy = true; S.lastCheck = ms;
      runCheck().catch((e) => { console.error(e); setStatus("Ошибка анализа: " + e.message, "red"); })
        .finally(() => { if (S) S.busy = false; });
    }
    S.raf = requestAnimationFrame(frameLoop);
  }

  function draw() {
    ctx.drawImage(video, 0, 0, cv.width, cv.height);
    const sx = cv.width / S.srcW, sy = cv.height / S.srcH;
    ctx.lineWidth = Math.max(2, cv.width / 200);
    ctx.font = `bold ${Math.max(14, Math.round(cv.width / 30))}px sans-serif`;
    for (const d of S.lastBoxes) {
      const x = d.x1 * sx, y = d.y1 * sy, w = (d.x2 - d.x1) * sx, h = (d.y2 - d.y1) * sy;
      ctx.strokeStyle = "#ef4444"; ctx.strokeRect(x, y, w, h);
      const label = `${SW.NAMES[d.cls] || d.cls} ${d.score.toFixed(2)}`;
      const tw = ctx.measureText(label).width + 8, th = parseInt(ctx.font, 10) + 6;
      ctx.fillStyle = "#ef4444"; ctx.fillRect(x, Math.max(0, y - th), tw, th);
      ctx.fillStyle = "#fff"; ctx.fillText(label, x + 4, Math.max(th - 6, y - 6));
    }
  }

  async function runCheck() {
    const t = nowT();
    const p = SW.letterboxParams(S.srcW, S.srcH, SIZE);
    lbCtx.fillStyle = "rgb(114,114,114)"; lbCtx.fillRect(0, 0, SIZE, SIZE);
    lbCtx.drawImage(video, 0, 0, S.srcW, S.srcH, p.padX, p.padY, p.newW, p.newH);
    const px = lbCtx.getImageData(0, 0, SIZE, SIZE).data;
    const A = SIZE * SIZE, f = new Float32Array(3 * A);
    for (let i = 0, j = 0; i < A; i++, j += 4) {
      f[i] = px[j] / 255; f[A + i] = px[j + 1] / 255; f[2 * A + i] = px[j + 2] / 255;
    }
    let gray = null;
    if (S.done) {
      smallCtx.drawImage(video, 0, 0, 64, 48);
      const g = smallCtx.getImageData(0, 0, 64, 48).data;
      gray = new Uint8Array(64 * 48);
      for (let i = 0; i < gray.length; i++) gray[i] = (g[4 * i] * 299 + g[4 * i + 1] * 587 + g[4 * i + 2] * 114) / 1000;
    }

    const out = await session.run({ [inputName]: new ort.Tensor("float32", f, [1, 3, SIZE, SIZE]) });
    if (!S) return;
    const o = out[session.outputNames[0]];
    const dets = SW.nms(SW.decode(o.data, o.dims, cfg.conf, SIZE), 0.45)
      .map((d) => SW.unletterbox(d, p, S.srcW, S.srcH));
    S.lastBoxes = dets;
    S.checks++;

    const r = S.rule.update(t, dets);
    if (r.best) {
      addDetRow(t, r.best);
      setStatus(`Брак обнаружен: ${SW.NAMES[r.best.cls]}, время ${SW.fmtTime(t)}`, "red");
    } else {
      setStatus("Брака нет", "green");
    }
    if (r.alarm) { S.alarms++; triggerAlarm(r.alarm, false); }
    if (S.done && gray && S.done.update(gray, t)) onDone(t);
    updateInfo();
  }

  function updateInfo() {
    const m = S && S.done ? (S.done.motion * 100).toFixed(2) + "%" : "выкл.";
    $("info").textContent = `Проверок: ${S ? S.checks : 0} · Тревог: ${S ? S.alarms : 0} · Движение: ${S ? m : "—"}`;
  }

  function addDetRow(t, d) {
    $("detEmpty").hidden = true;
    const tb = $("detTable").querySelector("tbody");
    const tr = document.createElement("tr");
    const clock = new Date().toLocaleTimeString("ru-RU");
    for (const v of [SW.fmtTime(t), clock, SW.NAMES[d.cls], d.score.toFixed(2)]) {
      const td = document.createElement("td"); td.textContent = v; tr.appendChild(td);
    }
    tb.insertBefore(tr, tb.firstChild);
    while (tb.children.length > 10) tb.removeChild(tb.lastChild);
  }

  // ---------- тревога ----------
  let alarmTimer = null, alarmAutoOff = null;
  function triggerAlarm(a, isTest) {
    const name = SW.NAMES[a.cls] || "брак";
    let full = "", thumbUrl = "";
    if (S) {
      full = cv.toDataURL("image/jpeg", 0.8);
      const th = document.createElement("canvas"); th.width = 320; th.height = Math.round(320 * cv.height / cv.width);
      th.getContext("2d").drawImage(cv, 0, 0, th.width, th.height);
      thumbUrl = th.toDataURL("image/jpeg", 0.6);
    }
    $("alarmText").textContent = isTest
      ? "Проверка сигнала"
      : `Обнаружен брак: ${name}. Время ${SW.fmtTime(a.t)}, уверенность ${a.score.toFixed(2)}`;
    $("alarmImg").hidden = !full; if (full) $("alarmImg").src = full;
    $("alarm").hidden = false;
    if (alarmTimer) clearInterval(alarmTimer);
    beep(); alarmTimer = setInterval(beep, 700);
    if (alarmAutoOff) clearTimeout(alarmAutoOff);
    alarmAutoOff = setTimeout(dismissAlarm, 20000);   // сам закроется через 20 секунд
    try { if (navigator.vibrate) navigator.vibrate([400, 200, 400, 200, 400]); } catch (e) { /* ignore */ }

    if (!isTest) {
      addHistory({ t: SW.fmtTime(a.t), clock: new Date().toLocaleString("ru-RU"), cls: name,
                   score: a.score, img: thumbUrl });
      cv.toBlob((blob) => sendTelegram(
        `⚠️ Обнаружен брак: ${name}. Проверь печать.\nВремя: ${SW.fmtTime(a.t)}, уверенность ${a.score.toFixed(2)}`, blob),
        "image/jpeg", 0.8);
    }
  }
  function dismissAlarm() {
    $("alarm").hidden = true;
    if (alarmTimer) { clearInterval(alarmTimer); alarmTimer = null; }
    if (alarmAutoOff) { clearTimeout(alarmAutoOff); alarmAutoOff = null; }
    try { if (navigator.vibrate) navigator.vibrate(0); } catch (e) { /* ignore */ }
  }
  // закрыть можно: кнопкой, крестиком, касанием в любом месте экрана тревоги или клавишей Esc
  $("alarm").addEventListener("click", dismissAlarm);
  $("btnAlarmOk").addEventListener("click", (e) => { e.stopPropagation(); dismissAlarm(); });
  $("btnAlarmX").addEventListener("click", (e) => { e.stopPropagation(); dismissAlarm(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("alarm").hidden) dismissAlarm(); });
  $("btnTestAlarm").addEventListener("click", () => { unlockAudio(); triggerAlarm({ cls: 0, score: 0.9, t: 0 }, true); });

  function onDone(t) {
    setStatus(`Печать, похоже, завершена (время ${SW.fmtTime(t)})`, "yellow");
    beep(); setTimeout(beep, 300);
    try { if (navigator.vibrate) navigator.vibrate([200, 100, 200]); } catch (e) { /* ignore */ }
    cv.toBlob((blob) => sendTelegram(
      `✅ Печать, похоже, завершена или остановилась: в кадре нет движения уже ${SW.fmtTime(cfg.idle)}.\nВремя: ${SW.fmtTime(t)}`, blob),
      "image/jpeg", 0.8);
  }

  async function sendTelegram(text, blob) {
    if (!cfg.tgToken || !cfg.tgChat) return;
    const base = `https://api.telegram.org/bot${cfg.tgToken}`;
    try {
      if (blob) {
        const fd = new FormData();
        fd.append("chat_id", cfg.tgChat); fd.append("caption", text); fd.append("photo", blob, "alarm.jpg");
        await fetch(base + "/sendPhoto", { method: "POST", body: fd });
      } else {
        await fetch(base + "/sendMessage", { method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ chat_id: cfg.tgChat, text }) });
      }
    } catch (e) { console.warn("Telegram не отправился", e); }
  }

  // ---------- история ----------
  let history = [];
  try { history = JSON.parse(localStorage.getItem("sw_history") || "[]"); } catch (e) { history = []; }
  function saveHistory() {
    for (const keep of [30, 10, 3]) {
      try { localStorage.setItem("sw_history", JSON.stringify(history.slice(0, keep))); return; }
      catch (e) { /* переполнено: оставляем меньше */ }
    }
  }
  function addHistory(item) { history.unshift(item); history = history.slice(0, 30); saveHistory(); updateBadge(); }
  function updateBadge() { const b = $("histBadge"); b.hidden = history.length === 0; b.textContent = history.length; }
  function renderHistory() {
    const box = $("histList"); box.innerHTML = "";
    $("histEmpty").hidden = history.length > 0;
    for (const h of history) {
      const row = document.createElement("div"); row.className = "hist";
      if (h.img) { const im = document.createElement("img"); im.src = h.img; row.appendChild(im); }
      const info = document.createElement("div");
      const t = document.createElement("div"); t.className = "t"; t.textContent = `${h.cls}, время ${h.t}`;
      const s = document.createElement("div"); s.className = "s";
      s.textContent = `${h.clock} · уверенность ${Number(h.score).toFixed(2)}`;
      info.appendChild(t); info.appendChild(s); row.appendChild(info); box.appendChild(row);
    }
  }
  $("btnClearHist").addEventListener("click", () => {
    if (confirm("Очистить историю тревог?")) { history = []; saveHistory(); updateBadge(); renderHistory(); }
  });

  // ---------- кнопки ----------
  $("btnCamera").addEventListener("click", () => start("camera"));
  $("fileVideo").addEventListener("change", (e) => {
    const f = e.target.files && e.target.files[0];
    if (f) start("file", f);
    e.target.value = "";
  });
  $("btnStop").addEventListener("click", () => stop("Остановлено."));

  bindSettings(); updateBadge();
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
})();
