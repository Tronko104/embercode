// Load-aware limits for parallel exit searching. The helper runs on the same
// machine as EmberCode: before opening more VPN Gate tunnels or Tor circuits it
// checks the host load and never opens more than the CPU can handle.
import os from "node:os"

export const MIN_TEST_CONCURRENCY = 8
export const MAX_TEST_CONCURRENCY = 16
export const MIN_TOR_PARALLEL = 4
export const MAX_TOR_PARALLEL = 8

/** Reads the 1-minute load average and CPU count of the host. */
export function readHostLoad({ loadavg = null, cpus = null } = {}) {
  let values = loadavg
  if (!Array.isArray(values)) {
    try {
      values = os.loadavg()
    } catch {
      values = [0, 0, 0]
    }
  }
  let count = cpus
  if (!Number.isFinite(count) || count <= 0) {
    try {
      count = os.cpus().length
    } catch {
      count = 4
    }
  }
  const load1 = Number(values?.[0]) || 0
  const cpuCount = Math.max(1, Number(count) || 1)
  return { load1, cpus: cpuCount, perCpu: load1 / cpuCount }
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value))
}

/**
 * How many freshly opened candidates to probe at the same time: 8..16,
 * reduced toward 8 when the machine is busy. Never more than ready.
 */
export function computeTestConcurrency({ load1 = 0, cpus = 1, ready = MAX_TEST_CONCURRENCY } = {}) {
  const cpuCount = Math.max(1, Number(cpus) || 1)
  const perCpu = (Number(load1) || 0) / cpuCount
  let wanted = MAX_TEST_CONCURRENCY
  if (perCpu >= 1.5) wanted = MIN_TEST_CONCURRENCY
  else if (perCpu >= 0.9) wanted = 12
  else if (perCpu >= 0.5) wanted = 14
  const available = Math.max(1, Number(ready) || 1)
  return clamp(Math.min(wanted, available), 1, MAX_TEST_CONCURRENCY)
}

/**
 * VPN Gate batch size for batch 1/2/3: 20, then 50, then 200 in parallel, but
 * only while the machine is not lagging. The load check runs before each
 * scaling step: a busy host keeps the previous size (or falls back to 20).
 */
export function computeGateBatchSize({ batch = 1, load1 = 0, cpus = 1 } = {}) {
  const cpuCount = Math.max(1, Number(cpus) || 1)
  const perCpu = (Number(load1) || 0) / cpuCount
  const step = Math.max(1, Number(batch) || 1)
  if (step <= 1) return 20
  if (perCpu >= 1.5) return 20
  if (step === 2) return perCpu < 1.0 ? 50 : 20
  if (perCpu < 0.75) return 200
  if (perCpu < 1.1) return 50
  return 20
}

/** How many Tor exit circuits to try in parallel (4..8, less on a busy idle host). */
export function computeTorParallelCount({ load1 = 0, cpus = 1 } = {}) {
  const cpuCount = Math.max(1, Number(cpus) || 1)
  const perCpu = (Number(load1) || 0) / cpuCount
  if (perCpu >= 1.5) return MIN_TOR_PARALLEL
  if (perCpu >= 0.9) return 6
  return MAX_TOR_PARALLEL
}
