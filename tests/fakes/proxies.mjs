// A fake of the extension's `proxies` (extension/src/proxy.js createProxies): no sockets, a fixed proxy URL, a log of admitted authorities.

export function createFakeProxies({ url = 'http://127.0.0.1:50000' } = {}) {
  const admitted = [];
  const asked = [];
  const proxy = { url, admit: (authority) => admitted.push(authority) };
  return {
    admitted,
    asked,
    for: async (serverUrl) => {
      new URL(serverUrl); // a bad setting fails like the real one
      asked.push(serverUrl);
      return proxy;
    },
  };
}
