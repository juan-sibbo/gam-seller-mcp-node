// State-guard: file-backed stores call assertStateOwned() before every write to disk. Without an
// installed guard (unit tests, in-memory use) it does nothing.

type OwnershipCheck = () => void; // throws when ownership was lost

let check: OwnershipCheck | null = null;

export function setStateGuard(next: OwnershipCheck | null): void {
  check = next;
}

export function assertStateOwned(): void {
  if (check) check();
}
