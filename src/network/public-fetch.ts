import { lookup } from "node:dns";
import { isIP, type LookupFunction } from "node:net";
import ipaddr from "ipaddr.js";
import { Agent } from "undici";

export function isPublicAddress(address: string): boolean {
  try {
    const parsed = ipaddr.process(address);
    return parsed.range() === "unicast";
  } catch {
    return false;
  }
}
export function normalizePublicBaseUrl(
  value: string | null | undefined,
): string {
  if (!value || value.length > 2000)
    throw new Error("自定义地址必须为公开 HTTPS 地址");
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new Error("自定义地址格式非法");
  }
  const h = u.hostname.toLowerCase();
  if (
    u.protocol !== "https:" ||
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    (u.port && u.port !== "443") ||
    isIP(h.replace(/^\[|\]$/g, "")) ||
    !h.includes(".") ||
    /(^|\.)(localhost|local|internal|lan|test|invalid)$/.test(h) ||
    !/^([a-z0-9-]+\.)+[a-z0-9-]+$/.test(h)
  )
    throw new Error("自定义地址仅允许公开 HTTPS 域名和默认端口");
  return u.href.replace(/\/+$/, "");
}
/** Resolve and validate the very addresses used by the TCP connector, including Node's all-addresses mode. */
export function createPublicLookup(
  resolve: typeof lookup = lookup,
): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname, { all: true, verbatim: true }, (error, addresses) => {
      if (
        error ||
        !addresses.length ||
        addresses.some((a) => !isPublicAddress(a.address))
      ) {
        callback(new Error("Provider DNS 地址不在允许的公网范围"), "", 4);
        return;
      }
      const chosen =
        addresses.find((a) => !options.family || a.family === options.family) ??
        addresses[0]!;
      if (options.all) callback(null, addresses);
      else callback(null, chosen.address, chosen.family);
    });
  };
}
const dispatcher = new Agent({ connect: { lookup: createPublicLookup() } });
export const publicProviderFetch: typeof fetch = (input, init) => {
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  normalizePublicBaseUrl(url);
  return fetch(input, {
    ...init,
    redirect: "error",
    dispatcher,
  } as unknown as RequestInit);
};
