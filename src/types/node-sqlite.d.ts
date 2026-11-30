/**
 * node:sqlite 本地类型声明（v11.3, 2026-11-27）
 *
 * 本仓库 @types/node 停在 20.x，不含 node:sqlite 类型（22.5+ 才有）；
 * 运行时为宿主 Node 24，node:sqlite 可用（provision.ts 用它幂等修租户
 * gateway-owner display_name）。此处仅声明实际用到的最小 API 面。
 * 若日后升级 @types/node >= 22.5，删除本文件（避免重复声明冲突）。
 */
declare module "node:sqlite" {
  export interface SqliteStatement {
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
    run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
  }
  export class DatabaseSync {
    constructor(path: string, options?: { timeout?: number; readOnly?: boolean; open?: boolean });
    prepare(source: string): SqliteStatement;
    close(): void;
  }
}
