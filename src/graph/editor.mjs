// SPDX-License-Identifier: GPL-3.0-or-later
import { identityWarning, recordedMultiplier, seconds, validMultiplier } from './calibration.mjs';
import { recordedControls } from './recorded.mjs';
import { historyClient } from './api.mjs';
import { chart } from './chart.mjs';
import { rangeControls, percentage } from './range.mjs';

export function startEditor(root, view, done) {
  if (!view?.profile?.title || !view.target) return done();
  const $ = id => root.getElementById(id);
  const controller = new AbortController();
  const api = historyClient(controller.signal);
  const plot = chart($('canvas'), $('tooltip'));
  const range = rangeControls($, n => adjust(n, true), format);
  const loadOriginal = recordedControls($, originalChanged);
  const mobile = matchMedia('(max-width:760px)');
  const slider = $('slider');
  const records = new Map();
  let shot = null, selected = '', generation = 0, previewed = false;
  let offset = 0, listing = 0, lastDay = '', message = '';
  let filterName = view.profile.title;
  const value = () => Number(slider.value) / 1000;
  const defaultValue = () => validMultiplier(view.value) ? view.value : shot?.base;
  function format(n) { return validMultiplier(n) ? '×' + n.toFixed(3) : '—'; }
  const usableName = name => typeof name === 'string' && name.trim() ? name : '';
  const profileName = r => usableName(r?.workflow?.profile?.title);
  const title = r => profileName(r) || r.workflow?.name || 'Untitled shot';
  function stamp(r) {
    const date = new Date(seconds(r.timestamp) * 1000);
    if (!Number.isFinite(date.getTime())) return ['Unknown date', '—'];
    return [
      date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }),
      date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
    ];
  }
  function amounts(r) {
    const dose = r.annotations?.actualDoseWeight ?? r.workflow?.context?.targetDoseWeight;
    const yieldGrams = r.annotations?.actualYield;
    return [dose, yieldGrams].filter(n => Number.isFinite(n) && n > 0).map(n => +n.toFixed(1) + ' g').join(' → ');
  }
  function textNode(tag, text) {
    const el = document.createElement(tag);
    el.textContent = text;
    return el;
  }
  function append(r) {
    if (r?.id == null) return;
    const id = String(r.id);
    if (records.has(id)) return;
    const [day, time] = stamp(r);
    if (day !== lastDay) {
      const label = textNode('p', day);
      label.className = 'day';
      $('list').append(label);
      lastDay = day;
    }
    const row = document.createElement('button');
    row.className = 'row';
    row.setAttribute('aria-current', String(id === selected));
    const base = recordedMultiplier(r.workflow?.machine);
    const weight = amounts(r) || r.workflow?.context?.coffeeName || 'Espresso';
    if (filterName) {
      row.append(textNode('strong', time), textNode('b', base === null ? '' : format(base)), textNode('span', weight));
    } else {
      row.append(textNode('strong', title(r)), textNode('time', time), textNode('span', weight),
        textNode('small', base === null ? '' : format(base)));
    }
    row.onclick = () => select(id);
    records.set(id, row);
    $('list').append(row);
  }
  function showFilter() {
    $('filter').setAttribute('aria-pressed', String(!!filterName));
    $('filter').title = filterName ? 'Show all profiles' : 'Show shots for ' + view.profile.title;
    $('filterText').textContent = 'This profile only';
  }
  async function historyPage(first = false) {
    const ticket = ++listing;
    if (first) {
      offset = 0;
      lastDay = '';
      records.clear();
      $('list').replaceChildren();
      $('shots').scrollTop = 0;
    }
    $('more').hidden = true;
    $('retry').hidden = true;
    $('listStatus').textContent = 'Loading history…';
    try {
      const page = await api.list(offset, filterName);
      if (ticket !== listing || controller.signal.aborted) return;
      for (const record of page.items) {
        if (!filterName || profileName(record) === filterName) append(record);
      }
      offset += page.items.length;
      const more = page.items.length > 0 && offset < page.total;
      $('more').hidden = !more;
      $('listStatus').textContent = records.size ? '' : more ? 'No matches on this page.' :
        filterName ? 'No shots with this profile name.' : 'No shots in history.';
      if (!selected && records.size) select(records.keys().next().value);
      if (!records.size && !selected) empty(filterName || 'No saved shots', more ?
        'Load older shots to continue.' : filterName ?
        'No shots with this profile name. Clear the history filter to see all shots.' :
        'Record a shot with a scale, then reopen the graph.');
    } catch {
      if (ticket !== listing || controller.signal.aborted) return;
      $('listStatus').textContent = 'History unavailable.';
      $('retry').hidden = false;
      if (!selected) empty('History unavailable', 'Check the Decaid connection and retry.');
    }
  }

  function warning() {
    if (!shot) return '';
    const original = shot.baseSource === 'default' ? 'Original unknown. Using ×1.000 for the recorded shot.' :
      shot.baseSource === 'manual' ? 'Original entered manually: ' + format(shot.base) + '.' : '';
    return [original, identityWarning(shot, view)].filter(Boolean).join(' ');
  }

  function render() {
    const v = value();
    $('current').textContent = format(view?.value);
    $('recorded').textContent = format(shot?.base);
    const editable = shot && shot.baseSource !== 'recorded';
    $('recordedWarning').toggleAttribute('hidden', !editable);
    $('recordedControl').disabled = !editable;
    $('recordedControl').title = editable ? 'Edit original multiplier' : '';
    $('recordedControl').setAttribute('aria-label', 'Recorded ' + format(shot?.base) + (editable ?
      (shot.baseSource === 'manual' ? ', entered manually' : ', default') + '. Edit original multiplier' : ''));
    $('multiplier').textContent = shot ? format(v) : '—';
    $('delta').textContent = shot ? percentage(v, defaultValue()) : '';
    slider.style.setProperty('--pct', ((v - 0.35) / 1.65 * 100) + '%');
    slider.setAttribute('aria-valuetext', v.toFixed(3));
    slider.disabled = !shot;
    range.render(shot, v, defaultValue(), slider.disabled);
    $('reset').disabled = slider.disabled || v === defaultValue();
    $('minus').disabled = slider.disabled || v <= 0.35;
    $('plus').disabled = slider.disabled || v >= 2;
    $('use').disabled = !shot || !validMultiplier(v);
    $('use').textContent = shot ? 'Use ' + format(v) : 'Use value';
    const notice = [message, warning()].filter(Boolean).join(' ');
    $('status').className = notice ? 'warn' : '';
    $('status').textContent = notice || 'Returns the value to Manual without applying it.';
    plot(shot, v);
  }

  function originalChanged(persisted) {
    const preview = range.rebase(previewed);
    slider.value = Math.round(1000 * (preview ?? defaultValue()));
    previewed = preview !== undefined;
    message = persisted ? '' : 'Browser storage unavailable. This change lasts only while the editor is open.';
    render();
  }

  function empty(heading, detail) {
    $('title').textContent = heading;
    $('meta').textContent = '';
    $('empty').hidden = false;
    $('empty').textContent = detail;
    render();
  }
  async function select(id) {
    const ticket = ++generation;
    records.get(selected)?.setAttribute('aria-current', 'false');
    selected = id;
    records.get(id)?.setAttribute('aria-current', 'true');
    $('picker').setAttribute('aria-expanded', 'false');
    shot = null;
    message = '';
    empty('Loading shot…', 'Loading measurements…');
    try {
      const loaded = await api.shot(id);
      if (ticket !== generation || controller.signal.aborted) return;
      if (filterName && profileName(loaded.record) !== filterName) throw Error('This shot does not match the selected profile.');
      shot = loaded;
      loadOriginal(shot);
      previewed = false;
      slider.value = Math.round(1000 * defaultValue());
      $('empty').hidden = true;
      $('title').textContent = title(shot.record);
      $('meta').textContent = [...stamp(shot.record), shot.duration.toFixed(1) + ' s', amounts(shot.record)].filter(Boolean).join(' · ');
      render();
    } catch (error) {
      if (ticket !== generation || controller.signal.aborted) return;
      shot = null;
      empty('Shot unavailable', error.message);
    }
  }

  function adjust(n, isPreview = false) {
    if (!shot) return;
    previewed = isPreview;
    slider.value = n;
    message = '';
    render();
  }

  $('picker').onclick = () => {
    if (mobile.matches) $('picker').setAttribute('aria-expanded', String($('picker').getAttribute('aria-expanded') !== 'true'));
  };
  $('picker').tabIndex = mobile.matches ? 0 : -1;
  mobile.addEventListener('change', () => {
    $('picker').tabIndex = mobile.matches ? 0 : -1;
  }, { signal: controller.signal });
  $('filter').onclick = () => {
    filterName = filterName ? '' : view.profile.title;
    showFilter();
    ++generation;
    selected = message = '';
    shot = null;
    empty('Loading shots…', 'Loading history…');
    historyPage(true);
  };
  async function load() {
    $('filter').disabled = true;
    $('retry').hidden = true;
    empty(filterName, 'Loading history…');
    const allowed = await api.allowed();
    if (controller.signal.aborted) return;
    if (!allowed) {
      empty('Cannot verify Streamline', 'Open the editor from the active skin or retry from Shot history.');
      $('retry').hidden = false;
      return;
    }
    $('filter').disabled = false;
    $('retry').onclick = () => historyPage(offset === 0);
    historyPage(true);
  }
  $('retry').onclick = load;
  $('more').onclick = () => historyPage();
  slider.oninput = () => adjust(slider.value);
  $('minus').onclick = () => adjust(+slider.value - 1);
  $('plus').onclick = () => adjust(+slider.value + 1);
  $('reset').onclick = () => adjust(Math.round(defaultValue() * 1000));

  function finish(result) {
    if (controller.signal.aborted) return;
    controller.abort();
    done(result);
  }
  $('machine').textContent = view.target.model + ' · ' + view.target.serial;
  $('back').onclick = () => finish();
  $('use').onclick = () => {
    if (shot && validMultiplier(value())) finish({ value: value(), warning: warning() });
  };
  root.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !$('originalDialog').open) finish();
  });
  showFilter();
  load();
  $('back').focus();
}
