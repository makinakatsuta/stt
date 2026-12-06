// Restore display preferences before the page is painted, independently of audio.
(() => {
  const settings = [
    { id: 'select-contrast', key: 'stt_contrast', attribute: 'contrast', values: ['default', 'white-on-black', 'black-on-white', 'yellow-on-black'], fallback: 'default' },
    { id: 'select-text-size', key: 'stt_text_size', attribute: 'textSize', values: ['standard', 'large', 'extra-large', 'largest'], fallback: 'standard' },
  ];

  for (const setting of settings) {
    let value = setting.fallback;
    try {
      const saved = localStorage.getItem(setting.key);
      if (setting.values.includes(saved)) value = saved;
    } catch {
      // Preferences still work for this visit when storage is unavailable.
    }
    document.documentElement.dataset[setting.attribute] = value;
  }

  document.addEventListener('DOMContentLoaded', () => {
    // 閉じたプルダウンの値を折り返して見せる、見た目用の表示（aria-hidden）を option から作る。
    // 選択中の1件だけを CSS（:has と nth-child）で表示する。選択肢の文言は HTML の option だけに書けばよい。
    // data-contrast（本体の文字を透明にする条件）もこのスクリプトが付けるため、表示が空のまま文字が消えることはない。
    for (const control of document.querySelectorAll('.select-control')) {
      const select = control.querySelector('select');
      const mirror = control.querySelector('.select-value');
      if (!select || !mirror) continue;
      mirror.replaceChildren(...[...select.options].map(option => {
        const span = document.createElement('span');
        span.textContent = option.textContent;
        return span;
      }));
    }

    for (const setting of settings) {
      const select = document.getElementById(setting.id);
      if (!select) continue;
      select.value = document.documentElement.dataset[setting.attribute];
      select.addEventListener('change', () => {
        if (!setting.values.includes(select.value)) return;
        document.documentElement.dataset[setting.attribute] = select.value;
        try {
          localStorage.setItem(setting.key, select.value);
        } catch {
          // Applying the setting does not depend on saving it.
        }
      });
    }
  }, { once: true });
})();
