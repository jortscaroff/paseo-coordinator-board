export function moveItem<T>(items: readonly T[], from: number, to: number): T[] {
  if (from < 0 || from >= items.length || to < 0 || to >= items.length || from === to) return [...items];
  const next = [...items];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}

export function nearestOrderIndex(centers: readonly number[], y: number): number {
  if (!centers.length) return -1;
  let target = 0;
  let distance = Math.abs(y - centers[0]);
  for (let index = 1; index < centers.length; index++) {
    const nextDistance = Math.abs(y - centers[index]);
    if (nextDistance < distance) {
      target = index;
      distance = nextDistance;
    }
  }
  return target;
}

export function sameOrder<T>(left: readonly T[], right: readonly T[], key: (item: T) => string): boolean {
  return left.length === right.length && left.every((item, index) => key(item) === key(right[index]));
}

export function completeDragOrder<T>(original: readonly T[], moved: readonly T[], key: (item: T) => string, options: {
  disabled?: boolean; cancelled?: boolean;
} = {}): T[] | null {
  if (options.disabled || options.cancelled || sameOrder(original, moved, key)) return null;
  return [...moved];
}
