'use client';

import { useEffect, useRef } from 'react';

type Point = { x: number; y: number; z: number; phase: number; size: number; shell: number };

function makePoints(total: number): Point[] {
  const golden = Math.PI * (3 - Math.sqrt(5));
  return Array.from({ length: total }, (_, index) => {
    const y = 1 - (index / (total - 1)) * 2;
    const radius = Math.sqrt(1 - y * y);
    const theta = golden * index;
    return {
      x: Math.cos(theta) * radius,
      y,
      z: Math.sin(theta) * radius,
      phase: (index * 1.61803398875) % (Math.PI * 2),
      size: 0.35 + ((index * 37) % 100) / 105,
      shell: 0.9 + ((index * 53) % 100) / 560,
    };
  });
}

const POINTS = makePoints(2600);
// Small screens get fewer dots: the orb is smaller there and phones have less to spare.
const SMALL_POINTS = makePoints(1100);

type Dot = { x: number; y: number; z: number; size: number; alpha: number };

export function VoiceOrb({ compact = false }: { compact?: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const context = canvas.getContext('2d');
    if (!context) return;

    let frame = 0;
    let width = 0;
    let height = 0;
    let pointerX = 0;
    let pointerY = 0;
    let targetX = 0;
    let targetY = 0;
    let particleColor = '#f5f5ef';
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const points = window.matchMedia('(max-width: 640px)').matches ? SMALL_POINTS : POINTS;
    const dots: Dot[] = points.map(() => ({ x: 0, y: 0, z: 0, size: 0, alpha: 0 }));
    // Draw order, back to front. It barely changes between frames, so insertion sort is near linear.
    const order = dots.slice();
    let visible = true;

    const updatePalette = () => {
      particleColor = getComputedStyle(canvas).getPropertyValue('--orb-dot').trim() || '#f5f5ef';
      if (reducedMotion) draw(0);
    };

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      width = rect.width;
      height = rect.height;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    const draw = (time: number) => {
      context.clearRect(0, 0, width, height);
      const cx = width / 2;
      const cy = height / 2;
      const baseRadius = Math.min(width, height) * 0.36;
      const breathe = reducedMotion
        ? 1
        : 1 + Math.sin(time * 0.0017) * 0.025 + Math.sin(time * 0.0041) * 0.008;
      pointerX += (targetX - pointerX) * 0.035;
      pointerY += (targetY - pointerY) * 0.035;
      const rotY = (reducedMotion ? 0.65 : time * 0.00011) + pointerX * 0.34;
      const rotX = -0.15 + pointerY * 0.25 + (reducedMotion ? 0 : Math.sin(time * 0.00031) * 0.06);
      const cosY = Math.cos(rotY);
      const sinY = Math.sin(rotY);
      const cosX = Math.cos(rotX);
      const sinX = Math.sin(rotX);

      for (let index = 0; index < points.length; index += 1) {
        const point = points[index];
        const pulse = reducedMotion ? 1 : 1 + Math.sin(time * 0.0024 + point.phase) * 0.02;
        const px = point.x * point.shell * pulse;
        const py = point.y * point.shell * (1 + Math.sin(point.phase * 2 + time * 0.0012) * 0.018);
        const pz = point.z * point.shell * pulse;
        const x1 = px * cosY - pz * sinY;
        const z1 = px * sinY + pz * cosY;
        const y1 = py * cosX - z1 * sinX;
        const z2 = py * sinX + z1 * cosX;
        const perspective = 2.75 / (3.15 - z2);
        const edge = Math.min(1, Math.sqrt(x1 * x1 + y1 * y1));
        const depth = (z2 + 1) / 2;
        const polar = Math.pow(Math.abs(point.y), 3);
        const dot = dots[index];
        dot.x = cx + x1 * baseRadius * perspective * breathe;
        dot.y = cy + y1 * baseRadius * perspective * breathe;
        dot.z = z2;
        dot.size = point.size * (0.62 + perspective * 0.7);
        dot.alpha = Math.min(0.98, 0.07 + depth * 0.42 + Math.pow(edge, 3) * 0.31 + polar * 0.2);
      }
      for (let i = 1; i < order.length; i += 1) {
        const dot = order[i];
        let j = i - 1;
        while (j >= 0 && order[j].z > dot.z) {
          order[j + 1] = order[j];
          j -= 1;
        }
        order[j + 1] = dot;
      }

      context.fillStyle = particleColor;
      for (const dot of order) {
        context.beginPath();
        context.globalAlpha = dot.alpha;
        context.arc(dot.x, dot.y, dot.size, 0, Math.PI * 2);
        context.fill();
      }
      context.globalAlpha = 1;

      if (!reducedMotion && visible) frame = window.requestAnimationFrame(draw);
    };

    const move = (event: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      targetX = ((event.clientX - rect.left) / rect.width - 0.5) * 2;
      targetY = ((event.clientY - rect.top) / rect.height - 0.5) * 2;
    };
    const leave = () => {
      targetX = 0;
      targetY = 0;
    };
    const observer = new ResizeObserver(() => {
      resize();
      if (reducedMotion) draw(0);
    });
    // Off screen, the orb stops animating until it scrolls back into view.
    const viewport = new IntersectionObserver(([entry]) => {
      const now = entry?.isIntersecting ?? true;
      if (now === visible) return;
      visible = now;
      window.cancelAnimationFrame(frame);
      if (visible && !reducedMotion) frame = window.requestAnimationFrame(draw);
    });
    viewport.observe(canvas);
    const themeObserver = new MutationObserver(updatePalette);
    observer.observe(canvas);
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    canvas.addEventListener('pointermove', move);
    canvas.addEventListener('pointerleave', leave);
    resize();
    updatePalette();
    draw(0);
    if (!reducedMotion) frame = window.requestAnimationFrame(draw);

    return () => {
      window.cancelAnimationFrame(frame);
      observer.disconnect();
      viewport.disconnect();
      themeObserver.disconnect();
      canvas.removeEventListener('pointermove', move);
      canvas.removeEventListener('pointerleave', leave);
    };
  }, []);

  return (
    <div
      className={`voice-stage ${compact ? 'voice-stage-compact' : ''}`}
      aria-label="Animated VoiceDial voice signal"
    >
      <canvas ref={canvasRef} aria-hidden="true" />
      {!compact && (
        <>
          <div className="voice-stage-top">
            <span className="signal-state">
              <i /> Voice signal
            </span>
            <span>Voice preview</span>
          </div>
          <div className="voice-stage-bottom">
            <span>English, Hindi, Hinglish</span>
            <div className="mini-wave" aria-hidden="true">
              {Array.from({ length: 18 }, (_, index) => (
                <i
                  key={index}
                  style={{ '--bar': `${5 + ((index * 7) % 16)}px` } as React.CSSProperties}
                />
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
