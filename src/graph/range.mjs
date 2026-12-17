// SPDX-License-Identifier: GPL-3.0-or-later
import { analyzeShot } from './interval.mjs';

export function percentage(value, current) {
  const change = (value / current - 1) * 100;
  return change ? (change > 0 ? '+' : '') + change.toFixed(1) + '%' : '';
}

export function rangeControls($, previewValue, format) {
  const overlay = $('selection');
  const edges = ['start', 'end'];
  let shot, model, range, result, editing, drag, locked, current, selected;
  function spaceHandles() {
    if (range) overlay.classList.toggle('narrow', (range.end - range.start) * overlay.clientWidth / shot.duration < 44);
  }
  new ResizeObserver(spaceHandles).observe(overlay);

  function chooseRange(next) {
    range = next;
    result = range ? model.evaluate(range) : { error: model.error || 'No stable interval found.' };
    display();
  }
  function display() {
    const canEdit = !!model.evaluate && shot.duration >= 2.5;
    $('rangeTools').hidden = !canEdit;
    overlay.hidden = $('times').hidden = !range;
    $('selectRange').hidden = !!range;
    $('autoRange').hidden = !model.auto;
    $('nudge').hidden = !editing;
    if (range) {
      const percent = t => t / shot.duration * 100 + '%';
      overlay.style.setProperty('--from', percent(range.start));
      overlay.style.setProperty('--to', percent(range.end));
      spaceHandles();
      const length = range.end - range.start;
      $('length').textContent = '· ' + length.toFixed(1) + ' s';
      for (const edge of edges) {
        const time = range[edge].toFixed(1) + ' s';
        const label = 'Adjust range ' + edge + ', ' + time;
        const button = $(edge + 'Time');
        button.textContent = time;
        button.setAttribute('aria-label', label);
        button.setAttribute('aria-expanded', String(editing === edge));
        $(edge + 'Handle').setAttribute('aria-label', label);
      }
      if (editing) {
        $('boundary').textContent = editing === 'start' ? 'Start' : 'End';
        $('earlier').disabled = moveTo(editing, -0.5) === range[editing];
        $('later').disabled = moveTo(editing, 0.5) === range[editing];
      }
    }
    const suggested = result.value;
    $('suggested').textContent = format(suggested);
    $('suggestedDelta').textContent = suggested ? percentage(suggested, current) : '';
    $('suggestedMark').hidden = !suggested || suggested === selected;
    if (suggested) {
      const position = (suggested - 0.35) / 1.65;
      $('suggestedMark').style.left = 'calc(12px + (100% - 24px) * ' + position + ')';
    }
    $('preview').disabled = locked || !suggested || suggested === selected;
    $('preview').textContent = suggested && suggested === selected ? 'Selected' : 'Preview';
    $('rangeMessage').textContent = result.error || (result.earlier ? 'Using an earlier extraction stage.' : '');
    $('rangeMessage').classList.toggle('caution', !!result.error);
  }

  // Snap relative to the stage's grid, not the whole second on the time axis.
  function moveTo(edge, delta) {
    const min = edge === 'start' ? 0 : range.start + 2.5;
    const max = edge === 'start' ? range.end - 2.5 : shot.duration;
    const t = range[edge];
    const steps = Math.max(Math.ceil((min - t) * 2 - 1e-6),
      Math.min(Math.floor((max - t) * 2 + 1e-6), Math.round(delta * 2)));
    return t + steps / 2;
  }
  function moveEdge(edge, delta) {
    if (locked || !range || !edge) return;
    const next = moveTo(edge, delta);
    if (next !== range[edge]) chooseRange({ ...range, [edge]: next });
  }
  function edit(edge) {
    if (!range || locked) return;
    editing = editing === edge ? null : edge;
    display();
  }
  for (const edge of edges) {
    const handle = $(edge + 'Handle');
    $(edge + 'Time').onclick = () => edit(edge);
    handle.onpointerdown = e => {
      if (locked || !range || !e.isPrimary || e.button !== 0) return;
      handle.setPointerCapture(e.pointerId);
      drag = { id: e.pointerId, x: e.clientX, time: range[edge], moved: false };
      $('tooltip').hidden = true;
    };
    handle.onpointermove = e => {
      if (!drag || drag.id !== e.pointerId || locked) return;
      const dx = e.clientX - drag.x;
      if (!drag.moved && Math.abs(dx) < 3) return;
      drag.moved = true;
      const time = drag.time + dx * shot.duration / overlay.clientWidth;
      moveEdge(edge, time - range[edge]);
    };
    handle.onpointerup = e => {
      if (drag?.id !== e.pointerId) return;
      if (!drag.moved) edit(edge);
      drag = null;
    };
    handle.onlostpointercapture = e => { if (drag?.id === e.pointerId) drag = null; };
    handle.onclick = e => { if (e.detail === 0) edit(edge); };
    handle.onkeydown = e => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      moveEdge(edge, e.key === 'ArrowLeft' ? -0.5 : 0.5);
    };
  }
  $('earlier').onclick = () => moveEdge(editing, -0.5);
  $('later').onclick = () => moveEdge(editing, 0.5);
  $('done').onclick = () => {
    $(editing + 'Time').focus();
    edit(null);
  };
  $('autoRange').onclick = () => {
    editing = null;
    chooseRange(model.auto);
  };
  $('selectRange').onclick = () => {
    editing = 'start';
    chooseRange(model.manual);
  };
  // Only this explicit action transfers the estimate to the manual controls.
  $('preview').onclick = () => {
    if (!locked && result?.value) previewValue(Math.round(result.value * 1000));
  };
  function render(data, value, baseline, disabled) {
    current = baseline;
    selected = value;
    locked = disabled;
    overlay.inert = $('rangeTools').inert = disabled;
    $('suggestion').hidden = !data;
    if (disabled || data !== shot) drag = null;
    if (!data) {
      shot = model = range = result = null;
      overlay.hidden = $('rangeTools').hidden = $('suggestedMark').hidden = true;
      $('preview').disabled = true;
      return;
    }
    if (data !== shot) {
      shot = data;
      editing = null;
      model = analyzeShot(shot);
      chooseRange(model.auto);
    } else display();
  }
  function rebase(previewed) {
    // Keep the user's time window. Recalculate an active preview at the new base.
    const previewing = previewed && result.value === selected;
    chooseRange(range);
    return previewing ? result.value : undefined;
  }
  return { render, rebase };
}
