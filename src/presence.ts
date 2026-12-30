import type { CharacterId, OfficeAgent, PublicOfficeSeatId } from './core.ts';
import type { ResidentOfficeTopology as OfficeTopology } from './residentLayout.ts';
import { PUBLIC_DESK_IDS, PUBLIC_TABLE_SEAT_IDS } from './core.ts';
import { createOnDemandPresenceTracker } from './onDemandPresence.ts';
import type { OnDemandSource } from './onDemandPresence.ts';

/** Public presentation metadata only; never credentials. */
export interface PresenceMapping {
  sourceKinds?: Record<string, string>;
  onDemandSources?: Record<string, OnDemandSource>;
  sourceCharacters?: Record<string, CharacterId>;
  instanceCharacters?: Record<string, CharacterId>;
  /** Explicit [sourceId, member_name] appearance fallback when provider is absent. */
  sourceMemberCharacters?: Record<string, CharacterId>;
  sourceLabels?: Record<string, string>;
}

const providerCharacters: readonly (readonly [string, CharacterId])[] = [
  ['openai', 'chatgpt'], ['codex', 'chatgpt'], ['chatgpt', 'chatgpt'], ['azure-openai', 'chatgpt'], ['azure-openai-responses', 'chatgpt'],
  ['deepseek', 'deepseek'],
  ['xai', 'grok'], ['x-ai', 'grok'], ['grok', 'grok'],
  ['google', 'gemini'], ['gemini', 'gemini'], ['google-gemini-cli', 'gemini'], ['google-antigravity', 'gemini'], ['antigravity', 'gemini'], ['agy', 'gemini'],
];

/** Appearance only: never infer source identity or collaboration from provider. */
export function providerCharacter(provider: unknown): CharacterId | undefined {
  if (typeof provider !== 'string') return undefined;
  const key = provider.trim().toLowerCase();
  for (const [alias, character] of providerCharacters) {
    if (!key.endsWith(alias)) continue;
    const start = key.length - alias.length;
    if (start === 0 || !/[a-z0-9]/.test(key[start - 1])) return character;
  }
  return undefined;
}

const modelCharacters = new Map<string, CharacterId>([
  ['openai', 'chatgpt'], ['codex', 'chatgpt'], ['chatgpt', 'chatgpt'], ['gpt', 'chatgpt'],
  ['deepseek', 'deepseek'],
  ['xai', 'grok'], ['grok', 'grok'],
  ['google', 'gemini'], ['gemini', 'gemini'], ['antigravity', 'gemini'], ['agy', 'gemini'],
]);

/** Model-family appearance fallback; delimited tokens only, e.g. deepseek-v4.1-flash. */
export function modelCharacter(model: unknown): CharacterId | undefined {
  if (typeof model !== 'string') return undefined;
  for (const token of model.trim().toLowerCase().split(/[^a-z0-9]+/)) {
    const character = modelCharacters.get(token);
    if (character) return character;
  }
  return undefined;
}

export function presenceStatus(status: OfficeAgent['status']): OfficeAgent['status'] {
  return status === 'stopping' ? 'offline' : status;
}

export function presenceTopology(agents: readonly OfficeAgent[], config: PresenceMapping = {}): OfficeTopology {
  // Resident identity is explicit source configuration, independent of model appearance.
  const isHotspot = (agent: OfficeAgent) => own(config.sourceKinds, agent.source) === 'hotspot';
  const isDevops = (agent: OfficeAgent) => own(config.sourceKinds, agent.source) === 'devops';
  const isDedicated = (agent: OfficeAgent) => isHotspot(agent) || isDevops(agent);
  const uniqueFresh = (matches: (agent: OfficeAgent) => boolean) => {
    const candidates = agents.filter(a => matches(a) && a.sourceFreshness === 'fresh' && a.status !== 'offline');
    if (candidates.length === 1) return candidates[0].id;
    const retained = agents.filter(matches);
    return candidates.length === 0 && retained.length === 1 ? retained[0].id : undefined;
  };
  const github = uniqueFresh(a => !isDedicated(a) && a.character === 'github');
  const hotspot = uniqueFresh(isHotspot);
  const devops = uniqueFresh(isDevops);
  return {
    selfAgentId: uniqueFresh(a => !isDedicated(a) && a.character === 'self') ?? '__unbound_owner__', childAgentIds: [],
    ...(github ? { githubAgentId: github } : {}),
    ...(devops ? { devopsAgentId: devops } : {}),
    ...(hotspot ? { hotspotAgentId: hotspot } : {}),
    team: { layout: 'independent-desks', memberIds: agents.filter(a => !isDedicated(a) && a.character !== 'self' && a.character !== 'github' && (a.sourceFreshness === 'fresh' || a.status === 'offline')).map(a => a.id).sort() },
  };
}

export function presenceCollaboration(data: { member_name: string; task_type?: unknown; task_name?: unknown }, kind?: string): OfficeAgent['collaboration'] {
  const registered = ['DeckZ 协作 PI', 'DeckZ 长线协作 PI', 'Desk 协作 PI'].includes(data.member_name);
  if (kind !== 'pi-collaboration' && !registered && data.task_type !== 'coding_collaboration') return undefined;
  return { group: typeof data.task_name === 'string' && data.task_name.trim() ? data.task_name.trim() : null };
}

/** Browser-local state: surviving instances keep their seats across reconnects. */
export function createPresenceSeatAllocator() {
  const seats = new Map<string, PublicOfficeSeatId>();
  const tables = new Map<string, number>();
  return (topology: OfficeTopology, agents: readonly OfficeAgent[] = []): OfficeTopology => {
    const members = new Set(topology.team.memberIds);
    for (const id of seats.keys()) if (!members.has(id)) seats.delete(id);
    const groups = new Map<string, string[]>();
    for (const agent of agents) {
      const group = agent.collaboration?.group;
      if (!members.has(agent.id) || !group) continue;
      const ids = groups.get(group) ?? [];
      ids.push(agent.id); groups.set(group, ids);
    }
    for (const group of tables.keys()) if (!groups.has(group)) tables.delete(group);
    for (const group of [...groups.keys()].sort()) {
      if (!tables.has(group)) {
        const table = [1, 2].find(n => ![...tables.values()].includes(n));
        if (table) tables.set(group, table);
      }
    }
    const desired = new Map<string, PublicOfficeSeatId>();
    const reserved = new Set<PublicOfficeSeatId>();
    for (const [group, table] of tables) {
      const slots = PUBLIC_TABLE_SEAT_IDS.filter(id => id.startsWith(`public-table-${table}-`));
      slots.forEach(id => reserved.add(id));
      const ids = groups.get(group)!;
      for (const id of ids) {
        const previous = seats.get(id);
        if (previous && slots.includes(previous)) { desired.set(id, previous); slots.splice(slots.indexOf(previous), 1); }
      }
      for (const id of ids.sort()) if (!desired.has(id) && slots.length) desired.set(id, slots.shift()!);
    }
    for (const [id, seat] of seats) {
      if ((reserved.has(seat) && desired.get(id) !== seat) || (desired.has(id) && desired.get(id) !== seat)) seats.delete(id);
    }
    for (const [id, seat] of desired) seats.set(id, seat);
    const used = new Set(seats.values());
    const free = [...PUBLIC_DESK_IDS, ...PUBLIC_TABLE_SEAT_IDS].filter(id => !used.has(id) && !reserved.has(id));
    for (const id of topology.team.memberIds) {
      if (seats.has(id)) continue;
      const seat = free.shift();
      if (seat) seats.set(id, seat);
    }
    return { ...topology, team: { ...topology.team, seatAssignments: Object.fromEntries(seats) } };
  };
}

const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('contract');
  return value as Record<string, unknown>;
};
const text = (value: unknown): string | null => {
  if (value == null) return null;
  if (typeof value !== 'string' || value.length > 1024) throw new Error('contract');
  return value;
};
const own = <T>(map: Record<string, T> | undefined, key: string): T | undefined =>
  map && Object.hasOwn(map, key) ? map[key] : undefined;

/** The collector's raw full snapshot is converted locally, never by an Office server. */
export function normalizePresence(input: unknown, config: PresenceMapping = {}, allocateSeats = createPresenceSeatAllocator(), trackOnDemand = createOnDemandPresenceTracker()) {
  const body = record(input);
  if (body.version !== 1 || body.persistence !== 'memory' || body.complete !== true || typeof body.processId !== 'string' || !body.processId ||
      !Array.isArray(body.instances) || body.instances.length > 128 || typeof body.staleAfterMs !== 'number' || !Number.isFinite(body.staleAfterMs) || body.staleAfterMs <= 0) throw new Error('contract');
  const processId = body.processId, staleAfterMs = body.staleAfterMs;
  const reportedAgents: OfficeAgent[] = body.instances.map((value: unknown) => {
    const row = record(value), d = record(row.data);
    if (typeof row.sourceId !== 'string' || !row.sourceId || typeof row.instanceId !== 'string' || !row.instanceId || d.instance_id !== row.instanceId ||
        typeof d.member_name !== 'string' || d.member_name.length > 1024 ||
        typeof row.status !== 'string' || !['idle', 'working', 'waiting', 'stopping', 'unknown'].includes(row.status) ||
        typeof row.freshness !== 'string' || !['fresh', 'stale'].includes(row.freshness) || typeof row.ageMs !== 'number' || !Number.isFinite(row.ageMs) || row.ageMs < 0) throw new Error('contract');
    const ttl = own(config.onDemandSources, row.sourceId)?.taskTimeoutMs ?? row.staleAfterMs ?? staleAfterMs;
    if (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl <= 0) throw new Error('contract');
    const kind = own(config.sourceKinds, row.sourceId);
    const mapped = own(config.instanceCharacters, JSON.stringify([row.sourceId, row.instanceId])) ?? own(config.sourceCharacters, row.sourceId) ??
      (kind === 'auto-fix' ? 'github' : kind === 'self' ? 'self' : undefined) ?? providerCharacter(d.provider) ??
      (d.provider == null ? own(config.sourceMemberCharacters, JSON.stringify([row.sourceId, d.member_name])) : undefined) ??
      modelCharacter(d.model);
    const character: CharacterId = mapped && ['self', 'github', 'deepseek', 'chatgpt', 'grok', 'gemini'].includes(mapped) ? mapped : 'unknown';
    return {
      id: JSON.stringify([row.sourceId, row.instanceId]), identity: { sourceId: row.sourceId, instanceId: row.instanceId, collectorEpoch: processId },
      name: d.member_name, character,
      // Collector freshness may mask the original completion event on a retained row.
      status: presenceStatus(own(config.onDemandSources, row.sourceId) && row.status === 'unknown' && d.status === 'stopping'
        ? 'stopping' : row.status as OfficeAgent['status']),
      source: row.sourceId, sourceLabel: text(own(config.sourceLabels, row.sourceId)), observedAt: text(row.receivedAt),
      sourceFreshness: row.freshness as OfficeAgent['sourceFreshness'], validForMs: Math.max(1, ttl - row.ageMs), latestUserRequest: null,
      collaboration: presenceCollaboration({ member_name: d.member_name, task_name: d.task_name, task_type: d.task_type }, kind),
      task: { name: text(d.task_name), type: text(d.task_type), startedAt: text(d.task_started_at), detail: text(d.status_detail) },
      provider: text(d.provider), model: text(d.model), repo: text(d.repo),
    };
  });
  if (new Set(reportedAgents.map(a => a.id)).size !== reportedAgents.length) throw new Error('duplicate');
  const agents = trackOnDemand(reportedAgents, config.onDemandSources);
  return {
    topology: allocateSeats(presenceTopology(agents, config), agents),
    snapshot: { agents, receivedAt: new Date().toISOString(), identityCoverage: 'complete' as const,
      coverage: `${reportedAgents.length} 个授权范围内保留实例；按需服务的待命来自配置，不代表已验证健康。协作按上报组名展示，不代表父子关系。空列表不代表全部退出。未配置类别的实例显示未知外观。` },
  };
}
