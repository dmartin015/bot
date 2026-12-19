// Bloqueos de IPs durante partidos de fútbol en España (LaLiga).
// Datos de hayahora.futbol: listados por operador con las IPs que sus
// mediciones identifican como bloqueadas. Son observaciones de
// voluntarios, no la lista oficial: puede haber errores u omisiones.
//
// Matiz Cloudflare: con anycast, el mismo dominio devuelve IPs
// distintas según el DNS que pregunte, así que la IP vista desde el
// hosting no tiene por qué ser la que ve un usuario en España. Por
// eso se resuelve desde varios DNS públicos (DoH) además del local,
// y se distingue:
//   - afectado confirmado: alguna IP resuelta está en la lista.
//   - posiblemente afectado: el host va tras Cloudflare y hay IPs de
//     Cloudflare bloqueadas en ese operador, sin cruce exacto.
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

const DOH = [
  (host) => `https://cloudflare-dns.com/dns-query?name=${host}&type=A`,
  (host) => `https://dns.google/resolve?name=${host}&type=A`,
  (host) => `https://dns.quad9.net:5053/dns-query?name=${host}&type=A`,
];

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

// Rangos IPv4 de Cloudflare, para saber si un host va tras su CDN y
// si un operador está bloqueando IPs suyas. Se cachean en memoria.
let cfRanges = null;
async function cloudflareRanges() {
  if (cfRanges) return cfRanges;
  try {
    const res = await fetch("https://www.cloudflare.com/ips-v4", {
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return [];
    const text = await res.text();
    cfRanges = text
      .split(/\s+/)
      .filter((s) => s.includes("/"))
      .map((cidr) => {
        const [ip, bits] = cidr.split("/");
        const base = ip.split(".").reduce((n, o) => (n << 8) + Number(o), 0) >>> 0;
        const mask = bits === "0" ? 0 : (0xffffffff << (32 - Number(bits))) >>> 0;
        return { base, mask };
      });
    return cfRanges;
  } catch {
    return [];
  }
}

function isCloudflareIp(ip, ranges) {
  const n = ip.split(".").reduce((acc, o) => (acc << 8) + Number(o), 0) >>> 0;
  return ranges.some(({ base, mask }) => (n & mask) === (base & mask));
}

// Todas las IPs A que devuelven el DNS local y los públicos por DoH.
async function resolveAll(host) {
  const ips = new Set();
  try {
    for (const ip of await dns.resolve4(host)) ips.add(ip);
  } catch {}
  await Promise.all(
    DOH.map(async (url) => {
      try {
        const res = await fetch(url(host), {
          headers: { accept: "application/dns-json" },
          signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) return;
        const json = await res.json();
        for (const ans of json.Answer || []) {
          if (ans.type === 1 && IP_RE.test(ans.data)) ips.add(ans.data);
        }
      } catch {}
    })
  );
  return [...ips];
}

// items: [{ name, url }]
// -> { active, total, affected: {nombre:[operadores]},
//      possible: {nombre:[operadores]} }
async function checkFootballBlocks(items) {
  const { byOperator, total } = await fetchBlocked();
  const affected = {};
  const possible = {};
  if (total > 0) {
    const ranges = await cloudflareRanges();
    // Operadores con alguna IP de Cloudflare bloqueada.
    const cfBlockedOps = OPERATORS.map((o) => o.name).filter(
      (op) =>
        byOperator[op] &&
        [...byOperator[op]].some((ip) => isCloudflareIp(ip, ranges))
    );
    for (const item of items) {
      let host;
      try {
        host = new URL(item.url).hostname;
      } catch {
        continue;
      }
      const ips = await resolveAll(host);
      if (!ips.length) continue;
      const ops = OPERATORS.map((o) => o.name).filter(
        (op) => byOperator[op] && ips.some((ip) => byOperator[op].has(ip))
      );
      if (ops.length) {
        affected[item.name] = ops;
        continue;
      }
      const behindCf = ips.some((ip) => isCloudflareIp(ip, ranges));
      if (behindCf && cfBlockedOps.length) possible[item.name] = cfBlockedOps;
    }
  }
  return { active: total > 0, total, affected, possible };
}

module.exports = { checkFootballBlocks, OPERATORS };
