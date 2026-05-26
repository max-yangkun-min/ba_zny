import type { EnvBucketsResource } from "../../client/resources/env-buckets"
import { getClient } from "./client"
export type * from "../../client/resources/env-buckets"
const r = (): EnvBucketsResource => getClient().envBuckets
export const listEnvBuckets = (...args: Parameters<EnvBucketsResource["listEnvBuckets"]>) =>
  r().listEnvBuckets(...args)
export const getEnvBucket = (...args: Parameters<EnvBucketsResource["getEnvBucket"]>) =>
  r().getEnvBucket(...args)
export const setEnvBucket = (...args: Parameters<EnvBucketsResource["setEnvBucket"]>) =>
  r().setEnvBucket(...args)
export const deleteEnvBucket = (...args: Parameters<EnvBucketsResource["deleteEnvBucket"]>) =>
  r().deleteEnvBucket(...args)
export const getPlatformEnv = (...args: Parameters<EnvBucketsResource["getPlatformEnv"]>) =>
  r().getPlatformEnv(...args)
export const getPlatformEnvReadonly = (
  ...args: Parameters<EnvBucketsResource["getPlatformEnvReadonly"]>
) => r().getPlatformEnvReadonly(...args)
export const setPlatformEnv = (...args: Parameters<EnvBucketsResource["setPlatformEnv"]>) =>
  r().setPlatformEnv(...args)
export const deletePlatformEnv = (...args: Parameters<EnvBucketsResource["deletePlatformEnv"]>) =>
  r().deletePlatformEnv(...args)
