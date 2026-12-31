// The server's receipt and exact request fingerprint are authoritative. A tab
// may silently repeat only its own unchanged attempt. Other tabs see a random
// handle, never answers, a field digest, attribution, consent or a receipt.
type Handle = { id: string; until: number };
type Pending = Handle & { digest: string };
type Choice = 'resume' | 'separate' | 'cancel';
export class AttemptChanged extends Error {}
const day = 86_400_000;
const store = 'requests';
const slot = 'latest';

function active(value: unknown): value is Handle {
  const entry = value as Partial<Handle> | null;
  const now = Date.now();
  return typeof entry?.id === 'string' && /^qrq_(?:[a-f0-9]{32}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/.test(entry.id) &&
    typeof entry.until === 'number' && Number.isSafeInteger(entry.until) && entry.until > now && entry.until <= now + day;
}

function fresh(separate = false): Handle {
  const random = crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint8Array(16)),
    b => b.toString(16).padStart(2, '0')).join('');
  // Only the affirmative "separate" action mints our UUIDv8 format. Both
  // older clients retain this shape unchanged. Keep 120 random bits, no
  // contact data, prior identifier or extra field in the inquiry.
  const h = random.replaceAll('-', '');
  const id = separate ? h.slice(0, 8) + '-' + h.slice(8, 12) + '-8' + h.slice(13, 16) +
    '-8' + h.slice(17, 20) + '-' + h.slice(20) : random;
  return { id: 'qrq_' + id, until: Date.now() + day };
}

// Read, decide and reserve in one cross-tab transaction BEFORE sending. Never
// hold the transaction across a network request or while asking the visitor.
// Only an empty store permits automatic creation. Failure to read isn't empty.
function transact<T>(decide: (value: unknown, put: (value: Handle | 'expired') => void) => T): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('hfla-intake-recovery', 1);
    let closed = false;
    let transaction: IDBTransaction | undefined;
    function fail() {
      closed = true;
      clearTimeout(timer);
      reject(new Error('Retry storage unavailable'));
    }
    const timer = setTimeout(() => {
      fail();
      try { transaction?.abort(); } catch { /* Already closed. */ }
    }, 2500);
    open.onblocked = open.onerror = fail;
    open.onupgradeneeded = () => open.result.createObjectStore(store);
    open.onsuccess = () => {
      const db = open.result;
      if (closed) return db.close();
      try {
        const tx = transaction = db.transaction(store, 'readwrite');
        const rows = tx.objectStore(store);
        const read = rows.get(slot);
        let result: T;
        read.onsuccess = () => {
          try { result = decide(read.result, value => rows.put(value, slot)); }
          catch { tx.abort(); }
        };
        tx.onabort = fail;
        tx.oncomplete = () => { clearTimeout(timer); resolve(result); };
      } catch { fail(); }
      finally { db.close(); }
    };
  });
}

function choose(retry: boolean, unavailable: boolean): Promise<Choice> {
  if (typeof HTMLDialogElement === 'undefined' || !HTMLDialogElement.prototype.showModal) {
    // A non-modal fallback must not send on dismissal or from a hidden prompt.
    if (retry && window.confirm('Retry the earlier request with these same answers?')) return Promise.resolve('resume');
    return Promise.resolve(window.confirm('Only continue if this is a separate new request. Send it now?') ? 'separate' : 'cancel');
  }
  return new Promise(resolve => {
    const dialog = document.createElement('dialog');
    dialog.dataset.attemptChoice = '';
    dialog.setAttribute('aria-label', 'Check before sending');
    const title = document.createElement('h2');
    title.textContent = 'Check before sending';
    const detail = document.createElement('p');
    detail.textContent = retry
      ? 'An earlier request on this browser may already be saved. To retry it, use the same form and answers. If you changed the details, check with us first.'
      : (unavailable ? 'This browser can’t check earlier requests.' : 'The retry window has closed.') +
        ' If you already tried to send this request, contact us to check its status. Only send a separate request for a different inquiry.';
    dialog.append(title, detail);
    function button(action: Choice, label: string) {
      const control = document.createElement('button');
      control.type = 'button';
      control.dataset[action] = '';
      control.textContent = label;
      control.addEventListener('click', () => dialog.close(action));
      dialog.append(control);
      return control;
    }
    button('cancel', 'Keep reviewing my answers').autofocus = true;
    if (retry) button('resume', 'Retry my earlier request');
    button('separate', 'Send a separate new request');
    dialog.addEventListener('close', () => {
      dialog.remove();
      const answer = dialog.returnValue;
      resolve(answer === 'resume' || answer === 'separate' ? answer : 'cancel');
    }, { once: true });
    document.body.append(dialog);
    dialog.showModal();
  });
}

// Use the previous tab format for a five-step form open across a build switch.
// At this boundary the payload contains only the inquiry, before the widget,
// attribution or request key is attached.
async function tabDigest(payload: Record<string, unknown>) {
  const sorted = Object.entries(payload).sort(([a], [b]) => a.localeCompare(b));
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(sorted)));
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}

export function recoverableAttempt() {
  const tabSlot = 'hfla_intake_retry_v1:' + location.pathname;
  let pending: Pending | undefined;
  let uncertain = false;
  let conflict = false;
  let checkFirst = false;
  try {
    const raw = sessionStorage.getItem(tabSlot);
    if (raw !== null) {
      uncertain = true;
      const prior = JSON.parse(raw);
      const digest: unknown = prior?.digest;
      if (active(prior) && typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest))
        pending = {id: prior.id, until: prior.until, digest};
    }
  } catch { /* In-memory retries still work if tab storage is restricted. */ }

  // Publish a pre-upgrade pending attempt without superseding another tab.
  if (pending) {
    const { id, until } = pending;
    void transact((old, put) => {
      if (old === undefined) put({id, until});
    }).catch(() => {});
  }

  return {
    async key(payload: Record<string, unknown>, unchanged: () => boolean): Promise<string | null> {
      const digest = await tabDigest(payload);
      if (!unchanged()) throw new AttemptChanged();
      if (!conflict && active(pending) && pending.digest === digest) return pending.id;

      const local = active(pending) ? pending : undefined;
      const state = await transact((old, put) => {
        if (!unchanged()) return null;
        if (old === undefined && !pending && !uncertain) {
          const created = fresh();
          put(created);
          return { created, shared: undefined };
        }
        if (!active(old)) {
          if (old !== undefined && old !== 'expired') put('expired');
          return { created: undefined, shared: undefined };
        }
        return { created: undefined, shared: old };
      }).catch(() => null);

      if (!unchanged()) throw new AttemptChanged();
      let ticket = state?.created;
      if (!ticket) {
        const previous = local ?? state?.shared;
        const answer = await choose(!!previous && !checkFirst, !state || checkFirst);
        if (answer === 'cancel') return null;
        if (!unchanged()) throw new AttemptChanged();
        if (answer === 'resume') {
          if (!active(previous)) throw new AttemptChanged();
          ticket = previous;
        } else if (!state) {
          // No shared storage. The visitor explicitly chose a new request.
          ticket = fresh(true);
        } else {
          ticket = await transact((old, put) => {
            // Another tab may have started a request while the dialog was open.
            if (!unchanged() || (active(old) ? old.id : undefined) !== state.shared?.id) return undefined;
            const next = fresh(true);
            put(next);
            return next;
          }).catch(() => undefined);
          if (!ticket) throw new AttemptChanged();
        }
      }
      pending = { id: ticket.id, until: ticket.until, digest };
      conflict = false;
      checkFirst = false;
      try { sessionStorage.setItem(tabSlot, JSON.stringify(pending)); } catch { /* Same-page retry retained. */ }
      return pending.id;
    },
    conflict(unverified = false) {
      conflict = true;
      checkFirst = unverified;
    },
    complete() {
      // Keep the shared handle until expiry. Other tabs can still have an
      // outstanding reply and must reconcile against the very same receipt.
      try {
        if (pending && JSON.parse(sessionStorage.getItem(tabSlot) || 'null')?.id === pending.id)
          sessionStorage.removeItem(tabSlot);
      } catch { /* Storage was unavailable. */ }
      pending = undefined;
    },
  };
}
