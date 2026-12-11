export function startWorkerLeaseHeartbeat(
  leaseSeconds: number,
  renew: () => Promise<boolean>,
) {
  let pending: Promise<void> | undefined;
  let ownershipLost = false;
  const timer = setInterval(() => {
    if (pending || ownershipLost) return;
    pending = renew()
      .then((current) => { ownershipLost = !current; })
      .catch(() => {
        // Retry transient database failures. Each write still verifies the lease.
      })
      .finally(() => { pending = undefined; });
  }, leaseSeconds * 1000 / 3);
  timer.unref();

  return async () => {
    clearInterval(timer);
    await pending;
  };
}
