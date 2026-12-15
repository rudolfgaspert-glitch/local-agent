// QR-код локально, без сети: SVG-строка (чёрные модули на белом, тихая зона 4 модуля).
import qrcode from 'qrcode-generator';

export function qrSvg(text) {
  const qr = qrcode(0, 'M');
  qr.stringToBytes = qrcode.stringToBytesFuncs['UTF-8'];
  qr.addData(String(text));
  qr.make();
  const n = qr.getModuleCount();
  const margin = 4;
  const size = n + margin * 2;
  let path = '';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (qr.isDark(r, c)) path += 'M' + (c + margin) + ' ' + (r + margin) + 'h1v1h-1z';
    }
  }
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + size + ' ' + size + '" shape-rendering="crispEdges">'
    + '<rect width="' + size + '" height="' + size + '" fill="#fff"/>'
    + '<path d="' + path + '" fill="#000"/></svg>';
}
