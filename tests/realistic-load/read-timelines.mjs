const maximumReads = 2048;
const maximumPeers = 8;
const maximumEvents = 12;

export const readDwellMs = 5000;

export class ReadTimelines {
  reads = new Map();
  active = new Map();
  omitted = 0;

  start(read, id) {
    if (!read.devices.length) return;
    if (this.reads.size >= maximumReads) {
      this.omitted++;
      return;
    }
    const peers = read.devices.slice(0, maximumPeers).map(device => ({
      device, selection: device.selection, initial: this.snapshot(device, id), events: [], dropped: 0,
    }));
    this.reads.set(read, { peers, remaining: read.devices.length });
    for (const peer of peers) {
      if (!this.active.has(peer.device)) this.active.set(peer.device, new Map());
      this.active.get(peer.device).set(read, { id, peer });
    }
  }

  snapshot(device, id) {
    const view = device.view(id);
    return { connected: Boolean(device.connected), foreground: device.foreground, historyReady: view.loaded,
      historyOpening: view.ready !== null, baseline: view.baseline, changeCursor: view.changesAfter,
      ownReadThrough: view.reads, stateCheckPending: view.readCheck !== null };
  }

  event(device, id, kind, fields = {}, at = performance.now()) {
    const reads = this.active.get(device);
    if (!reads) return;
    for (const [read, entry] of reads) {
      const { peer } = entry;
      const elapsedMs = at - read.started;
      if (elapsedMs > readDwellMs || peer.selection !== device.selection) {
        reads.delete(read);
      } else if (id === entry.id || kind === 'selectionEnded') {
        if (peer.events.length < maximumEvents) peer.events.push({ elapsedMs, kind, ...fields });
        else peer.dropped++;
        if (kind === 'selectionEnded') {
          reads.delete(read);
          const trace = this.reads.get(read);
          if (elapsedMs < readDwellMs && --trace.remaining === 0) this.forget(read);
        }
      }
    }
    if (!reads.size) this.active.delete(device);
  }

  confirmed(read) {
    const trace = this.reads.get(read);
    if (trace) trace.confirmedMs = performance.now() - read.started;
  }

  forget(read) {
    const trace = this.reads.get(read);
    if (!trace) return;
    for (const { device } of trace.peers) {
      const active = this.active.get(device);
      active?.delete(read);
      if (active?.size === 0) this.active.delete(device);
    }
    this.reads.delete(read);
  }

  report(read) {
    const trace = this.reads.get(read);
    if (!trace) return null;
    return { confirmedMs: trace.confirmedMs, omittedPeers: read.devices.length - trace.peers.length,
      peers: trace.peers.map(({ device, ...peer }) => ({ actor: device.actor, deviceId: device.credentials.deviceId, ...peer })) };
  }
}
