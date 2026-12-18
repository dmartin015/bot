// Bloqueos de IPs durante partidos de fútbol en España (LaLiga).
// Datos de hayahora.futbol: listados por operador con las IPs que sus
// mediciones identifican como bloqueadas. Son observaciones de
// voluntarios, no la lista oficial: puede haber errores u omisiones.
// Se cruzan con las IPs (DNS A) de los addons/servicios vigilados.
const dns = require("dns").promises;

const OPERATORS = [
  { name: "Movistar", file: "blocked-movistar.txt" },
  { name: "DIGI", file: "blocked-digi.txt" },
  { name: "Vodafone", file: "blocked-vodafone.txt" },
  { name: "Orange", file: "blocked-orange.txt" },
  { name: "MásMóvil", file: "blocked-masmovil.txt" },
];
const BASE = "https://hayahora.futbol/estado/";
const IP_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;

async function fetchBlocked() {
  const byOperator = {};
  let total = 0;
  for (const op of OPERATORS) {
    try {
      const res = await fetch(BASE + op.file, {
        headers: { "User-Agent": "stremio-nuvio-bot (monitor de bloqueos)" },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) continue;
      const text = await res.text();
      const ips = new Set(
        text.split(/\s+/).map((s) => s.trim()).filter((s) => IP_RE.test(s))
      );
      byOperator[op.name] = ips;
      total += ips.size;
    } catch {
      // Si un listado falla, se sigue con los demás.
    }
  }
  return { byOperator, total };
}

// items: [{ name, url }] -> { active, total, affected: { nombre: [operadores] } }
async function checkFootballBlocks(items) {
  const { byOperator, total } = await fetchBlocked();
  const affected = {};
  if (total > 0) {
    for (const item of items) {
      let host;
      try {
        host = new URL(item.url).hostname;
      } catch {
        continue;
      }
      let ips = [];
      try {
        ips = await dns.resolve4(host);
      } catch {
        continue;
      }
      const ops = OPERATORS.map((o) => o.name).filter(
        (op) => byOperator[op] && ips.some((ip) => byOperator[op].has(ip))
      );
      if (ops.length) affected[item.name] = ops;
    }
  }
  return { active: total > 0, total, affected };
}

module.exports = { checkFootballBlocks, OPERATORS };
