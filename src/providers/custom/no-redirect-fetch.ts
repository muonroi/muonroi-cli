/**
 * A fetch that refuses to follow redirects. A custom provider's key travels in request headers
 * (`x-api-key` is forwarded across origins by fetch implementations, `Authorization` only some of the
 * time), so a gateway that 3xx-redirects must fail loudly instead of handing the key to another host.
 * Every init field of the caller (signal, headers, body, ...) is preserved; only `redirect` is forced.
 */
export function refuseRedirects(base?: typeof fetch): typeof fetch {
  const wrapped = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
    (base ?? fetch)(input, { ...init, redirect: "error" });
  return wrapped as typeof fetch;
}
