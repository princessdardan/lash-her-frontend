// Offline comparison only. A clean comparison never authorizes traffic or replay.
import assert from 'node:assert/strict';

function inventory(rows) {
  assert.ok(Array.isArray(rows), 'Require a complete list of rows');
  const records = new Map();
  for (const item of rows) {
    assert.deepEqual(Object.keys(item).sort(), ['owner','pk','state']);
    const {pk, state, owner} = item;
    assert.match(pk, /^(?:operation|proof|drill\/[a-z0-9-]+\/(?:frontend|community|course))\/[0-9a-f]{64}$/);
    assert.match(owner, /^[0-9a-f]{64}$/);
    const states = pk.startsWith('proof/') ? ['checked','throttled','consumed'] : ['pending','completed'];
    assert.ok(states.includes(state), 'Invalid ledger state');
    assert.ok(!records.has(pk), 'Ambiguous claim inventory');
    records.set(pk, {state, owner, rank: states.indexOf(state)});
  }
  return records;
}

export function compareRecovery({sourceId, restoredId, writersFenced, complete, source, restored}) {
  assert.ok(complete === true && writersFenced === true, 'Require complete inventories and frozen writers');
  assert.ok(typeof sourceId === 'string' && sourceId && typeof restoredId === 'string' &&
    restoredId && sourceId !== restoredId, 'Verify independent table identities');
  const original = inventory(source);
  const copy = inventory(restored);
  assert.ok(original.size > 0, 'No authoritative claims');
  const missing = [], reconcile = [], completed = [];
  for (const [key, old] of copy) {
    const current = original.get(key);
    assert.ok(current && current.owner === old.owner, 'Unknown or conflicting restored claim');
    assert.ok(old.rank <= current.rank, 'State regression');
  }
  for (const [key, current] of original) {
    const old = copy.get(key);
    if (!old) missing.push(key);
    // Pending and mismatched outcomes always need an independent provider readback.
    if (key.startsWith('proof/')) {
      // Never revive an outstanding or stale ticket on a restored table.
      if (old?.state !== 'consumed' || current.state !== 'consumed') reconcile.push(key);
    } else if (current.state === 'pending' || old?.state === 'pending') reconcile.push(key);
    else if (old) completed.push(key);
  }
  return {missing, reconcile, completed, equivalent: !missing.length && !reconcile.length};
}
