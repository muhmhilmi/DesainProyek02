// Bunyi alarm di browser saat status naik ke Siaga/Longsor.
// Browser hanya mengizinkan audio setelah ada interaksi pengguna, jadi
// alarm aktif setelah operator menyalakan tombolnya.
let ctx = null;

export function unlockAudio() {
  try {
    ctx = ctx || new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === 'suspended') ctx.resume();
    return true;
  } catch {
    return false;
  }
}

export function playAlarm(level) {
  if (!ctx) return;
  const pattern = level === 'longsor' ? [0, 0.35, 0.7, 1.05, 1.4, 1.75] : [0, 0.5];
  const freq = level === 'longsor' ? 880 : 660;
  const t0 = ctx.currentTime + 0.05;
  for (const offset of pattern) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'square';
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, t0 + offset);
    gain.gain.exponentialRampToValueAtTime(0.18, t0 + offset + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + offset + 0.25);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t0 + offset);
    osc.stop(t0 + offset + 0.3);
  }
}
