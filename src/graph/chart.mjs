// SPDX-License-Identifier: GPL-3.0-or-later
import { preview } from './calibration.mjs';

export function chart(canvas, tooltip) {
  const ctx = canvas.getContext('2d');
  let shot, value, cursor, area, frame;
  const color = key => getComputedStyle(canvas).getPropertyValue('--' + key).trim();
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(draw);
  };

  function draw() {
    frame = null;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.round(w * ratio);
    canvas.height = Math.round(h * ratio);
    tooltip.hidden = true;
    if (!shot || w < 90 || h < 60) return;
    ctx.scale(ratio, ratio);
    const { flow, scale, duration, base } = shot;
    const adjusted = preview(flow, base, value);
    const style = getComputedStyle(canvas);
    const inset = key => parseFloat(style.getPropertyValue('--' + key));
    const left = inset('left'), right = w - inset('right'), top = inset('top'), bottom = h - inset('bottom');
    area = { left, right };
    let peak = 1, low = 0;
    for (const data of [flow, scale, adjusted]) {
      for (const [, v] of data) {
        peak = Math.max(peak, v);
        low = Math.min(low, v);
      }
    }
    const step = (size, count) => {
      const rough = size / count;
      const magnitude = 10 ** Math.floor(Math.log10(rough));
      return [1, 2, 2.5, 5, 10].find(n => n * magnitude >= rough) * magnitude;
    };
    const dy = step(peak - low, Math.max(3, Math.floor((bottom - top) / 26)));
    const dx = step(duration, Math.max(3, Math.floor((right - left) / 64)));
    const min = Math.floor(low / dy) * dy, max = Math.ceil(peak / dy) * dy;
    const x = t => left + t / duration * (right - left);
    const y = v => bottom - (v - min) / (max - min) * (bottom - top);
    ctx.font = '13px Inter, system-ui, sans-serif';
    ctx.fillStyle = color('muted');
    ctx.strokeStyle = color('grid');
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.textAlign = 'right';
    for (let v = min; v <= max + dy / 10; v += dy) {
      ctx.fillText(String(+v.toFixed(2)), left - 8, y(v) + 4);
      ctx.moveTo(left, y(v)); ctx.lineTo(right, y(v));
    }
    ctx.textAlign = 'center';
    for (let t = 0; t <= duration; t += dx) {
      ctx.fillText(+t.toFixed(2) + 's', x(t), bottom + 20);
      ctx.moveTo(x(t), top); ctx.lineTo(x(t), bottom);
    }
    ctx.stroke();

    function line(data, key, dashed = false) {
      ctx.strokeStyle = color(key);
      ctx.lineWidth = dashed ? 1.8 : 2.6;
      ctx.lineJoin = 'round';
      ctx.setLineDash(dashed ? [5, 5] : []);
      ctx.beginPath();
      let previous = -Infinity;
      for (const [t, v] of data) {
        if (t - previous > 1) ctx.moveTo(x(t), y(v));
        else ctx.lineTo(x(t), y(v));
        previous = t;
      }
      ctx.stroke();
    }
    if (value !== base) line(flow, 'original', true);
    line(adjusted, 'accent');
    line(scale, 'scale');
    if (cursor == null) return;
    ctx.strokeStyle = color('muted');
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x(cursor), top); ctx.lineTo(x(cursor), bottom); ctx.stroke();
    function reading(data, key) {
      const nearest = data.reduce((a, b) => Math.abs(a[0] - cursor) < Math.abs(b[0] - cursor) ? a : b);
      if (Math.abs(nearest[0] - cursor) > 0.5) return '—';
      ctx.fillStyle = color(key);
      ctx.beginPath();
      ctx.arc(x(nearest[0]), y(nearest[1]), 4, 0, Math.PI * 2);
      ctx.fill();
      return nearest[1].toFixed(2);
    }
    tooltip.textContent = [
      cursor.toFixed(1) + ' s',
      'Machine   ' + reading(adjusted, 'accent'),
      'Weight    ' + reading(scale, 'scale'),
      'Original  ' + reading(flow, 'original')
    ].join('\n');
    tooltip.hidden = false;
    const width = tooltip.offsetWidth;
    const pos = x(cursor) + width + 15 < w ? x(cursor) + 12 : x(cursor) - width - 12;
    tooltip.style.left = Math.max(0, pos) + 'px';
  }

  function inspect(t) {
    cursor = t == null ? null : Math.max(0, Math.min(shot.duration, t));
    schedule();
  }
  function move(event) {
    if (!shot || !area) return;
    const px = event.clientX - canvas.getBoundingClientRect().left;
    inspect(shot.duration * (px - area.left) / (area.right - area.left));
  }
  canvas.onpointermove = canvas.onpointerdown = move;
  canvas.onpointerleave = e => { if (e.pointerType === 'mouse') inspect(null); };
  canvas.onblur = () => inspect(null);
  canvas.onkeydown = e => {
    if (!shot) return;
    if (e.key === 'Escape') inspect(null);
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      inspect((cursor ?? 0) + (e.key === 'ArrowRight' ? 0.1 : -0.1));
    }
  };
  new ResizeObserver(schedule).observe(canvas);
  return (data, multiplier) => {
    if (shot !== data) cursor = null;
    shot = data;
    value = multiplier;
    schedule();
  };
}
