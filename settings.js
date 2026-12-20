/* Общие для content/popup/options/history значения по умолчанию и работа с хоткеями.
   Ключи хранятся в chrome.storage.sync — имена совпадают с движком захвата. */
(() => {
  'use strict';

  const CLIPER_DEFAULTS = Object.freeze({
    language: 'auto',
    keep_history: true,
    /* манифест не может предлагать эти клавиши: suggested_key требует Ctrl/Alt,
       поэтому перехват делает content.js через CliperHotkey.matches. */
    capture_hotkey: 'Insert',
    pick_hotkey: 'Shift+Insert',
    show_preview: true,
    skip_duplicates: true,
    skip_overlays: true,
    bake_poses: true,
    export_format: 'glb',
    glb_compact: false,
    export_camera: true,
    should_download_zip: true,
    export_layout: 'separate',
    do_model_view_matrix: true,
    center_model: true,
    compute_normals: true,
    unflip_textures: true,
    weld_vertices: true,
    export_vertex_colors: true,
    default_texture_res: '4096x4096',
    is_debug_mode: false,
    extra_position_names: '',
    extra_normal_names: '',
    extra_uv_names: '',
    extra_texture_names: '',
    extra_matrix_names: ''
  });

  const CliperHotkey = {
    MODIFIERS: ['Ctrl', 'Alt', 'Shift', 'Meta'],
    MODIFIER_CODES: new Set([
      'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight',
      'ShiftLeft', 'ShiftRight', 'MetaLeft', 'MetaRight', 'OSLeft', 'OSRight'
    ]),

    /* 'Shift+Insert' из keydown; null для голого модификатора. */
    fromEvent(event) {
      if (!event || !event.code || this.MODIFIER_CODES.has(event.code)) return null;
      const parts = [];
      if (event.ctrlKey) parts.push('Ctrl');
      if (event.altKey) parts.push('Alt');
      if (event.shiftKey) parts.push('Shift');
      if (event.metaKey) parts.push('Meta');
      parts.push(event.code);
      return parts.join('+');
    },

    matches(stored, event) {
      return !!stored && this.fromEvent(event) === stored;
    },

    hasModifier(stored) {
      return this.MODIFIERS.some((m) => String(stored || '').startsWith(m + '+'));
    },

    /* Человекочитаемая надпись; 'Not set' — ключ i18n, переводит вызывающая сторона. */
    label(stored) {
      if (!stored) return 'Not set';
      return String(stored).split('+').map((part) => part
        .replace(/^Key([A-Z])$/, '$1')
        .replace(/^Digit(\d)$/, '$1')
        .replace(/^Numpad(.+)$/, 'Num $1')
        .replace(/^Arrow(.+)$/, '$1 Arrow')
      ).join(' + ');
    }
  };

  globalThis.CLIPER_DEFAULTS = CLIPER_DEFAULTS;
  globalThis.CliperHotkey = CliperHotkey;
})();
