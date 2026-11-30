import { coalescedLoad as acquire } from '../src/acquisition.js'
import { stepWave } from '../src/acquisition-driver.js'
export const createWaveStep = () => stepWave
export function coalescedLoad(...args: Parameters<typeof acquire> extends [...infer Inputs, unknown] ? Inputs : never) {
  return acquire(...args, createWaveStep)
}
