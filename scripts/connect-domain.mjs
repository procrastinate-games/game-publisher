import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { Resolver } from 'node:dns/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { validateManifest } from './schema.mjs';

const zone = 'procrastinate.games';

async function waitForAuthoritativeDns(hostname, {
  resolverFactory = () => new Resolver({timeout: 2000, tries: 1}),
  timeoutMs = 120000,
  pollIntervalMs = 2000,
  sleepImpl = (ms, signal) => sleep(ms, undefined, {signal}),
} = {}) {
  const resolvers = [];
  const controller = new AbortController();
  const timeoutError = new Error(`Timed out after ${timeoutMs} ms waiting for authoritative DNS for ${hostname}; HTTPS verification has not started`);
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(timeoutError), timeoutMs);
  });
  function makeResolver() {
    const resolver = resolverFactory();
    resolvers.push(resolver);
    return resolver;
  }
  async function addresses(resolver, name) {
    if (controller.signal.aborted) throw timeoutError;
    const results = await Promise.allSettled([resolver.resolve4(name), resolver.resolve6(name)]);
    return results.flatMap(result => result.status === 'fulfilled' ? result.value : []);
  }
  try {
    await Promise.race([deadline, (async () => {
      // Recursive DNS is used only for the zone and its nameservers, never the new host.
      const discovery = makeResolver();
      const nameservers = await discovery.resolveNs(zone);
      if (!nameservers.length) throw new Error(`No authoritative nameservers found for ${zone}`);
      const authorities = await Promise.all(nameservers.map(async name => {
        const servers = await addresses(discovery, name);
        if (controller.signal.aborted) throw timeoutError;
        if (!servers.length) throw new Error(`No addresses found for authoritative nameserver ${name}`);
        const resolver = makeResolver();
        resolver.setServers(servers);
        return resolver;
      }));
      while (!controller.signal.aborted) {
        const ready = await Promise.all(authorities.map(async resolver => (await addresses(resolver, hostname)).length > 0));
        if (ready.every(Boolean)) return;
        await sleepImpl(pollIntervalMs, controller.signal);
      }
    })()]);
  } finally {
    clearTimeout(timer);
    controller.abort();
    for (const resolver of resolvers) resolver.cancel();
  }
}

export async function connectDomain({repo, manifest, accountId, token, fetchImpl = fetch, dnsOptions}) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(repo ?? '') || repo.length > 60) throw new Error('Invalid repository name');
  validateManifest(manifest, repo);
  if (manifest.status === 'draft' || manifest.useCustomDomain !== true) return;
  if (!accountId || !token) throw new Error('Missing Cloudflare deployment credentials');
  const hostname = `${repo}.${zone}`;
  const service = `pg-${repo}`;
  const path = `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/domains`;
  async function request(method, body) {
    const response = await fetchImpl(path, {
      method,
      headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
      ...(body ? {body: JSON.stringify(body)} : {}),
      signal: AbortSignal.timeout(30000),
    });
    const data = await response.json();
    // Do not print credentials, request headers, or response bodies.
    if (!response.ok || !data.success) throw new Error(`Custom-domain ${method} failed: HTTP ${response.status}; check Workers Scripts Write permissions and the active platform zone`);
    return data.result;
  }
  const domains = await request('GET');
  const existing = domains.find(d => d.hostname === hostname);
  if (existing && existing.service !== service) throw new Error(`${hostname} is attached to another Worker; refusing to replace it`);
  if (!existing || existing.enabled !== true) {
    await request('PUT', {hostname, service, zone_id: 'e1c104370a5c1d78a7e76190bc7b236b', enabled: true, previews_enabled: false});
    console.log(`Waiting for authoritative DNS: ${hostname}`);
    await waitForAuthoritativeDns(hostname, dnsOptions);
  }
  console.log(`Custom domain configured: https://${hostname}/ (Worker ${service})`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await connectDomain({
    repo: process.env.GITHUB_REPOSITORY?.split('/')[1],
    manifest: JSON.parse(readFileSync('dist/game.json', 'utf8')),
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
    token: process.env.CLOUDFLARE_API_TOKEN,
  });
}
