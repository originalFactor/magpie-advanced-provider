import { ensurePrivateDirectory } from "../lib/private-files.ts";
import { readOptions, serviceDirectory } from "../lib/service-config.ts";
import { serviceLockKey } from "../lib/service-contract.ts";
import { SessionLocks } from "../lib/session-store.ts";

const directory = serviceDirectory();
await ensurePrivateDirectory(directory);
const timeout = AbortSignal.timeout(1000);
try {
  const options = await new SessionLocks(directory).run(serviceLockKey, timeout, () => readOptions(directory));
  console.log("配置已就绪，版本", options.version);
} catch (error) {
  if (error === timeout.reason) throw new Error("配置正在使用中，请停止服务后重试");
  throw error;
}
