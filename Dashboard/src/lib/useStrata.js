import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchDashboard, fetchDevices, fetchHealth, subscribe } from '../api';
import { ts } from './strata';

const byTime = (a, b) => new Date(ts(a)).getTime() - new Date(ts(b)).getTime();

function applyPacket(data, packet, range) {
  if (!data || !packet) return data;
  if (packet.type === 'telemetry' && packet.reading) {
    const incoming = packet.reading;
    if ((data.readings || []).some(r => r.event_id === incoming.event_id)) return data;
    const cutoff = Date.now() - range * 3600e3;
    const readings = [...(data.readings || []), incoming]
      .filter(r => new Date(ts(r)).getTime() >= cutoff)
      .sort(byTime).slice(-5000);
    const isNewest = !data.latest || byTime(incoming, data.latest) >= 0;
    const latest = isNewest ? incoming : data.latest;
    return {
      ...data, readings, latest, telemetryCount: readings.length,
      device: data.device ? {
        ...data.device,
        last_seen: packet.server_time || incoming.received_at || incoming.timestamp,
        last_received_at: incoming.received_at || packet.server_time,
        last_sequence: isNewest ? (incoming.sequence ?? data.device.last_sequence) : data.device.last_sequence,
        last_level: isNewest ? latest.level : data.device.last_level,
        last_buffered_records: incoming.buffered_records ?? data.device.last_buffered_records,
        status: { state: 'online', online: true, age_sec: 0 },
      } : data.device,
    };
  }
  if (packet.type === 'alert' && packet.alert) {
    return { ...data, alerts: [packet.alert, ...(data.alerts || []).filter(a => a.id !== packet.alert.id)] };
  }
  if (packet.type === 'event' && packet.event) {
    const event = packet.event;
    const device = event.type === 'device.heartbeat' && data.device ? {
      ...data.device, last_seen: event.timestamp, last_received_at: event.timestamp,
      last_buffered_records: event.buffered_records ?? data.device.last_buffered_records,
      status: { state: 'online', online: true, age_sec: 0 },
    } : data.device;
    return { ...data, device, events: [event, ...(data.events || []).filter(e => e.id !== event.id)].slice(0, 150) };
  }
  return data;
}

/** Dashboard node aktif + daftar node, dengan SSE sebagai jalur utama dan HTTP sebagai rekonsiliasi. */
export function useStrata(deviceId, range) {
  const [state, setState] = useState({ deviceId: null, data: null });
  const data = state.deviceId === deviceId ? state.data : null;
  const [devices, setDevices] = useState([]);
  const [health, setHealth] = useState(null);
  const [error, setError] = useState('');
  const [stream, setStream] = useState('connecting');
  const [lastPacketAt, setLastPacketAt] = useState(null);
  const [lastTelemetryAt, setLastTelemetryAt] = useState(null);
  const [clockNow, setClockNow] = useState(Date.now());
  const requestSeq = useRef(0);
  const syncingRef = useRef(false);
  const snapshotReadyRef = useRef(false);
  const pendingPacketsRef = useRef([]);
  const streamStateRef = useRef('connecting');

  const loadDevices = useCallback(async () => {
    try { setDevices(await fetchDevices()); } catch { /* rekonsiliasi berikutnya akan mencoba lagi */ }
  }, []);

  const load = useCallback(async () => {
    if (!deviceId) return;
    const seq = ++requestSeq.current;
    syncingRef.current = true;
    try {
      const [dashboard, list, h] = await Promise.all([
        fetchDashboard(deviceId, range), fetchDevices(), fetchHealth(),
      ]);
      if (seq !== requestSeq.current) return;
      const queued = pendingPacketsRef.current.splice(0);
      const reconciled = queued.reduce((current, packet) => applyPacket(current, packet, range), dashboard);
      setState({ deviceId, data: reconciled });
      snapshotReadyRef.current = true;
      setDevices(list);
      setHealth(h);
      setError('');
      const newest = reconciled?.latest && !reconciled.latest.backfill
        ? (reconciled.latest.received_at || reconciled.latest.timestamp) : null;
      setLastTelemetryAt(newest ? new Date(newest) : null);
    } catch (e) {
      if (seq === requestSeq.current) setError(e.message || 'Gagal mengambil data');
    } finally {
      if (seq === requestSeq.current) {
        syncingRef.current = false;
        // Event yang datang tepat setelah snapshot selesai tidak boleh hilang.
        const late = pendingPacketsRef.current.splice(0);
        if (late.length && snapshotReadyRef.current) setState(prev => prev.deviceId === deviceId && prev.data
          ? { ...prev, data: late.reduce((current, packet) => applyPacket(current, packet, range), prev.data) }
          : prev);
        else if (late.length) pendingPacketsRef.current.unshift(...late);
      }
    }
  }, [deviceId, range]);

  const handleActivePacket = useCallback(packet => {
    setLastPacketAt(new Date());
    if (packet.type === 'telemetry') setLastTelemetryAt(new Date(packet.reading?.received_at || packet.server_time || Date.now()));
    if (syncingRef.current || !snapshotReadyRef.current) {
      pendingPacketsRef.current.push(packet);
      if (pendingPacketsRef.current.length > 1000) pendingPacketsRef.current.splice(0, pendingPacketsRef.current.length - 1000);
      return;
    }
    setState(prev => prev.deviceId === deviceId && prev.data
      ? { ...prev, data: applyPacket(prev.data, packet, range) }
      : prev);
  }, [deviceId, range]);

  useEffect(() => {
    if (!deviceId) return undefined;
    pendingPacketsRef.current = [];
    snapshotReadyRef.current = false;
    setLastPacketAt(null);
    setLastTelemetryAt(null);
    setStream('connecting');
    streamStateRef.current = 'connecting';
    // eslint-disable-next-line react-hooks/set-state-in-effect -- snapshot is loaded asynchronously
    load();
    const off = subscribe(deviceId, handleActivePacket, status => {
      const previous = streamStateRef.current;
      streamStateRef.current = status;
      setStream(status);
      if (status === 'connected' && previous === 'reconnecting') load();
    });
    const reconcile = setInterval(load, 30000);
    return () => {
      off(); clearInterval(reconcile);
      requestSeq.current += 1;
      syncingRef.current = false;
      snapshotReadyRef.current = false;
      pendingPacketsRef.current = [];
      streamStateRef.current = 'connecting';
    };
  }, [deviceId, range, load, handleActivePacket]);

  // Stream wildcard untuk status semua node, termasuk heartbeat.
  useEffect(() => {
    const off = subscribe('*', packet => {
      if (packet.type === 'telemetry' && packet.reading) {
        const r = packet.reading;
        setDevices(list => {
          if (!list.some(d => d.device_id === r.device_id)) { loadDevices(); return list; }
          return list.map(d => d.device_id === r.device_id ? {
            ...d, last_seen: packet.server_time || r.received_at || r.timestamp,
            last_received_at: r.received_at || packet.server_time,
            last_level: r.level, last_summary: r.assessment?.summary,
            status: { state: 'online', online: true, age_sec: 0 },
          } : d);
        });
      } else if (packet.type === 'event' && packet.event?.type === 'device.heartbeat') {
        const e = packet.event;
        setDevices(list => list.map(d => d.device_id === e.device_id ? {
          ...d, last_seen: e.timestamp, last_received_at: e.timestamp,
          last_buffered_records: e.buffered_records ?? d.last_buffered_records,
          status: { state: 'online', online: true, age_sec: 0 },
        } : d));
      }
    });
    const poll = setInterval(loadDevices, 15000);
    return () => { off(); clearInterval(poll); };
  }, [loadDevices]);

  useEffect(() => {
    const tick = setInterval(() => setClockNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, []);

  const loading = !data && !error;
  return { data, devices, health, error, loading, stream, lastPacketAt, lastTelemetryAt, clockNow, reload: load };
}
