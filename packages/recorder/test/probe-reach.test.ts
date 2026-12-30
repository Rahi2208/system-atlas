// u20 (reviewer r1 saran 2): ProbeSpec.reachMs must keep an UNGUARDED browser open after the page's `done` until B sees something. The four P-6
// controls in guard-probes.test.ts usually reach B before `done` on a fast machine, so they alone would stay green if the wait were removed.
// This page sends its STUN datagram 8 s AFTER `done` (a stand-in for a slow browser), so only the wait can catch it.
import { describe, expect, it } from 'vitest';
import { runProbe } from './helpers.ts';

const LATE_MS = 8_000;
const late = `<!doctype html><html><head><script src="__A__/lib.js"></script></head><body><script>
setTimeout(done, 300);
setTimeout(function () {
  var pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:127.0.0.1:__B__' }] });
  pc.createDataChannel('x');
  pc.createOffer().then(function (o) { return pc.setLocalDescription(o); });
}, ${LATE_MS});
</script></body></html>`;

describe('u20 ProbeSpec.reachMs (unguarded runs)', () => {
  it('u20: without reachMs the browser closes right after `done` and the late STUN datagram is never sent (the page really is late)', async () => {
    const c = await runProbe({ routes: { '/': late }, guarded: false });
    expect(c.finished, `marks=${c.marks.join(',')}`).toBe(true);
    expect(c.udp, 'the UDP port of B was taken: this run proves nothing').toBeDefined();
    expect(c.b.length + (c.udp ?? 0), `udp=${String(c.udp)}; ${c.ms} ms`).toBe(0);
  }, 60_000);

  // reviewer r2 S1: reachMs is far longer than the page needs, so a run that always waits the whole reachMs (instead of stopping when B sees the
  // datagram) is at least REACH_MS long and fails the time check; a correct run ends a few seconds after LATE_MS.
  const REACH_MS = 60_000;
  it('u20: with a long reachMs the browser stays open after `done` until the late STUN datagram reaches B, then stops on that condition', async () => {
    const c = await runProbe({ routes: { '/': late }, guarded: false, reachMs: REACH_MS });
    expect(c.finished, `marks=${c.marks.join(',')}`).toBe(true);
    expect(c.udp, 'the UDP port of B was taken: this run proves nothing').toBeDefined();
    expect(c.udp, `udp=${String(c.udp)}; ${c.ms} ms`).toBeGreaterThan(0);
    expect(c.ms, `${c.ms} ms: the run did not stop when B saw the datagram`).toBeLessThan(LATE_MS + 25_000);
  }, 150_000);
});
