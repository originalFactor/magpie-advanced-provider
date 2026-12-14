// Only the lock database is shared by the Bun host and Node development tools.
declare var Bun: object | undefined;

declare module "bun:sqlite" {
  export class Database {
    constructor(filename: string);
    exec(sql: string): void;
    close(): void;
  }
}
