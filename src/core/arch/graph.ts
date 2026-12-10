// Small graph helpers over adjacency lists of integer ids. No recursion, so a deep dependency chain cannot overflow the stack.

/** Strongly connected components with at least two members (or a self-loop), by Tarjan's algorithm. */
export function cycles(adjacency: ReadonlyArray<readonly number[]>): number[][] {
  const n = adjacency.length
  const index = new Int32Array(n).fill(-1)
  const low = new Int32Array(n)
  const onStack = new Uint8Array(n)
  const stack: number[] = []
  const out: number[][] = []
  let counter = 0

  for (let root = 0; root < n; root++) {
    if (index[root] !== -1) continue
    // Each frame is a node plus how far through its neighbours we are.
    const frames: Array<{ v: number; next: number }> = [{ v: root, next: 0 }]
    index[root] = low[root] = counter++
    stack.push(root)
    onStack[root] = 1
    while (frames.length > 0) {
      const frame = frames[frames.length - 1]
      const neighbours = adjacency[frame.v]
      if (frame.next < neighbours.length) {
        const w = neighbours[frame.next++]
        if (w < 0 || w >= n) continue
        if (index[w] === -1) {
          index[w] = low[w] = counter++
          stack.push(w)
          onStack[w] = 1
          frames.push({ v: w, next: 0 })
        } else if (onStack[w]) {
          low[frame.v] = Math.min(low[frame.v], index[w])
        }
        continue
      }
      frames.pop()
      if (frames.length > 0) {
        const parent = frames[frames.length - 1].v
        low[parent] = Math.min(low[parent], low[frame.v])
      }
      if (low[frame.v] === index[frame.v]) {
        const members: number[] = []
        for (;;) {
          const w = stack.pop() as number
          onStack[w] = 0
          members.push(w)
          if (w === frame.v) break
        }
        if (members.length > 1 || adjacency[frame.v].includes(frame.v)) out.push(members.sort((a, b) => a - b))
      }
    }
  }
  return out
}

/** One concrete cycle through `members` (shortest from the smallest member back to itself), for showing the loop. */
export function cyclePath(adjacency: ReadonlyArray<readonly number[]>, members: readonly number[]): number[] {
  if (members.length === 0) return []
  const inside = new Set(members)
  const start = members[0]
  const previous = new Map<number, number>()
  const queue = [start]
  for (let head = 0; head < queue.length; head++) {
    const v = queue[head]
    for (const w of adjacency[v]) {
      if (!inside.has(w)) continue
      if (w === start) {
        const path = [v]
        for (let p = v; p !== start; ) {
          p = previous.get(p) as number
          path.push(p)
        }
        return path.reverse()
      }
      if (!previous.has(w)) {
        previous.set(w, v)
        queue.push(w)
      }
    }
  }
  return [start]
}

/** Nodes reachable from `from` following `neighbours`, including `from`. */
export function reachable(from: number, neighbours: (v: number) => Iterable<number>): Set<number> {
  const seen = new Set<number>([from])
  const queue = [from]
  for (let head = 0; head < queue.length; head++) {
    for (const w of neighbours(queue[head])) {
      if (!seen.has(w)) {
        seen.add(w)
        queue.push(w)
      }
    }
  }
  return seen
}
