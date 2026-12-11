(function () {
  const COLORS = ['#52c5e6', '#74d9f7', '#f3ad63', '#fde047', '#ffffff', '#34d399', '#f472b6'];

  window.createFireworks = function createFireworks(canvas) {
    const ctx = canvas.getContext('2d');
    let width = 0;
    let height = 0;
    let particles = [];
    let rockets = [];
    let rafId = null;
    let launchTimer = null;
    let endAt = 0;

    function resize() {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      width = window.innerWidth;
      height = window.innerHeight;
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function spawnBurst(x, y, count = 64) {
      const baseColor = COLORS[Math.floor(Math.random() * COLORS.length)];
      const secondary = COLORS[Math.floor(Math.random() * COLORS.length)];
      for (let i = 0; i < count; i++) {
        const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.25;
        const speed = 2.4 + Math.random() * 6.2;
        particles.push({
          x,
          y,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed,
          alpha: 1,
          decay: 0.011 + Math.random() * 0.012,
          size: 2.2 + Math.random() * 2.6,
          color: i % 3 === 0 ? secondary : baseColor,
        });
      }
    }

    function launchRocket() {
      const startX = width * (0.14 + Math.random() * 0.72);
      const targetY = height * (0.14 + Math.random() * 0.36);
      rockets.push({
        x: startX,
        y: height + 10,
        vx: (Math.random() - 0.5) * 2.4,
        vy: -(9.5 + Math.random() * 4.5),
        targetY,
        color: COLORS[Math.floor(Math.random() * COLORS.length)],
      });
    }

    function frame() {
      ctx.clearRect(0, 0, width, height);

      for (let i = rockets.length - 1; i >= 0; i--) {
        const r = rockets[i];
        r.x += r.vx;
        r.y += r.vy;
        r.vy += 0.14;

        ctx.beginPath();
        ctx.arc(r.x, r.y, 3.2, 0, Math.PI * 2);
        ctx.fillStyle = r.color;
        ctx.fill();

        if (r.vy >= -1.2 || r.y <= r.targetY) {
          spawnBurst(r.x, r.y, 68);
          rockets.splice(i, 1);
        }
      }

      for (let i = particles.length - 1; i >= 0; i--) {
        const p = particles[i];
        p.vx *= 0.982;
        p.vy *= 0.982;
        p.vy += 0.075;
        p.x += p.vx;
        p.y += p.vy;
        p.alpha -= p.decay;

        if (p.alpha <= 0) {
          particles.splice(i, 1);
          continue;
        }

        ctx.save();
        ctx.globalAlpha = Math.max(0, p.alpha);
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
        ctx.fillStyle = p.color;
        ctx.shadowBlur = 14;
        ctx.shadowColor = p.color;
        ctx.fill();
        ctx.restore();
      }

      const active = Date.now() < endAt || particles.length > 0 || rockets.length > 0;
      if (active) {
        rafId = requestAnimationFrame(frame);
      } else {
        rafId = null;
        ctx.clearRect(0, 0, width, height);
      }
    }

    function start(durationMs = 9500) {
      resize();
      endAt = Date.now() + durationMs;

      // Opening celebratory salvo
      spawnBurst(width * 0.24, height * 0.28, 72);
      spawnBurst(width * 0.76, height * 0.28, 72);
      setTimeout(() => {
        if (Date.now() < endAt) spawnBurst(width * 0.5, height * 0.2, 84);
      }, 240);

      if (launchTimer) clearInterval(launchTimer);
      launchTimer = setInterval(() => {
        if (Date.now() >= endAt) {
          clearInterval(launchTimer);
          launchTimer = null;
          return;
        }
        launchRocket();
        if (Math.random() > 0.45) launchRocket();
      }, 420);

      if (!rafId) {
        rafId = requestAnimationFrame(frame);
      }
    }

    function stop() {
      endAt = 0;
      if (launchTimer) {
        clearInterval(launchTimer);
        launchTimer = null;
      }
      rockets = [];
      particles = [];
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      ctx.clearRect(0, 0, width, height);
    }

    window.addEventListener('resize', resize);
    resize();

    return { start, stop };
  };
})();
