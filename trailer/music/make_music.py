# Writes public/music.wav: an original 56-second backing track, made from sine waves and noise. 120 beats a minute,
# so one beat is half a second (15 video frames) and one bar is two seconds. No samples or recordings are used.
import numpy as np, wave, sys
SR = 44100
DUR = 56.0
N = int(SR * DUR)
rng = np.random.default_rng(7)
L = np.zeros(N); R = np.zeros(N)
BEAT = 0.5

def add(buf, t, sig, gain=1.0):
    i = int(t * SR)
    if i >= N: return
    n = min(len(sig), N - i)
    buf[i:i + n] += sig[:n] * gain

def both(t, sig, gain=1.0, pan=0.0):
    add(L, t, sig, gain * (1 - max(0, pan))); add(R, t, sig, gain * (1 + min(0, pan)))

def env(n, a=0.005, d=0.2):
    t = np.arange(n) / SR
    return np.minimum(t / a, 1) * np.exp(-np.maximum(t - a, 0) / d)

def tone(f, dur, harm=(1,), detune=0.0):
    t = np.arange(int(dur * SR)) / SR
    s = np.zeros_like(t)
    for k, amp in enumerate(harm, 1):
        s += amp * np.sin(2 * np.pi * f * k * t) + (amp * np.sin(2 * np.pi * f * k * (1 + detune) * t) if detune else 0)
    return s

def kick():
    t = np.arange(int(0.32 * SR)) / SR
    f = 46 + 110 * np.exp(-t / 0.035)
    return np.sin(2 * np.pi * np.cumsum(f) / SR) * np.exp(-t / 0.13) + 0.25 * np.exp(-t / 0.004) * rng.standard_normal(len(t))

def hat(d=0.03):
    n = int(0.12 * SR); x = rng.standard_normal(n)
    x = np.diff(x, prepend=0); x = np.diff(x, prepend=0)  # crude high-pass
    return x * env(n, 0.001, d) * 0.25

def clap():
    n = int(0.22 * SR); x = rng.standard_normal(n)
    x = np.diff(x, prepend=0)
    x = np.convolve(x, np.ones(6) / 6, mode='same')
    e = env(n, 0.001, 0.07) + 0.6 * np.roll(env(n, 0.001, 0.02), int(0.012 * SR)) + 0.5 * np.roll(env(n, 0.001, 0.02), int(0.024 * SR))
    return x * e * 0.5

def sweep(dur, up=True):
    n = int(dur * SR); x = rng.standard_normal(n)
    x = np.diff(x, prepend=0)
    r = np.linspace(0, 1, n) ** 2.5
    return x * (r if up else np.exp(-np.arange(n) / SR / (dur / 4))) * 0.2

A = 110.0
semi = lambda n: A * 2 ** (n / 12)
# Am, F, C, G: bass root, then the three pad notes (semitones from A2).
CHORDS = [(0, (12, 15, 19)), (-4, (12, 15, 20)), (3, (10, 15, 19)), (-2, (10, 14, 17))]

# Which parts play in each bar (a bar is 2 s). The video's scenes start at 0, 3, 5, 11, 17, 24, 32, 37, 40, 44, 51 s.
def parts(tsec):
    if tsec < 3: return dict(pad=1)
    if tsec < 5: return dict(pad=1, kick=1, bass=1)                     # logo
    if tsec < 17: return dict(pad=1, kick=1, bass=1, hat=1, clap=1, arp=0.6)
    if tsec < 37: return dict(pad=1, kick=1, bass=1, hat=1, clap=1, arp=1, hat16=1)
    if tsec < 44: return dict(pad=1, arp=0.8)                           # tournaments and fairness: a breather
    if tsec < 51: return dict(pad=1, kick=1, bass=1, hat=1, clap=1, arp=1, hat16=1)
    return dict()

K = kick()
side = np.ones(N)  # the kick ducks the pad and bass a little, which gives the pulse
nbeats = int(DUR / BEAT)
for b in range(nbeats):
    t = b * BEAT
    p = parts(t)
    root, pad = CHORDS[(b // 4) % 4]
    if p.get('kick'):
        both(t, K, 0.95)
        i = int(t * SR); n = int(0.28 * SR)
        side[i:i + n] = np.minimum(side[i:i + n], 0.35 + 0.65 * np.linspace(0, 1, n) ** 1.5)
    if p.get('clap') and b % 2 == 1: both(t, clap(), 0.55)
    if p.get('hat'):
        both(t + BEAT / 2, hat(0.045), 0.5, pan=0.2)
        if p.get('hat16'):
            both(t + BEAT / 4, hat(0.015), 0.22, pan=-0.3); both(t + 3 * BEAT / 4, hat(0.015), 0.22, pan=-0.3)
    if p.get('bass'):
        for off in (0.25, 0.5, 0.75):  # off the beat, so it never sits under the kick
            s = tone(semi(root - 12), 0.11, (1, 0.5, 0.25, 0.12)) * env(int(0.11 * SR), 0.004, 0.09)
            both(t + off * BEAT, s, 0.42)
    if p.get('arp'):
        notes = [pad[0], pad[1], pad[2], pad[1] + 12, pad[2], pad[1], pad[0] + 12, pad[2]]
        for k in range(4):
            if (b * 4 + k) % 8 in (3, 6): continue  # leave gaps so it breathes
            f = semi(notes[(b * 4 + k) % 8] + 12)
            s = tone(f, 0.3, (1, 0.5, 0.33, 0.22, 0.15, 0.1)) * env(int(0.3 * SR), 0.003, 0.085)
            g = 0.16 * p['arp']
            tt = t + k * BEAT / 4
            both(tt, s, g, pan=0.35 if k % 2 else -0.35)
            for e, gg in ((0.375, 0.45), (0.75, 0.2)):  # echo
                both(tt + e, s, g * gg, pan=-0.5 if k % 2 else 0.5)

# Pads: one long soft chord per bar, written last so the kick's ducking can be applied to them.
padL = np.zeros(N); padR = np.zeros(N)
for bar in range(int(DUR / 2)):
    t = bar * 2.0
    if t >= 51: break
    root, pad = CHORDS[bar % 4]
    n = int(2.3 * SR); e = np.minimum(np.arange(n) / (0.25 * SR), 1) * np.minimum((n - np.arange(n)) / (0.4 * SR), 1)
    for j, st in enumerate(pad):
        s = tone(semi(st), 2.3, (1, 0.3, 0.12), detune=0.004) * e
        add(padL, t, s, 0.055 * (1.2 if j != 1 else 0.8)); add(padR, t, s, 0.055 * (0.8 if j != 1 else 1.2))
    s = tone(semi(root), 2.3, (1, 0.2)) * e
    add(padL, t, s, 0.07); add(padR, t, s, 0.07)
intro = np.clip(np.arange(N) / (2.0 * SR), 0, 1)  # the opening fades up
L += padL * side * intro; R += padR * side * intro

# Lifts into the three big moments (logo at 3 s, the comparison at 44 s, the end card at 51 s), and a crash on each.
for t in (3.0, 44.0, 51.0):
    both(t - 2.0, sweep(2.0), 0.3)
    both(t, sweep(2.5, up=False), 0.4)
both(17.0, sweep(1.5, up=False), 0.25); both(24.0, sweep(1.5, up=False), 0.25)
# The last chord rings out under the web address.
n = int(4.8 * SR); e = np.exp(-np.arange(n) / SR / 1.4)
for st in (0, 12, 15, 19, 24):
    s = tone(semi(st), 4.8, (1, 0.4, 0.2, 0.1), detune=0.003) * e
    both(51.0, s, 0.09)
both(51.0, K, 1.0)

mix = np.stack([L, R], axis=1)
mix = np.tanh(mix * 1.1)                     # gentle limiter
fade = np.clip((DUR - np.arange(N) / SR) / 1.0, 0, 1)
mix *= fade[:, None]
mix *= 0.89 / np.abs(mix).max()
out = sys.argv[1] if len(sys.argv) > 1 else 'public/music.wav'
with wave.open(out, 'wb') as w:
    w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR)
    w.writeframes((mix * 32767).astype('<i2').tobytes())
for a, b in ((0, 3), (5, 17), (17, 37), (37, 44), (44, 51), (51, 56)):
    seg = mix[int(a * SR):int(b * SR)]
    print(f"{a:>2}-{b:<2}s  loudness {20 * np.log10(np.sqrt((seg ** 2).mean()) + 1e-9):6.1f} dB  peak {np.abs(seg).max():.2f}")
