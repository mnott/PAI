import { describe, expect, it } from "vitest";
import { effectiveBind, resolveBindAddress, vmBridgeAddress, withTokenForRemotePeers } from "./cockpit-auth.js";

const run = (peer: string, url: string, headers: Record<string, string> = {}) => {
  let inner = 0;
  const res = { status: 0, writeHead(s: number) { this.status = s; }, setHeader() {}, end() {} };
  const h = withTokenForRemotePeers("secret", () => { inner++; return true; });
  h({ url, headers, socket: { remoteAddress: peer } } as never, res as never);
  return { status: res.status, inner };
};

describe("cockpit on the VM bridge", () => {
  it("non-loopback without token is 401, with token passes, loopback needs none", () => {
    expect(run("192.168.64.5", "/cockpit")).toEqual({ status: 401, inner: 0 });
    expect(run("192.168.64.5", "/cockpit?token=wrong").status).toBe(401);
    expect(run("192.168.64.5", "/cockpit?token=secret")).toMatchObject({ inner: 1 });
    expect(run("192.168.64.5", "/cockpit/data", { authorization: "Bearer secret" }).inner).toBe(1);
    expect(run("127.0.0.1", "/cockpit")).toEqual({ status: 0, inner: 1 });
  });
  it("default bind stays loopback; vmbridge resolves the bridge interface", () => {
    expect(effectiveBind(undefined, {})).toBe("loopback");
    expect(resolveBindAddress(effectiveBind(undefined, {}))).toBe("127.0.0.1");
    expect(effectiveBind("loopback", { PAI_COCKPIT_BIND: "vmbridge" })).toBe("vmbridge");
    const ifs = () => ({ en0: [{ family: "IPv4", address: "10.0.0.2" }], bridge100: [{ family: "IPv4", address: "192.168.64.1" }] }) as never;
    expect(vmBridgeAddress(ifs)).toBe("192.168.64.1");
    expect(resolveBindAddress("vmbridge", ifs)).toBe("192.168.64.1");
    expect(resolveBindAddress("vmbridge", () => ({}))).toBeNull();
  });
});
