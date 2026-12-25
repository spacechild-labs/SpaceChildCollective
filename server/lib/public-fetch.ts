import http from "node:http";
import https from "node:https";
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { BlockList, isIP } from "node:net";

/**
 * POST to an address a member typed in. Only public addresses: never this machine, its private networks or a cloud's
 * metadata address. The check is made on the address the connection really uses, so a name that answers differently the
 * second time does not pass. Redirects are not followed.
 */
const closed = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) closed.addSubnet(net, bits, "ipv4");
const openV6 = new BlockList();
openV6.addSubnet("2000::", 3, "ipv6");
// Inside 2000::/3, but a way back to an IPv4 address or for documentation only.
const closedV6 = new BlockList();
for (const [net, bits] of [["2001::", 32], ["2001:db8::", 32], ["2002::", 16]] as const) closedV6.addSubnet(net, bits, "ipv6");

export function isPublicAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return !closed.check(ip, "ipv4");
  // IPv6: only what is handed out as public (this leaves out ::1, fc00::/7, fe80::/10, ::ffff:a.b.c.d and 64:ff9b::/96).
  if (kind === 6) return openV6.check(ip, "ipv6") && !closedV6.check(ip, "ipv6");
  return false;
}

/** Null when a webhook may use this URL; otherwise why not. A name is checked again when it is connected to. */
export function publicUrlProblem(raw: unknown): string | null {
  let u: URL;
  try { u = new URL(String(raw ?? "")); } catch { return "the webhook url is missing or is not a url"; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return "the webhook url must be http or https";
  if (u.username || u.password) return "the webhook url must not contain a user name or password";
  const host = u.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (isIP(host) ? !isPublicAddress(host) : host === "localhost" || !host.includes(".") || /\.(localhost|local|internal|lan|home|arpa)$/.test(host)) {
    return "the webhook url must be a public address";
  }
  return null;
}

type Resolve = (host: string, opts: { all: true }, cb: (err: Error | null, addresses: LookupAddress[]) => void) => void;

const MAX_BODY = 64 * 1024;

export async function postPublic(
  url: string,
  opts: { headers: Record<string, string>; body: string; timeoutMs?: number; resolve?: Resolve },
): Promise<{ status: number; text: string }> {
  const problem = publicUrlProblem(url);
  if (problem) throw new Error(problem);
  const resolve = opts.resolve ?? (dnsLookup as unknown as Resolve);
  const timeoutMs = Math.min(30_000, Math.max(1_000, Number(opts.timeoutMs) || 10_000));
  const u = new URL(url);
  return new Promise((ok, bad) => {
    const req = (u.protocol === "https:" ? https : http).request(u, {
      method: "POST",
      agent: false,
      headers: { ...opts.headers, "Content-Length": String(Buffer.byteLength(opts.body)) },
      lookup: ((host: string, o: any, cb: any) => {
        resolve(host, { all: true }, (err, found) => {
          if (err) return cb(err);
          if (!found.length || found.some((a) => !isPublicAddress(a.address))) return cb(new Error("the webhook url must be a public address"));
          if (o?.all) cb(null, found); else cb(null, found[0].address, found[0].family);
        });
      }) as any,
    }, (res) => {
      const parts: Buffer[] = [];
      let n = 0;
      const done = () => { clearTimeout(timer); ok({ status: res.statusCode ?? 0, text: Buffer.concat(parts).toString("utf8") }); };
      res.on("data", (c: Buffer) => { n += c.length; parts.push(c); if (n >= MAX_BODY) { done(); req.destroy(); } });
      res.on("end", done);
      res.on("error", (e) => { clearTimeout(timer); bad(e); });
    });
    const timer = setTimeout(() => req.destroy(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
    req.on("error", (e) => { clearTimeout(timer); bad(e); });
    req.end(opts.body);
  });
}
