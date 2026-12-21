export const isRead = (request) => ["snapshot", "scroll", "wait"].includes(request.action);

// A grant is never shared by a worker, an alternative model, or a replacement document.
export function owner(actor, documentId) {
  return JSON.stringify([actor.instance, actor.session, actor.role, actor.provider, actor.model, documentId]);
}
export function createGrants() {
  let reader = null,
    snapshotOwner = null;
  return {
    needsApproval(identity, role, request) {
      if (request.ref && snapshotOwner !== identity) throw new Error("Take a snapshot in this session first.");
      return role !== "orchestrator" || reader !== identity || !isRead(request);
    },
    complete(identity, role, request) {
      if (role === "orchestrator" && isRead(request)) reader = identity;
      if (request.action === "snapshot") snapshotOwner = identity;
      if (!isRead(request)) snapshotOwner = null;
    },
    clear() {
      reader = null;
      snapshotOwner = null;
    },
  };
}
