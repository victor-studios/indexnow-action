// No test may reach the real IndexNow API or any other outside host.
// Every network call in the suite goes to a server on 127.0.0.1 or to an injected fake.
const realFetch = globalThis.fetch;

globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (url.hostname !== "127.0.0.1") {
    return Promise.reject(new Error(`Test tried to reach ${url.host}; only 127.0.0.1 is allowed`));
  }
  return realFetch(input, init);
}) as typeof fetch;
