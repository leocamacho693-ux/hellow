(function () {
  function shuffleCopy(list) {
    const arr = list.slice();
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
    }
    return arr;
  }

  window.formatAttendeeDisplay = function formatAttendeeDisplay(item) {
    const fullName = [item.firstName, item.lastName].filter(Boolean).join(' ') || item.name || '';
    const numberTag = `Asistente #${item.number}`;
    return {
      primary: fullName || numberTag,
      secondary: fullName ? numberTag : '',
    };
  };

  /**
   * Cycles through EVERY participant's name in shuffled rounds with smooth
   * deceleration until stopped or durationMs elapses.
   */
  window.startNameRoulette = function startNameRoulette({ pool, durationMs = 3200, onTick }) {
    const list = Array.isArray(pool) && pool.length ? pool : [{ number: 1, name: 'Participante' }];
    const totalMs = Math.max(1500, durationMs);
    const startAt = Date.now();
    let timerId = null;
    let cancelled = false;
    let queue = shuffleCopy(list);
    let step = 0;

    function nextItem() {
      if (queue.length === 0) {
        queue = shuffleCopy(list);
      }
      return queue.shift();
    }

    function runStep() {
      if (cancelled) return;
      const elapsed = Date.now() - startAt;
      const progress = Math.min(1, elapsed / totalMs);
      const item = nextItem();
      onTick(item, step, progress);
      step += 1;

      if (elapsed >= totalMs) return;

      // Fast through most of the pool, smoothly decelerating at the end
      const baseMs = list.length > 24 ? 55 : 70;
      const extraMs = Math.pow(progress, 2.4) * 210;
      const delay = Math.min(Math.round(baseMs + extraMs), Math.max(45, totalMs - elapsed));
      timerId = setTimeout(runStep, delay);
    }

    runStep();

    return function stop() {
      cancelled = true;
      if (timerId) {
        clearTimeout(timerId);
        timerId = null;
      }
    };
  };
})();
