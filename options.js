/* CLIPER — страница настроек: всё читается и пишется в chrome.storage.sync, ключ = id элемента. */
(() => {
  'use strict';

  const api = globalThis.browser || globalThis.chrome;
  const $ = (id) => document.getElementById(id);
  const i18n = window.CliperI18n;
  const t = (text, values) => i18n.t(text, values);

  const CHECKBOXES = ['keep_history', 'show_preview', 'skip_duplicates', 'skip_overlays', 'bake_poses',
    'glb_compact', 'export_camera', 'should_download_zip', 'do_model_view_matrix', 'center_model', 'compute_normals',
    'unflip_textures', 'weld_vertices', 'export_vertex_colors', 'is_debug_mode'];
  const SELECTS = ['language', 'export_format', 'export_layout', 'default_texture_res'];
  const TEXTS = ['extra_position_names', 'extra_normal_names', 'extra_uv_names', 'extra_texture_names', 'extra_matrix_names'];
  const HOTKEYS = { capture_hotkey: 'hotkey-record', pick_hotkey: 'pick-hotkey-record' };

  const hotkeys = { capture_hotkey: CLIPER_DEFAULTS.capture_hotkey, pick_hotkey: CLIPER_DEFAULTS.pick_hotkey };
  let recording = null;
  let savedTimer = 0;

  function flashSaved() {
    $('saved').classList.add('visible');
    clearTimeout(savedTimer);
    savedTimer = setTimeout(() => $('saved').classList.remove('visible'), 1200);
  }

  function save(values) {
    return api.storage.sync.set(values).then(flashSaved, () => {});
  }

  function renderHotkeys() {
    for (const [setting, id] of Object.entries(HOTKEYS)) {
      const button = $(id);
      button.classList.toggle('recording', recording === setting);
      button.textContent = recording === setting ? t('Press a key… (Esc to cancel)') : t(CliperHotkey.label(hotkeys[setting]));
      $(setting).value = hotkeys[setting] || '';
    }
  }

  function fill(items) {
    for (const id of CHECKBOXES) $(id).checked = !!items[id];
    for (const id of SELECTS) {
      $(id).value = items[id];
      if ($(id).value !== items[id]) $(id).value = CLIPER_DEFAULTS[id]; // сохранённое значение больше не предлагается
    }
    for (const id of TEXTS) $(id).value = items[id] || '';
    hotkeys.capture_hotkey = items.capture_hotkey;
    hotkeys.pick_hotkey = items.pick_hotkey;
    renderHotkeys();
  }

  function load() {
    return api.storage.sync.get(CLIPER_DEFAULTS).then(fill, () => fill(CLIPER_DEFAULTS));
  }

  function renderVersion() {
    $('version').textContent = 'v' + api.runtime.getManifest().version;
  }

  function applyLanguage(setting) {
    i18n.use(setting);
    i18n.translate(document);
    renderHotkeys();
    renderVersion();
  }

  for (const id of CHECKBOXES) $(id).addEventListener('change', () => save({ [id]: $(id).checked }));
  for (const id of SELECTS) $(id).addEventListener('change', () => save({ [id]: $(id).value }));
  $('language').addEventListener('change', () => applyLanguage($('language').value));

  for (const id of TEXTS) {
    let timer = 0;
    $(id).addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(() => save({ [id]: $(id).value.trim() }), 400);
    });
  }

  for (const button of document.querySelectorAll('.hotkey button')) {
    const setting = button.dataset.setting;
    button.addEventListener('click', () => {
      if (button.id.endsWith('-clear')) {
        recording = null;
        hotkeys[setting] = '';
        save({ [setting]: '' });
      } else {
        recording = recording === setting ? null : setting;
      }
      renderHotkeys();
    });
  }

  document.addEventListener('keydown', (event) => {
    if (!recording) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.code === 'Escape') {
      recording = null;
      renderHotkeys();
      return;
    }
    const combo = CliperHotkey.fromEvent(event);
    if (!combo) return; // модификаторы ещё не образуют сочетание
    const setting = recording;
    recording = null;
    hotkeys[setting] = combo;
    renderHotkeys();
    save({ [setting]: combo });
  }, true);

  $('reset').addEventListener('click', () => {
    api.storage.sync.clear()
      .then(() => api.storage.sync.set({ ...CLIPER_DEFAULTS }), () => {})
      .then(load)
      .then(flashSaved)
      .then(() => applyLanguage(CLIPER_DEFAULTS.language));
  });

  (async () => {
    await i18n.load();
    renderVersion();
    load();
  })();
})();
