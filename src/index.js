// Bot de Telegram — comunidad Stremio & Nuvio.
// Vigila los addons de src/addons.js y avisa en el canal cuando uno
// se cae, cuando se recupera y cuando saca una versión nueva.
//
// El token NUNCA va en el código: va en .env como BOT_TOKEN.
// El canal de avisos va en .env como ALERT_CHANNEL_ID.
require("dotenv").config();
const fs = require("fs");
const path = require("path");
const { Telegraf } = require("telegraf");
const ADDONS = require("./addons");
const SERVICES = require("./services");
const { checkAddon, checkAll, checkService, checkAllServices } = require("./monitor");
const { checkFootballBlocks } = require("./football");

const BOT_TOKEN = process.env.BOT_TOKEN;
const ALERT_CHANNEL_ID = process.env.ALERT_CHANNEL_ID; // ej. -1001234567890 o @canal
// Si el grupo tiene temas, el aviso debe ir a un tema concreto, no a
// General. Se indica pegando el ID del tema tras un guion bajo:
// ALERT_CHANNEL_ID=-1001234567890_158621  (o con ALERT_THREAD_ID=158621).
// Telegram ignora ese sufijo si va dentro del chat_id, por eso antes
// llegaba a General: hay que pasarlo aparte como message_thread_id.
const ALERT_THREAD_ID = (() => {
  if (process.env.ALERT_THREAD_ID) return Number(process.env.ALERT_THREAD_ID);
  const parts = String(ALERT_CHANNEL_ID || "").split("_");
  return parts.length > 1 ? Number(parts[1]) : null;
})();
const ALERT_CHAT_ID = String(ALERT_CHANNEL_ID || "").split("_")[0];
const CHECK_INTERVAL_MIN = Number(process.env.CHECK_INTERVAL_MINUTES || 5);
const FAILS_TO_ALERT = Number(process.env.FAILS_TO_ALERT || 2); // fallos seguidos para avisar
const TUTORIALES = "https://stremio-and-nuvio-esp.gitbook.io/";

if (!BOT_TOKEN) {
  console.error("Falta BOT_TOKEN en .env. Copia .env.example a .env y rellénalo.");
  process.exit(1);
}

const STATE_FILE = path.join(__dirname, "..", "data", "state.json");

// Estado permanente: si hay DATABASE_URL (Postgres, p. ej. Supabase),
// el estado vive en la tabla neo_state y sobrevive a los reinicios
// del hosting. Sin DATABASE_URL se usa el archivo data/state.json.
let pool = null;
if (process.env.DATABASE_URL) {
  const { Pool } = require("pg");
  pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
    connectionTimeoutMillis: 10000,
    query_timeout: 10000,
  });
}

async function loadState() {
  if (pool) {
    try {
      await pool.query(
        "CREATE TABLE IF NOT EXISTS neo_state (id int PRIMARY KEY, data jsonb NOT NULL)"
      );
      const { rows } = await pool.query("SELECT data FROM neo_state WHERE id = 1");
      if (rows.length) return rows[0].data;
    } catch (err) {
      console.error("Error cargando el estado de la BD:", err.message);
    }
    return {};
  }
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return {}; // nombre -> { up, fails, downSince, downSinceTs, version, lastDown }
  }
}
function saveState(state) {
  if (pool) {
    pool
      .query(
        "INSERT INTO neo_state (id, data) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data",
        [JSON.stringify(state)]
      )
      .catch((err) => console.error("Error guardando el estado en la BD:", err.message));
    return;
  }
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

const bot = new Telegraf(BOT_TOKEN);
let state = {};

function now() {
  return new Date().toLocaleString("es-ES", { timeZone: "Europe/Madrid" });
}

// Log por console.error y además en data/bot.log: la consola de
// Windows guarda la salida hasta salir con CTRL+C, así que el archivo
// es la forma de ver los logs en vivo siempre, da igual la terminal.
const LOG_FILE = path.join(__dirname, "..", "data", "bot.log");
function log(...args) {
  const line = args.map((a) => String(a)).join(" ");
  console.error(line);
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, line + "\n", "utf8");
  } catch {
    // Si no se puede escribir el archivo, la consola ya lo ha mostrado.
  }
}

function formatDuration(min) {
  if (min < 1) return "menos de 1 min";
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

async function sendAlert(text) {
  if (!ALERT_CHANNEL_ID) {
    log("[alerta sin canal] ALERT_CHANNEL_ID no configurado:", text.replace(/\n/g, " | "));
    return false;
  }
  const extra = ALERT_THREAD_ID ? { message_thread_id: ALERT_THREAD_ID } : {};
  await bot.telegram.sendMessage(ALERT_CHAT_ID, text, extra);
  return true;
}

// Argumento de un comando: todo lo que va después de "/comando".
// Quita también el "@nombrebot" si viene pegado al comando.
function getArg(ctx) {
  const parts = ctx.message.text.trim().split(/\s+/);
  return parts.slice(1).join(" ").trim();
}

// Busca un addon o un servicio por nombre (no hace falta escribirlo exacto).
function findItem(query) {
  const q = query.toLowerCase().trim();
  if (!q) return null;
  const list = [...ADDONS, ...SERVICES];
  const item =
    list.find((a) => a.name.toLowerCase() === q) ||
    list.find((a) => a.name.toLowerCase().startsWith(q)) ||
    list.find((a) => a.name.toLowerCase().includes(q)) ||
    null;
  if (!item) return null;
  return { item, kind: ADDONS.includes(item) ? "addon" : "service" };
}

function watchedNames() {
  return [...ADDONS, ...SERVICES].map((a) => a.name).join(", ");
}

// Una pasada de vigilancia. Solo avisa cuando cambia el estado:
// up -> down (tras FAILS_TO_ALERT fallos seguidos), down -> up,
// o cuando un addon cambia de versión.
// Si una revisión se queda colgada, la siguiente no se apila encima:
// se salta y se deja constancia en la consola.
let tickRunning = false;
// Bloqueos de fútbol: avisa al empezar, si aparece un addon afectado
// nuevo durante el episodio, y al levantarse. Estado en state.football.
async function checkFootball() {
  try {
    const items = [...ADDONS, ...SERVICES].filter((i) => i.url);
    const fb = await checkFootballBlocks(items, state.spanishIps || {});
    // Sin bloqueos se aprenden las IPs españolas de cada addon
    // (vía xdp.es) para cruzarlas durante el próximo episodio.
    if (!fb.active && fb.spanishIps && Object.keys(fb.spanishIps).length) {
      state.spanishIps = { ...(state.spanishIps || {}), ...fb.spanishIps };
      saveState(state);
    }
    const prev = state.football || { active: false, affected: {} };
    // Mismo estilo que /futbol: una línea por addon/servicio.
    const fmtAffected = (aff, emoji, label) =>
      Object.entries(aff)
        .map(([name, ops]) => `${emoji} ${name} — ${label} ${ops.join(", ")}`)
        .join("\n");
    if (fb.active && !prev.active) {
      const names = Object.keys(fb.affected);
      const possibleNames = Object.keys(fb.possible || {});
      await sendAlert(
        `⚽ Bloqueos de fútbol activos en España\n` +
          (names.length
            ? `${fmtAffected(fb.affected, "🔴", "bloqueado en")}\n`
            : `De momento no hay afectados confirmados.\n`) +
          (possibleNames.length
            ? `${fmtAffected(fb.possible, "🟠", "posiblemente afectado en")} (Cloudflare)\n`
            : ``) +
          `Si algo no carga, probablemente sea el bloqueo del operador, no el addon.`
      );
      state.football = { active: true, affected: fb.affected, possible: fb.possible || {}, sinceTs: Date.now() };
      saveState(state);
    } else if (fb.active && prev.active) {
      const newOnes = Object.keys(fb.affected).filter((n) => !prev.affected[n]);
      if (newOnes.length) {
        await sendAlert(
          `⚽ Bloqueos de fútbol: nuevos afectados\n${fmtAffected(
            Object.fromEntries(newOnes.map((n) => [n, fb.affected[n]])),
            "🔴",
            "bloqueado en"
          )}`
        );
      }
      // Posibles que aparecen o ganan operadores durante el episodio.
      const prevPossible = prev.possible || {};
      const worsePossible = Object.keys(fb.possible || {}).filter(
        (n) =>
          !fb.affected[n] &&
          (!prevPossible[n] ||
            fb.possible[n].some((op) => !prevPossible[n].includes(op)))
      );
      if (worsePossible.length) {
        await sendAlert(
          `⚽ Bloqueos de fútbol: posibles afectados\n${fmtAffected(
            Object.fromEntries(worsePossible.map((n) => [n, fb.possible[n]])),
            "🟠",
            "posiblemente afectado en"
          )} (Cloudflare)`
        );
      }
      state.football = { ...prev, affected: fb.affected, possible: fb.possible || {} };
      saveState(state);
    } else if (!fb.active && prev.active) {
      await sendAlert("⚽ Bloqueos de fútbol levantados. Todo debería volver a cargar con normalidad.");
      state.football = { active: false, affected: {}, possible: {}, sinceTs: null };
      saveState(state);
    }
    if (fb.active) {
      log(`  ⚽ bloqueos activos (${fb.total} IPs), afectados: ${Object.keys(fb.affected).join(", ") || "ninguno"}`);
    }
  } catch (err) {
    log("Error comprobando bloqueos de fútbol:", err && err.message ? err.message : err);
  }
}


// --- Modo inestable inteligente ---
// Si un addon/servicio cambia de estado varias veces en poco tiempo,
// deja de avisar de cada cambio y manda un único aviso de inestable.
// La detección pesa los cambios recientes más que los antiguos; el
// silencio exigido para salir se adapta al ritmo de parpadeo y escala
// si el episodio se repite. Una caída larga (3 h) avisa aunque esté
// en inestable, y los cambios durante bloqueos de fútbol no cuentan.
const HOUR_MS = 60 * 60 * 1000;

function flapScore(transitions, nowTs) {
  return transitions.reduce(
    (sum, ts) => sum + Math.exp(-(nowTs - ts) / (2 * HOUR_MS)),
    0
  );
}

async function handleTransition(name, type, alertText, downStartTs) {
  const s = state[name];
  const nowTs = Date.now();
  s.transitions = [...(s.transitions || []), nowTs].filter(
    (ts) => nowTs - ts < 24 * HOUR_MS
  );
  s.lastChangeTs = nowTs;
  if (s.unstable) {
    s.unstable.changes++;
    if (type === "down") s.unstable.episodeDownSinceTs = nowTs;
    if (type === "up" && s.unstable.episodeDownSinceTs) {
      s.unstable.downMs += nowTs - s.unstable.episodeDownSinceTs;
      s.unstable.episodeDownSinceTs = null;
    }
    return; // silencio mientras siga inestable
  }
  const footballActive = state.football && state.football.active;
  if (!footballActive && flapScore(s.transitions, nowTs) >= 2.2) {
    const recent = s.transitions.filter((ts) => nowTs - ts < 6 * HOUR_MS);
    const intervals = recent.slice(1).map((ts, i) => ts - recent[i]);
    const avg = intervals.length
      ? intervals.reduce((a, b) => a + b, 0) / intervals.length
      : HOUR_MS;
    let stableNeededMs = Math.min(6 * HOUR_MS, Math.max(HOUR_MS, avg * 3));
    const recentEpisode =
      s.lastUnstableEndTs && nowTs - s.lastUnstableEndTs < 12 * HOUR_MS;
    const episodes = recentEpisode ? (s.unstableEpisodes || 1) + 1 : 1;
    if (episodes > 1) {
      stableNeededMs = Math.min(
        12 * HOUR_MS,
        stableNeededMs * 2 ** (episodes - 1)
      );
    }
    s.unstableEpisodes = episodes;
    s.unstable = {
      sinceTs: nowTs,
      episodeStartTs: recent[0] || nowTs,
      changes: 1,
      // Cuenta también la caída que lo metió en inestable: si entra al
      // recuperarse, esa caída ya terminó; si entra al caer, sigue.
      downMs: type === "up" && downStartTs ? nowTs - downStartTs : 0,
      episodeDownSinceTs: type === "down" ? downStartTs || nowTs : null,
      stableNeededMs,
      longDownAlerted: false,
    };
    await sendAlert(
      `⚠️ ${name} está inestable\nCae y vuelve cada poco, así que no se avisará de cada cambio. Cuando se estabilice llegará un resumen.`
    );
    return;
  }
  if (alertText) await sendAlert(alertText);
}

async function checkUnstableExit(name) {
  const s = state[name];
  if (!s || !s.unstable) return false;
  const nowTs = Date.now();
  if (
    !s.up &&
    s.downSinceTs &&
    nowTs - s.downSinceTs >= 3 * HOUR_MS &&
    !s.unstable.longDownAlerted
  ) {
    s.unstable.longDownAlerted = true;
    await sendAlert(
      `🔴 ${name} lleva más de 3 horas caído\nDesde: ${s.downSince}\nYa no es parpadeo, es caída larga.`
    );
    return true;
  }
  const stableFor = nowTs - (s.lastChangeTs || s.unstable.sinceTs);
  if (stableFor >= s.unstable.stableNeededMs) {
    const u = s.unstable;
    const downMs =
      u.downMs + (u.episodeDownSinceTs ? nowTs - u.episodeDownSinceTs : 0);
    const totalMs = Math.max(1, nowTs - (u.episodeStartTs || u.sinceTs));
    const pct = Math.max(0, 100 * (1 - downMs / totalMs));
    const veces = u.changes === 1 ? "1 vez" : `${u.changes} veces`;
    const resumen = `Ha cambiado de estado ${veces}. Tiempo caído: ${formatDuration(Math.round(downMs / 60000))} (${fmtPct(pct)} online).`;
    s.unstable = null;
    s.lastUnstableEndTs = nowTs;
    s.transitions = [];
    await sendAlert(
      s.up
        ? `✅ ${name} se ha estabilizado\nLleva ${formatDuration(Math.round(stableFor / 60000))} online.\n${resumen}`
        : `🔴 ${name} sigue caído\nDesde: ${s.downSince}\n${resumen}`
    );
    return true;
  }
  return false;
}

async function tick() {
  if (tickRunning) {
    log(`[${now()}] revisión anterior todavía en curso, salto esta.`);
    return;
  }
  tickRunning = true;
  log(`[${now()}] comprobando addons y servicios...`);
  try {
  const { results: addonResults, skipped } = await checkAll(ADDONS);
  const { results: serviceResults } = await checkAllServices(SERVICES);
  const results = [...addonResults, ...serviceResults];
  for (const r of results) {
    log(`  ${r.up ? "🟢" : "🔴"} ${r.name} — ${r.up ? `${r.ms} ms${r.version ? ` (v${r.version})` : ""}` : r.error}`);
  }
  let changed = false;
  // Causa común: caídas confirmadas en esta revisión que comparten
  // hosting (mismo dominio raíz) se anuncian juntas, no una a una.
  const rootDomain = (host) =>
    host ? host.split(".").slice(-2).join(".") : null;
  const downGroups = {};
  for (const r of results) {
    const p = state[r.name];
    if (!r.up && p && p.up && (p.fails || 0) + 1 >= FAILS_TO_ALERT) {
      const item = [...ADDONS, ...SERVICES].find((i) => i.name === r.name);
      let host = p.host || null;
      if (!host && item && item.url) {
        try { host = new URL(item.url).hostname; } catch {}
      }
      const root = rootDomain(host);
      if (root) (downGroups[root] = downGroups[root] || []).push(r.name);
    }
  }
  const groupedDown = new Set(
    Object.values(downGroups).filter((g) => g.length >= 2).flat()
  );
  for (const r of results) {
    const prev = state[r.name] || { up: true, fails: 0, downSince: null, downSinceTs: null, version: null, lastDown: null };
    // Normaliza entradas antiguas: desde cuándo se vigila y el
    // historial de caídas (para /uptime). Se guarda en state.json.
    if (!prev.firstSeenTs) prev.firstSeenTs = Date.now();
    if (!Array.isArray(prev.downtime)) prev.downtime = [];
    if (r.up) {
      // Cambio de identidad o de dominio: si el manifest responde pero
      // con otro id/nombre, o redirige a otro host, hay que reinstalar.
      if (prev.manifestId && r.manifestId && prev.manifestId !== r.manifestId) {
        await sendAlert(
          `⚠️ ${r.name} ha cambiado de identidad\nAntes: ${prev.manifestName || prev.manifestId}\nAhora: ${r.manifestName || r.manifestId}\nProbablemente haya que reinstalar el addon.`
        );
      } else if (prev.host && r.host && prev.host !== r.host) {
        await sendAlert(
          `⚠️ ${r.name} ha cambiado de dominio\nAntes: ${prev.host}\nAhora: ${r.host}\nConviene actualizar el enlace de instalación del addon.`
        );
      }
      // Deja de ofrecer streams: el manifest ya no declara el recurso
      // stream que antes sí declaraba.
      if (
        Array.isArray(prev.resources) &&
        prev.resources.includes("stream") &&
        Array.isArray(r.resources) &&
        !r.resources.includes("stream")
      ) {
        await sendAlert(
          `⚠️ ${r.name} ya no ofrece streams\nSu manifest ha dejado de declarar el recurso de streams. Puede que ya no sirva para ver contenido.`
        );
      }
      // Posible secuestro: nombre nuevo con palabras de spam.
      const spamWords = ["gratis", "free premium", "casino", "crypto", "telegram", "whatsapp", "apuestas"];
      if (
        prev.manifestName &&
        r.manifestName &&
        prev.manifestName !== r.manifestName &&
        spamWords.some((w) => r.manifestName.toLowerCase().includes(w))
      ) {
        await sendAlert(
          `🚨 ${r.name} puede haber sido secuestrado\nEl manifest ahora se llama «${r.manifestName}». Por seguridad, conviene desinstalar el addon hasta que se aclare.`
        );
      }
      // Recuperación con confirmación: hacen falta 2 comprobaciones
      // buenas seguidas para anunciar que vuelve (anti-parpadeo).
      if (!prev.up && (prev.oks || 0) + 1 < FAILS_TO_ALERT) {
        state[r.name] = { ...prev, oks: (prev.oks || 0) + 1, fails: 0, manifestId: r.manifestId || prev.manifestId || null, manifestName: r.manifestName || prev.manifestName || null, host: r.host || prev.host || null, resources: r.resources || prev.resources || null, types: r.types || prev.types || null };
        if (await checkUnstableExit(r.name)) changed = true;
        if (JSON.stringify(state[r.name]) !== JSON.stringify(prev)) changed = true;
        continue;
      }
      if (!prev.up) {
        // Recuperación: guarda la caída en el historial.
        const durationMin = prev.downSinceTs ? Math.max(0, Math.round((Date.now() - prev.downSinceTs) / 60000)) : null;
        const downtime = [...prev.downtime];
        if (prev.downSinceTs) downtime.push({ sinceTs: prev.downSinceTs, untilTs: Date.now() });
        const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
        const pruned = downtime.filter((d) => d.untilTs >= cutoff).slice(-100);
        state[r.name] = {
          up: true,
          fails: 0,
          oks: 0,
          downSince: null,
          downSinceTs: null,
          version: r.version || prev.version || null,
          manifestId: r.manifestId || prev.manifestId || null,
          manifestName: r.manifestName || prev.manifestName || null,
          host: r.host || prev.host || null,
          resources: r.resources || prev.resources || null,
          types: r.types || prev.types || null,
          firstSeenTs: prev.firstSeenTs,
          downtime: pruned,
          lastDown: prev.downSince
            ? { since: prev.downSince, until: now(), durationMin }
            : prev.lastDown || null,
          transitions: prev.transitions || [],
          lastChangeTs: prev.lastChangeTs || null,
          unstable: prev.unstable || null,
          unstableEpisodes: prev.unstableEpisodes || 0,
          lastUnstableEndTs: prev.lastUnstableEndTs || null,
        };
        await handleTransition(
          r.name,
          "up",
          `🟢 ${r.name} vuelve a estar online\nRecuperado: ${now()}\nTiempo de respuesta: ${r.ms} ms`,
          prev.downSinceTs
        );
        if (prev.version && r.version && prev.version !== r.version) {
          await sendAlert(`🆕 ${r.name} nueva versión\nAntes: v${prev.version}\nAhora: v${r.version}`);
        }
      } else {
        // Sigue online: avisa solo si ha cambiado de versión.
        if (prev.version && r.version && prev.version !== r.version) {
          await sendAlert(`🆕 ${r.name} nueva versión\nAntes: v${prev.version}\nAhora: v${r.version}`);
        }
        state[r.name] = { ...prev, up: true, fails: 0, oks: 0, downSince: null, downSinceTs: null, version: r.version || prev.version || null, manifestId: r.manifestId || prev.manifestId || null, manifestName: r.manifestName || prev.manifestName || null, host: r.host || prev.host || null, resources: r.resources || prev.resources || null, types: r.types || prev.types || null };
      }
    } else {
      const fails = (prev.fails || 0) + 1;
      const downSince = prev.downSince || now();
      const downSinceTs = prev.downSinceTs || Date.now();
      state[r.name] = { ...prev, up: prev.up, fails, oks: 0, downSince, downSinceTs };
      if (prev.up && fails >= FAILS_TO_ALERT) {
        state[r.name].up = false;
        await handleTransition(
          r.name,
          "down",
          groupedDown.has(r.name)
            ? null // se anuncia junto a su grupo al final de la revisión
            : `🔴 ${r.name} caído\nDesde: ${downSince}\nError: ${r.error}`,
          downSinceTs
        );
      }
    }
    if (await checkUnstableExit(r.name)) changed = true;
    if (JSON.stringify(state[r.name]) !== JSON.stringify(prev)) changed = true;
  }
  for (const [root, names] of Object.entries(downGroups)) {
    if (names.length >= 2) {
      await sendAlert(
        `🔴 Han caído ${names.length} addons/servicios del mismo servidor (${root})\n${names.join(", ")}\nParece una caída del hosting, no de cada addon por separado.`
      );
    }
  }
  if (skipped.length) {
    log("Sin configurar (sin URL de manifest):", skipped.map((s) => s.name).join(", "));
  }
  if (changed) saveState(state);
  const down = results.filter((r) => !r.up).map((r) => r.name);
  log(`[${now()}] revisión hecha. Caídos ahora: ${down.length ? down.join(", ") : "ninguno"}`);
  await checkFootball();
  } catch (err) {
    console.error(`[${now()}] error en la revisión:`, err && err.message ? err.message : err);
  } finally {
    tickRunning = false;
  }
}

// % de tiempo online de un addon/servicio en los últimos `days` días,
// contando solo desde que se empezó a vigilar (firstSeenTs). Las caídas
// cerradas están en state[name].downtime; si está caído ahora, la caída
// abierta también cuenta hasta este momento.
function uptimePct(name, days) {
  const s = state[name];
  if (!s || !s.firstSeenTs) return null;
  const nowTs = Date.now();
  const windowStart = nowTs - days * 24 * 60 * 60 * 1000;
  const observedStart = Math.max(windowStart, s.firstSeenTs);
  const observedMs = nowTs - observedStart;
  if (observedMs <= 0) return null;
  let downMs = 0;
  for (const d of s.downtime || []) {
    const a = Math.max(d.sinceTs, observedStart);
    const b = Math.min(d.untilTs, nowTs);
    if (b > a) downMs += b - a;
  }
  if (!s.up && s.downSinceTs) {
    const a = Math.max(s.downSinceTs, observedStart);
    if (nowTs > a) downMs += nowTs - a;
  }
  return { pct: Math.max(0, 100 * (1 - downMs / observedMs)), observedMs };
}

function fmtPct(p) {
  return p.toFixed(1).replace(".", ",") + "%";
}

// --- Comandos ---
const HELP_TEXT =
  "/estado [nombre] - comprueba ahora mismo si están online (o solo uno)\n" +
  "/reportar <nombre> - avisa de que algo te falla y lo compruebo al momento\n" +
  "/comprobar <enlace> - dice si un manifest funciona o no\n" +
  "/historial [nombre] - última caída de cada addon y servicio, o de uno en concreto\n" +
  "/uptime - % de tiempo online de cada uno en los últimos 7 y 30 días\n" +
  "/futbol - si hay bloqueos de IPs por partidos y a qué addons afectan";

bot.start((ctx) =>
  ctx.reply("Bienvenido a la comunidad de Stremio & Nuvio.\n\nTutoriales: " + TUTORIALES + "\nComandos:\n" + HELP_TEXT)
);
bot.help((ctx) => ctx.reply(HELP_TEXT));

bot.command("estado", async (ctx) => {
  const arg = getArg(ctx);
  if (arg) {
    const found = findItem(arg);
    if (!found) return ctx.reply(`No conozco ese nombre. Los que vigilo son: ${watchedNames()}`);
    const { item, kind } = found;
    const msg = await ctx.reply(`Comprobando ${item.name}, un momento...`);
    const r = kind === "addon" ? await checkAddon(item) : await checkService(item);
    await ctx.telegram.editMessageText(
      ctx.chat.id,
      msg.message_id,
      undefined,
      r.up
        ? `🟢 ${r.name} — ${r.ms} ms${r.version ? ` (v${r.version})` : ""}`
        : `🔴 ${r.name} — ${r.error}`
    );
    return;
  }
  const msg = await ctx.reply("Comprobando addons y servicios, un momento...");
  const { results, skipped } = await checkAll(ADDONS);
  const { results: serviceResults } = await checkAllServices(SERVICES);
  const lines = ["<b>— Addons —</b>"];
  for (const r of results) lines.push(`${r.up ? "🟢" : "🔴"} ${r.name} — ${r.up ? `${r.ms} ms${r.version ? ` (v${r.version})` : ""}` : r.error}`);
  for (const s of skipped) lines.push(`⚪ ${s.name} — sin configurar`);
  for (const section of ["Servicios", "Aplicaciones"]) {
    lines.push(`<b>— ${section} —</b>`);
    for (const r of serviceResults) {
      const svc = SERVICES.find((s) => s.name === r.name);
      if (svc && svc.section === section) lines.push(`${r.up ? "🟢" : "🔴"} ${r.name} — ${r.up ? `${r.ms} ms` : r.error}`);
    }
  }
  await ctx.telegram.editMessageText(ctx.chat.id, msg.message_id, undefined, lines.join("\n"), { parse_mode: "HTML" });
});

bot.command("reportar", async (ctx) => {
  const arg = getArg(ctx);
  if (!arg) {
    return ctx.reply(`¿Qué te falla? Usa /reportar <nombre>, por ejemplo /reportar Torrentio.\nLos que vigilo son: ${watchedNames()}`);
  }
  const found = findItem(arg);
  if (!found) return ctx.reply(`No conozco ese nombre. Los que vigilo son: ${watchedNames()}`);
  const { item, kind } = found;
  const msg = await ctx.reply(`Comprobando ${item.name}, un momento...`);
  const r = kind === "addon" ? await checkAddon(item) : await checkService(item);
  await ctx.telegram.editMessageText(
    ctx.chat.id,
    msg.message_id,
    undefined,
    r.up
      ? `🟢 ${r.name} está online ahora mismo (${r.ms} ms). Si a ti te falla, revisa tu configuración o tu conexión.`
      : `🔴 Confirmado: ${r.name} está caído ahora mismo (${r.error}). Se sigue vigilando y se avisará en el canal cuando vuelva.`
  );
});

bot.command("comprobar", async (ctx) => {
  const arg = getArg(ctx);
  if (!arg) {
    return ctx.reply("Pásame el enlace del manifest, por ejemplo:\n/comprobar https://ejemplo.com/manifest.json");
  }
  let url = arg.trim();
  if (!/^https?:\/\//i.test(url)) url = "https://" + url;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return ctx.reply("Ese enlace no vale, revisa que sea una URL con http:// o https://");
  }
  // Si es la web del addon o el /configure, busca el manifest.
  let manifestUrl = parsed.href.replace(/\/+$/, "");
  if (manifestUrl.endsWith("/configure")) manifestUrl = manifestUrl.slice(0, -"/configure".length);
  if (!manifestUrl.endsWith("/manifest.json")) manifestUrl += "/manifest.json";

  const msg = await ctx.reply("Comprobando ese manifest, un momento...");
  const r = await checkAddon({ name: parsed.host, url: manifestUrl });
  await ctx.telegram.editMessageText(
    ctx.chat.id,
    msg.message_id,
    undefined,
    r.up
      ? `🟢 El manifest funciona\nNombre: ${r.manifestName}\nID: ${r.manifestId}\nVersión: ${r.version || "sin versión"}\nTiempo: ${r.ms} ms\nURL: ${manifestUrl}`
      : `🔴 Ese manifest no funciona\nURL: ${manifestUrl}\nError: ${r.error}`
  );
});

bot.command("historial", (ctx) => {
  const arg = getArg(ctx);
  if (arg) {
    const found = findItem(arg);
    if (!found) return ctx.reply(`No conozco ese nombre. Los que vigilo son: ${watchedNames()}`);
    const { item } = found;
    const s = state[item.name];
    if (!s) return ctx.reply(`⚪ ${item.name} — sin datos todavía`);
    const lines = [
      s.up
        ? `🟢 ${item.name} — online ahora`
        : `🔴 ${item.name} — caído desde ${s.downSince}`,
    ];
    if (s.lastDown) {
      lines.push(
        `Última caída: ${s.lastDown.since} → ${s.lastDown.until}, duró ${formatDuration(s.lastDown.durationMin ?? 0)}`
      );
    } else {
      lines.push("Sin caídas registradas.");
    }
    if (s.unstable) lines.push("⚠️ Está en modo inestable.");
    return ctx.reply(lines.join("\n"));
  }
  const historyLine = (a) => {
    const s = state[a.name];
    if (!s) return `⚪ ${a.name} — sin datos todavía`;
    if (!s.up && s.downSince) return `🔴 ${a.name} — caído desde ${s.downSince}`;
    if (s.lastDown) {
      return `• ${a.name} — última caída: ${s.lastDown.since} → ${s.lastDown.until}, duró ${formatDuration(s.lastDown.durationMin ?? 0)}`;
    }
    return `• ${a.name} — sin caídas registradas`;
  };
  const lines = ["<b>— Addons —</b>", ...ADDONS.map(historyLine)];
  for (const section of ["Servicios", "Aplicaciones"]) {
    lines.push(`<b>— ${section} —</b>`);
    for (const a of SERVICES.filter((s) => s.section === section)) lines.push(historyLine(a));
  }
  ctx.reply("Historial de caídas:\n" + lines.join("\n"), { parse_mode: "HTML" });
});

bot.command("futbol", (ctx) => {
  const fb = state.football;
  if (!fb || !fb.active) {
    return ctx.reply("⚽ Sin bloqueos de fútbol activos ahora mismo.");
  }
  const names = Object.entries(fb.affected || {});
  const possible = Object.entries(fb.possible || {});
  const lines = [
    ...(names.length
      ? names.map(([name, ops]) => `🔴 ${name} — bloqueado en ${ops.join(", ")}`)
      : ["De momento no afectan a ningún addon vigilado."]),
    ...possible.map(
      ([name, ops]) => `🟠 ${name} — posiblemente afectado en ${ops.join(", ")} (Cloudflare)`
    ),
  ];
  ctx.reply("⚽ Bloqueos de fútbol activos:\n" + lines.join("\n"));
});

bot.command("uptime", (ctx) => {
  const uptimeLine = (a) => {
    const s = state[a.name];
    const u7 = uptimePct(a.name, 7);
    const u30 = uptimePct(a.name, 30);
    if (!s || !u7 || !u30) return `⚪ ${a.name} — sin datos todavía`;
    const icon = s.up ? "🟢" : "🔴";
    // Si se vigila desde hace menos de 30 días, el % de 30 días es
    // sobre lo observado, no sobre 30 días completos: se avisa.
    const note = u30.observedMs < 30 * 24 * 60 * 60 * 1000
      ? ` (datos desde hace ${formatDuration(Math.round(u30.observedMs / 60000))})`
      : "";
    return `${icon} ${a.name} — 7 días: ${fmtPct(u7.pct)} · 30 días: ${fmtPct(u30.pct)}${note}`;
  };
  const lines = ["<b>— Addons —</b>", ...ADDONS.map(uptimeLine)];
  for (const section of ["Servicios", "Aplicaciones"]) {
    lines.push(`<b>— ${section} —</b>`);
    for (const a of SERVICES.filter((s) => s.section === section)) lines.push(uptimeLine(a));
  }
  ctx.reply("Tiempo online:\n" + lines.join("\n"), { parse_mode: "HTML" });
});



log("Arrancando Neo...");
let stateTimer;
Promise.race([
  loadState(),
  new Promise((resolve) => {
    stateTimer = setTimeout(() => {
      log("La carga del estado tarda demasiado, arranco sin él.");
      resolve({});
    }, 15000);
  }),
]).then(async (loaded) => {
  clearTimeout(stateTimer);
  state = loaded;
  log("Estado cargado, conectando con Telegram...");
  const launchBot = () => {
    bot
      .launch()
      .then(() => log("Bot conectado a Telegram."))
      .catch((err) => {
        log("Error conectando con Telegram, reintento en 30 s:", err.message);
        setTimeout(launchBot, 30000);
      });
  };
  launchBot();
  log("Revisión cada", CHECK_INTERVAL_MIN, "minutos.");
  tick(); // primera revisión al arrancar
  setInterval(tick, CHECK_INTERVAL_MIN * 60 * 1000);
});

async function shutdown(signal) {
  log(`Recibido ${signal}, apagando...`);
  try {
    bot.stop(signal);
  } catch {}
  if (pool) {
    try {
      await pool.end();
    } catch {}
  }
  process.exit(0);
}
process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
