// SPDX-License-Identifier: GPL-3.0-or-later
import { validMultiplier } from './calibration.mjs';

// Store only user overrides. Never replace calibration captured by Decaid.
export function recordedControls($, changed) {
  const button = $('recordedControl');
  const dialog = $('originalDialog');
  const input = $('original');
  const fallback = new Map();
  let shot;
  const key = () => 'graphical-flow-calibrator:original:shot:' + shot.record.id;
  function load(data) {
    shot = data;
    if (shot.baseSource === 'recorded') return;
    let value = fallback.get(key());
    if (value === undefined) {
      try { value = Number(localStorage.getItem(key())); } catch { /* Storage may be disabled in an overlay. */ }
    }
    if (validMultiplier(value)) {
      shot.base = value;
      shot.baseSource = 'manual';
    }
  }
  function save(value) {
    if (!dialog.open) return;
    const id = key();
    let persisted = true;
    try {
      if (value === null) localStorage.removeItem(id);
      else localStorage.setItem(id, value.toFixed(3));
      fallback.delete(id);
    } catch {
      fallback.set(id, value);
      persisted = false;
    }
    shot.base = value ?? 1;
    shot.baseSource = value === null ? 'default' : 'manual';
    dialog.close();
    changed(persisted);
  }
  function validate() {
    const text = input.value.trim().replace(',', '.');
    const n = Number(text);
    const valid = /^(?:\d+(?:\.\d{0,3})?|\.\d{1,3})$/.test(text) && validMultiplier(n);
    input.setAttribute('aria-invalid', String(!valid));
    $('originalError').textContent = valid ? '' : 'Enter 0.350–2.000 with up to 3 decimal places.';
    $('saveOriginal').disabled = !valid;
    $('decreaseOriginal').disabled = !valid || n <= 0.35;
    $('increaseOriginal').disabled = !valid || n >= 2;
    return valid ? n : null;
  }
  function step(delta) {
    const value = validate();
    if (value === null) return;
    input.value = (value + delta).toFixed(3);
    validate();
  }
  button.onclick = () => {
    input.value = shot.base.toFixed(3);
    validate();
    dialog.showModal();
    input.focus(); input.select();
  };
  input.oninput = validate;
  $('decreaseOriginal').onclick = () => step(-0.001);
  $('increaseOriginal').onclick = () => step(0.001);
  $('useDefault').onclick = () => save(null);
  $('cancelOriginal').onclick = () => dialog.close();
  $('originalForm').onsubmit = event => {
    event.preventDefault();
    const value = validate();
    if (value !== null) save(value);
  };
  return load;
}
