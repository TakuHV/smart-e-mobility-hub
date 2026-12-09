import BatteryIcon from '../components/BatteryIcon.jsx';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useAutoRefresh } from '../clock';

// Students do not need the business-rule codes the API adds to its messages, for example "(BR-24)".
export const plain = message => String(message ?? '').replace(/\s*\((?:BR|NI|OD|UC)[-\d, /A-Z]*\)/g, '');

export function BackHeader({ title, onBack, step, steps }) {
  return <>
    <div className="stu-back">
      {onBack && <button type="button" onClick={onBack} aria-label="Back">‹</button>}
      <h1>{title}</h1>
    </div>
    {steps ? <div className="stu-steps" aria-label={`Step ${step} of ${steps}`}>{Array.from({ length: steps }, (_, i) => <i key={i} className={i < step ? 'on' : ''}/>)}</div> : null}
  </>;
}

export function Battery({ level, label = 'Battery', charging = false }) {
  return <div className="stu-battery"><div className="row"><span>{label}</span><BatteryIcon level={level} charging={charging} size="lg"/></div></div>;
}

// Vietnamese motorcycle plate (same rule as the server): 2 digits (11-99), 1-2 series letters, optional digit, then 000.01-999.99.
// Returns the plate as "59A-123.45", or null when the text is not a valid plate.
const VN_PLATE = /^(1[1-9]|[2-9]\d)-?([ABCDEFGHKLMNPRSTUVXYZ]{1,2})(\d)?[-\s]?(\d{3})\.?(\d{2})$/;
export function normalizeVnPlate(value) {
  const m = VN_PLATE.exec(String(value || '').trim().toUpperCase());
  return !m || m[4] + m[5] === '00000' ? null : `${m[1]}${m[2]}${m[3] || ''}-${m[4]}.${m[5]}`;
}

// Small green badge with the word HUB: the picture for a Hub in the lists where a student chooses one.
export const HubBadge = () => <span className="hub-badge">HUB</span>;

export const Choice = ({ icon, title, hint, right, chosen, disabled, onClick }) =>
  <button type="button" className={`choice ${chosen ? 'chosen' : ''}`} disabled={disabled} onClick={onClick}>
    {icon && <span className="ci" aria-hidden="true">{icon}</span>}
    <span className="ct"><b>{title}</b>{hint && <small>{hint}</small>}</span>
    {right && <span className="cr">{right}</span>}
  </button>;

export const Chips = ({ options, value, onChange }) =>
  <div className="chip-row">{options.map(o => <button type="button" key={o.value} className={`chip ${value === o.value ? 'chosen' : ''}`} onClick={() => onChange(o.value)}>{o.label}</button>)}</div>;

// Hour and minute typed as numbers (instead of fixed choices). Values are kept as text so typing feels natural;
// non-digits are dropped, and the value is limited to its maximum.
const digits = (value, max) => { const t = String(value).replace(/\D/g, '').slice(0, 2); return t !== '' && Number(t) > max ? String(max) : t; };
export const toInt = value => (value === '' || value == null ? NaN : Number(value));
export function TimeFields({ hour, minute, onHour, onMinute, maxHour = 23, hourLabel = 'hours', minuteLabel = 'minutes', clock = false }) {
  const pad = (value, set) => () => value !== '' && set(String(Number(value)).padStart(clock ? 2 : 1, '0'));
  return <div className="time-fields">
    <label><input inputMode="numeric" autoComplete="off" value={hour} placeholder={clock ? 'HH' : '0'} aria-label={hourLabel}
      onChange={e => onHour(digits(e.target.value, maxHour))} onBlur={pad(hour, onHour)} onFocus={e => e.target.select()}/><small>{hourLabel}</small></label>
    <span className="time-sep">{clock ? ':' : ''}</span>
    <label><input inputMode="numeric" autoComplete="off" value={minute} placeholder={clock ? 'MM' : '0'} aria-label={minuteLabel}
      onChange={e => onMinute(digits(e.target.value, 59))} onBlur={pad(minute, onMinute)} onFocus={e => e.target.select()}/><small>{minuteLabel}</small></label>
  </div>;
}

/*
 * Time wheel: the student scrolls to the clock time they want (hour column and minute column, like a phone alarm).
 * `times` is the list of times that may be chosen (ms, every 5 minutes, see fiveMinuteTimes); value 0 means "Now"
 * when allowNow is set. Only valid times are shown, so the student cannot pick a time the server would refuse.
 */
const STEP_MS = 5 * 60000;
const pad2 = n => String(n).padStart(2, '0');
// Every 5-minute mark of the clock after `fromMs` and up to `toMs`.
export function fiveMinuteTimes(fromMs, toMs) {
  const out = [];
  for (let t = Math.floor(fromMs / STEP_MS) * STEP_MS + STEP_MS; t <= toMs; t += STEP_MS) out.push(t);
  return out;
}
// The time actually chosen: a time that has passed becomes "Now" (or the first time), and a value between marks
// moves to the next mark. Pages use this both to show and to send the choice.
export function pickTime(times, value, allowNow = true) {
  if (allowNow && (!value || !times.length || value < times[0])) return 0;
  if (!times.length) return 0;
  if (!value || value < times[0]) return times[0];
  return times.find(t => t >= value) ?? times[times.length - 1];
}
// Whole minutes from now until the chosen time (0 for "Now"), rounded up so the server never sees a time in the past.
export const minutesUntil = (chosen, nowMs) => (chosen ? Math.max(0, Math.ceil((chosen - nowMs) / 60000)) : 0);

const ROW = 44;
function WheelColumn({ items, index, onIndex, label }) {
  const ref = useRef(null);
  const timer = useRef(null);
  useEffect(() => {
    const el = ref.current;
    if (el && Math.round(el.scrollTop / ROW) !== index) el.scrollTo({ top: index * ROW });
  }, [index, items.length]);
  useEffect(() => () => clearTimeout(timer.current), []);
  const settle = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const el = ref.current;
      if (!el) return;
      const i = Math.max(0, Math.min(items.length - 1, Math.round(el.scrollTop / ROW)));
      if (i !== index) onIndex(i);
    }, 120);
  };
  const key = e => {
    if (e.key === 'ArrowDown' && index < items.length - 1) { e.preventDefault(); onIndex(index + 1); }
    if (e.key === 'ArrowUp' && index > 0) { e.preventDefault(); onIndex(index - 1); }
  };
  return <div className="wheel-col" ref={ref} onScroll={settle} role="listbox" aria-label={label} tabIndex={0} onKeyDown={key}>
    <div className="wheel-pad"/>
    {items.map((it, i) => <div key={it.key} role="option" aria-selected={i === index} className={`wheel-item ${i === index ? 'on' : ''}`} onClick={() => onIndex(i)}>{it.label}</div>)}
    <div className="wheel-pad"/>
  </div>;
}

export function ClockWheel({ times, value, onChange, allowNow = true, nowLabel = 'Now', label = 'time' }) {
  const chosen = pickTime(times, value, allowNow);
  const hourKey = t => { const d = new Date(t); return `${d.toDateString()} ${d.getHours()}`; };
  const hours = [];
  for (const t of times) if (!hours.length || hours[hours.length - 1].key !== hourKey(t)) hours.push({ key: hourKey(t), label: pad2(new Date(t).getHours()), first: t });
  const hourItems = (allowNow ? [{ key: 'now', label: nowLabel }] : []).concat(hours);
  const hourIndex = chosen === 0 ? 0 : hourItems.findIndex(h => h.key === hourKey(chosen));
  const inHour = chosen === 0 ? [] : times.filter(t => hourKey(t) === hourKey(chosen));
  const minuteItems = chosen === 0 ? [{ key: 'none', label: '––' }] : inHour.map(t => ({ key: String(t), label: pad2(new Date(t).getMinutes()) }));
  const minuteIndex = chosen === 0 ? 0 : Math.max(0, inHour.indexOf(chosen));
  const setHour = i => {
    const h = hourItems[i];
    if (h.key === 'now') return onChange(0);
    // keep the same minute when that hour has it, otherwise take the first time of the hour
    const minute = chosen ? new Date(chosen).getMinutes() : -1;
    onChange(times.find(t => hourKey(t) === h.key && new Date(t).getMinutes() === minute) ?? h.first);
  };
  const setMinute = i => { if (chosen !== 0 && inHour[i] !== undefined) onChange(inHour[i]); };
  if (!times.length && !allowNow) return <div className="stu-note">No time is available.</div>;
  return <div className="wheel" aria-label={label}>
    <WheelColumn items={hourItems} index={Math.max(0, hourIndex)} onIndex={setHour} label={`${label}: hour`}/>
    <span className="wheel-sep">:</span>
    <WheelColumn items={minuteItems} index={minuteIndex} onIndex={setMinute} label={`${label}: minute`}/>
  </div>;
}

// Today at hour:minute on the (demo) clock, in the device's local time.
export const todayAt = (nowMs, hour, minute) => { const d = new Date(nowMs); d.setHours(hour, minute, 0, 0); return d.getTime(); };
export const clockText = ms => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

// Runs `loader` now and again every `seconds` and after demo-clock changes. `loader(silent)` should return nothing.
export function useLoad(loader, seconds = 15) {
  const ref = useRef(loader);
  ref.current = loader;
  const run = useCallback(silent => ref.current(silent === true), []);
  useEffect(() => { run(); }, [run]);
  useAutoRefresh(run, seconds);
  return run;
}

// Small helper for a button action with a busy flag and an error message.
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setErrorRaw] = useState('');
  const setError = message => setErrorRaw(plain(message));
  const run = async fn => {
    setBusy(true); setError('');
    try { return await fn(); }
    catch (e) { setError(e.message); return null; }
    finally { setBusy(false); }
  };
  return { busy, error, setError, run };
}

export const hubHint = h => (h.open_now ? `Open until ${h.close_time}` : `Closed · opens ${h.open_time}`);
