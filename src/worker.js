// Båtblikk på Cloudflare.
// Worker: serverer kartet og /api/ships.
// AisHub (Durable Object): holder TCP-strømmen fra Kystverket åpen hele tiden,
// husker siste posisjon for hver båt, og lagrer navn og båttype så de overlever omstart.

import { DurableObject } from "cloudflare:workers";
import { connect } from "cloudflare:sockets";
import { AisParser } from "./ais.js";

const MAX_AGE_MS = 30 * 60 * 1000; // vis båter sett siste 30 min
const ALARM_MS = 30 * 1000; // vekker objektet jevnlig så det holder seg i live
const STALE_MS = 90 * 1000; // ingen data på så lenge = koble til på nytt
// Øk VERSION ved endringer i AisHub. En kjørende, eldre instans starter seg da på nytt
// (Cloudflare bytter ikke alltid kode i et objekt som får jevnlige forespørsler).
const VERSION = 8;
const HUB_NAME = "norge-eu-2";
const TRACK_MS = 6 * 60 * 60 * 1000; // husk rute 6 timer bakover
const TRACK_MAX = 400;
const STATIC_KEYS = ["name", "callsign", "shipType", "destination", "imo", "len", "beam", "draught", "eta"];

// ---- Hvor ofte vi henter fra kildene ----
// Timeplanen holdes i AisHub (ett felles sted), ikke i hver Worker-instans. Før kunne Cloudflare
// kjøre flere instanser samtidig, og hver av dem hentet fra kildene på egen klokke.
const RELAY_READ_MS = 6000;    // Kystverket: les 6 s per tilkobling ...
const RELAY_EVERY_MS = 15000;  // ... og koble til hvert 15. sekund (før: 4 s hvert 8. sekund)
const AS_READ_MS = 6000;       // aisstream: lytt 6 s ...
const AS_EVERY_MS = 20000;     // ... hvert 20. sekund (før: 4 s hvert 12. sekund)
const AS_BACKOFF_MS = 2 * 60 * 1000;
const DT_POS_EVERY_MS = 30 * 1000;      // Finland: bare endringer siden sist, hvert 30. sekund
const DT_META_EVERY_MS = 15 * 60 * 1000; // Finland: navn og type, bare endringer, hvert 15. minutt
const JOB_LEASE_MS = 25000;    // en jobb som ikke melder tilbake regnes som død etter så lang tid

export class AisHub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ships = new Map();
    this.tracks = new Map(); // mmsi -> [[lat, lon, tid], ...] siste timer (bare i minnet)
    this.dirty = new Set(); // mmsi med nye navn/typer som ikke er lagret
    this.stats = { version: VERSION, source: "kystverket", connected: false, messages: 0, since: Date.now(), lastData: 0, lastError: null, reconnects: 0, alarms: 0, saved: 0 };
    this.socket = null;
    // Felles timeplan for innhenting (se planJobs)
    this.jobs = { relay: { next: 0, busy: 0 }, as: { next: 0, busy: 0 }, dt: { next: 0, busy: 0, posFrom: 0, metaFrom: 0, metaNext: 0 } };
    this.jobErr = { relay: null, as: null, dt: null };

    ctx.blockConcurrencyWhile(async () => {
      const sql = ctx.storage.sql;
      sql.exec(`CREATE TABLE IF NOT EXISTS ship_static (
        mmsi INTEGER PRIMARY KEY, name TEXT, callsign TEXT, shipType INTEGER, destination TEXT)`);
      for (const col of ["imo INTEGER", "len INTEGER", "beam INTEGER", "draught REAL", "eta TEXT"]) {
        try { sql.exec("ALTER TABLE ship_static ADD COLUMN " + col); } catch {} // finnes allerede
      }
      // Ingen full innlesing av tabellen her: den har titusenvis av rader, og hver oppstart
      // av objektet leste alle sammen. Det brukte opp gratiskvoten for leste rader (5 mill./døgn).
      // Navn og type hentes i stedet for én båt om gangen første gang den dukker opp (loadStatic).
    });
  }

  async fetch(request) {
    if (Number(request.headers.get("x-batblikk-version")) > VERSION) this.ctx.abort("ny versjon av koden");
    try {
      return await this.handle(request);
    } catch (e) {
      return Response.json({ error: "hub: " + String((e && e.stack) || e) }, { status: 500 });
    }
  }

  async handle(request) {
    const url = new URL(request.url);
    // Meldinger som workeren selv har lest fra Kystverket (reserve når objektet ikke når fram selv)
    if (request.method === "POST" && url.pathname === "/ingest") {
      const body = await request.json();
      const msgs = Array.isArray(body) ? body : body.msgs || [];
      for (const m of msgs) this.update(m);
      if (msgs.length) {
        this.stats.relayed = (this.stats.relayed || 0) + msgs.length;
        if (!Array.isArray(body) && body.job === "relay") this.stats.lastRelay = Date.now();
      }
      if (!Array.isArray(body) && body.job) this.jobDone(body);
      this.saveStatic();
      return new Response("ok");
    }
    if (url.pathname === "/api/track") {
      const t = this.tracks.get(Number(url.searchParams.get("mmsi"))) || [];
      return Response.json(t, { headers: { "Cache-Control": "no-store" } });
    }
    this.ensureConnected();
    if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + ALARM_MS);

    const cutoff = Date.now() - MAX_AGE_MS;
    const list = [];
    for (const s of this.ships.values()) if (s.seen && s.seen > cutoff) list.push(s);
    const plan = url.searchParams.get("plan") ? this.planJobs(url.searchParams.get("as") === "1") : null;
    const stats = { ...this.stats, relayError: this.jobErr.relay, finlandError: this.jobErr.dt, aisstreamError: this.jobErr.as };
    return Response.json({ now: Date.now(), stats, plan, ships: list }, { headers: { "Cache-Control": "no-store" } });
  }

  // Bestemmer hvilke kilder som skal hentes nå. Bare én Worker får hver jobb («lån»),
  // uansett hvor mange instanser og seere det er.
  planJobs(hasAsKey) {
    const now = Date.now(), J = this.jobs, plan = {};
    const free = (j) => now >= j.next && now > j.busy;
    const hubLive = this.stats.connected && now - this.stats.lastData < 15000;
    if (!hubLive && free(J.relay)) {
      J.relay.busy = now + JOB_LEASE_MS; J.relay.next = now + RELAY_EVERY_MS;
      plan.relay = { readMs: RELAY_READ_MS };
    }
    if (hasAsKey && free(J.as)) {
      J.as.busy = now + JOB_LEASE_MS; J.as.next = now + AS_EVERY_MS;
      plan.as = { readMs: AS_READ_MS };
    }
    if (free(J.dt)) {
      J.dt.busy = now + JOB_LEASE_MS; J.dt.next = now + DT_POS_EVERY_MS;
      // Bare posisjoner som er endret siden forrige henting (med 1 min overlapp). Etter omstart: siste 20 min.
      plan.dt = { posFrom: J.dt.posFrom || now - MAX_AGE_MS * 2 / 3,
        metaFrom: now >= J.dt.metaNext ? (J.dt.metaFrom || now - 24 * 3600 * 1000) : null };
      if (plan.dt.metaFrom) J.dt.metaNext = now + DT_META_EVERY_MS;
    }
    this.stats.jobsPlanned = (this.stats.jobsPlanned || 0) + Object.keys(plan).length;
    return plan;
  }

  jobDone(r) {
    const j = this.jobs[r.job];
    if (!j) return;
    j.busy = 0;
    this.jobErr[r.job] = r.error || null;
    if (r.job === "as" && r.error) j.next = Date.now() + AS_BACKOFF_MS; // nede: prøv igjen om ca. 2 min
    if (r.job === "dt") {
      if (r.posAt) j.posFrom = r.posAt - 60 * 1000;
      if (r.metaAt) j.metaFrom = r.metaAt - 5 * 60 * 1000;
      else if (r.metaFailed) j.metaNext = Date.now() + 2 * 60 * 1000; // prøv navnelisten igjen om 2 min
    }
  }

  async alarm() {
    this.stats.alarms++;
    // Henger tilkoblingen uten data? Start på nytt.
    if (this.socket && this.stats.lastData && Date.now() - this.stats.lastData > STALE_MS) this.stop();
    this.ensureConnected();
    this.saveStatic();
    const cutoff = Date.now() - MAX_AGE_MS * 2;
    for (const s of this.ships.values()) {
      if (s.seen && s.seen < cutoff) { delete s.seen; delete s.lat; delete s.lon; this.tracks.delete(s.mmsi); }
    }
    // Bare hold objektet i live hvis egen tilkobling faktisk har gitt data.
    // Ellers sparer vi gratiskvoten; workeren mater objektet når noen ser på kartet.
    if (this.stats.lastData) await this.ctx.storage.setAlarm(Date.now() + ALARM_MS);
  }

  addTrackPoint(mmsi, lat, lon, t) {
    let tr = this.tracks.get(mmsi);
    if (!tr) { tr = []; this.tracks.set(mmsi, tr); }
    const last = tr[tr.length - 1];
    // nytt punkt når båten har flyttet seg ~50 m eller det har gått 2 min
    if (last && Math.abs(last[0] - lat) < 0.0005 && Math.abs(last[1] - lon) < 0.001 && t - last[2] < 120000) return;
    tr.push([lat, lon, t]);
    const cutoff = t - TRACK_MS;
    while (tr.length && (tr[0][2] < cutoff || tr.length > TRACK_MAX)) tr.shift();
  }

  saveStatic() {
    if (!this.dirty.size) return;
    const sql = this.ctx.storage.sql;
    for (const mmsi of this.dirty) {
      const s = this.ships.get(mmsi);
      if (!s) continue;
      sql.exec(
        `INSERT INTO ship_static (mmsi, name, callsign, shipType, destination, imo, len, beam, draught, eta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(mmsi) DO UPDATE SET name=excluded.name, callsign=excluded.callsign,
           shipType=excluded.shipType, destination=excluded.destination, imo=excluded.imo,
           len=excluded.len, beam=excluded.beam, draught=excluded.draught, eta=excluded.eta`,
        mmsi, s.name ?? null, s.callsign ?? null, s.shipType ?? null, s.destination ?? null, s.imo ?? null,
        s.len ?? null, s.beam ?? null, s.draught ?? null, s.eta ?? null);
    }
    this.stats.saved += this.dirty.size;
    this.dirty.clear();
  }

  ensureConnected() {
    if (this.socket) return;
    // Egen tilkobling har feilet fra der objektet står; prøv sjelden for ikke å mase på Kystverket.
    if (this.stats.lastError && Date.now() - (this.lastAttempt || 0) < 15 * 60 * 1000) return;
    this.lastAttempt = Date.now();
    const socket = connect({ hostname: this.env.AIS_HOST, port: Number(this.env.AIS_PORT) });
    this.socket = socket;
    this.stats.reconnects++;
    this.read(socket)
      .catch((e) => { this.stats.lastError = String((e && e.message) || e); })
      .finally(() => {
        if (this.socket === socket) { this.socket = null; this.stats.connected = false; }
      });
  }

  stop() {
    if (this.socket) { try { this.socket.close(); } catch {} this.socket = null; }
    this.stats.connected = false;
  }

  async read(socket) {
    await socket.opened;
    this.stats.connected = true;
    this.stats.lastError = null;
    this.stats.lastData = Date.now();
    const parser = new AisParser();
    const decoder = new TextDecoder("latin1");
    const reader = socket.readable.getReader();
    let buf = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      this.stats.lastData = Date.now();
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      for (const line of lines) {
        try { const m = parser.parseLine(line); if (m) this.update(m); } catch {}
      }
    }
  }

  loadStatic(mmsi) {
    const s = { mmsi };
    for (const row of this.ctx.storage.sql.exec("SELECT * FROM ship_static WHERE mmsi = ?", mmsi)) {
      for (const k of STATIC_KEYS) if (row[k] !== null) s[k] = row[k];
    }
    this.stats.loaded = (this.stats.loaded || 0) + 1;
    return s;
  }

  update(msg) {
    if (!msg.mmsi) return;
    const s = this.ships.get(msg.mmsi) || this.loadStatic(msg.mmsi);
    for (const [k, v] of Object.entries(msg)) {
      if (k === "type" || v === null || v === undefined) continue;
      if (STATIC_KEYS.includes(k) && s[k] !== v) this.dirty.add(msg.mmsi);
      s[k] = v;
    }
    if (msg.lat != null && msg.lon != null) {
      s.seen = Date.now();
      this.addTrackPoint(msg.mmsi, msg.lat, msg.lon, s.seen);
    }
    this.ships.set(msg.mmsi, s);
    this.stats.messages++;
  }
}

// Reserve: workeren leser selv fra Kystverket i noen sekunder og sender meldingene til objektet.
// Brukes når objektet ikke har fått data selv (noen Cloudflare-steder slipper ikke gjennom).
// Hver jobb returnerer { msgs, error }, og resultatet meldes tilbake til AisHub sammen med båtene.
async function relayOnce(env, readMs) {
  const msgs = [];
  let error = null;
  let sock, reader;
  try {
    sock = connect({ hostname: env.AIS_HOST, port: Number(env.AIS_PORT) });
    reader = sock.readable.getReader();
    const parser = new AisParser();
    const dec = new TextDecoder("latin1");
    let buf = "";
    const timer = new Promise((r) => setTimeout(() => r({ timeout: true }), readMs));
    const op = await Promise.race([sock.opened.then(() => "ok"), timer]);
    if (op !== "ok") return { msgs, error: "fikk ikke kontakt med Kystverket" };
    while (true) {
      const res = await Promise.race([reader.read(), timer]);
      if (res.timeout || res.done) break;
      buf += dec.decode(res.value, { stream: true });
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      for (const l of lines) {
        try { const m = parser.parseLine(l); if (m) { m.src = "no"; msgs.push(m); } } catch {}
      }
    }
  } catch (e) {
    error = String((e && e.message) || e);
  } finally {
    try { reader && reader.releaseLock(); } catch {}
    try { sock && sock.close(); } catch {}
  }
  if (!msgs.length && !error) error = "ingen data fra Kystverket på " + readMs / 1000 + " s";
  return { msgs, error: msgs.length ? null : error };
}

function hubStub(env) {
  const stub = env.AIS_HUB.get(env.AIS_HUB.idFromName(HUB_NAME), { locationHint: "weur" });
  // Sender versjonen med, og prøver én gang til hvis objektet startet seg på nytt.
  return {
    async fetch(input, init = {}) {
      const req = new Request(input, init);
      req.headers.set("x-batblikk-version", String(VERSION));
      try { return await stub.fetch(req.clone()); }
      catch { return env.AIS_HUB.get(env.AIS_HUB.idFromName(HUB_NAME), { locationHint: "weur" }).fetch(req); }
    },
  };
}

// ---- Finland: Digitraffic (åpne AIS-data for Østersjøen, lisens CC BY 4.0) ----
// Spør bare etter det som er endret siden forrige henting («from»), ikke hele listen hver gang.
const DT = "https://meri.digitraffic.fi/api/ais/v1/";
const DT_HEADERS = { "Digitraffic-User": "Batblikk", "Accept-Encoding": "gzip", Accept: "application/json" };

function dtEta(e) {
  if (!e) return null;
  const mo = (e >> 16) & 15, d = (e >> 11) & 31, h = (e >> 6) & 31, mi = e & 63, p = (n) => String(n).padStart(2, "0");
  return mo && mo <= 12 && d ? `${p(d)}.${p(mo)}` + (h < 24 ? ` ${p(h)}:${p(mi < 60 ? mi : 0)}` : "") : null;
}

async function digitrafficOnce(job) {
  const msgs = [];
  const report = {};
  try {
    if (job.metaFrom) {
      const at = Date.now();
      try {
        const vessels = await fetch(DT + "vessels?from=" + Math.floor(job.metaFrom), { headers: DT_HEADERS }).then((r) => {
          if (!r.ok) throw new Error("Digitraffic svarte " + r.status); return r.json(); });
        for (const v of vessels) {
          msgs.push({ mmsi: v.mmsi, name: v.name?.trim() || null, callsign: v.callSign || null, shipType: v.shipType ?? null,
            destination: v.destination?.trim() || null, imo: v.imo || null, src: "fi",
            len: (v.referencePointA || 0) + (v.referencePointB || 0) || null, beam: (v.referencePointC || 0) + (v.referencePointD || 0) || null,
            draught: v.draught ? v.draught / 10 : null, eta: dtEta(v.eta) });
        }
        report.metaAt = at;
      } catch { report.metaFailed = true; }
    }
    const at = Date.now();
    const r = await fetch(DT + "locations?from=" + Math.floor(job.posFrom), { headers: DT_HEADERS });
    if (!r.ok) throw new Error("Digitraffic svarte " + r.status);
    const pos = await r.json();
    for (const f of pos.features || []) {
      const p = f.properties, [lon, lat] = f.geometry.coordinates;
      msgs.push({ mmsi: f.mmsi, lat, lon, sog: p.sog ?? null, cog: p.cog ?? null,
        heading: p.heading === 511 ? null : p.heading ?? null, status: p.navStat ?? null, src: "fi" });
    }
    report.posAt = at;
  } catch (e) {
    report.error = String((e && e.message) || e);
  }
  return { msgs, ...report };
}

// ---- Danmark, Sverige, Storbritannia, Irland, Benelux, Tyskland, Færøyene og Island: aisstream.io (gratis konto, nøkkel lagres som hemmelighet AISSTREAM_KEY) ----
// Uten nøkkel hoppes dette over. Workeren lytter noen sekunder per runde.
const AS_BOXES = [
  [[53.5, 2.5], [59.5, 16.5]],   // Danmark, Skagerrak, Kattegat
  [[55, 10.5], [66, 24.5]],      // Sverige, Østersjøen
  [[49, -11], [61, 2.5]],        // Storbritannia, Irland, Nordsjøen vest, Den engelske kanal
  [[50.5, 2.5], [53.5, 9.5]],    // Belgia, Nederland, Tyskebukta
  [[61, -25], [67.5, -5]],       // Færøyene og Island
];

async function aisstreamOnce(env, readMs) {
  const msgs = [];
  let ws, error = null;
  try {
    const resp = await fetch("https://stream.aisstream.io/v0/stream", { headers: { Upgrade: "websocket" } });
    ws = resp.webSocket;
    if (!ws) return { msgs, error: "aisstream svarte " + resp.status };
    ws.accept();
    let raw = 0, closed = null;
    ws.addEventListener("close", (ev) => { closed = `lukket ${ev.code} ${ev.reason || ""}`.trim(); });
    ws.addEventListener("error", () => { closed = closed || "feil på forbindelsen"; });
    ws.addEventListener("message", (ev) => {
      raw++;
      try {
        const d = JSON.parse(typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data));
        if (d.error) { error = String(d.error); return; }
        const md = d.MetaData || {}, mm = d.Message || {};
        const pr = mm.PositionReport || mm.StandardClassBPositionReport || mm.ExtendedClassBPositionReport;
        if (pr) {
          msgs.push({ mmsi: md.MMSI || pr.UserID, lat: pr.Latitude, lon: pr.Longitude,
            sog: pr.Sog >= 102.3 ? null : pr.Sog, cog: pr.Cog >= 360 ? null : pr.Cog,
            heading: pr.TrueHeading === 511 ? null : pr.TrueHeading ?? null,
            status: pr.NavigationalStatus ?? null, src: "as",
            ...(md.ShipName && md.ShipName.trim() ? { name: md.ShipName.trim() } : {}) });
        }
        const st = mm.ShipStaticData;
        if (st) {
          msgs.push({ mmsi: md.MMSI || st.UserID, name: st.Name?.trim() || null, callsign: st.CallSign?.trim() || null,
            shipType: st.Type ?? null, destination: st.Destination?.trim() || null, imo: st.ImoNumber || null, src: "as",
            len: st.Dimension ? (st.Dimension.A || 0) + (st.Dimension.B || 0) || null : null,
            beam: st.Dimension ? (st.Dimension.C || 0) + (st.Dimension.D || 0) || null : null,
            draught: st.MaximumStaticDraught || null,
            eta: st.Eta && st.Eta.Month && st.Eta.Day ? `${String(st.Eta.Day).padStart(2, "0")}.${String(st.Eta.Month).padStart(2, "0")}` + (st.Eta.Hour < 24 ? ` ${String(st.Eta.Hour).padStart(2, "0")}:${String(st.Eta.Minute < 60 ? st.Eta.Minute : 0).padStart(2, "0")}` : "") : null });
        }
      } catch {}
    });
    ws.send(JSON.stringify({ APIKey: env.AISSTREAM_KEY, BoundingBoxes: AS_BOXES,
      FilterMessageTypes: ["PositionReport", "StandardClassBPositionReport", "ExtendedClassBPositionReport", "ShipStaticData"] }));
    await new Promise((r) => setTimeout(r, readMs));
    if (msgs.length) error = null;
    else if (!error) error = `ingen data fra aisstream på ${readMs / 1000} s (meldinger ${raw}${closed ? ", " + closed : ""})`;
  } catch (e) {
    error = String((e && e.message) || e);
  } finally {
    try { ws && ws.close(1000, "ferdig"); } catch {}
  }
  const valid = msgs.filter((m) => m.mmsi && (m.lat == null || (Math.abs(m.lat) <= 90 && Math.abs(m.lon) <= 180)));
  return { msgs: valid, error };
}

// Kjører én jobb og leverer båtene + resultatet til AisHub i samme kall.
async function runJob(name, fn, hub) {
  let res;
  try { res = await fn(); } catch (e) { res = { msgs: [], error: String((e && e.message) || e) }; }
  await hub.fetch("https://hub/ingest", { method: "POST", body: JSON.stringify({ job: name, ...res }) });
}

export default {
  async fetch(request, env, ctx) {
    try {
      const res = await handle(request, env, ctx);
      if (!new URL(request.url).pathname.startsWith("/api/")) return res;
      // Tillat at siden på GitHub Pages (eller andre steder) henter båtdataene
      const out = new Response(res.body, res);
      out.headers.set("Access-Control-Allow-Origin", "*");
      return out;
    } catch (e) {
      return Response.json({ error: String((e && e.stack) || e) }, { status: 500, headers: { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" } });
    }
  },
};

// ---- Webkameraer ved havner: Windy Webcams API (gratis nøkkel som hemmelighet WINDY_KEY) ----
const CAM_MEM_MS = 10 * 60 * 1000;
const camMem = new Map();
async function webcams(url, env, ctx) {
  if (!env.WINDY_KEY) return Response.json({ error: "ingen nøkkel", webcams: [] });
  const lat = Number(url.searchParams.get("lat")), lon = Number(url.searchParams.get("lon"));
  const r = Math.max(5, Math.min(250, Number(url.searchParams.get("r")) || 100));
  if (!isFinite(lat) || !isFinite(lon)) return Response.json({ error: "mangler posisjon", webcams: [] }, { status: 400 });
  // Rund av så nærliggende forespørsler deler mellomlager
  const key = `https://cache.batblikk/webcams/${lat.toFixed(1)}/${lon.toFixed(1)}/${Math.round(r / 25) * 25}/${url.searchParams.get("cat") || ""}`;
  // Cloudflares Cache API virker ikke på *.workers.dev-adresser, så vi husker også svaret i minnet.
  const mem = camMem.get(key);
  if (mem && Date.now() - mem.at < CAM_MEM_MS) return new Response(mem.body, { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=600" } });
  const cache = caches.default;
  const hit = await cache.match(key);
  if (hit) return hit;
  // Windy tolker flere kategorier som «og», så vi spør per kategori og slår sammen
  const cats = url.searchParams.get("cat") === "alle" ? [null] : (url.searchParams.get("cat") || "port,coast").split(",");
  const ask = (cat) => fetch("https://api.windy.com/webcams/api/v3/webcams?" + new URLSearchParams({
    nearby: `${lat.toFixed(2)},${lon.toFixed(2)},${Math.round(r / 25) * 25 || 25}`,
    ...(cat ? { categories: cat } : {}),
    include: "images,location,player,urls,categories",
    limit: "50", lang: "nb",
  }), { headers: { "x-windy-api-key": env.WINDY_KEY } });
  const resps = await Promise.all(cats.map(ask));
  const bad = resps.find((x) => !x.ok);
  if (bad) return Response.json({ error: "Windy svarte " + bad.status, detail: (await bad.text()).slice(0, 300), webcams: [] });
  const all = new Map();
  for (const x of resps) for (const w of (await x.json()).webcams || []) all.set(w.webcamId, w);
  const j = { total: all.size, webcams: [...all.values()] };
  const list = (j.webcams || []).map((w) => ({
    id: w.webcamId, title: w.title, lat: w.location?.latitude, lon: w.location?.longitude, city: w.location?.city,
    harbor: (w.categories || []).some((c) => c.id === "port"),
    img: w.images?.current?.preview || w.images?.current?.thumbnail || null,
    day: w.player?.day || null, live: w.player?.live || null,
    page: w.urls?.detail || `https://www.windy.com/webcams/${w.webcamId}`,
    updated: w.lastUpdatedOn || null,
  })).filter((w) => w.lat != null);
  const camBody = JSON.stringify({ total: j.total, webcams: list });
  camMem.set(key, { at: Date.now(), body: camBody });
  if (camMem.size > 200) camMem.delete(camMem.keys().next().value);
  const out = new Response(camBody, { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=600" } });
  ctx.waitUntil(cache.put(key, out.clone()));
  return out;
}

// Kort mellomlager for /api/ships i denne Worker-instansen: mange seere som spør samtidig
// deler ett svar i stedet for å spørre AisHub hver for seg. Bare ferdig tekst lagres her,
// aldri en promise (se under).
const SHIPS_CACHE_MS = 3000;
let shipsCache = null; // { at, body }

async function handle(request, env, ctx) {
  {
    const url = new URL(request.url);
    if (url.pathname === "/api/webcams") return webcams(url, env, ctx);
    if (url.pathname === "/api/track") {
      return hubStub(env).fetch(request);
    }
    if (url.pathname === "/api/ships") {
      if (shipsCache && Date.now() - shipsCache.at < SHIPS_CACHE_MS) {
        return new Response(shipsCache.body, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
      }
      // Ingen delte promises mellom forespørsler: Cloudflare dropper dem når
      // forespørselen som lagde dem avsluttes, og da ville alle senere kall henge
      // («This promise was created by a request that has since ended»).
      // AisHub deler ut jobbene (plan), så bare én forespørsel henter fra hver kilde om gangen.
      const hub = hubStub(env);
      const planUrl = new URL(request.url);
      planUrl.searchParams.set("plan", "1");
      if (env.AISSTREAM_KEY) planUrl.searchParams.set("as", "1");
      const data = await (await hub.fetch(planUrl.toString())).json();
      const plan = data.plan || {};
      const jobs = [];
      if (plan.dt) jobs.push(runJob("dt", () => digitrafficOnce(plan.dt), hub));
      if (plan.relay) jobs.push(runJob("relay", () => relayOnce(env, plan.relay.readMs), hub));
      if (plan.as) jobs.push(runJob("as", () => aisstreamOnce(env, plan.as.readMs), hub));
      let out = data;
      // Ikke la svaret vente på innhentingen. Den fortsetter i bakgrunnen, og neste
      // oppdatering fra kartet får de nye båtene.
      if (jobs.length) {
        if (!data.ships || data.ships.length < 50) {
          await Promise.all(jobs); // helt kald start: vent, så kartet ikke står tomt
          out = await (await hub.fetch(request)).json();
        } else ctx.waitUntil(Promise.all(jobs));
      }
      delete out.plan;
      out.stats.aisstream = env.AISSTREAM_KEY ? (out.stats.aisstreamError || "ok") : "ingen nøkkel";
      delete out.stats.aisstreamError;
      const body = JSON.stringify(out);
      shipsCache = { at: Date.now(), body };
      return new Response(body, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    }
    return env.ASSETS.fetch(request);
  }
}
