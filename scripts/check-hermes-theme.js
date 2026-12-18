// Evaluate in Hermes with Model Studio open. Reads appearance only; sends no RPCs.
(() => {
  try {
  const dialog = document.querySelector('dialog.ms-studio-dialog[open]');
  if (!dialog) throw new Error('Open Model Studio in Hermes before checking its theme.');
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const rgba = color => {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 1, 1);
    return [...ctx.getImageData(0, 0, 1, 1).data];
  };
  const luminance = rgb => rgb.slice(0, 3).map(value => {
    const channel = value / 255;
    return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
  }).reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
  const checks = [];
  for (const element of [dialog, ...dialog.querySelectorAll('select, select option')]) {
    const style = getComputedStyle(element);
    const background = rgba(style.backgroundColor);
    const foreground = rgba(style.color);
    const a = luminance(background), b = luminance(foreground);
    const contrast = (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
    if (background[3] !== 255) throw new Error(`Translucent ${element.tagName} background: ${style.backgroundColor}`);
    if (!['light', 'dark'].includes(style.colorScheme)) throw new Error(`Ambiguous ${element.tagName} color scheme: ${style.colorScheme}`);
    if (contrast < 4.5) throw new Error(`Unreadable ${element.tagName} contrast: ${contrast.toFixed(2)}`);
    checks.push({ tag: element.tagName, background: style.backgroundColor, scheme: style.colorScheme, contrast: Number(contrast.toFixed(2)) });
  }
  return { ok: true, surface: 'Hermes', controls: checks.length, minimumContrast: Math.min(...checks.map(check => check.contrast)), styles: [...new Map(checks.map(check => [JSON.stringify(check), check])).values()] };
  } catch (error) { return { ok: false, error: error.message }; }
})()
