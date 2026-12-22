type Nodes = { peers: { nodeId: string; online: boolean }[] };

/**
 * True when a magic packet would do nothing: every target is a peer known to be online. A wake target and its node
 * share the name (`server.nodeId` on the PC). Anything unknown keeps the wake on offer.
 */
export function allAwake(targets: string[], nodes: Nodes | undefined): boolean {
  return targets.length > 0 && targets.every((target) => nodes?.peers.some((p) => p.nodeId === target && p.online));
}
