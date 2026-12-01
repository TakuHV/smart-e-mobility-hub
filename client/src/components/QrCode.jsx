import { useMemo } from 'react';
import { makeQr } from '../qr';

// A QR code drawn as SVG (black modules on white, with the 4-module quiet zone scanners need).
export default function QrCode({ text, size = 140, title }) {
  const modules = useMemo(() => makeQr(text), [text]);
  const n = modules.length, quiet = 4, total = n + quiet * 2;
  let path = '';
  modules.forEach((row, y) => row.forEach((dark, x) => { if (dark) path += `M${x + quiet} ${y + quiet}h1v1h-1z`; }));
  return <svg className="qr-code" width={size} height={size} viewBox={`0 0 ${total} ${total}`} shapeRendering="crispEdges" role="img" aria-label={title || text}>
    <rect width={total} height={total} fill="#fff"/>
    <path d={path} fill="#000"/>
  </svg>;
}
