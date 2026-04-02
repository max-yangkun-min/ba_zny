import { type } from "arktype"

import { ResourceBase } from "./resource-base"

export const MysqlConfig = type({
  host: "string",
  port: "number",
  user: "string",
  password: "string",
  database: "string",
  "charset?": "string",
  "tables?": "string[]",
  "ssl?": "boolean",
  "connection_pool_size?": "number",
  "query_timeout?": "number",
})
export type MysqlConfig = typeof MysqlConfig.infer

export const PostgresqlConfig = type({
  host: "string",
  port: "number",
  user: "string",
  password: "string",
  database: "string",
  "schema?": "string",
  "tables?": "string[]",
  "ssl_mode?": "string",
  "connection_pool_size?": "number",
  "query_timeout?": "number",
})
export type PostgresqlConfig = typeof PostgresqlConfig.infer

export const DatabaseDriver = type("'mysql' | 'postgresql'")
export type DatabaseDriver = typeof DatabaseDriver.infer

export const DatabaseResource = type({
  "...": ResourceBase,
  type: "'data'",
  subtype: "'db'",
  driver: DatabaseDriver,
  config: "Record<string, unknown>",
})
export type DatabaseResource = typeof DatabaseResource.infer
