import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { isPublicAddress, postPublic, publicUrlProblem } from "./public-fetch";

describe("only public addresses", () => {
  it("knows its own machine, private networks and the metadata address in every spelling", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "64:ff9b::7f00:1", "2002:7f00:1::", "nonsense"]) expect(isPublicAddress(ip), ip).toBe(false);
    for (const ip of ["1.1.1.1", "172.32.0.1", "8.8.8.8", "2606:4700:4700::1111"]) expect(isPublicAddress(ip), ip).toBe(true);
    for (const u of ["http://127.0.0.1:5000/x", "http://2130706433/", "http://0x7f.1/", "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://localhost/", "http://localhost./", "http://db/", "http://x.internal/", "http://169.254.169.254/latest", "ftp://example.com/", "file:///etc/passwd", "https://u:p@example.com/", "", null]) expect(publicUrlProblem(u), String(u)).not.toBeNull();
    expect(publicUrlProblem("https://hooks.example.com/a?b=c")).toBeNull();
  });
  it("a public name that leads to a private address is refused when it connects, and nothing arrives there", async () => {
    let hits = 0;
    const s = http.createServer((_q, r) => { hits++; r.end("inside"); });
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    const url = `http://hooks.example.com:${(s.address() as AddressInfo).port}/`;
    const to = (address: string) => (_h: string, _o: unknown, cb: any) => cb(null, [{ address, family: 4 }]);
    await expect(postPublic(url, { headers: {}, body: "{}", resolve: to("127.0.0.1") as any })).rejects.toThrow("public address");
    await expect(postPublic(url, { headers: {}, body: "{}", resolve: ((_h: string, _o: unknown, cb: any) => cb(null, [{ address: "1.1.1.1", family: 4 }, { address: "10.0.0.1", family: 4 }])) as any })).rejects.toThrow("public address");
    expect(hits).toBe(0);
    s.close();
  });
});
