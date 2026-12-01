import { useEffect, useRef, useState } from 'react';
import { BackHeader } from './ui';
import { useClockState } from '../clock';

/*
 * "Scan this QR Code to confirm": the student proves that they are at the vehicle, slot or charger.
 * A phone with Chrome on Android can scan for real (camera + the browser's BarcodeDetector). Every device also has a
 * "Simulate scan (demo only)" button, because a demo laptop has no camera that faces the QR code.
 *
 * scan = { title, where, simulate: async () => qrText, submit: async (qrText, scanSource) => {} }
 * scanSource is 'camera' or 'simulated'; the server refuses simulated scans when demoData.allowSimulatedScan is false.
 */
// Scan icon: four corner brackets around a small QR pattern (drawn here, follows the text colour).
export const ScanIcon = ({ size = '1.25em' }) => <svg className="scan-icon" width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
  <g stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 8V5a2 2 0 0 1 2-2h3M16 3h3a2 2 0 0 1 2 2v3M21 16v3a2 2 0 0 1-2 2h-3M8 21H5a2 2 0 0 1-2-2v-3"/>
    <rect x="7" y="7" width="4" height="4" rx="0.8"/><rect x="13" y="7" width="4" height="4" rx="0.8"/><rect x="7" y="13" width="4" height="4" rx="0.8"/>
  </g>
  <g fill="currentColor"><rect x="13" y="13" width="1.8" height="1.8"/><rect x="15.2" y="15.2" width="1.8" height="1.8"/></g>
</svg>;

const canUseCamera = () => typeof window !== 'undefined' && 'BarcodeDetector' in window && !!navigator.mediaDevices?.getUserMedia;

export default function ScanScreen({ scan, onClose, run, busy, error, setError }) {
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const [cameraOn, setCameraOn] = useState(false);
  const [cameraNote, setCameraNote] = useState('');
  const { limits } = useClockState();
  const allowSimulated = limits?.allowSimulatedScan !== false;

  const stopCamera = () => {
    streamRef.current?.getTracks().forEach(t => t.stop());
    streamRef.current = null;
    setCameraOn(false);
  };
  useEffect(() => stopCamera, []);

  // Sends what was scanned; the server checks that it is the right code. On success the scan screen closes.
  const confirm = async (getText, source) => {
    const ok = await run(async () => { await scan.submit(await getText(), source); return true; });
    if (ok) { stopCamera(); onClose(); }
  };

  async function startCamera() {
    setCameraNote('');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      streamRef.current = stream;
      setCameraOn(true);
      const video = videoRef.current;
      video.srcObject = stream;
      await video.play();
      const detector = new window.BarcodeDetector({ formats: ['qr_code'] });
      const look = async () => {
        if (!streamRef.current) return;
        try {
          const codes = await detector.detect(video);
          if (codes.length) { const text = codes[0].rawValue; stopCamera(); confirm(() => text, 'camera'); return; }
        } catch { /* keep looking */ }
        setTimeout(look, 300);
      };
      look();
    } catch {
      stopCamera();
      setCameraNote('The camera could not be opened. Use the demo button below.');
    }
  }

  return <>
    <BackHeader title={scan.title} onBack={() => { stopCamera(); onClose(); }}/>
    {error && <div className="stu-error" onClick={() => setError('')}>{error}</div>}
    <div className="stu-card qr-scan">
      <b>Scan this QR Code to confirm</b>
      <p>{scan.where}</p>
      <div className="qr-viewfinder">
        <video ref={videoRef} muted playsInline style={{ display: cameraOn ? 'block' : 'none' }}/>
        {!cameraOn && <ScanIcon size="96px"/>}
        <i className="corner tl"/><i className="corner tr"/><i className="corner bl"/><i className="corner br"/>
      </div>
      {canUseCamera()
        ? !cameraOn && <button className="stu-btn secondary" disabled={busy} onClick={startCamera}><ScanIcon/> Open camera</button>
        : <div className="stu-note">Scanning with the camera works in Chrome on an Android phone.</div>}
      {cameraNote && <div className="stu-note">{cameraNote}</div>}
      {allowSimulated && <button className="stu-btn" disabled={busy} onClick={() => confirm(scan.simulate, 'simulated')}>Simulate scan <small>(demo only)</small></button>}
    </div>
    <button className="stu-btn ghost" onClick={() => { stopCamera(); onClose(); }}>Cancel</button>
  </>;
}
