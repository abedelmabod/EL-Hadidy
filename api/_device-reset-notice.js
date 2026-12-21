import { randomUUID } from 'node:crypto';
import { getFirestore } from 'firebase-admin/firestore';
import { firebaseApp } from './_quiz-server.js';

export async function notifyReset(ref) {
  // SQL revocation is authoritative. A failed wake-up must not repeat the reset.
  const deviceResetId = randomUUID();
  for (let attempt = 0; attempt < 2; attempt++) {
    try { await ref.update({ deviceResetId }); return; }
    catch { if (attempt) console.warn('Device reset notification unavailable'); }
  }
}

export function watchReset(id, response, verify) {
  const ref = getFirestore(firebaseApp()).collection('students').doc(id);
  return waitForReset(ref, response, verify);
}

export async function waitForReset(ref, response, verify, duration = 40000) {
  let unsubscribe, timeout, close;
  try {
    await new Promise((resolve, reject) => {
      close = resolve;
      response.once('close', close);
      timeout = setTimeout(resolve, duration);
      let first = true, previous;
      unsubscribe = ref.onSnapshot(snapshot => {
        const marker = snapshot.get('deviceResetId');
        if (first) {
          first = false;
          previous = marker;
          // Close the gap between authentication and listener registration.
          verify().catch(reject);
        } else if (marker !== previous) resolve();
      }, reject);
    });
  } finally {
    clearTimeout(timeout);
    response.off('close', close);
    unsubscribe?.();
  }
  if (!response.destroyed) await verify();
}
