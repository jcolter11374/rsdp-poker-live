# Writes public/music-punchy.wav for the fast cut: an original 32-second drum-led track at 150 beats a minute
# (a beat is 0.4 s, 12 video frames). Built from sine waves and noise only; no samples or recordings.
import numpy as np, wave, sys
SR = 44100
BEAT = 0.4
NB = 80
DUR = NB * BEAT
N = int(SR * DUR)
rng = np.random.default_rng(11)
L = np.zeros(N); R = np.zeros(N)

def add(buf, t, sig, gain=1.0):
    i = int(round(t * SR))
    if i >= N or i < 0: return
    n = min(len(sig), N - i)
    buf[i:i + n] += sig[:n] * gain
def both(t, sig, gain=1.0, pan=0.0):
    add(L, t, sig, gain * (1 - max(0, pan))); add(R, t, sig, gain * (1 + min(0, pan)))
def env(n, a=0.003, d=0.1):
    t = np.arange(n) / SR
    return np.minimum(t / a, 1) * np.exp(-np.maximum(t - a, 0) / d)
def saw(f, dur, nh=14, detune=0.0):
    t = np.arange(int(dur * SR)) / SR
    s = np.zeros_like(t)
    for k in range(1, nh + 1):
        if f * k > 9000: break
        s += np.sin(2 * np.pi * f * k * t) / k
        if detune: s += np.sin(2 * np.pi * f * k * (1 + detune) * t) / k
    return s
def noise(n, hp=1):
    x = rng.standard_normal(n)
    for _ in range(hp): x = np.diff(x, prepend=0)
    return x

def kick(punch=1.0):
    t = np.arange(int(0.3 * SR)) / SR
    f = 48 + 150 * np.exp(-t / 0.028)
    return np.tanh((np.sin(2 * np.pi * np.cumsum(f) / SR) * np.exp(-t / 0.12) + 0.4 * np.exp(-t / 0.003) * rng.standard_normal(len(t))) * 1.6 * punch)
def snare():
    n = int(0.25 * SR); t = np.arange(n) / SR
    body = np.sin(2 * np.pi * (185 + 60 * np.exp(-t / 0.02)) * t) * np.exp(-t / 0.06)
    return np.tanh((0.7 * body + 0.33 * np.convolve(noise(n), np.ones(3) / 3, 'same') * env(n, 0.001, 0.085)) * 1.4)
def hat(d=0.02):
    n = int(0.1 * SR)
    return noise(n, 2) * env(n, 0.001, d) * 0.22
def boom():
    t = np.arange(int(1.6 * SR)) / SR
    f = 38 + 60 * np.exp(-t / 0.08)
    return 0.8 * np.tanh(np.sin(2 * np.pi * np.cumsum(f) / SR) * np.exp(-t / 0.22) * 1.5) + 0.25 * noise(len(t)) * np.exp(-t / 0.3) * 0.3
def riser(dur):
    n = int(dur * SR); r = np.linspace(0, 1, n)
    t = np.arange(n) / SR
    tone = np.sin(2 * np.pi * np.cumsum(200 + 1400 * r ** 2) / SR) * 0.12
    return (noise(n) * 0.1 + tone) * r ** 2

E = 82.41
semi = lambda n: E * 2 ** (n / 12)
# Two-bar riff in E minor, in sixteenth notes (None is a rest). Numbers are semitones above E.
RIFF = [0, None, 0, 0, None, 0, 3, None, 0, None, 0, 0, 7, None, 5, 3,
        0, None, 0, 0, None, 0, 3, None, 5, None, 5, 7, None, 10, 7, 5]
STAB = {0: (12, 15, 19), 1: (12, 15, 19), 2: (15, 19, 22), 3: (17, 20, 24)}  # Em, Em, G, A: one per bar, looping

def section(b):
    if b < 4: return 'intro'
    if b < 8: return 'logo'
    if b < 64: return 'groove'
    if b < 68: return 'stop'
    if b < 76: return 'groove'
    return 'tail'

K, S = kick(), snare()
side = np.ones(N)
bassL = np.zeros(N); stabL = np.zeros(N); stabR = np.zeros(N)
for b in range(NB):
    t = b * BEAT; sec = section(b); inbar = b % 4; bar = b // 4
    if sec == 'intro':
        if b < 3: both(t, boom(), 0.8); both(t, S, 0.5)          # one hit per word
        continue
    if sec in ('stop', 'tail'): continue
    full = sec == 'groove'
    # Kick on 1, the "and" of 2, and 3; snare on 2 and 4.
    kicks = [0.0] if inbar in (0, 2) else ([0.5] if inbar == 1 else ([0.75] if bar % 2 else []))
    for k in kicks:
        both(t + k * BEAT, K, 1.0)
        i = int((t + k * BEAT) * SR); n = int(0.2 * SR)
        side[i:i + n] = np.minimum(side[i:i + n], 0.3 + 0.7 * np.linspace(0, 1, min(n, N - i)) ** 1.5) if i + n <= N else side[i:i + n]
    if inbar in (1, 3): both(t, S, 0.9)
    if full:
        for q in range(4): both(t + q * BEAT / 4, hat(0.035 if q == 2 else 0.012), 0.6 if q == 2 else 0.3, pan=0.25 if q % 2 else -0.25)
    # Bass riff.
    for q in range(4):
        st = RIFF[((b - 4) * 4 + q) % 32]
        if st is None: continue
        n = int(0.095 * SR)
        s = np.tanh(saw(semi(st - 12), 0.095, 10) * 1.5) * env(n, 0.003, 0.08) + 0.6 * np.sin(2 * np.pi * semi(st - 12) * np.arange(n) / SR) * env(n, 0.003, 0.09)
        add(bassL, t + q * BEAT / 4, s, 0.3)
    # Chord stabs off the beat.
    if full:
        for off in ((0.5,) if inbar % 2 == 0 else (0.25, 0.75)):
            n = int(0.16 * SR)
            for j, st in enumerate(STAB[((b - 8) // 4) % 4]):
                s = saw(semi(st), 0.16, 12, detune=0.006) * env(n, 0.002, 0.07)
                add(stabL, t + off * BEAT, s, 0.05 * (1.3 if j == 0 else 0.8)); add(stabR, t + off * BEAT, s, 0.05 * (0.8 if j == 0 else 1.3))
L += bassL * side + stabL * side; R += bassL * side + stabR * side

# Lifts and hits at the big moments (beats): logo 4, first footage 8, games 24, comparison 52, FREE 64, end card 68.
both(2 * BEAT, riser(2 * BEAT), 1.0)
for b in (4, 8, 24, 52, 68):
    both(b * BEAT, noise(int(1.2 * SR)) * np.exp(-np.arange(int(1.2 * SR)) / SR / 0.3) * 0.12)
both(50 * BEAT, riser(2 * BEAT), 0.8)
for q in range(8): both((62 + q / 4) * BEAT, S, 0.35 + 0.07 * q)            # snare roll into FREE
both(64 * BEAT, boom(), 1.1); both(64 * BEAT, S, 0.8)
both(66 * BEAT, riser(2 * BEAT), 0.9)
# Last chord rings out under the web address.
n = int(1.8 * SR); e = np.exp(-np.arange(n) / SR / 0.6)
for st in (0, 12, 19, 24):
    s = saw(semi(st), 1.8, 10, detune=0.004) * e
    both(76 * BEAT, s, 0.06)
both(76 * BEAT, boom(), 1.0); both(76 * BEAT, S, 0.7)

mix = np.tanh(np.stack([L, R], axis=1) * 0.9)
fade = np.clip((DUR - np.arange(N) / SR) / 0.5, 0, 1)
mix *= fade[:, None]
mix *= 0.89 / np.abs(mix).max()
out = sys.argv[1] if len(sys.argv) > 1 else 'public/music-punchy.wav'
with wave.open(out, 'wb') as w:
    w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR)
    w.writeframes((mix * 32767).astype('<i2').tobytes())
for a, b in ((0, 4), (4, 8), (8, 64), (64, 68), (68, 76), (76, 80)):
    seg = mix[int(a * BEAT * SR):int(b * BEAT * SR)]
    print(f"beats {a:>2}-{b:<2}  loudness {20 * np.log10(np.sqrt((seg ** 2).mean()) + 1e-9):6.1f} dB  peak {np.abs(seg).max():.2f}")
