(function () {
  window.createLiveSync = function createLiveSync(handlers) {
    let closed = false;
    let pollTimer = null;
    let es = null;

    let initialized = false;
    let prevTotal = 0;
    let prevRaffleKey = 'idle';
    let prevSignature = '';

    function computeSignature(data) {
      const attendees = Array.isArray(data.attendees) ? data.attendees : [];
      const winners = Array.isArray(data.winners) ? data.winners : [];
      const last = attendees[attendees.length - 1];
      const nameSig = attendees.map((a) => `${a.number}:${a.name || ''}:${a.firstName || ''}:${a.lastName || ''}:${a.phone || ''}`).join('|');
      return `${attendees.length}#${winners.length}#${last ? last.number : 0}#${nameSig}`;
    }

    function raffleKeyOf(ar) {
      if (!ar || !ar.status || ar.status === 'idle') return 'idle';
      if (ar.status === 'spinning') return `spinning:${ar.startedAt || ''}`;
      if (ar.status === 'winner' && ar.winner) return `winner:${ar.winner.id || ar.winner.number}`;
      return ar.status;
    }

    function dispatchPollDiff(data) {
      const attendees = Array.isArray(data.attendees) ? data.attendees : [];
      const total = attendees.length;
      const sig = computeSignature(data);
      const ar = data.activeRaffle || { status: 'idle' };
      const rKey = raffleKeyOf(ar);

      if (!initialized) {
        initialized = true;
        prevTotal = total;
        prevRaffleKey = rKey;
        prevSignature = sig;
        handlers.onInit?.(data);
        return;
      }

      if (total === 0 && prevTotal > 0) {
        handlers.onReset?.(data);
      } else if (total > prevTotal) {
        handlers.onCheckin?.(data);
      } else if (sig !== prevSignature) {
        handlers.onUpdate?.(data);
      }

      if (rKey !== prevRaffleKey) {
        if (ar.status === 'spinning') {
          handlers.onRaffleStart?.({
            ...ar,
            durationMs: ar.remainingMs && ar.remainingMs > 400 ? ar.remainingMs : ar.durationMs,
          });
        } else if (ar.status === 'winner' && ar.winner) {
          handlers.onRaffle?.({ ...data, winner: ar.winner });
        } else if (ar.status === 'idle') {
          handlers.onRaffleDismiss?.(data);
        }
      }

      prevTotal = total;
      prevRaffleKey = rKey;
      prevSignature = sig;
    }

    async function pollLoop() {
      if (closed) return;
      let nextDelay = 1200;
      try {
        const res = await fetch('/api/state', { cache: 'no-store' });
        if (res.ok) {
          const data = await res.json();
          handlers.onStatus?.(true);
          dispatchPollDiff(data);
          if (data.activeRaffle && data.activeRaffle.status === 'spinning') {
            nextDelay = 350;
          }
        } else {
          handlers.onStatus?.(false);
        }
      } catch {
        handlers.onStatus?.(false);
      }
      if (!closed) {
        pollTimer = setTimeout(pollLoop, nextDelay);
      }
    }

    function startSSE() {
      es = new EventSource('/api/events');
      es.onopen = () => handlers.onStatus?.(true);
      es.onerror = () => handlers.onStatus?.(false);
      es.addEventListener('init', (e) => handlers.onInit?.(JSON.parse(e.data)));
      es.addEventListener('checkin', (e) => handlers.onCheckin?.(JSON.parse(e.data)));
      es.addEventListener('update', (e) => handlers.onUpdate?.(JSON.parse(e.data)));
      es.addEventListener('raffle-start', (e) => handlers.onRaffleStart?.(JSON.parse(e.data)));
      es.addEventListener('raffle', (e) => handlers.onRaffle?.(JSON.parse(e.data)));
      es.addEventListener('raffle-dismiss', (e) => handlers.onRaffleDismiss?.(JSON.parse(e.data)));
      es.addEventListener('reset', (e) => handlers.onReset?.(JSON.parse(e.data)));
    }

    async function boot() {
      try {
        const res = await fetch('/api/state', { cache: 'no-store' });
        if (res.ok) {
          const data = await res.json();
          if (data.transport === 'polling') {
            handlers.onStatus?.(true);
            dispatchPollDiff(data);
            pollTimer = setTimeout(pollLoop, data.activeRaffle?.status === 'spinning' ? 350 : 1200);
            return;
          }
        }
      } catch {
        // Fallback to SSE
      }
      if (!closed) startSSE();
    }

    boot();

    return function stop() {
      closed = true;
      if (pollTimer) clearTimeout(pollTimer);
      if (es) es.close();
    };
  };
})();
