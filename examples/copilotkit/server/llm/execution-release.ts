import { withPromptContext } from "./prompts/context";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Release } from "./control-store";
const context = new AsyncLocalStorage<Release>();
export const executionRelease = () => context.getStore();
export function withGraphRelease<T>(release:Release,run:()=>Promise<T>):Promise<T>{
  return release.graphExecution?release.graphExecution(()=>withRelease(release,run)):withRelease(release,run);
}
export function withRelease<T>(release: Release, run: () => T): T { return context.run(release, () => withPromptContext(release.snapshot.tasks,release.snapshot.taskFingerprint,run)); }
