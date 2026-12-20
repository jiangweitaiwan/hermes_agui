import { matchesAck, type ManagementOperation, type DesiredState } from "./operations";
import { randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { RuntimeSettings } from "../runtime";
import type { Registry } from "./registry";
import type { HostPort } from "./host-client";
import { BotError, BotInputSchema, publicBot, type BotInput, type BotTemplate,
  type Identity, type StoredBot, type BotRecord } from "./types";

export interface BotManagerOptions {
  registry: Registry; host: HostPort; agentUrl: (id: string) => string;
  templates: BotTemplate[]; maxBotsPerOwner?: number; maxRecords?: number; onChange?: () => void;
}
/** Serialize local lifecycle operations and acquire the registry lock when shared. */
export class BotManager {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(readonly options: BotManagerOptions, readonly bots: Record<string, RuntimeSettings>,
    readonly allow: Record<string, string[]>) {
    if ([options.maxBotsPerOwner ?? 32, options.maxRecords ?? 128].some(n => !Number.isInteger(n) || n < 1)) {
      throw new Error("Invalid Bot capacity");
    }
    if (!options.templates.length || new Set(options.templates.map(t => t.id)).size !== options.templates.length) {
      throw new Error("Configure unique managed Bot templates");
    }
  }
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(() => this.options.registry.write?.(work) ?? work());
    this.queue = result.catch(() => undefined);
    return result;
  }
  sync(): Promise<void> {
    if (!this.options.registry.refresh) return Promise.resolve();
    const result = this.queue.then(async () => {
      await this.options.registry.refresh!();
      const records = this.options.registry.all();
      const ids = new Set(records.map(bot => bot.record.id));
      for (const id of Object.keys(this.bots)) {
        if (!ids.has(id)) { delete this.bots[id]; delete this.allow[id]; }
      }
      for (const bot of records) this.publish(bot, false);
    });
    this.queue = result.catch(() => undefined);
    return result;
  }
  private matchesIdentity(bot: StoredBot, identity: Identity) {
    return bot.record.ownerId === identity.ownerId && bot.record.projectId === identity.projectId &&
      (bot.principal === undefined || bot.principal === identity.principal);
  }
  owned(id: string, identity: Identity, includeDeleted = false): StoredBot {
    const bot = this.options.registry.get(id);
    if (!bot || (!includeDeleted && bot.record.deletedAt) || !this.matchesIdentity(bot, identity)) throw new BotError(404, "Unknown Bot");
    return bot;
  }
  listBots(identity: Identity): BotRecord[] {
    return this.options.registry.all().filter(bot => !bot.record.deletedAt &&
      this.matchesIdentity(bot, identity)).map(publicBot);
  }
  private input(value: unknown, identity: Identity, id?: string): { input: BotInput; template: BotTemplate } {
    const parsed = BotInputSchema.safeParse(value);
    if (!parsed.success) throw new BotError(422, "Invalid Bot settings");
    const input = parsed.data;
    const template = this.options.templates.find(t => t.id === input.templateId && t.harness === input.harness);
    if (!template || input.skills.some(skill => !template.skills.includes(skill)) ||
      input.toolsets.some(tool => !template.toolsets.includes(tool))) throw new BotError(422, "Unapproved template or capability");
    for (const target of input.delegationTargets) {
      const bot = this.owned(target, identity);
      if (target === id || bot.record.status !== "active") throw new BotError(422, "Invalid delegation target");
    }
    return { input, template };
  }
  private publish(bot: StoredBot, notify = true): void {
    const { id, status, deletedAt, delegationTargets } = bot.record;
    if (status === "active" && !deletedAt) {
      const template = this.options.templates.find(t => t.id === bot.record.templateId);
      const settings = { ...bot.runtime, ownerId: bot.record.ownerId,
        allowedRuntimeTools: bot.record.harness === "hermes" ? template?.allowedRuntimeTools ?? [] : bot.runtime.allowedRuntimeTools };
      if (!isDeepStrictEqual(this.bots[id], settings)) this.bots[id] = structuredClone(settings);
      this.allow[id] = [...delegationTargets];
    } else { delete this.bots[id]; delete this.allow[id]; }
    if (notify) this.options.onChange?.();
  }
  private async save(bot: StoredBot): Promise<void> {
    bot.record.updatedAt = new Date().toISOString();
    await this.options.registry.put(bot);
    this.publish(bot);
  }
  private async deliverOperation(operation: ManagementOperation) {
    const { registry, host } = this.options;
    if (!host.applyOperation || !registry.acknowledge || !registry.operationFailure) throw new Error("Durable provisioning contract unavailable");
    await registry.operationAttempt?.(operation);
    try {
      const ack = await host.applyOperation(operation);
      if (!matchesAck(operation, ack)) throw new BotError(422, "Host operation acknowledgement conflicts with desired state");
      await registry.acknowledge(operation, ack);
      const current = registry.get(operation.spec.id);
      if (current) this.publish(current);
    } catch (error) {
      await registry.operationFailure(operation, error instanceof BotError && [400, 422].includes(error.status));
      throw error instanceof BotError ? error : new BotError(503, "Host operation result unknown; reconciliation is available");
    }
  }
  private async desire(bot: StoredBot, state: DesiredState) {
    bot.record.status = state === "active" ? "provisioning" : "disabled";
    bot.record.updatedAt = new Date().toISOString();
    const operation = await this.options.registry.beginOperation!(bot, state);
    this.publish(bot);
    await this.deliverOperation(operation);
    return publicBot(this.options.registry.get(bot.record.id)!);
  }
  private async provision(bot: StoredBot): Promise<BotRecord> {
    if (!bot.runtime.agentUrl || !bot.runtime.token || (bot.record.harness === "hermes" && !bot.spec)) {
      throw new BotError(503, "Bot deployment references unavailable");
    }
    if (this.options.registry.beginOperation && bot.spec) return this.desire(bot, "active");
    bot.record.status = "provisioning";
    await this.save(bot);
    try {
      if (bot.spec) await this.options.host.register(bot.spec);
      bot.record.status = "active";
      await this.save(bot);
      return publicBot(bot);
    } catch (error) {
      bot.record.status = "failed";
      await this.save(bot);
      throw error instanceof BotError ? error : new BotError(503, "Bot provisioning failed; retry is available");
    }
  }
  createBot(value: unknown, identity: Identity): Promise<BotRecord> {
    return this.serial(async () => {
      const { input, template } = this.input(value, identity);
      const records = this.options.registry.all();
      if (records.filter(bot => bot.record.ownerId === identity.ownerId && !bot.record.deletedAt).length >= (this.options.maxBotsPerOwner ?? 32) ||
        records.length >= (this.options.maxRecords ?? 128)) throw new BotError(409, "Bot quota reached");
      const id = `bot-${randomUUID()}`, now = new Date().toISOString();
      const { token, memoryKey } = this.options.registry.credentials?.(id, identity) ??
        { token: randomBytes(32).toString("hex"), memoryKey: randomBytes(32).toString("hex") };
      const record: BotRecord = { ...input, id, ownerId: identity.ownerId, projectId: identity.projectId,
        model: template.model, provider: template.provider, status: "provisioning", createdAt: now, updatedAt: now };
      const runtime: RuntimeSettings = template.harness === "remote_ag_ui" ? structuredClone(template.remote!) : {
        agentUrl: this.options.agentUrl(id), token,
        allowedRuntimeTools: template.allowedRuntimeTools ?? [],
        memory: { key: memoryKey, principal: identity.principal, projectId: identity.projectId },
      };
      if (!runtime?.agentUrl || !runtime.token) throw new BotError(422, "Template has no approved endpoint");
      const spec = template.harness === "hermes" ? { id, name: input.name, description: input.description, templateId: template.id, principal: identity.principal,
        projectId: identity.projectId, ownerId: identity.ownerId, token, memoryKey, skills: input.skills, toolsets: input.toolsets } : undefined;
      return this.provision({ record, runtime, spec });
    });
  }
  updateBot(id: string, changes: unknown, identity: Identity): Promise<BotRecord> {
    return this.serial(async () => {
      const previous = this.owned(id, identity);
      const patch = BotInputSchema.partial().safeParse(changes);
      if (!patch.success) throw new BotError(422, "Invalid Bot update");
      const { input, template } = this.input({ ...this.editable(previous.record), ...patch.data }, identity, id);
      if (input.harness !== previous.record.harness) throw new BotError(422, "Harness cannot change");
      const next = structuredClone(previous);
      next.record = { ...next.record, ...input, model: template.model, provider: template.provider };
      if (next.spec) next.spec = { ...next.spec, name: input.name, description: input.description, templateId: input.templateId, skills: input.skills, toolsets: input.toolsets };
      else next.runtime = structuredClone(template.remote!);
      if (previous.record.status === "disabled") {
        if (this.options.registry.beginOperation && next.spec) return this.desire(next, "disabled");
        next.record.status = "disabled"; await this.save(next); return publicBot(next);
      }
      try { return await this.provision(next); }
      catch (error) {
        // A definite busy response means the Host did not mutate anything.
        if (!this.options.registry.beginOperation && error instanceof BotError && error.status === 409) await this.save(previous);
        throw error;
      }
    });
  }
  private editable(record: BotRecord): BotInput {
    const { name, description, harness, templateId, skills, toolsets, delegationTargets } = record;
    return { name, description, harness, templateId, skills, toolsets, delegationTargets };
  }
  enableBot(id: string, identity: Identity): Promise<BotRecord> {
    return this.serial(() => {
      const bot = this.owned(id, identity);
      if (bot.record.status === "active") throw new BotError(409, "Bot is already active");
      return this.provision(bot);
    });
  }
  deactivate(id: string, identity: Identity, deleted: boolean): Promise<void> {
    return this.serial(async () => {
      const previous = this.owned(id, identity, deleted);
      const bot = structuredClone(previous);
      bot.record.status = "disabled";
      if (deleted) bot.record.deletedAt = new Date().toISOString();
      if (this.options.registry.beginOperation && bot.spec) {
        await this.desire(bot, deleted ? "deleted" : "disabled"); return;
      }
      await this.save(bot);
      try {
        if (bot.spec) await (deleted ? this.options.host.delete(id) : this.options.host.disable(id));
      } catch (error) {
        if (!this.options.registry.beginOperation && error instanceof BotError && error.status === 409) await this.save(previous);
        throw error;
      }
    });
  }
  restore(bootstrap?: () => Promise<void>): Promise<void> {
    return this.serial(async () => {
      await bootstrap?.();
      await this.reconcile();
    });
  }
  reconcileNow(): Promise<void> { return this.serial(() => this.reconcile()); }
  private async reconcile(): Promise<void> {
    if (this.options.registry.operations) {
      await this.reconcileOperations();
      return;
    }
    for (const bot of this.options.registry.all()) {
      if (bot.record.deletedAt || bot.record.status === "disabled") {
        if (bot.spec) {
          try { await (bot.record.deletedAt ? this.options.host.delete(bot.record.id) : this.options.host.disable(bot.record.id)); }
          catch (error) {
            // Keep the durable denial even when the Host is offline; retry/restart reconciles it.
            if (!(error instanceof BotError)) throw error;
          }
        }
        this.publish(bot);
      } else if (["active", "provisioning"].includes(bot.record.status)) {
        const template = this.options.templates.find(item => item.id === bot.record.templateId);
        if (!template) { bot.record.status = "failed"; await this.save(bot); continue; }
        if (!bot.spec && template.remote) bot.runtime = structuredClone(template.remote);
        try { await this.provision(bot); } catch { /* Durable failed state is visible for explicit retry. */ }
      } else this.publish(bot);
    }
  }
  private async reconcileOperations() {
    const { registry, host } = this.options;
    if (!registry.operations || !host.operationStatus) throw new Error("Durable reconciliation contract unavailable");
    const operations = new Map((await registry.operations()).map(operation => [operation.spec.id, operation]));
    for (const bot of registry.all()) {
      if (!bot.spec) {
        if (bot.record.harness === "remote_ag_ui") this.publish(bot);
        continue;
      }
      let operation = operations.get(bot.record.id);
      if (!operation) {
        const state = bot.record.deletedAt ? "deleted" : bot.record.status === "disabled" ? "disabled" : "active";
        bot.record.status = state === "active" ? "provisioning" : "disabled";
        operation = await registry.beginOperation!(bot, state);
      }
      this.publish(bot);
      try {
        const applied = await host.operationStatus(operation);
        if (applied && matchesAck(operation, applied)) await registry.acknowledge!(operation, applied);
        else if (applied && BigInt(applied.desiredRevision) >= BigInt(operation.desiredRevision)) {
          await registry.operationFailure!(operation, true);
          const conflicted = registry.get(bot.record.id); if (conflicted) this.publish(conflicted);
          continue;
        } else await this.deliverOperation(operation);
        const current = registry.get(bot.record.id); if (current) this.publish(current);
      } catch (error) {
        if (!(error instanceof BotError)) throw error;
        await registry.operationFailure!(operation, [400, 422].includes(error.status));
      }
    }
  }

}
