export interface FactoryLoad {
  id: string;

  status: string;

  activeGoals: number;
}

export interface DispatchInput {

  repoId: number;

  repoLockedFactoryId: string | null;

  ownerFactoryId: string | null;

  accountLimited: boolean;
  factories: FactoryLoad[];
}

export interface DispatchResult {
  factoryId: string;
  reason: string;
}

export function dispatch(input: DispatchInput): DispatchResult | null {
  if (input.accountLimited) return null;

  const byId = new Map(input.factories.map((f) => [f.id, f]));
  const usable = (id: string | null): FactoryLoad | null => {
    if (!id) return null;
    const f = byId.get(id);
    if (!f || f.status === 'paused' || f.status === 'offline') return null;
    return f;
  };

  const locked = usable(input.repoLockedFactoryId);
  if (locked) return { factoryId: locked.id, reason: 'repo_lock' };

  const owner = usable(input.ownerFactoryId);
  if (owner) return { factoryId: owner.id, reason: 'owner_factory' };

  const candidates = input.factories
    .filter((f) => f.status !== 'running' && f.status !== 'paused')
    .sort((a, b) => a.activeGoals - b.activeGoals || (a.id < b.id ? -1 : 1));

  const pick = candidates[0];
  if (!pick) return null;
  return { factoryId: pick.id, reason: 'least_loaded' };
}
