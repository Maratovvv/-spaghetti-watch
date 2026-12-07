/* Spaghetti Watch: чистая логика (без DOM), её можно проверять в Node. */
(function (root) {
  "use strict";

  const NAMES = ["spaghetti", "stringing", "warping"];

  function fmtTime(sec) {
    sec = Math.floor(sec);
    return Math.floor(sec / 60) + ":" + String(sec % 60).padStart(2, "0");
  }

  /** Вписывание кадра w×h в квадрат size×size с серыми полями (letterbox). */
  function letterboxParams(w, h, size) {
    const scale = Math.min(size / w, size / h);
    const newW = w * scale, newH = h * scale;
    return { scale, newW, newH, padX: (size - newW) / 2, padY: (size - newH) / 2 };
  }

  /**
   * Разбор выхода YOLOv8: форма [1, 4+nc, N] или [1, N, 4+nc].
   * Рамки cx,cy,w,h — в пикселях (ONNX) или в долях 0..1 (TFLite): определяется само.
   * Возвращает рамки в системе координат квадрата size×size.
   */
  function decode(data, dims, conf, size) {
    let C, N, at;
    if (dims[1] < dims[2]) {           // [1, C, N]
      C = dims[1]; N = dims[2];
      at = (c, i) => data[c * N + i];
    } else {                           // [1, N, C]
      N = dims[1]; C = dims[2];
      at = (c, i) => data[i * C + c];
    }
    const nc = C - 4;
    const cands = [];
    let maxCoord = 0;
    for (let i = 0; i < N; i++) {
      let best = 0, bs = at(4, i);
      for (let c = 1; c < nc; c++) {
        const v = at(4 + c, i);
        if (v > bs) { bs = v; best = c; }
      }
      if (bs < conf) continue;
      const cx = at(0, i), cy = at(1, i), w = at(2, i), h = at(3, i);
      maxCoord = Math.max(maxCoord, cx, cy, w, h);
      cands.push({ cls: best, score: bs, cx, cy, w, h });
    }
    const k = (cands.length && maxCoord <= 1.5) ? size : 1; // доли -> пиксели
    return cands.map(d => ({
      cls: d.cls, score: d.score,
      x1: (d.cx - d.w / 2) * k, y1: (d.cy - d.h / 2) * k,
      x2: (d.cx + d.w / 2) * k, y2: (d.cy + d.h / 2) * k
    }));
  }

  function iou(a, b) {
    const ix = Math.max(0, Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1));
    const iy = Math.max(0, Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1));
    const inter = ix * iy;
    const u = (a.x2 - a.x1) * (a.y2 - a.y1) + (b.x2 - b.x1) * (b.y2 - b.y1) - inter;
    return u <= 0 ? 0 : inter / u;
  }

  /** Подавление дублей рамок отдельно по каждому классу. */
  function nms(dets, thr) {
    const res = [];
    const classes = new Set(dets.map(d => d.cls));
    for (const c of classes) {
      const list = dets.filter(d => d.cls === c).sort((a, b) => b.score - a.score);
      while (list.length) {
        const a = list.shift();
        res.push(a);
        for (let i = list.length - 1; i >= 0; i--) {
          if (iou(a, list[i]) > thr) list.splice(i, 1);
        }
      }
    }
    return res;
  }

  /** Из координат квадрата — обратно в координаты исходного кадра w×h. */
  function unletterbox(d, p, w, h) {
    const cl = (v, m) => Math.max(0, Math.min(m, v));
    return {
      cls: d.cls, score: d.score,
      x1: cl((d.x1 - p.padX) / p.scale, w), y1: cl((d.y1 - p.padY) / p.scale, h),
      x2: cl((d.x2 - p.padX) / p.scale, w), y2: cl((d.y2 - p.padY) / p.scale, h)
    };
  }

  /** Тревога, если в последних `window` проверках минимум `hits` с браком. */
  class AlertRule {
    constructor(o) {
      this.window = o.window; this.hits = o.hits; this.conf = o.conf;
      this.warmup = o.warmup; this.cooldown = o.cooldown;
      this.classes = new Set(o.classes);
      this.history = []; this.startT = null; this.lastAlarm = -Infinity;
    }
    /** Возвращает {best, hits, alarm} для одной проверки. */
    update(t, dets) {
      if (this.startT === null) this.startT = t;
      let best = null;
      for (const d of dets) {
        if (this.classes.has(d.cls) && d.score >= this.conf && (!best || d.score > best.score)) best = d;
      }
      this.history.push(best ? { cls: best.cls, score: best.score } : null);
      while (this.history.length > this.window) this.history.shift();
      const bad = this.history.filter(Boolean);
      let alarm = null;
      if (t - this.startT >= this.warmup && t - this.lastAlarm >= this.cooldown && bad.length >= this.hits) {
        const top = bad.reduce((a, b) => (b.score > a.score ? b : a));
        alarm = { t, cls: top.cls, score: top.score };
        this.lastAlarm = t;
        this.history = [];
      }
      return { best, hits: bad.length, alarm };
    }
  }

  /** «Печать готова»: было движение, затем idleSec секунд тишины. */
  class DoneDetector {
    constructor(o) {
      o = o || {};
      this.idleSec = o.idleSec ?? 120; this.activeSec = o.activeSec ?? 20;
      this.motionThr = o.motionThr ?? 0.002; this.pixelDelta = o.pixelDelta ?? 25;
      this.rearmSec = o.rearmSec ?? 60;
      this.state = "waiting"; this.motion = 0;
      this.prev = null; this.activeSince = null; this.quietSince = null; this.doneAt = 0;
    }
    /** gray: Uint8Array малого серого кадра. Возвращает true один раз при «готово». */
    update(gray, t) {
      const p = this.prev; this.prev = gray;
      if (!p || p.length !== gray.length) return false;
      let ch = 0;
      for (let i = 0; i < gray.length; i++) if (Math.abs(gray[i] - p[i]) > this.pixelDelta) ch++;
      this.motion = ch / gray.length;
      const moving = this.motion >= this.motionThr;
      if (this.state === "waiting") {
        if (moving) {
          if (this.activeSince === null) this.activeSince = t;
          if (t - this.activeSince >= this.activeSec) { this.state = "printing"; this.quietSince = null; }
        } else this.activeSince = null;
      } else if (this.state === "printing") {
        if (moving) this.quietSince = null;
        else {
          if (this.quietSince === null) this.quietSince = t;
          if (t - this.quietSince >= this.idleSec) { this.state = "done"; this.doneAt = t; return true; }
        }
      } else if (t - this.doneAt >= this.rearmSec) { this.state = "waiting"; this.activeSince = null; }
      return false;
    }
  }

  const api = { NAMES, fmtTime, letterboxParams, decode, nms, iou, unletterbox, AlertRule, DoneDetector };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.SW = api;
})(typeof self !== "undefined" ? self : this);
