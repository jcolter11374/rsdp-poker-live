// @vitest-environment jsdom
import { act, render } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CountUp } from './Feel';

const fmt = (n: number) => String(n);

describe('CountUp: a winner\'s stack waits for the pot to reach them (#536)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('holds the old number for waitMs, then counts up to the new one', () => {
    const { container, rerender } = render(<CountUp value={100} fmt={fmt} waitMs={1150} />);
    rerender(<CountUp value={500} fmt={fmt} waitMs={1150} />);
    act(() => void vi.advanceTimersByTime(1100));
    expect(container.textContent).toBe('100');
    expect(container.querySelector('.count-up')).toBeNull();
    act(() => void vi.advanceTimersByTime(400));
    const mid = Number(container.textContent);
    expect(mid).toBeGreaterThan(100);
    expect(mid).toBeLessThan(500);
    act(() => void vi.advanceTimersByTime(2000));
    expect(container.textContent).toBe('500');
  });

  it('does not hold chips going out', () => {
    const { container, rerender } = render(<CountUp value={500} fmt={fmt} waitMs={1150} />);
    rerender(<CountUp value={100} fmt={fmt} waitMs={1150} />);
    act(() => void vi.advanceTimersByTime(600));
    expect(container.textContent).toBe('100');
  });
});

describe('chip flights: one animation that ends with the chips gone (#536)', () => {
  const css = readFileSync(path.resolve(__dirname, '../../styles.css'), 'utf8');
  it('fades a flight out fully as it lands, so no faint chips are left on the pot', () => {
    for (const name of ['chip-fly', 'chip-fly-award']) {
      const fly = css.match(new RegExp(`@keyframes ${name} \\{.*\\}`))![0];
      expect(fly).toMatch(/to \{[^}]*opacity: 0; \}/);
    }
  });
  it('gives a winner\'s chips no second animation to fade them on the way', () => {
    expect(css).not.toMatch(/\.chip-flight\.award \{[^}]*animation:/);
    expect(css).not.toMatch(/fade-out/);
  });
});
